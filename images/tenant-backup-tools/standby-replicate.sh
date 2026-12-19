#!/bin/sh
# standby-replicate.sh — pre-stages the latest mail data on standby
# nodes so failover can promote a node WITHOUT paying restore latency
# at takeover time. Runs as the DaemonSet `mail-stack-standby-replicate`
# on every node labelled `insula.host/mail-standby=true`, and once
# (LOOP_INTERVAL_SECONDS=0) as the planned-move final sync.
#
# Pulls by rsync from the in-cluster mail-stack-rsyncd Service (sidecar on
# the active stalwart-mail Pod; a one-shot publisher for the final sync).
#
# ── Layout: generations, so a complete copy exists at all times ──────────
#
#   $STANDBY_DIR/
#     gen/<epoch>/{stalwart,bulwark}/   a complete copy (one or two of them)
#     gen/next/                         the copy being built; kept across a
#                                       failed pass so the next one resumes
#     current -> gen/<epoch>            the newest complete copy (atomic swap)
#     stalwart -> current/stalwart      stable paths for readers and humans
#     bulwark  -> current/bulwark
#     .standby-complete                 epoch the CURRENT copy's data dates
#                                       from (its pass started then)
#     .lock                             readers hold it shared while copying
#     .writer.lock                      one pass at a time
#
# Each pass builds gen/next with `--link-dest` on the current copy: files that
# did not change are hard links (no copy, no space), changed and new files are
# transferred. Only after the pass succeeds does `current` move to it — one
# rename — and the marker follow. A long pass (a large import, or the mail
# store rewriting its files: every ~128 MiB of new mail on Stalwart v0.16.10+)
# therefore never leaves the standby without a complete copy; the copy only
# ages. The previous generation is deleted once no reader holds .lock.
#
# ── Disk space: a second copy only when the disk has room for it ─────────
#
# A pass that rewrites most of the store needs room for a second full copy
# while the first still exists. Stalwart's nightly purge does exactly that.
# On a production node the standby held 60 GiB of mail on a 150 GiB disk,
# and a 45 GiB new generation took it under the kubelet's eviction line
# (imagefs.available<15%, scripts/bootstrap.sh). The kubelet then evicted
# that node's ingress and a tenant's app.
#
# So before each pass a dry run measures what the pull would write, and
# STANDBY_MIN_FREE_PERCENT (default 20) of the disk must stay free:
#   - it fits beside the current copy → the normal pass above;
#   - it does not → the current copy is given up FIRST (current, the marker
#     and gen/next go; the copy itself becomes gen/next) and is rebuilt in
#     place: deletions first (--delete-before), so the disk never holds more
#     than one copy, and unchanged files are kept, not downloaded again.
#     Until that pass succeeds there is NO standby copy: a restore uses the
#     backup instead. .rebuilding marks it, so a failed rebuild is resumed
#     as one, not taken for a first copy;
#   - even one copy would not fit → nothing is touched, the pass fails and
#     says so. The disk must grow; the stale copy is still better than none.
# Giving up the copy waits for any restore reading it (the read lock).
#
# Why rsync (not restic): delta sync, no tar staging, in-cluster.
#
# Consistency story (same as the restic snapshot): rsync reads a live
# RocksDB; RocksDB's WAL replay on restore handles partial-write state.
#
# A publisher that does not answer leaves everything as it is — Stalwart is
# scaled to 0 during every mail migration and is gone after a node loss.
# A one-shot run exits non-zero on any failure so its caller knows the copy
# is not current.
#
# Env (from pod spec):
#   PLATFORM_API_URL          internal platform API URL (for stats POST)
#   PLATFORM_API_TOKEN        SA token for stats POST (optional)
#   PUBLISHER_RSYNC_URL       defaults to rsync://mail-stack-rsyncd.mail.svc.cluster.local/mail-stack/
#   LOOP_INTERVAL_SECONDS     forever-loop cadence (300 = 5 min);
#                             unset = run once and exit
#   NODE_NAME                 from spec.nodeName via downwardAPI
#   STANDBY_SETTINGS_DIR      optional settings (ConfigMap mail-standby-settings),
#                             re-read every pass:
#                               bwlimit — rsync --bwlimit value, e.g. "30m"
#                                         (MiB/s); unset or empty = no limit
#   WRITER_LOCK_WAIT_SECONDS  one-shot mode: how long to wait for a running
#                             pass to finish (default 600)
#   PROGRESS_REPORT_SECONDS   a first copy's progress is posted at most this
#                             often (default 15)
#   STANDBY_MIN_FREE_PERCENT  share of the disk a pass must leave free
#                             (default 20; the kubelet evicts at 15)
#
# ── A first copy reports its progress ────────────────────────────────────
#
# A node that has just become a standby has no copy to link from, so its
# first pass moves the whole store — minutes to hours. Platform-api follows it
# as a Task Center task. That pass (DaemonSet mode, no current copy) runs rsync
# with its overall progress (--info=progress2, the file list built first so the
# percentage is of the whole store) and posts bytes and percent to
# /internal/mail/standby-replicate-progress. Every later pass, and the
# planned-move final sync, runs exactly as before.
#
# ── A failed pass says why ───────────────────────────────────────────────
#
# A pass that leaves the copy as it was — rsync failed, the publisher did not
# answer, the disk is too small, a step of the swap failed — keeps one line
# saying why. In DaemonSet mode (with PLATFORM_API_TOKEN) the loop posts it to
# /internal/mail/standby-replicate-failure: the standby alert then names the
# cause, not only the copy's age (a file the publisher could not read failed
# every pass for an hour before anyone read this log). For rsync it is the
# first error rsync printed, e.g. `rsync exit 23: send_files failed to open
# "<file>" (in mail-stack): Permission denied (13)`. With it go how many
# passes in a row have failed and since when, counted in this node's standby
# directory (.failed-passes): a successful pass clears it, and a node that
# stops being a standby has that directory set aside, so a later stint starts
# again at one. A one-shot run (the planned-move final sync) prints the same
# reason in its FAILED line.

set -e

STANDBY_DIR="${STANDBY_DIR:-/standby-data}"
PLATFORM_API_URL="${PLATFORM_API_URL:-http://platform-api.platform.svc.cluster.local:3000}"
PUBLISHER_RSYNC_URL="${PUBLISHER_RSYNC_URL:-rsync://mail-stack-rsyncd.mail.svc.cluster.local/mail-stack/}"
NODE_NAME="${NODE_NAME:-unknown}"
STANDBY_SETTINGS_DIR="${STANDBY_SETTINGS_DIR:-/etc/mail-standby}"
WRITER_LOCK_WAIT_SECONDS="${WRITER_LOCK_WAIT_SECONDS:-600}"
PROGRESS_REPORT_SECONDS="${PROGRESS_REPORT_SECONDS:-15}"
# A number, or the default: the filter's arithmetic must never fail.
case "$PROGRESS_REPORT_SECONDS" in ''|*[!0-9]*) PROGRESS_REPORT_SECONDS=15 ;; esac
STANDBY_MIN_FREE_PERCENT="${STANDBY_MIN_FREE_PERCENT:-20}"
# A whole number below 100, or the default: the space check must never fail
# open on a typo.
case "$STANDBY_MIN_FREE_PERCENT" in
  ''|*[!0-9]*|???*) STANDBY_MIN_FREE_PERCENT=20 ;;
esac
# DaemonSet mode (LOOP_INTERVAL_SECONDS > 0) runs forever sleeping
# between iterations so EVERY standby refreshes on its own cadence.
# LOOP_INTERVAL_SECONDS=0 runs once and exits (for one-shot Jobs).
LOOP_INTERVAL_SECONDS="${LOOP_INTERVAL_SECONDS:-0}"

GEN_DIR="$STANDBY_DIR/gen"
NEXT_DIR="$GEN_DIR/next"
MARKER="$STANDBY_DIR/.standby-complete"
READ_LOCK="$STANDBY_DIR/.lock"
WRITER_LOCK="$STANDBY_DIR/.writer.lock"
REBUILDING="$STANDBY_DIR/.rebuilding"
# Why the current pass stopped (one line), and rsync's output of this pass.
FAILURE_FILE="$STANDBY_DIR/.pass-failure"
RSYNC_OUT="$STANDBY_DIR/.rsync-out"
# "<passes> <epoch of the first>": the passes failed since the copy was last refreshed.
FAILED_PASSES="$STANDBY_DIR/.failed-passes"

# Absolute path of the current complete generation, or nothing. Only a
# directory inside gen/ counts — `current` is never followed elsewhere.
current_gen() {
  [ -L "$STANDBY_DIR/current" ] || return 0
  _cur=$(realpath -e "$STANDBY_DIR/current" 2>/dev/null) || return 0
  _gen_root=$(realpath -e "$GEN_DIR" 2>/dev/null) || return 0
  case "$_cur" in "$_gen_root"/*) ;; *) return 0 ;; esac
  [ -d "$_cur" ] && printf '%s' "$_cur"
  return 0
}

# record_failure <reason> — why this pass leaves the copy as it was, for the
# loop's failure report. Best effort: never what fails the pass.
record_failure() {
  printf '%s\n' "$1" > "$FAILURE_FILE" 2>/dev/null || true
}

# rsync_errors <output-file> — the first error rsync printed: a line naming
# the file or the daemon's @ERROR, else rsync's summary line without its
# source location; "(and N more)" when several. Nothing when it printed none.
rsync_errors() {
  _lines=$(grep -E '^(rsync: |@ERROR)' "$1" 2>/dev/null \
    | sed -e 's/^rsync: //' -e 's/^\[[A-Za-z]*\] //') || true
  if [ -z "$_lines" ]; then
    _lines=$(grep -E '^rsync (error|warning): ' "$1" 2>/dev/null \
      | sed -e 's/^rsync //' -e 's/ at [^ ]*([0-9]*) \[[^]]*\]$//') || true
  fi
  _first=$(printf '%s\n' "$_lines" | head -n 1 | cut -c1-300)
  _more=$(printf '%s\n' "$_lines" | grep -c . || true)
  _more=$((${_more:-0} - 1))
  [ -n "$_first" ] || return 0
  printf '%s' "$_first"
  [ "$_more" -le 0 ] || printf ' (and %s more)' "$_more"
}

# rsync_reason <exit> <output-file> — "exit N: <rsync_errors>".
rsync_reason() {
  _errs=$(rsync_errors "$2")
  printf 'exit %s%s' "$1" "${_errs:+: $_errs}"
}

# json_string <text> — the text as the inside of a JSON string, one line.
json_string() {
  printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# on_failed_pass <exit> — a failed DaemonSet pass: count it with the ones
# before it and post why (with a token). Runs from the pass's EXIT trap, so
# while the pass still holds the writer lock: a one-shot run waiting for the
# lock cannot clear the reason first. Best effort: never stops the loop.
on_failed_pass() {
  set +e
  _reason=$(head -n 1 "$FAILURE_FILE" 2>/dev/null | cut -c1-1000)
  [ -n "$_reason" ] || _reason="the pass stopped at an unexpected error (exit $1); the copier log on this node has it"
  _now=$(date +%s); _passes=0; _since=""
  [ -r "$FAILED_PASSES" ] && read -r _passes _since < "$FAILED_PASSES"
  case "$_passes" in ''|*[!0-9]*) _passes=0 ;; esac
  case "$_since" in ''|*[!0-9]*) _since=$_now ;; esac
  _passes=$((_passes + 1))
  printf '%s %s\n' "$_passes" "$_since" > "$FAILED_PASSES" 2>/dev/null
  [ -n "${PLATFORM_API_TOKEN:-}" ] || return 0
  post_api /api/v1/internal/mail/standby-replicate-failure \
    "{\"node\":\"$(json_string "$NODE_NAME")\",\"reason\":\"$(json_string "$_reason")\",\"passes\":$_passes,\"since\":\"$(date -u -d "@$_since" +%Y-%m-%dT%H:%M:%SZ)\"}" \
    "failure report"
  return 0
}

# post_api <path> <json> <what> — POST to platform-api. Best effort: a refusal
# (a bad token, an older platform-api without the route) or no answer is
# logged, never fails the pass; curl's own error goes to the log as is.
post_api() {
  _code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $PLATFORM_API_TOKEN" \
    -H "Content-Type: application/json" \
    -X POST "${PLATFORM_API_URL}$1" -d "$2") || true
  case "$_code" in
    2??) ;;
    ''|000) echo "standby-replicate: $3 to platform-api failed (no answer, non-fatal)" ;;
    *) echo "standby-replicate: $3 to platform-api failed (HTTP $_code, non-fatal)" ;;
  esac
  return 0
}

# write_atomic <file> <content> — readers never see a half-written file.
write_atomic() {
  printf '%s\n' "$2" > "$1.tmp.$$"
  mv -f "$1.tmp.$$" "$1"
}

# Stable reader paths: stalwart -> current/stalwart, bulwark -> current/bulwark.
ensure_links() {
  for _sub in stalwart bulwark; do
    if [ ! -L "$STANDBY_DIR/$_sub" ] && [ ! -e "$STANDBY_DIR/$_sub" ]; then
      ln -s "current/$_sub" "$STANDBY_DIR/$_sub"
    fi
  done
}

# The pre-generation layout kept stalwart/ and bulwark/ as real directories
# in $STANDBY_DIR, rewritten in place. Adopt that copy: as a complete
# generation when its marker is valid, else as gen/next (a base to resume
# from). Renames only — same filesystem, no data copied.
migrate_legacy_layout() {
  # Either half still a real directory = an old layout (or an adoption that was
  # interrupted between the two renames) — finish it.
  _legacy=""
  for _sub in stalwart bulwark; do
    if [ -d "$STANDBY_DIR/$_sub" ] && [ ! -L "$STANDBY_DIR/$_sub" ]; then _legacy=1; fi
  done
  [ -n "$_legacy" ] || return 0
  _epoch=$(tr -dc 0-9 < "$MARKER" 2>/dev/null || true)
  mkdir -p "$GEN_DIR"
  # A valid marker names the generation; an interrupted adoption already
  # created it, so the second half joins the first.
  if [ -n "$_epoch" ] && [ "$_epoch" -gt 0 ]; then
    _dest="$GEN_DIR/$_epoch"
  else
    _dest="$NEXT_DIR"
  fi
  mkdir -p "$_dest"
  for _sub in stalwart bulwark; do
    if [ -d "$STANDBY_DIR/$_sub" ] && [ ! -L "$STANDBY_DIR/$_sub" ]; then
      rm -rf "${_dest:?}/$_sub"
      mv "$STANDBY_DIR/$_sub" "$_dest/$_sub"
    fi
  done
  if [ "$_dest" != "$NEXT_DIR" ]; then
    ln -sfn "gen/$_epoch" "$STANDBY_DIR/.current.tmp"
    mv -T "$STANDBY_DIR/.current.tmp" "$STANDBY_DIR/current"
    echo "standby-replicate: adopted the previous copy as generation $_epoch"
  else
    rm -f "$MARKER"
    echo "standby-replicate: adopted an incomplete previous copy as the base for this pass"
  fi
}

# Delete every generation except the current one and gen/next — only while
# no reader holds the read lock (a restore copying from an older generation).
prune_generations() {
  _keep=$(current_gen)
  # No current copy (never promoted, or `current` lost): keep everything —
  # the next successful pass promotes one and prunes the rest.
  [ -n "$_keep" ] || return 0
  exec 7>"$READ_LOCK"
  if ! flock -n -x 7; then
    echo "standby-replicate: a restore is reading the standby copy — keeping older generations for now"
    exec 7>&-
    return 0
  fi
  for _g in "$GEN_DIR"/*; do
    [ -d "$_g" ] || continue
    [ "$_g" = "$NEXT_DIR" ] && continue
    [ "$_g" = "$_keep" ] && continue
    rm -rf "${_g:?}"
    echo "standby-replicate: removed old generation $(basename "$_g")"
  done
  exec 7>&-
}

# Optional rsync --bwlimit from the settings ConfigMap. Validated: anything
# but a number with an optional K/M/G suffix is ignored, loudly.
bwlimit_arg() {
  _f="$STANDBY_SETTINGS_DIR/bwlimit"
  [ -r "$_f" ] || return 0
  _v=$(tr -d ' \t\r\n' < "$_f")
  [ -n "$_v" ] || return 0
  if printf '%s' "$_v" | grep -Eq '^[0-9]+(\.[0-9]+)?[KkMmGg]?$'; then
    printf -- '--bwlimit=%s' "$_v"
  else
    echo "standby-replicate: ignoring invalid bwlimit '$_v' (use e.g. 30m)" >&2
  fi
}

# fs_bytes <dir> — "<size> <available>" of the filesystem holding <dir>, in
# bytes (available = what an unprivileged writer gets, as the kubelet reads it).
fs_bytes() {
  df -P -B1 "$1" 2>/dev/null | awk 'NR == 2 && $2 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/ { print $2, $4 }'
}

# pull_stats [link-dest] — "<store bytes> <bytes the pull would write>" from a
# dry run of the pull into gen/next. Files rsync would hard-link from
# [link-dest], or that gen/next already holds, are not written. Prints
# nothing when the dry run gives no totals. Its exit code is ignored on
# purpose: a file vanishing mid-list (exit 24) still yields the totals. Its
# errors go to $RSYNC_OUT: the reason when it gives no totals.
pull_stats() {
  rsync -a --delete --dry-run --stats --timeout=60 \
    --exclude='lost+found/' \
    ${1:+"--link-dest=$1"} \
    "$PUBLISHER_RSYNC_URL" "$NEXT_DIR/" 2>"$RSYNC_OUT" \
  | awk -F': ' '
      /^Total file size:/             { v = $2; gsub(/[^0-9]/, "", v); total = v }
      /^Total transferred file size:/ { v = $2; gsub(/[^0-9]/, "", v); write = v }
      END { if (total != "" && write != "") print total, write }' || true
}

# gib <bytes> — for log lines.
gib() { awk -v b="$1" 'BEGIN { printf "%.1f GiB", b / 1073741824 }'; }

# plan_space <current-gen or empty> — may this pass write, and how?
# Sets PASS_MODE to `linked` (build beside the current copy) or `in-place`
# (rebuild over one copy). Returns 1 when even one copy would leave less than
# STANDBY_MIN_FREE_PERCENT of the disk free: the caller then touches nothing.
plan_space() {
  _cur="$1"
  PASS_MODE=linked
  # shellcheck disable=SC2046 # two numbers, split on purpose
  set -- $(fs_bytes "$STANDBY_DIR")
  if [ $# -ne 2 ] || [ "$1" -le 0 ]; then
    # Fail closed: a pass that cannot measure is the pass that filled the
    # disk. The copy then ages, and mail health reports the standby stale.
    echo "standby-replicate: could not read this disk's free space (df) — not starting a pass this turn"
    record_failure "could not read this node's free disk space (df), so no pass was started"
    return 1
  fi
  _size=$1; _avail=$2
  _floor=$((_size * STANDBY_MIN_FREE_PERCENT / 100))
  # shellcheck disable=SC2046
  set -- $(pull_stats "$_cur")
  if [ $# -ne 2 ]; then
    _errs=$(rsync_errors "$RSYNC_OUT")
    echo "standby-replicate: the dry run of the pull gave no totals${_errs:+ ($_errs)} — not starting a pass this turn"
    record_failure "the dry run of the pull gave no totals, so no pass was started${_errs:+: rsync $_errs}"
    return 1
  fi
  _total=$1; _write=$2
  if [ -n "$_cur" ]; then
    if [ $((_avail - _write)) -ge "$_floor" ]; then
      return 0
    fi
    # Rebuild over the current copy: gen/next goes (its own files are freed;
    # those it shares with the current copy stay), and the copy grows or
    # shrinks to the store's size.
    # shellcheck disable=SC2046
    set -- $(du -sb "$_cur" "$NEXT_DIR" 2>/dev/null | awk '{ print $1 }')
    _base=${1:-0}; _freed=${2:-0}
  else
    # No complete copy: gen/next is the base (a first copy, or a rebuild in
    # place being resumed) and only its growth needs room.
    _base=$(du -sb "$NEXT_DIR" 2>/dev/null | awk '{ print $1 }')
    _base=${_base:-0}; _freed=0
  fi
  _growth=$((_total - _base))
  [ "$_growth" -gt 0 ] || _growth=0
  if [ $((_avail + _freed - _growth)) -ge "$_floor" ]; then
    if [ -n "$_cur" ]; then
      echo "standby-replicate: this pass would write $(gib "$_write") and leave $(gib $((_avail - _write))) free, under the $(gib "$_floor") ($STANDBY_MIN_FREE_PERCENT%) that must stay free — giving up the current copy and rebuilding it in place"
    fi
    PASS_MODE=in-place
    return 0
  fi
  echo "standby-replicate: NOT ENOUGH DISK — the mail store is $(gib "$_total"), this disk has $(gib "$_avail") free and $(gib "$_floor") ($STANDBY_MIN_FREE_PERCENT%) must stay free so the kubelet does not evict pods. Keeping the current copy as it is; grow this node's disk."
  record_failure "not enough disk: the mail store is $(gib "$_total"), this disk has $(gib "$_avail") free and $(gib "$_floor") ($STANDBY_MIN_FREE_PERCENT%) must stay free; grow this node's disk"
  return 1
}

# give_up_current <current-gen> — the in-place step: the copy stops being a
# copy (current, the marker go first, so no restore starts on it) and becomes
# gen/next, the base this pass rebuilds. Waits for no one: a restore reading
# the copy holds the read lock, and then this pass is skipped.
give_up_current() {
  exec 7>"$READ_LOCK"
  if ! flock -n -x 7; then
    echo "standby-replicate: a restore is reading the standby copy — not rebuilding it in place this turn"
    record_failure "a restore was reading the standby copy, so it was not rebuilt in place this turn"
    exec 7>&-
    return 1
  fi
  # Every step checked: the caller tests this function with `||`, which
  # suspends errexit for its whole body.
  _gu_ok=""
  if : > "$REBUILDING" \
     && rm -f "$STANDBY_DIR/current" "$MARKER" "$STANDBY_DIR/.standby-complete-readable" \
     && rm -rf "${NEXT_DIR:?}" \
     && mv -T "$1" "$NEXT_DIR"; then
    _gu_ok=1
    # Any older generation is unreachable now and no reader holds the lock.
    for _g in "$GEN_DIR"/*; do
      [ -d "$_g" ] || continue
      [ "$_g" = "$NEXT_DIR" ] && continue
      rm -rf "${_g:?}"
    done
  fi
  exec 7>&-
  if [ -z "$_gu_ok" ]; then
    echo "standby-replicate: could not give up generation $(basename "$1") for the rebuild"
    record_failure "could not give up generation $(basename "$1") to rebuild the copy in place"
    return 1
  fi
  echo "standby-replicate: gave up generation $(basename "$1") — there is NO standby copy until this rebuild succeeds"
}

# post_progress <bytes> <percent> — best effort: a post that fails never
# touches the pass.
post_progress() {
  curl -sS -m 5 -o /dev/null \
    -H "Authorization: Bearer $PLATFORM_API_TOKEN" \
    -H "Content-Type: application/json" \
    -X POST "${PLATFORM_API_URL}/api/v1/internal/mail/standby-replicate-progress" \
    -d "$(printf '{"node":"%s","bytes":%s,"percent":%s}' "$NODE_NAME" "$1" "$2")" >/dev/null 2>&1 || true
}

# progress_filter — reads rsync's --info=progress2 output on stdin. Progress
# lines (they end in \r, not \n) are posted at most every
# PROGRESS_REPORT_SECONDS, and 100% once; every other line goes to the log.
#   "     1,234,567  45%   10.52MB/s    0:01:23 (xfr#12, to-chk=1000/2000)"
progress_filter() {
  set -f
  _last=0
  _done=""
  # tr block-buffers into a pipe: without stdbuf every line of a long copy
  # would arrive at its end, and the posts with it.
  if command -v stdbuf >/dev/null 2>&1; then stdbuf -oL tr '\r' '\n'; else tr '\r' '\n'; fi \
  | while IFS= read -r _line; do
    # shellcheck disable=SC2086 # split into fields on purpose (globbing is off)
    set -- $_line
    case "${2:-}" in
      [0-9]%|[0-9][0-9]%|100%)
        _pct=${2%\%}
        _bytes=$(printf '%s' "$1" | tr -dc 0-9)
        _now=$(date +%s)
        if [ "$_pct" = 100 ]; then
          [ -n "$_done" ] && continue
          _done=1
        elif [ $((_now - _last)) -lt "$PROGRESS_REPORT_SECONDS" ]; then
          continue
        fi
        _last=$_now
        post_progress "${_bytes:-0}" "$_pct"
        continue
        ;;
    esac
    # An `if`, not `&&`: a false && list as the loop's last command would make
    # the filter exit 1 on a trailing blank line.
    if [ -n "$_line" ]; then printf '%s\n' "$_line"; fi
  done
  return 0
}

run_once() {
echo "=== standby-replicate: node=$NODE_NAME dir=$STANDBY_DIR ==="

mkdir -p "$STANDBY_DIR"

# One pass at a time per node: the DaemonSet loop and a planned move's
# one-shot final sync write the same directory. The loop skips a busy turn;
# the one-shot waits for the running pass, then refreshes the copy itself.
exec 8>"$WRITER_LOCK"
if [ "$LOOP_INTERVAL_SECONDS" -gt 0 ]; then
  if ! flock -n 8; then
    echo "standby-replicate: another pass is running on this node — skipping this turn"
    return 0
  fi
elif ! flock -w "$WRITER_LOCK_WAIT_SECONDS" 8; then
  echo "standby-replicate: another pass held the lock for ${WRITER_LOCK_WAIT_SECONDS}s — giving up"
  return 1
fi
# A failure recorded before this pass held the lock is not this pass's.
rm -f "$FAILURE_FILE"

# Only touch the copy when the publisher answers. With no publisher
# (mail scaled to 0 mid-migration, or its node lost) a restore may be reading
# the copy right now; nothing here moves.
# Its output is kept: a refusal (an @ERROR from the daemon) is the reason.
probe_rc=0
rsync --list-only --timeout=15 "$PUBLISHER_RSYNC_URL" > "$RSYNC_OUT" 2>&1 || probe_rc=$?
if [ "$probe_rc" -ne 0 ]; then
  why=$(rsync_reason "$probe_rc" "$RSYNC_OUT")
  echo "standby-replicate: publisher $PUBLISHER_RSYNC_URL not answering ($why) — keeping the current copy and its completeness marker"
  record_failure "the publisher (the rsync sidecar of the mail pod) did not answer: rsync $why"
  return 1
fi

migrate_legacy_layout
mkdir -p "$GEN_DIR" "$NEXT_DIR"
ensure_links
# The previous pass's leftovers (a generation kept for a reader).
prune_generations

# Room on this disk for the pass (see "Disk space" in the header).
cur=$(current_gen)
# A copy promoted after a rebuild began (the rebuild's own promotion clears
# it) means the flag is stale.
[ -z "$cur" ] || rm -f "$REBUILDING"
plan_space "$cur" || return 1
if [ "$PASS_MODE" = in-place ] && [ -n "$cur" ]; then
  give_up_current "$cur" || return 1
  cur=""
fi
# With no copy to link from, deletions come first, so gen/next never holds
# the files the store dropped beside the ones replacing them.
delete_flag=--delete
[ -n "$cur" ] || delete_flag=--delete-before

# Data in the new copy dates from when this pull starts — what a restore
# compares against the newest backup snapshot to pick the fresher source.
start_ts=$(date +%s)
bw=$(bwlimit_arg)
if [ -e "$REBUILDING" ]; then
  echo "standby-replicate: rebuilding the standby copy in place — no standby copy until this pass succeeds"
fi
echo "standby-replicate: rsync $PUBLISHER_RSYNC_URL → $NEXT_DIR/${cur:+ (unchanged files linked from $(basename "$cur"))}${bw:+ $bw}"

# Flags:
#   -a            archive mode (recursive, preserve perms/times/ownership)
#   --delete      remove files the source no longer has (SST/blob compaction);
#                 --delete-before with no copy to link from (see above)
#   --partial     keep partially-transferred files for the next pass to resume
#   --link-dest   unchanged files become hard links to the current copy
#   --timeout 60  fail any single transfer that hangs >60s
#   --exclude=lost+found/  the ext4 lost+found at the PVC root: filesystem
#                 repair space, not mail data
# Without --inplace rsync writes each file to a temp name and renames it, so a
# hard link shared with the current copy is never modified in place.
#
# A first copy in DaemonSet mode (see the header) also reports its progress:
#   --info=progress2     one overall progress line instead of per-file output
#   --no-inc-recursive   the whole file list first, so the percentage is of
#                        the whole store (the store is a few hundred files)
# rsync's own exit code is carried out of the pipe in a file (sh has no
# PIPESTATUS); its && / || list keeps errexit from cutting it short, and the
# filter's status (the pipe's) never decides the pass. Its output also goes to
# $RSYNC_OUT (tee), where a failed pass finds the error to report.
if [ -z "$cur" ] && [ ! -e "$REBUILDING" ] && [ "$LOOP_INTERVAL_SECONDS" -gt 0 ] && [ -n "${PLATFORM_API_TOKEN:-}" ]; then
  echo "standby-replicate: first copy on this node — reporting its progress"
  rc_file="$STANDBY_DIR/.rsync-rc.$$"
  { rsync -a "$delete_flag" --partial --timeout=60 \
      --info=progress2 --no-inc-recursive \
      --exclude='lost+found/' \
      ${bw:+"$bw"} \
      "$PUBLISHER_RSYNC_URL" "$NEXT_DIR/" 2>&1 \
      && echo 0 > "$rc_file" || echo "$?" > "$rc_file"; } | progress_filter | tee "$RSYNC_OUT" || true
  rsync_rc=$(cat "$rc_file" 2>/dev/null || echo 1)
  rm -f "$rc_file"
else
  rc_file="$STANDBY_DIR/.rsync-rc.$$"
  { rsync -a "$delete_flag" --partial --timeout=60 \
      --exclude='lost+found/' \
      ${cur:+"--link-dest=$cur"} \
      ${bw:+"$bw"} \
      "$PUBLISHER_RSYNC_URL" "$NEXT_DIR/" 2>&1 \
      && echo 0 > "$rc_file" || echo "$?" > "$rc_file"; } | tee "$RSYNC_OUT" || true
  rsync_rc=$(cat "$rc_file" 2>/dev/null || echo 1)
  rm -f "$rc_file"
fi
if [ "$rsync_rc" -ne 0 ]; then
  why=$(rsync_reason "$rsync_rc" "$RSYNC_OUT")
  if [ -e "$REBUILDING" ]; then
    echo "standby-replicate: rsync FAILED ($why) — still no standby copy; the next pass resumes the rebuild"
    record_failure "rsync $why — there is no standby copy until a rebuild succeeds"
  else
    echo "standby-replicate: rsync FAILED ($why) — the current copy stays as it was; the next pass resumes this one"
    record_failure "rsync $why"
  fi
  return 1
fi
end_ts=$(date +%s)
duration=$((end_ts - start_ts))

# Promote: gen/next becomes gen/<start>, then `current` and the marker move
# to it. Each step is a rename; a reader sees the old copy or the new one.
new_gen="$GEN_DIR/$start_ts"
[ -e "$new_gen" ] && new_gen="$GEN_DIR/$start_ts-$$"
# Every step checked explicitly — never point `current` at a generation that
# was not created, never write a marker for a swap that did not happen.
mv -T "$NEXT_DIR" "$new_gen" || { echo "standby-replicate: could not promote gen/next"; record_failure "could not promote the new copy (gen/next)"; return 1; }
if ! { ln -sfn "gen/$(basename "$new_gen")" "$STANDBY_DIR/.current.tmp" \
       && mv -T "$STANDBY_DIR/.current.tmp" "$STANDBY_DIR/current"; }; then
  echo "standby-replicate: could not move current to $(basename "$new_gen")"
  record_failure "could not point the standby copy (current) at the new generation $(basename "$new_gen")"
  return 1
fi
write_atomic "$MARKER" "$start_ts" || { echo "standby-replicate: could not write the marker"; record_failure "could not write the completeness marker of the new copy"; return 1; }
rm -f "$REBUILDING"
# Human-readable copy for operators inspecting standby state.
write_atomic "$STANDBY_DIR/.standby-complete-readable" "$(date -Iseconds -d "@$start_ts" 2>/dev/null || date -Iseconds)" || true
prune_generations

# Size report — the current copy alone (hard links to older generations are
# counted once, here).
size_bytes=$(du -sb "$new_gen" 2>/dev/null | awk '{print $1}')
file_count=$(find "$new_gen" -type f -not -path '*/lost+found/*' 2>/dev/null | wc -l)
echo "standby-replicate: OK (${duration}s, ${size_bytes} bytes, ${file_count} files, generation $(basename "$new_gen"))"
# The copy is current again: the run of failed passes is over.
rm -f "$FAILED_PASSES"

# Optional: report to platform-api for the admin UI ("Standby data: X min
# ago, Y files, Z bytes" per node) and the mail health standby check.
if [ -n "${PLATFORM_API_TOKEN:-}" ]; then
  payload=$(printf '{"node":"%s","sizeBytes":%s,"fileCount":%s,"durationSeconds":%s}' \
    "$NODE_NAME" "${size_bytes:-0}" "${file_count:-0}" "$duration")
  post_api /api/v1/internal/mail/standby-replicate-report "$payload" report
fi

echo "=== standby-replicate: done ==="
}

if [ "${LOOP_INTERVAL_SECONDS}" -gt 0 ]; then
  echo "standby-replicate: DaemonSet mode — looping every ${LOOP_INTERVAL_SECONDS}s"
  # Each pass runs in a subshell with errexit ON: a failing step ends the pass
  # there, the loop carries on, and the locks (fds 7, 8) are released.
  # NOT `if ! ( run_once )` — a command tested by `if`, `!`, `&&` or `||` runs
  # with errexit suspended for its whole body (POSIX), so a failed rename
  # would carry on and promote a copy that was never created.
  # A failed pass is counted and reported from its EXIT trap (on_failed_pass).
  set +e
  while true; do
    rm -f "$FAILURE_FILE"
    ( trap '_rc=$?; [ "$_rc" -eq 0 ] || on_failed_pass "$_rc"' EXIT; set -e; run_once )
    rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "standby-replicate: iteration failed (non-fatal) — sleeping then retrying"
    fi
    sleep "${LOOP_INTERVAL_SECONDS}"
  done
else
  run_once
fi

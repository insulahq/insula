#!/usr/bin/env bash
# Assertions are single-quoted strings eval'd by truthy(); the variables they
# read (m, t0, held, …) are set here and expanded there.
# shellcheck disable=SC2016,SC2034
# Tests for images/tenant-backup-tools/standby-replicate.sh (the mail standby
# copy that DR failover and planned mail moves restore from).
# Run: ./scripts/test-standby-replicate.sh   (exit 0 = all pass)
#
# Runs the shipped script with REAL rsync against a local source tree (rsync
# accepts a local path where the pod uses rsync://), so hard links, resume,
# locking and the generation swap are exercised for real.
#
# What it guards:
#   - a complete copy + its marker exist at ALL times: a failed or long pass
#     never removes them (the old in-place layout deleted the marker at the
#     start of every pass, so a failover mid-sync found no copy);
#   - unchanged files are hard links to the previous generation (a pass costs
#     only what changed), changed files are new;
#   - a failed pass is resumed; a silent publisher leaves everything alone;
#   - the previous generation survives while a restore holds the read lock;
#   - the old in-place layout is adopted without copying;
#   - one writer at a time; the bandwidth limit is validated before use;
#   - a first copy (DaemonSet mode, no current copy) posts its progress, and
#     still fails when its pull fails; later passes run exactly as before;
#   - a pass that leaves the copy as it was posts why (DaemonSet mode, with a
#     token): rsync's first error naming the file, the daemon's @ERROR, the
#     disk, or an unexpected stop; as valid JSON. A one-shot run prints the
#     same reason in its FAILED line. (The copier used to report successes
#     only, so the alert gave the copy's age but never the cause.)
#   - a pass never takes the disk under STANDBY_MIN_FREE_PERCENT: when a
#     second copy does not fit, the current one is given up first and rebuilt
#     in place (deletions first, unchanged files kept); when even one copy
#     does not fit, nothing is touched. (df is faked; rsync is real.)
set -uo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="$REPO_ROOT/images/tenant-backup-tools/standby-replicate.sh"

pass=0; fail=0
ok()    { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad()   { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 — expected [$2], got [$3]"; fi; }
truthy() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

WORK="$(mktemp -d)"
cleanup() { jobs -p | xargs -r kill 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

REAL_RSYNC=$(command -v rsync)
# rsync wrapper: logs every invocation's args; `FAKE_PULL_RC` makes the pull
# (not the --list-only probe, not the --dry-run space check) leave a partial
# file and fail like a cut link.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/rsync" <<STUB
#!/bin/sh
echo "\$*" >> "\${RSYNC_ARGS_LOG:-/dev/null}"
# FAKE_DRY_RC: the dry run (pull_stats) fails with FAKE_DRY_OUT on stderr.
if [ -n "\${FAKE_DRY_RC:-}" ]; then
  for a in "\$@"; do [ "\$a" = --dry-run ] && { printf '%s\\n' "\$FAKE_DRY_OUT" >&2; exit "\$FAKE_DRY_RC"; }; done
fi
for a in "\$@"; do case "\$a" in --list-only|--dry-run) exec "$REAL_RSYNC" "\$@" ;; esac; done
if [ -n "\${FAKE_TRAILING_BLANK:-}" ]; then "$REAL_RSYNC" "\$@"; rc=\$?; echo; echo; exit \$rc; fi
if [ "\${FAKE_PULL_RC:-0}" != 0 ]; then
  eval dest=\\\${\$#}
  mkdir -p "\$dest" && echo partial > "\$dest/partial-file"
  [ -z "\${FAKE_PULL_OUT:-}" ] || printf '%s\\n' "\$FAKE_PULL_OUT"
  exit "\$FAKE_PULL_RC"
fi
exec "$REAL_RSYNC" "\$@"
STUB
chmod +x "$WORK/bin/rsync"
# df wrapper: the disk the script sees. FAKE_DF_SIZE / FAKE_DF_AVAIL in bytes;
# FAKE_DF_SIZE=unreadable prints no usable line. Every test gets a large
# disk unless it says otherwise, so the host's own disk never decides a test.
cat > "$WORK/bin/df" <<'STUB'
#!/bin/sh
[ "${FAKE_DF_SIZE:-}" = unreadable ] && { echo "df: cannot read"; exit 1; }
echo "Filesystem 1-blocks Used Available Capacity Mounted"
echo "fake ${FAKE_DF_SIZE} $((FAKE_DF_SIZE - FAKE_DF_AVAIL)) ${FAKE_DF_AVAIL} 50% /"
STUB
chmod +x "$WORK/bin/df"
export FAKE_DF_SIZE=1000000000000 FAKE_DF_AVAIL=900000000000

# A mail volume: stalwart/ (RocksDB-like files) + bulwark/.
make_source() {
  local s="$1"
  mkdir -p "$s/stalwart" "$s/bulwark/admin"
  echo CURRENT > "$s/stalwart/CURRENT"
  head -c 4096 /dev/urandom > "$s/stalwart/000001.blob"
  head -c 4096 /dev/urandom > "$s/stalwart/000002.blob"
  echo '{"admin":true}' > "$s/bulwark/admin/admin.json"
}

# pass <standby> <source> [extra env...] — one one-shot pass; prints the exit code.
pass_once() {
  local d="$1" s="$2"; shift 2
  env PATH="$WORK/bin:$PATH" STANDBY_DIR="$d" PUBLISHER_RSYNC_URL="$s/" \
    LOOP_INTERVAL_SECONDS=0 NODE_NAME=n1 STANDBY_SETTINGS_DIR="$WORK/no-settings" "$@" \
    sh "$SCRIPT" >>"$d.log" 2>&1
  echo $?
}

cur()   { realpath -e "$1/current" 2>/dev/null; }
gens()  { find "$1/gen" -mindepth 1 -maxdepth 1 -type d ! -name next 2>/dev/null | wc -l | tr -d ' '; }
inode() { stat -c %i "$1"; }
marker() { cat "$1/.standby-complete" 2>/dev/null; }

echo "── standby-replicate.sh: generations ──"

S="$WORK/src"; D="$WORK/standby"; make_source "$S"
t0=$(date +%s)
check "first pass succeeds" "0" "$(pass_once "$D" "$S")"
t1=$(date +%s)
truthy "current points at a generation holding the copy" '[ -f "$(cur "$D")/stalwart/CURRENT" ] && [ -f "$(cur "$D")/bulwark/admin/admin.json" ]'
truthy "stable reader paths resolve through current" '[ -L "$D/stalwart" ] && [ "$(realpath "$D/stalwart")" = "$(cur "$D")/stalwart" ]'
m=$(marker "$D")
truthy "the marker is the epoch the pass started (= the generation's name)" '[[ "$m" =~ ^[0-9]{10}$ ]] && [ "$m" -ge "$t0" ] && [ "$m" -le "$t1" ] && [ "$(basename "$(cur "$D")")" = "$m" ]'
truthy "no gen/next is left after a successful pass" '[ ! -e "$D/gen/next" ]'
truthy "the read lock file exists for restores" '[ -f "$D/.lock" ]'

ino_unchanged=$(inode "$(cur "$D")/stalwart/000001.blob")
first_gen=$(cur "$D")
sleep 1
head -c 5000 /dev/urandom > "$S/stalwart/000002.blob"      # changed
head -c 2048 /dev/urandom > "$S/stalwart/000003.blob"      # new
rm "$S/bulwark/admin/admin.json"; echo '{"admin":2}' > "$S/bulwark/admin/admin.json"
check "second pass succeeds" "0" "$(pass_once "$D" "$S")"
c=$(cur "$D")
truthy "current moved to a new generation" '[ "$c" != "$first_gen" ]'
check "an unchanged file is a hard link to the previous generation (same inode)" "$ino_unchanged" "$(inode "$c/stalwart/000001.blob")"
truthy "changed and new files are in the new copy" 'cmp -s "$S/stalwart/000002.blob" "$c/stalwart/000002.blob" && [ -f "$c/stalwart/000003.blob" ] && grep -q 2 "$c/bulwark/admin/admin.json"'
check "the previous generation is pruned when no restore holds the lock" "1" "$(gens "$D")"

rm "$S/stalwart/000003.blob"
check "third pass succeeds" "0" "$(pass_once "$D" "$S")"
truthy "a file deleted at the source is gone from the copy" '[ ! -e "$(cur "$D")/stalwart/000003.blob" ]'

echo "── failure, resume, silent publisher ──"
before_cur=$(cur "$D"); before_marker=$(marker "$D")
head -c 3000 /dev/urandom > "$S/stalwart/000004.blob"
check "a pull that fails mid-way exits 1" "1" "$(pass_once "$D" "$S" FAKE_PULL_RC=23)"
check "…and leaves current where it was" "$before_cur" "$(cur "$D")"
check "…and keeps the marker" "$before_marker" "$(marker "$D")"
truthy "…and keeps the partial gen/next for the next pass to resume" '[ -f "$D/gen/next/partial-file" ]'
check "the next pass completes" "0" "$(pass_once "$D" "$S")"
truthy "…promoting a copy that has the new file" '[ -f "$(cur "$D")/stalwart/000004.blob" ] && [ ! -e "$D/gen/next" ]'
truthy "…and resyncing away the partial leftovers (--delete)" '[ ! -e "$(cur "$D")/partial-file" ]'

before_cur=$(cur "$D"); before_marker=$(marker "$D")
check "publisher not answering → exit 1" "1" "$(pass_once "$D" "$WORK/no-such-publisher")"
check "…current untouched" "$before_cur" "$(cur "$D")"
check "…marker untouched" "$before_marker" "$(marker "$D")"

echo "── a restore holding the read lock ──"
held=$(cur "$D")
flock -s "$D/.lock" sleep 4 & reader=$!
sleep 0.5
head -c 1000 /dev/urandom > "$S/stalwart/000005.blob"
check "a pass while a restore reads still succeeds" "0" "$(pass_once "$D" "$S")"
truthy "…and swaps current to the new copy" '[ "$(cur "$D")" != "$held" ]'
truthy "…but keeps the generation the restore may be reading" '[ -d "$held" ]'
wait "$reader"
check "once the restore is done, the next pass prunes it" "0" "$(pass_once "$D" "$S")"
truthy "…leaving one generation" '[ "$(gens "$D")" = 1 ] && [ ! -d "$held" ]'

echo "── adopting the old in-place layout ──"
L="$WORK/legacy"; mkdir -p "$L"
"$REAL_RSYNC" -a "$S/" "$L/"                        # what the old script left behind
echo 1700000000 > "$L/.standby-complete"
legacy_ino=$(inode "$L/stalwart/000001.blob")
check "a silent publisher leaves the old layout alone" "1" "$(pass_once "$L" "$WORK/no-such-publisher")"
truthy "…stalwart/ is still a real directory" '[ -d "$L/stalwart" ] && [ ! -L "$L/stalwart" ]'
check "with the publisher answering, the pass succeeds" "0" "$(pass_once "$L" "$S")"
truthy "stalwart/ and bulwark/ are now links into current" '[ -L "$L/stalwart" ] && [ -L "$L/bulwark" ] && [ -f "$L/stalwart/CURRENT" ]'
check "the old copy was adopted by rename — unchanged files keep their inode" "$legacy_ino" "$(inode "$(cur "$L")/stalwart/000001.blob")"
truthy "the adopting log line names the old marker" 'grep -q "adopted the previous copy as generation 1700000000" "$L.log"'

P="$WORK/legacy-partial"; mkdir -p "$P"
"$REAL_RSYNC" -a "$S/stalwart/" "$P/stalwart/"       # interrupted old pass: no marker
check "an old copy without a marker is resumed as the base" "0" "$(pass_once "$P" "$S")"
truthy "…and promoted complete" '[ -f "$(cur "$P")/bulwark/admin/admin.json" ] && grep -q "adopted an incomplete previous copy" "$P.log"'

echo "── interrupted adoption of the old layout ──"
H="$WORK/legacy-half"; mkdir -p "$H"
"$REAL_RSYNC" -a "$S/" "$H/"
echo 1700000001 > "$H/.standby-complete"
mkdir -p "$H/gen/1700000001" && mv "$H/stalwart" "$H/gen/1700000001/"   # crashed after the first rename
check "a pass finishes an adoption interrupted between its two renames" "0" "$(pass_once "$H" "$S")"
truthy "…both halves end up in the copy, bulwark/ is a link again" '[ -L "$H/bulwark" ] && [ -f "$H/bulwark/admin/admin.json" ] && [ -f "$H/stalwart/CURRENT" ]'

echo "── a failing step inside the DaemonSet loop ends the pass there ──"
# loop_once <dir> <stub-dir> — one DaemonSet-mode pass (killed while it sleeps).
loop_once() {
  env PATH="$2:$WORK/bin:$PATH" STANDBY_DIR="$1" PUBLISHER_RSYNC_URL="$S/" LOOP_INTERVAL_SECONDS=100 \
    NODE_NAME=n1 STANDBY_SETTINGS_DIR="$WORK/no-settings" timeout 4 sh "$SCRIPT" > "$1.loop.log" 2>&1
}
REAL_MV=$(command -v mv); REAL_LN=$(command -v ln)
mkdir -p "$WORK/stub-mv" "$WORK/stub-ln"
printf '#!/bin/sh\ncase "$*" in *gen/next*) exit 1 ;; esac\nexec %s "$@"\n' "$REAL_MV" > "$WORK/stub-mv/mv"
printf '#!/bin/sh\ncase "$*" in *current/stalwart*) exit 1 ;; esac\nexec %s "$@"\n' "$REAL_LN" > "$WORK/stub-ln/ln"
chmod +x "$WORK/stub-mv/mv" "$WORK/stub-ln/ln"
F1="$WORK/fail-promote"; mkdir -p "$F1"; loop_once "$F1" "$WORK/stub-mv"
truthy "promotion fails → no current, no marker" '[ ! -e "$F1/current" ] && [ ! -e "$F1/.standby-complete" ]'
truthy "…the loop reports the failed iteration" 'grep -q "iteration failed" "$F1.loop.log" && grep -q "could not promote gen/next" "$F1.loop.log"'
F2="$WORK/fail-unchecked"; mkdir -p "$F2"; loop_once "$F2" "$WORK/stub-ln"
truthy "an unchecked step failing (errexit) ends the pass before any promotion" '[ ! -e "$F2/current" ] && [ ! -e "$F2/.standby-complete" ] && grep -q "iteration failed" "$F2.loop.log"'

echo "── one writer at a time ──"
W="$WORK/writer"; mkdir -p "$W"
flock "$W/.writer.lock" sleep 3 & holder=$!
sleep 0.5
check "a one-shot pass gives up when another pass holds the lock past the wait" "1" "$(pass_once "$W" "$S" WRITER_LOCK_WAIT_SECONDS=1)"
truthy "…saying so" 'grep -q "another pass held the lock" "$W.log"'
check "with a long enough wait it runs after the other pass" "0" "$(pass_once "$W" "$S" WRITER_LOCK_WAIT_SECONDS=20)"
wait "$holder"
flock "$W/.writer.lock" sleep 3 & holder=$!
sleep 0.5
env PATH="$WORK/bin:$PATH" STANDBY_DIR="$W" PUBLISHER_RSYNC_URL="$S/" LOOP_INTERVAL_SECONDS=100 \
  STANDBY_SETTINGS_DIR="$WORK/no-settings" timeout 2 sh "$SCRIPT" > "$W.loop.log" 2>&1
truthy "the DaemonSet loop skips a turn while another pass runs" 'grep -q "skipping this turn" "$W.loop.log"'
wait "$holder"

echo "── bandwidth limit ──"
B="$WORK/bw"; mkdir -p "$B" "$WORK/settings"
echo 30m > "$WORK/settings/bwlimit"
check "a pass with bwlimit=30m succeeds" "0" "$(pass_once "$B" "$S" STANDBY_SETTINGS_DIR="$WORK/settings" RSYNC_ARGS_LOG="$WORK/args1")"
truthy "…and passes --bwlimit=30m to the pull" 'grep -v -e --list-only -e --dry-run "$WORK/args1" | grep -q -- "--bwlimit=30m"'
echo '30m; rm -rf /' > "$WORK/settings/bwlimit"
check "an invalid bwlimit does not stop the pass" "0" "$(pass_once "$B" "$S" STANDBY_SETTINGS_DIR="$WORK/settings" RSYNC_ARGS_LOG="$WORK/args2")"
truthy "…is not passed to rsync" '! grep -q -- "--bwlimit" "$WORK/args2"'
truthy "…and is reported" 'grep -q "ignoring invalid bwlimit" "$B.log"'
check "no settings → no limit" "0" "$(pass_once "$B" "$S" RSYNC_ARGS_LOG="$WORK/args3")"
truthy "…no --bwlimit" '! grep -q -- "--bwlimit" "$WORK/args3"'

echo "── a first copy reports its progress ──"
# curl stub: records each POST's URL and body; answers FAKE_HTTP_CODE (200).
cat > "$WORK/bin/curl" <<'STUB'
#!/bin/sh
url=""; body=""; w=""
while [ $# -gt 0 ]; do
  case "$1" in
    -d) body="$2"; shift ;;
    -w) w=1; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
# printf, not echo: sh's echo would turn the JSON's \\ into one backslash.
printf '%s %s\n' "$url" "$body" >> "${CURL_LOG:-/dev/null}"
[ -z "$w" ] || printf '%s' "${FAKE_HTTP_CODE:-200}"
STUB
chmod +x "$WORK/bin/curl"
# loop_pass <dir> [env...] — one DaemonSet-mode pass with an API token (killed while it sleeps).
loop_pass() {
  local d="$1"; shift
  env PATH="$WORK/bin:$PATH" STANDBY_DIR="$d" PUBLISHER_RSYNC_URL="$S/" LOOP_INTERVAL_SECONDS=100 \
    NODE_NAME=n1 STANDBY_SETTINGS_DIR="$WORK/no-settings" PLATFORM_API_TOKEN=t PLATFORM_API_URL=http://api.test \
    PROGRESS_REPORT_SECONDS=0 CURL_LOG="$d.curl" RSYNC_ARGS_LOG="$d.args" "$@" timeout 12 sh "$SCRIPT" > "$d.loop.log" 2>&1
}
head -c 300000 /dev/urandom > "$S/stalwart/000006.blob"
G="$WORK/first"; mkdir -p "$G"; loop_pass "$G"
truthy "the first copy is promoted" '[ -f "$(cur "$G")/stalwart/000006.blob" ]'
truthy "…its pull asked rsync for overall progress over the whole file list" 'grep -v -e --list-only -e --dry-run "$G.args" | grep -q -- "--info=progress2 --no-inc-recursive"'
truthy "…it posted its progress to platform-api" 'grep -q "^http://api.test/api/v1/internal/mail/standby-replicate-progress {\"node\":\"n1\",\"bytes\":[0-9]*,\"percent\":[0-9]*}" "$G.curl"'
check "…100% exactly once" "1" "$(grep -c '"percent":100}' "$G.curl")"
truthy "…then its report, as before" 'grep -q "standby-replicate-report" "$G.curl"'
truthy "…and no progress line reached the log" '! grep -q "to-chk=" "$G.loop.log"'
: > "$G.curl"; : > "$G.args"
head -c 1000 /dev/urandom > "$S/stalwart/000007.blob"
loop_pass "$G"
truthy "a later pass links from the copy and reports no progress" 'grep -v -e --list-only -e --dry-run "$G.args" | grep -q -- "--link-dest" && ! grep -q -- "--info=progress2" "$G.args" && ! grep -q "standby-replicate-progress" "$G.curl"'
F3="$WORK/first-fails"; mkdir -p "$F3"; loop_pass "$F3" FAKE_PULL_RC=23
truthy "a first copy whose pull fails promotes nothing" '[ ! -e "$F3/current" ] && [ ! -e "$F3/.standby-complete" ]'
truthy "…and says so with rsync's exit code" 'grep -q "rsync FAILED (exit 23)" "$F3.loop.log" && grep -q "iteration failed" "$F3.loop.log"'
# A copy slowed to ~6 s: its progress must arrive while it runs, not all at its end.
SLOW="$WORK/slow-src"; mkdir -p "$SLOW/stalwart" "$WORK/slow-settings"
head -c 6000000 /dev/urandom > "$SLOW/stalwart/big.blob"; echo 1m > "$WORK/slow-settings/bwlimit"
SL="$WORK/slow"; mkdir -p "$SL"
loop_pass "$SL" PUBLISHER_RSYNC_URL="$SLOW/" STANDBY_SETTINGS_DIR="$WORK/slow-settings" PROGRESS_REPORT_SECONDS=1
mid=$(grep -c '"percent":\([1-9]\|[1-9][0-9]\)}' "$SL.curl")
truthy "a slow first copy posts its progress while it runs (${mid} posts between 1 and 99%)" '[ "$mid" -ge 2 ]'
TB="$WORK/trailing-blank"; mkdir -p "$TB"; loop_pass "$TB" FAKE_TRAILING_BLANK=1 PROGRESS_REPORT_SECONDS=abc
truthy "rsync output ending in blank lines (and a malformed report interval) still promotes the first copy" '[ -f "$(cur "$TB")/stalwart/CURRENT" ] && grep -q "standby-replicate-report" "$TB.curl" && ! ls "$TB"/.rsync-rc.* >/dev/null 2>&1'
O="$WORK/one-shot"; mkdir -p "$O"
check "a one-shot pass (the planned-move final sync) still succeeds" "0" "$(pass_once "$O" "$S" PLATFORM_API_TOKEN=t PLATFORM_API_URL=http://api.test CURL_LOG="$O.curl" RSYNC_ARGS_LOG="$O.args")"
truthy "…and reports no progress" '! grep -q -- "--info=progress2" "$O.args" && ! grep -q "standby-replicate-progress" "$O.curl"'

echo "── disk space: a second copy only when the disk has room ──"
# A 1 MB disk where 20% (200 KB) must stay free. The store's two big files
# are rewritten below, as Stalwart's nightly purge rewrites its store.
pulls() { grep -v -e --list-only -e --dry-run "$1"; }
SP="$WORK/space-src"; make_source "$SP"
head -c 100000 /dev/urandom > "$SP/stalwart/000010.blob"
head -c 100000 /dev/urandom > "$SP/stalwart/000011.blob"
SD="$WORK/space"; mkdir -p "$SD"
check "a pass with room for a second copy succeeds" "0" "$(pass_once "$SD" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=700000)"
keep_ino=$(inode "$(cur "$SD")/stalwart/000001.blob"); old_gen=$(cur "$SD")
sleep 1
head -c 100000 /dev/urandom > "$SP/stalwart/000010.blob"; head -c 100000 /dev/urandom > "$SP/stalwart/000011.blob"
before_marker=$(marker "$SD")
check "the same rewrite with too little room for a second copy still succeeds" "0" \
  "$(pass_once "$SD" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=350000 RSYNC_ARGS_LOG="$WORK/sp-args1")"
truthy "…by giving up the current copy first, and saying so" 'grep -q "giving up the current copy and rebuilding it in place" "$SD.log" && grep -q "gave up generation $(basename "$old_gen")" "$SD.log"'
truthy "…the pull deletes first and links from nothing" 'pulls "$WORK/sp-args1" | grep -q -- --delete-before && ! pulls "$WORK/sp-args1" | grep -q -- --link-dest'
truthy "…the rebuilt copy has the rewritten files" 'cmp -s "$SP/stalwart/000010.blob" "$(cur "$SD")/stalwart/000010.blob" && cmp -s "$SP/stalwart/000011.blob" "$(cur "$SD")/stalwart/000011.blob"'
check "…an unchanged file was kept, not downloaded again (same inode)" "$keep_ino" "$(inode "$(cur "$SD")/stalwart/000001.blob")"
truthy "…one generation, a new marker, no rebuild flag" '[ "$(gens "$SD")" = 1 ] && [ ! -d "$old_gen" ] && [ "$(marker "$SD")" != "$before_marker" ] && [ "$(marker "$SD")" = "$(basename "$(cur "$SD")")" ] && [ ! -e "$SD/.rebuilding" ]'

sleep 1
head -c 100000 /dev/urandom > "$SP/stalwart/000010.blob"; head -c 100000 /dev/urandom > "$SP/stalwart/000011.blob"
check "a rebuild in place whose pull fails exits 1" "1" "$(pass_once "$SD" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=350000 FAKE_PULL_RC=23)"
truthy "…leaves no current copy and no marker" '[ ! -e "$SD/current" ] && [ ! -e "$SD/.standby-complete" ]'
truthy "…keeps the old files in gen/next as the base, and the rebuild flag" '[ -f "$SD/gen/next/stalwart/000001.blob" ] && [ -e "$SD/.rebuilding" ]'
truthy "…and says there is no standby copy" 'grep -q "still no standby copy" "$SD.log"'
truthy "…and keeps that in the reason it would post" 'grep -qx "rsync exit 23 — there is no standby copy until a rebuild succeeds" "$SD/.pass-failure"'
check "…so a restore does not use the half-built copy" "none" "$(STANDBY_DIR="$SD" sh "$REPO_ROOT/images/tenant-backup-tools/standby-restore-pick.sh" stalwart CURRENT 2>/dev/null)"
: > "$SD.curl"
loop_pass "$SD" PUBLISHER_RSYNC_URL="$SP/" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=350000 CURL_LOG="$SD.curl"
truthy "the next pass resumes the rebuild and promotes it" '[ -f "$(cur "$SD")/stalwart/CURRENT" ] && cmp -s "$SP/stalwart/000010.blob" "$(cur "$SD")/stalwart/000010.blob" && [ ! -e "$SD/.rebuilding" ] && [ -n "$(marker "$SD")" ]'
truthy "…as a rebuild, not as a first copy (no progress posts)" 'grep -q "rebuilding the standby copy in place" "$SD.loop.log" && ! grep -q "first copy on this node" "$SD.loop.log" && ! grep -q "standby-replicate-progress" "$SD.curl"'
check "…and the restore uses it again" "standby" "$(STANDBY_DIR="$SD" sh "$REPO_ROOT/images/tenant-backup-tools/standby-restore-pick.sh" stalwart CURRENT 2>/dev/null | cut -d' ' -f1)"

sleep 1
head -c 100000 /dev/urandom > "$SP/stalwart/000010.blob"
before_cur=$(cur "$SD"); before_marker=$(marker "$SD")
check "with not even room for one copy, the pass exits 1" "1" "$(pass_once "$SD" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=150000 RSYNC_ARGS_LOG="$WORK/sp-args2")"
truthy "…says so" 'grep -q "NOT ENOUGH DISK" "$SD.log"'
truthy "…and touches nothing: same copy, same marker, no pull" '[ "$(cur "$SD")" = "$before_cur" ] && [ "$(marker "$SD")" = "$before_marker" ] && [ -z "$(pulls "$WORK/sp-args2")" ]'

head -c 100000 /dev/urandom > "$SP/stalwart/000011.blob"   # both big files rewritten again
flock -s "$SD/.lock" sleep 4 & reader=$!
sleep 0.5
check "a restore reading the copy blocks a rebuild in place (exit 1)" "1" "$(pass_once "$SD" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=350000)"
truthy "…the copy it reads stays" '[ "$(cur "$SD")" = "$before_cur" ] && [ "$(marker "$SD")" = "$before_marker" ] && grep -q "a restore is reading the standby copy — not rebuilding" "$SD.log"'
wait "$reader"

N="$WORK/space-first"; mkdir -p "$N"
check "a first copy that cannot fit is not started (exit 1)" "1" "$(pass_once "$N" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=150000 RSYNC_ARGS_LOG="$WORK/sp-args3")"
truthy "…no pull, no copy" '[ -z "$(pulls "$WORK/sp-args3")" ] && [ ! -e "$N/current" ]'
U="$WORK/space-unreadable"; mkdir -p "$U"
check "an unreadable free-space figure stops the pass (exit 1)" "1" "$(pass_once "$U" "$SP" FAKE_DF_SIZE=unreadable RSYNC_ARGS_LOG="$WORK/sp-args4")"
truthy "…says why, pulls nothing" 'grep -q "could not read this disk.s free space" "$U.log" && [ -z "$(pulls "$WORK/sp-args4")" ]'
V="$WORK/space-bad-percent"; mkdir -p "$V"
check "an invalid STANDBY_MIN_FREE_PERCENT (150) falls back to 20" "0" "$(pass_once "$V" "$SP" FAKE_DF_SIZE=1000000 FAKE_DF_AVAIL=700000 STANDBY_MIN_FREE_PERCENT=150)"

echo "── a failed pass says why ──"
# body <curl-log> — the JSON body of the failure post, or nothing.
body() { grep "^http://api.test/api/v1/internal/mail/standby-replicate-failure " "$1" | head -n 1 | cut -d' ' -f2-; }
# field <json> <key> — one field, parsed as JSON (a body that is not JSON fails).
field() { python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$1" "$2" 2>/dev/null; }
RS="$WORK/reason-src"; make_source "$RS"
if [ "$(id -u)" != 0 ]; then
  # A real rsync on a file its reader may not open: the case that failed every pass.
  echo key > "$RS/bulwark/admin/plugin-signing.key"; chmod 000 "$RS/bulwark/admin/plugin-signing.key"
  R1="$WORK/reason-perm"; mkdir -p "$R1"; loop_pass "$R1" PUBLISHER_RSYNC_URL="$RS/"
  b=$(body "$R1.curl")
  check "an unreadable file: the failure post is JSON for this node" "n1" "$(field "$b" node)"
  r=$(field "$b" reason)
  truthy "…its reason is rsync's exit and the file it could not open: [$r]" '[[ "$r" == "rsync exit 23: send_files failed to open \"$RS/bulwark/admin/plugin-signing.key\": Permission denied (13)" ]]'
  truthy "…the log's FAILED line says the same" 'grep -q "rsync FAILED (exit 23: send_files failed to open" "$R1.loop.log"'
  truthy "…no report of a copy was posted" '! grep -q "standby-replicate-report" "$R1.curl"'
  chmod 600 "$RS/bulwark/admin/plugin-signing.key"; : > "$R1.curl"
  loop_pass "$R1" PUBLISHER_RSYNC_URL="$RS/"
  truthy "once the file is readable the next pass reports its copy and no failure" 'grep -q "standby-replicate-report" "$R1.curl" && [ -z "$(body "$R1.curl")" ]'
else
  echo "  SKIP the unreadable-file case: root reads every file"
fi
R2="$WORK/reason-refused"; mkdir -p "$R2"; loop_pass "$R2" PUBLISHER_RSYNC_URL="$WORK/no-such-publisher/"
r=$(field "$(body "$R2.curl")" reason)
truthy "a publisher that does not answer: the reason says so, with rsync's error: [$r]" '[[ "$r" == "the publisher (the rsync sidecar of the mail pod) did not answer: rsync exit 23: change_dir \"$WORK/no-such-publisher\" failed: No such file or directory (2)" ]]'
R3="$WORK/reason-daemon"; mkdir -p "$R3"
loop_pass "$R3" PUBLISHER_RSYNC_URL="$RS/" FAKE_PULL_RC=5 FAKE_PULL_OUT='@ERROR: setgroups failed
rsync error: error starting client-server protocol (code 5) at main.c(1954) [Receiver=3.5.0]'
check "a daemon @ERROR is the reason, not rsync's summary line" "rsync exit 5: @ERROR: setgroups failed" "$(field "$(body "$R3.curl")" reason)"
check "…the first failed pass in a row" "1" "$(field "$(body "$R3.curl")" passes)"
since1=$(field "$(body "$R3.curl")" since)
truthy "…since when, as an ISO time a moment ago: [$since1]" '[ $(( $(date +%s) - $(date -d "$since1" +%s) )) -lt 60 ] && [[ "$since1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]'
: > "$R3.curl"; sleep 1
loop_pass "$R3" PUBLISHER_RSYNC_URL="$RS/" FAKE_PULL_RC=5 FAKE_PULL_OUT='@ERROR: setgroups failed'
check "the next failed pass counts on: 2" "2" "$(field "$(body "$R3.curl")" passes)"
check "…and keeps when the run began" "$since1" "$(field "$(body "$R3.curl")" since)"
: > "$R3.curl"; loop_pass "$R3" PUBLISHER_RSYNC_URL="$RS/"
truthy "a pass that refreshes the copy ends the run" 'grep -q "standby-replicate-report" "$R3.curl" && [ ! -e "$R3/.failed-passes" ]'
: > "$R3.curl"; loop_pass "$R3" PUBLISHER_RSYNC_URL="$RS/" FAKE_PULL_RC=5 FAKE_PULL_OUT='@ERROR: setgroups failed'
check "…so the next failure starts again at 1" "1" "$(field "$(body "$R3.curl")" passes)"
RH="$WORK/reason-refused-post"; mkdir -p "$RH"
loop_pass "$RH" PUBLISHER_RSYNC_URL="$RS/" FAKE_PULL_RC=5 FAKE_PULL_OUT='@ERROR: setgroups failed' FAKE_HTTP_CODE=404
truthy "platform-api refusing the post (an older one: 404) is logged, not fatal" 'grep -q "failure report to platform-api failed (HTTP 404, non-fatal)" "$RH.loop.log"'
loop_pass "$RH" PUBLISHER_RSYNC_URL="$RS/" FAKE_HTTP_CODE=401
truthy "…as is a refused report of a copy" 'grep -q "report to platform-api failed (HTTP 401, non-fatal)" "$RH.loop.log" && [ -L "$RH/current" ]'
RD="$WORK/reason-dry-run"; mkdir -p "$RD"
loop_pass "$RD" PUBLISHER_RSYNC_URL="$RS/" FAKE_DRY_RC=10 FAKE_DRY_OUT='rsync: [Receiver] failed to connect to publisher (10.0.0.1): Connection refused (111)
rsync error: error in socket IO (code 10) at clientserver.c(139) [Receiver=3.5.0]'
check "a dry run that gives no totals says why, with rsync's error" \
  "the dry run of the pull gave no totals, so no pass was started: rsync failed to connect to publisher (10.0.0.1): Connection refused (111)" \
  "$(field "$(body "$RD.curl")" reason)"
R4="$WORK/reason-summary"; mkdir -p "$R4"
loop_pass "$R4" PUBLISHER_RSYNC_URL="$RS/" FAKE_PULL_RC=30 FAKE_PULL_OUT='rsync error: timeout in data send/receive (code 30) at io.c(201) [Receiver=3.5.0]'
check "with only rsync's summary line, that line without its source location" "rsync exit 30: error: timeout in data send/receive (code 30)" "$(field "$(body "$R4.curl")" reason)"
R5="$WORK/reason-many"; mkdir -p "$R5"
loop_pass "$R5" PUBLISHER_RSYNC_URL="$RS/" FAKE_PULL_RC=23 FAKE_PULL_OUT='rsync: [sender] send_files failed to open "a\b" (in mail-stack): Permission denied (13)
rsync: [sender] send_files failed to open "c" (in mail-stack): Permission denied (13)
rsync: [sender] send_files failed to open "d" (in mail-stack): Permission denied (13)
rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1956) [generator=3.5.0]'
check "several files: the first, a count of the rest, and a backslash and quotes kept as JSON" \
  'rsync exit 23: send_files failed to open "a\b" (in mail-stack): Permission denied (13) (and 2 more)' \
  "$(field "$(body "$R5.curl")" reason)"
R6="$WORK/reason-disk"; mkdir -p "$R6"
loop_pass "$R6" PUBLISHER_RSYNC_URL="$RS/" FAKE_DF_SIZE=1000 FAKE_DF_AVAIL=100
truthy "too little disk: the reason says so" '[[ "$(field "$(body "$R6.curl")" reason)" == "not enough disk: the mail store is "*"; grow this node'"'"'s disk" ]]'
R7="$WORK/reason-unexpected"; mkdir -p "$R7"
env PATH="$WORK/stub-ln:$WORK/bin:$PATH" STANDBY_DIR="$R7" PUBLISHER_RSYNC_URL="$RS/" LOOP_INTERVAL_SECONDS=100 \
  NODE_NAME=n1 STANDBY_SETTINGS_DIR="$WORK/no-settings" PLATFORM_API_TOKEN=t PLATFORM_API_URL=http://api.test \
  CURL_LOG="$R7.curl" timeout 6 sh "$SCRIPT" > "$R7.loop.log" 2>&1
check "a step failing with nothing recorded (errexit) is still reported" \
  "the pass stopped at an unexpected error (exit 1); the copier log on this node has it" "$(field "$(body "$R7.curl")" reason)"
R8="$WORK/reason-no-token"; mkdir -p "$R8"
env PATH="$WORK/bin:$PATH" STANDBY_DIR="$R8" PUBLISHER_RSYNC_URL="$WORK/no-such-publisher/" LOOP_INTERVAL_SECONDS=100 \
  NODE_NAME=n1 STANDBY_SETTINGS_DIR="$WORK/no-settings" CURL_LOG="$R8.curl" timeout 4 sh "$SCRIPT" > "$R8.loop.log" 2>&1
truthy "without a token nothing is posted" '[ ! -s "$R8.curl" ] && grep -q "iteration failed" "$R8.loop.log"'
R9="$WORK/reason-one-shot"; mkdir -p "$R9"
check "a one-shot pass that fails exits 1" "1" "$(pass_once "$R9" "$RS" PLATFORM_API_TOKEN=t PLATFORM_API_URL=http://api.test CURL_LOG="$R9.curl" FAKE_PULL_RC=5 FAKE_PULL_OUT='@ERROR: setgroups failed')"
truthy "…its FAILED line carries the reason (the final sync shows that line), and it posts nothing" 'grep -q "rsync FAILED (exit 5: @ERROR: setgroups failed)" "$R9.log" && [ ! -s "$R9.curl" ]'

echo "── report + defaults ──"
truthy "the OK line reports the current generation's size and name" 'grep -E "OK \([0-9]+s, [0-9]+ bytes, [0-9]+ files, generation [0-9]+" "$D.log" >/dev/null'
grep -q 'STANDBY_DIR="${STANDBY_DIR:-/standby-data}"' "$SCRIPT" \
  && ok "the pod default stays /standby-data" || bad "the pod default stays /standby-data"

echo
echo "standby-replicate: ${pass} passed, ${fail} failed"
[[ "$fail" -eq 0 ]]

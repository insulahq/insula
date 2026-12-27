#!/bin/sh
# Daily graceful recycle of vmsingle, and reload of its ingestion configs on
# change — the `recycler` sidecar in vmsingle.yaml runs this script.
#
# WHY: vmsingle's resident memory grows with UPTIME, independently of load.
# Two mechanisms are known, more may exist; recycling bounds all of them by
# the interval instead of by how long the process happens to live:
#   - Write buffers are allocated per CPU shard PER MONTHLY PARTITION and
#     kept until that partition ages out of retention, so a process that
#     lives across a month boundary holds two sets (v1.148.0
#     lib/storage/raw_row.go: 8 MiB per shard). Measured: +32.7 MiB at
#     00:00 UTC on the 1st with 4 shards.
#   - The live Go heap creeps upward at constant series count and constant
#     scrape targets (measured 1.8-3.8 MiB/day, not yet attributed).
# Without a ceiling on uptime, either one eventually meets the memory limit,
# and the kill erases the unflushed tail of data that would explain it.
#
# HOW: SIGTERM to the vmsingle process. vmsingle shuts down gracefully on
# SIGTERM — stops scraping, then vmstorage.Stop() flushes every in-memory
# row to disk (partition.MustClose -> flushInmemoryRowsToFiles) — and exits
# 0. The kubelet restarts the CONTAINER in place: same pod, same volume,
# same node. Deleting the pod instead would start a second vmsingle against
# the RWO volume before the first released the storage lock, and a
# `kubectl rollout restart` is reverted by Flux.
#
# Cost: one scrape interval with no samples per day. Stored data is not lost.
# The pod's restart counter rises by one per day; the container's last state
# reads `Completed`, exit 0 — distinct from an OOM (137).
#
# CONFIGURE: RECYCLE_AT_UTC on the sidecar (vmsingle.yaml), "HH:MM" in UTC.
# "off" (or empty) disables recycling; the sidecar then idles. Override it
# with a kustomize patch in your overlay. Default 22:30 — before 23:00 UTC,
# when vmsingle pre-builds the NEXT day's per-day index for every active
# series (VictoriaMetrics days are UTC on every install), so that hour of
# extra index work runs on a fresh process.
#
# CONFIG RELOAD: vmsingle reads -relabelConfig (read-driven-relabel.yaml) and
# -streamAggr.config (streamaggr-config.yaml) only when it starts or on
# SIGHUP; there is no reload-interval flag for either (v1.158.0). The sidecar
# mounts both ConfigMaps, checks them every minute, and sends SIGHUP once per
# change. Without it a change waited for the next daily recycle: a release
# that taught the availability rules a new metric judged a whole day without
# it. SIGHUP does not restart anything: relabeling switches over, and only
# the stream aggregators whose config changed start again (their first
# interval is skipped, as after a restart). vmsingle logs and keeps the old
# config when it rejects a new one; the next start still reads the new file,
# which CI validates (read-driven-ingestion.test.ts).
#
# The script NEVER exits on bad input: the pod has no readiness probe on this
# container, but a crash-looping sidecar still churns restarts and logs. It
# reports the problem, stops recycling, and keeps watching the configs.
#
# Escaping note: this file is rendered by Flux postBuild substitution,
# which rewrites the braced form of shell variables. Use plain $VAR only.
# No `set -u`: an unset RECYCLE_AT_UTC must not kill the sidecar.
PROC=victoria-metrics-prod
AT=$(printf '%s' "$RECYCLE_AT_UTC" | tr -d ' ')
# Read by vmsingle only when it starts or on SIGHUP (-relabelConfig,
# -streamAggr.config). The scrape config is not watched: vmsingle re-reads
# it itself (-promscrape.configCheckInterval).
WATCHED="/relabel /streamaggr"
TICK=60

# A ConfigMap volume's visible names are symlinks into ..data; the glob
# skips the dot-entries, so each file is read once.
fingerprint() {
  for d in $WATCHED; do cat "$d"/* 2>/dev/null; done | md5sum | cut -d' ' -f1
}

# The next recycle time (epoch), strictly in the future with a minute of
# margin, so a recycle that has just happened is never scheduled again
# for the same minute.
next_recycle() {
  now=$(date -u +%s)
  t=$(date -u -d "$(date -u +%Y-%m-%d) $AT" +%s) || return 1
  while [ "$t" -le $((now + 60)) ]; do t=$((t + 86400)); done
  echo "$t"
}

target=""
case "$AT" in
  ''|off|OFF|Off) echo "recycler: RECYCLE_AT_UTC is off — not recycling" ;;
  [0-1][0-9]:[0-5][0-9]|2[0-3]:[0-5][0-9])
    if target=$(next_recycle); then
      echo "recycler: will recycle $PROC daily at $AT UTC"
      echo "recycler: next recycle $(date -u -d "@$target" '+%Y-%m-%d %H:%M') UTC"
    else
      target=""
      echo "recycler: cannot parse '$AT' — not recycling"
    fi ;;
  *) echo "recycler: RECYCLE_AT_UTC='$AT' is not HH:MM (00:00-23:59, UTC) — not recycling" ;;
esac

loaded=$(fingerprint)
echo "recycler: will send SIGHUP to $PROC when $WATCHED change (checked every $TICK s)"
while :; do
  sleep $TICK
  pid=$(pidof "$PROC" || true)
  current=$(fingerprint)

  if [ -n "$target" ] && [ "$(date -u +%s)" -ge "$target" ]; then
    if [ -z "$pid" ]; then
      echo "recycler: $PROC is not running — skipping this recycle"
    else
      echo "recycler: sending SIGTERM to $PROC (pid $pid); it flushes to disk and exits 0, the kubelet restarts it in place"
      kill -TERM $pid || echo "recycler: kill failed for pid $pid"
    fi
    # The restarted process reads the files as they are now: no SIGHUP.
    loaded=$current
    target=$(next_recycle) || target=""
    [ -n "$target" ] && echo "recycler: next recycle $(date -u -d "@$target" '+%Y-%m-%d %H:%M') UTC"
  elif [ "$current" != "$loaded" ]; then
    if [ -z "$pid" ]; then
      echo "recycler: $WATCHED changed while $PROC is not running — it reads them when it starts"
    elif kill -HUP $pid; then
      echo "recycler: $WATCHED changed — sent SIGHUP to $PROC (pid $pid); it re-reads them and logs any it rejects"
    else
      echo "recycler: $WATCHED changed but SIGHUP failed for pid $pid — the next recycle loads them"
    fi
    # Once per change, whatever the outcome: a config vmsingle rejects
    # is logged by vmsingle, and is not re-sent every minute.
    loaded=$current
  fi
done

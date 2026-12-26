#!/usr/bin/env bash
# Tests host-migration 2026.12.11/0006 (Longhorn's automatic engine upgrade)
# against a stub kubectl: when it writes the setting and when it must not.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
MIG="$HERE/platform/host-migrations/2026.12.11/0006-longhorn-automatic-engine-upgrade.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/bin"; : > "$WORK/kubeconfig"

cat > "$WORK/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"get daemonset longhorn-manager"*) [ "$DS" != error ] || { echo "connection refused"; exit 1; }; printf '%s' "$DS" ;;
  *"rollout status"*) [ "$ROLLED" = 1 ] ;;
  *"get settings.longhorn.io"*) [ -f "$STATE" ] && cat "$STATE" ;;
  *"patch settings.longhorn.io"*) echo patched >> "$PATCHES"; [ "$STUCK" = 1 ] || printf '1' > "$STATE" ;;
  *"get volumes.longhorn.io"*) [ "$VOLS" != error ] || exit 1; printf '%b' "$VOLS" ;;
  *"get backups.longhorn.io"*) [ "$BACKUPS" != error ] || exit 1; printf '%b' "$BACKUPS" ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
STUB
chmod +x "$WORK/bin/kubectl"

E=docker.io/longhornio/longhorn-engine
OK_VOLS="pvc-a|attached|false|$E:v1.12.0\\npvc-b|attached||$E:v1.13.0\\npvc-c|detached||$E:v1.11.1\\npvc-d|detached||\\n"
export VOLS="$OK_VOLS" BACKUPS="backup-a|Completed\\nbackup-b|Error\\n"
pass=0; fail=0
# check <name> <want rc> <want patches> <want text> <image> <setting|-> [rolled] [stuck] [kubeconfig]
check() {
  local rc=0 out n
  rm -f "$WORK/state" "$WORK/patches"; : > "$WORK/patches"
  [ "$6" = - ] || printf '%s' "$6" > "$WORK/state"
  out="$(PATH="$WORK/bin:$PATH" DS="$5" ROLLED="${7:-1}" STUCK="${8:-0}" STATE="$WORK/state" PATCHES="$WORK/patches" \
    HM_KUBECONFIG="${9:-$WORK/kubeconfig}" bash "$MIG" 2>&1)" || rc=$?
  n="$(wc -l < "$WORK/patches")"
  if [ "$rc" = "$2" ] && [ "$n" -eq "$3" ] && grep -q -- "$4" <<<"$out"; then
    echo "  ok: $1"; pass=$((pass + 1))
  else
    echo "  FAIL: $1 (rc=$rc want $2, patches=$n want $3): $out"; fail=$((fail + 1))
  fi
}
new=docker.io/longhornio/longhorn-manager:v1.13.1
check "off (0) is switched on"                 0 1 "0 -> 1"              "$new" 0
check "empty is switched on"                   0 1 "0 -> 1"              "$new" ""
check "an operator's own value stays"          0 0 "already 3"           "$new" 3
check "a second run changes nothing"           0 0 "already 1"           "$new" 1
check "a newer Longhorn is accepted"           0 1 "0 -> 1"              longhornio/longhorn-manager:v1.14.0 0
check "an older Longhorn waits for 0005"       1 0 "not v1.13.1 yet"     longhornio/longhorn-manager:v1.13.0 0
check "a manager still rolling waits"          1 0 "still rolling"       "$new" 0 0
check "no Longhorn is skipped"                 0 0 "no Longhorn"         "" -
check "an unreadable cluster is retried"       1 0 "cannot read the Longhorn version" error 0
check "an unreadable setting is retried"       1 0 "cannot read the setting" "$new" -
check "a write that does not stick fails"      1 1 "after setting it"    "$new" 0 1 1
check "a worker is skipped"                    0 0 "no admin kubeconfig" "$new" 0 1 0 "$WORK/none"

VOLS="${OK_VOLS}pvc-old|attached|false|$E:v1.11.1\\n" \
  check "a volume in use on an engine before 1.12 keeps it off" 1 0 "live: pvc-old(v1.11.1)\." "$new" 0
VOLS="${OK_VOLS}pvc-rev|attached|true|$E:v1.13.0\\n" \
  check "a running revert waits"               1 0 "converge: pvc-rev"   "$new" 0
VOLS="${OK_VOLS}pvc-new|attaching||\\n" \
  check "a volume without a known engine waits" 1 0 "converge: pvc-new"  "$new" 0
BACKUPS="backup-c|InProgress\\n" \
  check "a running backup waits"               1 0 "converge: backup-c"  "$new" 0
VOLS=error    check "unreadable volumes are retried" 1 0 "cannot read the volumes" "$new" 0
BACKUPS=error check "unreadable backups are retried" 1 0 "cannot read the volumes" "$new" 0
VOLS="" BACKUPS="" check "a cluster without volumes is switched on" 0 1 "0 -> 1" "$new" 0

# Fresh installs get the same value.
if grep -q -- '--set defaultSettings.concurrentAutomaticEngineUpgradePerNodeLimit=1 ' "$HERE/scripts/bootstrap.sh"; then
  echo "  ok: bootstrap sets the same value"; pass=$((pass + 1))
else
  echo "  FAIL: bootstrap does not set concurrentAutomaticEngineUpgradePerNodeLimit=1"; fail=$((fail + 1))
fi
echo "longhorn engine migration: ${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]

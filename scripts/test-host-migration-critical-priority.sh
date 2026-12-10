#!/usr/bin/env bash
# Clean-room test for 2026.12.6/0002-critical-priority-for-traefik-and-cert-manager.sh
# against a stateful fake kubectl.
#
# Asserts: (1) Traefik gets system-node-critical and the three cert-manager
# Deployments system-cluster-critical, by a pod-template patch (never a helm
# upgrade); (2) a re-run writes nothing; (3) a workload an operator already
# made critical keeps its class; (4) an absent workload is skipped; (5) no API
# → nothing, exit 0; (6) a refused patch still patches the others, then exits
# non-zero so the converger retries; (7) only a patched Traefik waits for its
# rollout, and a slow rollout is not a failure.
# ok() always succeeds, so `test && ok || no` is a true if/else here.
# shellcheck disable=SC2015
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$HERE/platform/host-migrations/2026.12.6/0002-critical-priority-for-traefik-and-cert-manager.sh"
pass=0; fail=0
ok(){ echo "  ok: $*"; pass=$((pass+1)); }
no(){ echo "  FAIL: $*"; fail=$((fail+1)); }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin"

# State: $S/<ns>__<kind>__<name>/pc (the pod template's priorityClassName; the
# directory = the object exists). $S/api-down, $S/refuse-<name>, $S/slow-rollout
# switch failures on. Every call is logged to $S/calls.
cat > "$WORK/bin/kubectl" <<'FAKE'
#!/usr/bin/env bash
S="$FAKE_STATE"; ns=""; kind=""; name=""; verb=""; json=""; jp=""; args=("$@")
echo "$*" >> "$S/calls"
for ((i=0; i<${#args[@]}; i++)); do
  a="${args[$i]}"
  case "$a" in
    --kubeconfig=*) ;;
    --raw=/readyz) [ -e "$S/api-down" ] && exit 1; exit 0 ;;
    -n) ns="${args[$((i+1))]}"; i=$((i+1)) ;;
    get|patch) verb="$a" ;;
    rollout) [ -e "$S/slow-rollout" ] && exit 1; exit 0 ;;
    daemonset|deployment) kind="$a"; name="${args[$((i+1))]}"; i=$((i+1)) ;;
    -p) json="${args[$((i+1))]}"; i=$((i+1)) ;;
    -o) jp="${args[$((i+1))]}"; i=$((i+1)) ;;
  esac
done
d="$S/${ns}__${kind}__${name}"
[ -d "$d" ] || exit 1
case "$verb" in
  get) [ "$jp" = "jsonpath={.spec.template.spec.priorityClassName}" ] && cat "$d/pc" 2>/dev/null; exit 0 ;;
  patch)
    [ -e "$S/refuse-$name" ] && exit 1
    printf '%s' "$json" | sed -E 's/.*"priorityClassName":"([^"]*)".*/\1/' > "$d/pc"
    echo "$ns/$kind/$name $json" >> "$S/patches" ;;
esac
FAKE
chmod +x "$WORK/bin/kubectl"

# cluster <dir> — a cluster as bootstrap left it: all four at tenant-default.
cluster() {
  rm -rf "$1"; mkdir -p "$1"
  mkdir "$1/traefik__daemonset__traefik"
  for d in cert-manager cert-manager-cainjector cert-manager-webhook; do mkdir "$1/cert-manager__deployment__$d"; done
}
run() { # <state-dir> → exit code; output in <state-dir>.out
  local rc=0
  env -i PATH="$WORK/bin:/usr/bin:/bin" HOME="$WORK" FAKE_STATE="$1" bash "$SCRIPT" > "$1.out" 2>&1 || rc=$?
  echo "$rc"
}
pc() { cat "$1/$2/pc" 2>/dev/null; }

echo "── a cluster as bootstrap left it ──"
A="$WORK/a"; cluster "$A"
[ "$(run "$A")" = 0 ] && ok "exit 0" || no "exit 0 ($(cat "$A.out"))"
[ "$(pc "$A" traefik__daemonset__traefik)" = system-node-critical ] && ok "Traefik → system-node-critical" || no "Traefik class: $(pc "$A" traefik__daemonset__traefik)"
for d in cert-manager cert-manager-cainjector cert-manager-webhook; do
  [ "$(pc "$A" "cert-manager__deployment__$d")" = system-cluster-critical ] && ok "$d → system-cluster-critical" || no "$d class: $(pc "$A" "cert-manager__deployment__$d")"
done
grep -q -- '--type=strategic' "$A/calls" && ok "patched as a strategic merge of the pod template" || no "no strategic patch"
! grep -q helm "$A/calls" && ok "no helm upgrade" || no "helm was called"
grep -q "rollout status daemonset/traefik" "$A/calls" && ok "waits for Traefik's rollout" || no "did not wait for the rollout"

echo "── re-run ──"
: > "$A/calls"; rm -f "$A/patches"
[ "$(run "$A")" = 0 ] && ok "re-run exits 0" || no "re-run exit"
[ ! -e "$A/patches" ] && ok "re-run writes nothing" || no "re-run patched: $(cat "$A/patches")"
! grep -q rollout "$A/calls" && ok "…and does not wait for a rollout" || no "re-run waited for a rollout"

echo "── an operator's own critical class stays ──"
B="$WORK/b"; cluster "$B"
echo system-cluster-critical > "$B/traefik__daemonset__traefik/pc"
echo platform-critical > "$B/cert-manager__deployment__cert-manager/pc"
[ "$(run "$B")" = 0 ] && ok "exit 0" || no "exit 0"
[ "$(pc "$B" traefik__daemonset__traefik)" = system-cluster-critical ] && ok "Traefik keeps system-cluster-critical" || no "Traefik changed to $(pc "$B" traefik__daemonset__traefik)"
[ "$(pc "$B" cert-manager__deployment__cert-manager)" = system-cluster-critical ] && ok "a non-critical class (platform-critical) is raised" || no "cert-manager: $(pc "$B" cert-manager__deployment__cert-manager)"

echo "── absent workloads, no API ──"
C="$WORK/c"; mkdir -p "$C/cert-manager__deployment__cert-manager"
[ "$(run "$C")" = 0 ] && ok "a cluster without Traefik or part of cert-manager exits 0" || no "absent workloads exit ($(cat "$C.out"))"
[ "$(pc "$C" cert-manager__deployment__cert-manager)" = system-cluster-critical ] && ok "…and patches what is there" || no "present workload not patched"
D="$WORK/d"; cluster "$D"; touch "$D/api-down"
[ "$(run "$D")" = 0 ] && ok "no kube-API → exit 0" || no "no API exit"
[ ! -e "$D/patches" ] && ok "…touching nothing" || no "patched without an API"

echo "── failures ──"
E="$WORK/e"; cluster "$E"; touch "$E/refuse-cert-manager-cainjector"
[ "$(run "$E")" = 1 ] && ok "a refused patch → exit 1 (the converger retries)" || no "refused patch exit"
[ "$(pc "$E" traefik__daemonset__traefik)" = system-node-critical ] && [ "$(pc "$E" cert-manager__deployment__cert-manager-webhook)" = system-cluster-critical ] \
  && ok "…the others are still patched" || no "others not patched"
grep -q "FAILED to set priorityClassName on deployment cert-manager/cert-manager-cainjector" "$E.out" && ok "…and the failure is named" || no "failure not named"
F="$WORK/f"; cluster "$F"; touch "$F/slow-rollout"
[ "$(run "$F")" = 0 ] && ok "a slow Traefik rollout is not a failure" || no "slow rollout exit"
grep -q "still rolling after 5 min" "$F.out" && ok "…but is reported" || no "slow rollout not reported"

echo
echo "critical-priority migration: ${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]

#!/usr/bin/env bash
# Clean-room test for 2026.12.7/0002-kubeconfig-root-only.sh against unit
# fixtures shaped like the k3s installer's output (one tab-indented,
# single-quoted argument per line, backslash continuations).
#
# Asserts: (1) a server unit with --write-kubeconfig-mode=644 is rewritten to
# 600, the kubeconfig is chmod 600, daemon-reload runs and k3s is never
# restarted; (2) re-run is a no-op; (3) the argument as the LAST line keeps
# the chain intact; (4) workers / no unit are untouched; (5) a unit already at
# 600 with a 644 file only fixes the file; (6) a pending daemon-reload left by
# an interrupted run is completed.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$HERE/platform/host-migrations/2026.12.7/0002-kubeconfig-root-only.sh"
pass=0; fail=0
ok(){ echo "  ok: $*"; pass=$((pass+1)); }
no(){ echo "  FAIL: $*"; fail=$((fail+1)); }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

unit() { # <dir> <mode-arg: 644|600|none> <position: middle|last>
  local dir="$1" mode="$2" pos="$3"
  mkdir -p "$dir"
  {
    printf '[Service]\nExecStart=/usr/local/bin/k3s \\\n    server \\\n'
    printf "\t'--cluster-init' \\\\\n"
    [[ "$mode" != none && "$pos" == middle ]] && printf "\t'--write-kubeconfig-mode=%s' \\\\\n" "$mode"
    printf "\t'--disable=traefik'"
    if [[ "$mode" != none && "$pos" == last ]]; then printf " \\\\\n\t'--write-kubeconfig-mode=%s'\n" "$mode"; else printf ' \\\n\t'"'"'--flannel-backend=none'"'"'\n'; fi
    printf '\n[Install]\nWantedBy=multi-user.target\n'
  } > "$dir/k3s.service"
  chmod 644 "$dir/k3s.service"
  printf 'apiVersion: v1\nkind: Config\n' > "$dir/k3s.yaml"
  chmod 644 "$dir/k3s.yaml"
}
run() { # <dir> [NeedDaemonReload value] → output; records systemctl calls
  : > "$WORK/systemctl.calls"
  printf '#!/usr/bin/env bash\necho "$*" >> %q\n[[ "$1" == show ]] && echo %q\nexit 0\n' \
    "$WORK/systemctl.calls" "${2:-no}" > "$WORK/fake-systemctl"
  chmod +x "$WORK/fake-systemctl"
  HM_UNIT_DIR="$1" HM_KUBECONFIG="$1/k3s.yaml" HM_SYSTEMCTL="$WORK/fake-systemctl" bash "$SCRIPT" 2>&1
}
chain_ok() {
  awk '/^ExecStart=/{f=1} f{ if ($0 ~ /\\[[:space:]]*$/) next; else { last=$0; exit } } END{ print last }' "$1"
}
no_restart() { grep -qE 'restart|stop|start' "$WORK/systemctl.calls" && no "systemctl was asked to $(cat "$WORK/systemctl.calls")" || ok "k3s not restarted"; }

echo "── server unit at 644, argument mid-chain ──"
d="$WORK/mid"; unit "$d" 644 middle
before="$(grep -vc "write-kubeconfig-mode" "$d/k3s.service")"
out="$(run "$d")"
grep -q -- "'--write-kubeconfig-mode=600'" "$d/k3s.service" && ok "unit asks for 600" || no "unit: $(grep kubeconfig-mode "$d/k3s.service")"
grep -q -- "kubeconfig-mode=644" "$d/k3s.service" && no "644 still in the unit" || ok "644 gone from the unit"
[[ "$(grep -vc "write-kubeconfig-mode" "$d/k3s.service")" == "$before" ]] && ok "no other line changed" || no "other lines changed"
[[ "$(stat -c %a "$d/k3s.service")" == 644 ]] && ok "unit keeps its mode" || no "unit mode $(stat -c %a "$d/k3s.service")"
[[ "$(stat -c %a "$d/k3s.yaml")" == 600 ]] && ok "kubeconfig 0600" || no "kubeconfig mode $(stat -c %a "$d/k3s.yaml")"
[[ "$(chain_ok "$d/k3s.service")" == *"--flannel-backend=none"* ]] && ok "ExecStart chain intact" || no "chain ends at: $(chain_ok "$d/k3s.service")"
grep -qx "daemon-reload" "$WORK/systemctl.calls" && ok "daemon-reload" || no "no daemon-reload"
no_restart

echo "── re-run is a no-op ──"
cp "$d/k3s.service" "$WORK/unit.before"
out="$(run "$d")"
grep -q "already root-only" <<<"$out" && ok "reports nothing to do" || no "output: $out"
cmp -s "$d/k3s.service" "$WORK/unit.before" && ok "unit untouched" || no "unit changed on re-run"
[[ ! -s "$WORK/systemctl.calls" || "$(grep -vc '^show' "$WORK/systemctl.calls")" == 0 ]] && ok "no daemon-reload on re-run" || no "systemctl: $(cat "$WORK/systemctl.calls")"

echo "── argument as the last line ──"
d="$WORK/last"; unit "$d" 644 last
run "$d" >/dev/null
grep -q -- "'--write-kubeconfig-mode=600'\$" "$d/k3s.service" && ok "last argument rewritten, no backslash added" || no "last line: $(grep kubeconfig-mode "$d/k3s.service")"
[[ "$(chain_ok "$d/k3s.service")" == *"--write-kubeconfig-mode=600"* ]] && ok "chain ends at the rewritten argument" || no "chain ends at: $(chain_ok "$d/k3s.service")"

echo "── unit already at 600, file still 644 ──"
d="$WORK/fileonly"; unit "$d" 600 middle
cp "$d/k3s.service" "$WORK/unit.before"
out="$(run "$d")"
cmp -s "$d/k3s.service" "$WORK/unit.before" && ok "unit untouched" || no "unit changed"
[[ "$(stat -c %a "$d/k3s.yaml")" == 600 ]] && ok "kubeconfig 0600" || no "kubeconfig mode $(stat -c %a "$d/k3s.yaml")"
grep -qx "daemon-reload" "$WORK/systemctl.calls" && no "needless daemon-reload" || ok "no daemon-reload"

echo "── interrupted run: unit rewritten, daemon-reload pending ──"
d="$WORK/pending"; unit "$d" 600 middle; chmod 600 "$d/k3s.yaml"
out="$(run "$d" yes)"
grep -qx "daemon-reload" "$WORK/systemctl.calls" && ok "completes the daemon-reload" || no "no daemon-reload: $out"
no_restart

echo "── no mode argument at all (k3s default 0600) ──"
d="$WORK/none"; unit "$d" none middle
cp "$d/k3s.service" "$WORK/unit.before"
run "$d" >/dev/null
cmp -s "$d/k3s.service" "$WORK/unit.before" && ok "unit untouched" || no "unit changed"
[[ "$(stat -c %a "$d/k3s.yaml")" == 600 ]] && ok "kubeconfig 0600" || no "kubeconfig mode $(stat -c %a "$d/k3s.yaml")"

echo "── worker / no k3s server unit ──"
d="$WORK/worker"; mkdir -p "$d"; printf 'x' > "$d/k3s.yaml"; chmod 644 "$d/k3s.yaml"
out="$(run "$d")"
grep -q "nothing to do" <<<"$out" && ok "reports nothing to do" || no "output: $out"
[[ "$(stat -c %a "$d/k3s.yaml")" == 644 ]] && ok "touches nothing" || no "changed a file on a worker"

echo
echo "test-host-migration-kubeconfig-mode: ${pass} passed, ${fail} failed"
(( fail == 0 ))

#!/usr/bin/env bash
# TDD harness for spawn-cluster.sh's bootstrap_node → log-gate wiring.
# Run: ./scripts/test-vmtest-log-gate-wiring.sh   (exit 0 = all pass)
#
# The invariant: the transcript is scanned on EVERY bootstrap, and above all on
# a FAILING one — that is when its output is worth most.
#
# This exists because the first version got it backwards. `bootstrap_node` called
# bootstrap.sh bare under `set -euo pipefail`, so a non-zero exit unwound the
# function immediately and the gate never ran. A real failing run (7ce830fe,
# Stalwart could not schedule on an undersized node) is what surfaced it: the
# diagnostics fired, the gate did not. Reading the code had not.
set -uo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
SPAWN="$REPO_ROOT/scripts/vm-integration-tests/spawn-cluster.sh"
pass=0; fail=0
ok()  { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

# Drive the SHIPPED bootstrap_node against stubs. $1 = the rc bootstrap.sh returns,
# $2 = the gate rc, $3 = the bootstrap_node mode (create|server|worker), $4… = the
# extra args the caller passes. The stub records its argv to $WORK/argv (one per line).
run_case() {
  local boot_rc="$1" gate_rc="$2" mode="$3"; shift 3
  cat > "$WORK/case.sh" <<EOF
set -euo pipefail
REPO="$WORK"; APEX=example.test; VMTEST_SSH_KEY=/dev/null; VMTEST_ENV=dev
VMTEST_BOOTSTRAP_EXTRA_ARGS="--platform-ops-release-base https://releases.example.test"
VMTEST_BOOTSTRAP_CREATE_ARGS="--stalwart-acme-directory https://pebble.example.test/dir --release-tag v0.0.0-test"
declare -A NODE_OS=( [n1]=debian-13 )
wait_ssh() { :; }; wait_cloudinit() { :; }; assert_guest_os_version() { :; }
log_gate_fetch_and_scan() { echo "GATE-RAN"; return ${gate_rc}; }
insula_place_binary() { echo "PLACED"; return ${PLACE_RC:-0}; }
insula_bootstrap_node() { shift; printf '%s\\n' "\$@" > "$WORK/argv"; return ${boot_rc}; }
VMTEST_BOOTSTRAP_SH="${USE_SH:+$WORK/scripts/bootstrap.sh}"
EOF
  sed -n '/^bootstrap_node() {/,/^}/p' "$SPAWN" >> "$WORK/case.sh"
  printf 'bootstrap_node n1 10.0.0.1 %s %s; echo "REACHED-END rc=$?"\n' "$mode" "$*" >> "$WORK/case.sh"
  mkdir -p "$WORK/scripts"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" > "%s/argv"\nexit %s\n' "$WORK" "$boot_rc" > "$WORK/scripts/bootstrap.sh"  # the VMTEST_BOOTSTRAP_SH path
  chmod +x "$WORK/scripts/bootstrap.sh"
  rm -f "$WORK/argv"
  bash "$WORK/case.sh" 2>&1
}
argv_has() { grep -qxF -- "$1" "$WORK/argv" 2>/dev/null; }

echo "bootstrap_node → log-gate wiring:"

out=$(run_case 0 0 create)
[[ "$out" == *GATE-RAN* ]]     && ok "gate runs on a SUCCESSFUL bootstrap"      || bad "gate did not run on success: $out"
[[ "$out" == *REACHED-END* ]]  && ok "success continues the run"                || bad "success should continue: $out"

# The regression that shipped: bootstrap fails, gate skipped.
out=$(run_case 1 0 create)
[[ "$out" == *GATE-RAN* ]]     && ok "gate runs on a FAILING bootstrap"         || bad "REGRESSION — gate skipped when bootstrap failed: $out"
[[ "$out" != *REACHED-END* ]]  && ok "a failing bootstrap still aborts the run" || bad "a failed bootstrap must abort: $out"

# A clean bootstrap whose transcript shows a script defect must abort.
out=$(run_case 0 1 create)
[[ "$out" == *GATE-RAN* ]]     && ok "gate runs when bootstrap exits 0"         || bad "gate did not run: $out"
[[ "$out" != *REACHED-END* ]]  && ok "a defect in the transcript aborts the run" || bad "gate rc=1 must abort: $out"

# An unfetchable transcript is inconclusive: warn, do not fail a good bootstrap.
out=$(run_case 0 2 create)
[[ "$out" == *REACHED-END* ]]  && ok "an unfetchable transcript does not fail a good run" || bad "gate rc=2 should warn only: $out"
[[ "$out" == *WARNING* ]]      && ok "…but it does warn"                        || bad "gate rc=2 should warn: $out"

echo
echo "bootstrap_node → bootstrap.sh argv (create vs join contract):"

# CREATE (first server): cluster flags, NO --join-as.
out=$(run_case 0 0 create --acme-email ops@example.test)
if argv_has --domain && argv_has example.test && argv_has --env && argv_has --stalwart-acme-directory \
   && argv_has --release-tag && argv_has --acme-email && argv_has --platform-ops-release-base; then
  ok "create passes --domain/--env + CREATE_ARGS + EXTRA_ARGS + caller args"
else bad "create argv wrong: $(tr '\n' ' ' < "$WORK/argv" 2>/dev/null) / $out"; fi
argv_has --join-as && bad "create must NOT pass --join-as" || ok "create passes no --join-as"

# JOIN (server/worker): --join-as + node-scoped flags only.
for role in server worker; do
  out=$(run_case 0 0 "$role" --server 10.0.0.1 --token t0k)
  if argv_has --join-as && argv_has "$role" && argv_has --server && argv_has --token \
     && argv_has --platform-ops-release-base; then
    ok "join ($role) passes --join-as $role + --server/--token + EXTRA_ARGS"
  else bad "join ($role) argv wrong: $(tr '\n' ' ' < "$WORK/argv" 2>/dev/null) / $out"; fi
  leaked=""
  for f in --domain --env --stalwart-acme-directory --release-tag --acme-email; do argv_has "$f" && leaked+=" $f"; done
  [[ -z "$leaked" ]] && ok "join ($role) passes no cluster-scoped flag" || bad "join ($role) leaked cluster flags:${leaked}"
done

# The default is the documented install; VMTEST_BOOTSTRAP_SH is the exception.
out=$(run_case 0 0 create)
[[ "$out" == *PLACED* ]] && ! argv_has --remote && ok "default: insula binary placed, then insula bootstrap" || bad "default must install through insula bootstrap: $out"
out=$(PLACE_RC=1 run_case 0 0 create)
[[ "$out" != *REACHED-END* ]] && ok "a binary that cannot be placed aborts the run" || bad "unplaced binary must abort: $out"
out=$(USE_SH=1 run_case 0 0 create)
[[ "$out" != *PLACED* ]] && argv_has --remote && ok "VMTEST_BOOTSTRAP_SH: that script with --remote" || bad "VMTEST_BOOTSTRAP_SH must run the given script: $out"
out=$(USE_SH=1 VMTEST_PLATFORM_OPS_BIN=/some/insula run_case 0 0 create)
[[ "$out" == *PLACED* ]] && argv_has --remote && ok "VMTEST_BOOTSTRAP_SH + VMTEST_PLATFORM_OPS_BIN: that binary is placed first" || bad "the given binary must be placed: $out"
out=$(USE_SH=1 run_case 1 0 create)
[[ "$out" == *GATE-RAN* && "$out" != *REACHED-END* ]] && ok "VMTEST_BOOTSTRAP_SH: a failure is scanned and aborts" || bad "script path must gate and abort: $out"

out=$(run_case 0 0 bogus)
[[ "$out" != *REACHED-END* && "$out" == *"unknown mode"* ]] && ok "an unknown mode aborts" || bad "unknown mode must abort: $out"

echo
if (( fail == 0 )); then echo "test-vmtest-log-gate-wiring: OK (${pass} checks)"
else echo "test-vmtest-log-gate-wiring: ${fail} FAILED / ${pass} passed" >&2; fi
[[ $fail -eq 0 ]]

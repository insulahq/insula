#!/usr/bin/env bash
# TDD harness for scripts/vm-integration-tests/lib/insula-bootstrap.sh: the binary a
# node gets, and a detached `insula bootstrap` whose exit code, output and arguments
# come back intact. `_vssh` runs the remote command locally; nothing needs a VM.
# Run: ./scripts/test-vmtest-insula-bootstrap.sh   (exit 0 = all pass)
set -uo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
pass=0; fail=0
ok()  { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

REPO="$WORK/repo"; VMTEST_TMP_DIR="$WORK"
VMTEST_INSULA_BIN_REMOTE="$WORK/node/insula"; VMTEST_BOOTSTRAP_LOG="$WORK/node/bootstrap.log"
VMTEST_BOOTSTRAP_RUNDIR="$WORK/node/run"; VMTEST_BOOTSTRAP_POLL=0.2
mkdir -p "$REPO/platform" "$WORK/node" "$WORK/rel"
echo 2026.1.2 > "$REPO/platform/VERSION"
# Every 3rd call fails like a dropped SSH session, once DROP=1.
DROP=0
_vssh() {
  local n; n=$(( $(cat "$WORK/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$WORK/calls"
  (( DROP == 1 && n % 3 == 0 )) && return 255
  bash -c "$2"
}
# shellcheck source=vm-integration-tests/lib/insula-bootstrap.sh
source "$REPO_ROOT/scripts/vm-integration-tests/lib/insula-bootstrap.sh"

fake() { # <path> <exit code> — records its argv, prints two lines a moment apart
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" > %q\necho first; sleep 0.5; echo last\nexit %s\n' "$WORK/argv" "$2" > "$1"
  chmod +x "$1"
}

echo "insula_place_binary:"
fake "$WORK/local" 0
VMTEST_PLATFORM_OPS_BIN="$WORK/local" insula_place_binary n1 && cmp -s "$WORK/local" "$WORK/node/insula" && [[ -x "$WORK/node/insula" ]] \
  && ok "VMTEST_PLATFORM_OPS_BIN is copied and executable" || bad "local binary not placed"
VMTEST_PLATFORM_OPS_BIN="$WORK/missing" insula_place_binary n1 2>/dev/null && bad "a missing binary must fail" || ok "a missing binary fails"

openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/key" 2>/dev/null
openssl ec -in "$WORK/key" -pubout -out "$REPO/platform/cosign.pub" 2>/dev/null
for a in amd64 arm64; do
  echo "signed $a" > "$WORK/rel/insula-linux-$a"
  openssl dgst -sha256 -sign "$WORK/key" "$WORK/rel/insula-linux-$a" | base64 | tr -d '\n' > "$WORK/rel/insula-linux-$a.sig"
done
export VMTEST_RELEASE_BASE="file://$WORK/rel"
rm -f "$WORK/node/insula"
insula_place_binary n1 >/dev/null && grep -q '^signed' "$WORK/node/insula" && ok "a signed release asset is verified and installed" || bad "signed asset not installed"
rm -f "$WORK/node/insula"; for a in amd64 arm64; do echo tampered >> "$WORK/rel/insula-linux-$a"; done
insula_place_binary n1 >/dev/null 2>&1 && bad "a tampered asset must be refused" || ok "a tampered asset is refused"
[[ ! -e "$WORK/node/insula" ]] && ok "…and not installed" || bad "tampered asset was installed"

echo "insula_bootstrap_node:"
fake "$WORK/node/insula" 0
out=$(insula_bootstrap_node n1 --domain example.test --label 'a b' --token "q'\$x"); rc=$?
[[ $rc -eq 0 ]] && ok "exit code 0 comes back" || bad "rc=$rc: $out"
[[ "$(cat "$WORK/argv")" == "$(printf '%s\n' bootstrap --domain example.test --label 'a b' --token "q'\$x")" ]] \
  && ok "runs 'insula bootstrap' with the arguments intact" || bad "argv: $(cat "$WORK/argv")"
[[ "$out" == $'first\nlast' ]] && ok "the output is streamed once, whole" || bad "output: $out"
[[ ! -e "$WORK/node/run/run.sh" ]] && ok "the script with the token is gone" || bad "run.sh left behind"
printf '#!/usr/bin/env bash\nprintf "%%s|%%s" "$BACKUP_TARGET_S3_ACCESS_KEY" "$BACKUP_TARGET_S3_SECRET_KEY" > %q\n' "$WORK/env" > "$WORK/node/insula"
BACKUP_TARGET_S3_ACCESS_KEY=ak BACKUP_TARGET_S3_SECRET_KEY="s'k \$x" insula_bootstrap_node n1 >/dev/null
[[ "$(cat "$WORK/env")" == "ak|s'k \$x" ]] && ok "the backup target's S3 keys reach bootstrap" || bad "env: $(cat "$WORK/env")"
fake "$WORK/node/insula" 7
insula_bootstrap_node n1 >/dev/null; rc=$?
[[ $rc -eq 7 ]] && ok "a failing bootstrap's exit code comes back" || bad "want 7, got $rc"
echo 0 > "$WORK/calls"; DROP=1
out=$(insula_bootstrap_node n1); rc=$?; DROP=0
[[ $rc -eq 7 && "$out" == $'first\nlast' ]] && ok "dropped SSH sessions lose nothing" || bad "rc=$rc out=$out"
printf '#!/usr/bin/env bash\nkill -9 "$PPID"\n' > "$WORK/node/insula"
out=$(insula_bootstrap_node n1 2>&1); rc=$?
[[ $rc -eq 1 && "$out" == *"without an exit code"* ]] && ok "a killed bootstrap is reported, not waited for" || bad "rc=$rc out=$out"
printf '#!/usr/bin/env bash\nsleep 3\n' > "$WORK/node/insula"
VMTEST_BOOTSTRAP_TIMEOUT=1 insula_bootstrap_node n1 >/dev/null 2>&1; rc=$?
[[ $rc -eq 124 ]] && ok "the deadline ends the wait" || bad "want 124, got $rc"

echo "run.sh save_run_state:"
( RUN_SH="$REPO_ROOT/scripts/vm-integration-tests/run.sh"; umask 022
  export VMTEST_STATE_DIR="$WORK/new/state" STATE_FILE="$WORK/new/state/run-x.env" OS_SEED=1 OS_ASSIGN="s1=a  w1=b" VMTEST_SFTP_PW="p'w"
  eval "$(sed -n '/^save_run_state() (/,/^)/p' "$RUN_SH")"; save_run_state && save_run_state )
[[ "$(stat -c %a "$WORK/new/state/run-x.env" 2>/dev/null)" == 600 ]] && ok "creates the directory and a 0600 file" || bad "state file missing or not 0600"
[[ "$(bash -c '. "$1"; echo "$VMTEST_SFTP_PW|$VMTEST_OS_ASSIGN"' _ "$WORK/new/state/run-x.env")" == "p'w|s1=a  w1=b" ]] && ok "the values read back" || bad "state does not read back"

echo
if (( fail == 0 )); then echo "test-vmtest-insula-bootstrap: OK (${pass} checks)"
else echo "test-vmtest-insula-bootstrap: ${fail} FAILED / ${pass} passed" >&2; fi
[[ $fail -eq 0 ]]

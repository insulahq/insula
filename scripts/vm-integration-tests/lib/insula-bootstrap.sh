#!/usr/bin/env bash
# scripts/vm-integration-tests/lib/insula-bootstrap.sh — install a node the way
# operators do (ADR-055): the `insula` binary on the node, then `insula bootstrap`.
#
# Which binary:
#   release tier   the node downloads the SIGNED release asset and verifies it,
#                  the README's steps (VMTEST_RELEASE_BASE overrides the origin)
#   branch tier    built from this checkout with scripts/build-platform-ops.sh —
#                  no release carries a branch's code
#   VMTEST_PLATFORM_OPS_BIN=<file>   that binary, on either tier
#
# Requires lib/waitfor.sh (_vssh), VMTEST_SSH_KEY, VMTEST_TMP_DIR and REPO.

VMTEST_INSULA_BIN_REMOTE="${VMTEST_INSULA_BIN_REMOTE:-/usr/local/bin/insula}"
# Where `bootstrap.sh --remote` writes its transcript, so lib/log-gate.sh scans
# everything the run printed whichever way the node was installed.
VMTEST_BOOTSTRAP_LOG="${VMTEST_BOOTSTRAP_LOG:-/var/log/hosting-platform-bootstrap.log}"
VMTEST_BOOTSTRAP_RUNDIR="${VMTEST_BOOTSTRAP_RUNDIR:-/run/insula-vmtest-bootstrap}"

# insula_build_binary — print the path of the binary for the branch tier, building
# it once per process (the caller runs it before the first node, not in a subshell
# per node: spawn-cluster.sh exports the result as VMTEST_PLATFORM_OPS_BIN).
insula_build_binary() {
  local out="${VMTEST_TMP_DIR%/}/insula-build-$1" version arch=amd64
  version="$(tr -d '[:space:]' < "$REPO/platform/VERSION")"
  echo "── building insula ${version} from ${REPO} (branch tier) ──" >&2
  "$REPO/scripts/build-platform-ops.sh" --version "$version" --arch "$arch" --out-dir "$out" >&2 || return 1
  printf '%s/insula-linux-%s' "$out" "$arch"
}

# insula_place_binary <ip> — put the binary on the node: VMTEST_PLATFORM_OPS_BIN if
# set, else the signed release asset of this checkout's version.
insula_place_binary() {
  local ip="$1" version base
  if [[ -n "${VMTEST_PLATFORM_OPS_BIN:-}" ]]; then
    [[ -x "$VMTEST_PLATFORM_OPS_BIN" ]] \
      || { echo "ABORT: VMTEST_PLATFORM_OPS_BIN=${VMTEST_PLATFORM_OPS_BIN} is not an executable" >&2; return 2; }
    # Over a temporary name: a running binary cannot be written to (ETXTBSY).
    _vssh "$ip" "cat > '${VMTEST_INSULA_BIN_REMOTE}.new' && chmod 0755 '${VMTEST_INSULA_BIN_REMOTE}.new' && mv -f '${VMTEST_INSULA_BIN_REMOTE}.new' '${VMTEST_INSULA_BIN_REMOTE}'" \
      < "$VMTEST_PLATFORM_OPS_BIN" || { echo "ABORT: could not copy the insula binary to ${ip}" >&2; return 1; }
    return 0
  fi
  version="$(tr -d '[:space:]' < "$REPO/platform/VERSION")"
  base="${VMTEST_RELEASE_BASE:-https://github.com/insulahq/insula/releases/download/v${version}}"
  echo "  ${ip}: downloading and verifying insula ${version}"
  # The trust anchor is the checkout's own cosign.pub, sent over stdin.
  # shellcheck disable=SC2087  # base/paths are expanded here on purpose
  _vssh "$ip" "set -euo pipefail
    d=\$(mktemp -d); trap 'rm -rf \"\$d\"' EXIT
    cat > \"\$d/cosign.pub\"
    case \"\$(uname -m)\" in x86_64) a=amd64 ;; aarch64) a=arm64 ;; *) echo \"unsupported arch\" >&2; exit 1 ;; esac
    curl -fsSL --retry 3 -o \"\$d/insula\" '${base}'/insula-linux-\$a
    curl -fsSL --retry 3 -o \"\$d/insula.sig\" '${base}'/insula-linux-\$a.sig
    base64 -d \"\$d/insula.sig\" > \"\$d/insula.sig.bin\"
    openssl dgst -sha256 -verify \"\$d/cosign.pub\" -signature \"\$d/insula.sig.bin\" \"\$d/insula\"
    install -m 0755 \"\$d/insula\" '${VMTEST_INSULA_BIN_REMOTE}'" < "$REPO/platform/cosign.pub" \
    || { echo "ABORT: ${ip}: could not install the signed insula ${version} from ${base}" >&2; return 1; }
}

# insula_bootstrap_node <ip> <bootstrap args…> — run `insula bootstrap` on the node
# and return its exit code. Detached: bootstrap hardens sshd first, which drops the
# SSH session it was started from. Progress is streamed by byte offset, reconnecting.
insula_bootstrap_node() {
  local ip="$1" deadline="${VMTEST_BOOTSTRAP_TIMEOUT:-3600}" poll="${VMTEST_BOOTSTRAP_POLL:-5}"
  local start=$SECONDS offset=0 chunk size state gone=0 log_read v creds=
  shift
  chunk="$(mktemp)" || return 1

  # Bootstrap takes the backup target's S3 keys from the environment only, and ssh
  # forwards none: pass them on, as `bootstrap.sh --remote` does.
  for v in BACKUP_TARGET_S3_ACCESS_KEY BACKUP_TARGET_S3_SECRET_KEY; do
    [[ -z "${!v:-}" ]] || creds+="$(printf 'export %s=%q' "$v" "${!v}")"$'\n'
  done

  # Credentials and arguments (a join carries the cluster token) travel over stdin
  # into a root-only script that deletes itself, never through the remote command line.
  # shellcheck disable=SC2016  # $0 and $? belong to the remote script
  if ! printf 'rm -f -- "$0"\n%s%q bootstrap%s\necho "$?" > %q\n' "$creds" "$VMTEST_INSULA_BIN_REMOTE" \
        "$(printf ' %q' "$@")" "${VMTEST_BOOTSTRAP_RUNDIR}/exit" \
      | _vssh "$ip" "set -e; umask 077; mkdir -p '${VMTEST_BOOTSTRAP_RUNDIR}'
          rm -f '${VMTEST_BOOTSTRAP_RUNDIR}/exit'; cat > '${VMTEST_BOOTSTRAP_RUNDIR}/run.sh'
          : > '${VMTEST_BOOTSTRAP_LOG}'
          setsid nohup bash '${VMTEST_BOOTSTRAP_RUNDIR}/run.sh' </dev/null >>'${VMTEST_BOOTSTRAP_LOG}' 2>&1 &
          echo \$! > '${VMTEST_BOOTSTRAP_RUNDIR}/pid'"; then
    echo "  ${ip}: could not start insula bootstrap" >&2
    rm -f "$chunk"; return 1
  fi

  while (( SECONDS - start < deadline )); do
    # State BEFORE the log, so the last read after "exited" holds the whole tail.
    state="$(_vssh "$ip" "if [ -f '${VMTEST_BOOTSTRAP_RUNDIR}/exit' ]; then cat '${VMTEST_BOOTSTRAP_RUNDIR}/exit'
        elif kill -0 \"\$(cat '${VMTEST_BOOTSTRAP_RUNDIR}/pid')\" 2>/dev/null; then echo running; else echo gone; fi" 2>/dev/null)" || state=unreachable
    log_read=0
    if _vssh "$ip" "tail -c +$((offset + 1)) '${VMTEST_BOOTSTRAP_LOG}'" > "$chunk" 2>/dev/null; then
      cat "$chunk"
      size=$(wc -c < "$chunk"); offset=$((offset + size)); log_read=1
    fi
    case "$state" in
      running|unreachable) gone=0 ;;
      gone)
        # The exit file is written just before the process ends: look twice.
        gone=$((gone + 1))
        if (( gone >= 2 )); then
          echo "  ${ip}: insula bootstrap ended without an exit code" >&2
          rm -f "$chunk"; return 1
        fi ;;
      ''|*[!0-9]*) ;;   # a cut-off read; ask again
      # Finished — but only leave with the end of the log in hand.
      *) (( log_read == 1 )) && { rm -f "$chunk"; return "$state"; } ;;
    esac
    sleep "$poll"
  done
  echo "  ${ip}: insula bootstrap still running after ${deadline}s" >&2
  rm -f "$chunk"; return 124
}

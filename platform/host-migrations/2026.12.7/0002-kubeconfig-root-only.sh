#!/usr/bin/env bash
# description: the k3s admin kubeconfig becomes readable by root only (0600, was world-readable 0644), now and on every later k3s start; k3s is not restarted
# idempotent: acts only while the k3s unit still asks for --write-kubeconfig-mode=644 or the kubeconfig is not 0600; once both hold, the script exits 0 without touching any file
# allow-paths: /etc/systemd/system/k3s.service /etc/rancher/k3s/k3s.yaml
# blocks-on-failure: no    # ADR-056: nothing later depends on the file's mode; a node that misses it keeps today's mode
# phase: before-services    # ADR-064: a host file mode and a unit argument; independent of the release's services
# interrupts: none
set -euo pipefail

# The admin kubeconfig holds a cluster-admin client certificate. bootstrap.sh
# installed k3s with --write-kubeconfig-mode=644, so any local account and any
# process on a server could read it. Nothing reads it but root: host-side
# tools (platform-ops, the insula CLI, migrations) all run as root, and no
# pod mounts it. bootstrap.sh now installs with 600; this backfills existing
# servers.
#
# k3s re-writes the file with the unit's mode on every start, so the unit's
# argument changes as well as the file. NO RESTART: the argument takes effect
# at the node's next natural k3s restart, and the chmod covers the time until
# then. Workers (k3s-agent) have no admin kubeconfig.

# Overridable ONLY for the test harness — the runner gives scripts a clean
# environment (PATH + HOME), so these are inert in production.
UNIT_DIR="${HM_UNIT_DIR:-/etc/systemd/system}"
KUBECONFIG_FILE="${HM_KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
SYSTEMCTL="${HM_SYSTEMCTL:-systemctl}"
UNIT="${UNIT_DIR}/k3s.service"
MIG="0002-kubeconfig-root-only"

if [[ ! -f "$UNIT" ]]; then
  echo "${MIG}: no k3s server unit on this node (worker or not installed) — nothing to do."
  exit 0
fi

# The installer renders each argument on its own line:  <indent>'--write-kubeconfig-mode=644' \
changed=0
if grep -qE "^[[:space:]]*'--write-kubeconfig-mode=0?644'" "$UNIT"; then
  TMP="$(mktemp)"
  trap 'rm -f "$TMP"' EXIT
  sed -E "s/^([[:space:]]*)'--write-kubeconfig-mode=0?644'/\1'--write-kubeconfig-mode=600'/" "$UNIT" > "$TMP"
  if grep -qE "^[[:space:]]*'--write-kubeconfig-mode=0?644'" "$TMP" \
     || ! grep -qE "^[[:space:]]*'--write-kubeconfig-mode=600'" "$TMP"; then
    echo "${MIG}: the rewrite did not take — leaving ${UNIT} untouched." >&2
    exit 1
  fi
  chmod --reference="$UNIT" "$TMP"
  cat "$TMP" > "$UNIT"
  "$SYSTEMCTL" daemon-reload
  echo "${MIG}: ${UNIT} now writes the kubeconfig 0600 (from the next k3s start; NOT restarting now)."
  changed=1
elif [[ "$("$SYSTEMCTL" show -p NeedDaemonReload --value k3s 2>/dev/null || true)" == "yes" ]] \
     && grep -qE "^[[:space:]]*'--write-kubeconfig-mode=600'" "$UNIT"; then
  # A previous run rewrote the unit but died before daemon-reload.
  "$SYSTEMCTL" daemon-reload
  echo "${MIG}: unit already rewritten; completed the pending daemon-reload."
  changed=1
fi

if [[ -f "$KUBECONFIG_FILE" ]]; then
  mode="$(stat -c '%a' "$KUBECONFIG_FILE")"
  if [[ "$mode" != "600" ]]; then
    chmod 600 "$KUBECONFIG_FILE"
    echo "${MIG}: ${KUBECONFIG_FILE} ${mode} → 600."
    changed=1
  fi
fi

(( changed )) || echo "${MIG}: the kubeconfig is already root-only — nothing to do."

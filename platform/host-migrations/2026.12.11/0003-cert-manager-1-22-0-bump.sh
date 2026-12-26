#!/usr/bin/env bash
# description: cert-manager moves to v1.22.0: bug fixes, stricter checks on new certificates and Go security updates; its controllers roll and issued certificates stay as they are.
# idempotent: the guard reads the deployed chart version with `helm list` and exits 0 when the cert-manager release is `deployed` at chart v1.22.0 or newer (a floor, never a ceiling); `helm upgrade` onto an at-version release would itself be a no-op. Runs on CONTROL-PLANE nodes only (helm needs the admin kubeconfig; workers hold only the least-privilege host-config kubeconfig and exit 0 without acting). A release not installed here is skipped.
# allow-paths: none — operates solely on the cluster via helm + the node kubeconfig; helm's cache/config/data dirs are redirected to a private mktemp -d (PrivateTmp) and removed on EXIT, because ProtectHome=yes makes $HOME/.config unwritable.
# blocks-on-failure: no    # ADR-056: --atomic rolls a failed upgrade back, so on failure the previous cert-manager keeps running and the next converge retries; no later migration depends on this one.
# phase: before-services    # ADR-064: a chart-version swap under the release's own values; needs nothing from the new release's manifests
set -euo pipefail

# Backfills the cert-manager bump onto EXISTING clusters. scripts/bootstrap.sh
# installs chart v1.22.0 on fresh clusters (CERT_MANAGER_CHART_VERSION); ci-migration-coverage.sh
# requires this migration to accompany that change.
#
# WHY: v1.22.0 fixes, among others, a controller crash on invalid renewal windows,
# expired certificates still reported Ready, and an unbounded DNS cache. What it
# changes for this platform:
#   - ECDSA keys without a size default to P-384 instead of P-256. Every ECDSA
#     Certificate here sets size: 256, so nothing changes curve.
#   - Its webhook refuses duplicate dnsNames and an effective renewBefore under
#     5 minutes. Existing resources stay updateable.
# The upgrade re-issues no certificate of its own.
#
# HOW: `--reset-then-reuse-values` — the NEW chart's defaults, then the
# release's own user-supplied values on top — with `--atomic`, so a release
# that does not become ready is rolled back rather than left `failed` at the
# new chart version (150s each way). Plain `--reuse-values` keeps the
# OLD chart's defaults, so a key the new chart added has no value.
#
# Blast radius (by design): the controller, webhook and cainjector Deployments roll (RollingUpdate);
# issued certificates keep serving, renewals pause for the seconds of the roll.

MIG="cert-manager-1-22-0-bump"
TARGET_CHART="v1.22.0"
# The archive's SHA-256 — keep equal to CHART_SHA256 in bootstrap.sh.
CHART_SHA256="32282a777ad6a5719960dc9792877520bfa209dd5344e27f642860f28bd19301"
CHART_URL="https://charts.jetstack.io/charts/cert-manager-v1.22.0.tgz"
# The pull (30s), the upgrade and --atomic's rollback (150s each).
CONVERGE_BUDGET_LEFT_NEEDED=330

if [ -r /etc/rancher/k3s/k3s.yaml ]; then
  export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
else
  echo "${MIG}: no admin kubeconfig on this node (worker/least-priv) — skipping."
  exit 0
fi

HELM=""
for h in helm /usr/local/bin/helm; do
  if command -v "$h" >/dev/null 2>&1; then HELM="$h"; break; fi
done
[ -n "$HELM" ] || { echo "${MIG}: helm not found on PATH — skipping." >&2; exit 0; }

HELM_HOME_DIR="$(mktemp -d)"
trap 'rm -rf "$HELM_HOME_DIR"' EXIT
export HOME="$HELM_HOME_DIR"
export HELM_CACHE_HOME="$HELM_HOME_DIR/cache"
export HELM_CONFIG_HOME="$HELM_HOME_DIR/config"
export HELM_DATA_HOME="$HELM_HOME_DIR/data"
mkdir -p "$HELM_CACHE_HOME" "$HELM_CONFIG_HOME" "$HELM_DATA_HOME"

# A pending-* release whose last revision is over 15 minutes old is a run that
# was killed (the host-config unit bounds a whole converge to 600s), not one in
# progress. For this stateless controller chart, rolling back to the last
# deployed revision is safe; the upgrade then runs again.
recover_stale_pending() { # recover_stale_pending <release> <namespace>
  local hist updated age rev
  command -v jq >/dev/null 2>&1 || return 1
  hist="$(timeout 60 "$HELM" history "$1" -n "$2" -o json 2>/dev/null)" || return 1
  updated="$(jq -r '.[-1].updated // ""' <<<"$hist")"
  [ -n "$updated" ] || return 1
  age=$(( $(date +%s) - $(date -d "$updated" +%s 2>/dev/null || date +%s) ))
  [ "$age" -gt 900 ] || return 1
  rev="$(jq -r '[.[] | select(.status == "deployed" or .status == "superseded")] | last | .revision // empty' <<<"$hist")"
  [ -n "$rev" ] || return 1
  echo "${MIG}: release $1 has been ${status} for ${age}s — a killed run; rolling it back to revision ${rev}." >&2
  timeout 300 "$HELM" rollback "$1" "$rev" -n "$2" --wait --timeout 240s >&2
}

# Deployed chart version of the release, or "" if absent. A failed READ exits
# non-zero (the runner retries next converge).
if ! releases="$(timeout 60 "$HELM" list -n cert-manager -a -o json 2>"$HELM_HOME_DIR/helm.err")"; then
  echo "${MIG}: helm list failed — will retry on the next converge: $(cat "$HELM_HOME_DIR/helm.err")" >&2
  exit 1
fi
cur="$(printf '%s' "$releases" \
  | sed -n 's/.*"name":"cert-manager"[^}]*"chart":"cert-manager-\([^"]*\)".*/\1/p' \
  | head -n1)"
status="$(printf '%s' "$releases" \
  | sed -n 's/.*"name":"cert-manager"[^}]*"status":"\([^"]*\)".*/\1/p' \
  | head -n1)"
if [ -z "$cur" ]; then
  echo "${MIG}: cert-manager release not installed in cert-manager here — skipping (migration never first-installs a chart)."
  exit 0
fi

chart_ver_ge() { # chart_ver_ge <have> <want> -> 0 when have >= want
  local a="${1#v}" b="${2#v}"
  [ "$a" = "$b" ] && return 0
  [ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | head -n1)" = "$b" ]
}
case "$status" in
  pending-*)
    if recover_stale_pending cert-manager cert-manager \
       && releases="$(timeout 60 "$HELM" list -n cert-manager -a -o json 2>"$HELM_HOME_DIR/helm.err")"; then
      cur="$(printf '%s' "$releases" \
        | sed -n 's/.*"name":"cert-manager"[^}]*"chart":"cert-manager-\([^"]*\)".*/\1/p' \
        | head -n1)"
      status="$(printf '%s' "$releases" \
        | sed -n 's/.*"name":"cert-manager"[^}]*"status":"\([^"]*\)".*/\1/p' \
        | head -n1)"
    else
      echo "${MIG}: the cert-manager release is ${status} (an earlier helm run was cut short, or one is running) — not upgrading over it. If it stays so, check 'helm history cert-manager -n cert-manager' and roll back to the last deployed revision; the next converge retries." >&2
      exit 1
    fi ;;
esac
# A newer chart, whatever its status, belongs to the migration that brought it:
# never downgrade it to this one.
if [ "${cur#v}" != "${TARGET_CHART#v}" ] && chart_ver_ge "$cur" "$TARGET_CHART"; then
  echo "${MIG}: cert-manager already at chart ${cur} (newer than ${TARGET_CHART}, ${status}) — nothing to do."
  exit 0
fi
# A `failed` release at the target chart is not done: upgrade it again.
if [ "$status" = "deployed" ] && chart_ver_ge "$cur" "$TARGET_CHART"; then
  echo "${MIG}: cert-manager already at chart ${cur} (>= ${TARGET_CHART}) — nothing to do."
  exit 0
fi

# --- enough of this converge's 600s left? ---------------------------------------
# All pending scripts share the host-config unit's 600s. Started late, a kill
# inside helm would leave the release pending, so defer to the next converge
# instead. Measured from the unit leaving `inactive`, where TimeoutStartSec
# starts counting. A manual run is not bounded.
if grep -q 'platform-ops-host-config.service' /proc/self/cgroup 2>/dev/null; then
  start_us="$(systemctl show -p InactiveExitTimestampMonotonic --value platform-ops-host-config.service 2>/dev/null || echo 0)"
  now_s="$(cut -d' ' -f1 /proc/uptime | cut -d. -f1)"
  case "$start_us" in ''|*[!0-9]*) start_us=0 ;; esac
  if [ "$start_us" -gt 0 ]; then
    elapsed=$(( now_s - start_us / 1000000 ))
    if [ "$elapsed" -gt $(( 600 - CONVERGE_BUDGET_LEFT_NEEDED )) ]; then
      echo "${MIG}: this converge has already run ${elapsed}s of its 600s — deferring the upgrade to the next converge." >&2
      exit 1
    fi
  fi
fi

# Pulled by its URL in the repository index and checked before anything installs
# it: a repository can serve other bytes under a version it already published.
CHART="$HELM_HOME_DIR/cert-manager-v1.22.0.tgz"
if ! timeout 30 "$HELM" pull "$CHART_URL" -d "$HELM_HOME_DIR" >/dev/null 2>"$HELM_HOME_DIR/helm.err" || [ ! -f "$CHART" ]; then
  echo "${MIG}: could not pull chart ${TARGET_CHART} — nothing changed; the next converge retries: $(tail -n 3 "$HELM_HOME_DIR/helm.err" | tr '\n' ' ')" >&2
  exit 1
fi
if ! echo "${CHART_SHA256}  ${CHART}" | sha256sum -c - >/dev/null 2>&1; then
  echo "${MIG}: chart ${TARGET_CHART} does not match its pinned SHA-256 — not upgrading." >&2
  exit 1
fi

echo "${MIG}: upgrading cert-manager chart ${cur} -> ${TARGET_CHART} (cert-manager v1.22.0, --reset-then-reuse-values) ..."
"$HELM" upgrade cert-manager "$CHART" \
  --namespace cert-manager \
  --reset-then-reuse-values \
  --atomic \
  --wait \
  --timeout 150s

echo "${MIG}: cert-manager now at chart ${TARGET_CHART} (cert-manager v1.22.0)."
exit 0

#!/usr/bin/env bash
# description: The CloudNativePG operator moves to v1.31.0 (chart 0.30.0): safer failover and switchover, and a log leak of password hashes fixed. Each Postgres instance restarts once.
# idempotent: the guard reads the deployed chart version with `helm list` and exits 0 when the cnpg release is `deployed` at chart 0.30.0 or newer (a floor, never a ceiling); `helm upgrade` onto an at-version release would itself be a no-op. Runs on CONTROL-PLANE nodes only (helm needs the admin kubeconfig; workers hold only the least-privilege host-config kubeconfig and exit 0 without acting). A release not installed here is skipped.
# allow-paths: none — operates solely on the cluster via helm and the node kubeconfig; helm's cache/config/data dirs are redirected to a private mktemp -d (PrivateTmp) and removed on EXIT, because ProtectHome=yes makes $HOME/.config unwritable.
# blocks-on-failure: no    # ADR-056: --atomic rolls a failed upgrade back, so on failure the previous CloudNativePG operator keeps running and the next converge retries; no later migration depends on this one.
# phase: before-services    # ADR-064: a chart-version swap under the release's own values; needs nothing from the new release's manifests
set -euo pipefail

# Backfills the CloudNativePG operator bump onto EXISTING clusters. scripts/bootstrap.sh
# installs chart 0.30.0 on fresh clusters (CNPG_CHART_VERSION); ci-migration-coverage.sh
# requires this migration to accompany that change.
#
# WHY: v1.31.0 makes failover and switchover depend on the primary lease (a cut-off
# primary stops on its timings; a new primary waits for the old one's last WAL),
# fixes failovers that never completed, and keeps password verifiers out of
# import logs (GHSA-725c-v6f3-3fwv). What it changes for this platform:
#   - Instance pods get an explicit token volume and a short liveness grace
#     period, so every instance restarts once — the restart an operator update
#     causes anyway.
#   - New databases no longer allow CONNECT to PUBLIC; bootstrap already revokes
#     it, and existing databases are left alone.
#   - The default smart shutdown is 0 s; k8s/base/database.yaml sets 15.
#   - New instances start in an init container instead of a Job.
# The default operand image is PostgreSQL 19 now, but every Cluster here pins
# imageName. The chart adds the `pods/resize` verb and additive CRD fields.
#
# HOW: `--reset-then-reuse-values` — the NEW chart's defaults, then the
# release's own user-supplied values on top — with `--atomic`, so a release
# that does not become ready is rolled back rather than left `failed` at the
# new chart version (150s each way). Plain `--reuse-values` keeps the
# OLD chart's defaults, so a key the new chart added has no value — the 0.29.1 chart failed on that with
# "nil pointer … scratchData.emptyDir".
#
# Blast radius (by design): the operator Deployment rolls, and then restarts every
# Postgres instance once to give it the new instance manager (CNPG's default when the
# operator changes; measured on staging: the platform database restarted, ~30 s of API
# errors on a one-instance cluster). On HA clusters helm resets the operator to
# one replica; the storage-policy reconciler restores the count within minutes.

MIG="cnpg-1-31-0-operator-bump"
TARGET_CHART="0.30.0"
# The archive's SHA-256 — keep equal to CHART_SHA256 in bootstrap.sh.
CHART_SHA256="993da831f6ef8dd38b8d22da88a4c21fc4d5a520c02a1ceee4cde4f593e77c3c"
CHART_URL="https://github.com/cloudnative-pg/charts/releases/download/cloudnative-pg-v0.30.0/cloudnative-pg-0.30.0.tgz"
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
if ! releases="$(timeout 60 "$HELM" list -n cnpg-system -a -o json 2>"$HELM_HOME_DIR/helm.err")"; then
  echo "${MIG}: helm list failed — will retry on the next converge: $(cat "$HELM_HOME_DIR/helm.err")" >&2
  exit 1
fi
cur="$(printf '%s' "$releases" \
  | sed -n 's/.*"name":"cnpg"[^}]*"chart":"cloudnative-pg-\([^"]*\)".*/\1/p' \
  | head -n1)"
status="$(printf '%s' "$releases" \
  | sed -n 's/.*"name":"cnpg"[^}]*"status":"\([^"]*\)".*/\1/p' \
  | head -n1)"
if [ -z "$cur" ]; then
  echo "${MIG}: cnpg release not installed in cnpg-system here — skipping (migration never first-installs a chart)."
  exit 0
fi

chart_ver_ge() { # chart_ver_ge <have> <want> -> 0 when have >= want
  local a="${1#v}" b="${2#v}"
  [ "$a" = "$b" ] && return 0
  [ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | head -n1)" = "$b" ]
}
case "$status" in
  pending-*)
    if recover_stale_pending cnpg cnpg-system \
       && releases="$(timeout 60 "$HELM" list -n cnpg-system -a -o json 2>"$HELM_HOME_DIR/helm.err")"; then
      cur="$(printf '%s' "$releases" \
        | sed -n 's/.*"name":"cnpg"[^}]*"chart":"cloudnative-pg-\([^"]*\)".*/\1/p' \
        | head -n1)"
      status="$(printf '%s' "$releases" \
        | sed -n 's/.*"name":"cnpg"[^}]*"status":"\([^"]*\)".*/\1/p' \
        | head -n1)"
    else
      echo "${MIG}: the cnpg release is ${status} (an earlier helm run was cut short, or one is running) — not upgrading over it. If it stays so, check 'helm history cnpg -n cnpg-system' and roll back to the last deployed revision; the next converge retries." >&2
      exit 1
    fi ;;
esac
# A newer chart, whatever its status, belongs to the migration that brought it:
# never downgrade it to this one.
if [ "${cur#v}" != "${TARGET_CHART#v}" ] && chart_ver_ge "$cur" "$TARGET_CHART"; then
  echo "${MIG}: cnpg already at chart ${cur} (newer than ${TARGET_CHART}, ${status}) — nothing to do."
  exit 0
fi
# A `failed` release at the target chart is not done: upgrade it again.
if [ "$status" = "deployed" ] && chart_ver_ge "$cur" "$TARGET_CHART"; then
  echo "${MIG}: cnpg already at chart ${cur} (>= ${TARGET_CHART}) — nothing to do."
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
CHART="$HELM_HOME_DIR/cloudnative-pg-0.30.0.tgz"
if ! timeout 30 "$HELM" pull "$CHART_URL" -d "$HELM_HOME_DIR" >/dev/null 2>"$HELM_HOME_DIR/helm.err" || [ ! -f "$CHART" ]; then
  echo "${MIG}: could not pull chart ${TARGET_CHART} — nothing changed; the next converge retries: $(tail -n 3 "$HELM_HOME_DIR/helm.err" | tr '\n' ' ')" >&2
  exit 1
fi
if ! echo "${CHART_SHA256}  ${CHART}" | sha256sum -c - >/dev/null 2>&1; then
  echo "${MIG}: chart ${TARGET_CHART} does not match its pinned SHA-256 — not upgrading." >&2
  exit 1
fi

echo "${MIG}: upgrading cnpg chart ${cur} -> ${TARGET_CHART} (operator v1.31.0, --reset-then-reuse-values) ..."
"$HELM" upgrade cnpg "$CHART" \
  --namespace cnpg-system \
  --reset-then-reuse-values \
  --atomic \
  --wait \
  --timeout 150s

echo "${MIG}: cnpg now at chart ${TARGET_CHART} (operator v1.31.0)."
exit 0

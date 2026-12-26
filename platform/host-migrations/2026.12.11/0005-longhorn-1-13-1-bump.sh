#!/usr/bin/env bash
# description: Longhorn moves to v1.13.1; manager and CSI roll node by node, volumes keep serving. Its fix for writes lost during a replica rebuild needs each volume's engine upgraded as well.
# idempotent: the guard reads the release with `helm list`; when it is `deployed` at chart v1.13.1 or newer (a floor, never a ceiling) it only confirms longhorn-manager runs v1.13.1 on every node and longhorn-global-manager is available, and exits 0. A `failed` release at the target is upgraded again. Runs on CONTROL-PLANE nodes only (helm needs the admin kubeconfig; workers exit 0 without acting). A release not installed here is skipped.
# allow-paths: none — operates solely on the cluster via helm + kubectl and the node kubeconfig; helm's cache/config/data dirs are redirected to a private mktemp -d (PrivateTmp) and removed on EXIT, because ProtectHome=yes makes $HOME/.config unwritable.
# blocks-on-failure: no    # ADR-056: on failure Longhorn keeps running the version it was on, the volumes keep serving, and the next converge retries; no later migration depends on this one.
# phase: after-services     # ADR-064: a cluster coming from Longhorn 1.12 runs 2026.10.17/0008 (also after-services) first; this one needs its 1.13.0
# interrupts: none
set -euo pipefail

# Backfills the Longhorn patch release onto EXISTING clusters. scripts/bootstrap.sh
# installs v1.13.1 on fresh clusters (LONGHORN_VERSION); ci-migration-coverage.sh
# requires this migration to accompany that change.
#
# WHY: v1.13.1 fixes, for the V1 data engine this platform uses, writes lost when
# unaligned writes hit a replica that is rebuilding, a rebuilt replica missing
# data after a snapshot purge, and an instance-manager panic that took down every
# engine on a node. These fixes live in the engine and instance-manager images:
# a volume has them once it runs on the 1.13.1 engine, which this script does not
# switch (Longhorn's automatic engine upgrade is off by default).
#
# HOW: `--reset-then-reuse-values` — the new chart's defaults (its image tags
# among them) plus the release's own values, which carry the settings
# 2026.10.17/0008 or bootstrap gave it. The archive is checked against its
# pinned SHA-256 first.
#
# What it refuses, each with the reason:
#   * a release below 1.13.0: 2026.10.17/0008 takes it there, with the checks
#     that minor step needs.
#   * a Faulted volume: Longhorn warns an upgrade may delete a faulted
#     volume's unusable replicas — permanent loss without a backup.
#   * a release left pending-*: Longhorn refuses downgrades, so `helm
#     rollback` is no way out; an operator looks.
#
# Time: the host-config unit bounds the WHOLE converge to 600s, and a kill inside
# `helm upgrade` would leave the release pending. So helm runs without --wait and
# kubectl waits for the roll; a later converge only re-checks it. When this
# converge has already used most of its 600s, the script defers to the next.
#
# NOT --atomic: Longhorn refuses downgrades.
#
# Blast radius (by design): the longhorn-manager DaemonSet and CSI components
# roll (RollingUpdate); the engine/replica data plane keeps serving attached
# volumes. Helm resets the chart Deployments' replica counts to the release values;
# platform-api restores its own.

MIG="longhorn-1-13-1-bump"
TARGET_CHART="v1.13.1"
# The archive's SHA-256 — keep equal to CHART_SHA256[longhorn-1.13.1] in bootstrap.sh.
CHART_SHA256="8f1fce6959cb6fd900213d56a2b9ae39764302bfc26f08df6e81d12c7f834f4d"
CHART_URL="https://github.com/longhorn/charts/releases/download/longhorn-1.13.1/longhorn-1.13.1.tgz"
# The converge unit's TimeoutStartSec is 600s. Up to 240s (pull, helm) must not be
# cut off; a kill in the roll's wait after them is harmless, the next converge
# re-checks it.
CONVERGE_BUDGET_LEFT_NEEDED=330

if [ -r /etc/rancher/k3s/k3s.yaml ]; then
  export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
else
  echo "${MIG}: no admin kubeconfig on this node (worker/least-priv) — skipping."
  exit 0
fi
command -v kubectl >/dev/null 2>&1 || { echo "${MIG}: kubectl not found on PATH — skipping." >&2; exit 0; }
command -v jq >/dev/null 2>&1 || { echo "${MIG}: jq not found on PATH — cannot read the release's state." >&2; exit 1; }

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

ver_ge() { # ver_ge <have> <want> -> 0 when have >= want (v-prefix ignored)
  local a="${1#v}" b="${2#v}"
  [ "$a" = "$b" ] && return 0
  [ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | head -n1)" = "$b" ]
}

# Longhorn on the target everywhere: every longhorn-manager pod updated and
# available, and the global manager available. Bounded waits.
confirm_rolled() {
  local img
  img="$(kubectl -n longhorn-system get ds longhorn-manager \
    -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)"
  case "$img" in
    *":${TARGET_CHART}") ;;
    *) echo "${MIG}: longhorn-manager runs ${img:-nothing}, not ${TARGET_CHART}." >&2; return 1 ;;
  esac
  if ! kubectl -n longhorn-system rollout status ds/longhorn-manager --timeout=150s >/dev/null; then
    echo "${MIG}: longhorn-manager has not finished rolling to ${TARGET_CHART} — Longhorn keeps converging; the next converge re-checks." >&2
    return 1
  fi
  if ! kubectl -n longhorn-system rollout status deploy/longhorn-global-manager --timeout=60s >/dev/null; then
    echo "${MIG}: longhorn-global-manager is not available — check that one of its pods can be scheduled; the next converge re-checks." >&2
    return 1
  fi
}

# --- where the release is now -------------------------------------------------
if ! releases="$(timeout 60 "$HELM" list -n longhorn-system -a -o json 2>"$HELM_HOME_DIR/helm.err")"; then
  echo "${MIG}: helm list failed — will retry on the next converge: $(cat "$HELM_HOME_DIR/helm.err")" >&2
  exit 1
fi
rel="$(jq -c '[.[]? | select(.name == "longhorn")][0] // {}' <<<"$releases")"
cur="$(jq -r '.chart // ""' <<<"$rel" | sed -n 's/^longhorn-//p')"
status="$(jq -r '.status // ""' <<<"$rel")"
if [ -z "$cur" ]; then
  echo "${MIG}: longhorn release not installed in longhorn-system here — skipping (migration never first-installs a chart)."
  exit 0
fi
case "$status" in
  pending-*)
    echo "${MIG}: the longhorn release is ${status} (an earlier helm run was cut short). Longhorn refuses downgrades, so it is not rolled back automatically: check 'helm history longhorn -n longhorn-system' and the longhorn-manager pods' versions, then finish the upgrade by hand; the next converge re-checks." >&2
    exit 1 ;;
esac
if [ "$status" = "deployed" ] && ver_ge "$cur" "$TARGET_CHART"; then
  if [ "${cur#v}" != "${TARGET_CHART#v}" ]; then
    echo "${MIG}: longhorn already at chart ${cur} (> ${TARGET_CHART}) — nothing to do."
    exit 0
  fi
  confirm_rolled || exit 1
  echo "${MIG}: longhorn at chart ${TARGET_CHART}; longhorn-manager rolled, longhorn-global-manager available — nothing to do."
  exit 0
fi
case "${cur#v}" in
  1.13.*) ;;
  *)
    echo "${MIG}: longhorn is at chart ${cur}; it must reach 1.13.0 first (host-migration 2026.10.17/0008)." >&2
    exit 1 ;;
esac

# --- enough of this converge's 600s left? ---------------------------------------
# Inside the host-config unit (its cgroup), measure how long this converge
# has run; started late, a kill would land mid-roll. A manual run is not bounded.
# Measured from the unit leaving `inactive` — where TimeoutStartSec starts
# counting, before any ExecStartPre — not from the main process's start.
if grep -q 'platform-ops-host-config.service' /proc/self/cgroup 2>/dev/null; then
  start_us="$(systemctl show -p InactiveExitTimestampMonotonic --value platform-ops-host-config.service 2>/dev/null || echo 0)"
  now_s="$(cut -d' ' -f1 /proc/uptime | cut -d. -f1)"
  case "$start_us" in ''|*[!0-9]*) start_us=0 ;; esac
  if [ "$start_us" -gt 0 ]; then
    elapsed=$(( now_s - start_us / 1000000 ))
    if [ "$elapsed" -gt $(( 600 - CONVERGE_BUDGET_LEFT_NEEDED )) ]; then
      echo "${MIG}: this converge has already run ${elapsed}s of its 600s — deferring the Longhorn upgrade to the next converge, which starts it with the time it needs." >&2
      exit 1
    fi
  fi
fi

# --- refuse while a volume is Faulted -------------------------------------------
if ! robustness="$(kubectl -n longhorn-system get volumes.longhorn.io \
    -o jsonpath='{range .items[*]}{.metadata.name}{"="}{.status.robustness}{"\n"}{end}' 2>&1)"; then
  echo "${MIG}: cannot list Longhorn volumes — will retry on the next converge: ${robustness}" >&2
  exit 1
fi
faulted="$(printf '%s\n' "$robustness" | sed -n 's/=faulted$//p' | tr '\n' ' ')"
if [ -n "${faulted// /}" ]; then
  echo "${MIG}: volume(s) Faulted: ${faulted}— not upgrading (Longhorn may delete a faulted volume's unusable replicas during an upgrade). Recover or remove them; the next converge retries." >&2
  exit 1
fi

CHART="$HELM_HOME_DIR/longhorn-${TARGET_CHART#v}.tgz"
if ! timeout 60 "$HELM" pull "$CHART_URL" -d "$HELM_HOME_DIR" >/dev/null 2>"$HELM_HOME_DIR/helm.err" || [ ! -f "$CHART" ]; then
  echo "${MIG}: could not pull chart ${TARGET_CHART} — nothing changed; the next converge retries: $(tail -n 3 "$HELM_HOME_DIR/helm.err" | tr '\n' ' ')" >&2
  exit 1
fi
if ! echo "${CHART_SHA256}  ${CHART}" | sha256sum -c - >/dev/null 2>&1; then
  echo "${MIG}: chart ${TARGET_CHART} does not match its pinned SHA-256 — not upgrading." >&2
  exit 1
fi

echo "${MIG}: upgrading longhorn chart ${cur} (${status}) -> ${TARGET_CHART} (--reset-then-reuse-values) ..."
# No --wait: the release is `deployed` as soon as the manifests and the
# pre-upgrade hook are applied; the roll is awaited below, outside helm.
"$HELM" upgrade longhorn "$CHART" \
  --namespace longhorn-system \
  --reset-then-reuse-values \
  --timeout 180s

confirm_rolled || exit 1
echo "${MIG}: longhorn now at chart ${TARGET_CHART}; longhorn-manager rolled, longhorn-global-manager available."
exit 0

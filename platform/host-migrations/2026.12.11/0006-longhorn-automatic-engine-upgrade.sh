#!/usr/bin/env bash
# description: Longhorn upgrades the engine of each healthy volume to v1.13.1 by itself, one volume at a time per server, so existing volumes get the fix for writes lost during a replica rebuild.
# idempotent: sets Longhorn's concurrent-automatic-engine-upgrade-per-node-limit to 1 only while it is 0 or empty (Longhorn's default, off); any other value is the operator's and stays. Runs on CONTROL-PLANE nodes only (needs the admin kubeconfig; workers exit 0). A cluster without Longhorn is skipped.
# allow-paths: none — one field of one Longhorn Setting, through the cluster API.
# blocks-on-failure: no    # ADR-056: until it is applied, volumes keep the engine they run; no later migration depends on this one.
# phase: after-services     # ADR-064: after 0005 in the same step, which brings the engine version to upgrade to
# interrupts: none
set -euo pipefail

# Longhorn never moves an existing volume to the engine of a new release while
# this setting is 0. So volumes kept the engine they were created with across
# every Longhorn update, and none of the engine fixes reached them (1.13.1: writes
# lost while a replica rebuilds). scripts/bootstrap.sh sets the same value on
# fresh clusters (defaultSettings.concurrentAutomaticEngineUpgradePerNodeLimit).
#
# What Longhorn does with it: an attached volume is switched live, and only while
# it is healthy; a detached one is switched offline. A volume whose upgrade fails
# keeps serving on its old engine and is tried again. During a live switch both
# engines run for a moment, hence one at a time per server and not Longhorn's
# suggested three. It goes on after this script has ended, and applies to later
# Longhorn updates as well.
#
# Longhorn supports the live switch to 1.13.x from 1.12.x on, but itself only
# compares API versions. So a volume in use on an older engine keeps the setting
# off here, and is named: its engine has to be upgraded while it is detached. A
# switch also ends the replica processes a running backup or revert works in, so
# this waits for those.
#
# A live switch stays in the instance manager the volume already runs in. Fixes
# in the instance manager itself reach a volume when it is next attached.

MIG="longhorn-automatic-engine-upgrade"
SETTING="concurrent-automatic-engine-upgrade-per-node-limit"
WANT=1
MIN_ENGINE="v1.13.1"
MIN_LIVE_FROM="v1.12.0"   # the oldest engine a volume in use may be switched from
# Overridable for the test only; the runner's env carries neither.
KUBECONFIG_PATH="${HM_KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"

if [ ! -r "$KUBECONFIG_PATH" ]; then
  echo "${MIG}: no admin kubeconfig on this node (worker/least-priv) — skipping."
  exit 0
fi
export KUBECONFIG="$KUBECONFIG_PATH"
command -v kubectl >/dev/null 2>&1 || { echo "${MIG}: kubectl not found on PATH — skipping." >&2; exit 0; }
lh() { timeout 30 kubectl -n longhorn-system "$@"; }
# at_least <version> <floor>
at_least() { [ "$(printf '%s\n%s\n' "${1#v}" "${2#v}" | sort -V | head -n1)" = "${2#v}" ]; }

if ! manager="$(lh get daemonset longhorn-manager --ignore-not-found \
    -o jsonpath='{.spec.template.spec.containers[0].image}' 2>&1)"; then
  echo "${MIG}: cannot read the Longhorn version — will retry on the next converge: ${manager}" >&2
  exit 1
fi
if [ -z "$manager" ]; then
  echo "${MIG}: no Longhorn on this cluster — skipping."
  exit 0
fi

current="$(lh get settings.longhorn.io "$SETTING" -o jsonpath='{.value}')" || {
  echo "${MIG}: cannot read the setting ${SETTING} — will retry on the next converge." >&2
  exit 1
}
case "$current" in
  ''|0) ;;
  *) echo "${MIG}: ${SETTING} is already ${current} — nothing to do."; exit 0 ;;
esac

# Before 0005 the default engine is an older one: every volume would be switched
# to it now and once more after 0005.
have="${manager##*:}"
if ! at_least "$have" "$MIN_ENGINE"; then
  echo "${MIG}: Longhorn is at ${have}, not ${MIN_ENGINE} yet (0005) — will retry on the next converge." >&2
  exit 1
fi
if ! lh rollout status daemonset/longhorn-manager --timeout=20s >/dev/null 2>&1; then
  echo "${MIG}: longhorn-manager is still rolling to ${have} — will retry on the next converge." >&2
  exit 1
fi

# One line per volume: name|state|frontend disabled (a revert)|engine image.
if ! volumes="$(lh get volumes.longhorn.io -o jsonpath='{range .items[*]}{.metadata.name}|{.status.state}|{.status.frontendDisabled}|{.status.currentImage}{"\n"}{end}')" \
  || ! backups="$(lh get backups.longhorn.io -o jsonpath='{range .items[*]}{.metadata.name}|{.status.state}{"\n"}{end}')"; then
  echo "${MIG}: cannot read the volumes and backups — will retry on the next converge." >&2
  exit 1
fi
old=""; busy=""
while IFS='|' read -r name state maintenance image; do
  if [ -z "$name" ] || [ "$state" = detached ]; then continue; fi
  [ "$maintenance" != true ] || busy="${busy} ${name}"
  [ -n "$image" ] || { busy="${busy} ${name}"; continue; }
  at_least "${image##*:}" "$MIN_LIVE_FROM" || old="${old} ${name}(${image##*:})"
done <<<"$volumes"
while IFS='|' read -r name state; do
  case "$state" in InProgress|Pending) busy="${busy} ${name}" ;; esac
done <<<"$backups"
if [ -n "$old" ]; then
  echo "${MIG}: left off — volumes in use on an engine before ${MIN_LIVE_FROM}, which must not be switched live:${old}. Stop what uses each one, upgrade its engine in the Longhorn UI while it is detached; the next converge then sets this." >&2
  exit 1
fi
if [ -n "$busy" ]; then
  echo "${MIG}: a backup, a revert or an attach is running — will retry on the next converge:${busy}" >&2
  exit 1
fi

lh patch settings.longhorn.io "$SETTING" --type=merge -p "{\"value\":\"${WANT}\"}" >/dev/null
now="$(lh get settings.longhorn.io "$SETTING" -o jsonpath='{.value}')"
if [ "$now" != "$WANT" ]; then
  echo "${MIG}: ${SETTING} reads '${now}' after setting it to ${WANT}." >&2
  exit 1
fi
echo "${MIG}: ${SETTING} 0 -> ${WANT}; Longhorn now moves healthy volumes to the ${have} engine, one at a time per server."

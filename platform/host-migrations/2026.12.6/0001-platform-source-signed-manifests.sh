#!/usr/bin/env bash
# description: Flux applies the platform from the release's signed OCI artifact, verified against the platform's key and pinned by digest, instead of a git tag; nothing restarts.
# idempotent: `insula platform-source use-oci` does nothing on a cluster that already reads the signed OCI source, or on a branch-following (DEV) source; workers, and clusters without a Flux platform Kustomization, exit 0 without acting. A failed run leaves the cluster on git and the next converge retries.
# allow-paths: none — operates solely on the cluster's Flux objects via the node's admin kubeconfig; writes no host file.
# blocks-on-failure: no    # ADR-056: on failure the cluster keeps applying from its git tag, exactly as before; no later migration depends on the switch.
# phase: after-services    # ADR-064: the release's platform-api (which can re-pin an OCI source) and its platform-api-flux-scope policy must be live before the source changes kind.
# interrupts: none
set -euo pipefail

# R49 (docs/roadmap/CONFIGURABLE_RELEASE_SOURCE.md §3). Backfills onto EXISTING
# clusters what bootstrap.sh does at the end of a fresh install
# (switch_to_signed_manifests). The work is in the CLI: it reads the running
# release's signed manifest through the cluster's release source, refuses a git
# tag that no longer names the signed commit, writes the key Secret and the
# OCIRepository, waits for Flux to verify it, points the platform Kustomization
# at it, waits for the apply (and points it back at git if that fails), then
# suspends the GitRepository. `insula platform-source use-git` goes back.
#
# Runs on every server; the first one switches, the others find the cluster
# already switched. 2 x 240 s stays inside the runner's 10-minute timeout.

MIG="0001-platform-source-signed-manifests"
KUBECONFIG_PATH=/etc/rancher/k3s/k3s.yaml

if [[ ! -r "$KUBECONFIG_PATH" ]]; then
  echo "${MIG}: no admin kubeconfig here (a worker) — nothing to do."
  exit 0
fi

kube() { kubectl --kubeconfig="$KUBECONFIG_PATH" "$@"; }

if ! kube get --raw=/readyz >/dev/null 2>&1; then
  echo "${MIG}: the kube-API does not answer from this node — retrying on the next pass." >&2
  exit 1
fi
if ! kube -n flux-system get kustomization platform >/dev/null 2>&1; then
  echo "${MIG}: no flux-system/platform Kustomization (Flux not managing this cluster) — nothing to do."
  exit 0
fi

cli=""
for c in /usr/local/bin/insula /usr/local/bin/platform-ops; do
  if [[ -x "$c" ]] && "$c" platform-source --help >/dev/null 2>&1; then cli="$c"; break; fi
done
if [[ -z "$cli" ]]; then
  echo "${MIG}: no insula CLI with 'platform-source' on this node — retrying on the next pass." >&2
  exit 1
fi

exec "$cli" platform-source use-oci --kubeconfig "$KUBECONFIG_PATH" --timeout 240

#!/usr/bin/env bash
# description: Traefik and cert-manager get a critical priority class, so a node short of disk or memory no longer evicts them before tenant pods; Traefik restarts once on each node, one node at a time.
# idempotent: reads each workload's pod-template priorityClassName with -o jsonpath and patches only one that is not already critical (system-node-critical / system-cluster-critical, whatever an operator chose); a re-run writes nothing. A workload that is absent is skipped; a failed patch does not stop the others, and the script then exits non-zero so the converger retries.
# allow-paths: (none — cluster-only change via kube-API, touches no host file)
# blocks-on-failure: no    # ADR-056: nothing later depends on it; until it runs, a node under disk pressure can evict Traefik and cert-manager as before.
# phase: before-services    # ADR-064: built-in priority classes on bootstrap-installed components; needs nothing from the new release.
# interrupts: ingress    # changes the Traefik DaemonSet's pod template: it rolls one node at a time (maxUnavailable 1), and each node's sites are reachable only through the other nodes for the seconds its Traefik restarts.
set -euo pipefail

# Both ran at tenant-default (priority 0), the same as tenant pods, because
# helm installs them outside the kustomize patches that give the platform's
# own workloads platform-critical. On a production node that ran short of disk
# the kubelet evicted Traefik and the cert-manager cainjector first, as if they
# were tenant pods. It then refused Traefik's replacement 8 times until the
# pressure cleared.
#
#   traefik/traefik (DaemonSet)          → system-node-critical, like the other
#                                          host-agent DaemonSets
#   cert-manager/cert-manager{,-cainjector,-webhook}
#                                        → system-cluster-critical, cert-manager's
#                                          own production advice
#
# The kubelet never evicts a critical pod (priority >= 2e9) for node pressure,
# and admits one while the node is under pressure. Both classes are built in.
#
# Patched on the live objects, NOT by `helm upgrade`: a helm upgrade re-renders
# the whole release and would undo what platform-api changes live (Traefik's
# trusted-proxy arguments; cert-manager's replica count, LEADER_ELECT_DEPLOYMENTS
# in platform-storage-policy) until its reconcilers put them back, rolling
# Traefik a second time. A later helm
# upgrade keeps this field: it is in neither the old nor the new rendered
# manifest, so helm's three-way merge leaves the live value alone.
# bootstrap.sh sets the same as chart values on fresh installs
# (install_traefik, install_cert_manager).

MIG="0002-critical-priority-for-traefik-and-cert-manager"
kube() { kubectl --kubeconfig="${HM_KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}" "$@"; }
failed=0

if ! kube get --raw=/readyz >/dev/null 2>&1; then
  echo "${MIG}: kube-API not reachable from this node — skipping (another node applies it)"
  exit 0
fi

# ensure_class <namespace> <daemonset|deployment> <name> <class>
# Prints "patched" on stdout when it changed the workload.
ensure_class() {
  local ns="$1" kind="$2" name="$3" class="$4" current
  if ! kube -n "$ns" get "$kind" "$name" >/dev/null 2>&1; then
    echo "${MIG}: no ${kind} ${ns}/${name} on this cluster — skipping it" >&2
    return 0
  fi
  if ! current=$(kube -n "$ns" get "$kind" "$name" -o jsonpath='{.spec.template.spec.priorityClassName}' 2>/dev/null); then
    echo "${MIG}: could not read ${kind} ${ns}/${name}" >&2
    return 1
  fi
  case "$current" in
    system-node-critical|system-cluster-critical)
      echo "${MIG}: ${kind} ${ns}/${name} already runs at ${current}" >&2
      return 0
      ;;
  esac
  if kube -n "$ns" patch "$kind" "$name" --type=strategic \
       -p "{\"spec\":{\"template\":{\"spec\":{\"priorityClassName\":\"${class}\"}}}}" >/dev/null; then
    echo "${MIG}: ${kind} ${ns}/${name}: priorityClassName ${current:-unset} → ${class}" >&2
    echo patched
    return 0
  fi
  echo "${MIG}: FAILED to set priorityClassName on ${kind} ${ns}/${name}" >&2
  return 1
}

traefik_patched=""
if out=$(ensure_class traefik daemonset traefik system-node-critical); then
  traefik_patched="$out"
else
  failed=1
fi
for d in cert-manager cert-manager-cainjector cert-manager-webhook; do
  ensure_class cert-manager deployment "$d" system-cluster-critical >/dev/null || failed=1
done

# Traefik rolls one node at a time; report how far it got. A slow roll is
# not a failure: the DaemonSet controller finishes it on its own.
if [ -n "$traefik_patched" ]; then
  if kube -n traefik rollout status daemonset/traefik --timeout=300s >/dev/null 2>&1; then
    echo "${MIG}: Traefik rolled out on every node"
  else
    echo "${MIG}: Traefik is still rolling after 5 min; the DaemonSet controller finishes it (kubectl -n traefik rollout status daemonset/traefik)" >&2
  fi
fi

exit "$failed"

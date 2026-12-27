# Cluster / infra invariants & safety

**Read before:** any `kubectl`, `ssh`, `bootstrap.sh` or `platform-ops` action on a cluster.
Golden rules 4–5 and the root working agreements apply as well.

- **Never `kubectl rollout restart` on a Flux-managed cluster.** Flux treats the restart
  annotation as git drift and scales the new ReplicaSet back to 0. Go through git, or delete the
  pod and let the ReplicaSet recreate it from the current template.
- Always provision via **`insula bootstrap`** (from a checkout: `./scripts/bootstrap.sh`) — never raw `curl get.k3s.io`.
- New cluster peers MUST be pre-enrolled via the **`ClusterPendingPeer` CR** (or admin UI). A
  manual `peer-firewall-add` is reverted by the reconciler in ~5s; bootstrap `--pre-enroll-peer`
  only affects the node being installed.
- If a deployed feature "doesn't work," **first check `kubectl get rs` for `ReplicaFailure`**
  (usually a quota block) before blaming the build or buildkit cache.
- **STOP before any DROP / recreate on a system PVC** — enumerate snapshots and bundles first.
- **A `bootstrap.sh` infra-version-pin bump reaches FRESH installs ONLY** — existing clusters are
  upgraded by a per-release host-migration. Rule and authoring: `scripts/AGENTS.md`. k3s is the
  exception (`insula cluster upgrade`, SUC Plans).
- Domain placeholders, Flux escaping and admin-UI Ingress gates: `k8s/AGENTS.md`.
- Runbooks: `docs/operations/` — cluster network, node terminal, security hardening, secrets
  lifecycle, HA migration, disaster recovery.

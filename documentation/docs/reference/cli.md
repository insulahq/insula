---
verified: 2026.6.7
---

# platform-ops CLI

`platform-ops` is the operator command-line tool installed on **every cluster
node** at `/usr/local/bin/platform-ops`. It exists for the moments the web
panels can't help you: the platform API is down, you're recovering from a
disaster, or you're driving an upgrade from SSH. It talks to the database and
the Kubernetes API directly, so the privileged commands keep working even when
nothing else does.

It arrives as a self-contained signed binary — the same one `insula bootstrap`
installs, kept current by its own `self-upgrade` (signature-verified against the
platform's release key).

## Commands

```text
platform-ops <command> [args]
```

| Command | What it does |
|---|---|
| `version [--json]` | Installed / running / available platform version |
| `cluster status` | Node + control-plane health at a glance |
| `cluster diagnostics` | Best-effort support bundle (nodes, pods, events, flux) |
| `cluster upgrade --version vX.Y.Z+k3sN [--apply]` | Generate k3s upgrade plans; dry-run by default, `--apply` rolls the nodes. Skipping a k3s minor is refused. For a one-hop upgrade prefer the upgrade review's **Also upgrade Kubernetes** step, and never run this while an upgrade run is in its Kubernetes step: both write the same `k3s-server-upgrade` / `k3s-agent-upgrade` Plans |
| `node cordon\|uncordon <name>` | Node maintenance without the panel |
| `upgrade [--version X.Y.Z] [--apply] [--exclude-node N]… [--direct]` | Plan or start a **platform** upgrade. The dry-run prints the plan and the pre-flight; `--apply` runs the same pre-flight and starts the same run as the admin panel (every node first, then the services). `--exclude-node` upgrades without a node that is down. `--direct` is break-glass for when platform-api is down: it re-pins the services only, and the nodes catch up on their hourly check |
| `upgrade --status` | Show the upgrade run in flight, or the last one, with each node's state |
| `rollback [--apply] [--restore-data]` | Undo the most recent upgrade. `--restore-data` also reverts storage snapshots — **destructive** |
| `migrations list [--json]` | Platform migrations and their applied status |
| `migrations apply [--dry-run]` | Apply pending platform migrations (DB + cluster) |
| `snapshot capture` | On-demand database base backup |
| `snapshot list` | List object-store backups |
| `dr verify` | Inspect a disaster-recovery bundle — decrypts and prints the manifest, read-only, works with the cluster down |
| `dr restore` | Restore from a DR bundle (selected rows or full recovery) |
| `dr rescue` | Safety snapshots of the system volumes before risky surgery |
| `operator-key rotate [--recipient age1…] [--yes] [--skip-bundle]` | Re-generate the operator age key (bundle encryption) — the recovery path when the private key is lost. Updates the cluster recipient and triggers a fresh bundle export. Bundles from **before** the rotation stay readable only with the old key |
| `operator-key status [--json]` | Show the cluster recipient and whether the key file on this host matches it |
| `self-upgrade [--check] [--force] [--version X.Y.Z]` | Update the binary itself (signature-verified, atomic) |
| `release mirror --to <dir> [--from <owner/repo\|https://…>] [--keep N] [--prereleases] [--prune] [--key <cosign.pub>]` | Fill a [release mirror](../operator/release-source.md) folder from GitHub (or from another mirror). Every release is checked against the signing key before it is written; run it again to pick up new releases |
| `host-config status` | Report drift between this host and the cluster's host policy |
| `host-config apply [--dry-run]` | Converge host sysctls, OS packages (additive-only), and host-migration scripts to policy |
| `shell` | Shell with cluster-admin environment (`KUBECONFIG` set) |
| `help` | Show usage |

!!! tip "Which commands work with the platform down?"
    `migrations apply`, `host-config apply`, `cluster upgrade`, `upgrade`,
    `rollback`, `dr restore`, `dr rescue`, and `snapshot capture` are designed
    to function when platform-api is unavailable — they are your recovery
    toolkit. `dr verify` even works with the **whole cluster** down.

### Commands that read the platform database

`upgrade`, `upgrade --status`, `rollback` and `migrations list|apply` read the
platform database, so they need `DATABASE_URL`. On a server node, forward the
database's read-write service and take the URL from the platform's own secret:

```bash
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
k3s kubectl -n platform port-forward svc/system-db-rw 15432:5432 >/dev/null 2>&1 &
export DATABASE_URL="$(k3s kubectl -n platform get secret platform-db-credentials \
  -o jsonpath='{.data.url}' | base64 -d | sed -E 's#@[^/]+/#@127.0.0.1:15432/#')"
insula upgrade --status
```

Without it `migrations list` falls back to the registry compiled into the binary
(applied state unknown), and the other commands stop with `NO_DATABASE_URL`.
Stop the port-forward (`kill %1`) when you are done.

See the [updates & releases](../operator/updates-and-releases.md) and
[system backups & DR](../operator/system-backups-dr.md) guides for the
workflows these commands belong to.

/**
 * platform-ops argument dispatch (ADR-045 / W17).
 *
 * A small hand-rolled dispatcher — no third-party arg parser, to keep the SEA
 * bundle lean and the supply-chain surface minimal. Returns a process exit code.
 */
import type { Deps } from './deps.js';
import {
  versionCommand,
  clusterStatus,
  clusterDiagnostics,
  clusterUpgrade,
  migrationsList,
  migrationsApply,
  shellCommand,
  selfUpgrade,
  hostConfigCommand,
  nodeCommand,
  upgradeCommand,
  rollbackCommand,
} from './commands.js';
import { clusterDoctor } from './doctor.js';
import { bootstrapCommand } from './bootstrap.js';
import { etcdCommand } from './etcd-ops.js';
import { drCommand } from './dr.js';
import { snapshotCommand } from './snapshot.js';
import { adminCommand } from './admin.js';
import { domainCommand } from './domain.js';
import { mailCommand } from './mail.js';
import {
  clusterGcNamespaces,
  clusterUpgradeCnpg,
  componentWatchCommand,
  nodeTerminalCommand,
  backupCommand,
} from './housekeeping.js';
import { operatorKeyCommand } from './operator-key-ops.js';
import { releaseCommand } from './release.js';
import { platformSourceCommand } from './platform-source/index.js';

const HELP = `platform-ops — Insula operator CLI

Usage: platform-ops <command> [args]

Commands:
  bootstrap [flags]       Prepare this node (single-binary, no repo clone):
                         --domain <apex> CREATES a new cluster; --join-as
                         server|worker --server <ip> --token <t> JOINS one
                         (node-local only). 'bootstrap --help' for flags.
  version [--json]        Show installed / running / available platform version
  cluster status         Cluster node + control-plane health (kubectl)
  cluster diagnostics    Best-effort support bundle (nodes, pods, events, flux)
  cluster doctor [--json] Per-node readiness/drift check (version, cosign anchor,
                         host-config kubeconfig, cluster reachability, rclone,
                         host-migration markers, nodes-ready). Exit 1 on any FAIL
  cluster upgrade --version vX.Y.Z+k3sN [--apply]
                         Generate SUC k3s upgrade Plans (skip-a-minor refused);
                         dry-run prints them, --apply creates them (SUC rolls nodes)
  cluster gc-namespaces [--dry-run] [--yes] [--with-volumes]
                         Delete namespaces of tenants that no longer exist; keeps
                         ones with volumes unless --with-volumes
  cluster upgrade-cnpg   Bump the CloudNativePG operator
  node cordon|uncordon <name>
                         Cordon / uncordon a node (operator maintenance)
  etcd members [--json]  List the etcd members (server, root; no etcdctl needed)
  etcd remove-learner <id> | --address <ip>
                         Remove an etcd LEARNER — a server join that never
                         finished; a voting member is refused
  upgrade [--version X.Y.Z] [--apply] [--exclude-node N]... [--direct]
                         Plan/start a platform upgrade (dry-run prints the plan
                         and pre-flight; --apply starts the run: nodes first,
                         then the services; --direct = break-glass services-only
                         re-pin when platform-api is down)
  upgrade --status       Show the upgrade run in flight (or the last one)
  rollback [--apply] [--restore-data]
                         Undo the most recent upgrade (re-pin back; --restore-data
                         also reverts Longhorn snapshots — DESTRUCTIVE)
  migrations list [--json] List platform-migrations + their applied status
  migrations apply [--dry-run] Apply pending platform-migrations (DB + cluster)
  admin reset-password --email <addr> (--random | <password on stdin>)
                         Reset a user's password (hashes in the platform-api
                         pod). --random prints a new password once; otherwise
                         pipe the password on stdin (never an argv flag)
  domain rename --to <apex> [--json]
                         Rename the platform apex (runs in the platform-api
                         pod) — moves every platform hostname + TLS cert; the
                         tenant CNAME target is untouched
  mail rotate-master-password [--json]
                         Rotate the Stalwart webmail master password (recovery;
                         runs in the platform-api pod, rolls Roundcube)
  component-watch [args] Operator helper for the component CVE/version watch
  node-terminal gc       Clean up stale node-terminal pods/artifacts
  backup rotate-key      Rotate BACKUP_TARGET_KEY (DESTRUCTIVE — invalidates
                         all remote backups)
  backup key-status [--json] Show BACKUP_TARGET_KEY fingerprint + rotation times
  operator-key rotate [--recipient age1...] [--yes] [--skip-bundle]
                         Re-generate the operator AGE key (bundle encryption) —
                         the recovery path when the private key is lost. Updates
                         the cluster recipient + triggers a fresh bundle export;
                         bundles from BEFORE the rotation stay on the old key
  operator-key status [--json]
                         Show the cluster recipient + local key-file state
  backup target list [--json]
                         List backup targets + their class bindings (in-pod)
  backup target add      Create a target (pipe createBackupConfig JSON on stdin)
  backup target test <id>          Probe a target's connectivity
  backup target delete <id>        Delete a target (refused if active/bound)
  backup target bind <system|tenant|mail> <id> | unbind <class>
                         Bind/clear a backup class → target (reconcilers converge)
  snapshot capture       Create an on-demand CNPG base backup (Backup CR)
  snapshot list          List object-store backups via the backup-rclone-shim
  dr verify              Inspect a DR bundle (decrypt + manifest; read-only)
  dr restore             Restore from a DR bundle (partial rows | full recovery)
  dr rescue              Take Longhorn safety snapshots of the system volumes
  dr tenant-restore --tenant <id> [--bundle <id>] [--components <csv>]
                       [--mailbox-mode <m>] [--no-provision] [--json]
                         One-button tenant DR recover from an off-site bundle
                         (provision → cart → execute); runs in a RUNNING
                         platform-api pod (needs the API up, unlike dr restore)
  dr restore-component etcd|mail|postgres [args]
                         Restore one component from the backup-rclone-shim
                         (postgres --latest|--pitr <T>; runs the embedded,
                         proven restore script — DESTRUCTIVE break-glass)
  self-upgrade [--check] [--force] [--version X.Y.Z]
                         Update this binary: cosign-verified atomic replace
  release mirror --to <dir> [--from <owner/repo|https://…>] [--keep N]
                 [--prereleases] [--prune] [--key <cosign.pub>]
                         Fill a release-mirror folder for an https:// release
                         source; every release is verified before it is written
  platform-source status | use-oci [--registry-ca <pem>] | use-git
                         Where Flux applies the platform from: a git tag, or the
                         release's signed OCI artifact (verified, digest-pinned)
  host-config apply [--dry-run] | host-config status
                         Converge host sysctls (host-config-desired) + OS packages
                         (host-packages-desired, additive-only) + host-migration
                         scripts (host-migrations-desired) to policy
                         (status = dry-run report; apply --apply forces enforce)
  host-config baseline --up-to <calver> [--dry-run] [--force]
                         FRESH node only: record every shipped host-migration
                         <= <calver> as '.baseline' (the bootstrap of that release
                         already produced its end state) so the first converge
                         does not replay them; newer ones stay pending. Refused
                         (exit 3) if this node has converge history, unless --force
  shell                 Open a shell with cluster admin env (KUBECONFIG set)
  help                   Show this help

Runs on any cluster node. Mostly read-only; the privileged operations
(\`migrations apply\`, \`host-config apply\`, \`cluster upgrade\`, \`upgrade\`,
\`rollback\`, \`dr restore\` / \`dr rescue\`, \`snapshot capture\`) all work when
platform-api is down (they talk to the DB + k8s API directly). See ADR-045.`;

function printHelp(deps: Deps): void {
  deps.out(HELP);
}

async function clusterCommand(args: string[], deps: Deps): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'status':
      return clusterStatus(rest, deps);
    case 'diagnostics':
      return clusterDiagnostics(rest, deps);
    case 'doctor':
      return clusterDoctor(rest, deps);
    case 'upgrade':
      return clusterUpgrade(rest, deps);
    case 'gc-namespaces':
      return clusterGcNamespaces(rest, deps);
    case 'upgrade-cnpg':
      return clusterUpgradeCnpg(rest, deps);
    default:
      deps.err(`cluster: expected a subcommand (status | diagnostics | doctor | upgrade | gc-namespaces | upgrade-cnpg), got ${sub ? `'${sub}'` : 'none'}`);
      return 2;
  }
}

async function migrationsCommand(args: string[], deps: Deps): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case 'list':
      return migrationsList(rest, deps);
    case 'apply':
      return migrationsApply(rest, deps);
    default:
      deps.err(`migrations: expected 'list' or 'apply', got '${sub}'`);
      return 2;
  }
}

export async function dispatch(argv: string[], deps: Deps): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      printHelp(deps);
      return 0;
    case 'version':
    case '-v':
    case '--version':
      return versionCommand(rest, deps);
    case 'cluster':
      return clusterCommand(rest, deps);
    case 'migrations':
      return migrationsCommand(rest, deps);
    case 'dr':
      return drCommand(rest, deps);
    case 'snapshot':
      return snapshotCommand(rest, deps);
    case 'self-upgrade':
      return selfUpgrade(rest, deps);
    case 'release':
      return releaseCommand(rest, deps);
    case 'platform-source':
      return platformSourceCommand(rest, deps);
    case 'host-config':
      return hostConfigCommand(rest, deps);
    case 'node':
      return nodeCommand(rest, deps);
    case 'upgrade':
      return upgradeCommand(rest, deps);
    case 'rollback':
      return rollbackCommand(rest, deps);
    case 'admin':
      return adminCommand(rest, deps);
    case 'domain':
      return domainCommand(rest, deps);
    case 'mail':
      return mailCommand(rest, deps);
    case 'component-watch':
      return componentWatchCommand(rest, deps);
    case 'node-terminal':
      return nodeTerminalCommand(rest, deps);
    case 'backup':
      return backupCommand(rest, deps);
    case 'operator-key':
      return operatorKeyCommand(rest, deps);
    case 'shell':
      return shellCommand(rest, deps);
    case 'bootstrap':
      return bootstrapCommand(rest, deps);
    case 'etcd':
      return etcdCommand(rest, deps);
    default:
      deps.err(`unknown command: ${cmd}`);
      printHelp(deps);
      return 2;
  }
}

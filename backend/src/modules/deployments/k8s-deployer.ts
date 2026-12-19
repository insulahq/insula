/**
 * Multi-component K8s deployer.
 *
 * Creates/manages Deployments, CronJobs, and Services for catalog entries
 * in tenant namespaces. For single-writer-per-tenant workloads (one
 * WordPress + one MariaDB per blog, etc.), a Deployment with strategy:
 * Recreate and the tenant's shared PVC mounted via subPath delivers
 * everything a StatefulSet would, with less complexity:
 *   - single replica → no ordered rollout / stable-pod-name need
 *   - shared PVC → one PVC per tenant, not N per app
 *   - Recreate → stop old pod before new, safe for databases
 *
 * `type: statefulset` in legacy catalog manifests is accepted for
 * backward compat and emits a Deployment with a deprecation warning.
 * Normalized catalog (k8s-application-catalog @ f20965f) uses only
 * `type: deployment | cronjob | job`.
 */

import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { buildPasswordResetInitContainer } from './password-reset.js';
import { STRATEGIC_MERGE_PATCH } from '../../shared/k8s-patch.js';
import { allocateResources, InsufficientResourceBudgetError } from './resource-allocator.js';
import type { CpuSchedulingMode } from '../cpu-migration/resolve.js';
import { isNotFound } from '../../shared/k8s-errors.js';
import { describeTermination, isOomTermination, isReplacedPodRecord } from '../../lib/container-termination.js';
import {
  boundTenantPodDisk,
  diskLimitMbFor,
  TENANT_EMPTYDIR_SIZE_LIMIT,
  type TenantDiskClass,
  type TenantDiskLimits,
} from '../tenant-disk/pod-bounds.js';
import { STORAGE_QUIESCED_ANNOTATION } from '../../shared/scale-deployment.js';
import { resolveAutoPlacement, tenantPodScheduling, type TenantPodPlacement } from '../tenant-placement/pod-placement.js';
import {
  deploymentKey,
  podsForApp,
  type SnapshotDeployment,
  type SnapshotPod,
  type WorkloadSnapshot,
} from './workload-snapshot.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DeployComponentInput {
  readonly name: string;
  readonly type: 'deployment' | 'statefulset' | 'cronjob' | 'job';
  readonly image: string;
  readonly ports: Array<{ port: number; protocol: string; ingress?: boolean }>;
  readonly optional?: boolean;
  readonly schedule?: string;
  /**
   * Which node-disk limit the component's containers get (R37): `database`
   * for a component that declares a `database:` engine or belongs to a
   * database catalog entry, else `app`. Required, not defaulted — a resolver
   * that forgot it would quietly give every database the smaller app limit,
   * and the first large sort would be evicted.
   */
  readonly diskClass: TenantDiskClass;
  /**
   * Per-component volume scoping. Each entry must match a top-level volume's
   * `local_path` basename (e.g. `content`, `database`). Unset = legacy behavior
   * (component mounts every app-level volume). Empty array = component mounts
   * nothing (useful for stateless caches like redis/collabora).
   */
  readonly volumes?: readonly string[];
  /**
   * Container entrypoint override. Needed for one-shot install jobs that run
   * a bootstrap script (e.g. WordPress's wp-install job executes `wp core
   * install`). When unset, the image's default ENTRYPOINT + CMD are used.
   */
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  /**
   * Per-component resource override. One-shot jobs (wp-install, migrate
   * jobs) should declare small footprints — sharing the app-level
   * `cpuRequest`/`memoryRequest` of a WordPress deploy (250m/512Mi) wastes
   * tenant ResourceQuota on a container that runs for 15 seconds. When
   * unset, falls back to the top-level `cpuRequest`/`memoryRequest`.
   *
   * Components that declare `resources` are excluded from the weighted
   * budget split — their declared values are used verbatim, and the
   * allocator distributes the deployment-level `cpuRequest`/`memoryRequest`
   * across the remaining components.
   */
  readonly resources?: { readonly cpu?: string; readonly memory?: string };
  /**
   * Weighted share for multi-component budget allocation. When every
   * budget-bearing component in a deployment declares one, the
   * deployment-level `cpuRequest`/`memoryRequest` is split by these
   * weights (after each component's minCpu/minMemory is honoured).
   * Sync-time validation enforces all-or-nothing.
   */
  readonly resourceShare?: {
    readonly weight: number;
    readonly minCpu?: string;
    readonly minMemory?: string;
  };
}

export interface DeployCatalogEntryInput {
  /**
   * Node-disk limits from the admin Limits page (`getTenantDiskLimits`), read
   * at render time. Required so every caller threads the operator's value;
   * there is no silent default.
   */
  readonly diskLimits: TenantDiskLimits;
  /**
   * The tenant's CPU model (`tenants.cpu_scheduling_mode`). Required at every
   * render: on shares `cpuRequest` is the tier value and the components' CPU
   * floors scale to fit it (resource-allocator.ts); a render that left it out
   * would refuse every multi-component application again.
   */
  readonly cpuScheduling: CpuSchedulingMode;
  readonly deploymentName: string;
  readonly storagePath: string;
  readonly namespace: string;
  readonly components: readonly DeployComponentInput[];
  readonly volumes: MountSpec[];
  /**
   * Tenant-defined extra mounts. Attached to the PRIMARY component only —
   * the one serving ingress, else the first. Mounting a tenant's media folder
   * into the sidecar database of a multi-component app is never what they
   * meant, and two containers writing the same subPath is a corruption risk.
   */
  readonly extraMounts?: ReadonlyArray<{ folder: string; mount_path: string; read_only?: boolean }>;
  /**
   * Multi-host serving (migration 0104). Set only when the deployment has the
   * flag on AND its catalog entry declares the capability — the caller resolves
   * both, so this module never has to decide whether an entry is eligible.
   *
   * Rides on the PRIMARY component only: the ingress-owning container is the
   * one that serves sites, and mounting the tenant's whole storage into a
   * sidecar that never serves HTTP would widen access for nothing.
   */
  /**
   * REQUIRED, not optional. An optional field here would let a new deploy call
   * site compile without it and silently rewrite the pod template with no
   * include directory and no storage root — every site on that pod would fall
   * back to the stock document root and look like a routing bug. `null` is the
   * explicit "not multi-host" answer.
   */
  readonly multihost: MultihostMounts | null;
  readonly replicaCount: number;
  readonly cpuRequest: string;
  readonly memoryRequest: string;
  readonly storageRequest?: string;
  readonly configuration?: Record<string, unknown>;
  readonly envVars?: { fixed?: Record<string, string> };
  /**
   * Whitelist of env-var names the user may override via `configuration`.
   * When set, arbitrary `configuration` keys no longer leak into the pod env —
   * only keys in this list (plus env_vars.fixed / generated) are injected.
   * Leaving undefined preserves pre-filter (legacy) behavior so older call
   * sites keep working unchanged.
   */
  readonly configurableEnvKeys?: readonly string[];
  /** When true, adds a password-reset init container for reused data */
  readonly reuseExistingData?: boolean;
  /** Catalog entry code (e.g. 'mariadb', 'mysql', 'postgresql') — needed for password reset */
  readonly catalogCode?: string;
  /** Password env var name (e.g. 'MARIADB_ROOT_PASSWORD') */
  readonly passwordEnvVar?: string;
  /** Client timezone — injected as TZ env var */
  readonly timezone?: string;
  /**
   * M5: worker pin from tenants.node_name. Null lets the default
   * scheduler pick any node matching the implicit constraints
   * (server-only taints prevent tenant pods from landing on tainted
   * control-plane nodes). When set:
   *   - Local tier: hard nodeSelector (pod must run on that node).
   *   - HA tier: soft preferred affinity (pod can fail over).
   *
   * REQUIRED, not optional, and every caller reads it from the tenant row
   * (`loadTenantPlacement`). It used to be optional and only the create path
   * passed it: every upgrade, config redeploy and credential rotation
   * re-rendered the Deployment WITHOUT the pin, and a fleet-wide redeploy
   * stripped it from nearly every tenant. With two nodes, the next pod
   * restart could then land on the node without the data, and Longhorn's
   * data locality copied the whole volume across. Making it required turns
   * an unthreaded call into a compile error instead of a silent unpin.
   */
  readonly nodeName: string | null;
  /**
   * Storage tier from tenants.storage_tier. Drives whether the worker
   * pin is hard (nodeSelector) or soft (preferred affinity). HA tier
   * MUST use soft so the pod can reschedule when the pin node fails.
   * Required for the same reason as `nodeName`.
   */
  readonly storageTier: 'local' | 'ha' | null;
  /**
   * Runtime-firewall declaration propagated from the catalog manifest.
   * When present, the deployer stamps two annotations onto the Pod
   * template (`platform.io/firewall-tcp-ports`, `platform.io/firewall-udp-ports`)
   * which the firewall-reconciler DaemonSet picks up to populate
   * the host nft sets `tenant_ports_{tcp,udp}`. The catalog deploy gate
   * in service.ts is responsible for refusing to deploy when the
   * corresponding system_settings.allow_host_ports_{server,worker}
   * toggle is OFF — by the time we reach this layer the gate has
   * already approved the exposure.
   *
   * UDP ports support nft-style range strings (e.g. `"16384-32768"`)
   * because TURN/RTP relays need port pools. TCP ports are typed as
   * numbers in the manifest but stringified here so both sets share the
   * same annotation format.
   */
  readonly firewall?: { tcp?: readonly number[]; udp?: readonly (number | string)[] };
  /**
   * Manifest's `networking.host_ports[]`: each entry binds the named
   * component's container port to the host's network namespace
   * (`hostPort` in k8s spec). Without this, the firewall reconciler
   * opens the kernel rule for the port, but no process listens on the
   * host — STUN/TURN traffic times out at the wire.
   *
   * The catalog deploy gate (service.ts) has already approved the
   * exposure by the time we land here; it's safe to stamp `hostPort` on
   * the matching container port unconditionally.
   */
  readonly hostPorts?: readonly { component: string; port: number; protocol: 'TCP' | 'UDP' }[];
}

export interface ComponentPodStatus {
  readonly name: string;
  readonly type: string;
  readonly phase: 'not_deployed' | 'starting' | 'running' | 'failed' | 'stopped';
  readonly ready: boolean;
  readonly message?: string;
  /** Node hosting the pod, when scheduled (used by status-reconciler to populate deployments.current_node_name). */
  readonly nodeName?: string | null;
  /**
   * Set when the Deployment carries the storage-operation hold
   * (`insula.host/storage-quiesced`): a storage operation scaled it down and has
   * not yet confirmed it back. Whatever phase it is in then is that
   * operation's doing, not the deployment's — see status-reconciler.ts.
   */
  readonly heldByStorageOp?: boolean;
  /**
   * Creation time (epoch ms) of the OLDEST live pod, reported on a running
   * component. Lets the reconciler tell a stop still in progress (pods predate
   * the stop) from a workload that has since come back (every pod is newer).
   */
  readonly oldestPodCreatedAtMs?: number;
}

export interface AggregateDeploymentStatus {
  readonly phase: 'not_deployed' | 'starting' | 'running' | 'failed' | 'stopped';
  readonly ready: boolean;
  readonly components: readonly ComponentPodStatus[];
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function isK8s404(err: unknown): boolean {
  if (err instanceof Error && err.message.includes('HTTP-Code: 404')) return true;
  if (isNotFound(err)) return true;
  return false;
}

function isK8s409(err: unknown): boolean {
  if (err instanceof Error && err.message.includes('HTTP-Code: 409')) return true;
  if ((err as { statusCode?: number }).statusCode === 409) return true;
  return false;
}

function deploymentLabels(deploymentName: string, componentName: string): Record<string, string> {
  return {
    app: deploymentName,
    component: componentName,
    'platform.io/managed': 'true',
  };
}

/**
 * Render the catalog manifest's `firewall` block into the two pod
 * annotations the firewall-reconciler watches for. Returns
 * `undefined` when no host ports are requested so the rendered Pod
 * carries no annotations at all (clean diff for non-firewall apps).
 *
 * Both keys use comma-separated values; UDP supports nft-style ranges
 * (e.g. `"16384-32768"`). Numbers are stringified to keep the
 * annotation map a homogenous Record<string,string>.
 */
export function buildFirewallAnnotations(
  firewall?: { tcp?: readonly number[]; udp?: readonly (number | string)[] },
): Record<string, string> | undefined {
  if (!firewall) return undefined;
  const tcp = (firewall.tcp ?? []).map(String).filter(s => s.length > 0);
  const udp = (firewall.udp ?? []).map(String).filter(s => s.length > 0);
  if (tcp.length === 0 && udp.length === 0) return undefined;
  const out: Record<string, string> = {};
  if (tcp.length > 0) out['platform.io/firewall-tcp-ports'] = tcp.join(',');
  if (udp.length > 0) out['platform.io/firewall-udp-ports'] = udp.join(',');
  return out;
}

function k8sResourceName(deploymentName: string, componentName: string, componentCount: number): string {
  if (componentCount <= 1) return deploymentName;
  return `${deploymentName}-${componentName}`;
}

/** Regex for a valid single-segment local_path (shared with catalog sync validator). */
export const LOCAL_PATH_SEGMENT_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Derive a stable per-volume subdirectory key from the manifest's `local_path`.
 *
 * Returns:
 *   - `null`  when `local_path` is `"."` or missing/null → mount the PVC root
 *             with no subPath (entire PVC at `container_path`).
 *   - `string` when `local_path` matches `/^[a-z][a-z0-9_-]{0,63}$/` → use
 *              that exact name as the subPath suffix.
 *
 * Any other value (multi-segment path, absolute path, etc.) throws — these
 * should already be caught at catalog-sync time, but this is a defence-in-depth
 * guard so a malformed entry can't silently mount the wrong directory.
 */
export function volumeKey(v: { container_path: string; local_path?: string | null }): string | null {
  const lp = v.local_path;
  if (!lp || lp === '.') return null;
  if (LOCAL_PATH_SEGMENT_RE.test(lp)) return lp;
  throw new Error(`volumeKey: invalid local_path "${lp}" — expected "." or a single lowercase segment`);
}

/**
 * Defence in depth for tenant-supplied folder names, mirroring what
 * `volumeKey` does for the catalog's `local_path`.
 *
 * The value is validated by `extraMountsSchema` at the API boundary, but it
 * also lands inside the init container's shell command
 * (`mkdir -p /data/<subPath>`) and in a Kubernetes subPath. A caller that
 * skipped validation — a hand-written DB row, a future code path — must not
 * be able to turn either into something else, so re-check here and throw
 * rather than emit a pod spec we cannot vouch for.
 */
const PVC_ROOT_PATH_RE = /^[a-z0-9][a-z0-9_-]{0,62}(\/[a-z0-9][a-z0-9_-]{0,62}){0,3}$/;

export function assertSafePvcRootPath(value: string): string {
  if (!PVC_ROOT_PATH_RE.test(value)) {
    throw new Error(
      `extra mount: unsafe folder "${value}" — expected up to 4 lowercase path segments`,
    );
  }
  return value;
}

/**
 * Index of the component tenant-defined mounts attach to: the first one
 * publishing an ingress port, else the first component. Mirrors how the
 * manifest generator picks the primary component for the container image.
 */
export function primaryComponentIndex(
  components: ReadonlyArray<{ ports?: ReadonlyArray<{ ingress?: boolean }> }>,
): number {
  const withIngress = components.findIndex(c => c.ports?.some(p => p.ingress));
  return withIngress >= 0 ? withIngress : 0;
}

/**
 * Turn the tenant's extra-mount rows into MountSpecs, ordered so a parent
 * mount is always emitted before anything nested inside it — kubelet mounts
 * in list order, and a child mounted first is shadowed by its parent.
 */
export function extraMountSpecs(
  extras: ReadonlyArray<{ folder: string; mount_path: string; read_only?: boolean }>,
): MountSpec[] {
  return [...extras]
    .sort((a, b) => a.mount_path.split('/').length - b.mount_path.split('/').length)
    .map(e => ({
      container_path: e.mount_path,
      pvc_root_path: assertSafePvcRootPath(e.folder),
      read_only: e.read_only ?? false,
    }));
}

/**
 * One mount against the tenant's shared PVC.
 *
 * `local_path` is the catalog manifest's contract: a single segment (or "."),
 * resolved UNDER the deployment's storagePath.
 *
 * `pvc_root_path` is the tenant-defined extra-mount contract: a path resolved
 * from the PVC ROOT instead, which is what lets two deployments mount the same
 * folder. Exactly one of the two applies to any given mount.
 */
/** A volumeMount entry as Kubernetes wants it. */
interface PodVolumeMount {
  name: string;
  mountPath: string;
  subPath?: string;
  readOnly?: boolean;
}

export interface MountSpec {
  readonly container_path: string;
  readonly local_path?: string | null;
  readonly pvc_root_path?: string;
  readonly read_only?: boolean;
}

/**
 * Filter the app-level volumes array down to the set this component actually
 * needs. When `componentVolumes` is undefined (legacy manifests without per-
 * component bindings) the full array is returned — preserves pre-scoping
 * behavior. An explicit empty array returns nothing (stateless component).
 *
 * With the new flat `local_path` contract, component volume references are
 * exact-match against `local_path` (e.g. `"content"`, `"database"`).
 * The `"."` (PVC-root) volume matches the sentinel string `"."` — but in
 * practice single-volume manifests leave `componentVolumes` unset, so this
 * branch is mainly for correctness.
 */
function filterVolumesForComponent(
  appVolumes: MountSpec[],
  componentVolumes: readonly string[] | undefined,
): MountSpec[] {
  if (componentVolumes === undefined) return appVolumes;
  if (componentVolumes.length === 0) return [];
  const want = new Set(componentVolumes);
  return appVolumes.filter(v => {
    const lp = v.local_path;
    // "." volumes match if the component explicitly asked for "."
    if (!lp || lp === '.') return want.has('.');
    return want.has(lp);
  });
}

/**
 * Produce volumeMounts + the init-dirs init container + the pod-level volumes
 * entry for a given set of volumes, all referencing the shared tenant PVC.
 * Returns `null` when the component mounts nothing (caller skips PVC entirely).
 *
 * When `local_path === "."` (or missing), the mount has no `subPath` — the
 * entire PVC root is mounted at `container_path`. When `local_path` is a
 * single segment (e.g. `"content"`), `subPath` is `<storagePath>/<segment>`.
 */
function buildVolumeMountSpec(
  volumes: MountSpec[],
  storagePath: string,
  namespace: string,
): {
  mounts: Array<{ name: string; mountPath: string; subPath?: string }>;
  podVolumes: Array<Record<string, unknown>>;
  initDirsContainer: Record<string, unknown>;
} | null {
  if (volumes.length === 0) return null;

  // Mount semantics — `local_path` controls the layout under the shared PVC:
  //   - `"."` (or null): the deployment's data dir is the storagePath itself.
  //     subPath = storagePath (e.g. `runtime/nginx-php/my-site`).
  //   - `"<segment>"`: sub-directory under storagePath.
  //     subPath = `${storagePath}/${segment}` (e.g.
  //     `application/wordpress/my-site/content`).
  //
  // Both cases land under storagePath. This keeps every deployment's data
  // discoverable at a predictable path for backup/restore tools, and lets
  // the per-deployment cleanup safely `rm -rf` just its subtree.
  //
  // (Older builds left `local_path: "."` mounts at the PVC root with no
  // subPath. Deployments created before this fix have their data at the
  // PVC root; they keep working but the new layout only applies to fresh
  // deploys. A redeploy would not migrate data — operators wanting the
  // new layout must export → recreate.)
  const mounts: PodVolumeMount[] = volumes.map((v): PodVolumeMount => {
    // Tenant-defined extra mount: the subPath is resolved from the PVC ROOT,
    // NOT from this deployment's storagePath. That is what makes the folder
    // shareable with another deployment, and it is also why deleting this
    // deployment with its data leaves the folder alone — the delete only
    // clears the storagePath subtree.
    if (v.pvc_root_path !== undefined) {
      return {
        name: 'tenant-storage',
        mountPath: v.container_path,
        subPath: v.pvc_root_path,
        ...(v.read_only ? { readOnly: true } : {}),
      };
    }
    const key = volumeKey(v);
    if (key === null) {
      // PVC-root sentinel ('.' or null) → mount storagePath, no extra key.
      // storagePath is guaranteed non-empty in normal deploys (service.ts
      // sets it to `${type}/${code}/${name}` at create time); the empty
      // string fallback exists only for the legacy test path that didn't
      // pass storagePath.
      if (!storagePath) {
        return { name: 'tenant-storage', mountPath: v.container_path };
      }
      return { name: 'tenant-storage', mountPath: v.container_path, subPath: storagePath };
    }
    const subPath = storagePath ? `${storagePath}/${key}` : key;
    return { name: 'tenant-storage', mountPath: v.container_path, subPath };
  });

  // Every mount needs its target directory to exist + be writable by the
  // application's runtime user. The PVC is provisioned root:root 0755 by
  // local-path/Longhorn, and most images run as non-root (postgres=999,
  // bitnami=1001, serversideup/php=33, etc.). The init-dirs container
  // pre-creates each subPath with chmod 777 so any image's runtime user
  // can write on first boot.
  //
  // 0777 is acceptable because each tenant gets its own PVC — there's
  // nothing across-tenant to leak. fsGroup at pod level was considered
  // but rejected: no single GID fits all images, and fsGroup recursively
  // chmods on every pod start which is slow on large PVCs.
  // This loop covers tenant-defined extra mounts too: their subPath is a
  // PVC-root-relative folder that may not exist yet on first use.
  const mkdirParts: string[] = [];
  for (const m of mounts) {
    if (m.subPath !== undefined) {
      mkdirParts.push(`mkdir -p /data/${m.subPath} && chmod 777 /data/${m.subPath}`);
    } else {
      // Legacy / test path: no storagePath set, mount is the whole PVC.
      mkdirParts.push('chmod 777 /data');
    }
  }
  const mkdirCmd = mkdirParts.length > 0 ? mkdirParts.join(' && ') : 'true';

  const initDirsContainer = {
    name: 'init-dirs',
    image: 'busybox:1.37',
    command: ['sh', '-c', mkdirCmd],
    volumeMounts: [{ name: 'tenant-storage', mountPath: '/data' }],
    // Asymmetric QoS (ADR-037): CPU request only, memory request==limit.
    resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { memory: '32Mi' } },
  };

  const podVolumes = [{ name: 'tenant-storage', persistentVolumeClaim: { claimName: `${namespace}-storage` } }];

  return { mounts, podVolumes, initDirsContainer };
}

/**
 * Expand template tokens in a single env-var value:
 *   {{SERVICE:<component-name>}} → `${deploymentName}-${component}` (or just
 *       `${deploymentName}` when the app has one component).
 *   {{ENV:<env-var-name>}} → value of that env var if already declared in
 *       this deployment's env map, else throws.
 *   {{ENV_URLSAFE:<env-var-name>}} → same as {{ENV:*}} but the value is
 *       percent-encoded for use inside URLs. Necessary when a generated
 *       password contains reserved chars (`@:/?&=#`) that would corrupt
 *       a connection string like `mongodb://user:pass@host/db`.
 *
 * Unknown component refs throw loudly — a typo would otherwise produce a
 * silent empty string and confuse debugging later.
 */
function expandTokens(
  raw: string,
  ctx: { deploymentName: string; componentNames: readonly string[]; componentCount: number; envMap: Map<string, string> },
): string {
  let out = raw;
  out = out.replace(/\{\{SERVICE:([^}]+)\}\}/g, (_m, comp: string) => {
    const name = comp.trim();
    if (!ctx.componentNames.includes(name)) {
      throw new Error(`env template: unknown component "${name}" referenced via {{SERVICE:${name}}}`);
    }
    return ctx.componentCount <= 1 ? ctx.deploymentName : `${ctx.deploymentName}-${name}`;
  });
  out = out.replace(/\{\{ENV_URLSAFE:([^}]+)\}\}/g, (_m, envName: string) => {
    const name = envName.trim();
    const v = ctx.envMap.get(name);
    if (v === undefined) {
      throw new Error(`env template: unknown env var "${name}" referenced via {{ENV_URLSAFE:${name}}}`);
    }
    return encodeURIComponent(v);
  });
  out = out.replace(/\{\{ENV:([^}]+)\}\}/g, (_m, envName: string) => {
    const name = envName.trim();
    const v = ctx.envMap.get(name);
    if (v === undefined) {
      throw new Error(`env template: unknown env var "${name}" referenced via {{ENV:${name}}}`);
    }
    return v;
  });
  return out;
}

function buildEnvVars(
  fixed: Record<string, string> | undefined,
  configuration: Record<string, unknown> | undefined,
  opts: {
    deploymentName: string;
    componentNames: readonly string[];
    componentCount: number;
    configurableEnvKeys?: readonly string[];
  },
): Array<{ name: string; value: string }> {
  const envMap = new Map<string, string>();

  // Pass 1: fixed env vars — these may contain {{SERVICE:*}} / {{ENV:*}}.
  if (fixed) {
    for (const [key, value] of Object.entries(fixed)) {
      envMap.set(key, value); // raw; tokens expanded in pass 3
    }
  }

  // Pass 2: values from configuration.
  // - If configurableEnvKeys is set, only those keys flow through. Arbitrary
  //   meta params (e.g. `wordpress.siteTitle`) stay in
  //   `deployment.configuration` for platform use but aren't container env.
  // - If unset, legacy behaviour: every stringish key passes through, and a
  //   key already pinned in `fixed` stays pinned.
  //
  // A key declared BOTH fixed and configurable is the tenant's to set, and
  // `fixed` is then its default. The previous rule was an unconditional
  // "fixed wins", which made the manifest contradict itself: the Official
  // apache-php entry lists APACHE_DOCUMENT_ROOT in `fixed` AND in
  // `configurable`, so the panel offered it as editable (it reads the same
  // `configurable` list), the tenant changed it, the value was stored — and
  // this loop dropped it every time. The pod redeployed with the manifest
  // default and the setting looked broken rather than ignored. Same for
  // PHP_OPCACHE_ENABLE in that entry.
  //
  // Scoped to keys the manifest EXPLICITLY declares configurable, so an entry
  // that pins a value without offering it stays pinned, and entries with no
  // `configurable` list keep their existing behaviour exactly.
  if (configuration) {
    const allowed = opts.configurableEnvKeys
      ? new Set(opts.configurableEnvKeys)
      : null;
    for (const [key, value] of Object.entries(configuration)) {
      const declaredConfigurable = allowed?.has(key) ?? false;
      if (allowed && !declaredConfigurable) continue;
      if (envMap.has(key) && !declaredConfigurable) continue; // pinned by the manifest
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        envMap.set(key, String(value));
      }
    }
  }

  // Pass 3: resolve tokens. Uses the map accumulated so far, so {{ENV:X}}
  // references can point at generated or configurable values.
  const ctx = {
    deploymentName: opts.deploymentName,
    componentNames: opts.componentNames,
    componentCount: opts.componentCount,
    envMap,
  };
  const expanded = new Map<string, string>();
  for (const [k, v] of envMap) {
    expanded.set(k, expandTokens(v, ctx));
  }

  return Array.from(expanded, ([name, value]) => ({ name, value }));
}

// ─── Deploy ─────────────────────────────────────────────────────────────────

export async function deployCatalogEntry(
  k8s: K8sClients,
  input: DeployCatalogEntryInput,
): Promise<void> {
  const { deploymentName, namespace, components, volumes, replicaCount, cpuRequest, memoryRequest, configuration, envVars, timezone, configurableEnvKeys } = input;
  // An Auto tenant's pods follow its data (pod-placement.ts resolveAutoPlacement).
  const placement = await resolveAutoPlacement(k8s, namespace, { nodeName: input.nodeName ?? null, storageTier: input.storageTier ?? null });
  const componentCount = components.length;
  const componentNames = components.map(c => c.name);
  const env = buildEnvVars(envVars?.fixed, configuration, {
    deploymentName,
    componentNames,
    componentCount,
    configurableEnvKeys,
  });

  applyMultihostPhpHardening(env, input.multihost);

  // Inject tenant timezone as TZ env var (respected by most Linux base images)
  if (timezone && !env.some((e) => e.name === 'TZ')) {
    env.push({ name: 'TZ', value: timezone });
  }

  // Build password-reset init container for reused data directories.
  //
  // Built PER COMPONENT, not once: the init container mirrors the resources of
  // the container it runs in front of, and that is the only thing keeping it
  // out of the tenant's quota. Kubernetes charges a pod
  // `max(sum(containers), max(initContainers))`, so an init container sized
  // independently of its component inflates the charge for the pod's whole
  // lifetime — invisibly, because our own accounting summed `spec.containers`.
  // See password-reset.ts:initResources and shared/pod-resources.ts.
  const buildPasswordResetFor = (cpu: string, memory: string) =>
    input.reuseExistingData && input.catalogCode && input.passwordEnvVar
      ? buildPasswordResetInitContainer({
          catalogCode: input.catalogCode,
          image: components[0]?.image ?? '',
          storagePath: input.storagePath,
          volumeMountName: 'tenant-storage',
          passwordEnvVar: input.passwordEnvVar,
          cpuRequest: cpu,
          memoryRequest: memory,
        })
      : null;

  // Weighted per-component allocation of the deployment-level CPU/memory
  // budget. Components with hard-pinned `resources` (one-shot Jobs, etc.)
  // are excluded from the budget; the remaining components share the
  // budget by their `resourceShare.weight`, with even-split fallback when
  // no shares are declared. Throws INSUFFICIENT_RESOURCE_BUDGET if the
  // sum of minimums exceeds the budget (on CPU shares: memory only).
  const allocations = allocateResources(
    { cpu: cpuRequest, memory: memoryRequest },
    components.map((c) => ({
      name: c.name,
      type: c.type,
      resources: c.resources,
      resourceShare: c.resourceShare,
    })),
    { cpuScheduling: input.cpuScheduling },
  );

  const primaryComponent = components[primaryComponentIndex(components)];

  for (const component of components) {
    const name = k8sResourceName(deploymentName, component.name, componentCount);
    const labels = deploymentLabels(deploymentName, component.name);

    const allocation = allocations.get(component.name);
    const compCpu = component.resources?.cpu ?? allocation?.cpu ?? cpuRequest;
    const compMem = component.resources?.memory ?? allocation?.memory ?? memoryRequest;
    const passwordResetContainer = buildPasswordResetFor(compCpu, compMem);
    // Pull host-port bindings for this component out of the manifest's
    // top-level networking.host_ports[]. The shape is
    // `{ component, port, protocol }`; we match on component name and
    // (port, uppercase protocol) and stamp `hostPort` on the matching
    // containerPort. Missing match ⇒ container-only port (default).
    const hostPortFor = (port: number, proto: string): number | undefined => {
      const wanted = (proto || 'TCP').toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
      const match = (input.hostPorts ?? []).find(hp =>
        hp.component === component.name && hp.port === port && hp.protocol === wanted,
      );
      return match ? port : undefined;
    };
    const container = {
      name: component.name,
      image: component.image,
      imagePullPolicy: 'Always' as const,
      ports: component.ports.map(p => {
        const hp = hostPortFor(p.port, (p as { protocol?: string }).protocol ?? 'TCP');
        return hp !== undefined
          ? { containerPort: p.port, hostPort: hp, ...(((p as { protocol?: string }).protocol === 'UDP' || (p as { protocol?: string }).protocol === 'udp') ? { protocol: 'UDP' } : {}) }
          : { containerPort: p.port, ...(((p as { protocol?: string }).protocol === 'UDP' || (p as { protocol?: string }).protocol === 'udp') ? { protocol: 'UDP' } : {}) };
      }),
      // Asymmetric QoS (ADR-037):
      //   CPU:    request only, no limit → bursts freely within node
      //           capacity, fair-throttled by cgroup shares under contention.
      //           Namespace-level ResourceQuota on `requests.cpu` is the
      //           customer-plan ceiling.
      //   Memory: request == limit → Guaranteed memory, no OOM risk from
      //           bursting. Memory is incompressible — kernel OOM-kill is
      //           non-graceful and kubelet eviction can cross namespaces.
      resources: {
        requests: { cpu: compCpu, memory: compMem },
        limits: { memory: compMem },
      },
      ...(component.command && component.command.length > 0 ? { command: [...component.command] } : {}),
      ...(component.args && component.args.length > 0 ? { args: [...component.args] } : {}),
      ...(env.length > 0 ? { env } : {}),
    };

    // Scope volumes to what this component actually needs. Undefined on the
    // component preserves legacy share-all; empty array means mounts nothing.
    const componentVolumes = filterVolumesForComponent(volumes, component.volumes);
    // Tenant extras ride along with the primary component only.
    const mountsForComponent = (input.extraMounts && input.extraMounts.length > 0
      && component === primaryComponent)
      ? [...componentVolumes, ...extraMountSpecs(input.extraMounts)]
      : componentVolumes;

    // Compute the firewall pod-template annotations once per call. They're
    // identical for every component because the firewall block lives at
    // the entry/manifest level — every pod the deploy emits should carry
    // the same set so the reconciler is consistent regardless of which
    // component the host-port lands in.
    const firewallAnnotations = buildFirewallAnnotations(input.firewall);
    const diskLimitMb = diskLimitMbFor(input.diskLimits, component.diskClass);

    switch (component.type) {
      case 'deployment':
        await deployK8sDeployment(k8s, diskLimitMb, namespace, name, labels, container, replicaCount, input.storagePath, mountsForComponent, passwordResetContainer, env, placement.nodeName, placement.storageTier, firewallAnnotations, component === primaryComponent ? input.multihost : null);
        break;

      case 'statefulset':
        // Legacy manifest value — always emitted as a Deployment. Older
        // catalog_entries rows in the DB may still carry this type until
        // the next sync; warn and route through the Deployment path so the
        // install still succeeds.
        console.warn(
          `[deployer] component "${name}" in ${namespace} declares deprecated type 'statefulset'; emitting a Deployment. Update the catalog manifest to type: deployment.`,
        );
        await deployK8sDeployment(k8s, diskLimitMb, namespace, name, labels, container, replicaCount, input.storagePath, componentVolumes, passwordResetContainer, env, placement.nodeName, placement.storageTier, firewallAnnotations);
        break;

      case 'cronjob':
        await deployK8sCronJob(k8s, diskLimitMb, namespace, name, labels, container, component.schedule ?? '0 * * * *', input.storagePath, mountsForComponent, placement);
        break;

      case 'job':
        // Jobs are one-shot; create only
        await deployK8sJob(k8s, diskLimitMb, namespace, name, labels, container, input.storagePath, mountsForComponent, placement);
        break;
    }

    // Create Service for components that have ports
    if (component.ports.length > 0 && component.type !== 'cronjob' && component.type !== 'job') {
      await deployK8sService(k8s, namespace, name, labels, component.ports);
    }
  }

  // Tenant namespaces ship with a default-deny-ingress NetworkPolicy
  // (modules/k8s-provisioner/service.ts). For host-port apps the host's
  // nft set + CNI portmap let an external packet reach the pod's veth,
  // but the default-deny then drops it before it gets to the container.
  // Emit a per-deployment policy that allows ingress from anywhere on
  // exactly the firewall ports the operator opened — coupled with the
  // `firewall: { tcp, udp }` block, this is the third leg of the
  // runtime-firewall feature (host fw + hostPort + NetworkPolicy).
  if (input.firewall && (input.firewall.tcp?.length || input.firewall.udp?.length)) {
    await deployFirewallNetworkPolicy(k8s, namespace, input.deploymentName, input.firewall);
  }
}

async function deployFirewallNetworkPolicy(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  firewall: { tcp?: readonly number[]; udp?: readonly (number | string)[] },
): Promise<void> {
  // Build an `ingress` rule listing every numeric tcp/udp port. UDP
  // ranges (e.g. "16384-32768") aren't expressible in K8s
  // NetworkPolicy v1 — endPort is supported but only for a single
  // contiguous range per rule entry. For now, expand explicit numbers
  // and turn ranges into endPort tuples; if a manifest declares
  // multiple ranges or mixed ranges+singletons, each becomes its own
  // ingress rule entry.
  type PortEntry = { protocol: 'TCP' | 'UDP'; port: number; endPort?: number };
  const entries: PortEntry[] = [];
  for (const p of firewall.tcp ?? []) {
    if (typeof p === 'number') entries.push({ protocol: 'TCP', port: p });
  }
  for (const p of firewall.udp ?? []) {
    if (typeof p === 'number') {
      entries.push({ protocol: 'UDP', port: p });
    } else if (typeof p === 'string') {
      const m = p.match(/^(\d+)-(\d+)$/);
      if (m) entries.push({ protocol: 'UDP', port: Number(m[1]), endPort: Number(m[2]) });
      else if (/^\d+$/.test(p)) entries.push({ protocol: 'UDP', port: Number(p) });
    }
  }
  if (entries.length === 0) return;

  const npName = `firewall-allow-${deploymentName}`;
  const body = {
    metadata: {
      name: npName,
      namespace,
      labels: { 'app.kubernetes.io/managed-by': 'platform-api', 'platform.io/firewall-policy': deploymentName },
    },
    spec: {
      podSelector: { matchLabels: { app: deploymentName } },
      policyTypes: ['Ingress'],
      // from: [] (i.e. omitted) means "any source". This is by design —
      // STUN/TURN servers explicitly need internet ingress on these
      // ports, and the operator already opted in via the System
      // Settings host-port toggle + the catalog manifest.
      ingress: [{ ports: entries }],
    },
  };
  try {
    await (k8s as unknown as { networking: { createNamespacedNetworkPolicy: (args: { namespace: string; body: unknown }) => Promise<unknown> } })
      .networking.createNamespacedNetworkPolicy({ namespace, body });
  } catch (err) {
    if (isK8s409(err)) {
      await (k8s as unknown as { networking: { replaceNamespacedNetworkPolicy: (args: { name: string; namespace: string; body: unknown }) => Promise<unknown> } })
        .networking.replaceNamespacedNetworkPolicy({ name: npName, namespace, body });
    } else {
      throw err;
    }
  }
}


/**
 * Where a multi-host deployment's extra mounts go. Both come from the catalog
 * entry's `multihost` block so the image and the platform cannot disagree
 * about a path.
 */
/** Union of pod-level volumes by `name`; the first declaration of a name wins. */
function mergePodVolumes(
  a: Array<Record<string, unknown>> | undefined,
  b: Array<Record<string, unknown>>,
): { volumes?: Array<Record<string, unknown>> } {
  const byName = new Map<string, Record<string, unknown>>();
  for (const v of [...(a ?? []), ...b]) {
    const name = v.name as string;
    if (!byName.has(name)) byName.set(name, v);
  }
  return byName.size > 0 ? { volumes: [...byName.values()] } : {};
}

export interface MultihostMounts {
  /** Include directory the generated vhost ConfigMap is projected into. */
  readonly configDir: string;
  /** Base path the mounted site folders appear under. */
  readonly sitesRoot: string;
  readonly configMapName: string;
  /**
   * The application roots this pod serves, relative to the tenant PVC root.
   * ONE MOUNT EACH — the pod never sees the rest of the volume.
   */
  readonly siteFolders: readonly string[];
}

/**
 * Reduce a set of application roots to the ones that actually need mounting.
 *
 * A root nested inside another arrives at the same files through its parent's
 * mount, and mounting both would nest a volumeMount inside a volumeMount —
 * legal but order-dependent, and a needless way to make a pod fail to start.
 * Sorting shortest-first means a parent is always seen before its children.
 */
export function minimalSiteFolders(folders: readonly string[]): string[] {
  const clean = [...new Set(folders.filter((f) => typeof f === 'string' && f.length > 0))]
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  const kept: string[] = [];
  for (const f of clean) {
    if (!kept.some((k) => f === k || f.startsWith(`${k}/`))) kept.push(f);
  }
  return kept;
}

/**
 * Volume + mounts for multi-host serving.
 *
 * Two mounts, one extra volume:
 *
 *  - the vhost ConfigMap at `configDir`, read-only and **optional**. Optional
 *    matters: the ConfigMap is written by the site reconciler, which may not
 *    have run yet on a first deploy. A required volume would leave the pod
 *    stuck in ContainerCreating; an optional one starts with an empty include
 *    directory and serves the stock document root until the sites land.
 *
 *  - the tenant PVC at `sitesRoot` with NO subPath. This is the same
 *    `tenant-storage` volume the deployment already mounts at its document
 *    root — Kubernetes allows one volume at two mount points — and mounting
 *    the ROOT is what lets a route serve any folder the tenant can see in the
 *    file manager rather than only children of this deployment's storagePath.
 *
 *    It widens what this pod can read to the whole of the tenant's own
 *    storage. That is the same trust boundary SFTP, the file manager and
 *    `extra_mounts` already sit on (one tenant, one PVC), but it IS a
 *    widening, which is why it is tied to the operator explicitly enabling
 *    multi-host rather than applied to every runtime pod.
 */
/**
 * Functions PHP must not have on a pod that mounts the whole tenant volume.
 *
 * `open_basedir` sandboxes the interpreter, but not a CHILD PROCESS: with exec
 * available, `shell_exec("cat /var/www/sites/<neighbour>/config.php")` reads a
 * sibling site's database credentials straight through the sandbox. Measured
 * on the shipped image, not assumed — so the sandbox is only worth anything
 * with this alongside it.
 *
 * Applied in the FPM POOL by the image, which is web-request scope: the CLI
 * SAPI keeps these, so composer, wp-cli, artisan and occ still work from cron
 * and SSH — where they are normally run.
 */
/**
 * Root for per-site session directories, a SIBLING of the site folders rather
 * than a child of one.
 *
 * Inside an application root it would sit under the document root whenever the
 * two are the same — the common case — and the web server would serve
 * `/.php-sessions/sess_<id>` to anyone who asked for it. Out here nothing is
 * under any document root, so no deny rule has to be correct for it to be safe.
 *
 * A site folder can never collide with this name: folder names must start with
 * an alphanumeric character.
 */
/**
 * Container path holding the per-site session directories.
 *
 * Backed by an emptyDir — POD-LOCAL EPHEMERAL STORAGE, not the tenant volume.
 * Sessions were briefly written to the PVC, which isolated them correctly but
 * put login state on the tenant's storage: counted against their quota, swept
 * into their backups, and visible in the file manager. Operator decision
 * keep session storage ephemeral, as it was when it lived in
 * /tmp, and keep the per-site separation that /tmp did not provide.
 *
 * The trade is real and accepted: an emptyDir dies with the pod, and adding a
 * site rewrites the pod template — so adding a website logs out the users of
 * every site sharing that instance.
 */
export const MULTIHOST_SESSION_BASE = '/var/lib/php-sessions';
export const MULTIHOST_SESSION_VOLUME = 'multihost-sessions';

/**
 * Shell clauses that create the per-site session directories, writable by the
 * runtime user.
 *
 * They cannot be left to Kubernetes. kubelet creates a missing `subPath`
 * directory as `root:root 0755`, and every one of these images runs as a
 * non-root user — so the mount appears, PHP is pointed at it, and every session
 * write is denied. Observed exactly that way on DEV.
 *
 * Exported because the reconciler must emit the SAME clauses when it rewrites a
 * live pod: it patches volumeMounts, and a pod that gains a session mount
 * without gaining the matching mkdir is the broken state described above.
 */
export function sessionDirInitCommands(siteFolders: readonly string[]): string[] {
  return minimalSiteFolders(siteFolders).map(
    (f) => `mkdir -p ${MULTIHOST_SESSION_BASE}/${f} && chmod 777 ${MULTIHOST_SESSION_BASE}/${f}`,
  );
}

/**
 * Shell clauses that create each multi-host SITE directory on the tenant PVC,
 * writable by the runtime user.
 *
 * Same reason as the session directories above, one level out: a site's content
 * mount is a `subPath` too, and kubelet creates a missing one as `root:root
 * 0755`. The deployment's own storage path is covered by buildVolumeMountSpec,
 * but a second site added to a multi-host pod is not — its folder arrives
 * unwritable, and the tenant gets a site they cannot install into, upload to,
 * or let their application write a cache into. Observed on DEV installing a
 * second Moodle beside the first: `mkdir /var/www/sites/<site>/www` →
 * Permission denied.
 *
 * Exported for the reconciler, which must emit the SAME clauses when it adds a
 * site to a live pod — a pod that gains the mount without the mkdir is exactly
 * the broken state described above.
 */
export function siteDirInitCommands(siteFolders: readonly string[]): string[] {
  return minimalSiteFolders(siteFolders).map(
    (f) => `mkdir -p /data/${f} && chmod 777 /data/${f}`,
  );
}

/**
 * Recognises a clause emitted by `siteDirInitCommands` FOR ONE OF `folders`.
 *
 * Deliberately not a shape match: `buildVolumeMountSpec` emits an identical
 * clause for the deployment's own storage path, and a rewrite that dropped
 * every clause of that shape would quietly stop re-creating the deployment's
 * own data directory. The reconciler passes the folder set it is managing, so
 * it can only ever remove its own clauses.
 */
export function isSiteDirCommandFor(part: string, folders: readonly string[]): boolean {
  // The init command is ONE string joined by ' && ', and callers split it on
  // that separator — which cuts each clause in half, because a clause contains
  // an ' && ' of its own. So both halves have to be recognised. (Matching the
  // whole clause silently matched nothing, and the rewrite then appended a
  // duplicate on every route change.)
  const trimmed = part.trim();
  return folders.some(
    (f) => trimmed === `mkdir -p /data/${f}` || trimmed === `chmod 777 /data/${f}`,
  );
}

/** Recognises a clause emitted by `sessionDirInitCommands`, for rewrites. */
export function isSessionDirCommand(part: string): boolean {
  return part.includes(`${MULTIHOST_SESSION_BASE}/`);
}

export const MULTIHOST_DISABLED_PHP_FUNCTIONS =
  'exec,shell_exec,system,passthru,popen,proc_open,pcntl_exec';

/**
 * Harden PHP on multi-host pods only.
 *
 * A single-site deployment mounts just its own storage subPath and has no
 * neighbour to reach, so it keeps exec — breaking those would be a regression
 * for no security gain. Multi-host mounts the tenant PVC ROOT, which is what
 * makes exec a cross-site read.
 *
 * An explicit operator value always wins: someone who has read the warning and
 * needs `proc_open` for one deployment can set it, rather than being forced to
 * abandon multi-host. Mutates `env` in place because that is what the caller
 * hands us — see buildEnvVars.
 */
export function applyMultihostPhpHardening(
  env: Array<{ name: string; value: string }>,
  multihost: MultihostMounts | null | undefined,
): void {
  if (!multihost) return;
  const existing = env.find((e) => e.name === 'PHP_DISABLE_FUNCTIONS');
  // An EMPTY value is not an override — it is the absence of one.
  //
  // The catalog manifest carried `default: ""` for this key, and the deploy
  // dialog materialises every parameter whose default is not `undefined`. So
  // every deployment created through the panel arrived here already carrying
  // PHP_DISABLE_FUNCTIONS="", a presence check treated that as "the operator
  // chose this", and the hardening silently did nothing — on exactly the path
  // that creates every multi-host deployment. Deciding from the KEY rather
  // than from its VALUE is what made a security control opt-out by accident.
  //
  // Blank therefore falls back to the platform list, and only a non-empty
  // value is an operator decision. There is deliberately no way to disable the
  // hardening by blanking the field: the failure mode has to be a site that
  // stops working, never a pod that quietly stops being isolated.
  //
  // The platform's list is a FLOOR, not a default: whatever is configured is
  // UNIONED with it, never substituted for it. `PHP_DISABLE_FUNCTIONS` is a
  // tenant-editable variable, so "a non-empty value is an operator decision"
  // meant a tenant could set it to `exec,system` — or to `1` — on their own
  // shared instance and hand themselves back `shell_exec`, `proc_open` and the
  // rest. Adding to the baseline is useful; subtracting from it is not a
  // decision anyone should be able to make from a settings field.
  const baseline = MULTIHOST_DISABLED_PHP_FUNCTIONS.split(',');
  const configured = (existing?.value ?? '').split(',').map((f) => f.trim()).filter(Boolean);
  const merged = [...new Set([...baseline, ...configured])].join(',');
  if (existing) existing.value = merged;
  else env.push({ name: 'PHP_DISABLE_FUNCTIONS', value: merged });
}

export function buildMultihostMounts(
  multihost: MultihostMounts | null | undefined,
  namespace: string,
): { mounts: Array<Record<string, unknown>>; volumes: Array<Record<string, unknown>> } {
  if (!multihost) return { mounts: [], volumes: [] };
  const folders = minimalSiteFolders(multihost.siteFolders);
  return {
    mounts: [
      { name: 'multihost-sites', mountPath: multihost.configDir, readOnly: true },
      // ONE MOUNT PER SERVED APPLICATION ROOT, each with its own subPath.
      //
      // This used to be a single mount of the tenant PVC ROOT, which is what
      // let any one site read and write every other site's files and every
      // other deployment's data. open_basedir now confines the interpreter,
      // but a sandbox is a rule and this is a fact: what the pod cannot see,
      // no misconfiguration, missing directive or future runtime can reach.
      //
      // The cost is that the set of folders is part of the pod template, so
      // adding or removing a site changes it and restarts the pod — where the
      // volume-root mount could add a site with a graceful reload. That is the
      // trade the isolation is worth.
      ...folders.map((folder) => ({
        name: 'tenant-storage',
        mountPath: `${multihost.sitesRoot}/${folder}`,
        subPath: folder,
      })),
      // Per-site session directory on POD-LOCAL storage, one subPath each.
      // Not the tenant volume: session state should not consume a customer's
      // quota or land in their backups. Not a shared /tmp either: a session
      // filename IS the session ID, so one directory for the whole pod let any
      // site replay a neighbour's login.
      ...folders.map((folder) => ({
        name: MULTIHOST_SESSION_VOLUME,
        mountPath: `${MULTIHOST_SESSION_BASE}/${folder}`,
        subPath: folder,
      })),
    ],
    volumes: [
      { name: 'multihost-sites', configMap: { name: multihost.configMapName, optional: true } },
      // emptyDir: dies with the pod, costs the tenant nothing, and is invisible
      // to their file manager and backups. Size-capped like every tenant
      // emptyDir (R37) — session files are tiny; 256 MiB is ~250k sessions.
      { name: MULTIHOST_SESSION_VOLUME, emptyDir: { sizeLimit: TENANT_EMPTYDIR_SIZE_LIMIT } },
      // Only needed when the component mounts no catalog volumes at all;
      // otherwise buildVolumeMountSpec already declared `tenant-storage`.
      { name: 'tenant-storage', persistentVolumeClaim: { claimName: `${namespace}-storage` } },
    ],
  };
}

async function deployK8sDeployment(
  k8s: K8sClients,
  // Node-disk limit for every container in the pod (R37). Second, before the
  // strings, so a call that forgets it fails to compile instead of shifting a
  // number into the wrong slot.
  diskLimitMb: number,
  namespace: string,
  name: string,
  labels: Record<string, string>,
  container: Record<string, unknown>,
  replicaCount: number,
  storagePath: string,
  volumes: MountSpec[] = [],
  passwordResetContainer?: { name: string; image: string; command: readonly string[]; volumeMounts: readonly Record<string, unknown>[]; resources: Record<string, unknown>; securityContext?: Record<string, unknown> } | null,
  envVars?: Array<{ name: string; value: string }>,
  // M3/HA: optional worker pin + tier-aware affinity. Local tier =
  // hard nodeSelector (data is on that one node, pod can't run anywhere
  // else). HA tier = soft preference (Longhorn keeps a replica on the
  // pin node for locality, but if the node fails the scheduler is free
  // to move the pod to a node holding the surviving replica). Without
  // this distinction HA tier provides no actual failover — the pod
  // stays Pending forever waiting for the dead node to come back.
  nodeName?: string | null,
  storageTier?: 'local' | 'ha' | null,
  // Firewall annotations from the catalog manifest's `firewall` block.
  // Stamped onto the pod template's metadata (NOT the Deployment's
  // top-level metadata) so the firewall-reconciler can read them
  // off `kubectl get pods` output. The deploy gate in service.ts has
  // already enforced the per-role allow_host_ports toggle by the time
  // we land here.
  podAnnotations?: Record<string, string>,
  // Multi-host serving (migration 0104). Present only when the deployment has
  // it enabled AND its catalog entry declares the capability.
  multihost?: MultihostMounts | null,
): Promise<void> {
  const selectorLabels = { app: labels.app, component: labels.component };
  const spec = buildVolumeMountSpec(volumes, storagePath, namespace);

  const mh = buildMultihostMounts(multihost, namespace);
  const baseMounts = spec ? spec.mounts : [];
  const allMounts = [...baseMounts, ...mh.mounts];

  const containerWithMounts = allMounts.length > 0
    ? { ...container, volumeMounts: allMounts }
    : container;

  const initContainersList: Record<string, unknown>[] = [];
  if (passwordResetContainer) {
    // Inject env vars so the reset script can read $MARIADB_ROOT_PASSWORD etc.
    initContainersList.push({ ...passwordResetContainer, ...(envVars?.length ? { env: envVars } : {}) });
  }
  // Per-site session directories.
  //
  // PHP writes sessions to the system temp dir, which is ONE /tmp shared by
  // every site in the pod — and a session FILENAME is the session ID, so any
  // site could list /tmp, read a neighbour's session file and present that ID
  // as its own cookie. Account takeover of a sibling site, needing no exec and
  // no sandbox bypass, because /tmp must stay inside open_basedir for sessions
  // to work at all.
  //
  // Giving each application root its own directory moves session files inside
  // the sandbox that already confines that site. The directory has to exist
  // before PHP writes to it — PHP will not create it — so it is created here,
  // where the folder list is already known.
  const sessionDirs = sessionDirInitCommands(multihost ? multihost.siteFolders : []);
  // …and the site content directories themselves, for the same reason.
  const siteDirs = siteDirInitCommands(multihost ? multihost.siteFolders : []);
  // The init container creates the session directories. kubelet creates a
  // missing subPath as root:root 0755 and these images run non-root, so a
  // mount without the matching mkdir gives the site a directory it cannot
  // write — PHP is pointed at it and every session write is denied silently.
  const sessionVolumeMount = { name: MULTIHOST_SESSION_VOLUME, mountPath: MULTIHOST_SESSION_BASE };
  const extraInitClauses = [...siteDirs, ...sessionDirs];
  if (spec) {
    if (extraInitClauses.length > 0) {
      const init = spec.initDirsContainer as { command?: string[]; volumeMounts?: Array<Record<string, unknown>> };
      if (init.command && init.command.length === 3) {
        init.command[2] = `${init.command[2]} && ${extraInitClauses.join(' && ')}`;
      }
      // It writes into the session volume, so it has to mount it. The site
      // directories live on the tenant PVC, which this container already
      // mounts at /data.
      if (sessionDirs.length > 0) {
        init.volumeMounts = [...(init.volumeMounts ?? []), sessionVolumeMount];
      }
    }
    initContainersList.push(spec.initDirsContainer);
  } else if (sessionDirs.length > 0) {
    initContainersList.push({
      name: 'init-dirs',
      image: 'busybox:1.37',
      command: ['sh', '-c', sessionDirs.join(' && ')],
      volumeMounts: [sessionVolumeMount],
      resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { memory: '32Mi' } },
    });
  }
  const initContainers = initContainersList.length > 0 ? initContainersList : undefined;

  const podSpec: Record<string, unknown> = {
    ...(initContainers ? { initContainers } : {}),
    containers: [containerWithMounts],
    // M9: tenant workloads never call the Kubernetes API — don't mount a
    // ServiceAccount token they could exfiltrate + replay.
    automountServiceAccountToken: false,
    // Merge by name: buildVolumeMountSpec already declares `tenant-storage`
    // when the component mounts catalog volumes, and the multi-host block
    // declares it too for the case where it does not. Two pod volumes sharing
    // a name is an admission error, so take the union rather than concatenate.
    ...(mergePodVolumes(spec?.podVolumes, mh.volumes)),
  };
  // The tenant's pin: hard on the local tier, a preference on HA (the pod may
  // fail over to a node holding a surviving replica). One helper for every
  // tenant pod creator — ci-tenant-pod-placement.sh.
  Object.assign(podSpec, tenantPodScheduling({ nodeName: nodeName ?? null, storageTier: storageTier ?? null }));

  // Pod-template metadata: labels are mandatory for the selector; annotations
  // are conditional so non-firewall apps render a clean Pod spec.
  const templateMetadata: Record<string, unknown> = { labels };
  if (podAnnotations && Object.keys(podAnnotations).length > 0) {
    templateMetadata.annotations = { ...podAnnotations };
  }

  const body = {
    metadata: { name, namespace, labels },
    spec: {
      replicas: replicaCount,
      selector: { matchLabels: selectorLabels },
      // Recreate (kill old before new) is mandatory for tenant workloads
      // because the storage PVC is RWO. Default RollingUpdate with
      // maxSurge=25% allows a new pod to spin up alongside the old one,
      // and the new pod gets stuck in Multi-Attach because the old pod
      // still holds the volume. This deadlock is observable as
      // "Init:0/1" persisting across restarts. Stateful pods (DB,
      // anything backed by a single PVC) must use Recreate.
      strategy: { type: 'Recreate' },
      template: {
        metadata: templateMetadata,
        spec: boundTenantPodDisk(podSpec as Record<string, unknown> & { containers: unknown[] }, diskLimitMb),
      },
    },
  } as Record<string, unknown>;

  try {
    await k8s.apps.createNamespacedDeployment({ namespace, body } as Parameters<typeof k8s.apps.createNamespacedDeployment>[0]);
  } catch (err: unknown) {
    if (isK8s409(err)) {
      await k8s.apps.replaceNamespacedDeployment({ name, namespace, body } as Parameters<typeof k8s.apps.replaceNamespacedDeployment>[0]);
    } else {
      throw err;
    }
  }
}

async function deployK8sCronJob(
  k8s: K8sClients,
  diskLimitMb: number,
  namespace: string,
  name: string,
  labels: Record<string, string>,
  container: Record<string, unknown>,
  schedule: string,
  storagePath: string = '',
  volumes: MountSpec[] = [],
  placement: TenantPodPlacement = { nodeName: null, storageTier: null },
): Promise<void> {
  const spec = buildVolumeMountSpec(volumes, storagePath, namespace);
  const containerWithMounts = spec ? { ...container, volumeMounts: spec.mounts } : container;
  const initContainers = spec ? [spec.initDirsContainer] : undefined;

  const body = {
    metadata: { name, namespace, labels },
    spec: {
      schedule,
      jobTemplate: {
        metadata: { labels },
        spec: {
          template: {
            metadata: { labels },
            spec: boundTenantPodDisk({
              ...(initContainers ? { initContainers } : {}),
              containers: [containerWithMounts],
              // M9: tenant cron pods never call the Kubernetes API.
              automountServiceAccountToken: false,
              restartPolicy: 'OnFailure',
              ...(spec ? { volumes: spec.podVolumes } : {}),
              // Unpinned, a run could land on another node than the one
              // holding the tenant's RWO volume and never attach it.
              ...tenantPodScheduling(placement),
            }, diskLimitMb),
          },
        },
      },
    },
  };

  try {
    await (k8s as unknown as { batch: { createNamespacedCronJob: (args: Record<string, unknown>) => Promise<void> } }).batch.createNamespacedCronJob({ namespace, body });
  } catch (err: unknown) {
    if (isK8s409(err)) {
      await (k8s as unknown as { batch: { replaceNamespacedCronJob: (args: Record<string, unknown>) => Promise<void> } }).batch.replaceNamespacedCronJob({ name, namespace, body });
    } else {
      throw err;
    }
  }
}

async function deployK8sJob(
  k8s: K8sClients,
  diskLimitMb: number,
  namespace: string,
  name: string,
  labels: Record<string, string>,
  container: Record<string, unknown>,
  storagePath: string = '',
  volumes: MountSpec[] = [],
  placement: TenantPodPlacement = { nodeName: null, storageTier: null },
): Promise<void> {
  const spec = buildVolumeMountSpec(volumes, storagePath, namespace);
  const containerWithMounts = spec ? { ...container, volumeMounts: spec.mounts } : container;
  const initContainers = spec ? [spec.initDirsContainer] : undefined;

  const body = {
    metadata: { name, namespace, labels },
    spec: {
      template: {
        metadata: { labels },
        spec: boundTenantPodDisk({
          ...(initContainers ? { initContainers } : {}),
          containers: [containerWithMounts],
          // M9: tenant job pods never call the Kubernetes API.
          automountServiceAccountToken: false,
          restartPolicy: 'Never',
          ...(spec ? { volumes: spec.podVolumes } : {}),
          ...tenantPodScheduling(placement),
        }, diskLimitMb),
      },
      backoffLimit: 3,
    },
  };

  try {
    await (k8s as unknown as { batch: { createNamespacedJob: (args: Record<string, unknown>) => Promise<void> } }).batch.createNamespacedJob({ namespace, body });
  } catch (err: unknown) {
    if (isK8s409(err)) {
      // Jobs cannot be updated; ignore conflict
    } else {
      throw err;
    }
  }
}

async function deployK8sService(
  k8s: K8sClients,
  namespace: string,
  name: string,
  labels: Record<string, string>,
  ports: Array<{ port: number; protocol: string; ingress?: boolean }>,
): Promise<void> {
  const svcPorts = ports.map((p, i) => ({
    name: `port-${i}`,
    port: p.port,
    targetPort: p.port,
    protocol: p.protocol.toUpperCase() === 'UDP' ? 'UDP' as const : 'TCP' as const,
  }));

  const body = {
    metadata: { name, namespace, labels },
    spec: {
      type: 'ClusterIP',
      selector: { app: labels.app, component: labels.component },
      ports: svcPorts,
    },
  };

  try {
    await k8s.core.createNamespacedService({ namespace, body });
  } catch (err: unknown) {
    if (isK8s409(err)) {
      await k8s.core.deleteNamespacedService({ name, namespace });
      await k8s.core.createNamespacedService({ namespace, body });
    } else {
      throw err;
    }
  }
}

// ─── Stop (scale to 0 / suspend) ───────────────────────────────────────────

export async function stopDeployment(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  components: readonly DeployComponentInput[],
): Promise<void> {
  const componentCount = components.length;

  for (const component of components) {
    const name = k8sResourceName(deploymentName, component.name, componentCount);

    try {
      if (component.type === 'deployment' || component.type === 'statefulset') {
        // Read current scale, set replicas to 0, replace
        const current = await k8s.apps.readNamespacedDeploymentScale({ name, namespace });
        const scale = current as { metadata?: Record<string, unknown>; spec?: Record<string, unknown> };
        await k8s.apps.replaceNamespacedDeploymentScale({
          name,
          namespace,
          body: { ...scale, spec: { ...scale.spec, replicas: 0 } },
        } as Parameters<typeof k8s.apps.replaceNamespacedDeploymentScale>[0]);
      }
    } catch (err: unknown) {
      console.error(`[k8s-deployer] Failed to stop ${name}:`, err instanceof Error ? err.message : String(err));
      if (!isK8s404(err)) throw err;
    }
  }
}

// ─── Start (scale back up / resume) ─────────────────────────────────────────

export async function startDeployment(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  components: readonly DeployComponentInput[],
  replicas: number,
): Promise<void> {
  const componentCount = components.length;

  for (const component of components) {
    const name = k8sResourceName(deploymentName, component.name, componentCount);

    try {
      if (component.type === 'deployment' || component.type === 'statefulset') {
        const current = await k8s.apps.readNamespacedDeploymentScale({ name, namespace });
        const scale = current as { metadata?: Record<string, unknown>; spec?: Record<string, unknown> };
        await k8s.apps.replaceNamespacedDeploymentScale({
          name,
          namespace,
          body: { ...scale, spec: { ...scale.spec, replicas } },
        } as Parameters<typeof k8s.apps.replaceNamespacedDeploymentScale>[0]);
      } else if (component.type === 'cronjob') {
        await (k8s as unknown as { batch: { patchNamespacedCronJob: (args: Record<string, unknown>, mw: typeof STRATEGIC_MERGE_PATCH) => Promise<void> } }).batch.patchNamespacedCronJob({
          name,
          namespace,
          body: { spec: { suspend: false } },
        }, STRATEGIC_MERGE_PATCH);
      }
    } catch (err: unknown) {
      if (!isK8s404(err)) throw err;
    }
  }
}

// ─── Restart: delete the pods; the Deployment recreates them (Recreate) ─────

export async function restartDeployment(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  components: readonly DeployComponentInput[],
): Promise<void> {
  // Restart by deleting pods — the Deployment controller will recreate them
  const componentCount = components.length;

  for (const component of components) {
    if (component.type === 'cronjob' || component.type === 'job') continue;

    const name = k8sResourceName(deploymentName, component.name, componentCount);

    try {
      // Find all pods owned by this component
      const pods = await k8s.core.listNamespacedPod({
        namespace,
        labelSelector: `app=${deploymentName},component=${component.name}`,
      });

      const podList = (pods as { items?: Array<{ metadata?: { name?: string } }> }).items ?? [];

      // Delete each pod — the controller will recreate them
      for (const pod of podList) {
        const podName = pod.metadata?.name;
        if (podName) {
          try {
            await k8s.core.deleteNamespacedPod({ name: podName, namespace });
          } catch (err: unknown) {
            if (!isK8s404(err)) throw err;
          }
        }
      }

      // If no pods found by label, try by resource name prefix
      if (podList.length === 0) {
        const allPods = await k8s.core.listNamespacedPod({ namespace });
        const matchingPods = ((allPods as { items?: Array<{ metadata?: { name?: string } }> }).items ?? [])
          .filter(p => p.metadata?.name?.startsWith(name));

        for (const pod of matchingPods) {
          const podName = pod.metadata?.name;
          if (podName) {
            try {
              await k8s.core.deleteNamespacedPod({ name: podName, namespace });
            } catch (err: unknown) {
              if (!isK8s404(err)) throw err;
            }
          }
        }
      }
    } catch (err: unknown) {
      if (!isK8s404(err)) throw err;
    }
  }
}

// ─── Delete ─────────────────────────────────────────────────────────────────

export async function deleteDeploymentResources(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  components: readonly DeployComponentInput[],
): Promise<void> {
  const componentCount = components.length;

  for (const component of components) {
    const name = k8sResourceName(deploymentName, component.name, componentCount);

    try {
      if (component.type === 'deployment' || component.type === 'statefulset') {
        await k8s.apps.deleteNamespacedDeployment({ name, namespace });
      } else if (component.type === 'cronjob') {
        await (k8s as unknown as { batch: { deleteNamespacedCronJob: (args: Record<string, unknown>) => Promise<void> } }).batch.deleteNamespacedCronJob({ name, namespace });
      } else if (component.type === 'job') {
        await (k8s as unknown as { batch: { deleteNamespacedJob: (args: Record<string, unknown>) => Promise<void> } }).batch.deleteNamespacedJob({ name, namespace });
      }
    } catch (err: unknown) {
      if (!isK8s404(err)) throw err;
    }

    // Delete associated Service
    if (component.ports.length > 0 && component.type !== 'cronjob' && component.type !== 'job') {
      try {
        await k8s.core.deleteNamespacedService({ name, namespace });
      } catch (err: unknown) {
        if (!isK8s404(err)) throw err;
      }
    }
  }
}

// ─── Status ─────────────────────────────────────────────────────────────────

export async function getDeploymentStatus(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  components: readonly DeployComponentInput[],
  /**
   * Optional pre-read of every Deployment and Pod in the cluster. When given,
   * component status is resolved from it instead of one API round-trip per
   * component — see workload-snapshot.ts for why that matters. Omit it and the
   * per-call read path runs exactly as before.
   */
  snapshot?: WorkloadSnapshot,
): Promise<AggregateDeploymentStatus> {
  const componentCount = components.length;
  const componentStatuses: ComponentPodStatus[] = [];

  for (const component of components) {
    const name = k8sResourceName(deploymentName, component.name, componentCount);

    if (component.type === 'deployment' || component.type === 'statefulset') {
      const status = await getK8sDeploymentStatus(k8s, namespace, name, deploymentName, component.name, snapshot);
      componentStatuses.push(status);
    } else if (component.type === 'cronjob') {
      // CronJobs are either suspended or active
      componentStatuses.push({
        name: component.name,
        type: 'cronjob',
        phase: 'running',
        ready: true,
      });
    } else {
      componentStatuses.push({
        name: component.name,
        type: component.type,
        phase: 'running',
        ready: true,
      });
    }
  }

  // Aggregate status: failed if any non-optional component failed, running if all ready
  const requiredComponents = componentStatuses.filter((cs, i) => !components[i].optional);

  let aggregatePhase: AggregateDeploymentStatus['phase'] = 'running';
  let aggregateReady = true;

  if (requiredComponents.some(c => c.phase === 'failed')) {
    aggregatePhase = 'failed';
    aggregateReady = false;
  } else if (requiredComponents.some(c => c.phase === 'not_deployed')) {
    aggregatePhase = 'not_deployed';
    aggregateReady = false;
  } else if (requiredComponents.some(c => c.phase === 'stopped')) {
    aggregatePhase = 'stopped';
    aggregateReady = false;
  } else if (requiredComponents.some(c => c.phase === 'starting')) {
    aggregatePhase = 'starting';
    aggregateReady = false;
  }

  return {
    phase: aggregatePhase,
    ready: aggregateReady,
    components: componentStatuses,
  };
}

/**
 * Parses a Kubernetes "exceeded quota" event message into a human-readable
 * form that names the exhausted resource.
 *
 * K8s format (may contain multiple resources separated by commas):
 *   exceeded quota: <quota-name>, requested: limits.cpu=500m, used: limits.cpu=500m, limited: limits.cpu=500m
 *
 * Output example:
 *   Quota exceeded — CPU limit: requesting 500m, already claimed 500m of 500m limit.
 *   Free up resources or upgrade the plan.
 *
 * ★ "claimed", not "using". None of these numbers is usage: `requests.*` is
 * what the tenant's pods reserve and `limits.*` is what they are allowed to
 * burst to, charged in full the moment a container starts. Reporting either
 * as "already using" sends a tenant to a usage page that correctly shows a
 * fraction of it, and makes the platform look wrong about its own quota.
 * The frontend decoder accepts both words — stored errors carry the old one.
 */
export function formatQuotaExceededMessage(raw: string): string {
  const LABEL_MAP: Record<string, string> = {
    'limits.cpu': 'CPU limit',
    'limits.memory': 'memory limit',
    'requests.cpu': 'CPU request',
    'requests.memory': 'memory request',
    'requests.storage': 'storage request',
    'count/pods': 'pod count',
    'count/services': 'service count',
    'persistentvolumeclaims': 'PVC count',
  };

  // Extract key=value pairs from a "requested: …" / "used: …" / "limited: …" section.
  const parseSection = (label: string): Record<string, string> => {
    const m = raw.match(new RegExp(`${label}:\\s*([^,]+(?:,[^,]+(?:=)[^,]+)*)`));
    if (!m) return {};
    const out: Record<string, string> = {};
    for (const pair of m[1].split(/,\s*/)) {
      const [k, v] = pair.split('=');
      if (k && v) out[k.trim()] = v.trim();
    }
    return out;
  };

  const requested = parseSection('requested');
  const used = parseSection('used');
  const limited = parseSection('limited');

  const parts: string[] = [];
  for (const key of Object.keys(requested)) {
    const label = LABEL_MAP[key] ?? key;
    const req = requested[key];
    const cur = used[key];
    const lim = limited[key];
    if (req && cur && lim) {
      parts.push(`${label}: requesting ${req}, already claimed ${cur} of ${lim} limit`);
    } else if (req && lim) {
      parts.push(`${label}: requesting ${req}, limit is ${lim}`);
    } else {
      parts.push(`${label}: ${req}`);
    }
  }

  const detail = parts.length > 0 ? parts.join('; ') : raw;
  return `Quota exceeded — ${detail}. Free up resources or upgrade the plan.`;
}

async function getK8sDeploymentStatus(
  k8s: K8sClients,
  namespace: string,
  name: string,
  baseName: string,
  componentName: string,
  snapshot?: WorkloadSnapshot,
): Promise<ComponentPodStatus> {
  let deployment: SnapshotDeployment;
  if (snapshot) {
    // Absent from a cluster-wide list means the object does not exist — the
    // same conclusion the read path draws from a 404.
    const found = snapshot.deployments.get(deploymentKey(namespace, name));
    if (!found) return { name: componentName, type: 'deployment', phase: 'not_deployed', ready: false };
    deployment = found;
  } else {
    try {
      deployment = await k8s.apps.readNamespacedDeployment({ name, namespace }) as SnapshotDeployment;
    } catch (err: unknown) {
      if (isK8s404(err)) return { name: componentName, type: 'deployment', phase: 'not_deployed', ready: false };
      throw err;
    }
  }

  const componentStatus = await classifyDeployment(
    k8s, namespace, name, baseName, componentName, deployment, snapshot,
  );
  // The hold is stamped by quiesce() BEFORE it scales the workload down and
  // cleared by unquiesce() only once the workload is available again, so it
  // covers the whole window in which the replica count is the operation's.
  return deployment.metadata?.annotations?.[STORAGE_QUIESCED_ANNOTATION] === 'true'
    ? { ...componentStatus, heldByStorageOp: true }
    : componentStatus;
}

/** Epoch ms of a pod's creation, or null when absent / unparseable. */
function podCreatedAtMs(pod: SnapshotPod): number | null {
  const raw = pod.metadata?.creationTimestamp;
  if (raw === undefined) return null;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The oldest live pod's creation time, or null if any live pod's is unknown —
 * "every pod is newer than X" cannot be claimed about a pod with no timestamp.
 */
function oldestPodCreatedAtMs(pods: readonly SnapshotPod[]): number | null {
  if (pods.length === 0) return null;
  let oldest = Number.POSITIVE_INFINITY;
  for (const p of pods) {
    const ms = podCreatedAtMs(p);
    if (ms === null) return null;
    if (ms < oldest) oldest = ms;
  }
  return oldest;
}

async function classifyDeployment(
  k8s: K8sClients,
  namespace: string,
  name: string,
  baseName: string,
  componentName: string,
  deployment: SnapshotDeployment,
  snapshot?: WorkloadSnapshot,
): Promise<ComponentPodStatus> {
  const spec = deployment.spec;
  const status = deployment.status;
  const desiredReplicas = spec?.replicas ?? 1;
  const readyReplicas = status?.readyReplicas ?? 0;

  if (desiredReplicas === 0) {
    return { name: componentName, type: 'deployment', phase: 'stopped', ready: false };
  }

  // Check for pod failures — use baseName for app label selector.
  // The field set this reads (and why deletionTimestamp/reason must stay) is
  // documented on SnapshotPod in workload-snapshot.ts.
  let podList: readonly SnapshotPod[];
  if (snapshot) {
    // In-process equivalent of `labelSelector: app=<baseName>`.
    podList = podsForApp(snapshot, namespace, baseName);
  } else {
    const pods = await k8s.core.listNamespacedPod({ namespace, labelSelector: `app=${baseName}` });
    podList = (pods as { items?: SnapshotPod[] }).items ?? [];
  }

  // Dead pod OBJECTS the controller has already replaced — a node-reboot
  // corpse, a drained pod, a completed rollout casualty — sit in the namespace
  // for as long as the kubelet's terminated-pod GC lets them (default: 12500
  // pods, i.e. effectively forever). They are not this workload; reading their
  // container statuses is what reported three healthy 1/1 production tenants as
  // "Workload ran out of memory" (their corpses exited 137 at a
  // node shutdown). Filter once, up front, so neither the failure scan NOR the
  // host-node column can pick one up.
  const livePods = podList.filter((p) => !isReplacedPodRecord({
    phase: p.status?.phase,
    reason: p.status?.reason,
    deletionTimestamp: p.metadata?.deletionTimestamp,
  }));

  // First scheduled node — used by status-reconciler to populate
  // deployments.current_node_name for the admin UI's "host node" column.
  const nodeName = livePods.find((p) => p.spec?.nodeName)?.spec?.nodeName ?? null;

  for (const pod of livePods) {
    for (const cs of (pod.status?.containerStatuses ?? [])) {
      // Check waiting state (CrashLoopBackOff, ImagePullBackOff, etc.)
      const waitReason = cs.state?.waiting?.reason;
      if (waitReason === 'CrashLoopBackOff' || waitReason === 'ImagePullBackOff' || waitReason === 'ErrImagePull') {
        return {
          name: componentName,
          type: 'deployment',
          phase: 'failed',
          ready: false,
          message: `${waitReason}: ${cs.state?.waiting?.message ?? ''}`.trim(),
        };
      }

      // Check terminated state (OOMKilled, Error, etc.). describeTermination
      // relabels a bare SIGKILL (exitCode 137, reason "Error") as OOMKilled,
      // which is what the kubelet reports for some cgroup OOM group kills.
      const terminatedReason = describeTermination(cs.state?.terminated);
      if (isOomTermination(cs.state?.terminated) || terminatedReason === 'Error') {
        const exitCode = cs.state?.terminated?.exitCode;
        const terminatedMsg = cs.state?.terminated?.message ?? '';
        const detail = exitCode !== undefined ? `exit code ${exitCode}` : '';
        const parts = [terminatedReason, terminatedMsg, detail].filter(Boolean);
        return {
          name: componentName,
          type: 'deployment',
          phase: 'failed',
          ready: false,
          message: parts.join(': ').trim(),
        };
      }
    }

    // Check Pending pods with no container statuses (PVC not found, Unschedulable, etc.)
    if (pod.status?.phase === 'Pending' && (!pod.status.containerStatuses || pod.status.containerStatuses.length === 0)) {
      const conditions = pod.status.conditions ?? [];
      const unschedulable = conditions.find(
        c => c.type === 'PodScheduled' && c.status === 'False',
      );
      if (unschedulable?.message) {
        return {
          name: componentName,
          type: 'deployment',
          phase: 'failed',
          ready: false,
          message: unschedulable.message,
        };
      }
    }
  }

  if (readyReplicas >= desiredReplicas) {
    const oldest = oldestPodCreatedAtMs(livePods);
    return {
      name: componentName, type: 'deployment', phase: 'running', ready: true, nodeName,
      ...(oldest !== null ? { oldestPodCreatedAtMs: oldest } : {}),
    };
  }

  // Check K8s events for FailedCreate (quota exceeded, etc.) and
  // Pod-level FailedAttachVolume — always check when not ready.
  //
  // FailedAttachVolume is the most common reason a tenant pod gets
  // stuck in Init: the Longhorn PVC can't attach because the volume
  // is detached/faulted (e.g. replica scheduling failed because no
  // node has enough free disk). The Pod is technically Scheduled and
  // PodScheduled=True, so the earlier unschedulable check above
  // returns nothing — without this branch the reconciler reports
  // `pending` with no detail until the 60-min stale timeout flips it
  // to `Timed out: No progress detected`. Surface it immediately.
  if (desiredReplicas > 0) {
    try {
      const events = await k8s.core.listNamespacedEvent({ namespace });
      const eventItems = (events as { items?: readonly {
        reason?: string;
        message?: string;
        type?: string;
        lastTimestamp?: string;
        involvedObject?: { kind?: string; name?: string };
      }[] }).items ?? [];

      // ReplicaSet quota / forbidden errors first (existing behavior).
      const failedEvent = eventItems.find(
        e => e.reason === 'FailedCreate' && e.involvedObject?.kind === 'ReplicaSet' && e.involvedObject?.name?.startsWith(name),
      );
      if (failedEvent?.message) {
        const msg = failedEvent.message;
        if (msg.includes('exceeded quota')) {
          return { name: componentName, type: 'deployment', phase: 'failed', ready: false,
            message: formatQuotaExceededMessage(msg) };
        }
        return { name: componentName, type: 'deployment', phase: 'failed', ready: false, message: msg };
      }

      // Pod-level volume / image / config errors. We classify a few
      // well-known reasons to user-friendly text, fall through to
      // the raw event message for everything else.
      const podName = livePods[0] && (livePods[0] as { metadata?: { name?: string } }).metadata?.name;
      const podEvents = podName
        ? eventItems.filter(e => e.involvedObject?.kind === 'Pod' && e.involvedObject?.name === podName)
        : eventItems.filter(e => e.involvedObject?.kind === 'Pod');
      const volEvent = podEvents.find(e => e.reason === 'FailedAttachVolume' || e.reason === 'FailedMount');
      if (volEvent?.message) {
        const msg = volEvent.message;
        if (msg.includes('not ready for workloads') || msg.includes('faulted')) {
          return {
            name: componentName,
            type: 'deployment',
            phase: 'failed',
            ready: false,
            message: 'Storage volume is faulted: replica scheduling failed (likely insufficient free disk on cluster nodes). Operator action required.',
          };
        }
        if (msg.includes('insufficient storage')) {
          return {
            name: componentName,
            type: 'deployment',
            phase: 'failed',
            ready: false,
            message: 'Storage scheduling failed: no cluster node has enough free disk for the requested volume.',
          };
        }
        return {
          name: componentName,
          type: 'deployment',
          phase: 'failed',
          ready: false,
          message: `Volume attach failed: ${msg.slice(0, 240)}`,
        };
      }
      const imgEvent = podEvents.find(e => e.reason === 'Failed' || e.reason === 'BackOff');
      if (imgEvent?.message?.match(/(ImagePull|manifest unknown|denied)/i)) {
        return {
          name: componentName,
          type: 'deployment',
          phase: 'failed',
          ready: false,
          message: `Image pull error: ${imgEvent.message.slice(0, 240)}`,
        };
      }
    } catch { /* events not available */ }
  }

  return {
    name: componentName,
    type: 'deployment',
    phase: 'starting',
    ready: false,
    message: `${readyReplicas}/${desiredReplicas} replicas ready`,
    nodeName,
  };
}


/**
 * Deployment CRUD service.
 *
 * Manages the unified deployments table that replaces both workloads and application_instances.
 */

import { eq, and, ne, desc, asc, lt, gt, sql, isNotNull } from 'drizzle-orm';
import { deployments, catalogEntries, catalogEntryVersions, tenants, clusterNodes, hostingPlans, ingressRoutes, domains } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';
import { DATABASE_ROOT, canonicalDatabasePath, checkRequiredParameters, isUnderDatabaseRoot, normalizeMountPath, type Parameter } from '@insula/api-contracts';
import { adoptFolderForNewDatabase, refuseDetachedData, releaseDatabaseFolderOnDelete, type InstanceControl } from './database-data.js';
import { InsufficientResourceBudgetError, budgetShortfallAdvice } from './resource-allocator.js';
import { findAdminPasswordEnvVar } from './password-reset.js';
import { capabilityOf, deleteDeploymentSites, multihostMountsFor, loadSiteFoldersFor } from '../multihost/reconciler.js';
import { DETACHED_ROUTE_TARGET } from '../ingress-routes/detach.js';
import {
  isCustomDeployment,
  customSpecImages,
  dispatchCustomStop,
  dispatchCustomStart,
  dispatchCustomScale,
  dispatchCustomHardDelete,
  dispatchCustomResources,
  dispatchCustomRedeploy,
} from './custom-dispatch.js';

/**
 * Translate an allocator INSUFFICIENT_BUDGET error to a 400 ApiError with
 * structured per-component minimums so the UI can render an actionable
 * "raise budget to X" message.
 */
function rethrowAsApiErrorIfBudget(err: unknown): never {
  if (err instanceof InsufficientResourceBudgetError) {
    throw new ApiError(
      'INSUFFICIENT_RESOURCE_BUDGET',
      err.message,
      400,
      {
        required: err.required,
        assigned: err.assigned,
        perComponentMinimums: err.perComponentMinimums,
        shortOn: err.shortOn,
      },
      budgetShortfallAdvice(err.shortOn),
    );
  }
  throw err;
}
import { encodeCursor, decodeCursor } from '../../shared/pagination.js';
import { getTenantById } from '../tenants/service.js';
import { newWorkloadCpuFor } from '../cpu-migration/new-workload.js';
import type { CpuSchedulingMode } from '../cpu-migration/resolve.js';
import { ensureTieredQuotaRoom } from '../cpu-migration/effects.js';
import { cpuRequestToMillis } from '../cpu-migration/plan.js';
import { assertTenantActive } from '../tenants/guards.js';
import { getSettings as getSystemSettings } from '../system-settings/service.js';
import {
  deployCatalogEntry,
  stopDeployment,
  startDeployment,
  deleteDeploymentResources,
} from './k8s-deployer.js';
import type { DeployComponentInput } from './k8s-deployer.js';
import { componentDiskClass } from '../tenant-disk/pod-bounds.js';
import { getTenantDiskLimits } from '../tenant-disk/limits.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { Database } from '../../db/index.js';
import type { CreateDeploymentInput, UpdateDeploymentInput } from './schema.js';
import type { PaginationMeta } from '../../shared/response.js';
import { assertApplicationRoom, refuseDeleted, withApplicationSlot } from './application-limit.js';
import { isPlatformOnlyConfigKey, withoutPlatformOnlyConfig, withStoredPlatformOnlyConfig } from './platform-only-config.js';

// ─── Error Helpers ──────────────────────────────────────────────────────────

const deploymentNotFound = (id: string) =>
  new ApiError('DEPLOYMENT_NOT_FOUND', `Deployment '${id}' not found`, 404, { deployment_id: id }, 'Verify deployment exists');

const catalogEntryNotFound = (id: string) =>
  new ApiError('CATALOG_ENTRY_NOT_FOUND', `Catalog entry '${id}' not found`, 404, { catalog_entry_id: id }, 'Verify catalog entry exists');

// ─── Helpers ────────────────────────────────────────────────────────────────

export function parseJsonField<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return null; }
  }
  return value as T;
}

export function generateSecurePassword(length: number): string {
  // Charset chosen to be safe across every embedding:
  //  - URL components (no `@:/?&=#`)
  //  - Shell variables / heredocs (no `$ \` ' "`)
  //  - YAML/JSON values (no `& : { } [ ]`)
  //  - bitnami-style discourse.conf and similar templates (no `# &`)
  // 64 chars from [a-zA-Z0-9_-] gives ~6 bits/char → 64-char password = ~384
  // bits of entropy (well above the 256-bit NIST recommendation).
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}


/**
 * Reject a tenant mount that lands on a path the catalog manifest already
 * mounts. Kubernetes refuses a container with two volumeMounts on one
 * mountPath, and that surfaces as an opaque admission failure long after the
 * form is gone. The Zod schema cannot catch this: it only sees the tenant's
 * own list, never the manifest's volumes.
 */
/**
 * A standalone database instance takes no extra mounts. A folder of the
 * tenant's mounted over /usr/local/bin or /etc/mysql/conf.d would run the
 * tenant's code as the container's root — the platform's administrator login
 * there (db-admin-access.ts). Refused on create and edit, and left out of
 * every render (stored ones from before are cleared by the reconciler).
 */
function refuseExtraMountsOnDatabase(
  entryType: string | null | undefined,
  extraMounts: ReadonlyArray<unknown> | null | undefined,
): void {
  if (entryType !== 'database' || !extraMounts || extraMounts.length === 0) return;
  throw new ApiError('EXTRA_MOUNTS_NOT_ALLOWED', 'A database instance cannot mount extra folders', 400, { field: 'extra_mounts' },
    'Import files through the SQL Manager instead; it reads them from your file storage.');
}

/**
 * A database instance may not run below its catalog entry's minimum memory.
 * The panel already offers that floor, but the API took anything — and below
 * it the instance's own reset init container is OOM-killed on every start
 * (MongoDB's below 256Mi: mongod and mongosh share the limit), so it never
 * comes back after a restart.
 */
export async function refuseMemoryBelowDatabaseMinimum(
  entry: { readonly type: string | null; readonly name?: string | null; readonly resources: unknown } | undefined,
  memoryRequest: string | undefined,
): Promise<void> {
  if (!entry || entry.type !== 'database' || !memoryRequest) return;
  const minimum = parseJsonField<{ minimum?: { memory?: string } }>(entry.resources as never)?.minimum?.memory;
  if (!minimum) return;
  const { parseResourceValue } = await import('../../shared/resource-parser.js');
  if (parseResourceValue(memoryRequest, 'memory') < parseResourceValue(minimum, 'memory')) {
    throw new ApiError('MEMORY_BELOW_MINIMUM', `${entry.name ?? 'This database'} needs at least ${minimum} of memory.`, 400,
      { field: 'memory_request', minimum });
  }
}

/** The extra mounts a render applies: none for a standalone database instance, none into the protected folder. */
export function renderedExtraMounts<T extends { folder?: unknown }>(entryType: string | null | undefined, extraMounts: T[] | null | undefined): T[] | undefined {
  if (entryType === 'database') return undefined;
  // R48: an extra mount saved before the protected folder existed may still
  // name it; it would hand a database's live files to this container.
  const kept = (extraMounts ?? []).filter((m) => !(typeof m.folder === 'string' && isUnderDatabaseRoot(m.folder)));
  if (extraMounts && kept.length < extraMounts.length) {
    console.warn(`[deployments] left out ${extraMounts.length - kept.length} extra mount(s) into the protected ${DATABASE_ROOT}/ folder`);
  }
  return extraMounts ? kept : undefined;
}

function assertExtraMountsDoNotCollide(
  extraMounts: ReadonlyArray<{ folder: string; mount_path: string }> | null | undefined,
  volumes: ReadonlyArray<{ container_path: string }>,
): void {
  if (!extraMounts || extraMounts.length === 0) return;
  const taken = new Map(
    volumes.map(v => [normalizeMountPath(v.container_path) ?? v.container_path, v.container_path]),
  );
  for (const m of extraMounts) {
    const norm = normalizeMountPath(m.mount_path) ?? m.mount_path;
    const clash = taken.get(norm);
    if (clash === undefined) continue;
    const suggestion = `${clash.replace(/\/+$/, '')}/${m.folder}`;
    throw new ApiError(
      'MOUNT_PATH_CONFLICT',
      `This application already mounts ${clash}, so an extra mount cannot use the same path.`,
      409,
      {
        mount_path: m.mount_path,
        folder: m.folder,
        operatorError: {
          code: 'MOUNT_PATH_CONFLICT',
          title: 'Mount path already in use',
          detail: `${clash} is mounted by the application itself. Kubernetes will not start a container with two mounts on the same path.`,
          remediation: [
            `Mount the folder beneath it instead, for example ${suggestion}.`,
            'Or choose a path the application does not already use.',
          ],
          retryable: false,
        },
      },
      `Use a different mount path — ${clash} is already mounted by the application.`,
    );
  }
}

// ─── Component Resolution ───────────────────────────────────────────────────

function resolveComponents(
  entry: typeof catalogEntries.$inferSelect,
  versionComponents?: readonly { name: string; image: string }[] | null,
): DeployComponentInput[] {
  // If version-specific components are provided, use those images
  const rawComponents = parseJsonField<unknown[]>(entry.components) ?? [];
  const baseComponents = rawComponents as Array<{
    name: string;
    type: 'deployment' | 'statefulset' | 'cronjob' | 'job';
    image: string;
    ports?: Array<{ port: number; protocol: string; ingress?: boolean }>;
    optional?: boolean;
    schedule?: string;
    volumes?: string[];
    command?: string[];
    args?: string[];
    resources?: { cpu?: string; memory?: string };
    resourceShare?: { weight: number; minCpu?: string; minMemory?: string };
    database?: string;
  }>;

  if (baseComponents.length === 0) {
    // Simple runtime/single-image entry — build a single deployment component
    const image = versionComponents?.[0]?.image ?? entry.image ?? `${entry.code}:latest`;
    return [{
      name: entry.code,
      type: 'deployment',
      image,
      ports: resolveIngressPorts(entry),
      optional: false,
      diskClass: componentDiskClass(entry.type, undefined),
    }];
  }

  return baseComponents.map(comp => {
    // Override image from version-specific components if available
    const versionImage = versionComponents?.find(vc => vc.name === comp.name)?.image;

    return {
      name: comp.name,
      type: comp.type,
      image: versionImage ?? comp.image,
      ports: comp.ports ?? [],
      optional: comp.optional ?? false,
      schedule: comp.schedule,
      volumes: comp.volumes,
      command: comp.command,
      args: comp.args,
      resources: comp.resources,
      resourceShare: comp.resourceShare,
      diskClass: componentDiskClass(entry.type, comp.database),
    };
  });
}

// ─── Version-Aware Deployment Configuration Resolver ───────────────────────

export interface ResolvedDeploymentConfig {
  readonly components: DeployComponentInput[];
  readonly volumes: Array<{ container_path: string }>;
  readonly fixedEnvVars: Record<string, string>;
  readonly generatedEnvKeys: readonly string[];
  readonly configurableEnvKeys: readonly string[];
  readonly installedVersion: string | null;
}

/**
 * Resolve the effective deployment configuration by merging entry-level defaults
 * with version-specific overrides.
 *
 * Version-specific volumes REPLACE entry-level volumes when present.
 * Version-specific fixed env vars MERGE with entry-level (version wins on conflict).
 * Generated env keys come from the entry level only (not version-specific).
 */
export async function resolveVersionAwareDeploymentConfig(
  db: Database,
  entry: typeof catalogEntries.$inferSelect,
  targetVersion: string | null | undefined,
): Promise<ResolvedDeploymentConfig> {
  // Fetch version record if a version is requested
  let versionRecord: typeof catalogEntryVersions.$inferSelect | null = null;
  const effectiveVersion = targetVersion ?? entry.defaultVersion ?? null;

  if (effectiveVersion) {
    const [version] = await db
      .select()
      .from(catalogEntryVersions)
      .where(
        and(
          eq(catalogEntryVersions.catalogEntryId, entry.id),
          eq(catalogEntryVersions.version, effectiveVersion),
        ),
      );
    if (version) versionRecord = version;
  }

  // Components
  const versionComponents = versionRecord
    ? parseJsonField<readonly { name: string; image: string }[]>(versionRecord.components)
    : null;
  const components = resolveComponents(entry, versionComponents);

  // Volumes — version overrides entry-level completely.
  //
  // `local_path` carries the catalog author's intended subdirectory name on
  // the shared PVC (e.g. `applications/wordpress/content` vs
  // `applications/wordpress/database`). The deployer uses its basename as
  // the per-volume subPath suffix so multi-volume apps (WordPress =
  // wp-content + mysql data) don't collide on the same PVC directory.
  const entryVolumes = (parseJsonField<unknown[]>(entry.volumes) ?? []) as Array<{ container_path: string; local_path?: string }>;
  const versionVolumes = versionRecord
    ? parseJsonField<Array<{ container_path: string; local_path?: string }>>(versionRecord.volumes)
    : null;
  const volumes = (versionVolumes && versionVolumes.length > 0) ? versionVolumes : entryVolumes;

  // Env vars — merge fixed (version wins on conflict), generated from entry level only
  const entryEnvVars = parseJsonField<{ generated?: string[]; fixed?: Record<string, string>; configurable?: string[] }>(entry.envVars);
  const versionEnvVars = versionRecord
    ? parseJsonField<{ fixed?: Record<string, string>; configurable?: string[] }>(versionRecord.envVars)
    : null;
  const fixedEnvVars: Record<string, string> = {
    ...(entryEnvVars?.fixed ?? {}),
    ...(versionEnvVars?.fixed ?? {}),
  };

  // Env-var names that may come from `configuration` at deploy time.
  // Includes both user-configurable names AND generated-secret names, because
  // service.ts stores generated values in `configuration` so the deployer
  // can hand them off as container env vars and SQL Manager can read them
  // later. Meta parameters (e.g. `wordpress.siteTitle`) intentionally stay
  // out of this list so they don't leak into the pod env.
  const versionConfigurable = versionEnvVars?.configurable && versionEnvVars.configurable.length > 0
    ? versionEnvVars.configurable
    : (entryEnvVars?.configurable ?? []);
  const generated = entryEnvVars?.generated ?? [];
  const configurableEnvKeys = Array.from(new Set([...versionConfigurable, ...generated]));

  return {
    components,
    volumes,
    fixedEnvVars,
    generatedEnvKeys: entryEnvVars?.generated ?? [],
    configurableEnvKeys,
    installedVersion: versionRecord?.version ?? null,
  };
}

// ─── Runtime-firewall helpers (Phase 3) ─────────────────────────────────────

/**
 * Shape of the manifest-level `firewall` block as persisted under
 * `catalog_entries.networking.firewall`. Both arrays are optional so an
 * entry can declare TCP-only or UDP-only exposure. UDP supports
 * nft-style range strings ("16384-32768") because TURN/RTP relays need
 * port pools.
 */
export interface ManifestFirewall {
  readonly tcp?: readonly number[];
  readonly udp?: readonly (number | string)[];
}

/**
 * Read the firewall declaration from a catalog entry. Returns null when
 * either the manifest doesn't declare one OR both port lists are empty
 * (treat empty arrays as "no host ports requested" so toggling them in
 * a manifest doesn't accidentally block deploy).
 */
export function readEntryFirewall(entry: typeof catalogEntries.$inferSelect): ManifestFirewall | null {
  const networking = parseJsonField<{ firewall?: ManifestFirewall }>(entry.networking);
  const fw = networking?.firewall;
  if (!fw) return null;
  const tcp = fw.tcp ?? [];
  const udp = fw.udp ?? [];
  if (tcp.length === 0 && udp.length === 0) return null;
  return { tcp, udp };
}

/**
 * Shape of `networking.host_ports[]` — manifest-level declaration of which
 * (component, port, protocol) tuples must bind on the host's network
 * namespace via k8s `hostPort`. This is the bit the firewall reconciler
 * relies on: opening a port at the kernel level only matters if a
 * process is actually listening on it.
 */
export interface ManifestHostPort {
  readonly component: string;
  readonly port: number;
  readonly protocol: 'TCP' | 'UDP';
}

export function readEntryHostPorts(entry: typeof catalogEntries.$inferSelect): readonly ManifestHostPort[] {
  const networking = parseJsonField<{ host_ports?: readonly { component?: string; port?: number; protocol?: string }[] }>(entry.networking);
  const list = networking?.host_ports ?? [];
  return list
    .filter(hp => typeof hp.component === 'string' && typeof hp.port === 'number')
    .map(hp => ({
      component: hp.component as string,
      port: hp.port as number,
      protocol: ((hp.protocol ?? 'TCP').toUpperCase() === 'UDP' ? 'UDP' : 'TCP') as 'TCP' | 'UDP',
    }));
}

/**
 * Resolve the target node role for a deployment from the tenant's
 * pinned worker. Defaults to 'worker' when no pin is set OR when the
 * pinned hostname doesn't have a cluster_nodes row yet (newly-joined
 * node, etc.) — worker is the safe default because:
 *   - server roles are explicitly tainted; tenant pods don't land
 *     there unless the operator wired up tolerations
 *   - the worker toggle is the more common opt-in
 */
async function resolveTargetNodeRole(
  db: Database,
  nodeName: string | null | undefined,
): Promise<'server' | 'worker'> {
  if (!nodeName) return 'worker';
  const [node] = await db
    .select({ role: clusterNodes.role })
    .from(clusterNodes)
    .where(eq(clusterNodes.name, nodeName));
  return (node?.role ?? 'worker') as 'server' | 'worker';
}

/**
 * Catalog deploy gate. Refuses the deploy when the entry declares
 * `firewall` OR a component declares `hostPort` AND the operator has
 * not enabled the corresponding `system_settings.allow_host_ports_*`
 * toggle for the target role.
 *
 * Returns the firewall block (or null) so the caller can pass it
 * through to deployCatalogEntry without a second lookup.
 */
export async function enforceHostPortGate(
  db: Database,
  entry: typeof catalogEntries.$inferSelect,
  components: readonly DeployComponentInput[],
  nodeName: string | null | undefined,
): Promise<ManifestFirewall | null> {
  const firewall = readEntryFirewall(entry);
  // Also detect literal hostPort declarations on container spec — these
  // need the same gate even if the manifest doesn't carry an explicit
  // `firewall` block (the firewall reconciler picks them up either way).
  const hasHostPort = components.some(c =>
    (c.ports ?? []).some(p => 'hostPort' in (p as Record<string, unknown>) && (p as { hostPort?: number }).hostPort != null),
  );

  if (!firewall && !hasHostPort) return null;

  const role = await resolveTargetNodeRole(db, nodeName);
  const settings = await getSystemSettings(db);
  const allowed = role === 'server'
    ? settings.allowHostPortsServer
    : settings.allowHostPortsWorker;

  if (allowed) return firewall;

  const portsDesc: string[] = [];
  if (firewall?.tcp && firewall.tcp.length > 0) portsDesc.push(`TCP/${firewall.tcp.join(',')}`);
  if (firewall?.udp && firewall.udp.length > 0) portsDesc.push(`UDP/${firewall.udp.join(',')}`);
  const portsStr = portsDesc.length > 0 ? portsDesc.join(' + ') : 'host network ports';
  const toggleLabel = role === 'server' ? 'Server' : 'Worker';

  throw new ApiError(
    'HOST_PORTS_DISABLED',
    `This application requires host network ports (${portsStr}). Enable "Allow Custom Host Ports on ${toggleLabel} Nodes" in System Settings to deploy.`,
    403,
    {
      catalog_entry_id: entry.id,
      catalog_entry_code: entry.code,
      target_role: role,
      requested_tcp: firewall?.tcp ?? [],
      requested_udp: firewall?.udp ?? [],
    },
    `Toggle System Settings → Host Network Ports → "${toggleLabel} Nodes" then retry the deploy.`,
  );
}

function resolveIngressPorts(
  entry: typeof catalogEntries.$inferSelect,
): Array<{ port: number; protocol: string; ingress?: boolean }> {
  const networking = parseJsonField<{ ingress_ports?: Array<{ port: number; protocol: string }> }>(entry.networking);
  if (networking?.ingress_ports && networking.ingress_ports.length > 0) {
    return networking.ingress_ports.map(p => ({ port: p.port, protocol: p.protocol, ingress: true }));
  }
  // Default: expose port 8080
  return [{ port: 8080, protocol: 'tcp', ingress: true }];
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

export async function createDeployment(
  db: Database,
  tenantId: string,
  input: CreateDeploymentInput,
  actorId: string,
  k8s?: K8sClients,
) {
  const tenant = await getTenantById(db, tenantId);
  assertTenantActive(tenant, 'deploy workloads');
  // The subscription's application limit, first: nothing below is worth doing
  // for a deploy that cannot fit. Re-checked under the lock at the insert.
  await assertApplicationRoom(db, tenantId, 'deploy');

  // Look up catalog entry
  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, input.catalog_entry_id));

  if (!entry) throw catalogEntryNotFound(input.catalog_entry_id);

  // A disabled catalog entry (migration 0078) is hidden from tenants and not
  // installable. This blocks only NEW deploys — existing deployments keep
  // working. An admin re-enables the app to make it deployable again.
  if (entry.disabled) {
    throw new ApiError(
      'CATALOG_ENTRY_DISABLED',
      `Catalog entry '${entry.name}' is currently disabled and cannot be deployed.`,
      403,
      { catalog_entry_id: entry.id },
    );
  }
  // Its catalog repository no longer lists it (migration 0173): nothing new is
  // deployed from it. Existing deployments keep working, like a disabled entry's.
  if (entry.removedFromSourceAt) {
    throw new ApiError(
      'CATALOG_ENTRY_REMOVED',
      `'${entry.name}' was removed from its catalog repository and can no longer be deployed. Deployments made from it keep running.`,
      409,
      { catalog_entry_id: entry.id },
    );
  }

  // Resolve version-aware configuration: components, volumes, env vars
  const resolved = await resolveVersionAwareDeploymentConfig(db, entry, input.version);
  const { components, volumes, fixedEnvVars, generatedEnvKeys, configurableEnvKeys, installedVersion } = resolved;
  const namespace = tenant.kubernetesNamespace;

  // Phase 3 firewall gate: reject the deploy BEFORE we touch the DB if
  // the catalog manifest declares host-network ports AND the per-role
  // operator toggle is OFF. Throwing here surfaces a 403 to the caller
  // with `code: HOST_PORTS_DISABLED` so the UI can render an actionable
  // message ("enable Allow Custom Host Ports on … in System Settings").
  // Returns the firewall block (or null) so we can pass it through to
  // deployCatalogEntry without re-parsing the manifest.
  refuseExtraMountsOnDatabase(entry.type, input.extra_mounts);
  assertExtraMountsDoNotCollide(input.extra_mounts, volumes);

  const firewall = await enforceHostPortGate(db, entry, components, tenant.nodeName);

  // What the platform sets itself (fixed values, generated secrets) is given.
  const required = checkRequiredParameters(
    parseJsonField<Parameter[]>(entry.parameters)?.filter((p) => !(p.key in fixedEnvVars) && !generatedEnvKeys.includes(p.key)),
    input.configuration ?? {},
  );
  if (required.missing.length > 0) {
    throw new ApiError(
      'MISSING_REQUIRED_PARAMETERS',
      `'${entry.name}' cannot be deployed without: ${required.missing.map((p) => `${p.label} (${p.key})`).join(', ')}.`,
      400,
      { field: 'configuration', missing: required.missing.map((p) => p.key) },
      'Give each of them a value in `configuration`, then deploy again.',
    );
  }

  const resources = parseJsonField<{ recommended?: { cpu?: string; memory?: string; storage?: string }; minimum?: { cpu?: string; memory?: string; storage?: string } }>(entry.resources);
  const storageRequest = resources?.recommended?.storage ?? resources?.minimum?.storage ?? '1Gi';
  const catalogManifestCpu = resources?.recommended?.cpu ?? resources?.minimum?.cpu ?? '0.1';
  const catalogMemory = resources?.recommended?.memory ?? resources?.minimum?.memory ?? '256Mi';
  await refuseMemoryBelowDatabaseMinimum(entry, input.memory_request);
  /**
   * ★ A tiered tenant's new workload asks for a SHARE, not a reservation.
   *
   * Without this the tier model leaks on the very next deploy: the
   * migration re-tiers everything a tenant has, and then the next
   * application arrives at the catalog's quarter-core recommendation. The
   * reserved figure climbs back one deployment at a time, and the tenant's
   * namespace quota — sized from what it held at migration — refuses the
   * deploy long before the node is near full.
   *
   * Identity for a legacy tenant, whose namespace is still sized in
   * reservations.
   */
  const [planForCpu] = tenant.planId
    ? await db.select().from(hostingPlans).where(eq(hostingPlans.id, tenant.planId))
    : [undefined];
  /**
   * ★ Normalise the FINAL value, not a fallback.
   *
   * An earlier version computed the tier here and then wrote the caller's
   * value with this as a FALLBACK, expecting an omitted field to fall
   * through. `createDeploymentSchema` declares
   * `cpu_request: z.string().max(20).default('0.25')` — so an omitted key
   * is filled in by Zod BEFORE this code runs, the `??` never falls
   * through, and every new deployment by a tiered tenant reserved 250m
   * while the panel showed it a 5m share. Two-and-a-half to fifty times
   * the tier, silently, on every deploy.
   *
   * Passing the caller's own value in makes the tiered branch total: it
   * returns the tenant's share whatever it is handed, and the legacy
   * branch returns it unchanged.
   */
  const requestedCpu = input.cpu_request ?? catalogManifestCpu;
  const catalogCpu = newWorkloadCpuFor(
    planForCpu
      ? { cpuLimit: planForCpu.cpuLimit, cpuTier: planForCpu.cpuTier, cpuBurstCores: planForCpu.cpuBurstCores }
      : null,
    tenant,
    requestedCpu,
  ) ?? requestedCpu;

  // Generate secrets for env_vars.generated entries.
  // Phoenix/Elixir apps (Plausible, others) require SECRET_KEY_BASE >= 64
  // bytes — Plug.Session.COOKIE.validate_secret_key_base errors below that.
  // Use 64 chars for any key matching that convention; 32 for everything else.
  const generatedSecrets: Record<string, string> = {};
  for (const key of generatedEnvKeys) {
    const length = /KEY_BASE$/i.test(key) ? 64 : 32;
    generatedSecrets[key] = generateSecurePassword(length);
  }

  // Merge: fixed env vars + user config + generated secrets (generated cannot be overridden by user)
  // A new MariaDB/MySQL instance initialises root on localhost only, so a
  // root@'%' never exists to be reached over the network (db-admin-access.ts
  // then makes root@localhost socket-only). The images read it on first start
  // only; it rides along with this first deploy's env, and a later render
  // without it changes nothing.
  // Standalone instances only: an app stack's app may connect as root over
  // the network, and its root stays as the app expects.
  const standaloneDatabase = entry.type === 'database';
  const dbEngineOfEntry = (components as Array<{ database?: string }>).find((c) => typeof c.database === 'string')?.database;
  const rootHostEnv: Record<string, string> = !standaloneDatabase ? {}
    : dbEngineOfEntry === 'mariadb' ? { MARIADB_ROOT_HOST: 'localhost' }
    : dbEngineOfEntry === 'mysql' ? { MYSQL_ROOT_HOST: 'localhost' } : {};

  // The tenant's input never sets a standalone instance's administrator login
  // or the images' root switches (platform-only-config.ts).
  const finalConfiguration: Record<string, unknown> = {
    ...fixedEnvVars,
    ...rootHostEnv,
    ...(standaloneDatabase ? withoutPlatformOnlyConfig(input.configuration ?? {}) : (input.configuration ?? {})),
    ...required.defaults,
    ...generatedSecrets,
  };

  // Build envVars object for the deployer — merged fixed so deployer treats them uniformly
  const finalEnvVars = { fixed: { ...fixedEnvVars, ...rootHostEnv } };

  const id = crypto.randomUUID();
  // A standalone database always keeps its data in the protected folder
  // (R48); a folder the tenant picked is moved there once the row exists.
  const isStandaloneDatabase = entry.type === 'database';
  const adoptFolder = isStandaloneDatabase && input.storage_mode === 'custom' && input.storage_path
    ? input.storage_path
    : null;
  const storagePath = isStandaloneDatabase
    ? canonicalDatabasePath(entry.code, input.name)
    : input.storage_mode === 'custom' && input.storage_path
      ? input.storage_path
      : `${entry.type}/${entry.code}/${input.name}`;

  // Pre-flight: distinguish "active duplicate" from "soft-deleted with same name".
  // Soft-deleted rows still hold the (tenant_id, name) slot deliberately so a
  // future restore flow can recover them. The UI needs to tell the user which
  // case they're hitting; otherwise both look like a generic 23505.
  const [existing] = await db
    .select({ id: deployments.id, status: deployments.status, deletedAt: deployments.deletedAt })
    .from(deployments)
    .where(and(eq(deployments.tenantId, tenantId), eq(deployments.name, input.name)))
    .limit(1);
  if (existing) {
    if (existing.status === 'deleted' || existing.deletedAt) {
      throw new ApiError(
        'DEPLOYMENT_NAME_RESERVED_BY_DELETED',
        `Name '${input.name}' belongs to a soft-deleted deployment. Restore it or pick a new name.`,
        409,
        { name: input.name, conflicting_deployment_id: existing.id, conflict_kind: 'soft_deleted' },
      );
    }
    throw new ApiError(
      'DUPLICATE_NAME',
      `A deployment named '${input.name}' already exists for this tenant`,
      409,
      { name: input.name, conflicting_deployment_id: existing.id, conflict_kind: 'active' },
    );
  }

  // Multi-host at create: the pod then comes up with the mounts already in
  // place. Enabling it afterwards rewrites the pod template and restarts the
  // application, which is pointless for an instance that has not started
  // serving anything yet.
  const wantsMultihost = input.multihost_enabled === true;
  if (wantsMultihost && !capabilityOf(entry)) {
    throw new ApiError(
      'MULTIHOST_NOT_SUPPORTED',
      `'${entry.name}' cannot serve several sites from one instance.`,
      400,
    );
  }

  try {
    // Under the per-tenant lock: two deploys racing for the last slot cannot
    // both see it free.
    await withApplicationSlot(db, tenantId, 'deploy', (tx) => tx.insert(deployments).values({
      id,
      tenantId,
      catalogEntryId: input.catalog_entry_id,
      name: input.name,
      domainName: input.domain_name ?? null,
      replicaCount: input.replica_count ?? 1,
      cpuRequest: catalogCpu,
      memoryRequest: input.memory_request ?? catalogMemory,
      configuration: finalConfiguration,
      storagePath,
      extraMounts: input.extra_mounts ?? null,
      multihostEnabled: wantsMultihost,
      installedVersion,
      targetVersion: installedVersion,
      status: 'pending',
    }));
  } catch (err) {
    // Race-condition fallback — pre-flight passed but a concurrent insert
    // landed between the SELECT and INSERT. Translate the raw Postgres
    // unique violation back into the structured DUPLICATE_NAME error.
    if ((err as { code?: string }).code === '23505') {
      throw new ApiError(
        'DUPLICATE_NAME',
        `A deployment named '${input.name}' already exists for this tenant`,
        409,
        { name: input.name, conflict_kind: 'race' },
      );
    }
    throw err;
  }

  // R48: the picked folder becomes the instance's data, moved into the
  // protected folder before the first start. A failed move leaves no instance.
  if (adoptFolder && k8s && namespace) {
    try {
      await adoptFolderForNewDatabase({ db, k8s }, tenantId, namespace, adoptFolder, storagePath);
    } catch (err) {
      await db.delete(deployments).where(eq(deployments.id, id));
      throw err;
    }
  }

  // Deploy to K8s if cluster is available
  if (k8s && namespace) {
    try {
      // ★ Make room BEFORE the pod is offered, not after it is refused.
      //
      // A tiered namespace's requests.cpu was sized from what it held at
      // migration and never revisited, leaving every tenant ~100m of room —
      // three small applications, then "exceeded quota" on the fourth. A
      // no-op for a legacy namespace, whose quota IS the plan allowance.
      await ensureTieredQuotaRoom(
        k8s, namespace,
        cpuRequestToMillis(catalogCpu) ?? 0,
      ).catch((err: unknown) => {
        // Never block a deploy on this. If the quota is genuinely too small
        // the pod is refused with the quota's own message, which is clearer
        // than one invented here.
        console.warn('[deployments] could not widen the tiered quota:', err instanceof Error ? err.message : String(err));
      });

      // Detect the ADMIN password env var for the password-reset init
      // container. Shared with the redeploy path below — see
      // findAdminPasswordEnvVar for why a loose match is wrong.
      const passwordEnvVar = findAdminPasswordEnvVar(generatedEnvKeys);

      await deployCatalogEntry(k8s, {
        diskLimits: await getTenantDiskLimits(db),
        cpuScheduling: cpuSchedulingOf(tenant),
        deploymentName: input.name,
        storagePath,
        namespace,
        components,
        volumes,
        replicaCount: input.replica_count ?? 1,
        cpuRequest: catalogCpu,
        memoryRequest: input.memory_request ?? catalogMemory,
        storageRequest,
        configuration: finalConfiguration,
        envVars: finalEnvVars,
        configurableEnvKeys,
        extraMounts: input.extra_mounts ?? undefined,
        // Resolved from the flag the caller asked for, so a multi-host instance
        // is born with its mounts instead of being redeployed into them.
        // A deployment being created has no routes yet, so it mounts nothing
        // from the tenant volume. The first route to name a folder adds that
        // folder's mount — see reconcileTenantSites.
        multihost: multihostMountsFor({ name: input.name, multihostEnabled: wantsMultihost }, entry, []),
        // Arm the password-reset init container for every DB deployment, not
        // just `storage_mode: custom`. The default storagePath is deterministic
        // (`type/code/name`), and deleting a deployment WITHOUT deleteData
        // leaves its datadir behind — so re-creating one with the same name
        // silently lands on the old data. The engine then ignores the freshly
        // generated *_ROOT_PASSWORD (it only applies on first init) and the
        // platform can never authenticate again: SQL Manager returns 500 on
        // every call. Deriving this from the declared storage_mode missed that
        // case entirely, because the collision is a physical fact about the
        // volume, not something the user asked for.
        //
        // Cost is near-zero when there is no pre-existing data: every reset
        // script probes the datadir first and exits immediately (see
        // password-reset.ts). The ~15s reset startup is only paid when a
        // datadir is actually being reused — exactly when it is needed. For
        // non-DB deployments passwordEnvVar is undefined and
        // buildPasswordResetInitContainer returns null, so this is a no-op.
        reuseExistingData: true,
        catalogCode: entry.code,
        passwordEnvVar,
        timezone: tenant.timezone ?? undefined,
        // M5: pin tenant pods to the tenant's assigned worker if one is
        // set; undefined lets the default scheduler choose. Tier (local
        // vs ha) flips the pin between hard nodeSelector and soft
        // preferred affinity (so HA can fail over).
        ...tenantPlacementOf(tenant),
        // Phase 3: propagate the manifest's runtime-firewall block. The
        // deployer stamps it as Pod annotations which the
        // firewall-reconciler converges into the host's nft sets
        // tenant_ports_{tcp,udp}. Already gated above; null here means
        // either the manifest didn't declare any host ports OR the
        // toggle let the deploy through with no ports requested.
        firewall: firewall ?? undefined,
        hostPorts: readEntryHostPorts(entry),
      });
      await db.update(deployments).set({ status: 'deploying' }).where(eq(deployments.id, id));

      // Phase 3 fix: a Domain may have been added BEFORE this deployment
      // existed, leaving an ingress_routes row with deployment_id=null
      // (or the user may explicitly bind one via `input.domain_name`).
      // Either way, the Ingress resource only gets built when
      // reconcileIngress runs — and previously it only ran from
      // domain/route mutations, so a fresh deployment behind an existing
      // domain stayed Ingress-less until the operator clicked something
      // that re-triggered it. Reconcile here so the deployment-create
      // flow is enough on its own.
      try {
        const { reconcileIngress } = await import('../domains/k8s-ingress.js');
        await reconcileIngress(db, k8s, tenantId, namespace);
      } catch (err) {
        console.warn(`[deployments] reconcileIngress failed for ${input.name}: ${(err as Error).message}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[deployments] K8s deploy failed for ${input.name}:`, message);
      await db.update(deployments).set({ status: 'failed', lastError: message }).where(eq(deployments.id, id));
      // INSUFFICIENT_RESOURCE_BUDGET is a user-actionable validation error,
      // not a runtime K8s failure — surface as 400 so the UI can render a
      // per-component minimums table + "raise to X" quick-fix.
      if (err instanceof InsufficientResourceBudgetError) {
        rethrowAsApiErrorIfBudget(err);
      }
    }
  }

  const [created] = await db.select().from(deployments).where(eq(deployments.id, id));
  return created;
}

export async function getDeploymentById(db: Database, tenantId: string, deploymentId: string) {
  const [deployment] = await db
    .select()
    .from(deployments)
    .where(and(eq(deployments.id, deploymentId), eq(deployments.tenantId, tenantId)));

  if (!deployment) throw deploymentNotFound(deploymentId);
  return deployment;
}

/**
 * Forget the last failure.
 *
 * Clears `statusMessage` alongside `lastError`: the transitional message is
 * the same kind of stale claim, and leaving it behind means the panel still
 * has something to render about an attempt that has been superseded.
 *
 * And moves the row off `failed`, which the first version of this did not.
 * Clearing the message while leaving the status alone fixes the sentence and
 * keeps the verdict: the panel stopped saying *why* it failed and went on
 * showing a red FAILED chip over an application that was at that moment being
 * restarted. The status reconciler corrects it, but only on its next pass —
 * up to 15 seconds of a deployment reporting a failure it is no longer in.
 *
 * `pending` rather than `running`: the pods are coming back, and claiming they
 * are up before the reconciler has seen them would be the same mistake in the
 * other direction. If they never become ready, the reconciler's staleness
 * timeout escalates `pending` back to `failed` on its own.
 *
 * Guarded in SQL to `failed` rows only. A `stopped` deployment whose last
 * attempt failed must stay stopped — the caller asked to forget an error, not
 * to start anything.
 */
export async function clearDeploymentError(db: Database, deploymentId: string): Promise<void> {
  await db
    .update(deployments)
    .set({
      lastError: null,
      statusMessage: null,
      status: sql`CASE WHEN ${deployments.status} = 'failed' THEN 'pending' ELSE ${deployments.status} END`,
    })
    .where(eq(deployments.id, deploymentId));
}

export async function listDeployments(
  db: Database,
  tenantId: string,
  params: { limit: number; cursor?: string; sort: { field: string; direction: 'asc' | 'desc' }; includeDeleted?: boolean },
): Promise<{ data: typeof deployments.$inferSelect[]; pagination: PaginationMeta }> {
  const { limit, cursor, sort, includeDeleted } = params;

  const conditions = [eq(deployments.tenantId, tenantId)];

  // Exclude soft-deleted deployments unless explicitly requested
  if (!includeDeleted) {
    conditions.push(ne(deployments.status, 'deleted'));
  }

  if (cursor) {
    const decoded = decodeCursor(cursor);
    conditions.push(
      sort.direction === 'desc'
        ? lt(deployments.createdAt, new Date(decoded.sort))
        : gt(deployments.createdAt, new Date(decoded.sort)),
    );
  }

  const orderBy = sort.direction === 'desc' ? desc(deployments.createdAt) : asc(deployments.createdAt);
  const where = and(...conditions);

  const rows = await db
    .select()
    .from(deployments)
    .where(where)
    .orderBy(orderBy)
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const data = rows.slice(0, limit);

  let nextCursor: string | null = null;
  if (hasMore && data.length > 0) {
    const last = data[data.length - 1];
    nextCursor = encodeCursor({
      resource: 'deployment',
      sort: last.createdAt.toISOString(),
      id: last.id,
    });
  }

  const [countResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(deployments)
    .where(where);

  return {
    data,
    pagination: {
      cursor: nextCursor,
      has_more: hasMore,
      page_size: data.length,
      total_count: Number(countResult?.count ?? 0),
    },
  };
}

/**
 * Stable JSON for comparing two configuration objects.
 *
 * Plain `JSON.stringify` is key-order sensitive, so `{a:1,b:2}` and `{b:2,a:1}`
 * compare as different. The panel rebuilds the object with a spread on every
 * save, so relying on stringify would report a change on saves that changed
 * nothing — and every one of those would roll the tenant's pod. Sorting the
 * keys makes "unchanged" mean unchanged.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(',')}}`;
}

export async function updateDeployment(
  db: Database,
  tenantId: string,
  deploymentId: string,
  input: UpdateDeploymentInput,
  k8s?: K8sClients,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);
  // Every edit, not only a status change: a configuration or replica edit
  // redeploys the Kubernetes objects of the row it changes.
  refuseDeleted(deployment, input.status === 'stopped' ? 'stop' : input.status !== undefined ? 'start' : 'change');
  if (input.status === 'running') refuseDetachedData(deployment, 'start');
  // R48: a standalone database's folder is the platform's — Detach data and
  // Attach data move it; re-pointing it here would run the database on a
  // folder the file manager can edit.
  if (input.storage_path !== undefined && deployment.catalogEntryId) {
    const [e] = await db.select({ type: catalogEntries.type }).from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId));
    if (e?.type === 'database') {
      throw new ApiError('DATABASE_FOLDER_MANAGED', 'A database instance\'s data folder is managed by the platform. Use Detach data and Attach data instead.', 409);
    }
  }

  const updateValues: Record<string, unknown> = {};
  if (input.name !== undefined) updateValues.name = input.name;
  if (input.replica_count !== undefined) updateValues.replicaCount = input.replica_count;
  if (input.cpu_request !== undefined) updateValues.cpuRequest = input.cpu_request;
  if (input.memory_request !== undefined && deployment.catalogEntryId) {
    const [entryForMemory] = await db.select().from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId));
    await refuseMemoryBelowDatabaseMinimum(entryForMemory, input.memory_request);
  }
  if (input.memory_request !== undefined) updateValues.memoryRequest = input.memory_request;
  // The panel never sees the platform's keys, so a save keeps the stored
  // values — and a save that sends its own cannot change them.
  const storedConfiguration = parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};
  const [entryOfDeployment] = input.configuration !== undefined && deployment.catalogEntryId
    ? await db.select({ type: catalogEntries.type }).from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId))
    : [];
  const nextConfiguration = input.configuration === undefined ? undefined
    // No catalog entry (a custom container): not a database instance. An entry
    // that is gone: assume one, keeping the platform's keys.
    : (deployment.catalogEntryId ? (entryOfDeployment?.type ?? 'database') : 'custom') === 'database'
      ? withStoredPlatformOnlyConfig(storedConfiguration, input.configuration)
    : input.configuration;
  if (nextConfiguration !== undefined) updateValues.configuration = nextConfiguration;
  // Replaces the whole list. A volumeMount change is a pod-template change,
  // so the redeploy below is what actually applies it.
  if (input.extra_mounts !== undefined) {
    if (input.extra_mounts && input.extra_mounts.length > 0 && deployment.catalogEntryId) {
      const [e] = await db.select({ type: catalogEntries.type }).from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId));
      refuseExtraMountsOnDatabase(e?.type, input.extra_mounts);
    }
    updateValues.extraMounts = input.extra_mounts;
  }
  // RE-POINT, not move. storagePath is the `subPath` of the tenant-storage
  // volumeMount, so writing it here and redeploying below is the whole change:
  // the pod comes back reading the new folder and the old one keeps its
  // contents, unmounted. Nothing is copied and nothing is deleted, which is
  // what makes this safely reversible — set the previous value back and the
  // old data is live again.
  if (input.storage_path !== undefined) updateValues.storagePath = input.storage_path;
  // Status transitions:
  //   stopped from any state → land directly on 'stopped'. Operator/customer
  //     intent is "kill it now" — going via 'pending' would re-show the
  //     stuck-loading UI we are escaping from.
  //   running from stopped → 'pending' (transitional), reconciler confirms
  //     once pods are Ready.
  //   running from anything else (pending/deploying/failed) → 'pending', let
  //     reconciler confirm.
  if (input.status === 'stopped') {
    updateValues.status = 'stopped';
    updateValues.lastError = null;
  } else if (input.status === 'running') {
    updateValues.status = 'pending';
    updateValues.lastError = null;
  } else if (input.status !== undefined) {
    updateValues.status = input.status;
  }

  if (Object.keys(updateValues).length > 0) {
    await db.update(deployments).set(updateValues).where(eq(deployments.id, deploymentId));
  }

  // A mount edit is a pod-template change, so it needs an actual redeploy —
  // persisting it alone would leave the tenant with a saved list that never
  // takes effect. Done before the status handling below so a combined
  // "edit mounts + start" call still ends up running the new template.
  const mountsChanged = input.extra_mounts !== undefined
    && JSON.stringify(input.extra_mounts) !== JSON.stringify(deployment.extraMounts ?? []);

  // A configuration edit is a pod-template change too, and until this existed
  // it was the one that silently did nothing.
  //
  // The env vars live in the Deployment's pod template. Persisting
  // `configuration` to the row without re-rendering that template leaves the
  // running pod on its old values FOREVER — nothing else reconciles env drift.
  // The tenant panel makes this worse rather than better: after saving it calls
  // POST /restart, which DELETES the pods, and the ReplicaSet recreates them
  // from the template that was never updated. So the pod visibly bounces and
  // comes back byte-identical, which reads as "the setting does not work"
  // rather than "the setting was never applied".
  //
  // Reported against an Apache/PHP deployment: PHP_DISPLAY_ERRORS and
  // APACHE_DOCUMENT_ROOT saved, pod restarted, neither took effect.
  const configurationChanged = nextConfiguration !== undefined
    && canonicalJson(nextConfiguration) !== canonicalJson(storedConfiguration);

  // Replica count is rendered from the row by redeployWithCurrentConfig as
  // well, and had the identical problem — persisted, never applied.
  const replicaCountChanged = input.replica_count !== undefined
    && input.replica_count !== (deployment.replicaCount ?? 1);

  // Every volumeMount this deployment has is rendered as `<storagePath>/<key>`
  // (k8s-deployer.ts), so re-pointing the storage path re-bases ALL of them.
  // Persisting it without the redeploy would leave the pod on the old subPath
  // forever — the exact failure mode `configuration` had before it was fixed.
  const storagePathChanged = input.storage_path !== undefined
    && input.storage_path !== (deployment.storagePath ?? '');

  const podTemplateChanged = mountsChanged || configurationChanged || replicaCountChanged
    || storagePathChanged;

  // Apply K8s changes for status transitions
  if (k8s && input.status) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    const namespace = tenant?.kubernetesNamespace;

    if (namespace) {
      try {
        if (isCustomDeployment(deployment)) {
          // Custom rows have no catalog entry. Route to the custom
          // implementation instead of falling through the `if (entry)`
          // below, which would skip the cluster call in silence and leave
          // the row claiming a state the pods never entered.
          if (input.status === 'stopped') {
            await dispatchCustomStop(db, k8s, tenantId, deploymentId);
          } else if (input.status === 'running') {
            await dispatchCustomStart(db, k8s, tenantId, deploymentId);
          }
        } else {
          const [entry] = await db
            .select()
            .from(catalogEntries)
            .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
          if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

          const components = resolveComponents(entry, null);
          if (input.status === 'stopped') {
            await stopDeployment(k8s, namespace, deployment.name, components);
          } else if (input.status === 'running') {
            await startDeployment(k8s, namespace, deployment.name, components, deployment.replicaCount ?? 1);
          }
        }
      } catch (err) {
        console.error('[deployments] K8s start/stop failed:', err instanceof Error ? err.message : String(err));
        // Mark as failed so the user sees the error
        await db.update(deployments).set({
          status: 'failed',
          lastError: err instanceof Error ? err.message : String(err),
        }).where(eq(deployments.id, deploymentId));
      }
    }
  }

  // Apply an edited mount list. The row is already updated above, so
  // redeployWithCurrentConfig re-reads it and emits the new pod template.
  // Validation runs first so a bad edit is refused before anything is applied
  // — the row has already been written, but a failed redeploy leaves the
  // running pod untouched and the tenant sees the OperatorError.
  if (k8s && podTemplateChanged) {
    const fresh = await getDeploymentById(db, tenantId, deploymentId);
    if (fresh.status !== 'stopped' && fresh.status !== 'deleted') {
      await redeployWithCurrentConfig(db, fresh as typeof deployments.$inferSelect, k8s);
    }
  }

  return getDeploymentById(db, tenantId, deploymentId);
}

export async function deleteDeployment(
  db: Database,
  tenantId: string,
  deploymentId: string,
  k8s?: K8sClients,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  // Soft-delete: mark as deleted and scale K8s resources to 0
  if (k8s) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    const namespace = tenant?.kubernetesNamespace;

    if (namespace) {
      try {
        if (isCustomDeployment(deployment)) {
          // Soft-delete owns the status write below, so scale without
          // letting the custom stop helper set 'stopped' over it.
          await dispatchCustomScale(db, k8s, tenantId, deploymentId, 0);
        } else {
          const [entry] = await db
            .select()
            .from(catalogEntries)
            .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
          if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

          const components = resolveComponents(entry, null);
          await stopDeployment(k8s, namespace, deployment.name, components);
        }
      } catch (err) {
        // K8s stop failed — still mark as deleted in DB, but say so. A
        // silent swallow here is how workloads end up running with no row
        // that explains why the tenant's quota is consumed.
        console.error(
          `[deployments] soft-delete: failed to scale down '${deployment.name}': `
          + (err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  // Both writes in one transaction: the unlink below can only fail on a
  // constraint, and a half-applied delete leaves the row flagged `deleted`
  // with its routes still pointing at it — the tenant then sees an error for
  // a deployment whose workload is already gone.
  await db.transaction(async (tx) => {
    await tx.update(deployments)
      .set({ status: 'deleted', deletedAt: new Date() })
      .where(eq(deployments.id, deploymentId));

    // Unlink ingress routes. `siteFolder` MUST be cleared in the same
    // statement: it is meaningless without a deployment to resolve it
    // against, and `ingress_routes_site_folder_needs_deployment` rejects the
    // row outright — which used to abort the whole delete.
    await tx.update(ingressRoutes)
      .set(DETACHED_ROUTE_TARGET)
      .where(eq(ingressRoutes.deploymentId, deploymentId));
  });

  // Reconcile the Ingress: with no routes pointing at this deployment,
  // reconcileIngress will rebuild rules from the remaining routes (or
  // delete the Ingress entirely if no routable routes are left). Without
  // this, the Ingress would keep a stale rule that 503's on every
  // request because the backing Service is gone.
  if (k8s) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    if (tenant?.kubernetesNamespace) {
      try {
        const { reconcileIngress } = await import('../domains/k8s-ingress.js');
        await reconcileIngress(db, k8s, tenantId, tenant.kubernetesNamespace);
      } catch (err) {
        console.warn(`[deployments] reconcileIngress on delete failed: ${(err as Error).message}`);
      }
    }
  }

  // Phase 1 — eager image reap: schedule removal of the deployment's
  // container images after a 5-minute grace period (pods may still be
  // Terminating). Fire-and-forget; errors are logged to image_reap_log.
  if (k8s) {
    void (async () => {
      try {
        let images: string[];
        if (isCustomDeployment(deployment)) {
          // Custom images come from the spec, not from catalog components.
          images = customSpecImages(deployment.customSpec);
        } else {
          const [entry] = await db
            .select()
            .from(catalogEntries)
            .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
          if (!entry) return;
          const components = resolveComponents(entry, null);
          images = [...new Set(components.map(c => c.image).filter(Boolean))];
        }
        const { scheduleReap } = await import('../storage/image-reaper.js');
        for (const image of images) {
          scheduleReap(db, k8s, {
            image,
            triggeredBy: 'deployment_delete',
            triggerRef: deploymentId,
          });
        }
      } catch {
        // Non-critical: log suppressed — reap is best-effort
      }
    })();
  }
}

/**
 * Stopping and redeploying a standalone database instance, for moving its
 * data (R48, database-data.ts). The redeploy arms the reset init container:
 * the folder may come from anywhere, and the platform's login must hold on
 * the start that follows.
 */
export function databaseInstanceControl(db: Database, tenantId: string, deploymentId: string, k8s: K8sClients): InstanceControl {
  return {
    stop: async () => { await updateDeployment(db, tenantId, deploymentId, { status: 'stopped' }, k8s); },
    redeploy: async (replicas) => {
      if (replicas > 0) {
        await db.update(deployments).set({ status: 'pending', lastError: null }).where(eq(deployments.id, deploymentId));
      }
      const fresh = await getDeploymentById(db, tenantId, deploymentId);
      await redeployWithCurrentConfig(db, fresh as typeof deployments.$inferSelect, k8s, { armPasswordReset: true, replicas });
    },
  };
}

export async function restoreDeployment(
  db: Database,
  tenantId: string,
  deploymentId: string,
  k8s?: K8sClients,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  if (deployment.status !== 'deleted') {
    throw new ApiError(
      'DEPLOYMENT_NOT_DELETED',
      `Deployment '${deploymentId}' is not in deleted state`,
      400,
      { deployment_id: deploymentId, current_status: deployment.status },
      'Only soft-deleted deployments can be restored',
    );
  }

  // Back onto the Applications page FIRST, under the per-tenant lock, so the
  // subscription's application limit is checked against the row it revives
  // and two restores cannot share the last slot. `pending` until the scale-up
  // below has been asked for; the status write at the end makes it `running`
  // exactly as before.
  await withApplicationSlot(db, tenantId, 'restore', (tx) => tx.update(deployments)
    .set({ status: 'pending', deletedAt: null, lastError: null })
    .where(and(eq(deployments.id, deploymentId), eq(deployments.status, 'deleted'))));

  // Scale K8s resources back up
  // R48: an instance whose data is detached comes back stopped — started, it
  // would initialise a fresh database on an empty folder.
  const detached = Boolean(deployment.dataDetachedPath);
  if (k8s && !detached) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    const namespace = tenant?.kubernetesNamespace;

    if (namespace) {
      try {
        if (isCustomDeployment(deployment)) {
          // Restore owns the status write below ('running'), so scale
          // directly rather than via the status-writing start helper.
          await dispatchCustomScale(db, k8s, tenantId, deploymentId, deployment.replicaCount ?? 1);
        } else {
          const [entry] = await db
            .select()
            .from(catalogEntries)
            .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
          if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

          const components = resolveComponents(entry, null);
          await startDeployment(k8s, namespace, deployment.name, components, deployment.replicaCount ?? 1);
        }
      } catch (err) {
        // K8s start failed — still update DB, reconciler will catch up.
        console.error(
          `[deployments] restore: failed to scale up '${deployment.name}': `
          + (err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  await db.update(deployments)
    .set({ status: detached ? 'stopped' : 'running', deletedAt: null, lastError: null })
    .where(eq(deployments.id, deploymentId));

  return getDeploymentById(db, tenantId, deploymentId);
}

export async function hardDeleteDeployment(
  db: Database,
  tenantId: string,
  deploymentId: string,
  k8s?: K8sClients,
  deleteData?: boolean,
  /** Skip the recycle bin for the data folder. Defaults to false so the data is
   *  recoverable — the deployment ROW is gone either way, this only governs the
   *  files on the PVC. */
  permanentData?: boolean,
  actor?: string,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  // Hard-delete: destroy K8s resources + PVCs + DB row
  if (k8s) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    const namespace = tenant?.kubernetesNamespace;

    if (namespace) {
      // The DB row is deleted unconditionally below, so anything left behind
      // here is an ORPHAN: a workload consuming tenant quota with no row left
      // to explain it, and no UI path to remove it. Both branches must run.
      try {
        if (isCustomDeployment(deployment)) {
          await dispatchCustomHardDelete(db, k8s, tenantId, deployment);
        } else {
          const [entry] = await db
            .select()
            .from(catalogEntries)
            .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
          if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

          const components = resolveComponents(entry, null);
          await deleteDeploymentResources(k8s, namespace, deployment.name, components);
        }
      } catch (err) {
        console.error(
          `[deployments] hard-delete: cluster cleanup FAILED for '${deployment.name}' in ${namespace} — `
          + 'the DB row is being removed anyway, so any surviving objects are now orphans: '
          + (err instanceof Error ? err.message : String(err)),
        );
      }

      // R48: a standalone database's folder leaves the protected folder —
      // kept in kept-databases/, from there into the recycle bin, or removed.
      const [ofEntry] = deployment.catalogEntryId
        ? await db.select({ type: catalogEntries.type }).from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId))
        : [];
      // Only a folder in the protected folder (or a detached one) — one not
      // moved there yet is still the file manager's to remove.
      const standaloneDatabase = !isCustomDeployment(deployment) && ofEntry?.type === 'database'
        && (Boolean(deployment.dataDetachedPath) || isUnderDatabaseRoot(deployment.storagePath ?? ''));
      let dataFolder = deployment.storagePath;
      if (standaloneDatabase) {
        try {
          dataFolder = await releaseDatabaseFolderOnDelete({ db, k8s }, namespace, deployment,
            deleteData && permanentData === true ? 'remove' : 'keep');
        } catch (err) {
          dataFolder = null;
          console.warn(`[deployments] hard-delete: the data of '${deployment.name}' stayed in the protected folder — the tenant sees it there as a `
            + `folder without an instance and can move it to kept-databases/: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (deleteData && dataFolder && !(standaloneDatabase && permanentData === true)) {
        try {
          const { fileManagerRequest } = await import('../file-manager/service.js');
          const { getFileManagerImage } = await import('../file-manager/image.js');
          const kubeconfigPath = undefined;
          // Routes through the recycle bin by default — deleting a deployment
          // with its data is the most destructive one-click action in the panel
          // and had no undo at all. The move is a rename on the same PVC, so a
          // multi-GB data folder costs nothing to trash.
          //
          // Provenance is recorded because the DB row is gone by the time
          // anyone goes looking: without `deploymentName` the bin would show an
          // opaque storage path. Restoring returns the FILES only — it cannot
          // resurrect the deployment, and the panel says so.
          const removed = await fileManagerRequest(k8s, kubeconfigPath, namespace, getFileManagerImage(), '/rm', {
            method: 'POST',
            body: JSON.stringify({
              path: `/${dataFolder}`,
              permanent: permanentData === true,
              actor: actor ?? null,
              origin: 'deployment',
              deploymentName: deployment.name,
            }),
            contentType: 'application/json',
          });
          // 404: the folder is not there (the tenant removed it already), so
          // nothing is left behind.
          if (removed.status >= 300 && removed.status !== 404) {
            throw new Error(`the file manager answered HTTP ${removed.status}: ${removed.body.slice(0, 200)}`);
          }
        } catch (err) {
          // The deployment is still deleted: its Kubernetes objects are gone
          // already, and the folder is the tenant's to find in the file manager.
          // But never silently — this was a bare catch, and a data folder the
          // tenant asked to remove stayed behind with nothing said anywhere.
          console.warn(`[deployments] hard-delete: the data folder '${dataFolder}' of '${deployment.name}' in ${namespace} was not `
            + `${permanentData === true ? 'removed' : 'moved to the recycle bin'} and is still in the tenant's files: `
            + `${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  await db.delete(deployments).where(eq(deployments.id, deploymentId));
}

export async function getDeletePreview(
  db: Database,
  tenantId: string,
  deploymentId: string,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  // Find all ingress routes linked to this deployment
  const routes = await db
    .select({
      id: ingressRoutes.id,
      hostname: ingressRoutes.hostname,
      path: ingressRoutes.path,
      domainId: ingressRoutes.domainId,
    })
    .from(ingressRoutes)
    .where(eq(ingressRoutes.deploymentId, deploymentId));

  // Resolve domain names for each route
  const affectedRoutes = [];
  for (const route of routes) {
    const [domain] = await db
      .select({ domainName: domains.domainName })
      .from(domains)
      .where(eq(domains.id, route.domainId));

    affectedRoutes.push({
      id: route.id,
      hostname: route.hostname,
      path: route.path,
      domainName: domain?.domainName ?? 'unknown',
    });
  }

  return {
    deploymentId: deployment.id,
    deploymentName: deployment.name,
    affectedRoutes,
  };
}

// ─── Resource Adjustment + Restart (Issue 7) ────────────────────────────────

/**
 * Get resource availability for a deployment — how much the tenant can allocate.
 * Returns min (from catalog entry) and max (remaining plan capacity + current deployment alloc).
 */
export async function getResourceAvailability(
  db: Database,
  tenantId: string,
  deploymentId: string,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);
  const { parseResourceValue } = await import('../../shared/resource-parser.js');

  // Get plan limits (with overrides)
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) throw new ApiError('TENANT_NOT_FOUND', `Tenant '${tenantId}' not found`, 404, { tenant_id: tenantId });
  const [plan] = await db.select().from(hostingPlans).where(eq(hostingPlans.id, tenant.planId));
  const cpuLimit = Number(tenant.cpuLimitOverride ?? plan?.cpuLimit ?? 2);
  const memoryLimitGi = Number(tenant.memoryLimitOverride ?? plan?.memoryLimit ?? 4);

  // Sum all OTHER deployments' resource requests
  const allDeployments = await db.select().from(deployments)
    .where(and(
      eq(deployments.tenantId, tenantId),
      ne(deployments.id, deploymentId),
      ne(deployments.status, 'deleted'),
    ));

  let otherCpu = 0;
  let otherMemoryGi = 0;
  for (const d of allDeployments) {
    otherCpu += parseResourceValue(d.cpuRequest || '0', 'cpu');
    otherMemoryGi += parseResourceValue(d.memoryRequest || '0', 'memory');
  }

  // Get min from catalog entry
  const [entry] = await db.select().from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
  const resources = parseJsonField<{ minimum?: { cpu?: string; memory?: string }; recommended?: { cpu?: string; memory?: string } }>(entry?.resources);

  // The Min this advertises to the panel must be the floor the allocator
  // actually enforces, or the UI refuses values the backend would accept
  // (it read '0.1' while allocateResources enforced '50m' — two different
  // numbers for one rule, and the stricter one was the cosmetic one).
  const { DEFAULT_MIN_CPU } = await import('./resource-allocator.js');
  const minCpu = resources?.minimum?.cpu ?? DEFAULT_MIN_CPU;
  const minMemory = resources?.minimum?.memory ?? '64Mi';

  /**
   * ★ For a tiered tenant, CPU is not a range — it is a fixed value.
   *
   * min == max == the tenant's tier. Advertising the burst ceiling as a
   * `max` invited exactly the thing the tier model forbids: a tenant typing
   * a core count into a field that then becomes a real reservation. The
   * ceiling bounds what a container may USE, not what it may ask for, and
   * it is applied by the namespace LimitRange, not by this number.
   */
  const tieredHere = tenant.cpuSchedulingMode === 'tiered';
  const tierValue = tieredHere
    ? newWorkloadCpuFor(
      plan ? { cpuLimit: plan.cpuLimit, cpuTier: plan.cpuTier, cpuBurstCores: plan.cpuBurstCores } : null,
      tenant,
      null,
    )
    : null;
  return {
    cpu: tieredHere && tierValue
      ? { min: tierValue, max: tierValue, current: deployment.cpuRequest, planLimit: tierValue }
      : {
        min: minCpu,
        max: String(Math.round((cpuLimit - otherCpu) * 100) / 100),
        current: deployment.cpuRequest,
        planLimit: String(cpuLimit),
      },
    memory: {
      min: minMemory,
      max: `${Math.round((memoryLimitGi - otherMemoryGi) * 1024)}Mi`,
      current: deployment.memoryRequest,
      planLimit: `${memoryLimitGi}Gi`,
    },
  };
}

export async function updateDeploymentResources(
  db: Database,
  tenantId: string,
  deploymentId: string,
  input: { cpu_request?: string; memory_request?: string },
  k8s?: K8sClients,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);
  refuseDeleted(deployment, 'resize');
  const { parseResourceValue } = await import('../../shared/resource-parser.js');
  if (input.memory_request && deployment.catalogEntryId) {
    const [entryOfDeployment] = await db.select().from(catalogEntries).where(eq(catalogEntries.id, deployment.catalogEntryId));
    await refuseMemoryBelowDatabaseMinimum(entryOfDeployment, input.memory_request);
  }

  // Validate against plan limits
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) throw new ApiError('TENANT_NOT_FOUND', `Tenant '${tenantId}' not found`, 404, { tenant_id: tenantId });
  const [plan] = await db.select().from(hostingPlans).where(eq(hostingPlans.id, tenant.planId));
  const cpuLimit = Number(tenant.cpuLimitOverride ?? plan?.cpuLimit ?? 2);
  const memoryLimitGi = Number(tenant.memoryLimitOverride ?? plan?.memoryLimit ?? 4);

  // Sum all OTHER deployments
  const allDeployments = await db.select().from(deployments)
    .where(and(
      eq(deployments.tenantId, tenantId),
      ne(deployments.id, deploymentId),
      ne(deployments.status, 'deleted'),
    ));

  let otherCpu = 0;
  let otherMemoryGi = 0;
  for (const d of allDeployments) {
    otherCpu += parseResourceValue(d.cpuRequest || '0', 'cpu');
    otherMemoryGi += parseResourceValue(d.memoryRequest || '0', 'memory');
  }

  /**
   * ★ A tiered tenant does not choose a CPU number. At all.
   *
   * Under ADR-062 a container's REQUEST is the tenant's tier — 5, 30 or
   * 100m — and the burst ceiling bounds its LIMIT, which the namespace
   * LimitRange fills in. Accepting a raw value here and merely checking it
   * against the ceiling reintroduced the whole reservation model through
   * the back door: `k8s-deployer` writes `cpu_request` verbatim as
   * `resources.requests.cpu`, so an Ultimate tenant could type "2", the
   * check would pass (2 <= 4), and that pod would reserve two real cores —
   * and `ensureTieredQuotaRoom` would dutifully widen the namespace quota
   * to fit it, permanently, starving the tenant's correctly-tiny
   * deployments out of their own scheduling budget.
   *
   * So the value is NORMALISED rather than validated. That also makes the
   * tenant panel's existing free-text CPU field harmless while it is still
   * a free-text field: whatever it sends, the tenant gets their tier.
   *
   * Memory is deliberately unchanged: it is incompressible, its limit is
   * real, and ADR-062 changes nothing about it.
   */
  const tiered = tenant.cpuSchedulingMode === 'tiered';
  if (tiered && input.cpu_request !== undefined) {
    const tierValue = newWorkloadCpuFor(
      plan ? { cpuLimit: plan.cpuLimit, cpuTier: plan.cpuTier, cpuBurstCores: plan.cpuBurstCores } : null,
      tenant,
      input.cpu_request,
    );
    if (tierValue) input = { ...input, cpu_request: tierValue };
  }

  const newCpu = input.cpu_request ? parseResourceValue(input.cpu_request, 'cpu') : parseResourceValue(deployment.cpuRequest || '0', 'cpu');
  const newMemoryGi = input.memory_request ? parseResourceValue(input.memory_request, 'memory') : parseResourceValue(deployment.memoryRequest || '0', 'memory');

  if (!tiered && newCpu + otherCpu > cpuLimit) {
    const available = Math.round((cpuLimit - otherCpu) * 100) / 100;
    throw new ApiError('RESOURCE_LIMIT_EXCEEDED', `CPU request ${input.cpu_request} exceeds available capacity. Maximum: ${available} cores (plan limit: ${cpuLimit} cores)`, 400, { field: 'cpu_request', available: String(available), limit: String(cpuLimit) });
  }

  if (newMemoryGi + otherMemoryGi > memoryLimitGi) {
    const availableMi = Math.round((memoryLimitGi - otherMemoryGi) * 1024);
    throw new ApiError('RESOURCE_LIMIT_EXCEEDED', `Memory request ${input.memory_request} exceeds available capacity. Maximum: ${availableMi}Mi (plan limit: ${memoryLimitGi}Gi)`, 400, { field: 'memory_request', available: `${availableMi}Mi`, limit: `${memoryLimitGi}Gi` });
  }

  const updateValues: Record<string, unknown> = {};
  if (input.cpu_request && tiered && k8s && tenant.kubernetesNamespace) {
    await ensureTieredQuotaRoom(
      k8s, tenant.kubernetesNamespace, cpuRequestToMillis(input.cpu_request) ?? 0,
    ).catch(() => undefined);
  }
  if (input.cpu_request) updateValues.cpuRequest = input.cpu_request;
  if (input.memory_request) updateValues.memoryRequest = input.memory_request;

  if (Object.keys(updateValues).length === 0) {
    return deployment;
  }

  // ── Custom deployments (ADR-036) ────────────────────────────────────────
  // Their workload renders from `custom_spec`; the row's cpu/memory columns
  // are a PROJECTION that custom-deployments/service.ts recomputes from that
  // spec. Writing the projection here — as the catalog path below does —
  // would leave the row disagreeing with the spec it is derived from, and
  // the next redeploy would resurrect the old value from the spec.
  //
  // This branch must come BEFORE the row write. It is also why the guard is
  // on `source`, not on "did the catalog lookup return a row": the old
  // `if (entry && namespace)` silently skipped the entire cluster half of
  // this function for every custom deployment, returning 200 with an empty
  // `last_error` because nothing had failed — nothing had been attempted.
  if (isCustomDeployment(deployment)) {
    if (!k8s) {
      throw new ApiError(
        'K8S_UNAVAILABLE',
        'Kubernetes cluster is not reachable; resource changes cannot be applied.',
        503,
        { deployment_id: deploymentId },
      );
    }
    await dispatchCustomResources(db, k8s, tenantId, deployment, input);
    return getDeploymentById(db, tenantId, deploymentId);
  }

  // Set to pending since pod will restart with new resources
  updateValues.status = 'pending';
  updateValues.lastError = null;

  await db.update(deployments).set(updateValues).where(eq(deployments.id, deploymentId));

  // Redeploy to K8s with updated resources
  if (k8s) {
    const namespace = await getTenantNamespace(db, tenantId);
    const [entry] = await db
      .select()
      .from(catalogEntries)
      .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

    if (!entry || !namespace) {
      // The row now claims resources the cluster was never told about.
      // Record it instead of returning a success the pods don't honour.
      const detail = !namespace
        ? 'tenant has no Kubernetes namespace'
        : `catalog entry '${deployment.catalogEntryId ?? ''}' no longer exists`;
      await db.update(deployments)
        .set({ status: 'failed', lastError: `Resource change not applied: ${detail}` })
        .where(eq(deployments.id, deploymentId));
      throw new ApiError(
        'DEPLOYMENT_NOT_APPLIABLE',
        `Resource change could not be applied to '${deployment.name}': ${detail}.`,
        409,
        { deployment_id: deploymentId },
      );
    }

    // Use version-aware resolver — respects per-version volume/env overrides
    const resolved = await resolveVersionAwareDeploymentConfig(db, entry, deployment.installedVersion);
    const resources = parseJsonField<{ recommended?: { cpu?: string; memory?: string; storage?: string }; minimum?: { cpu?: string; memory?: string; storage?: string } }>(entry.resources);
    const storageRequest = resources?.recommended?.storage ?? resources?.minimum?.storage ?? '1Gi';
    const config = parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};

    try {
      // Re-resolve firewall for the redeploy path so an existing
      // host-port app keeps its annotations across resource bumps.
      // We DON'T re-run the gate here — toggling it OFF after deploy
      // shouldn't retroactively close ports on a running app, the
      // operator gets explicit control over that via redeploy.
      const reFirewall = readEntryFirewall(entry);
      // Resource bumps redeploy the pod, so the stored mounts are re-applied
      // and must still be valid against the (possibly upgraded) manifest.
      assertExtraMountsDoNotCollide(deployment.extraMounts, resolved.volumes);

      await deployCatalogEntry(k8s, {
        diskLimits: await getTenantDiskLimits(db),
        // The share migration stores the prior request before it calls this,
        // so `deployment` (read above) already marks a re-tiered deployment.
        cpuScheduling: cpuSchedulingOf(tenant, deployment),
        // The pin rides along on every redeploy — see TenantPlacement.
        ...(await loadTenantPlacement(db, tenantId)),
        deploymentName: deployment.name,
        storagePath: deployment.storagePath ?? '',
        namespace,
        components: resolved.components,
        volumes: resolved.volumes,
        replicaCount: deployment.replicaCount ?? 1,
        cpuRequest: input.cpu_request ?? deployment.cpuRequest,
        memoryRequest: input.memory_request ?? deployment.memoryRequest,
        storageRequest,
        configuration: config,
        envVars: { fixed: resolved.fixedEnvVars },
        configurableEnvKeys: resolved.configurableEnvKeys,
        extraMounts: renderedExtraMounts(entry.type, deployment.extraMounts),
        // Multi-host mounts, resolved from the flag + the entry's capability.
        // Threaded at EVERY deploy call site: a redeploy that omitted them
        // would rewrite the pod template without the include directory, and
        // every site on this pod would silently fall back to the stock docroot.
        multihost: multihostMountsFor(deployment, entry, await loadSiteFoldersFor(db, deployment.id)),
        firewall: reFirewall ?? undefined,
        hostPorts: readEntryHostPorts(entry),
      });
      // Force pod restart by deleting existing pods — K8s recreates from updated spec.
      // The patchNamespacedDeployment annotation approach doesn't work reliably
      // with this K8s tenant version due to content-type issues.
      const baseName = deployment.name;
      try {
        const podList = await k8s.core.listNamespacedPod({
          namespace,
          labelSelector: `app=${baseName}`,
        });
        const pods = (podList as { items?: readonly { metadata?: { name?: string } }[] }).items ?? [];
        for (const pod of pods) {
          if (pod.metadata?.name) {
            await k8s.core.deleteNamespacedPod({ name: pod.metadata.name, namespace });
          }
        }
      } catch { /* pod deletion is best-effort */ }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[deployments] K8s resource update failed for ${deployment.name}:`, message);
      await db.update(deployments).set({ lastError: message }).where(eq(deployments.id, deploymentId));
      if (err instanceof InsufficientResourceBudgetError) {
        rethrowAsApiErrorIfBudget(err);
      }
    }
  }

  return getDeploymentById(db, tenantId, deploymentId);
}

// ─── Volume Path Computation (Issue 9) ──────────────────────────────────────

export interface VolumePath {
  readonly containerPath: string;
  /**
   * Absolute path inside the tenant's own file area — what the operator sees
   * in the file manager and over SFTP. Named `k8sPath` for wire compatibility;
   * it has always been the tenant path, never a Kubernetes one.
   */
  readonly k8sPath: string;
}

/**
 * Resolve each catalog volume to the absolute tenant-visible path.
 *
 * Two things were wrong before. `storagePath` is stored WITHOUT a leading
 * slash (`runtime/apache-php/contentbase`), so the UI rendered a path that
 * looked relative and could not be pasted anywhere. And every volume got the
 * bare base path because `local_path` was ignored — the Official apache-php
 * entry declares `local_path: "."` meaning "the storage root", and the panel's
 * fallback rendered that marker literally, so the column showed `.`.
 *
 * `.` (and an empty value) mean the root; anything else is relative to it.
 */
export function computeVolumePaths(
  deployment: { storagePath: string | null },
  entry: { volumes: unknown },
): VolumePath[] {
  const volumes = parseJsonField<Array<{ container_path: string; local_path?: string }>>(entry.volumes) ?? [];
  const basePath = deployment.storagePath ?? '';

  return volumes.map(v => ({
    containerPath: v.container_path,
    k8sPath: resolveTenantVolumePath(basePath, v.local_path),
  }));
}

/** `('runtime/app/site', '.')` → `/runtime/app/site`; `(…, 'public')` → `/runtime/app/site/public`. */
export function resolveTenantVolumePath(basePath: string, localPath?: string | null): string {
  const rel = (localPath ?? '').trim();
  const parts = [basePath, rel === '.' || rel === './' ? '' : rel]
    .flatMap((seg) => seg.split('/'))
    .filter((seg) => seg !== '' && seg !== '.');
  return `/${parts.join('/')}`;
}

export async function getDeploymentWithVolumePaths(
  db: Database,
  tenantId: string,
  deploymentId: string,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

  const volumePaths = entry ? computeVolumePaths(deployment, entry) : [];

  return { ...deployment, volumePaths };
}

// ─── Resource Breakdown (ADR-037) ───────────────────────────────────────────

/**
 * Compute the per-component CPU/memory allocation for a deployment.
 * Re-runs the allocator with the deployment's current state so the UI
 * shows the live split that K8s actually sees.
 *
 * Returns INSUFFICIENT_RESOURCE_BUDGET as an ApiError if the budget is
 * too small to honour per-component minima.
 */
export async function getResourceBreakdown(
  db: Database,
  tenantId: string,
  deploymentId: string,
): Promise<{
  total: { cpu: string; memory: string };
  components: Array<{ name: string; cpu: string; memory: string; weight: number | null; pinned: boolean }>;
  warnings: string[];
  qosModel: { cpu: 'burstable'; memory: 'guaranteed' };
}> {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);
  if (deployment.source === 'custom') {
    throw new ApiError(
      'NOT_SUPPORTED_FOR_CUSTOM',
      'Resource breakdown is not applicable to custom deployments — see customSpec for explicit per-service resources.',
      400,
    );
  }
  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));
  if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

  const resolved = await resolveVersionAwareDeploymentConfig(db, entry, deployment.installedVersion);
  const totalCpu = deployment.cpuRequest ?? '250m';
  const totalMem = deployment.memoryRequest ?? '256Mi';
  // The same CPU model the deployer renders with, or this breakdown would
  // refuse (or split) a deployment differently from what actually runs.
  const cpuScheduling = await loadCpuScheduling(db, tenantId, deployment);

  const { allocateResources, InsufficientResourceBudgetError, DEFAULT_MIN_CPU } = await import('./resource-allocator.js');

  let allocations: Map<string, { cpu: string; memory: string }>;
  try {
    allocations = allocateResources(
      { cpu: totalCpu, memory: totalMem },
      resolved.components.map((c) => ({
        name: c.name,
        type: c.type,
        resources: c.resources,
        resourceShare: c.resourceShare,
      })),
      { cpuScheduling },
    );
  } catch (err) {
    if (err instanceof InsufficientResourceBudgetError) {
      rethrowAsApiErrorIfBudget(err);
    }
    throw err;
  }

  const warnings: string[] = [];
  const budgetBearing = resolved.components.filter(
    (c) => c.type !== 'job' && !(c.resources?.cpu || c.resources?.memory),
  );
  const allDeclared = budgetBearing.length > 0
    && budgetBearing.every((c) => c.resourceShare !== undefined);
  if (budgetBearing.length > 1 && !allDeclared) {
    warnings.push(
      'No resourceShare declared in the catalog manifest — using even split with default '
      + `${DEFAULT_MIN_CPU}/64Mi minimums. `
      + 'The catalog author can declare per-component weights for a better fit.',
    );
  }

  const components = resolved.components.map((c) => {
    const allocated = allocations.get(c.name);
    if (allocated) {
      return {
        name: c.name,
        cpu: allocated.cpu,
        memory: allocated.memory,
        weight: c.resourceShare?.weight ?? null,
        pinned: false,
      };
    }
    // Hard-pinned (Job, or explicit `resources`): not in the budget split.
    return {
      name: c.name,
      cpu: c.resources?.cpu ?? '0m',
      memory: c.resources?.memory ?? '0Mi',
      weight: null,
      pinned: true,
    };
  });

  return {
    total: { cpu: totalCpu, memory: totalMem },
    components,
    warnings,
    qosModel: { cpu: 'burstable', memory: 'guaranteed' },
  };
}

// ─── Shared Helpers (used by routes for restart, etc.) ───────────────────────

export async function resolveDeploymentComponents(
  db: Database,
  deployment: typeof deployments.$inferSelect,
): Promise<DeployComponentInput[]> {
  // Catalog-only flow. Custom deployments (ADR-036) render their
  // PodSpec from `customSpec` via the custom-deployments module in
  // PR-2 — calling this on a custom row would throw a misleading
  // `CATALOG_ENTRY_NOT_FOUND` 404. Reject early with a clear code.
  if (deployment.source === 'custom') {
    throw new ApiError(
      'NOT_SUPPORTED_FOR_CUSTOM',
      'Catalog component resolution is not applicable to custom deployments.',
      400,
    );
  }
  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

  if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');
  return resolveComponents(entry, null);
}

/**
 * Redeploy a deployment with its current configuration.
 * Used after credential regeneration to update pod env vars.
 */
export async function redeployWithCurrentConfig(
  db: Database,
  deployment: typeof deployments.$inferSelect,
  k8s: K8sClients,
  opts: {
    armPasswordReset?: boolean;
    /**
     * Deploy at this replica count instead of the row's — 0 for a restore from
     * archive, which brings the tenant back suspended with its applications
     * stopped until it is reactivated (tenant-archive/restore-workloads.ts).
     */
    replicas?: number;
  } = {},
): Promise<void> {
  // A redeploy supersedes whatever the last one failed with. Without this the
  // previous failure stays on the row and keeps being rendered — the panel
  // shows a banner describing a state that no longer exists, over a
  // deployment that is being replaced as it is read.
  //
  // Clearing BEFORE the attempt rather than after it on success is deliberate:
  // every failure path below writes its own `lastError`, and every caller that
  // reaches this line has already decided to replace the workload. An error
  // that survives its own redeploy cannot be told apart from a current one.
  //
  // `updateDeploymentResources` already did this for its own path; the env-var
  // and mount edits, the credential rotation and the DR reconcile did not,
  // because their clear was attached to a status transition they do not make.
  await clearDeploymentError(db, deployment.id);

  // Custom deployments redeploy from their own spec. Falling through to the
  // catalog lookup below would hit `if (!entry) return` and no-op silently,
  // so a mount edit or credential regen would report success and change
  // nothing in the cluster.
  if (isCustomDeployment(deployment)) {
    await dispatchCustomRedeploy(db, k8s, deployment.tenantId, deployment);
    return;
  }

  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

  if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

  const namespace = await getTenantNamespace(db, deployment.tenantId);
  // Use version-aware resolver — respects per-version volume/env overrides
  const resolved = await resolveVersionAwareDeploymentConfig(db, entry, deployment.installedVersion);
  const resources = parseJsonField<{ recommended?: { cpu?: string; memory?: string; storage?: string }; minimum?: { cpu?: string; memory?: string; storage?: string } }>(entry.resources);
  const storageRequest = resources?.recommended?.storage ?? resources?.minimum?.storage ?? '1Gi';
  const config = parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};

  // Password-coherence on restore (DR reconcile passes armPasswordReset=true).
  // A DB engine ignores its *_ROOT_PASSWORD env when the datadir already
  // exists — the on-disk grant tables win. After a restore the datadir may
  // carry a password that differs from the one captured in `config` (mixed /
  // rotated-between-steps restore), leaving the platform unable to
  // authenticate. Arming the reset init container re-stamps the config
  // password onto the reused datadir (via --skip-grant-tables / trust-auth /
  // drop-recreate-admin) so the DB always comes up with the config password.
  // For non-DB deployments passwordEnvVar is undefined → the init container is
  // a no-op (buildPasswordResetInitContainer returns null); for a fresh
  // datadir the reset scripts self-skip. Only armed on the reconcile path so a
  // routine env-var edit doesn't pay the ~15s reset-startup cost.
  const passwordEnvVar = opts.armPasswordReset
    ? findAdminPasswordEnvVar(Object.keys(config))
    : undefined;
  // R48: one guard for every path that starts an instance this way (repair,
  // DR reconcile, credential rotation …): with its data detached, the pod
  // would initialise a fresh database on an empty folder.
  if ((opts.replicas ?? deployment.replicaCount ?? 1) > 0) refuseDetachedData(deployment, 'start');

  await deployCatalogEntry(k8s, {
    diskLimits: await getTenantDiskLimits(db),
    cpuScheduling: await loadCpuScheduling(db, deployment.tenantId, deployment),
    // The pin rides along on every redeploy — see TenantPlacement.
    ...(await loadTenantPlacement(db, deployment.tenantId)),
    deploymentName: deployment.name,
    storagePath: deployment.storagePath ?? '',
    namespace,
    components: resolved.components,
    volumes: resolved.volumes,
    replicaCount: opts.replicas ?? deployment.replicaCount ?? 1,
    cpuRequest: deployment.cpuRequest,
    memoryRequest: deployment.memoryRequest,
    storageRequest,
    configuration: config,
    envVars: { fixed: resolved.fixedEnvVars },
    configurableEnvKeys: resolved.configurableEnvKeys,
    // Carried through every redeploy — dropping them here would silently
    // unmount a tenant's folders on the next credential rotation.
    extraMounts: renderedExtraMounts(entry.type, deployment.extraMounts),
    // Multi-host mounts — same reason as extraMounts directly above. Dropping
    // them on a rotation would unmount the storage root and the include
    // directory, and every site would fall back to the stock docroot.
    multihost: multihostMountsFor(deployment, entry, await loadSiteFoldersFor(db, deployment.id)),
    // Re-stamp the config root password onto the reused datadir on the DR
    // reconcile path (no-op for non-DB deployments + fresh datadirs).
    reuseExistingData: opts.armPasswordReset === true,
    catalogCode: entry.code,
    passwordEnvVar,
    // Carry the manifest's runtime-firewall block through credential
    // rotations / config redeploys so a host-port app doesn't lose its
    // pod annotations between deploys.
    firewall: readEntryFirewall(entry) ?? undefined,
    hostPorts: readEntryHostPorts(entry),
  });

  // Force pod restart by deleting existing pods — K8s recreates from updated spec.
  const baseName = deployment.name;
  try {
    const podList = await k8s.core.listNamespacedPod({
      namespace,
      labelSelector: `app=${baseName}`,
    });
    const pods = (podList as { items?: readonly { metadata?: { name?: string } }[] }).items ?? [];
    for (const pod of pods) {
      if (pod.metadata?.name) {
        await k8s.core.deleteNamespacedPod({ name: pod.metadata.name, namespace });
      }
    }
  } catch { /* best-effort */ }
}

/**
 * The worker pin and storage tier every `deployCatalogEntry` call must carry.
 * See `DeployCatalogEntryInput.nodeName` for why it is required: a redeploy
 * that leaves it out re-renders the Deployment unpinned.
 */
export interface TenantPlacement {
  readonly nodeName: string | null;
  readonly storageTier: 'local' | 'ha' | null;
}

export function tenantPlacementOf(
  tenant: { readonly nodeName?: string | null; readonly storageTier?: string | null } | undefined,
): TenantPlacement {
  const tier = tenant?.storageTier;
  return {
    nodeName: tenant?.nodeName ?? null,
    storageTier: tier === 'local' || tier === 'ha' ? tier : null,
  };
}

export async function loadTenantPlacement(db: Database, tenantId: string): Promise<TenantPlacement> {
  const [tenant] = await db
    .select({ nodeName: tenants.nodeName, storageTier: tenants.storageTier })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw new ApiError('TENANT_NOT_FOUND', `Tenant '${tenantId}' not found`, 404, { tenant_id: tenantId });
  return tenantPlacementOf(tenant);
}

/**
 * The CPU model every `deployCatalogEntry` call and resource breakdown must
 * carry (`DeployCatalogEntryInput.cpuScheduling`). Anything but `tiered` is the
 * reservation model, as in `newWorkloadCpuFor`.
 *
 * ★ Per deployment, not only per tenant. The share migration records a
 * deployment's prior request (`cpuRequestPreMigration`) and then re-tiers it,
 * and marks the TENANT tiered only as its last step. A migration that stopped
 * or failed halfway leaves re-tiered deployments holding a tier value under a
 * tenant still marked legacy, and its own re-tier renders in that state too:
 * read by the tenant flag alone, each of those renders would meet the
 * reservation-era component floors and refuse every multi-component app.
 * A new deployment (no row yet) follows the tenant.
 */
export function cpuSchedulingOf(
  tenant: { readonly cpuSchedulingMode: string | null },
  deployment?: { readonly cpuRequestPreMigration: string | null },
): CpuSchedulingMode {
  if (tenant.cpuSchedulingMode === 'tiered') return 'tiered';
  return deployment?.cpuRequestPreMigration != null ? 'tiered' : 'legacy';
}

export async function loadCpuScheduling(
  db: Database,
  tenantId: string,
  deployment: { readonly cpuRequestPreMigration: string | null },
): Promise<CpuSchedulingMode> {
  const [tenant] = await db
    .select({ cpuSchedulingMode: tenants.cpuSchedulingMode })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw new ApiError('TENANT_NOT_FOUND', `Tenant '${tenantId}' not found`, 404, { tenant_id: tenantId });
  return cpuSchedulingOf(tenant, deployment);
}

export async function getTenantNamespace(
  db: Database,
  tenantId: string,
): Promise<string> {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) throw new ApiError('TENANT_NOT_FOUND', `Tenant '${tenantId}' not found`, 404, { tenant_id: tenantId });
  return tenant.kubernetesNamespace;
}

// ─── Credentials ─────────────────────────────────────────────────────────────

interface ConnectionInfo {
  readonly host: string;
  readonly port: number | null;
  readonly database: string | null;
  readonly username: string | null;
}

function buildConnectionInfo(
  deployment: typeof deployments.$inferSelect,
  entry: typeof catalogEntries.$inferSelect,
  provides: Record<string, unknown> | null,
): ConnectionInfo {
  const config = parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};
  const components = parseJsonField<Array<{ name: string; ports?: Array<{ port: number }> }>>(entry.components) ?? [];

  // Determine port from provides or first component port
  let port: number | null = null;
  if (provides && typeof provides.port === 'number') {
    port = provides.port;
  } else if (components.length > 0 && components[0].ports && components[0].ports.length > 0) {
    port = components[0].ports[0].port;
  }

  // Build internal K8s DNS hostname using deployment-scoped resource naming
  const componentName = components.length > 0 ? components[0].name : entry.code;
  const baseName = deployment.name;
  const componentSuffix = components.length > 1 ? `-${componentName}` : '';
  const namespace = `tenant-${deployment.tenantId}`;
  const host = `${baseName}${componentSuffix}.${namespace}.svc.cluster.local`;

  return {
    host,
    port,
    database: config.MARIADB_DATABASE ? String(config.MARIADB_DATABASE)
      : config.MYSQL_DATABASE ? String(config.MYSQL_DATABASE)
      : config.POSTGRES_DB ? String(config.POSTGRES_DB)
      : null,
    username: config.MARIADB_USER ? String(config.MARIADB_USER)
      : config.MYSQL_USER ? String(config.MYSQL_USER)
      : config.POSTGRES_USER ? String(config.POSTGRES_USER)
      : null,
  };
}

export async function getDeploymentCredentials(
  db: Database,
  tenantId: string,
  deploymentId: string,
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  // Catalog-only. Custom deployments expose their own credentials
  // model via the custom-deployments module (PR-2). Without this
  // guard the operator sees a confusing 404 "catalog entry not found".
  if (deployment.source === 'custom') {
    throw new ApiError(
      'NOT_SUPPORTED_FOR_CUSTOM',
      'Catalog credential view is not applicable to custom deployments.',
      400,
    );
  }

  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

  if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

  const envVarsData = parseJsonField<{ generated?: string[]; fixed?: Record<string, string> }>(entry.envVars);
  const generatedKeys = envVarsData?.generated ?? [];
  const provides = parseJsonField<Record<string, unknown>>(entry.provides);

  const config = parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};

  // Build credentials from generated keys only — never the platform's own
  // database administrator login (platform-only-config.ts).
  const credentials: Record<string, string> = {};
  const platformOnly = (key: string): boolean => entry.type === 'database' && isPlatformOnlyConfigKey(key);
  for (const key of generatedKeys) {
    if (platformOnly(key)) continue;
    if (config[key] !== undefined && config[key] !== null) {
      credentials[key] = String(config[key]);
    }
  }

  const connectionInfo = buildConnectionInfo(deployment, entry, provides);

  return { credentials, connectionInfo, generatedKeys: generatedKeys.filter((k) => !platformOnly(k)) };
}

/**
 * @deprecated Credential regeneration is no longer supported. Credentials are
 * generated once at deployment time and treated as read-only by the platform.
 * Kept for potential rollback — do not call from new code.
 */
export async function regenerateDeploymentCredentials(
  db: Database,
  tenantId: string,
  deploymentId: string,
  keys?: string[],
) {
  const deployment = await getDeploymentById(db, tenantId, deploymentId);

  // Catalog-only (and the route is 410'd anyway — defense in depth).
  if (deployment.source === 'custom') {
    throw new ApiError(
      'NOT_SUPPORTED_FOR_CUSTOM',
      'Credential regeneration is not applicable to custom deployments.',
      400,
    );
  }

  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

  if (!entry) throw catalogEntryNotFound(deployment.catalogEntryId ?? '');

  const envVarsData = parseJsonField<{ generated?: string[]; fixed?: Record<string, string> }>(entry.envVars);
  const generatedKeys = envVarsData?.generated ?? [];

  if (generatedKeys.length === 0) {
    throw new ApiError(
      'NO_GENERATED_CREDENTIALS',
      'This deployment has no auto-generated credentials to regenerate',
      400,
      { deployment_id: deploymentId },
    );
  }

  // Determine which keys to regenerate
  const keysToRegenerate = (keys && keys.length > 0)
    ? keys.filter(k => generatedKeys.includes(k))
    : generatedKeys;

  if (keysToRegenerate.length === 0) {
    throw new ApiError(
      'INVALID_CREDENTIAL_KEYS',
      'None of the specified keys are auto-generated credentials',
      400,
      { requested_keys: keys, valid_keys: generatedKeys },
    );
  }

  const config = parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};

  // Generate new values
  const newCredentials: Record<string, string> = {};
  for (const key of keysToRegenerate) {
    newCredentials[key] = generateSecurePassword(32);
  }

  const updatedConfiguration = {
    ...config,
    ...newCredentials,
  };

  await db
    .update(deployments)
    .set({ configuration: updatedConfiguration })
    .where(eq(deployments.id, deploymentId));

  return { credentials: newCredentials, regeneratedKeys: keysToRegenerate };
}

// ─── Storage Folder Listing ──────────────────────────────────────────────────

/**
 * List the directories directly under `path` on the tenant's PVC.
 *
 * `path` is relative to the PVC ROOT and defaults to the root itself, so the
 * caller can walk the whole tree one level at a time. It used to be pinned to
 * `<entryType>/<entryCode>`, which meant "use custom folder" could only ever
 * offer folders the platform had created for that one catalog entry — a tenant
 * could not point a deployment at a site directory they already had
 * (`example.com`) or at a shared media tree.
 *
 * A folder already claimed by another deployment is returned with
 * `usedByDeployment` set rather than filtered out: sharing one folder between
 * deployments is legitimate (that is what extra mounts are for) and the caller
 * warns instead of hiding the option.
 *
 * `hasSubfolders` drives the drill-down affordance in the picker.
 */
export async function listStorageFolders(
  db: Database,
  tenantId: string,
  path: string,
  k8s?: K8sClients,
  kubeconfigPath?: string,
) {
  // '' is the PVC root. Trim any stray slashes so `/foo/` and `foo` agree.
  const basePath = path.replace(/^\/+|\/+$/g, '');
  const parentPath = basePath === '' ? null : basePath.split('/').slice(0, -1).join('/');

  // Get existing deployments for this tenant to mark folders as "in use"
  const existingDeployments = await db
    .select({ name: deployments.name, storagePath: deployments.storagePath, status: deployments.status })
    .from(deployments)
    .where(and(
      eq(deployments.tenantId, tenantId),
      ne(deployments.status, 'deleted'),
    ));

  // Build a map of storagePath -> deployment name
  const pathToDeployment = new Map<string, string>();
  for (const d of existingDeployments) {
    if (d.storagePath) {
      pathToDeployment.set(d.storagePath, d.name);
    }
  }

  // Try to list directories via file-manager sidecar
  const folders: Array<{
    name: string;
    path: string;
    isEmpty: boolean;
    hasSubfolders: boolean;
    usedByDeployment: string | null;
  }> = [];

  if (k8s) {
    const namespace = await getTenantNamespace(db, tenantId);
    try {
      const { fileManagerRequest } = await import('../file-manager/service.js');
      const { getFileManagerImage } = await import('../file-manager/image.js');
      const listing = await fileManagerRequest(k8s, kubeconfigPath, namespace, getFileManagerImage(), '/ls', {
        // '.' is how the file-manager addresses the PVC root; an empty string
        // would list the sidecar's own cwd.
        query: { path: basePath === '' ? '.' : basePath, dirs_only: 'true' },
      });
      const entries = (JSON.parse(listing.body) as { entries?: Array<{ name: string; type: string; size?: number }> })?.entries ?? [];

      for (const entry of entries) {
        if (entry.type === 'directory') {
          const fullPath = basePath === '' ? entry.name : `${basePath}/${entry.name}`;
          // R48: the protected folder holds the database instances' data and
          // cannot be picked for anything.
          if (isUnderDatabaseRoot(fullPath)) continue;
          // One listing answers both questions: whether the folder is empty,
          // and whether it is worth offering a drill-down into it.
          let isEmpty = true;
          let hasSubfolders = false;
          try {
            const subListing = await fileManagerRequest(k8s, kubeconfigPath, namespace, getFileManagerImage(), '/ls', {
              query: { path: fullPath },
            });
            const subEntries = (JSON.parse(subListing.body) as { entries?: Array<{ type?: string }> })?.entries ?? [];
            isEmpty = subEntries.length === 0;
            hasSubfolders = subEntries.some((e) => e?.type === 'directory');
          } catch {
            // If we can't list, assume non-empty
            isEmpty = false;
          }

          folders.push({
            name: entry.name,
            path: fullPath,
            isEmpty,
            hasSubfolders,
            usedByDeployment: pathToDeployment.get(fullPath) ?? null,
          });
        }
      }
    } catch {
      // File manager not available or path doesn't exist yet — return empty list
    }
  }

  folders.sort((a, b) => a.name.localeCompare(b.name));
  return { basePath, parentPath, folders };
}

/**
 * Turn multi-host serving on or off for one deployment.
 *
 * The flag changes the pod's MOUNTS — the include directory the generated
 * vhosts land in, and the tenant storage root a site folder is resolved
 * against — so this is the one transition in the whole feature that restarts
 * the app. Adding, changing and removing sites afterwards is a graceful
 * reload. Callers are expected to say so before asking.
 */
export async function setMultihostEnabled(
  db: Database,
  tenantId: string,
  deploymentId: string,
  enabled: boolean,
  k8s?: K8sClients,
): Promise<typeof deployments.$inferSelect> {
  const [deployment] = await db
    .select()
    .from(deployments)
    .where(and(eq(deployments.id, deploymentId), eq(deployments.tenantId, tenantId)));
  if (!deployment) throw new ApiError('DEPLOYMENT_NOT_FOUND', `Deployment '${deploymentId}' not found`, 404);
  refuseDeleted(deployment, 'change');

  const [entry] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

  if (enabled && !capabilityOf(entry ?? null)) {
    throw new ApiError(
      'MULTIHOST_NOT_SUPPORTED',
      `'${deployment.name}' runs an application that cannot serve several sites from one instance.`,
      400,
    );
  }

  if (!enabled) {
    // Turning it off while routes still name folders would take those sites
    // down: the vhosts disappear, every hostname falls through to the stock
    // document root, and nothing in the UI would say why. Name the hostnames
    // rather than making the operator find them.
    const bound = await db
      .select({ hostname: ingressRoutes.hostname })
      .from(ingressRoutes)
      .where(and(eq(ingressRoutes.deploymentId, deploymentId), isNotNull(ingressRoutes.siteFolder)));
    if (bound.length > 0) {
      const names = bound.map((r) => r.hostname).slice(0, 5).join(', ');
      const more = bound.length > 5 ? ` (+${bound.length - 5} more)` : '';
      throw new ApiError(
        'MULTIHOST_SITES_BOUND',
        `${bound.length} hostname(s) still serve a folder on this deployment: ${names}${more}. Clear their site folders first.`,
        409,
        { hostnames: bound.map((r) => r.hostname) },
      );
    }
  }

  if (deployment.multihostEnabled === enabled) return deployment;

  const [updated] = await db
    .update(deployments)
    .set({ multihostEnabled: enabled })
    .where(eq(deployments.id, deploymentId))
    .returning();

  // Redeploy so the mounts actually change. Without this the flag is a row in
  // the database and the pod template still says what it said before — the
  // exact shape of "saved but never applied".
  if (k8s) {
    await redeployWithCurrentConfig(db, updated, k8s);
    if (!enabled) {
      // The pod loses the mount in that same redeploy, so an orphaned
      // ConfigMap would be harmless — and would leave one per deployment that
      // ever tried the feature, each reading like live configuration.
      const namespace = await getTenantNamespace(db, tenantId);
      await deleteDeploymentSites({ core: k8s.core }, namespace, updated.name);
    }
  }

  return updated;
}

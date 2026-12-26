import { TENANT_PLACEMENT_FILTER, type TenantListFilters } from '@insula/api-contracts';
import { eq, ilike, and, or, isNull, sql, getTableColumns, type SQL, type SQLWrapper } from 'drizzle-orm';
import { likePattern, likePrefixPattern } from '../../shared/like-pattern.js';
import bcrypt from 'bcrypt';
import { tenants, users, hostingPlans, clusterNodes, regions, tenantPlacementState } from '../../db/schema.js';
import { tenantNotFound } from '../../shared/errors.js';
import { ApiError } from '../../shared/errors.js';

import { encodeListCursor, listCursorCondition, listOrderBy, listSortKeySelect, resolveListSort, withoutSortKey, type SortFields } from '../../shared/list-sort.js';
import { generateStrongPassword } from '../../shared/password.js';
import { assertNotSystem } from '../system-tenant/guards.js';
import type { Database } from '../../db/index.js';
import type { CreateTenantInput, UpdateTenantInput } from './schema.js';
import type { PaginationMeta } from '../../shared/response.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { assertNodeTakesTier } from '../nodes/tenant-hosting.js';

// At most 63 characters, the limit of a Kubernetes name and of the column:
// `tenant-` (7) + 47 + `-` + 8.
function generateNamespace(name: string): string {
  return `tenant-${name.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').slice(0, 47)}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * M5: validate that a worker pin request references a real,
 * tenant-capable node. Used by both createTenant and updateTenant to
 * match the safety already enforced by the tenant-migration
 * endpoint. Returns the value unchanged on success; throws
 * INVALID_FIELD_VALUE otherwise. null / undefined pass through
 * untouched (means "default scheduler").
 */
async function validateWorkerPin(db: Database, value: string | null | undefined): Promise<string | null | undefined> {
  if (value == null || value === '') return value;
  const [node] = await db.select().from(clusterNodes).where(eq(clusterNodes.name, value)).limit(1);
  if (!node) {
    throw new ApiError('INVALID_FIELD_VALUE', `Unknown worker node '${value}'`, 400, { field: 'node_name' });
  }
  if (!node.canHostTenantWorkloads) {
    throw new ApiError(
      'INVALID_FIELD_VALUE',
      `Node '${value}' does not host tenant workloads (canHostTenantWorkloads=false)`,
      400,
      { field: 'node_name' },
    );
  }
  return value;
}

/**
 * Reshape a raw DB tenant row into the api-contract response shape:
 * the four flat billing_* columns collapse into a nested billingAddress
 * object (or null when any component is unset, which is the case for
 * pre-rename legacy rows that hadn't filled them in).
 *
 * The private-worker shared secret stays behind: no API caller needs it, and
 * private-workers reads its column directly.
 *
 * Use at every place the service returns a tenant row to a route
 * handler. Routes serialize the result through Fastify's response
 * JSON Schema, which expects the nested shape.
 */
type TenantRow = typeof tenants.$inferSelect;
type TenantResponseShape = Omit<TenantRow, 'privateWorkerSharedSecret' | 'billingStreetAddress' | 'billingPostalAddress' | 'billingCity' | 'billingCountry'> & {
  billingAddress: { streetAddress: string; postalAddress: string; city: string; country: string } | null;
};
export function toTenantResponse<T extends TenantRow>(row: T): TenantResponseShape & Omit<T, keyof TenantRow> {
  const { billingStreetAddress, billingPostalAddress, billingCity, billingCountry, privateWorkerSharedSecret: _secret, ...rest } = row;
  const billingAddress = billingStreetAddress && billingPostalAddress && billingCity && billingCountry
    ? { streetAddress: billingStreetAddress, postalAddress: billingPostalAddress, city: billingCity, country: billingCountry }
    : null;
  return { ...rest, billingAddress } as TenantResponseShape & Omit<T, keyof TenantRow>;
}

/**
 * INTERNAL-only knobs for {@link createTenant}. Deliberately NOT part of the
 * public `CreateTenantInput` / `POST /tenants` contract — these bypass the
 * random-id + random-namespace generation and are only used by trusted
 * server-side flows (DR re-create of a deleted tenant).
 */
export interface CreateTenantInternalOptions {
  /**
   * Preserve a SPECIFIC tenant id instead of a fresh `crypto.randomUUID()`.
   * Essential for DR re-create: the per-tenant restic repo password is
   * `HKDF(key, "restic-tenant-<id>")`, and bundle paths + config-component
   * FKs are keyed on the original id — a new id would make every restored
   * artefact unreachable. Must be a valid UUID that is NOT already present.
   */
  readonly tenantIdOverride?: string;
  /**
   * Preserve the tenant's ORIGINAL kubernetes namespace instead of deriving a
   * fresh one. Required alongside {@link tenantIdOverride} for DR re-create:
   * the `config` component restores the captured `tenants` row (including
   * `kubernetes_namespace`) over the row created here, and the files/mailbox
   * executors resolve the namespace fresh from that row. If provisioning used
   * a freshly-generated namespace while config restored the original, the
   * tenant row and the provisioned namespace/PVC would permanently drift.
   */
  readonly namespaceOverride?: string;
  /**
   * Skip auto-creating the placeholder `tenant_admin` user. DR re-create sets
   * this because the `config` component restores the tenant's ORIGINAL users
   * (with their original ids). If we also created a placeholder user with the
   * tenant's primary email, the config-tables restore's INSERT of the original
   * user (different id, same email) hits `users_email_unique` and the whole
   * restore aborts. With this flag the tenant is created user-less and the
   * config restore populates the real users.
   */
  readonly skipAdminUser?: boolean;
}

/** Matches RFC-4122 UUIDs (any version). Used to guard `tenantIdOverride`. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function createTenant(
  db: Database,
  input: CreateTenantInput,
  createdBy: string,
  opts: CreateTenantInternalOptions = {},
) {
  let id: string;
  if (opts.tenantIdOverride !== undefined) {
    if (!UUID_RE.test(opts.tenantIdOverride)) {
      throw new ApiError('INVALID_TENANT_ID_OVERRIDE', `tenantIdOverride '${opts.tenantIdOverride}' is not a valid UUID`, 400);
    }
    const [existing] = await db.select({ id: tenants.id })
      .from(tenants).where(eq(tenants.id, opts.tenantIdOverride)).limit(1);
    if (existing) {
      throw new ApiError('TENANT_ID_EXISTS', `a tenant with id '${opts.tenantIdOverride}' already exists`, 409);
    }
    id = opts.tenantIdOverride;
  } else {
    id = crypto.randomUUID();
  }
  const namespace = opts.namespaceOverride ?? generateNamespace(input.name);

  // Validate worker pin early so the error surfaces before we touch
  // k8s or write the tenant row.
  await validateWorkerPin(db, input.node_name);
  // A pinned-only node takes Local-tier tenants only (nodes/tenant-hosting.ts).
  await assertNodeTakesTier(db, input.node_name, input.storage_tier ?? 'local', input.name);

  // Validate plan_id + region_id referential integrity before the
  // insert so an invalid UUID surfaces as a clean validation error
  // instead of a raw Postgres FK-violation message (which leaks
  // table/column names in the response detail). ApiErrors, so the route
  // answers 400/409: a plain Error with a code answered 500.
  const [planRow] = await db.select({ id: hostingPlans.id })
    .from(hostingPlans).where(eq(hostingPlans.id, input.plan_id)).limit(1);
  if (!planRow) {
    throw new ApiError('INVALID_PLAN_ID', `plan_id '${input.plan_id}' does not match any plan`, 400, { field: 'plan_id' });
  }
  // region_id is optional in the API contract — UI hides it and the
  // server auto-fills the platform apex region (system_settings.
  // platform_apex_region_id, falling back to the single region row
  // when only one exists).
  let resolvedRegionId: string;
  if (input.region_id) {
    const [regionRow] = await db.select({ id: regions.id })
      .from(regions).where(eq(regions.id, input.region_id)).limit(1);
    if (!regionRow) {
      throw new ApiError('INVALID_REGION_ID', `region_id '${input.region_id}' does not match any region`, 400, { field: 'region_id' });
    }
    resolvedRegionId = regionRow.id;
  } else {
    const { getSettings } = await import('../system-settings/service.js');
    const settings = await getSettings(db);
    const apex = (settings as { platformApexRegionId?: string | null }).platformApexRegionId;
    if (apex) {
      resolvedRegionId = apex;
    } else {
      // Fallback: pick the only region row, or fail if multiple exist.
      const allRegions = await db.select({ id: regions.id }).from(regions).limit(2);
      if (allRegions.length === 0) {
        throw new ApiError('NO_APEX_REGION', 'no region configured; set system_settings.platform_apex_region_id first', 409);
      }
      if (allRegions.length > 1) {
        throw new ApiError('AMBIGUOUS_REGION', 'region_id required when multiple regions exist; set system_settings.platform_apex_region_id', 400, { field: 'region_id' });
      }
      resolvedRegionId = allRegions[0]!.id;
    }
  }

  // Resolve the default timezone: explicit input wins, otherwise fall back
  // to the platform default configured in System Settings. Lazy import to
  // avoid a circular dep with system-settings/service.
  let timezone: string | null = input.timezone ?? null;
  if (!timezone) {
    try {
      const { getSettings } = await import('../system-settings/service.js');
      const settings = await getSettings(db);
      timezone = settings.timezone ?? 'UTC';
    } catch {
      timezone = 'UTC';
    }
  }

  await db.insert(tenants).values({
    id,
    regionId: resolvedRegionId,
    name: input.name,
    contactName: input.contact_name ?? null,
    primaryEmail: input.primary_email,
    secondaryEmail: input.secondary_email ?? null,
    phoneE164: input.phone_e164 ?? null,
    billingStreetAddress: input.billing_address?.street_address ?? null,
    billingPostalAddress: input.billing_address?.postal_address ?? null,
    billingCity: input.billing_address?.city ?? null,
    billingCountry: input.billing_address?.country ?? null,
    status: 'pending',
    kubernetesNamespace: namespace,
    planId: input.plan_id,
    createdBy,
    timezone,
    // M5: optional worker pin. When unset, the scheduler picks at
    // first-deploy time; admins can still re-assign later via PATCH.
    nodeName: input.node_name ?? null,
    // M7: default storage tier is 'local' (cheap, 1 replica). Admin
    // can flip to 'ha' at create or later; flipping after provisioning
    // only changes the intent — the PVC keeps its original SC until
    // a storage-migration flow moves the data (future work).
    storageTier: input.storage_tier ?? 'local',
    subscriptionExpiresAt: input.subscription_expires_at ? new Date(input.subscription_expires_at) : null,
  });

  const [created] = await db.select().from(tenants).where(eq(tenants.id, id));

  // DR re-create: skip the placeholder admin user — the config restore brings
  // back the ORIGINAL users; a placeholder with the same email would collide
  // (users_email_unique) with that restore. No password is generated.
  if (opts.skipAdminUser) {
    return { ...toTenantResponse(created), _generatedPassword: '', _clientUserId: '' };
  }

  // Auto-create tenant_admin user with generated password.
  //
  // SECURITY: pre-check that the email isn't already in use by ANY
  // user before insert. The previous `onConflictDoUpdate(target=email,
  // set: tenantId)` upsert silently re-pointed an existing user
  // (admin / support / different tenant's tenant_admin) to this new
  // tenant — an account-takeover vector when driven from
  // import-finalize where the operator picks the email. Fail closed:
  // surface a clear EMAIL_IN_USE error and roll back the just-inserted
  // tenant row so the caller can retry with a different email.
  const generatedPassword = generateStrongPassword();
  const passwordHash = await bcrypt.hash(generatedPassword, 12);
  const tenantUserId = crypto.randomUUID();

  const [existingUser] = await db.select({ id: users.id }).from(users).where(eq(users.email, input.primary_email)).limit(1);
  if (existingUser) {
    // Roll back the tenant row so caller can retry. We can't transact
    // across kubernetesNamespace generation (nondeterministic), so a
    // post-insert delete is the cleanest atomic-ish fallback.
    await db.delete(tenants).where(eq(tenants.id, id));
    // A duplicate owner email is a CLIENT fault (409), not a server error.
    // Throw an ApiError so the global handler maps it to 409 and renders an
    // <ErrorPanel> envelope, instead of the plain Error falling through to a
    // misleading 500 (the create route calls this service outside any catch).
    throw new ApiError(
      'EMAIL_IN_USE',
      `a user with email '${input.primary_email}' already exists; pick a different email`,
      409,
      {
        field: 'primary_email',
        email: input.primary_email,
        operatorError: {
          code: 'EMAIL_IN_USE',
          title: 'Email address already in use',
          detail: `The email '${input.primary_email}' already belongs to another user account, so it can't be reused as this tenant's admin login.`,
          remediation: [
            'Pick a different admin email for the tenant.',
            'If the existing account should own this tenant, remove or reassign it first under Users.',
          ],
          retryable: false,
        },
      },
      'Pick a different admin email for the tenant.',
    );
  }

  // The login belongs to a PERSON, so it carries the contact name —
  // `tenants.name` is the organisation ("Acme Corp") and reads wrong
  // as a user's full name everywhere the account is rendered (team
  // list, audit log actor, mail From). `contact_name` is optional at
  // the API layer (the admin UI marks it required; scripted callers
  // may omit it), so fall back to the organisation name rather than
  // writing an empty string into a NOT NULL column.
  await db.insert(users).values({
    id: tenantUserId,
    email: input.primary_email,
    passwordHash,
    fullName: input.contact_name ?? input.name,
    roleName: 'tenant_admin',
    panel: 'tenant',
    tenantId: id,
    status: 'active',
    emailVerifiedAt: new Date(),
  });

  return { ...toTenantResponse(created), _generatedPassword: generatedPassword, _clientUserId: tenantUserId };
}

export async function getTenantById(db: Database, id: string) {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, id));
  if (!tenant) throw tenantNotFound(id);
  return toTenantResponse(tenant);
}

/**
 * The tenant detail read (GET /tenants/:id): the tenant plus the display name
 * of the user who created it, so the page shows a person rather than an id.
 *
 * `createdByName` is the creator's full name, falling back to their email when
 * the name is blank; null when there is no such user — never recorded, created
 * by a platform process (`system`), or since deleted. The panel tells those
 * apart from `createdBy` itself.
 */
export async function getTenantDetail(db: Database, id: string) {
  const tenant = await getTenantById(db, id);
  const createdByName = await resolveUserDisplayName(db, tenant.createdBy);
  return { ...tenant, createdByName };
}

/** A user's full name, or their email when the name is blank; null when the id resolves to no user. */
export async function resolveUserDisplayName(db: Database, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [user] = await db
    .select({ fullName: users.fullName, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  const name = user.fullName?.trim();
  if (name) return name;
  const email = user.email?.trim();
  return email ? email : null;
}

/** One row per PVC returned by getTenantStoragePlacement. */
export interface TenantPvcPlacementRow {
  namespace: string;
  pvcName: string;
  volumeName: string;
  sizeBytes: number;
  /** Filesystem-level usage from kubelet stats/summary — real user-data
   *  bytes ignoring filesystem metadata + Longhorn block overhead. 0
   *  if no pod currently mounts the PVC (no kubelet to report it). */
  usedBytes: number;
  /** Longhorn Volume.status.actualSize — block-level allocation
   *  including ~230 MiB of ext4 reserved blocks on a 10 GiB volume,
   *  ~40 MiB on XFS. */
  allocatedBytes: number;
  /** Volume.status.state ("attached" | "detached" | "creating" | …). */
  state: string | null;
  /** Volume.status.robustness ("healthy" | "degraded" | "faulted" | …). */
  robustness: string | null;
  replicaNodes: string[];

  // ── Storage health surface ──
  /** Subset of Volume.status.conditions[] that the operator should
   *  care about. Each entry is a condition type with status==="True"
   *  — i.e. the abnormal/active state. Healthy steady-state volumes
   *  have nearly all conditions at False, with `Scheduled`==True
   *  being the *good* case (it just means "we found a slot for the
   *  desired replica count") so it's filtered out. */
  engineConditions: Array<{ type: string; reason: string | null; message: string | null }>;
  /** Count of replicas currently in `running` state (this is what
   *  replicaNodes already reflects — exposed as a number for symmetry). */
  replicasHealthy: number;
  /** Volume.spec.numberOfReplicas — the desired count. Diff from
   *  replicasHealthy = "still rebuilding" or "stuck pending". */
  replicasExpected: number;
  /** Volume.status.lastBackupAt — RFC3339 string from Longhorn, or
   *  null if this volume has never been backed up. */
  lastBackupAt: string | null;
  /** Filesystem type the PV was formatted with. Sourced from
   *  PV.spec.csi.volumeAttributes.fsType (Longhorn copies the
   *  StorageClass param through here). null on PVs not provisioned
   *  by Longhorn / older installs that didn't surface it. */
  fsType: string | null;
  /** Volume.status.frontend ("blockdev" when attached to a pod,
   *  empty string when detached). Distinct from `state` — frontend
   *  tells you whether a workload currently has the device open. */
  frontendState: string | null;
}

/**
 * Surface PVC node placement + health for the Storage Lifecycle card.
 * Walks the tenant's PVCs, joins each to its Longhorn Volume CR + PV,
 * then to the running replicas.
 *
 * Best-effort: a missing Longhorn CRD (dev cluster) or transient
 * API blip yields an empty replicas list rather than failing the
 * whole request — the UI shows "—" in that case.
 *
 * Performance phases(~3-6s -> <1s on first load, <50ms cached):
 *   1. All independent LISTs run via Promise.all (was sequential).
 *   2. Kubelet stats hit :10250 directly (was via apiserver-proxy).
 *   3. KubeConfig + HTTPS Agent are lifted to module-level singletons.
 *   4. 5-second TTL response cache per (tenantId).
 *   5. Skip kubelet stats entirely when all volumes are detached
 *      (no pod => no kubelet entry to read anyway).
 */

const STORAGE_PLACEMENT_TTL_MS = 5_000;
interface PlacementCacheEntry {
  at: number;
  data: { pvcs: TenantPvcPlacementRow[] };
}
const _placementCache = new Map<string, PlacementCacheEntry>();

export function invalidateStoragePlacementCache(tenantId: string): void {
  _placementCache.delete(tenantId);
}

/** Test-only: clear the placement cache so tests don't leak state. */
export function __resetStoragePlacementCacheForTests(): void {
  _placementCache.clear();
}

// Singleton initialisation: assigned all-or-nothing at the end so a
// concurrent first-call that observes a partial state can't proceed.
interface KubeletHttpsContext {
  cluster: ReturnType<import('@kubernetes/client-node').KubeConfig['getCurrentCluster']>;
  opts: { ca?: string; cert?: string; key?: string; headers?: Record<string, string> };
  /** For direct :10250 calls — node serving cert is not in the SA CA,
   *  so verification is off. Auth is the SA bearer token in headers. */
  directAgent: import('node:https').Agent;
  /** For apiserver-proxy fallback — apiserver cert IS in the SA CA,
   *  so verification stays on. Reusing the directAgent here would
   *  silently disable TLS verification on the apiserver hop too. */
  proxyAgent: import('node:https').Agent;
}

// Per-node learned state: if direct :10250 fails for a node (firewall,
// RBAC denial, TLS error), remember it for KUBELET_BAD_NODE_TTL_MS so
// we don't keep paying the 800ms direct timeout per cold call.
// Per-node (not global) so a single firewalled node doesn't disable
// the direct path for healthy nodes. Cleared on process restart or
// after the TTL — short enough that genuine recoveries are picked up.
const KUBELET_BAD_NODE_TTL_MS = 5 * 60_000; // 5 min
const _directKubeletBadNodes = new Map<string, number>();
function noteDirectKubeletFailure(node: string): void {
  _directKubeletBadNodes.set(node, Date.now());
}
function isDirectKubeletKnownBad(node: string): boolean {
  const at = _directKubeletBadNodes.get(node);
  if (!at) return false;
  if (Date.now() - at > KUBELET_BAD_NODE_TTL_MS) {
    _directKubeletBadNodes.delete(node);
    return false;
  }
  return true;
}
let _kubeletCtx: KubeletHttpsContext | null = null;
let _kubeletCtxInitPromise: Promise<KubeletHttpsContext | null> | null = null;
async function getKubeletHttpsContext(): Promise<KubeletHttpsContext | null> {
  if (_kubeletCtx) return _kubeletCtx;
  if (_kubeletCtxInitPromise) return _kubeletCtxInitPromise;
  _kubeletCtxInitPromise = (async () => {
    const k8sNode = await import('@kubernetes/client-node');
    const https = await import('node:https');
    const kc = new k8sNode.KubeConfig();
    try { kc.loadFromCluster(); } catch { return null; }
    const opts = {} as { ca?: string; cert?: string; key?: string; headers?: Record<string, string> };
    await kc.applyToHTTPSOptions(opts);
    const cluster = kc.getCurrentCluster();
    if (!cluster) return null;
    const directAgent = new https.Agent({
      keepAlive: true, keepAliveMsecs: 15_000,
      maxSockets: 32, maxFreeSockets: 8,
      rejectUnauthorized: false,
    });
    const proxyAgent = new https.Agent({
      keepAlive: true, keepAliveMsecs: 15_000,
      maxSockets: 32, maxFreeSockets: 8,
      // Default rejectUnauthorized: true. CA from applyToHTTPSOptions
      // covers the apiserver, so verification works on this path.
    });
    _kubeletCtx = { cluster, opts, directAgent, proxyAgent };
    return _kubeletCtx;
  })();
  const ctx = await _kubeletCtxInitPromise;
  _kubeletCtxInitPromise = null;
  return ctx;
}

export async function getTenantStoragePlacement(
  db: Database,
  id: string,
  k8s: K8sClients,
): Promise<{ pvcs: TenantPvcPlacementRow[] }> {
  const cached = _placementCache.get(id);
  if (cached && Date.now() - cached.at < STORAGE_PLACEMENT_TTL_MS) {
    return cached.data;
  }

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, id));
  if (!tenant) throw tenantNotFound(id);
  if (!tenant.kubernetesNamespace) {
    return { pvcs: [] };
  }

  const namespace = tenant.kubernetesNamespace;

  // ── Phase 1: kick off all independent LISTs in parallel ──
  // Each piece is best-effort — a transient blip on one path yields a
  // partial result rather than failing the whole call.
  interface PvcItem { metadata?: { name?: string }; spec?: { volumeName?: string } }
  interface LhReplica { spec?: { volumeName?: string; nodeID?: string }; status?: { currentState?: string } }
  interface LhVolumeCondition { type?: string; status?: string; reason?: string; message?: string }
  interface LhVolume {
    metadata?: { name?: string };
    spec?: { size?: string; numberOfReplicas?: number; frontend?: string };
    status?: {
      state?: string; robustness?: string; actualSize?: string | number;
      lastBackupAt?: string; frontend?: string; conditions?: LhVolumeCondition[];
    };
  }
  interface PvItem {
    metadata?: { name?: string };
    spec?: { csi?: { volumeAttributes?: Record<string, string> } };
  }
  interface PodItem { spec?: { nodeName?: string } }

  const [pvcsResp, repsResp, volsResp, pvList, podsResp] = await Promise.all([
    k8s.core.listNamespacedPersistentVolumeClaim({ namespace })
      .catch(() => ({ items: [] as PvcItem[] })) as Promise<{ items?: PvcItem[] }>,
    (k8s.custom.listNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'replicas',
    } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0])
      .catch(() => ({ items: [] }))) as Promise<{ items?: LhReplica[] }>,
    (k8s.custom.listNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'volumes',
    } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0])
      .catch(() => ({ items: [] }))) as Promise<{ items?: LhVolume[] }>,
    ((k8s.core as unknown as { listPersistentVolume: () => Promise<{ items?: PvItem[] }> })
      .listPersistentVolume()
      .catch(() => ({ items: [] as PvItem[] }))),
    k8s.core.listNamespacedPod({ namespace })
      .catch(() => ({ items: [] as PodItem[] })) as Promise<{ items?: PodItem[] }>,
  ]);

  // Replicas → nodes-by-volume index
  const replicaNodesByVolume = new Map<string, string[]>();
  for (const r of repsResp.items ?? []) {
    if (r.status?.currentState !== 'running') continue;
    const v = r.spec?.volumeName;
    const n = r.spec?.nodeID;
    if (!v || !n) continue;
    const arr = replicaNodesByVolume.get(v) ?? [];
    arr.push(n);
    replicaNodesByVolume.set(v, arr);
  }

  // Volumes → metadata index
  interface VolumeMeta {
    state: string | null;
    robustness: string | null;
    sizeBytes: number;
    allocatedBytes: number;
    numberOfReplicas: number;
    lastBackupAt: string | null;
    frontendState: string | null;
    engineConditions: Array<{ type: string; reason: string | null; message: string | null }>;
  }
  const volumeIndex = new Map<string, VolumeMeta>((volsResp.items ?? []).map((v) => {
    const conds = (v.status?.conditions ?? [])
      .filter((c) => c.status === 'True' && c.type && c.type !== 'Scheduled')
      .map((c) => ({ type: c.type as string, reason: c.reason ?? null, message: c.message ?? null }));
    return [
      v.metadata?.name ?? '',
      {
        state: v.status?.state ?? null,
        robustness: v.status?.robustness ?? null,
        sizeBytes: Number(v.spec?.size ?? '0') || 0,
        allocatedBytes: Number(v.status?.actualSize ?? '0') || 0,
        numberOfReplicas: Number(v.spec?.numberOfReplicas ?? 1) || 1,
        lastBackupAt: v.status?.lastBackupAt ?? null,
        frontendState: v.status?.frontend ?? null,
        engineConditions: conds,
      },
    ];
  }));

  // PV → fsType index
  const fsTypeByPvName = new Map<string, string>();
  for (const pv of pvList.items ?? []) {
    const n = pv.metadata?.name;
    const fs = pv.spec?.csi?.volumeAttributes?.fsType;
    if (n && fs) fsTypeByPvName.set(n, fs);
  }

  // ── Phase 5: skip kubelet stats when no Longhorn volume reports as
  // attached. Detached volumes never appear in any pod's volume[]
  // entries, so kubelet stats yield nothing. Skipping saves
  // ~600-1500ms for archived/idle tenants.
  //
  // Caveat: if the Longhorn volumes LIST itself failed (volumeIndex
  // empty), we conservatively skip — and `usedBytes` stays 0 even
  // for attached volumes until Longhorn is back. The placement table
  // still renders all other fields; this is degraded mode, not a
  // correctness bug.
  const anyAttached = (pvcsResp.items ?? []).some((pvc) => {
    const meta = volumeIndex.get(pvc.spec?.volumeName ?? '');
    return meta?.state === 'attached' || meta?.frontendState === 'blockdev';
  });

  // ── Phases 2+3: kubelet stats via direct :10250 with cached
  // KubeConfig + persistent keep-alive Agent ──
  const usedBytesByPvc = new Map<string, number>();
  if (anyAttached) {
    try {
      const nodeNames = new Set<string>();
      for (const p of (podsResp.items ?? [])) {
        const n = p.spec?.nodeName;
        if (n) nodeNames.add(n);
      }
      if (nodeNames.size > 0) {
        // Resolve node InternalIPs (kubelet on :10250 listens on the
        // node's pod-network IP, not on the apiserver hostname).
        const nodesResp = await (k8s.core as unknown as {
          listNode: () => Promise<{ items?: Array<{
            metadata?: { name?: string };
            status?: { addresses?: Array<{ type?: string; address?: string }> };
          }> }>;
        }).listNode().catch(() => ({ items: [] }));
        const ipByNode = new Map<string, string>();
        for (const n of nodesResp.items ?? []) {
          const name = n.metadata?.name;
          const ip = (n.status?.addresses ?? []).find((a) => a.type === 'InternalIP')?.address;
          if (name && ip) ipByNode.set(name, ip);
        }

        const ctx = await getKubeletHttpsContext();
        if (ctx) {
          const https = await import('node:https');
          interface KubeletVolume { name?: string; usedBytes?: number; pvcRef?: { name?: string; namespace?: string } }
          interface KubeletPod { volume?: KubeletVolume[] }
          interface KubeletSummary { pods?: KubeletPod[] }

          const fetchDirect = (node: string, host: string, port = 10250): Promise<KubeletSummary | null> => new Promise((resolve) => {
            const req = https.request({
              method: 'GET',
              host,
              port,
              path: '/stats/summary',
              ca: ctx.opts.ca,
              cert: ctx.opts.cert,
              key: ctx.opts.key,
              headers: ctx.opts.headers ?? {},
              agent: ctx.directAgent,
              // Short timeout — if the node's :10250 isn't reachable
              // (firewall, RBAC) we want to fall back to apiserver-
              // proxy fast, not pay 4s every cold load.
              timeout: 800,
            }, (res) => {
              if (res.statusCode !== 200) {
                // Any non-200 (401/403 RBAC denial, 5xx kubelet hiccup)
                // is treated as "direct path doesn't work for this node
                // right now". Skip direct for this node for KUBELET_BAD_
                // NODE_TTL_MS.
                noteDirectKubeletFailure(node);
                res.resume();
                resolve(null);
                return;
              }
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => { data += chunk; });
              res.on('end', () => {
                try { resolve(JSON.parse(data) as KubeletSummary); }
                catch { resolve(null); }
              });
            });
            req.on('error', () => { noteDirectKubeletFailure(node); resolve(null); });
            req.on('timeout', () => { noteDirectKubeletFailure(node); req.destroy(); resolve(null); });
            req.end();
          });

          // Apiserver-proxy fallback for nodes whose :10250 isn't
          // reachable from platform-api (some restricted networks).
          const fetchProxy = (node: string): Promise<KubeletSummary | null> => new Promise((resolve) => {
            const u = new URL(`${ctx.cluster?.server}/api/v1/nodes/${encodeURIComponent(node)}/proxy/stats/summary`);
            const req = https.request({
              method: 'GET',
              host: u.hostname,
              port: u.port || 443,
              path: u.pathname,
              ca: ctx.opts.ca,
              cert: ctx.opts.cert,
              key: ctx.opts.key,
              headers: ctx.opts.headers ?? {},
              agent: ctx.proxyAgent,
              timeout: 6_000,
            }, (res) => {
              if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => { data += chunk; });
              res.on('end', () => {
                try { resolve(JSON.parse(data) as KubeletSummary); }
                catch { resolve(null); }
              });
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.end();
          });

          const summaries = await Promise.all(Array.from(nodeNames).map(async (node) => {
            const ip = ipByNode.get(node);
            // Skip direct path for nodes we've recently seen fail —
            // saves 800ms per cold call per known-bad node.
            if (ip && !isDirectKubeletKnownBad(node)) {
              const direct = await fetchDirect(node, ip);
              if (direct) return direct;
            }
            return fetchProxy(node);
          }));

          for (const summary of summaries) {
            if (!summary) continue;
            for (const p of summary.pods ?? []) {
              for (const v of p.volume ?? []) {
                if (v.pvcRef?.namespace === namespace && v.pvcRef.name && typeof v.usedBytes === 'number') {
                  usedBytesByPvc.set(v.pvcRef.name, v.usedBytes);
                }
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn('[tenants/storage-placement] kubelet stats failed:', (err as Error).message);
    }
  }

  const pvcs: TenantPvcPlacementRow[] = [];
  for (const pvc of (pvcsResp.items ?? [])) {
    const pvcName = pvc.metadata?.name ?? '';
    const volumeName = pvc.spec?.volumeName ?? '';
    if (!volumeName) continue;
    const meta = volumeIndex.get(volumeName);
    const replicaNodes = (replicaNodesByVolume.get(volumeName) ?? []).slice().sort();
    pvcs.push({
      namespace,
      pvcName,
      volumeName,
      sizeBytes: meta?.sizeBytes ?? 0,
      usedBytes: usedBytesByPvc.get(pvcName) ?? 0,
      allocatedBytes: meta?.allocatedBytes ?? 0,
      state: meta?.state ?? null,
      robustness: meta?.robustness ?? null,
      replicaNodes,
      engineConditions: meta?.engineConditions ?? [],
      replicasHealthy: replicaNodes.length,
      replicasExpected: meta?.numberOfReplicas ?? 1,
      lastBackupAt: meta?.lastBackupAt ?? null,
      fsType: fsTypeByPvName.get(volumeName) ?? null,
      frontendState: meta?.frontendState ?? null,
    });
  }

  // ── Phase 4: cache for STORAGE_PLACEMENT_TTL_MS ──
  const result = { pvcs };
  _placementCache.set(id, { at: Date.now(), data: result });
  return result;
}

async function getPlanStorageGi(db: Database, planId: string): Promise<number> {
  const [plan] = await db.select({ storageLimit: hostingPlans.storageLimit })
    .from(hostingPlans).where(eq(hostingPlans.id, planId));
  return Number(plan?.storageLimit ?? 10);
}

/**
 * Resolve the pre-archive snapshot retention from storage-lifecycle
 * settings (defaults to 90d). Used when a PATCH status:archived omits
 * archive_retention_days. Best-effort: a settings load failure falls
 * back to 90 rather than blocking the archive — operators can still
 * re-take a manual snapshot if needed.
 */
async function loadPreArchiveRetentionDays(db: Database): Promise<number> {
  try {
    const { loadStorageLifecycleSettings } = await import('../storage-lifecycle/settings.js');
    const s = await loadStorageLifecycleSettings(db);
    return s.retentionPreArchiveDays;
  } catch (err) {
    console.warn('[tenants] loadPreArchiveRetentionDays failed, defaulting to 90d:', err instanceof Error ? err.message : String(err));
    return 90;
  }
}

/** One admin tenant-list row: the tenant plus its hosting plan's name. */
export type TenantListRow = typeof tenants.$inferSelect & { readonly planName: string | null };

/** Placement words the search box understands, as the Placement column shows them. */
export const PLACEMENT_SEARCH_WORDS = { unpinned: 'auto', misplaced: 'misplaced' } as const;

/**
 * What the admin tenant list's search matches: the tenant's name and contact
 * email, its plan's name, and its placement as the Placement column shows it.
 *
 * A node is found by its alias, its Kubernetes name or its hostname — the
 * column shows the alias, and an operator types what they read. A name is
 * matched on its first label (`node-2` of `node-2.cluster.<apex>`) or from its
 * start, never inside the domain after it: the nodes of a cluster share that
 * domain, so a term from it (the operator's own brand) matched the node of
 * every pinned tenant and listed them all. A misplaced tenant is also found
 * by the node it is actually on, which the column shows in red above its
 * primary, and an Auto tenant by the node it runs on, which the column shows
 * as `auto (<node>)`. `auto` finds the tenants with no node pin and `misplaced`
 * the ones off their primary node, the two words the column shows in place of
 * a node.
 *
 * The caller's query must LEFT JOIN hosting_plans (the plan name is matched
 * on the joined row).
 */
export function tenantSearchCondition(term: string): SQL {
  const trimmed = term.trim();
  const pattern = likePattern(trimmed);
  const prefix = likePrefixPattern(trimmed);
  const word = trimmed.toLowerCase();
  // A node named by its IPv4 address has no shared domain to skip: matched anywhere.
  const nodeNameMatches = (node: SQLWrapper): SQL =>
    sql`(split_part(${node}, '.', 1) ILIKE ${pattern} OR ${node} ILIKE ${prefix}
         OR (${node} ~ '^[0-9]+([.][0-9]+){3}$' AND ${node} ILIKE ${pattern}))`;
  const hostname = sql`cn.labels->>'kubernetes.io/hostname'`;
  // Both names a node goes by, for every node whose alias, name or hostname
  // matches: tenants.node_name holds the Kubernetes name, while placement
  // observations may carry either.
  const matchingNodes = sql`
    SELECT v.node FROM ${clusterNodes} cn,
      LATERAL (VALUES (cn.name), (${hostname})) AS v(node)
     WHERE v.node IS NOT NULL
       AND (cn.display_name ILIKE ${pattern} OR ${nodeNameMatches(sql`cn.name`)}
            OR ${nodeNameMatches(hostname)})`;
  const clauses: SQL[] = [
    ilike(tenants.name, pattern),
    ilike(tenants.primaryEmail, pattern),
    ilike(hostingPlans.name, pattern),
    nodeNameMatches(tenants.nodeName),
    sql`${tenants.nodeName} IN (${matchingNodes})`, // allow-array-binding: matchingNodes is a SQL subquery, not an array
    sql`EXISTS (
      SELECT 1 FROM ${tenantPlacementState} tps, unnest(tps.actual_nodes) AS an(node)
       WHERE tps.tenant_id = ${tenants.id} AND (tps.status = 'misplaced' OR ${tenants.nodeName} IS NULL)
         AND (${nodeNameMatches(sql`an.node`)} OR an.node IN (${matchingNodes})))`, // allow-array-binding: a SQL subquery, not an array
  ];
  if (word === PLACEMENT_SEARCH_WORDS.unpinned) clauses.push(isNull(tenants.nodeName));
  if (word === PLACEMENT_SEARCH_WORDS.misplaced) {
    clauses.push(sql`EXISTS (SELECT 1 FROM ${tenantPlacementState} tps WHERE tps.tenant_id = ${tenants.id} AND tps.status = 'misplaced')`);
  }
  return or(...clauses) as SQL;
}

/**
 * The admin Tenants list's "Filter by", as SQL — every given filter must match.
 *
 * Placement matches what the Placement column shows: `auto` the tenants with
 * no pin, `misplaced` the ones off where they belong, and a node the tenants
 * pinned to it or, while off their own node, running on it (the red name the
 * column shows). Active placement is where tenants are now, whatever their pin:
 * a node's tenants by the placement reconciler's last look, so it finds the
 * Auto tenants on the node too, and not the ones pinned there but running
 * elsewhere. A node is matched by its Kubernetes name or hostname, as placement
 * observations carry either.
 */
export function tenantFilterConditions(filters: TenantListFilters): SQL[] {
  // Both names a node goes by: placement observations carry either.
  const namesOf = (node: string): SQL => sql`
    SELECT v.node FROM ${clusterNodes} cn,
      LATERAL (VALUES (cn.name), (cn.labels->>'kubernetes.io/hostname')) AS v(node)
     WHERE cn.name = ${node} AND v.node IS NOT NULL`;
  const actuallyOn = (node: string, onlyMisplaced: boolean): SQL => sql`EXISTS (
    SELECT 1 FROM ${tenantPlacementState} tps, unnest(tps.actual_nodes) AS an(node)
     WHERE tps.tenant_id = ${tenants.id}${onlyMisplaced ? sql` AND tps.status = 'misplaced'` : sql``}
       AND (an.node = ${node} OR an.node IN (${namesOf(node)})))`; // allow-array-binding: namesOf is a SQL subquery, not an array
  const out: SQL[] = [];
  if (filters.status) out.push(eq(tenants.status, filters.status));
  if (filters.tier) out.push(eq(tenants.storageTier, filters.tier));
  if (filters.plan) out.push(eq(tenants.planId, filters.plan));
  const placement = filters.placement;
  if (placement === TENANT_PLACEMENT_FILTER.auto) {
    out.push(isNull(tenants.nodeName));
  } else if (placement === TENANT_PLACEMENT_FILTER.misplaced) {
    out.push(sql`EXISTS (SELECT 1 FROM ${tenantPlacementState} tps WHERE tps.tenant_id = ${tenants.id} AND tps.status = 'misplaced')`);
  } else if (placement) {
    out.push(or(eq(tenants.nodeName, placement), actuallyOn(placement, true)) as SQL);
  }
  if (filters.activePlacement) out.push(actuallyOn(filters.activePlacement, false));
  return out;
}

/**
 * Columns the admin Tenants list can be sorted by on the server. CPU, memory,
 * storage and placement are live readings the database does not hold — the
 * panel sorts those over the whole list it loads instead.
 */
export const TENANT_SORT_FIELDS: SortFields = {
  name: { expr: tenants.name, kind: 'text' },
  status: { expr: tenants.status, kind: 'text' },
  storageTier: { expr: tenants.storageTier, kind: 'text' },
  planName: { expr: hostingPlans.name, kind: 'text' },
  subscriptionExpiresAt: { expr: tenants.subscriptionExpiresAt, kind: 'timestamp' },
  createdAt: { expr: tenants.createdAt, kind: 'timestamp' },
};

export async function listTenants(
  db: Database,
  params: { limit: number; cursor?: string; sortParam?: string; search?: string; filters?: TenantListFilters },
): Promise<{ data: TenantListRow[]; pagination: PaginationMeta }> {
  const { limit, cursor, search } = params;
  const sort = resolveListSort(params.sortParam, TENANT_SORT_FIELDS, { field: 'createdAt', direction: 'desc' });

  const conditions: SQL[] = [];
  if (search && search.trim() !== '') {
    conditions.push(tenantSearchCondition(search));
  }
  conditions.push(...tenantFilterConditions(params.filters ?? {}));
  // The total counts the searched set; the cursor only narrows the page.
  const filterWhere = conditions.length > 0 ? and(...conditions) : undefined;
  const after = listCursorCondition(cursor, 'tenant', sort, TENANT_SORT_FIELDS, tenants.id);
  const where = after ? and(...conditions, after) : filterWhere;

  // The plan NAME rides along for the list's Plan column — joined here rather
  // than looked up per row by the panel. LEFT join: a tenant whose plan row is
  // gone still lists, with a null name.
  const rows = await db
    .select({ ...getTableColumns(tenants), planName: hostingPlans.name, sortKey: listSortKeySelect(sort, TENANT_SORT_FIELDS) })
    .from(tenants)
    .leftJoin(hostingPlans, eq(hostingPlans.id, tenants.planId))
    .where(where)
    .orderBy(...listOrderBy(sort, TENANT_SORT_FIELDS, tenants.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore && page.length > 0
    ? encodeListCursor('tenant', sort, page[page.length - 1])
    : null;
  const data = withoutSortKey(page);

  // Joined like the rows: the search matches the plan's name.
  const [countResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(tenants)
    .leftJoin(hostingPlans, eq(hostingPlans.id, tenants.planId))
    .where(filterWhere);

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

/** An IANA name ("UTC", "Europe/Berlin", "America/Argentina/Buenos_Aires"), not an offset. */
const IANA_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

/**
 * The tenant's workloads get it as TZ, which takes an IANA name: one the
 * runtime does not know, or an offset such as "+01:00", is refused.
 */
function assertTimeZone(timeZone: string): void {
  let known = IANA_ZONE_RE.test(timeZone);
  if (known) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
    } catch {
      known = false;
    }
  }
  if (!known) {
    throw new ApiError('INVALID_FIELD_VALUE', `Unknown time zone '${timeZone}': use an IANA name such as Europe/Berlin`, 400, { field: 'timezone' });
  }
}

export async function updateTenant(
  db: Database,
  id: string,
  input: UpdateTenantInput,
  opts: {
    triggeredByUserId?: string | null;
    k8sTenants?: K8sClients;
    /** The operator's "Notify tenant" checkbox, unticked. */
    suppressTenantNotification?: boolean;
  } = {},
) {
  const existing = await getTenantById(db, id); // throws if not found

  // SYSTEM tenant protection (ADR-040). Block ANY status transition
  // away from 'active' (the only valid SYSTEM state) AND any attempt
  // to set subscription_expires_at — the latter would otherwise let
  // the auto-suspend cron pick up SYSTEM after the expiry date,
  // bypassing the status-change guard. Other edits (name, contact,
  // overrides like max_mailboxes_override) remain allowed so admins
  // can adjust the SYSTEM tenant's mailbox ceiling.
  //
  // The catch-all `input.status !== 'active'` is deliberately broad —
  // it covers `suspended`, `archived`, `pending`, and any future
  // status enum value added to tenantStatusEnum. The system-tenant-
  // guard lifecycle hook only handles `suspended`/`archived`/`deleted`
  // transitions, so this guard is the only thing protecting SYSTEM
  // from a `status: 'pending'` PATCH that would otherwise stick.
  if (existing.isSystem) {
    if (input.status !== undefined && input.status !== 'active') {
      assertNotSystem(existing, 'change status of');
    }
    if (input.subscription_expires_at !== undefined && input.subscription_expires_at !== null) {
      assertNotSystem(existing, 'set subscription expiry on');
    }
  }

  // Storage policy:
  //   • shrink (target < current MiB) → reject with STORAGE_RESIZE_REQUIRED.
  //     Operator must call POST /storage/resize explicitly so the
  //     destructive flow (snapshot+recreate+restore) is opt-in.
  //   • grow  (target > current MiB) → accepted; we auto-trigger the
  //     storage-lifecycle online-grow orchestrator AFTER the DB write
  //     and surface the operation id so the UI can poll progress.
  //
  // Comparison is done in MiB (not GiB) so decimal-GiB overrides
  // (e.g. "2.44" for a 2500 MiB resize) don't silently round to the
  // plan's integer-GiB value and let a shrink slip through.
  const newOverride = input.storage_limit_override;
  const newPlanId = input.plan_id;
  let pendingGrowMib: number | null = null;
  let pendingShrinkMib: number | null = null;
  if (newOverride !== undefined || (newPlanId !== undefined && newPlanId !== existing.planId)) {
    const toMib = (gi: number) => Math.round(gi * 1024);
    const currentMib = existing.storageLimitOverride != null
      ? toMib(Number(existing.storageLimitOverride))
      : toMib(await getPlanStorageGi(db, existing.planId));

    let targetMib: number;
    if (newOverride === null) {
      // Override cleared — inherit from (possibly new) plan.
      const effectivePlanId = newPlanId ?? existing.planId;
      targetMib = toMib(await getPlanStorageGi(db, effectivePlanId));
    } else if (newOverride !== undefined) {
      targetMib = toMib(Number(newOverride));
    } else {
      // plan_id changed, override unchanged.
      targetMib = existing.storageLimitOverride != null
        ? toMib(Number(existing.storageLimitOverride))
        : toMib(await getPlanStorageGi(db, newPlanId!));
    }

    if (targetMib < currentMib) {
      // Shrink is destructive (snapshot → recreate PVC → restore).
      // Default-safe: reject unless caller explicitly opts in via
      // confirm_destructive_shrink:true. The orchestrator (resizeTenant
      // → resizeDestructive) runs its own pre-check that current
      // usedBytes × 1.1 buffer fits in target — if it doesn't, the
      // dispatch below throws RESIZE_UNSAFE before any data is touched.
      if (input.confirm_destructive_shrink !== true) {
        const { ApiError } = await import('../../shared/errors.js');
        throw new ApiError(
          'STORAGE_RESIZE_REQUIRED',
          `Shrinking storage from ${currentMib} MiB to ${targetMib} MiB is destructive and requires confirmation`,
          409,
          {
            currentMib,
            targetMib,
            currentGi: Math.round(currentMib / 102.4) / 10,
            targetGi: Math.round(targetMib / 102.4) / 10,
            remediation: 'Re-send the PATCH with confirm_destructive_shrink:true. The UI plan-edit modal handles this with a confirmation step.',
          },
        );
      }
      // Pre-flight dryrun BEFORE writing the new override to DB. The
      // grow path can write-then-dispatch because grow is idempotent
      // and a stale override is benign. Shrink is destructive and a
      // RESIZE_UNSAFE rejection from the orchestrator AFTER a DB write
      // leaves the override at the new (smaller) value while the PVC
      // stays at the old size — subsequent PATCHes would mis-classify
      // grow vs shrink. Run the dryrun here so we throw the
      // RESIZE_UNSAFE envelope before mutating anything.
      try {
        const { resolveSnapshotStoreForClass } = await import('../storage-lifecycle/snapshot-store.js');
        const { resizeDryRunMib } = await import('../storage-lifecycle/service.js');
        const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
        const k8s = opts.k8sTenants ?? createK8sClients(process.env.KUBECONFIG_PATH);
        const platformNamespace = process.env.PLATFORM_NAMESPACE ?? 'platform';
        // Resolve the per-class tenant_snapshot store (an assigned S3/CIFS
        // target, staged through an emptyDir scratch — baseline-PodSecurity
        // compatible) rather than the legacy LocalHostPathStore. This ALSO
        // validates a target is assigned and throws NO_SNAPSHOT_TARGET HERE,
        // before the override is written and before the namespace is quiesced:
        // a destructive shrink whose pre-resize snapshot has nowhere
        // baseline-safe to write must fail fast, not hang at "snapshotting"
        // until the Job's activeDeadline (the tenant ns forbids the hostPath
        // volume the legacy store mounts).
        const bundle = await resolveSnapshotStoreForClass(
          db,
          process.env as Record<string, unknown>,
          'tenant_snapshot',
          { k8sCtx: { k8s, namespace: platformNamespace } },
        );
        const dry = await resizeDryRunMib({ db, k8s, store: bundle.store, platformNamespace }, id, targetMib);
        if (!dry.willFit) {
          const { ApiError } = await import('../../shared/errors.js');
          throw new ApiError('RESIZE_UNSAFE', dry.rejectReason ?? 'Shrink target too small for current usage', 400, { dryRun: dry });
        }
      } catch (err) {
        if (err instanceof ApiError) throw err;
        // resolveSnapshotStore / k8s import failure: fall through to
        // dispatch path which will surface the same error to the operator.
        console.warn('[tenants.updateTenant] shrink pre-flight dryrun failed:', err instanceof Error ? err.message : String(err));
      }
      pendingShrinkMib = targetMib;
    } else if (targetMib > currentMib) {
      // Mark intent — resize call happens AFTER the DB write below so
      // the persisted override matches what we ask the orchestrator
      // to grow to.
      pendingGrowMib = targetMib;
    }
  }

  // The valid exits from archived are:
  //   archived → suspended | active   a restore (restoreArchivedTenant). Both
  //                                   end SUSPENDED (an operator decision):
  //                                   the tenant is reactivated after, on
  //                                   purpose. `active` stays accepted for the
  //                                   callers that send it.
  //   archived → deleted              DELETE /tenants/:id, hard cascade
  if (
    input.status !== undefined
    && existing.status === 'archived'
    && input.status !== 'archived'
    && input.status !== 'active'
    && input.status !== 'suspended'
  ) {
    throw new ApiError(
      'INVALID_LIFECYCLE_TRANSITION',
      `Cannot transition archived tenant to '${input.status}' — only 'suspended' or 'active' (restore) or 'archived' (no-op) are valid`,
      409,
      { from: 'archived', to: input.status },
      'Restore the tenant (PATCH status: suspended); it comes back suspended',
    );
  }

  // Detect status transitions that hand control over to a
  // storage-lifecycle orchestrator. Those orchestrators read
  // tenant.status to decide what to do (archive: must be non-archived;
  // restore-from-archive: must be archived; suspend: must be
  // non-suspended; resume: must be suspended) and then write the new
  // status themselves at the right point — so we MUST NOT pre-write
  // the new status here.
  const statusOwnedByLifecycle = (
    (input.status === 'archived' && existing.status !== 'archived')
    || ((input.status === 'active' || input.status === 'suspended') && existing.status === 'archived')
    || (input.status === 'suspended' && existing.status !== 'suspended')
    || (input.status === 'active' && existing.status === 'suspended')
  );

  const updateValues: Record<string, unknown> = {};
  if (input.name !== undefined) updateValues.name = input.name;
  // The contract has always accepted these four; they were dropped here, so
  // a PATCH answered 200 and changed nothing.
  if (input.contact_name !== undefined) updateValues.contactName = input.contact_name;
  if (input.primary_email !== undefined) updateValues.primaryEmail = input.primary_email;
  if (input.secondary_email !== undefined) updateValues.secondaryEmail = input.secondary_email;
  if (input.phone_e164 !== undefined) updateValues.phoneE164 = input.phone_e164;
  if (input.billing_address !== undefined) {
    updateValues.billingStreetAddress = input.billing_address.street_address;
    updateValues.billingPostalAddress = input.billing_address.postal_address;
    updateValues.billingCity = input.billing_address.city;
    updateValues.billingCountry = input.billing_address.country;
  }
  if (input.timezone !== undefined) {
    if (input.timezone !== null) assertTimeZone(input.timezone);
    updateValues.timezone = input.timezone;
  }
  if (input.status !== undefined && !statusOwnedByLifecycle) updateValues.status = input.status;
  if (input.plan_id !== undefined) updateValues.planId = input.plan_id;
  if (input.subscription_expires_at !== undefined) {
    updateValues.subscriptionExpiresAt = input.subscription_expires_at
      ? new Date(input.subscription_expires_at)
      : null;
  }
  // ADR-062 tier overrides. There is no cores override any more — CPU is the
  // share and the ceiling.
  if (input.cpu_tier_override !== undefined) updateValues.cpuTierOverride = input.cpu_tier_override;
  if (input.cpu_burst_cores_override !== undefined) {
    updateValues.cpuBurstCoresOverride = input.cpu_burst_cores_override === null
      ? null
      : String(input.cpu_burst_cores_override);
  }
  if (input.memory_limit_override !== undefined) updateValues.memoryLimitOverride = input.memory_limit_override === null ? null : String(input.memory_limit_override);
  if (input.storage_limit_override !== undefined) updateValues.storageLimitOverride = input.storage_limit_override === null ? null : String(input.storage_limit_override);
  // Integer GB — no String() wrap (mirrors max_mailboxes_override). No k8s
  // ResourceQuota sync: bandwidth is not a k8s quota dimension.
  if (input.bandwidth_limit_override !== undefined) updateValues.bandwidthLimitOverride = input.bandwidth_limit_override;
  if (input.max_sub_users_override !== undefined) updateValues.maxSubUsersOverride = input.max_sub_users_override;
  if (input.max_mailboxes_override !== undefined) updateValues.maxMailboxesOverride = input.max_mailboxes_override;
  if (input.max_applications_override !== undefined) updateValues.maxApplicationsOverride = input.max_applications_override;
  if (input.max_mailbox_size_mb_override !== undefined) updateValues.maxMailboxSizeMbOverride = input.max_mailbox_size_mb_override;
  if (input.monthly_price_override !== undefined) updateValues.monthlyPriceOverride = input.monthly_price_override === null ? null : String(input.monthly_price_override);
  if (input.email_send_rate_limit !== undefined) updateValues.emailSendRateLimit = input.email_send_rate_limit;
  if (input.email_send_rate_limit_daily !== undefined) updateValues.emailSendRateLimitDaily = input.email_send_rate_limit_daily;
  if (input.email_outbound_suspended !== undefined) updateValues.emailOutboundSuspended = input.email_outbound_suspended;
  // Phase A.1 of backup UI consolidation: per-tenant include override.
  // null = inherit plan default; true/false = explicit override.
  if (input.include_in_scheduled_bundles_override !== undefined) {
    updateValues.includeInScheduledBundlesOverride = input.include_in_scheduled_bundles_override;
  }
  // ADR-036 custom-container per-tenant override (migration 0078).
  // null = inherit plan default; true/false = explicit override.
  if (input.allow_custom_containers_override !== undefined) {
    updateValues.allowCustomContainersOverride = input.allow_custom_containers_override;
  }
  // M5: re-pin a tenant to a different worker. M3 plumbing makes the
  // next deploy apply the pin; existing pods keep running on their
  // current node until a migration (M6) or scheduler-triggered
  // eviction moves them.
  if (input.node_name !== undefined) {
    await validateWorkerPin(db, input.node_name);
    updateValues.nodeName = input.node_name;
  }
  // Storage tier flip is LIVE — pre-write the new tier here so the DB
  // stays the durable record even if the cluster sync below has a
  // transient hiccup. applyTenantTier still needs to know the OLD tier
  // to skip work on a no-op flip; we capture it BEFORE adding tier to
  // updateValues. A previous version let applyTenantTier own the write,
  // but its early TENANT_NOT_PROVISIONED throw on a partial-state row
  // got swallowed and the operator's intent was silently lost.
  const tierChange: 'local' | 'ha' | undefined = input.storage_tier as 'local' | 'ha' | undefined;
  let previousTier: 'local' | 'ha' = 'local';
  if (tierChange !== undefined) {
    const [row] = await db.select({ storageTier: tenants.storageTier })
      .from(tenants).where(eq(tenants.id, id)).limit(1);
    previousTier = ((row?.storageTier ?? 'local') as 'local' | 'ha');
    // Cluster-shape gate: only check on a real local→ha flip (no-op
    // and ha→local are always safe). Same helper the create path uses
    // so the rule lives in one place.
    if (tierChange === 'ha' && previousTier !== 'ha') {
      const { assertHaTierFeasible } = await import('./capacity-preflight.js');
      await assertHaTierFeasible(db);
    }
    updateValues.storageTier = tierChange;
  }

  // A pinned-only node takes Local-tier tenants only (nodes/tenant-hosting.ts):
  // check the pair as it will be — a move onto the node, or a flip to HA there.
  if (input.node_name !== undefined || tierChange !== undefined) {
    await assertNodeTakesTier(
      db,
      input.node_name !== undefined ? input.node_name : existing.nodeName,
      tierChange ?? existing.storageTier,
      existing.name,
    );
  }

  // Auto (a pin taken off): the cluster too — the volume loses its node tag and
  // the pods stay with the data (tenant-migration/unpin.ts). Writing only the
  // row left the Deployments and the volume held to the old node. Before the
  // row, as `unpinTenant` does: a failure leaves the tenant pinned, and a retry
  // does the whole job. Never under a storage operation, which owns the
  // tenant's workloads and volume.
  if (input.node_name === null && existing.nodeName && existing.kubernetesNamespace) {
    const [state] = await db.select({ lifecycle: tenants.storageLifecycleState, op: tenants.activeStorageOpId })
      .from(tenants).where(eq(tenants.id, id));
    if (state && (state.lifecycle !== 'idle' || state.op)) {
      throw new ApiError(
        'STORAGE_OP_IN_PROGRESS',
        `A ${state.lifecycle} operation is in progress for this tenant; set it to Auto once that has finished`,
        409,
        { currentState: state.lifecycle, activeOpId: state.op ?? null },
      );
    }
    const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
    const { applyAutoPlacement } = await import('../tenant-migration/unpin.js');
    await applyAutoPlacement(
      createK8sClients(process.env.KUBECONFIG_PATH),
      existing.kubernetesNamespace,
      tierChange ?? existing.storageTier ?? null,
      existing.nodeName,
    );
  }

  if (Object.keys(updateValues).length > 0) {
    await db.update(tenants).set(updateValues).where(eq(tenants.id, id));
  }

  // Live cluster sync of the tier flip. If the namespace isn't ready
  // yet (TENANT_NOT_PROVISIONED) we still keep the DB write — the
  // platform-storage-policy reconciler picks up the new tier on the
  // next pass. For other failures (Longhorn API down) we surface the
  // error to the operator instead of swallowing it: the DB now says
  // "ha" but the cluster might be on "local", and silently lying about
  // success is what burned us in the first place.
  if (tierChange !== undefined && tierChange !== previousTier) {
    try {
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const { applyTenantTier } = await import('./storage-placement-service.js');
      const k8s = createK8sClients(process.env.KUBECONFIG_PATH);
      await applyTenantTier(db, k8s, id, previousTier, tierChange);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'TENANT_NOT_PROVISIONED') {
        // Acceptable: namespace not ready yet, reconciler will catch up.
        console.warn(`[tenants.updateTenant] tier flip queued — ${(err as Error).message}`);
      } else {
        // Re-throw so the route returns a real error envelope.
        throw err;
      }
    }
  }

  // Sync K8s ResourceQuota when resource limits change (fast synchronous
  // path; the full reprovision task below is async and idempotent).
  const planOrLimitsChanged = (
    (input.plan_id !== undefined && input.plan_id !== existing.planId)
    || input.memory_limit_override !== undefined
    || input.storage_limit_override !== undefined
  );
  if (planOrLimitsChanged) {
    try {
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const { applyResourceQuota } = await import('../k8s-provisioner/service.js');
      const updatedTenant = await getTenantById(db, id);
      const [plan] = await db.select().from(hostingPlans).where(eq(hostingPlans.id, updatedTenant.planId));
      const k8s = createK8sClients(process.env.KUBECONFIG_PATH);
      await applyResourceQuota(k8s, updatedTenant.kubernetesNamespace, {
        cpu: String(updatedTenant.cpuLimitOverride ?? plan?.cpuLimit ?? 2),
        memory: String(updatedTenant.memoryLimitOverride ?? plan?.memoryLimit ?? 4),
        storage: String(updatedTenant.storageLimitOverride ?? plan?.storageLimit ?? 50),
      });
    } catch (err) {
      console.warn('[tenants] Failed to sync K8s ResourceQuota:', err instanceof Error ? err.message : String(err));
    }
  }

  // Auto-reprovision: queue a full provision_namespace task when plan or
  // resource limits change so namespace PSS labels, ResourceQuota, and
  // NetworkPolicy converge without requiring the operator to click
  // "Re-provision" manually. The task is fire-and-forget; the returned
  // reprovisionTaskId lets the UI open the progress modal if desired.
  //
  // Guard: skip when the tenant has no namespace yet (not provisioned /
  // still pending), is already being provisioned, or is being archived
  // in this same PATCH (the archive orchestrator deletes the namespace).
  let reprovisionTaskId: string | null = null;
  if (planOrLimitsChanged) {
    const eligibleStatus = existing.provisioningStatus === 'provisioned' || existing.provisioningStatus === 'failed';
    const notArchiving = existing.status !== 'archived' && input.status !== 'archived';
    const notBusy = existing.provisioningStatus !== 'provisioning';
    if (eligibleStatus && notArchiving && notBusy) {
      try {
        const { provisioningTasks: provTasksTable } = await import('../../db/schema.js');
        const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
        const { runProvisionNamespace, PROVISION_STEPS, buildStepsLog, mirrorProvisioningToTaskTracker } = await import('../k8s-provisioner/service.js');
        const taskId = crypto.randomUUID();
        await db.insert(provTasksTable).values({
          id: taskId,
          tenantId: id,
          type: 'provision_namespace',
          status: 'pending',
          totalSteps: PROVISION_STEPS.length,
          completedSteps: 0,
          stepsLog: buildStepsLog(PROVISION_STEPS),
          startedBy: opts.triggeredByUserId ?? null,
        });
        await mirrorProvisioningToTaskTracker(db, taskId).catch(() => {});
        const k8s = opts.k8sTenants ?? createK8sClients(process.env.KUBECONFIG_PATH);
        runProvisionNamespace(db, k8s, taskId, id).catch((err) => {
          console.warn('[tenants.updateTenant] auto-reprovision failed:', err instanceof Error ? err.message : String(err));
        });
        reprovisionTaskId = taskId;
      } catch (err) {
        console.warn('[tenants.updateTenant] auto-reprovision setup failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  // Cascade status change through the unified tenant-lifecycle module
  // so suspend / reactivate go through the same path as the subscription
  // expiry cron and storage-lifecycle ops. Includes ingress swap,
  // mailbox disable, etc.
  //
  // Archive + restore-from-archive are full storage-lifecycle
  // orchestrators (snapshot, then delete workloads + PVC, OR recreate
  // PVC from snapshot). They write storage_operations rows so the UI
  // can poll progress; the simple cascade path is bypassed for those
  // transitions because the orchestrators internally invoke the right
  // cascade at the right point (after snapshot, before/after PVC swap).
  let storageArchiveOperationId: string | null = null;
  let storageRestoreOperationId: string | null = null;
  // Suspend/resume return op-id from the lifecycle orchestrator (which
  // creates an op row and runs quiesce/unquiesce). Distinct from the
  // archive/restore ids so the UI can decide which modal to open.
  let storageOperationId: string | null = null;
  if (input.status === 'archived') {
    if (existing.status !== 'archived') {
      try {
        const { archiveTenant } = await import('../storage-lifecycle/service.js');
        const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
        const k8s = opts.k8sTenants ?? createK8sClients(process.env.KUBECONFIG_PATH);
        // The archive's final bundle goes to the tenant backup target, like
        // every tenant bundle; archiveTenant checks there is one.
        const retentionDays = input.archive_never_expires === true
          ? null
          : input.archive_retention_days ?? (await loadPreArchiveRetentionDays(db));
        const { operationId } = await archiveTenant(
          { db, k8s },
          id,
          {
            retentionDays,
            triggeredByUserId: opts.triggeredByUserId ?? null,
            suppressTenantNotification: opts.suppressTenantNotification === true,
          },
        );
        storageArchiveOperationId = operationId;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new ApiError('ARCHIVE_FAILED', `Failed to start archive: ${msg}`, 502, undefined, 'Check the tenant backup target under Backups → Targets and retry');
      }
    }
    // PATCH status:archived on already-archived tenant is a no-op —
    // we already updated the DB row above. Don't re-archive.
  } else if ((input.status === 'active' || input.status === 'suspended') && existing.status === 'archived') {
    try {
      const { restoreArchivedTenant } = await import('../storage-lifecycle/service.js');
      const { resolveSnapshotStore } = await import('../storage-lifecycle/snapshot-store.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const k8s = opts.k8sTenants ?? createK8sClients(process.env.KUBECONFIG_PATH);
      const store = await resolveSnapshotStore(db, process.env as Record<string, unknown>);
      const platformNamespace = process.env.PLATFORM_NAMESPACE ?? 'platform';
      const { operationId } = await restoreArchivedTenant(
        { db, k8s, store, platformNamespace },
        id,
        { triggeredByUserId: opts.triggeredByUserId ?? null },
      );
      storageRestoreOperationId = operationId;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new ApiError('RESTORE_FAILED', `Failed to start restore: ${msg}`, 502, undefined, 'Verify pre-archive snapshot still exists (retention may have expired) and retry');
    }
  } else if (
    (input.status === 'suspended' || input.status === 'active')
    // Only dispatch when the status actually CHANGES. Re-sending the status a
    // tenant already has (the panel PATCHes the whole form, so every name edit
    // carries the current status) used to build K8s clients and call the
    // suspend/resume orchestrator just to be handed back NOT_SUSPENDED /
    // ALREADY_SUSPENDED, which the catch below discards. Same outcome, minus
    // an orchestrator round trip and a cluster dependency on a no-op edit.
    && input.status !== existing.status
  ) {
    // Non-archive transitions: dispatch to the storage-lifecycle
    // suspend/resume orchestrators. They quiesce K8s deployments
    // (scale to 0 / restore pre-suspend replicas) AND run the
    // applySuspended/applyActive cascades for ingress swap, mailbox
    // disable, etc. Operation row is created so the UI can track
    // progress; storageOperationId is returned to the caller.
    try {
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const { suspendTenant, resumeTenant } = await import('../storage-lifecycle/service.js');
      const { resolveSnapshotStore } = await import('../storage-lifecycle/snapshot-store.js');
      const k8s = createK8sClients(process.env.KUBECONFIG_PATH);
      const store = await resolveSnapshotStore(db, process.env as Record<string, unknown>);
      const platformNamespace = process.env.PLATFORM_NAMESPACE ?? 'platform';
      const ctx = { db, k8s, store, platformNamespace };
      if (input.status === 'suspended') {
        const { operationId } = await suspendTenant(ctx, id, {
          triggeredByUserId: opts.triggeredByUserId ?? null,
          suppressTenantNotification: opts.suppressTenantNotification === true,
        });
        storageOperationId = operationId;
      } else {
        const { operationId } = await resumeTenant(ctx, id, {
          triggeredByUserId: opts.triggeredByUserId ?? null,
          suppressTenantNotification: opts.suppressTenantNotification === true,
        });
        storageOperationId = operationId;
      }
    } catch (err) {
      // ALREADY_SUSPENDED / NOT_SUSPENDED idempotency errors are
      // benign — the row is already in the requested state. Other
      // errors surface to the caller so the UI can show them.
      if (err instanceof ApiError && (err.code === 'ALREADY_SUSPENDED' || err.code === 'NOT_SUSPENDED')) {
        console.warn(`[tenants.updateTenant] suspend/resume idempotent: ${err.message}`);
      } else {
        throw err;
      }
    }
  }

  // R6 PR 1 (was Phase 3.B.3): re-sync the Stalwart throttle/quota
  // objects when any field feeding the send-limit resolver changed.
  // Non-blocking — the DB is the durable record and the periodic
  // reconcile self-heals; Stalwart-unreachable degrades to a logged
  // skip inside the reconciler.
  if (
    input.status !== undefined
    || input.plan_id !== undefined
    || input.email_send_rate_limit !== undefined
    || input.email_send_rate_limit_daily !== undefined
    || input.email_outbound_suspended !== undefined
  ) {
    try {
      const { reconcileStalwartSendLimits } = await import('../email-outbound/stalwart-throttles.js');
      await reconcileStalwartSendLimits(db, {
        info: () => {},
        warn: (o, m) => console.warn('[tenants] send-limit reconcile:', m ?? '', o),
        error: (o, m) => console.error('[tenants] send-limit reconcile:', m ?? '', o),
      });
    } catch (err) {
      console.warn('[tenants] send-limit reconcile failed:', err instanceof Error ? err.message : String(err));
    }
  }

  // Auto-trigger online-grow / destructive-shrink when subscription
  // change asked for more or less storage. Done AFTER all other DB
  // writes so the persisted override matches what the orchestrator
  // targets. resizeTenant internally dispatches grow vs shrink based
  // on (newMib vs PVC current). Failures here attach a null op id to
  // the response so the UI can surface the failure without rolling
  // back the rest of the PATCH.
  let storageGrowOperationId: string | null = null;
  let storageShrinkOperationId: string | null = null;
  const pendingResizeMib = pendingGrowMib ?? pendingShrinkMib;
  // Only resize when the tenant is fully provisioned. Firing a resize while
  // provisioning is in flight tries to expand a PVC/Longhorn volume that
  // doesn't exist yet (or is still attaching) — Longhorn's admission webhook
  // rejects it, the op lands in `failed`, and that failed state then BLOCKS
  // every later grow. The override is already persisted, and provisioning
  // sizes the new PVC to the effective storage, so skipping here is safe; the
  // operator can re-trigger a grow once provisioned.
  if (pendingResizeMib != null && existing.provisioningStatus !== 'provisioned') {
    console.warn(`[tenants] storage resize deferred — tenant ${id} is '${existing.provisioningStatus}', not provisioned; PVC will be sized at provision time`);
  } else if (pendingResizeMib != null) {
    try {
      const { resizeTenant } = await import('../storage-lifecycle/service.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const k8s = opts.k8sTenants ?? createK8sClients(process.env.KUBECONFIG_PATH);
      const platformNamespace = process.env.PLATFORM_NAMESPACE ?? 'platform';
      // A destructive shrink takes a pre-resize snapshot that runs as a Job in
      // the tenant namespace, which enforces `baseline` PodSecurity (hostPath
      // forbidden). Build the ctx from the per-class tenant_snapshot store — an
      // assigned target staged through an emptyDir scratch, which baseline
      // permits — and stamp target_id so the restore reads the same archive.
      // The legacy LocalHostPathStore mounts a hostPath the Job could never
      // schedule against, hanging the op at "snapshotting". Grow is online (no
      // snapshot Job) and needs no target, so it keeps the legacy resolver.
      let resizeCtx: Parameters<typeof resizeTenant>[0];
      if (pendingShrinkMib != null) {
        const { resolveSnapshotStoreForClass } = await import('../storage-lifecycle/snapshot-store.js');
        const bundle = await resolveSnapshotStoreForClass(
          db,
          process.env as Record<string, unknown>,
          'tenant_snapshot',
          { k8sCtx: { k8s, namespace: platformNamespace } },
        );
        resizeCtx = { db, k8s, store: bundle.store, platformNamespace, targetId: bundle.targetId, backupClass: 'tenant_snapshot' };
      } else {
        const { resolveSnapshotStore } = await import('../storage-lifecycle/snapshot-store.js');
        const store = await resolveSnapshotStore(db, process.env as Record<string, unknown>);
        resizeCtx = { db, k8s, store, platformNamespace };
      }
      const { operationId } = await resizeTenant(
        resizeCtx,
        id,
        { newMib: pendingResizeMib, triggeredByUserId: opts.triggeredByUserId ?? null },
      );
      if (pendingGrowMib != null) {
        storageGrowOperationId = operationId;
      } else {
        storageShrinkOperationId = operationId;
      }
    } catch (err) {
      // For shrink we re-throw RESIZE_UNSAFE so the operator sees a
      // real error envelope (the dryrun rejected the target as too
      // small for current contents). For grow we keep the
      // best-effort behavior — the override is already persisted, the
      // ResourceQuota will reflect it, and the operator can retry.
      const code = (err as { code?: string }).code;
      // Surface destructive-shrink pre-conditions instead of swallowing them:
      // RESIZE_UNSAFE (target too small for current usage) and
      // NO_SNAPSHOT_TARGET (no tenant_snapshot backup target assigned — the
      // pre-resize snapshot has nowhere baseline-safe to write).
      if (pendingShrinkMib != null && (code === 'RESIZE_UNSAFE' || code === 'NO_SNAPSHOT_TARGET')) {
        throw err;
      }
      console.warn(
        `[tenants] Auto ${pendingGrowMib != null ? 'grow' : 'shrink'} failed to start:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const updated = await getTenantById(db, id);
  // Attach lifecycle op ids when set so the UI can open progress
  // modals. Each transition only fires its own orchestrator so at most
  // one of these is non-null per PATCH.
  const sideEffects: {
    storageGrowOperationId?: string;
    storageShrinkOperationId?: string;
    storageArchiveOperationId?: string;
    storageRestoreOperationId?: string;
    storageOperationId?: string;
    reprovisionTaskId?: string;
  } = {};
  if (storageGrowOperationId != null) sideEffects.storageGrowOperationId = storageGrowOperationId;
  if (storageShrinkOperationId != null) sideEffects.storageShrinkOperationId = storageShrinkOperationId;
  if (storageArchiveOperationId != null) sideEffects.storageArchiveOperationId = storageArchiveOperationId;
  if (storageRestoreOperationId != null) sideEffects.storageRestoreOperationId = storageRestoreOperationId;
  if (storageOperationId != null) sideEffects.storageOperationId = storageOperationId;
  if (reprovisionTaskId != null) sideEffects.reprovisionTaskId = reprovisionTaskId;
  return Object.keys(sideEffects).length > 0
    ? { ...updated, ...sideEffects }
    : updated;
}

export interface DeleteTenantOptions {
  /** The operator's "Notify tenant" checkbox, unticked. */
  readonly suppressTenantNotification?: boolean;
  /** Who started it, and the bulk task it belongs to — for the task tracker. */
  readonly triggeredByUserId?: string | null;
  readonly parentTaskId?: string | null;
  /**
   * Delete only a tenant that is still archived, has been since before this
   * moment, and has no storage operation under way — checked under the
   * tenant's lock. For the automatic sweep, whose list of due tenants may be
   * hours old by the time it reaches one: the operator may be restoring it.
   * Refused with NO_LONGER_DUE — also when the tenant has been taken out of
   * the automation meanwhile — or STORAGE_OP_IN_PROGRESS when it is due but
   * owned by an operation.
   */
  readonly onlyIfArchivedBefore?: Date;
  /**
   * Delete only a tenant still archived from this `pre-archive` snapshot —
   * its newest — and with no storage operation under way, checked under the
   * tenant's lock. For the sweep that deletes a tenant whose archive expired
   * (tenant-archive/expiry.ts): a tenant restored since, or archived again,
   * is refused with NO_LONGER_DUE.
   */
  readonly onlyIfArchiveExpired?: string;
}

/**
 * Delete a tenant for good. Holds the tenant's lock (tenant-lock.ts) from the
 * first check to the dropped row, so that nothing starts an operation on a
 * tenant being deleted and two deletes of one tenant run one after the other
 * — the second finds it gone.
 */
export async function deleteTenant(
  db: Database,
  id: string,
  k8sTenants?: K8sClients,
  opts: DeleteTenantOptions = {},
): Promise<{ transitionId: string | null }> {
  const { withTenantLock } = await import('../tenant-lifecycle/tenant-lock.js');
  return withTenantLock(db, id, () => deleteTenantLocked(db, id, k8sTenants, opts));
}

/**
 * Finish a delete whose process died among its hooks
 * (tenant-lifecycle/interrupted-transitions.ts): the hooks that had not ended
 * are run, then the namespace and the row go, as on a first run.
 *
 * `claim` is asked under the tenant's lock whether the delete's transition is
 * still there to be finished, and answers with its id — or null, when it
 * ended or was closed in the meantime; then nothing is deleted. False in that
 * case, and when the process that began the delete turns out to be running
 * its hooks after all; TENANT_BUSY when something else holds the tenant.
 */
export async function finishInterruptedDelete(
  db: Database,
  id: string,
  k8sTenants: K8sClients,
  triggeredByUserId: string | null,
  claim: () => Promise<string | null>,
): Promise<boolean> {
  const { withTenantLock } = await import('../tenant-lifecycle/tenant-lock.js');
  return withTenantLock(db, id, async () => {
    const transitionId = await claim();
    if (!transitionId) return false;
    const done = await deleteTenantLocked(db, id, k8sTenants, { triggeredByUserId }, transitionId);
    return done.transitionId !== null;
  }, { waitMs: 0 });
}

async function deleteTenantLocked(
  db: Database,
  id: string,
  k8sTenants: K8sClients | undefined,
  opts: DeleteTenantOptions,
  /** The transition of a delete that was cut off, to be finished instead of starting one. */
  resumeTransitionId?: string,
): Promise<{ transitionId: string | null }> {
  const tenant = await getTenantById(db, id);

  // SYSTEM tenant protection (ADR-040). Blocks hard-delete before any
  // cascade dispatch — the lifecycle hook `system-tenant-guard` also
  // catches this, but service-layer is the first line of defense.
  assertNotSystem(tenant, 'delete');

  if (opts.onlyIfArchivedBefore) {
    // The row itself: the response shape above carries no dates to compare.
    const [row] = await db
      .select({
        status: tenants.status,
        archivedAt: tenants.archivedAt,
        state: tenants.storageLifecycleState,
        exempt: tenants.lifecycleAutomationExempt,
      })
      .from(tenants)
      .where(eq(tenants.id, id));
    const due = row?.status === 'archived' && !!row.archivedAt && row.archivedAt < opts.onlyIfArchivedBefore;
    if (!due) {
      throw new ApiError('NO_LONGER_DUE', 'Tenant is no longer archived for long enough to be deleted automatically', 409);
    }
    // An admin may have taken it out of the automation since the sweep read
    // its list — the sweep can be hours into a backlog by now.
    if (row.exempt) {
      throw new ApiError('NO_LONGER_DUE', 'Tenant is kept out of automatic archive and delete', 409);
    }
    // Due, but something owns it — a restore under way, or an operation that
    // failed and was not cleared. Said the way a storage operation says it, so
    // the sweep can tell "wait" from "stuck until an operator clears it".
    if (row.state !== 'idle') {
      throw new ApiError(
        'STORAGE_OP_IN_PROGRESS',
        `A ${row.state} operation owns this tenant; it is not deleted automatically meanwhile`,
        409,
        { currentState: row.state },
      );
    }
  }

  if (opts.onlyIfArchiveExpired) {
    const { assertArchiveExpiryStillDue } = await import('../tenant-archive/expiry.js');
    await assertArchiveExpiryStillDue(db, id, opts.onlyIfArchiveExpired);
  }

  // Unified hard-delete cascade via tenant-lifecycle/cascades.ts —
  // namespace delete + DB row cascade in one function. Falls through
  // to a DB-only delete when k8s isn't available (unit tests).
  if (k8sTenants) {
    // Purge snapshot-store archives BEFORE the cascade drops the tenant row.
    // `storage_snapshots.tenant_id` is `onDelete: cascade`, so applyDeleted's
    // row drop deletes these rows — a purge AFTER it queries zero and the
    // archives leak in the store forever (the housekeeping cron can't find them
    // either once the rows are gone). Best-effort: a no-snapshot tenant only
    // pays a single empty query, so the common fast-delete path is unchanged;
    // only tenants that actually hold snapshots incur the store deletes.
    try {
      const { resolveSnapshotStore } = await import('../storage-lifecycle/snapshot-store.js');
      const { storageSnapshots } = await import('../../db/schema.js');
      const snaps = await db
        .select({ archivePath: storageSnapshots.archivePath })
        .from(storageSnapshots)
        .where(eq(storageSnapshots.tenantId, id));
      if (snaps.length > 0) {
        const store = await resolveSnapshotStore(db, process.env as Record<string, unknown>);
        for (const s of snaps) {
          await store.delete(s.archivePath).catch(() => {});
        }
      }
    } catch (err) {
      console.warn(`[tenant-delete] snapshot purge failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Unified hard-delete cascade (namespace delete + DB row cascade). Drops the
    // tenant row LAST — and now AFTER the snapshot purge above so the archives
    // are gone before the row (and its cascade-linked snapshot rows) disappear.
    const { applyDeleted } = await import('../tenant-lifecycle/cascades.js');
    const transitionId = await applyDeleted(
      {
        db,
        k8s: k8sTenants,
        suppressTenantNotification: opts.suppressTenantNotification === true,
        triggeredByUserId: opts.triggeredByUserId ?? null,
        parentTaskId: opts.parentTaskId ?? null,
      },
      id,
      tenant.kubernetesNamespace,
      resumeTransitionId,
    );
    return { transitionId };
  }

  // k8s not available (unit test path): delete DB row directly.
  await db.delete(tenants).where(eq(tenants.id, id));
  return { transitionId: null };
}

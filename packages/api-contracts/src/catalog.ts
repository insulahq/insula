import { z } from 'zod';
import { isReservedWorkloadName, RESERVED_WORKLOAD_NAME_MESSAGE } from './reserved-workload-names.js';
import { extraMountsSchema, folderProblem } from './extra-mounts.js';
import { uuidField, paginatedResponseSchema } from './shared.js';
import { customDeploymentSpecSchema } from './custom-deployments.js';

// ─── Catalog Repository ──────────────────────────────────────────────────────

export const catalogRepoResponseSchema = z.object({
  id: uuidField,
  name: z.string(),
  url: z.string(),
  branch: z.string(),
  /** Synced once a day while on. */
  autoSyncEnabled: z.boolean(),
  lastSyncedAt: z.string().nullable(),
  status: z.enum(['active', 'error', 'syncing']),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const createCatalogRepoSchema = z.object({
  name: z.string().min(1).max(255),
  url: z.string().url().max(500),
  branch: z.string().max(100).default('main'),
  auth_token: z.string().max(500).optional(),
  /** Default: on for the Official Catalog, off for any other repository. */
  auto_sync_enabled: z.boolean().optional(),
});

export const updateCatalogRepoSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  url: z.string().url().max(500).optional(),
  branch: z.string().max(100).optional(),
  auth_token: z.string().max(500).nullable().optional(),
  auto_sync_enabled: z.boolean().optional(),
});

/** Applications → Repositories settings. */
export const catalogRepoSettingsResponseSchema = z.object({
  /** Repository URLs may reach the operator's private networks (never loopback, metadata or the cluster's own). */
  allowPrivateAddresses: z.boolean(),
});
export type CatalogRepoSettingsResponse = z.infer<typeof catalogRepoSettingsResponseSchema>;

export const updateCatalogRepoSettingsSchema = z.object({
  allow_private_addresses: z.boolean(),
}).strict();
export type UpdateCatalogRepoSettingsInput = z.infer<typeof updateCatalogRepoSettingsSchema>;

// ─── Catalog Entry ───────────────────────────────────────────────────────────

export const componentSchema = z.object({
  name: z.string(),
  type: z.enum(['deployment', 'statefulset', 'cronjob', 'job']),
  image: z.string(),
  ports: z.array(z.object({
    port: z.number(),
    protocol: z.string(),
    ingress: z.boolean().optional(),
  })).optional(),
  optional: z.boolean().optional(),
  schedule: z.string().optional(),
  /**
   * Container entrypoint override — needed by one-shot install jobs that run a
   * bootstrap script instead of the image's default ENTRYPOINT.
   */
  command: z.array(z.string()).optional(),
  /**
   * Container args, appended after the entrypoint. Replaces the image CMD, so a
   * server that takes its configuration as command-line flags (mariadbd/mysqld)
   * can be tuned from the manifest with no derived image.
   *
   * Entry-level only: `supportedVersions[].components[]` carries just
   * `{ name, image }`, and `resolveComponents()` reads only the image from it —
   * args declared on a version entry are silently dropped. Any arg placed here
   * must therefore be accepted by every supported version's image.
   */
  args: z.array(z.string()).optional(),
  /** Database engine this component provides — enables SQL Manager access */
  database: z.enum(['mariadb', 'mysql', 'postgresql', 'mongodb']).optional(),
  /**
   * Weighted share for the deployment-level CPU/memory budget across
   * multiple components (ADR-037). When every budget-bearing component
   * in a deployment declares one, the user's assigned `cpu_request` /
   * `memory_request` is split across components by these weights, with
   * minCpu / minMemory acting as per-component floors. The catalog
   * sync validator enforces all-or-nothing — partial manifests are
   * rejected, so the runtime allocator can rely on the invariant.
   */
  resourceShare: z.object({
    weight: z.number().int().min(1).max(1000),
    minCpu: z.string().optional(),
    minMemory: z.string().optional(),
  }).optional(),
});

/**
 * Volume entry in a catalog manifest.
 *
 * `local_path` must be either the literal `"."` (PVC-root, no subPath) or a
 * single lowercase segment: `^[a-z][a-z0-9_-]{0,63}$`.  Multi-segment paths
 * like `"applications/wordpress/content"` are rejected.
 */
export const LOCAL_PATH_RE = /^(\.|[a-z][a-z0-9_-]{0,63})$/;

export const volumeSchema = z.object({
  local_path: z.string().regex(LOCAL_PATH_RE, {
    message: 'local_path must be "." or a single lowercase segment (^[a-z][a-z0-9_-]{0,63}$)',
  }),
  container_path: z.string(),
  description: z.string().optional(),
  optional: z.boolean().optional(),
});

export const parameterSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(['string', 'secret', 'boolean', 'integer', 'string[]']),
  default: z.unknown().optional(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  /** When true, UI should render this parameter inside a collapsed "Advanced" section on first deploy. */
  advanced: z.boolean().optional(),
});

export const catalogEntryResponseSchema = z.object({
  id: uuidField,
  code: z.string(),
  name: z.string(),
  type: z.enum(['application', 'runtime', 'database', 'service', 'static']),
  version: z.string().nullable(),
  latestVersion: z.string().nullable(),
  defaultVersion: z.string().nullable(),
  description: z.string().nullable(),
  url: z.string().nullable(),
  documentation: z.string().nullable(),
  category: z.string().nullable(),
  minPlan: z.string().nullable(),
  tenancy: z.array(z.string()).nullable(),
  components: z.array(componentSchema).nullable(),
  networking: z.record(z.string(), z.unknown()).nullable(),
  volumes: z.array(volumeSchema).nullable(),
  /**
   * ★ `cpu` is OPTIONAL, and nothing reads it for scheduling (ADR-062).
   *
   * A manifest no longer describes what CPU an application gets. Under the
   * tier model that is a property of the TENANT's subscription — the plan
   * sells a share and a burst ceiling, and every one of that tenant's
   * applications takes it. A catalog entry declaring `0.25` was describing
   * a reservation the platform no longer makes, and letting a manifest pick
   * its own share would let a third-party repo hand itself priority over
   * everything else the tenant runs.
   *
   * Optional rather than removed, because the catalog is a separate public
   * repo plus an opt-in community one, consumed by whatever platform
   * version an operator happens to run. An old manifest stays valid; the
   * value is simply ignored for tiering. Legacy tenants, whose namespaces
   * are still sized in reservations, read it exactly as before.
   *
   * `memory` stays required: it is incompressible, it is what actually
   * bounds a tenant, and ADR-062 changes nothing about it.
   */
  resources: z.object({
    recommended: z.object({ cpu: z.string().optional(), memory: z.string(), storage: z.string().optional() }),
    minimum: z.object({ cpu: z.string().optional(), memory: z.string(), storage: z.string().optional() }),
  }).nullable(),
  healthCheck: z.record(z.string(), z.unknown()).nullable(),
  parameters: z.array(parameterSchema).nullable(),
  tags: z.array(z.string()).nullable(),
  runtime: z.string().nullable(),
  webServer: z.string().nullable(),
  /**
   * Multi-host capability, verbatim from the catalog manifest. Null means the
   * entry cannot serve several ingress routes from one pod, and the panel must
   * not offer the toggle. Declared by the catalog — never inferred from
   * `webServer`, because an image without the include directory would then
   * advertise a mode it cannot honour.
   */
  multihost: z
    .object({
      server: z.string(),
      web_root: z.string(),
      sites_root: z.string(),
      config_dir: z.string(),
      validate: z.array(z.string()),
      reload: z.array(z.string()),
    })
    .nullable()
    .optional(),
  image: z.string().nullable(),
  hasDockerfile: z.number(),
  deploymentStrategy: z.string().nullable(),
  services: z.record(z.string(), z.unknown()).nullable(),
  provides: z.record(z.string(), z.unknown()).nullable(),
  envVars: z.record(z.string(), z.unknown()).nullable(),
  /**
   * Per-app upgrade policy synced from manifest. Drives the upgrade-path
   * guard + auto-upgrade cron behaviour. See migration 0095.
   *   - 'strict'   : one-major-at-a-time, force ignored (Nextcloud, Moodle, etc.)
   *   - 'advisory' : guard runs but admin can force=true override (default)
   *   - 'open'     : no guard (stateless services, runtimes)
   */
  versionLockMode: z.enum(['strict', 'advisory', 'open']).default('advisory'),
  status: z.string(),
  featured: z.number(),
  popular: z.number(),
  // Admin visibility flag (0/1). When 1 the entry is hidden from the tenant
  // catalog listing; admins still see it. Migration 0078.
  disabled: z.number().default(0),
  // When the entry's repository stopped listing it (ISO timestamp), or null.
  // Set and cleared by the catalog sync; such an entry is hidden from tenants
  // and refused for new deploys. Migration 0173.
  removedFromSourceAt: z.string().nullable().default(null),
  sourceRepoId: z.string().nullable(),
  manifestUrl: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const catalogEntryListResponseSchema = paginatedResponseSchema(catalogEntryResponseSchema);

// ─── Catalog Entry Versions ──────────────────────────────────────────────────

export const envChangeSchema = z.object({
  key: z.string(),
  action: z.enum(['add', 'remove', 'rename']),
  oldKey: z.string().optional(),
  default: z.unknown().optional(),
});

export const catalogEntryVersionResponseSchema = z.object({
  id: uuidField,
  catalogEntryId: z.string(),
  version: z.string(),
  isDefault: z.number(),
  eolDate: z.string().nullable(),
  components: z.array(z.object({ name: z.string(), image: z.string() })).nullable(),
  upgradeFrom: z.array(z.string()).nullable(),
  breakingChanges: z.string().nullable(),
  envChanges: z.array(envChangeSchema).nullable(),
  migrationNotes: z.string().nullable(),
  minResources: z.object({
    cpu: z.string().optional(),
    memory: z.string().optional(),
    storage: z.string().optional(),
  }).nullable(),
  status: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// ─── Deployments ─────────────────────────────────────────────────────────────

export const volumePathSchema = z.object({
  containerPath: z.string(),
  k8sPath: z.string(),
});

export const deploymentResponseSchema = z.object({
  id: uuidField,
  tenantId: z.string(),
  /** Null for custom deployments (source='custom', ADR-036). */
  catalogEntryId: z.string().nullable(),
  /** 'catalog' for standard workloads/apps; 'custom' for ADR-036 bring-your-own containers. */
  source: z.enum(['catalog', 'custom']).default('catalog'),
  name: z.string(),
  domainName: z.string().nullable(),
  replicaCount: z.number(),
  cpuRequest: z.string(),
  memoryRequest: z.string(),
  configuration: z.record(z.string(), z.unknown()).nullable(),
  storagePath: z.string().nullable(),
  /**
   * A standalone database instance whose data is detached for raw access (R48):
   * the folder the data was moved to. The instance cannot start until the data
   * is attached again. Null otherwise.
   */
  dataDetachedPath: z.string().nullable().optional(),
  helmReleaseName: z.string().nullable(),
  installedVersion: z.string().nullable(),
  targetVersion: z.string().nullable(),
  /** Set on upgrade, cleared on rollback. Only the immediately preceding version is rollback-eligible. */
  previousVersion: z.string().nullable(),
  /** Per-deployment auto-upgrade opt-in. Honoured only for non-strict apps. */
  autoUpgrade: z.boolean().default(false),
  /**
   * Serve several ingress routes from this one pod, each from its own folder
   * (see `ingressRoute.siteFolder`). Settable only when the catalog entry
   * declares a `multihost` capability. Toggling it changes the pod's mounts
   * and therefore restarts the app ONCE; adding or removing sites afterwards
   * is a graceful reload with no restart.
   */
  multihostEnabled: z.boolean().default(false),
  lastUpgradedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  statusMessage: z.string().nullable(),
  /** Cluster node currently hosting the first scheduled pod. Refreshed by the status-reconciler every ~60s. */
  currentNodeName: z.string().nullable().default(null),
  deletedAt: z.string().nullable(),
  status: z.string(),
  volumePaths: z.array(volumePathSchema).nullable().optional(),
  /** Tenant-defined extra mounts. Null/absent for deployments that have none. */
  extraMounts: extraMountsSchema.nullable().optional(),
  /** Populated for source='custom' (ADR-036); null for catalog deployments. */
  customSpec: customDeploymentSpecSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const deploymentListResponseSchema = paginatedResponseSchema(deploymentResponseSchema);

/** DNS-compatible name: lowercase alphanumeric + hyphens, max 63 chars, must start/end with alphanumeric */
export const k8sNameRegex = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const createDeploymentSchema = z.object({
  catalog_entry_id: z.string().uuid(),
  // A single-component entry takes this name VERBATIM as its k8s object name,
  // and a `job` component's pod is then shaped exactly like a platform backup
  // Job's pod — which the bandwidth meter trusts. Hence the reserved prefixes.
  name: z.string().min(1).max(63).regex(k8sNameRegex, {
    message: 'Name must be DNS-compatible: lowercase letters, digits, and hyphens only (max 63 chars, must start and end with a letter or digit)',
  }).refine((n) => !isReservedWorkloadName(n), { message: RESERVED_WORKLOAD_NAME_MESSAGE }),
  domain_name: z.string().max(255).optional(),
  replica_count: z.number().int().min(1).max(10).default(1),
  cpu_request: z.string().max(20).default('0.25'),
  memory_request: z.string().max(20).default('256Mi'),
  configuration: z.record(z.string(), z.unknown()).optional(),
  version: z.string().max(50).optional(),
  storage_mode: z.enum(['default', 'custom']).default('default'),
  /**
   * Folder on the tenant's PVC that backs this deployment, relative to the
   * PVC ROOT — ANY folder, not only one under `<type>/<code>`. The picker
   * seeds that prefix for a new folder because it is a tidy default, but a
   * tenant reusing an existing site directory (`example.com`) or a shared
   * media tree must be able to say so.
   *
   * Shares `folderProblem` with extra mounts so both surfaces enforce one
   * rule: PVC-root-relative, at most `MAX_FOLDER_SEGMENTS` deep, segments
   * that cannot express `.`, `..` or a dotfile. Every storage path in the
   * field today is `<type>/<code>/<name>` (depth 3), so this validation
   * accepts all existing rows.
   */
  storage_path: z.string().max(500).optional().superRefine((v, ctx) => {
    if (v === undefined) return;
    const problem = folderProblem(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  }),
  /** Tenant-defined mounts on top of the catalog manifest's own volumes. */
  extra_mounts: extraMountsSchema.optional(),
  /**
   * Serve several hostnames from this one instance, each from its own folder.
   *
   * Settable at CREATE so the pod comes up with the multi-host mounts already
   * in place. Turning it on afterwards has to rewrite the pod template, which
   * restarts the application — pointless for an instance that has not started
   * serving anything yet. Rejected when the catalog entry declares no
   * `multihost` capability.
   */
  multihost_enabled: z.boolean().optional(),
});

export const updateDeploymentSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  replica_count: z.number().int().min(1).max(10).optional(),
  cpu_request: z.string().max(20).optional(),
  memory_request: z.string().max(20).optional(),
  status: z.enum(['running', 'stopped']).optional(),
  configuration: z.record(z.string(), z.unknown()).optional(),
  /** Replaces the whole list. Editing mounts restarts the pod, because a
   *  volumeMount change is a pod-template change. */
  extra_mounts: extraMountsSchema.optional(),
  /**
   * Re-point this deployment at a different folder on the tenant PVC.
   *
   * RE-POINT, NOT MOVE. The pod restarts with the new `subPath` and then
   * serves whatever is in the new folder — possibly nothing. The old folder
   * keeps its contents and is simply no longer mounted. Nothing is copied and
   * nothing is deleted, so the change is reversible by setting the old value
   * back; moving content between folders is a File Manager job.
   */
  storage_path: z.string().max(500).optional().superRefine((v, ctx) => {
    if (v === undefined) return;
    const problem = folderProblem(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  }),
});

export const updateDeploymentResourcesSchema = z.object({
  cpu_request: z.string().max(20).optional(),
  memory_request: z.string().max(20).optional(),
}).refine(data => data.cpu_request !== undefined || data.memory_request !== undefined, {
  message: 'At least one of cpu_request or memory_request must be provided',
});

// ─── Deployment Upgrades ─────────────────────────────────────────────────────

export const deploymentUpgradeResponseSchema = z.object({
  id: uuidField,
  deploymentId: z.string(),
  fromVersion: z.string(),
  toVersion: z.string(),
  status: z.string(),
  triggeredBy: z.string(),
  triggerType: z.string(),
  backupId: z.string().nullable(),
  progressPct: z.number(),
  statusMessage: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const triggerUpgradeSchema = z.object({
  target_version: z.string().min(1).max(50),
  /**
   * Override the upgrade-path guard for `advisory` apps. Strict apps
   * always reject force. Defaults to false.
   */
  force: z.boolean().optional(),
});

export const batchUpgradeSchema = z.object({
  deployment_ids: z.array(z.string().uuid()).min(1).max(200),
  target_version: z.string().min(1).max(50),
  force: z.boolean().optional(),
});

/** GET /tenants/:cid/deployments/:id/available-upgrades */
export const availableUpgradeItemSchema = z.object({
  version: z.string(),
  isDefault: z.boolean(),
  eolDate: z.string().nullable(),
  breakingChanges: z.string().nullable(),
  migrationNotes: z.string().nullable(),
  minResources: z.object({
    cpu: z.string().optional(),
    memory: z.string().optional(),
    storage: z.string().optional(),
  }).nullable(),
});

export const availableUpgradesResponseSchema = z.object({
  from: z.string().nullable(),
  /** One-hop upgrades reachable from `from`. */
  direct: z.array(availableUpgradeItemSchema),
  /** For strict apps that can't reach the newest version directly — the recommended chain. */
  recommendedChain: z.array(availableUpgradeItemSchema),
  lockMode: z.enum(['strict', 'advisory', 'open']),
});

export type AvailableUpgradesResponse = z.infer<typeof availableUpgradesResponseSchema>;

/** Per-deployment row in the admin upgrades overview. */
export const adminUpgradesDeploymentSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  tenantCompanyName: z.string().nullable(),
  name: z.string(),
  status: z.string(),
  installedVersion: z.string().nullable(),
  previousVersion: z.string().nullable(),
  autoUpgrade: z.boolean(),
  lastUpgradedAt: z.string().nullable(),
  domainName: z.string().nullable(),
  previewUrl: z.string().nullable(),
  availableUpgradeCount: z.number(),
  latestReachable: z.string().nullable(),
});

export const adminUpgradesGroupSchema = z.object({
  catalogEntryId: z.string(),
  code: z.string(),
  name: z.string(),
  lockMode: z.enum(['strict', 'advisory', 'open']),
  latestVersion: z.string().nullable(),
  defaultVersion: z.string().nullable(),
  deployments: z.array(adminUpgradesDeploymentSchema),
});

export type AdminUpgradesGroup = z.infer<typeof adminUpgradesGroupSchema>;
export type AdminUpgradesDeployment = z.infer<typeof adminUpgradesDeploymentSchema>;

// ─── Resource Breakdown (ADR-037) ───────────────────────────────────────────

export const resourceBreakdownComponentSchema = z.object({
  name: z.string(),
  /** Allocated CPU in millicores (e.g. "450m"). */
  cpu: z.string(),
  /** Allocated memory in mebibytes (e.g. "256Mi"). */
  memory: z.string(),
  /** Manifest-declared weight, or null when no shares are declared (even split). */
  weight: z.number().nullable(),
  /**
   * Whether the component is hard-pinned (excluded from the budget split).
   * Job-type components and components with explicit `resources` in the
   * manifest are pinned and don't participate in weighted allocation.
   */
  pinned: z.boolean(),
});

export const resourceBreakdownResponseSchema = z.object({
  /** The deployment-level totals (the values the user assigned). */
  total: z.object({ cpu: z.string(), memory: z.string() }),
  /** Per-component allocation, sums to `total` for non-pinned components. */
  components: z.array(resourceBreakdownComponentSchema),
  /**
   * Non-fatal warnings (e.g. "no resourceShare declared — using even split",
   * "budget is below the manifest's recommended minimum").
   */
  warnings: z.array(z.string()),
  /**
   * Asymmetric QoS model surfaced for tenant UX (ADR-037).
   * Frontend renders "burstable" vs "guaranteed" badges accordingly.
   */
  qosModel: z.object({
    cpu: z.literal('burstable'),
    memory: z.literal('guaranteed'),
  }),
});

export type ResourceBreakdownResponse = z.infer<typeof resourceBreakdownResponseSchema>;

// ─── Delete Preview ─────────────────────────────────────────────────────────

export const deletePreviewRouteSchema = z.object({
  id: z.string(),
  hostname: z.string(),
  path: z.string(),
  domainName: z.string(),
});

export const deletePreviewResponseSchema = z.object({
  deploymentId: z.string(),
  deploymentName: z.string(),
  affectedRoutes: z.array(deletePreviewRouteSchema),
});

// ─── Storage Folder Listing ─────────────────────────────────────────────────

export const storageFolderSchema = z.object({
  name: z.string(),
  path: z.string(),
  isEmpty: z.boolean(),
  /** Whether drilling into this folder would show anything. */
  hasSubfolders: z.boolean(),
  usedByDeployment: z.string().nullable(),
});

export const storageFolderListResponseSchema = z.object({
  /** Directory being listed, relative to the PVC root. '' is the root. */
  basePath: z.string(),
  /** One level up, or null when already at the root. */
  parentPath: z.string().nullable(),
  folders: z.array(storageFolderSchema),
});

// ─── Types ───────────────────────────────────────────────────────────────────

export type CatalogRepoResponse = z.infer<typeof catalogRepoResponseSchema>;
export type CreateCatalogRepoInput = z.infer<typeof createCatalogRepoSchema>;

// ─── Request (wire) types ────────────────────────────────────────────────────
//
// `z.infer` is the OUTPUT type: a field declared `.default(x)` is REQUIRED
// there, because after parsing it always has a value. On the wire it is
// optional — the client may omit it and the backend fills it in.
//
// Typing a request body with the output type therefore marks every defaulted
// field as mandatory. Doing that surfaced three "missing required field"
// compile errors in working forms (catalog-repo sync interval, cron http_method,
// plan features) — all three fields have defaults, and all three forms were
// correct. A migration that trusted those errors would have changed working
// code to satisfy a type that was wrong.
//
// So: frontends type request bodies with `…Request` (= z.input), and the
// backend keeps using the `…Input` (= z.infer) type for `parsed.data`.
export type CreateCatalogRepoRequest = z.input<typeof createCatalogRepoSchema>;

export type UpdateCatalogRepoInput = z.infer<typeof updateCatalogRepoSchema>;
export type CatalogEntryResponse = z.infer<typeof catalogEntryResponseSchema>;
export type CatalogEntryListResponse = z.infer<typeof catalogEntryListResponseSchema>;
export type CatalogEntryVersionResponse = z.infer<typeof catalogEntryVersionResponseSchema>;
export type DeploymentResponse = z.infer<typeof deploymentResponseSchema>;
export type DeploymentListResponse = z.infer<typeof deploymentListResponseSchema>;
export type CreateDeploymentInput = z.infer<typeof createDeploymentSchema>;
export type CreateDeploymentRequest = z.input<typeof createDeploymentSchema>;

export type UpdateDeploymentInput = z.infer<typeof updateDeploymentSchema>;
export type UpdateDeploymentRequest = z.input<typeof updateDeploymentSchema>;
export type UpdateDeploymentResourcesInput = z.infer<typeof updateDeploymentResourcesSchema>;
export type DeploymentUpgradeResponse = z.infer<typeof deploymentUpgradeResponseSchema>;
export type TriggerUpgradeInput = z.infer<typeof triggerUpgradeSchema>;
export type TriggerUpgradeRequest = z.input<typeof triggerUpgradeSchema>;
export type BatchUpgradeInput = z.infer<typeof batchUpgradeSchema>;
export type BatchUpgradeRequest = z.input<typeof batchUpgradeSchema>;
export type EnvChange = z.infer<typeof envChangeSchema>;
export type Component = z.infer<typeof componentSchema>;
export type Volume = z.infer<typeof volumeSchema>;
export type VolumePath = z.infer<typeof volumePathSchema>;
export type Parameter = z.infer<typeof parameterSchema>;
export type DeletePreviewRoute = z.infer<typeof deletePreviewRouteSchema>;
export type DeletePreviewResponse = z.infer<typeof deletePreviewResponseSchema>;
export type StorageFolder = z.infer<typeof storageFolderSchema>;
export type StorageFolderListResponse = z.infer<typeof storageFolderListResponseSchema>;

// ─── R29a: request validation for a route that previously cast ─────────
//
// These fields are consumed by the service as `if (input.X !== undefined)`,
// so before this schema a MISSPELLED field was not a 400 — it was a field the
// service skipped, and the route answered 200 having changed nothing.
// `.strict()` is the point: Zod's default STRIPS unknown keys, which would
// preserve exactly that silence.

export const updateCatalogBadgesSchema = z.object({
  featured: z.boolean().optional(),
  popular: z.boolean().optional(),
  disabled: z.boolean().optional(),
}).strict();
export type UpdateCatalogBadges = z.infer<typeof updateCatalogBadgesSchema>;
export type UpdateCatalogBadgesRequest = z.input<typeof updateCatalogBadgesSchema>;

/** POST /admin/catalog-repos/:id/sync */
export const catalogSyncResultSchema = z.object({
  synced: z.number(),
  skipped: z.number(),
  errors: z.array(z.string()),
  /** Codes of entries this sync found no longer listed (hidden from tenants). */
  removed: z.array(z.string()),
  message: z.string(),
});
export type CatalogSyncResult = z.infer<typeof catalogSyncResultSchema>;

/** One row of GET /admin/deployments: a deployment with its tenant and catalog entry. */
export const adminDeploymentResponseSchema = deploymentResponseSchema.pick({
  id: true,
  name: true,
  tenantId: true,
  source: true,
  catalogEntryId: true,
  status: true,
  statusMessage: true,
  lastError: true,
  cpuRequest: true,
  memoryRequest: true,
  storagePath: true,
  installedVersion: true,
  replicaCount: true,
  currentNodeName: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  tenantName: z.string().nullable(),
  catalogEntryName: z.string().nullable(),
  catalogEntryCode: z.string().nullable(),
  catalogEntryType: z.string().nullable(),
  /** A database instance: how the platform reaches its administrator login (`locked` = lost; null = not checked yet). */
  databaseAccessMode: z.string().nullable().optional(),
});
export type AdminDeploymentResponse = z.infer<typeof adminDeploymentResponseSchema>;

export const bulkDeploymentUpgradeResponseSchema = z.object({
  succeeded: z.number(),
  failed: z.number(),
  total: z.number(),
  errors: z.array(z.object({
    deploymentId: z.string(),
    error: z.string(),
    code: z.string().optional(),
  })),
});
export type BulkDeploymentUpgradeResponse = z.infer<typeof bulkDeploymentUpgradeResponseSchema>;

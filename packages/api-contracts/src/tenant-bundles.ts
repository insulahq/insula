import { z } from 'zod';
import { uuidField, paginatedResponseSchema } from './shared.js';

// ─── Enums (mirror DB enums from migration 0066) ─────────────────────────────

export const backupInitiatorSchema = z.enum(['tenant', 'admin', 'system', 'cluster']);
export type BackupInitiator = z.infer<typeof backupInitiatorSchema>;

export const backupSystemTriggerSchema = z.enum(['pre_resize', 'pre_archive', 'scheduled', 'manual']);
export type BackupSystemTrigger = z.infer<typeof backupSystemTriggerSchema>;

export const backupJobStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'partial',
  'failed',
  'expired',
]);
export type BackupJobStatus = z.infer<typeof backupJobStatusSchema>;

export const backupComponentNameSchema = z.enum(['files', 'mailboxes', 'config', 'secrets', 'databases']);
export type BackupComponentName = z.infer<typeof backupComponentNameSchema>;

export const backupComponentStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'skipped',
  'failed',
]);
export type BackupComponentStatus = z.infer<typeof backupComponentStatusSchema>;

export const backupTargetKindSchema = z.enum(['hostpath', 's3', 'ssh']);
export type BackupTargetKind = z.infer<typeof backupTargetKindSchema>;

// ─── meta.json (canonical bundle manifest, schemaVersion=2) ──────────────────
//
// See docs/architecture/BACKUP_COMPONENT_MODEL.md and ADR-032.
// Restore code MUST reject schemaVersion values it does not recognize.
//
// v2 adds enough information for the import flow to fully restore a
// deleted tenant without first unzipping the config component:
//   - `tenant` block: account + subscription + node placement + overrides
//   - `domainsSummary[]`, `deploymentsSummary[]`: small previews so the
//     operator import-confirmation UI can show counts + names without
//     gunzipping db-rows.json.gz
//
// v1 bundles are NOT importable. The 2026-05-08 staging bundles were
// flushed when v2 shipped — see project_export_streaming_2026_05_08.md.

export const BACKUP_META_SCHEMA_VERSION = 2 as const;

export const backupMetaComponentFilesSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const backupMetaComponentMailboxesSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  mailboxCount: z.number().int().nonnegative(),
  addresses: z.array(z.string()),
  /**
   * Restic snapshot id of the whole-tenant `maildir.tar`. Persisted in
   * meta.json (mirroring the files component's `sha256`) so DR re-create of
   * a DELETED tenant can repopulate `backup_components.sha256` — the source
   * cluster's component row was cascade-dropped with the tenant, and the
   * mailboxes-by-address restore executor resolves the snapshot from that
   * column. Optional + loosely typed: older bundles omit it (the DB row was
   * still present then), and the executor re-validates the format on read.
   */
  sha256: z.string().regex(/^[0-9a-f]{8,64}$/).optional(),
  /**
   * Per-mailbox restic snapshot ids, keyed by address (ADR-061). Supersedes
   * the whole-tenant `sha256` above, which no capture writes any more.
   *
   * Added as an OPTIONAL field on schemaVersion 2 rather than as a version
   * bump: `parseMeta` REJECTS an unknown schemaVersion outright, so bumping
   * would make every older platform — including the far side of a
   * cross-cluster migration — refuse bundles it can otherwise read. Old
   * readers ignore this key; new readers prefer it and fall back to `sha256`.
   */
  snapshots: z.record(z.string(), z.string().regex(/^[0-9a-f]{8,64}$/)).optional(),
});

export const backupMetaComponentConfigSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  rowCount: z.number().int().nonnegative(),
});

export const backupMetaComponentSecretsSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  secretCount: z.number().int().nonnegative(),
  encryptionKeyId: z.string().regex(/^k\d+$/), // 'k1', 'k2', ...
});

/**
 * Per-database restic snapshots, keyed `<deploymentId>:<database>` — so DR and
 * a cross-cluster import can rebuild the component rows from meta.json alone.
 */
export const backupMetaComponentDatabasesSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  snapshots: z.record(z.string(), z.string().regex(/^[0-9a-f]{8,64}$/)),
});

export const backupMetaComponentsSchema = z.object({
  databases: backupMetaComponentDatabasesSchema.optional(),
  files: backupMetaComponentFilesSchema.optional(),
  mailboxes: backupMetaComponentMailboxesSchema.optional(),
  config: backupMetaComponentConfigSchema.optional(),
  secrets: backupMetaComponentSecretsSchema.optional(),
});

/**
 * Client account + subscription block carried in meta.json v2 so the
 * import flow can fully restore a deleted tenant without gunzipping
 * the config component.
 *
 * Field semantics:
 *   - `kubernetesNamespace` is captured but the import dialog can
 *     opt to derive a fresh one (typical when restoring across regions).
 *   - `nodeName` is captured so the operator can choose to pin
 *     to the same physical node, but the import dialog typically
 *     resets to "auto" so the scheduler picks an available node.
 *   - `*Override` fields are nullable; null = use plan default.
 */
export const backupMetaTenantSchema = z.object({
  name: z.string(),
  primaryEmail: z.string(),
  secondaryEmail: z.string().nullable(),
  status: z.string(), // tenant_status enum at capture time (active/suspended/archived)
  kubernetesNamespace: z.string(),
  regionId: uuidField,
  planId: uuidField,
  nodeName: z.string().nullable(),
  storageTier: z.string(), // 'local' | 'longhorn' | ...
  timezone: z.string().nullable(),
  storageLimitOverride: z.number().nullable(),
  cpuLimitOverride: z.number().nullable(),
  memoryLimitOverride: z.number().nullable(),
  maxSubUsersOverride: z.number().int().nullable(),
  maxMailboxesOverride: z.number().int().nullable(),
  // Bundles from before the application limit carry none: inherit the plan.
  maxApplicationsOverride: z.number().int().nullable().optional(),
  monthlyPriceOverride: z.number().nullable(),
  emailSendRateLimit: z.number().int().nullable(),
  subscriptionExpiresAt: z.string().nullable(),
  // Effective resource limits RESOLVED at capture time (override ?? plan
  // baseline). LOAD-BEARING for cross-cluster migration: the source plan's
  // definition is NOT in the bundle, so these let the destination pin the
  // tenant's real quotas as explicit overrides regardless of how ITS plans
  // are defined — keeping resources byte-identical across clusters. Nullable
  // + default null so legacy bundles (pre-2026-07-08) still parse.
  effectiveResources: z.object({
    cpuLimit: z.number(),
    memoryLimit: z.number(),
    storageLimit: z.number(),
    maxSubUsers: z.number().int(),
    maxMailboxes: z.number().int(),
    // Absent from bundles captured before the application limit existed.
    maxApplications: z.number().int().optional(),
    maxMailboxSizeMb: z.number().int(),
    emailHourlySendLimit: z.number().int(),
    emailDailySendLimit: z.number().int(),
    monthlyPriceUsd: z.number(),
  }).nullable().default(null),
  // Counts for the import-preview UI; never load-bearing for restore
  // (config component carries authoritative rows).
  counts: z.object({
    mailboxes: z.number().int().nonnegative(),
    domains: z.number().int().nonnegative(),
    deployments: z.number().int().nonnegative(),
  }),
});
export type BackupMetaTenant = z.infer<typeof backupMetaTenantSchema>;

export const backupMetaDomainSummarySchema = z.object({
  name: z.string(),
  status: z.string(),
});
export type BackupMetaDomainSummary = z.infer<typeof backupMetaDomainSummarySchema>;

export const backupMetaDeploymentSummarySchema = z.object({
  name: z.string(),
  catalogEntryId: uuidField,
  replicas: z.number().int().nonnegative(),
  status: z.string(),
});
export type BackupMetaDeploymentSummary = z.infer<typeof backupMetaDeploymentSummarySchema>;

export const backupMetaV2Schema = z.object({
  schemaVersion: z.literal(BACKUP_META_SCHEMA_VERSION),
  backupId: z.string().min(1),
  tenantId: uuidField,
  capturedAt: z.string().datetime(),
  platformVersion: z.string(),
  initiator: backupInitiatorSchema,
  systemTrigger: backupSystemTriggerSchema.nullable(),
  label: z.string().nullable(),
  components: backupMetaComponentsSchema,
  nodePlacement: z
    .object({
      preferredNode: z.string().nullable(),
      preferredRegion: z.string().nullable(),
    })
    .nullable(),
  expiresAt: z.string().datetime().nullable(),
  retentionDays: z.number().int().positive(),
  description: z.string().nullable(),
  // v2 additions:
  // `tenant` is required on FRESH captures (orchestrator always writes
  // it); legacy v1 bundles promoted via `parseMeta` carry `tenant: null`
  // so verify / export / restore-cart still work. The IMPORT endpoint
  // refuses any bundle whose meta has `tenant: null`.
  tenant: backupMetaTenantSchema.nullable(),
  domainsSummary: z.array(backupMetaDomainSummarySchema),
  deploymentsSummary: z.array(backupMetaDeploymentSummarySchema),
  /**
   * Which restic repository layout this bundle's components live in
   * (ADR-061). Absent means `per-component` — the historical
   * `restic-<component>/<tenantId>` split — which is exactly what every
   * bundle written before this field used, so no backfill is needed.
   *
   * Read by anything that has to BUILD a repo URI for an existing bundle:
   * restore, browse, export, retention, and the cross-cluster import that
   * has the target but not this platform's database.
   */
  repoLayout: z.enum(['per-component', 'per-tenant']).optional(),
});
export type BackupMetaV2 = z.infer<typeof backupMetaV2Schema>;

// Legacy aliases — keep the old type name working until every
// import site moves to BackupMetaV2 (single deploy cycle).
export const backupMetaV1Schema = backupMetaV2Schema;
export type BackupMetaV1 = BackupMetaV2;

// ─── Component info row (for admin UI listings) ──────────────────────────────

export const backupComponentInfoSchema = z.object({
  id: uuidField,
  component: backupComponentNameSchema,
  artifactName: z.string(),
  status: backupComponentStatusSchema,
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type BackupComponentInfo = z.infer<typeof backupComponentInfoSchema>;

// ─── Database logical-dump summary (per-bundle, operator surface) ────────────
//
// The capture takes a per-database LOGICAL dump (mysqldump / pg_dump /
// mongodump / sqlite .dump): that is the database's backup. The bundle's
// `files` component also copies each add-on database's on-disk directory, but
// it reads the live volume while the server runs, over minutes — that copy is
// NOT crash-consistent and is not guaranteed to restore. This block records
// the outcome per database; it is kept per database (database_backup_status)
// and an overdue one is alerted on.
//
// Per-database status:
//   - 'dumped'   → fresh consistent logical dump captured.
//   - 'degraded' → dump skipped for an expected reason (dump tool absent in a
//                  bring-your-own image, PVC too full to write the dump
//                  safely, engine unsupported for logical dump, a SQLite
//                  transaction still being written). The database still has
//                  no logical backup in this bundle. (A SQLite transaction
//                  left behind is rolled back on a copy and dumped.)
//   - 'failed'   → the dump command errored unexpectedly.
export const backupDatabaseDumpStatusSchema = z.enum(['dumped', 'degraded', 'failed']);
export type BackupDatabaseDumpStatus = z.infer<typeof backupDatabaseDumpStatusSchema>;

export const backupDatabaseDumpEntrySchema = z.object({
  /** Database name (SQL/mongo) or PVC-relative file path (sqlite). */
  name: z.string(),
  status: backupDatabaseDumpStatusSchema,
  sizeBytes: z.number().int().nonnegative().default(0),
  /** Present for degraded/failed — plain-English reason + remediation hint. */
  error: z.string().nullable().optional(),
  /**
   * The database's own restic snapshot (bundles from per-database snapshots
   * on). Absent for SQLite files and older bundles, whose dumps rode on the
   * files snapshot.
   */
  snapshotId: z.string().regex(/^[0-9a-f]{8,64}$/).optional(),
  /** The server's version when it was dumped (`SELECT VERSION()`, …). */
  serverVersion: z.string().max(200).optional(),
});

export const backupDatabaseDumpDeploymentSchema = z.object({
  /** Deployment id ('' for the synthetic sqlite grouping). */
  deploymentId: z.string(),
  deploymentName: z.string(),
  /** 'mariadb' | 'mysql' | 'postgresql' | 'mongodb' | 'sqlite' | null. */
  engine: z.string().nullable(),
  databases: z.array(backupDatabaseDumpEntrySchema),
});

export const backupDatabaseDumpsSchema = z.object({
  // 'ok'       → every discovered database has a fresh logical dump.
  // 'degraded' → at least one dump is degraded/failed: those databases have
  //              no reliable backup in this bundle.
  // 'none'     → the tenant has no add-on databases (nothing to dump).
  status: z.enum(['ok', 'degraded', 'none']),
  deployments: z.array(backupDatabaseDumpDeploymentSchema),
  /** Operator remediation, present iff status='degraded'. */
  remediation: z.string().nullable().optional(),
});
export type BackupDatabaseDumps = z.infer<typeof backupDatabaseDumpsSchema>;

// ─── Bundle summary + detail (admin/tenant list endpoints) ───────────────────

/**
 * Live status of the tenant this bundle belongs to. Computed at list
 * time via LEFT JOIN tenants on backup_jobs.tenant_id:
 *   - 'active' / 'suspended' / 'archived' → live row found
 *   - 'missing' → no row in tenants (tenant was deleted; bundle survives
 *     until its own retention sweep). Operator UI uses this to surface
 *     the "Restore from bundle" affordance with a different copy.
 */
export const bundleTenantStatusSchema = z.enum([
  'active',
  'suspended',
  'archived',
  'missing',
]);
export type BundleTenantStatus = z.infer<typeof bundleTenantStatusSchema>;

export const bundleSummarySchema = z.object({
  id: uuidField,
  tenantId: uuidField,
  tenantStatus: bundleTenantStatusSchema,
  /** name from tenants (null when tenantStatus='missing'). */
  tenantName: z.string().nullable(),
  initiator: backupInitiatorSchema,
  systemTrigger: backupSystemTriggerSchema.nullable(),
  status: backupJobStatusSchema,
  targetKind: backupTargetKindSchema,
  targetUri: z.string(),
  targetConfigId: uuidField.nullable(),
  /**
   * Admin views only: the target the bundle is stored on, and whether tenant
   * backups are bound to it now. A bundle on a target they are no longer
   * bound to still restores (read through a read-only source shim), but
   * Insula never deletes it there — not on request, not on expiry — so it
   * stays listed past its expiry date. Null when the bundle names no target
   * or the bound target could not be told.
   */
  targetPlacement: z.object({ name: z.string(), bound: z.boolean() }).nullable().optional(),
  label: z.string().nullable(),
  description: z.string().nullable(),
  /**
   * LOGICAL size of everything this bundle captured — what restic scanned
   * (`total_bytes_processed`), before dedup and compression. Surfaced as
   * "Bundle Size". Do NOT sum this across bundles to estimate storage: a
   * nightly bundle re-states the tenant's whole footprint, so 26 nightlies of
   * a 15 GB tenant sum to 452 GB of a repository that holds 15.
   */
  sizeBytes: z.number().int().nonnegative(),
  /**
   * Bytes this bundle actually ADDED to the restic repository
   * (`data_added_packed`, post-dedup and post-compression). Surfaced as
   * "Restic Size"; summing it across a tenant's bundles IS the repository
   * size, which is how the per-tenant repo total is accumulated.
   *
   * NULL = unknown, never 0: bundles captured before this shipped, and any
   * component whose Job log predates the field, have no figure to report.
   */
  resticAddedBytes: z.number().int().nonnegative().nullable(),
  retentionDays: z.number().int().positive(),
  expiresAt: z.string().nullable(),
  exportMode: z.string().nullable(),
  exportArtifact: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  /**
   * Per-database logical-dump outcome (null on bundles captured before this
   * field existed). Independent of `status`: a bundle can be `completed`
   * while `databaseDumps.status='degraded'`, and then the degraded databases
   * have no reliable backup in it (their data files are copied from the
   * running server). Recorded per database and alerted on when overdue.
   */
  databaseDumps: backupDatabaseDumpsSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BundleSummary = z.infer<typeof bundleSummarySchema>;

export const bundleDetailSchema = bundleSummarySchema.extend({
  components: z.array(backupComponentInfoSchema),
});
export type BundleDetail = z.infer<typeof bundleDetailSchema>;

export const bundleListResponseSchema = paginatedResponseSchema(bundleSummarySchema);
export type BundleListResponse = z.infer<typeof bundleListResponseSchema>;

// ─── Verify response (round-trip integrity report) ──────────────────────────
//
// POST /admin/tenant-bundles/{id}/verify reads every component back
// from the off-site target, decrypts secrets, decompresses config,
// and reports per-component health. No DB writes. Used by the admin
// panel "Verify" button + by integration tests to assert round-trip.

export const verifyBundleFilesComponentSchema = z.object({
  reachable: z.boolean(),
  sizeBytes: z.number().int().nonnegative(),
});

export const verifyBundleConfigComponentSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  rowCounts: z.record(z.string(), z.number().int().nonnegative()),
  parseError: z.string().nullable(),
});

export const verifyBundleSecretsComponentSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  encryptionKeyId: z.string(),
  secretCount: z.number().int().nonnegative(),
  decryptError: z.string().nullable(),
});

export const verifyBundleResponseSchema = z.object({
  bundleId: z.string(),
  meta: z.object({
    schemaVersion: z.number().int(),
    capturedAt: z.string(),
    platformVersion: z.string(),
    initiator: backupInitiatorSchema,
    retentionDays: z.number().int(),
    expiresAt: z.string().nullable(),
  }),
  components: z.object({
    files: verifyBundleFilesComponentSchema.optional(),
    config: verifyBundleConfigComponentSchema.optional(),
    secrets: verifyBundleSecretsComponentSchema.optional(),
  }),
});
export type VerifyBundleResponse = z.infer<typeof verifyBundleResponseSchema>;

// ─── Create bundle (admin/system initiator) ─────────────────────────────────

const componentToggleSchema = z.object({
  files: z.boolean().default(true),
  mailboxes: z.boolean().default(true),
  config: z.boolean().default(true),
  secrets: z.boolean().default(true),
});

export const createBundleSchema = z
  .object({
    tenantId: uuidField,
    initiator: backupInitiatorSchema.default('admin'),
    systemTrigger: backupSystemTriggerSchema.nullable().optional(),
    label: z.string().max(255).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
    retentionDays: z.number().int().positive().max(3650).optional(),
    components: componentToggleSchema.partial().optional(),
    targetConfigId: uuidField.nullable().optional(),
    // Optional GDPR-export wrapper (tenant initiator only).
    exportMode: z.literal('data_export').optional(),
    exportPassphrase: z.string().min(12).max(256).optional(),
    // When true, the route returns immediately with status='running'
    // and the orchestrator continues in the background. The caller
    // polls GET /admin/tenant-bundles/:id for per-component progress.
    // Default false preserves the synchronous behaviour the
    // integration harness depends on.
    async: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.exportMode === undefined ||
      (input.initiator === 'tenant' && !!input.exportPassphrase),
    { message: 'exportMode=data_export requires initiator=tenant and exportPassphrase' },
  );
export type CreateBundleInput = z.infer<typeof createBundleSchema>;

// ─── Schedule (per-tenant cron) ──────────────────────────────────────────────

export const tenantBackupScheduleFrequencySchema = z.enum(['daily', 'weekly', 'monthly']);
export type TenantBackupScheduleFrequency = z.infer<typeof tenantBackupScheduleFrequencySchema>;

export const tenantBackupScheduleSchema = z.object({
  tenantId: uuidField,
  enabled: z.boolean(),
  frequency: tenantBackupScheduleFrequencySchema,
  hourOfDayUtc: z.number().int().min(0).max(23),
  dayOfWeek: z.number().int().min(0).max(6).nullable(),
  dayOfMonth: z.number().int().min(1).max(28).nullable(),
  retentionDays: z.number().int().positive(),
  lastRunAt: z.string().nullable(),
  lastRunStatus: backupJobStatusSchema.nullable(),
});
export type TenantBackupSchedule = z.infer<typeof tenantBackupScheduleSchema>;

export const updateTenantBackupScheduleSchema = z.object({
  enabled: z.boolean().optional(),
  frequency: tenantBackupScheduleFrequencySchema.optional(),
  hourOfDayUtc: z.number().int().min(0).max(23).optional(),
  dayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
  dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
  retentionDays: z.number().int().positive().optional(),
});
export type UpdateTenantBackupScheduleInput = z.infer<typeof updateTenantBackupScheduleSchema>;

/**
 * Per-tenant schedule summary, joined with the tenant's display name
 * for the global Tenant Backup admin page (operator never wants a
 * row that says "schedule for 4f3a-…-c2"). Returned by
 * GET /admin/backup-schedules.
 */
export const backupScheduleSummarySchema = tenantBackupScheduleSchema.extend({
  /** tenants.business_name for display. Nullable if the tenant row was
   * deleted but the schedule row hasn't been cascaded yet — operator
   * sees "(deleted)" so they can clean up. */
  businessName: z.string().nullable(),
});
export type BackupScheduleSummary = z.infer<typeof backupScheduleSummarySchema>;

export const listBackupSchedulesResponseSchema = z.object({
  data: z.array(backupScheduleSummarySchema),
});
export type ListBackupSchedulesResponse = z.infer<typeof listBackupSchedulesResponseSchema>;

// ─── Coverage report (BundleComponent registry + drift) ──────────────────────
//
// GET /admin/tenant-bundles/coverage returns the static registry of
// what each component claims to capture, plus a runtime drift report
// that compares declared coverage to the actual DB schema. Powers the
// operator "Coverage" tab on the Tenant Backup admin page.

export const componentOwnershipSchema = z.object({
  name: backupComponentNameSchema,
  description: z.string(),
  tables: z.array(z.string()),
  pvcs: z.array(z.string()),
  secretTypes: z.array(z.string()),
  externalResources: z.array(z.string()),
});
export type ComponentOwnership = z.infer<typeof componentOwnershipSchema>;

export const bundleCoverageResponseSchema = z.object({
  components: z.array(componentOwnershipSchema),
  drift: z.object({
    /** Tables claimed by no component AND not in the documented
     *  exclusion list — these are real coverage gaps. */
    orphanTables: z.array(z.object({ table: z.string() })),
    /** Tables intentionally outside any component, with the
     *  documented reason (audit logs, billing, transient state). */
    excludedTables: z.array(z.object({
      table: z.string(),
      reason: z.string(),
    })),
    ownedTableCount: z.number().int().nonnegative(),
    totalTenantTables: z.number().int().nonnegative(),
  }),
});
export type BundleCoverageResponse = z.infer<typeof bundleCoverageResponseSchema>;

/**
 * A tenant that can be restored from its off-site bundles — including one that
 * has been DELETED: its bundles are kept for the deleted-tenant retention
 * window, and this is how an operator still finds it by name.
 * GET /api/v1/admin/tenant-bundles/recoverable-tenants → data: RecoverableTenant[]
 */
export const recoverableTenantSchema = z.object({
  tenantId: z.string(),
  /** The tenant's name; for a deleted tenant the name it had (or its namespace slug for older deletes). */
  name: z.string(),
  deleted: z.boolean(),
  /** When it was deleted; null for a live tenant or when unknown. */
  deletedAt: z.string().nullable(),
  /** Restorable bundles (completed or partial, not expired). */
  bundleCount: z.number().int().nonnegative(),
  newestBundleAt: z.string(),
  /** The newest COMPLETED bundle — what a recover uses when none is chosen. Null if only partial ones remain. */
  newestCompletedBundleId: z.string().nullable(),
  /** When the last restorable bundle expires; null when at least one is kept with no expiry. */
  keptUntil: z.string().nullable(),
});
export type RecoverableTenant = z.infer<typeof recoverableTenantSchema>;

/** A bundle's part as the progress views get it: without the checksum. */
export const bundleProgressComponentSchema = backupComponentInfoSchema.omit({ sha256: true });
export type BundleProgressComponent = z.infer<typeof bundleProgressComponentSchema>;

/** GET /tenants/:tenantId/bundles/:id/status: what a progress view polls. */
export const bundleProgressResponseSchema = z.object({
  bundle: z.object({
    id: z.string(),
    tenantId: z.string(),
    status: backupJobStatusSchema,
    sizeBytes: z.number(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    lastError: z.string().nullable(),
  }),
  components: z.array(bundleProgressComponentSchema),
});
export type BundleProgressResponse = z.infer<typeof bundleProgressResponseSchema>;

export const adminBundleResponseSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  tenantName: z.string().nullable(),
  status: backupJobStatusSchema,
  sizeBytes: z.number(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  components: z.array(bundleProgressComponentSchema),
  databaseDumps: backupDatabaseDumpsSchema.nullable(),
});
export type AdminBundleResponse = z.infer<typeof adminBundleResponseSchema>;

export const verifyAllBundlesResponseSchema = z.object({
  summary: z.object({
    total: z.number(),
    passed: z.number(),
    failed: z.number(),
    skipped: z.number(),
  }),
  results: z.array(z.object({
    bundleId: z.string(),
    status: z.enum(['passed', 'failed', 'skipped']),
    reason: z.string().optional(),
    durationMs: z.number(),
  })),
});
export type VerifyAllBundlesResponse = z.infer<typeof verifyAllBundlesResponseSchema>;

/** What an export of the bundle would read, and whether it can start now. */
export const bundleExportPreflightResponseSchema = z.object({
  bundleId: z.string(),
  bundleStatus: z.string(),
  components: z.array(z.object({
    component: z.string(),
    artifactName: z.string(),
    sizeBytes: z.number(),
    source: z.enum(['restic', 'object']),
  })),
  totalBytes: z.number(),
  needsRestic: z.boolean(),
  capture: z.object({
    inFlight: z.number(),
    cap: z.number(),
    slotsFree: z.number(),
    thisBundleCapturing: z.boolean(),
  }),
  blocked: z.boolean(),
  warnings: z.array(z.string()),
});
export type BundleExportPreflightResponse = z.infer<typeof bundleExportPreflightResponseSchema>;

export const backupRunNowResponseSchema = z.object({
  bundleId: z.string(),
  status: z.string(),
  message: z.string(),
});
export type BackupRunNowResponse = z.infer<typeof backupRunNowResponseSchema>;

import { z } from 'zod';
import { tenantPlacementSummarySchema } from './tenant-placement.js';
import { cpuTierSchema } from './cpu-migration.js';
import { tenantStatusEnum, storageLifecycleStateEnum, uuidField, paginatedResponseSchema, identityEmailSchema } from './shared.js';
import { provisioningStatusEnum } from './provisioning.js';

// ─── E.164 phone number ─────────────────────────────────────────────────────
//
// ITU-T E.164: leading +, country code starting with non-zero digit,
// total length 2–16 chars (i.e. 1–15 digits after the +). Backend
// performs stricter validation (libphonenumber) on top of this regex.
export const e164Regex = /^\+[1-9]\d{1,14}$/;
export const phoneE164Schema = z.string().regex(e164Regex, 'phone must be ITU-T E.164 format, e.g. +14155552671');

// ─── Tenant storage tier ────────────────────────────────────────────────────
export const tenantStorageTierEnum = z.enum(['local', 'ha']);
export type TenantStorageTier = z.infer<typeof tenantStorageTierEnum>;

// ─── Billing address ────────────────────────────────────────────────────────
//
// Two address fields are tracked separately:
//   streetAddress — the tenant's physical/visit address (where servers,
//                   office, or registered headquarters are located)
//   postalAddress — the tenant's mailing address (P.O. Box, billing
//                   correspondence). May equal streetAddress.
// Both are required at create time.
export const billingAddressInputSchema = z.object({
  street_address: z.string().min(1).max(500),
  postal_address: z.string().min(1).max(500),
  city: z.string().min(1).max(200),
  country: z.string().min(2).max(100),
});

export const billingAddressResponseSchema = z.object({
  streetAddress: z.string(),
  postalAddress: z.string(),
  city: z.string(),
  country: z.string(),
});
export type BillingAddress = z.infer<typeof billingAddressResponseSchema>;

// ─── Input Schemas (what the frontend sends) ────────────────────────────────

export const createTenantSchema = z.object({
  // Display name of the tenant organisation (was "company_name").
  name: z.string().min(1).max(255),
  // Person's name for billing / primary contact (separate from
  // organisation name). Optional at the API layer — admin-panel
  // CreateTenantModal enforces it client-side via HTML required;
  // service-to-service callers (integration tests, scripted creates)
  // can omit and backfill later.
  contact_name: z.string().min(1).max(255).optional(),
  primary_email: identityEmailSchema,
  secondary_email: z.string().email().optional(),
  // Phone + billing address: same optional-at-API treatment as
  // contact_name. DB columns are nullable; UI enforces required.
  phone_e164: phoneE164Schema.optional(),
  billing_address: billingAddressInputSchema.optional(),
  plan_id: uuidField,
  // region_id is optional on input. The backend auto-assigns the
  // platform-apex region (system_settings.platform_apex_region_id)
  // when omitted, which is the only path exposed through the UI.
  region_id: uuidField.optional(),
  subscription_expires_at: z.string().datetime().optional(),
  // Optional: admin can override the system default timezone per tenant.
  // Any IANA zone. When absent, the service falls back to the system
  // default (SystemSettings.timezone, itself defaulting to UTC).
  timezone: z.string().min(1).max(50).optional(),
  // M5: optional worker pin at provisioning time. The admin UI
  // presents free-resource-ranked options; unset = default scheduler.
  // Renamed from worker_node_name → node_name as part of the
  // tenant rename.
  node_name: z.string().min(1).max(253).optional(),
  // M7: tenant storage tier. 'local' (1 replica, cheap) is the default;
  // 'ha' requests 2 replicas via longhorn-tenant-ha. Enabling HA on an
  // existing tenant doesn't migrate the PVC — operator must run the
  // storage-migration flow (future).
  storage_tier: tenantStorageTierEnum.optional(),
/**
 * ★ .strict() — an unknown key is REFUSED, not quietly dropped.
 *
 * Zod's default is to strip what a schema does not declare, so a create
 * carrying a field this schema has never had returned 201 with that field
 * silently discarded. The per-tenant limit overrides are the ones that bit:
 * they live on updateTenantSchema, not here, so
 * `POST /tenants {..., cpu_limit_override: 2}` created a tenant on the
 * PLAN's limits and said nothing. integration-burstable-qos.sh had been
 * announcing "Starter plan + 2-CPU override" and creating a 0.25-core tenant
 * for as long as it has existed.
 *
 * Refusing is the kinder failure: every caller making that mistake finds out
 * at once, rather than each discovering it later as a quota that does not
 * match what they asked for. Overrides remain settable — by PATCH, against
 * updateTenantSchema, which is where they are declared.
 */
}).strict();

export const updateTenantSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  contact_name: z.string().min(1).max(255).optional(),
  primary_email: identityEmailSchema.optional(),
  secondary_email: z.string().email().nullable().optional(),
  phone_e164: phoneE164Schema.optional(),
  billing_address: billingAddressInputSchema.optional(),
  status: tenantStatusEnum.optional(),
  plan_id: uuidField.optional(),
  subscription_expires_at: z.string().datetime().nullable().optional(),
  /**
   * ADR-062. Same override shape as every other plan property: null means
   * inherit the plan. There is no cores override — `cpu_limit_override` was
   * retired with the plan's cores; a tenant's CPU is its share and ceiling.
   */
  cpu_tier_override: cpuTierSchema.nullable().optional(),
  cpu_burst_cores_override: z.number().min(0.1).max(256).nullable().optional(),
  memory_limit_override: z.number().min(0.1).max(256).nullable().optional(),
  storage_limit_override: z.number().min(1).max(10000).nullable().optional(),
  /** Per-tenant monthly bandwidth cap override (GB). null = inherit plan. */
  bandwidth_limit_override: z.number().int().min(1).max(1_000_000).nullable().optional(),
  // null = inherit from the plan's max_sub_users. 0 = no sub-users.
  // The plan-level field has always allowed 0; the override rejecting it
  // was an asymmetry, not a policy.
  max_sub_users_override: z.number().int().min(0).max(100).nullable().optional(),
  // Per-tenant mailbox count override. null = inherit from the plan's
  // max_mailboxes. 0 = mail off for this tenant: no mailbox can be
  // created and email cannot be enabled on a new domain. Suspending the
  // tenant (tenant.status) is the bigger hammer — it stops everything,
  // not just mail — so 0 has to be expressible here.
  max_mailboxes_override: z.number().int().min(0).max(10000).nullable().optional(),
  // Per-tenant application count override. null = inherit the plan's
  // max_applications; 0 = no applications for this tenant.
  max_applications_override: z.number().int().min(0).max(1000).nullable().optional(),
  // Per-tenant max mailbox SIZE override (MB). null = inherit from the
  // plan's max_mailbox_size_mb.
  max_mailbox_size_mb_override: z.number().int().min(50).max(102400).nullable().optional(),
  monthly_price_override: z.number().min(0).max(99999).nullable().optional(),
  // Per-tenant email send rate limit override (messages/hour).
  // null = inherit from the plan's email_hourly_send_limit. 0 = blocked.
  email_send_rate_limit: z.number().int().min(0).max(1000000).nullable().optional(),
  // Per-tenant daily send limit override (messages/day).
  // null = inherit from the plan's email_daily_send_limit. 0 = blocked.
  email_send_rate_limit_daily: z.number().int().min(0).max(10000000).nullable().optional(),
  // Outbound-mail suspension (narrower than tenant suspension —
  // receiving and webmail keep working). Manual admin lever behind
  // complaint alerts (R4 notify-only).
  email_outbound_suspended: z.boolean().optional(),
  timezone: z.string().min(1).max(50).nullable().optional(),
  // M5: re-assign the tenant to a different worker. A subsequent
  // deployment revision (M6 migration flow) actually moves the pods.
  node_name: z.string().min(1).max(253).nullable().optional(),
  // M7: toggle tenant HA. Flipping 'local' → 'ha' on a provisioned
  // tenant marks the intent but doesn't move existing data.
  storage_tier: tenantStorageTierEnum.optional(),
  // Status-driven lifecycle: when status flips to 'archived' (from
  // 'suspended' only) the storage-lifecycle archiveTenant orchestrator takes
  // the tenant's final full bundle and tears the tenant down. This is how
  // long that bundle is kept; when it expires the tenant is deleted. Falls
  // back to the platform setting `storage.retention.pre_archive_days`
  // (default 90). Ignored on every status that isn't 'archived'.
  archive_retention_days: z.number().int().min(1).max(3650).optional(),
  // Keep the archive's bundle until the tenant is deleted by hand: no
  // expiry, and so no automatic delete. Wins over archive_retention_days.
  archive_never_expires: z.boolean().optional(),
  // Notification-system Phase 1: when true, the lifecycle hook
  // `notify-tenant-on-transition` skips the tenant-facing notification
  // for this transition. Admin toolbar checkbox "Notify tenant" inverts
  // this — default UI state is to notify. Has no effect for status
  // values that don't trigger a notification (e.g. 'pending').
  suppressTenantNotification: z.boolean().optional(),
  // Destructive shrink consent. Reducing storage_limit_override or
  // switching to a smaller-storage plan_id requires snapshot →
  // recreate-PVC → restore (filesystems can't shrink in place safely).
  // Default-false safety belt: PATCH that lowers storage without this
  // flag is rejected with STORAGE_RESIZE_REQUIRED. Setting true opts
  // into the destructive path; the orchestrator still verifies the
  // current usedBytes fits in the new size with a 10% buffer.
  confirm_destructive_shrink: z.boolean().optional(),
  // Phase A.1 of backup UI consolidation: per-tenant override of the
  // plan's include_in_scheduled_bundles. null clears the override
  // (tenant inherits the plan default); true/false explicitly opt
  // in/out regardless of plan.
  include_in_scheduled_bundles_override: z.boolean().nullable().optional(),
  // Per-tenant override of the plan's allow_custom_containers (ADR-036).
  // null clears the override (inherit plan default); true/false explicitly
  // opt in/out regardless of plan. Migration 0078.
  allow_custom_containers_override: z.boolean().nullable().optional(),
});

// ─── Response Schemas (what the backend returns) ─────────────────────────────

/**
 * A point in time as the wire carries it: ISO 8601 with a zone. A timestamp
 * read with raw SQL arrives as Postgres text ("2026-01-31 10:00:00") unless the
 * handler converts it, and a browser reads that in its own time zone.
 */
const isoDateTime = z.iso.datetime({ offset: true });

export const tenantResponseSchema = z.object({
  id: uuidField,
  name: z.string(),
  // Null on a tenant created without them (the API accepts that).
  contactName: z.string().nullable(),
  primaryEmail: z.string(),
  secondaryEmail: z.string().nullable(),
  phoneE164: z.string().nullable(),
  billingAddress: billingAddressResponseSchema.nullable(),
  kubernetesNamespace: z.string(),
  planId: uuidField,
  // The hosting plan's display name. Present on the admin list rows (joined
  // server-side for the Plan column); null when the plan row no longer exists.
  planName: z.string().nullable().optional(),
  // SYSTEM tenant flag (ADR-040). True on exactly one row — the
  // platform-owned tenant that owns the apex domain and the reserved
  // mailbox space. UI uses this to render a "SYSTEM" pill, hide
  // destructive actions, and exclude the row from bulk-select.
  isSystem: z.boolean(),
  // regionId is always populated on the response (server auto-fills
  // platform apex on create when the client omits it). The UI hides
  // the field; it's surfaced here for API clients that need it.
  regionId: uuidField,
  status: tenantStatusEnum,
  // Orthogonal storage-lifecycle state. `idle` is the common case; any
  // other value means an orchestrator is currently operating on the PVC.
  storageLifecycleState: storageLifecycleStateEnum.optional(),
  // Kept out of automatic archive and delete (Platform → Tenant Lifecycle
  // Hooks). Changed through PUT /admin/lifecycle/automation/tenants/:id.
  lifecycleAutomationExempt: z.boolean().optional(),
  provisioningStatus: provisioningStatusEnum,
  cpuLimitOverride: z.string().nullable(),
  // ADR-062. numeric columns arrive as strings; the enum does not.
  cpuTierOverride: cpuTierSchema.nullable().optional(),
  cpuBurstCoresOverride: z.string().nullable().optional(),
  cpuSchedulingMode: z.enum(['legacy', 'tiered']).optional(),
  cpuMigratedAt: isoDateTime.nullable().optional(),
  memoryLimitOverride: z.string().nullable(),
  storageLimitOverride: z.string().nullable(),
  bandwidthLimitOverride: z.number().nullable().optional(),
  bandwidthGbUsed: z.string().nullable().optional(), // numeric column → string
  bandwidthCapped: z.boolean().nullable().optional(),
  bandwidthCycleStart: isoDateTime.nullable().optional(),
  bandwidthCappedAt: isoDateTime.nullable().optional(),
  maxSubUsersOverride: z.number().nullable(),
  maxMailboxesOverride: z.number().nullable().optional(),
  maxApplicationsOverride: z.number().nullable().optional(),
  maxMailboxSizeMbOverride: z.number().nullable().optional(),
  monthlyPriceOverride: z.string().nullable(),
  emailSendRateLimit: z.number().nullable().optional(),
  // R6 PR 1: daily send-limit override + outbound-mail suspension lever.
  emailSendRateLimitDaily: z.number().nullable().optional(),
  emailOutboundSuspended: z.boolean().optional(),
  // Per-tenant override of the plan's allow_custom_containers (ADR-036).
  // null = inherit plan default. Migration 0078.
  allowCustomContainersOverride: z.boolean().nullable().optional(),
  // Per-tenant override of the plan's include_in_scheduled_bundles.
  // null = inherit plan default.
  includeInScheduledBundlesOverride: z.boolean().nullable().optional(),
  timezone: z.string().nullable().optional(),
  activeStorageOpId: z.string().nullable().optional(),
  // M5: current worker pin (k8s node name) or null for default scheduler.
  // Renamed from workerNodeName → nodeName as part of the tenant rename.
  nodeName: z.string().nullable().optional(),
  // M7: current tenant storage tier.
  storageTier: tenantStorageTierEnum.optional(),
  // Where the tenant actually is versus its primary node (nodeName). Present
  // on the admin list rows; null until the placement reconciler has seen it.
  placement: tenantPlacementSummarySchema.nullable().optional(),
  createdBy: z.string().nullable(),
  // The creating user as a person: full name, else email. Present on the
  // detail read (GET /tenants/:id); null when `createdBy` resolves to no user
  // (unset, a platform process such as `system`, or a since-deleted user).
  createdByName: z.string().nullable().optional(),
  subscriptionExpiresAt: isoDateTime.nullable(),
  suspendedAt: isoDateTime.nullable().optional(),
  archivedAt: isoDateTime.nullable().optional(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  // Online-grow side-effect metadata: when PATCH /tenants/:id grows
  // storage_limit_override (or switches to a larger plan), the
  // updateTenant handler kicks off the storage-lifecycle online-grow
  // orchestrator and surfaces the operation id here so the UI can
  // open a progress modal. Absent on every other update.
  storageGrowOperationId: z.string().nullable().optional(),
  // Status-driven lifecycle side-effects (collapse phase). When the
  // PATCH transitions tenant.status, the storage-lifecycle orchestrator
  // attached to that transition emits an op id here so the UI can
  // poll progress. Each is mutually exclusive with the others on a
  // single PATCH:
  //   * status=archived (when not currently archived) → archiveTenant
  //     returns storageArchiveOperationId
  //   * status=active (from archived) → restoreArchivedTenant returns
  //     storageRestoreOperationId
  //   * status=suspended/active (non-archive) → operations are
  //     synchronous today (cascades, not orchestrators), so the
  //     response normally omits these fields
  storageArchiveOperationId: z.string().nullable().optional(),
  storageRestoreOperationId: z.string().nullable().optional(),
  // Destructive shrink side-effect: present when PATCH lowers storage
  // and includes confirm_destructive_shrink:true. Orchestrator runs
  // snapshot → recreate-PVC → restore; UI polls this id like the grow
  // op id and renders the same progress modal.
  storageShrinkOperationId: z.string().nullable().optional(),
  // The op id of a suspend or resume started by the PATCH.
  storageOperationId: z.string().nullable().optional(),
  // The task re-provisioning the tenant's workloads after the PATCH.
  reprovisionTaskId: z.string().nullable().optional(),
});

/**
 * A row of GET /tenants. NOT the whole tenant: the list leaves out the contact,
 * the billing address, every limit override and the bandwidth state. Read
 * GET /tenants/:id for those.
 */
export const tenantListRowSchema = tenantResponseSchema.pick({
  id: true,
  name: true,
  primaryEmail: true,
  secondaryEmail: true,
  kubernetesNamespace: true,
  planId: true,
  planName: true,
  regionId: true,
  status: true,
  provisioningStatus: true,
  storageLifecycleState: true,
  isSystem: true,
  createdBy: true,
  subscriptionExpiresAt: true,
  nodeName: true,
  storageTier: true,
  placement: true,
  createdAt: true,
  updatedAt: true,
}).required();
export type TenantListRow = z.infer<typeof tenantListRowSchema>;

export const tenantListResponseSchema = paginatedResponseSchema(tenantListRowSchema);

// POST /api/v1/tenants returns the core of the created tenant plus the
// auto-created tenant_admin user's one-shot generated password. The
// `tenantUser` block is only present on the create response.
export const createTenantResponseSchema = tenantResponseSchema.pick({
  id: true,
  name: true,
  contactName: true,
  primaryEmail: true,
  secondaryEmail: true,
  phoneE164: true,
  billingAddress: true,
  kubernetesNamespace: true,
  planId: true,
  regionId: true,
  status: true,
  storageTier: true,
  nodeName: true,
  isSystem: true,
  createdAt: true,
}).required().extend({
  tenantUser: z.object({
    id: z.string(),
    email: z.string(),
    generatedPassword: z.string(),
  }),
});
export type CreateTenantResponse = z.infer<typeof createTenantResponseSchema>;

// ─── Types ───────────────────────────────────────────────────────────────────

export type CreateTenantInput = z.infer<typeof createTenantSchema>;
export type UpdateTenantInput = z.infer<typeof updateTenantSchema>;
export type TenantResponse = z.infer<typeof tenantResponseSchema>;
export type TenantListResponse = z.infer<typeof tenantListResponseSchema>;

/** `data` of DELETE /tenants/:id. Null when nothing had to be torn down. */
export const deleteTenantResponseDataSchema = z.object({
  transitionId: z.string().nullable(),
});
export type DeleteTenantResponseData = z.infer<typeof deleteTenantResponseDataSchema>;

/**
 * An open, self-clearing condition of a tenant (mailbox quota, expiry,
 * bandwidth cap), read back from the state the notifications fire from.
 */
export const tenantIssueSchema = z.object({
  tenantId: z.string(),
  kind: z.string(),
  severity: z.enum(['warning', 'critical']),
  /** The thing that is wrong: a mailbox address, a resource name. */
  objectLabel: z.string(),
  /** One line a human can act on. */
  detail: z.string(),
  /** Where this gets fixed, in the admin panel. */
  actionPath: z.string(),
  /** When the condition was first observed, ISO. Null when not tracked. */
  since: isoDateTime.nullable(),
});
export type TenantIssue = z.infer<typeof tenantIssueSchema>;

/** `data` of GET /tenants/issues: the issues by tenant id. */
export const tenantIssuesByTenantSchema = z.record(z.string(), z.array(tenantIssueSchema));
export type TenantIssuesByTenant = z.infer<typeof tenantIssuesByTenantSchema>;

// PVC node placement (GET /api/v1/tenants/:id/storage-placement).
// Read by the Storage Lifecycle card so the operator sees which
// node currently hosts the tenant's data + the volume's health.
//
// Health surface (added 2026-04-28): engineConditions surfaces the
// True-status entries from Longhorn Volume.status.conditions[]
// (filtered to abnormal ones — Restore, OfflineRebuilding, etc.;
// Scheduled==True is the healthy case and is filtered out).
// replicasHealthy/Expected expose the live vs desired replica count
// directly so a UI can flag degradation even when robustness lags.
// fsType is sourced from PV.spec.csi.volumeAttributes (the SC's
// fsType param flows through here at PV creation).
export const tenantStoragePlacementSchema = z.object({
  pvcs: z.array(z.object({
    namespace: z.string(),
    pvcName: z.string(),
    volumeName: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    usedBytes: z.number().int().nonnegative().default(0),
    allocatedBytes: z.number().int().nonnegative().default(0),
    state: z.string().nullable(),
    robustness: z.string().nullable(),
    replicaNodes: z.array(z.string()).default([]),
    engineConditions: z.array(z.object({
      type: z.string(),
      reason: z.string().nullable(),
      message: z.string().nullable(),
    })).default([]),
    replicasHealthy: z.number().int().nonnegative().default(0),
    replicasExpected: z.number().int().nonnegative().default(1),
    lastBackupAt: z.string().nullable(),
    fsType: z.string().nullable(),
    frontendState: z.string().nullable(),
  })).default([]),
});
export type TenantStoragePlacement = z.infer<typeof tenantStoragePlacementSchema>;
export type TenantStoragePlacementRow = TenantStoragePlacement['pvcs'][number];

// ─── Tenant bandwidth usage (GET /tenants/:id/bandwidth) ────────────────────
// Month-to-date egress vs the effective monthly limit + cap state. Tenant-
// readable (tenant-panel Resource Usage card); admin surfaces edit the limit.
export const tenantBandwidthUsageSchema = z.object({
  usedGb: z.number(),
  limitGb: z.number(),
  usedPct: z.number(),
  capped: z.boolean(),
  cycleStart: z.string().nullable(),
  source: z.enum(['override', 'plan', 'default']),
});
export type TenantBandwidthUsage = z.infer<typeof tenantBandwidthUsageSchema>;

// ─── Bulk actions (ROADMAP R29a) ───────────────────────────────────────
//
// Authored from what the HANDLER reads, not from what the panel sends.
// Id columns are `varchar(36)` — UUID-shaped but not UUID-constrained — so
// these mirror the column rather than asserting `.uuid()`: a schema stricter
// than the storage rejects ids the platform itself is able to mint.

export const bulkTenantActionSchema = z.object({
  tenant_ids: z.array(z.string().min(1).max(36)),
  action: z.enum(['suspend', 'reactivate']),
});
export type BulkTenantAction = z.infer<typeof bulkTenantActionSchema>;

export const bulkDeleteTenantsSchema = z.object({
  tenant_ids: z.array(z.string().min(1).max(36)).min(1),
});
export type BulkDeleteTenants = z.infer<typeof bulkDeleteTenantsSchema>;

const bulkTenantItemResultSchema = z.object({
  id: z.string(),
  /** Lifecycle transition the request dispatched; null on error or skip. */
  transitionId: z.string().nullable(),
  error: z.string().optional(),
});
export type BulkTenantItemResult = z.infer<typeof bulkTenantItemResultSchema>;

/**
 * Response of POST and DELETE /admin/tenants/bulk. `bulkOpId` is stamped on
 * every transition the call dispatched, so
 * GET /admin/lifecycle/bulk-ops/:bulkOpId returns their hook runs.
 */
export const bulkTenantResultSchema = z.object({
  bulkOpId: z.string(),
  succeeded: z.array(bulkTenantItemResultSchema),
  failed: z.array(bulkTenantItemResultSchema),
});
export type BulkTenantResult = z.infer<typeof bulkTenantResultSchema>;

/** `placement` filter values that are not a node: no pin, and off where it belongs. */
export const TENANT_PLACEMENT_FILTER = { auto: 'auto', misplaced: 'misplaced' } as const;

/**
 * GET /tenants filters — the admin Tenants page's "Filter by". Each narrows the
 * list and its total on the server, so a filter holds across pages, sorts and
 * the "All" rows per page. Combined with `search`, both must match.
 */
export const tenantListFiltersSchema = z.object({
  status: tenantStatusEnum.optional(),
  /**
   * `auto`: no node pin. `misplaced`: off its primary node, or an Auto tenant
   * whose pods and data are apart. Anything else is a node's Kubernetes name:
   * tenants pinned to it, or actually running there while off their own node.
   */
  placement: z.string().min(1).max(253).optional(),
  /**
   * A node's Kubernetes name: the tenants actually on it now, as the placement
   * reconciler last saw them (where they run, else where their data is),
   * whatever their pin. This is how an Auto tenant is found by its node.
   */
  activePlacement: z.string().min(1).max(253).optional(),
  tier: tenantStorageTierEnum.optional(),
  /** A hosting plan's id. */
  plan: z.string().min(1).max(64).optional(),
});
export type TenantListFilters = z.infer<typeof tenantListFiltersSchema>;

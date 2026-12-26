import { z } from 'zod';
import { cpuTierSchema } from './cpu-migration.js';

export const createPlanSchema = z.object({
  code: z.string().min(1).max(100),
  name: z.string().min(1).max(255),
  description: z.string().max(500).optional(),
  /**
   * CPU is a SHARE and a CEILING (ADR-062): the tier decides what a workload
   * gets when the machine is contended (omitted = the default, `high`), and
   * the burst ceiling is the most one application may use. There is no cores
   * parameter — `cpu_limit` was retired, and an update that sends it is
   * refused as an unknown key.
   */
  cpu_tier: cpuTierSchema.nullable().optional(),
  cpu_burst_cores: z.number().min(0.1).max(256),
  memory_limit: z.string().min(1).max(20),
  storage_limit: z.string().min(1).max(20),
  /** Monthly data-transfer cap in GB (default 100 when omitted). */
  bandwidth_gb_limit: z.number().int().min(1).max(1_000_000).optional(),
  monthly_price_usd: z.string().min(1).max(20),
  max_sub_users: z.number().int().min(0).max(100).optional(),
  max_mailboxes: z.number().int().min(0).max(10000).optional(),
  // How many applications a tenant may have — catalog apps, custom containers
  // and compose stacks, stopped ones included (application-limits.ts).
  // Omitted on create -> DB default. Per-tenant override:
  // tenants.max_applications_override.
  max_applications: z.number().int().min(0).max(1000).optional(),
  // Per-plan ceiling on an INDIVIDUAL mailbox's size (MB). Defaults the
  // quota of new mailboxes and caps quota edits. Omitted on create -> DB
  // default 1024 (1 GiB). Per-tenant override:
  // tenants.max_mailbox_size_mb_override.
  max_mailbox_size_mb: z.number().int().min(50).max(102400).optional(),
  // R6 PR 1: plan-level outbound send limits (messages/hour and
  // messages/day). Omitted on create -> DB defaults 50/h + 100/d.
  // Per-tenant overrides: tenants.email_send_rate_limit(_daily).
  email_hourly_send_limit: z.number().int().min(0).max(1000000).optional(),
  email_daily_send_limit: z.number().int().min(0).max(10000000).optional(),
  // Plan-level toggle for the ADR-036 custom-container (bring-your-own image)
  // path. Omitted on create -> DB default FALSE (no plan grants it unless an
  // admin opts in). Per-tenant override: tenants.allow_custom_containers_override.
  allow_custom_containers: z.boolean().optional(),
  features: z.record(z.string(), z.unknown()).optional().default({}),
});

export const updatePlanSchema = createPlanSchema.partial().extend({
  /**
   * A smaller `storage_limit` is refused (409 PLAN_STORAGE_SHRINK_AFFECTS_TENANTS)
   * while provisioned tenants follow the plan, because changing a plan never
   * shrinks a volume. `true` keeps those tenants at the current size as a
   * limit of their own, and the plan changes for everyone else.
   */
  keep_tenant_storage: z.boolean().optional(),
}).strict();

/**
 * What a `storage_limit` edit did to the tenants that follow the plan, returned
 * as `tenantStorage` beside the updated plan. A larger limit grows their
 * volumes online (`grown`); `failed` names the tenants whose grow could not
 * start. A smaller one kept with `keep_tenant_storage` reports them as `kept`.
 */
export const planTenantStorageSchema = z.object({
  grown: z.number().int(),
  kept: z.number().int(),
  failed: z.array(z.object({ tenantId: z.string(), name: z.string(), reason: z.string() })),
});
export type PlanTenantStorage = z.infer<typeof planTenantStorageSchema>;

export type CreatePlanInput = z.infer<typeof createPlanSchema>;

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
export type CreatePlanRequest = z.input<typeof createPlanSchema>;

export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;

export const regionResponseSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  provider: z.string(),
  status: z.string(),
});
export type RegionResponse = z.infer<typeof regionResponseSchema>;

export const capacityCheckResponseSchema = z.object({
  totalCpu: z.number(),
  totalMemory: z.number(),
  totalStorage: z.number(),
  allocatedCpu: z.number(),
  allocatedMemory: z.number(),
  allocatedStorage: z.number(),
  requestedCpu: z.number(),
  requestedMemory: z.number(),
  requestedStorage: z.number(),
  fits: z.boolean(),
  warnings: z.array(z.string()),
});
export type CapacityCheckResponse = z.infer<typeof capacityCheckResponseSchema>;

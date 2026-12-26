import { z } from 'zod';
import { tenantStatusEnum } from './shared.js';

// ─── Input Schemas ───────────────────────────────────────────────────────────

export const updateSubscriptionSchema = z.object({
  plan_id: z.string().uuid().optional(),
  subscription_expires_at: z.string().datetime().optional(),
  /** Runs the tenant lifecycle, as PATCH /tenants/:id does; needs the admin role. */
  status: tenantStatusEnum.optional(),
  /** A memo about this change, kept with it in the audit log. */
  notes: z.string().max(1000).optional(),
  /**
   * A plan with less storage shrinks the tenant's volume (snapshot, recreate,
   * restore). Refused with STORAGE_RESIZE_REQUIRED unless this is true, as on
   * PATCH /tenants/:id.
   */
  confirm_destructive_shrink: z.boolean().optional(),
  /**
   * Whether the tenant is told about this change. Defaults to TRUE — an
   * operator changing someone's plan or renewal date should normally say so.
   *
   * Set false for the cases where telling them is wrong or just noise: fixing
   * a data-entry slip, back-dating a renewal that was agreed by phone, or
   * bulk-correcting a batch. Operator requirement 2026-09-16.
   */
  notify_tenant: z.boolean().optional(),
});

// ─── Response Schemas ────────────────────────────────────────────────────────

export const hostingPlanSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  cpuLimit: z.string(),
  /** CPU weight under contention; null = the platform's default. */
  cpuTier: z.enum(['normal', 'high', 'highest']).nullable(),
  cpuBurstCores: z.string().nullable(),
  memoryLimit: z.string(),
  storageLimit: z.string(),
  /** Monthly data-transfer cap in GB (default 100). */
  bandwidthGbLimit: z.number().default(100),
  monthlyPriceUsd: z.string(),
  maxSubUsers: z.number(),
  // Phase 1 (tenant-panel email parity round 2): per-plan cap on
  // total mailboxes across the tenant's email domains.
  maxMailboxes: z.number(),
  maxMailboxSizeMb: z.number(),
  emailHourlySendLimit: z.number(),
  emailDailySendLimit: z.number(),
  // Per-plan cap on the tenant's applications (application-limits.ts).
  maxApplications: z.number(),
  // Plan-level ADR-036 custom-container toggle (default false). Migration 0078.
  allowCustomContainers: z.boolean().default(false),
  features: z.unknown().nullable(),
  status: z.string(),
  createdAt: z.string(),
});

export const subscriptionResponseSchema = z.object({
  tenant_id: z.string(),
  plan: hostingPlanSchema.nullable(),
  status: z.string(),
  subscription_expires_at: z.string().nullable(),
  created_at: z.string(),
  // Effective custom-container access for this tenant, resolved server-side:
  // system customDeploymentsEnabled AND (tenant override ?? plan default).
  // The tenant panel reads this to show/hide the Custom Containers tab.
  allowCustomContainers: z.boolean().default(false),
  /**
   * The storage operation the PATCH started, on its answer only: a plan
   * change's grow or confirmed shrink, or a status change's archive, restore,
   * suspend or resume. Poll it like PATCH /tenants/:id's operation ids.
   */
  storage_operation_id: z.string().nullable().optional(),
});

// ─── Types ───────────────────────────────────────────────────────────────────

export type UpdateSubscriptionInput = z.infer<typeof updateSubscriptionSchema>;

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
export type UpdateSubscriptionRequest = z.input<typeof updateSubscriptionSchema>;

export type HostingPlan = z.infer<typeof hostingPlanSchema>;
export type SubscriptionResponse = z.infer<typeof subscriptionResponseSchema>;

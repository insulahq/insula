import { eq } from 'drizzle-orm';
import { tenants, hostingPlans } from '../../db/schema.js';
import { tenantNotFound } from '../../shared/errors.js';
import { getSettings } from '../system-settings/service.js';
import {
  notifyTenantSubscriptionChanged,
  notifyTenantSubscriptionRenewed,
} from '../notifications/events.js';
import type { Database } from '../../db/index.js';
import type { UpdateSubscriptionInput } from './schema.js';

/**
 * Resolve whether a tenant's SUBSCRIPTION permits the ADR-036 custom-container
 * (bring-your-own image) path: per-tenant override ?? plan default. A `false`
 * override forces it off even when the plan allows; `null` inherits the plan.
 *
 * This does NOT include the system-wide `customDeploymentsEnabled` kill-switch —
 * callers check that separately so they can surface a distinct "disabled
 * platform-wide" vs "not in your plan" error. For the single effective boolean
 * (both combined), see getSubscription().allowCustomContainers.
 */
export async function isCustomContainersAllowedByPlan(db: Database, tenantId: string): Promise<boolean> {
  const [tenant] = await db
    .select({ planId: tenants.planId, override: tenants.allowCustomContainersOverride })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw tenantNotFound(tenantId);

  const [plan] = await db
    .select({ allow: hostingPlans.allowCustomContainers })
    .from(hostingPlans)
    .where(eq(hostingPlans.id, tenant.planId));

  const planAllows = plan?.allow ?? false;
  return tenant.override ?? planAllows;
}

export async function getSubscription(db: Database, tenantId: string) {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) throw tenantNotFound(tenantId);

  const [plan] = await db.select().from(hostingPlans).where(eq(hostingPlans.id, tenant.planId));

  // Effective custom-container access = system kill-switch AND (override ?? plan).
  const settings = await getSettings(db);
  const planAllows = plan?.allowCustomContainers ?? false;
  const allowCustomContainers =
    settings.customDeploymentsEnabled && (tenant.allowCustomContainersOverride ?? planAllows);

  return {
    tenant_id: tenant.id,
    plan: plan ?? null,
    status: tenant.status,
    subscription_expires_at: tenant.subscriptionExpiresAt,
    created_at: tenant.createdAt,
    allowCustomContainers,
  };
}

export interface UpdateSubscriptionOptions {
  readonly triggeredByUserId?: string | null;
}

/**
 * Applied through the tenant update (PATCH /tenants/:id), not as a column
 * write. Writing the columns here meant a plan change re-applied no quota and
 * resized no volume (the quota caught up only at the next API start), a status
 * change ran no lifecycle (a "suspended" tenant kept serving), and nothing
 * guarded the system tenant.
 */
export async function updateSubscription(
  db: Database,
  tenantId: string,
  input: UpdateSubscriptionInput,
  opts: UpdateSubscriptionOptions = {},
) {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) throw tenantNotFound(tenantId);

  const patch = {
    ...(input.plan_id !== undefined ? { plan_id: input.plan_id } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.subscription_expires_at !== undefined ? { subscription_expires_at: input.subscription_expires_at } : {}),
  };
  if (Object.keys(patch).length === 0) {
    return getSubscription(db, tenantId);
  }

  // Lazy: the tenant service is large and reaches most of the API.
  const { updateTenant } = await import('../tenants/service.js');
  const updated = await updateTenant(db, tenantId, {
    ...patch,
    ...(input.confirm_destructive_shrink !== undefined ? { confirm_destructive_shrink: input.confirm_destructive_shrink } : {}),
  }, {
    triggeredByUserId: opts.triggeredByUserId ?? null,
    suppressTenantNotification: input.notify_tenant === false,
  });

  // Phase 4: fire subscription events. We compute the diff vs the
  // pre-update snapshot we already loaded above.
  //   - plan_id change                                  → subscription.changed
  //   - expires_at advances past the previous value     → subscription.renewed
  // Both fire if both changed (different templates / audiences). Fire
  // AFTER the UPDATE so the worker (re-renders from variables) sees
  // the new state when it dequeues the email.
  // Default TRUE: an omitted flag must mean "tell them", or an older client
  // that does not send the field would silently stop notifying anyone.
  await fireSubscriptionEvents(db, tenantId, tenant, {
    ...(input.plan_id !== undefined ? { planId: input.plan_id } : {}),
    ...(input.subscription_expires_at !== undefined ? { subscriptionExpiresAt: new Date(input.subscription_expires_at) } : {}),
  }, input.notify_tenant !== false);

  // At most one is set: each transition starts only its own operation.
  const op = updated as Partial<Record<
    'storageGrowOperationId' | 'storageShrinkOperationId' | 'storageArchiveOperationId'
    | 'storageRestoreOperationId' | 'storageOperationId', string | null>>;
  return {
    ...(await getSubscription(db, tenantId)),
    storage_operation_id: op.storageShrinkOperationId ?? op.storageGrowOperationId ?? op.storageArchiveOperationId
      ?? op.storageRestoreOperationId ?? op.storageOperationId ?? null,
  };
}

interface PreUpdateTenant {
  readonly id: string;
  readonly name: string | null;
  readonly planId: string;
  readonly subscriptionExpiresAt: Date | null;
}

async function fireSubscriptionEvents(
  db: Database,
  tenantId: string,
  before: PreUpdateTenant,
  patch: Record<string, unknown>,
  /**
   * False when the operator ticked "do not inform the tenant".
   *
   * Checked here rather than at each emitter so a new subscription event
   * cannot be added that ignores the operator's choice.
   */
  notifyTenant: boolean,
): Promise<void> {
  if (!notifyTenant) return;
  const planChanged = typeof patch.planId === 'string' && patch.planId !== before.planId;
  const newExpiry = patch.subscriptionExpiresAt instanceof Date ? patch.subscriptionExpiresAt : null;
  const expiryAdvanced = newExpiry != null
    && (before.subscriptionExpiresAt == null
      || newExpiry.getTime() > before.subscriptionExpiresAt.getTime());

  if (planChanged) {
    const [oldPlan] = await db.select({ name: hostingPlans.name }).from(hostingPlans).where(eq(hostingPlans.id, before.planId));
    const [newPlan] = await db.select({ name: hostingPlans.name }).from(hostingPlans).where(eq(hostingPlans.id, patch.planId as string));
    await notifyTenantSubscriptionChanged(db, tenantId, {
      tenantName: before.name ?? undefined,
      oldPlanName: oldPlan?.name,
      newPlanName: newPlan?.name,
    });
  }
  if (expiryAdvanced && newExpiry != null) {
    await notifyTenantSubscriptionRenewed(db, tenantId, {
      tenantName: before.name ?? undefined,
      newExpiresAt: newExpiry.toISOString(),
    });
  }
}

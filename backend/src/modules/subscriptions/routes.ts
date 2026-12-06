import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole, requireTenantAccess } from '../../middleware/auth.js';
import { addAuditChanges } from '../../middleware/audit.js';
import { bodyField } from '../../shared/api-scope.js';
import { updateSubscriptionSchema } from './schema.js';
import * as service from './service.js';
import { suspendExpiredTenants } from './expiry-checker.js';
import { success } from '../../shared/response.js';
import { ApiError, insufficientPermissions } from '../../shared/errors.js';
import { runExclusiveOrBusy } from '../../shared/exclusive-run.js';

/** What PATCH /tenants/:id allows: the lifecycle and a destructive shrink. */
const LIFECYCLE_ROLES: readonly string[] = ['super_admin', 'admin'];

export async function subscriptionRoutes(app: FastifyInstance): Promise<void> {
  // Round-4 Phase C: the previous incarnation applied
  // `requireRole('super_admin','admin','billing')` as a hook to
  // the whole plugin, which locked tenant_admin / tenant_user
  // out of viewing their own subscription info. The Settings page
  // in the tenant panel therefore showed an empty "—" placeholder.
  //
  // We now split the hooks per-route:
  //   GET .../subscription  → readable by tenant_admin + tenant_user
  //                           scoped to the authenticated tenant's id
  //                           via requireTenantAccess()
  //   PATCH .../subscription → admin-only (billing role + above)
  //   POST /admin/check-expiry → admin-only
  app.addHook('onRequest', authenticate);

  // GET /api/v1/tenants/:id/subscription — readable by the tenant
  // themselves (via requireTenantAccess) plus staff roles.
  app.get('/tenants/:id/subscription', {
    onRequest: [
      requireRole('super_admin', 'admin', 'billing', 'support', 'tenant_admin', 'tenant_user'),
      requireTenantAccess(),
    ],
  }, async (request) => {
    const { id } = request.params as { id: string };
    const subscription = await service.getSubscription(app.db, id);
    return success(subscription);
  });

  // PATCH /api/v1/tenants/:id/subscription — admin + billing only.
  app.patch('/tenants/:id/subscription', {
    onRequest: [requireRole('super_admin', 'admin', 'billing')],
    // As PATCH /tenants/:id: archiving removes the tenant's workloads and
    // volumes (delete); every other change is write.
    config: {
      apiScope: (request) => (bodyField(request, 'status') === 'archived' ? 'delete' : 'write'),
      apiBody: updateSubscriptionSchema,
    },
  }, async (request) => {
    const { id } = request.params as { id: string };
    const parsed = updateSubscriptionSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    // A status change runs the tenant lifecycle (suspend, archive, restore)
    // and a confirmed shrink rebuilds the volume; PATCH /tenants/:id keeps both
    // to the admin roles. Billing keeps plan and renewal date, and a plan with
    // less storage is refused to it with the shrink's 409.
    const lifecycle = parsed.data.status !== undefined || parsed.data.confirm_destructive_shrink === true;
    if (lifecycle && !LIFECYCLE_ROLES.includes(request.user.role)) {
      throw insufficientPermissions(LIFECYCLE_ROLES.join(', '));
    }
    if (parsed.data.notes !== undefined) addAuditChanges(request, { notes: parsed.data.notes });
    const updated = await service.updateSubscription(app.db, id, parsed.data, {
      triggeredByUserId: request.user.sub ?? null,
    });
    return success(updated);
  });

  // POST /api/v1/admin/check-expiry — manually trigger subscription expiry check
  app.post('/admin/check-expiry', {
    onRequest: [requireRole('super_admin', 'admin')],
  }, async () => {
    // Under the check's run lock: two checks at once each run the suspend
    // cascade — hooks and notices — for the same tenant.
    const suspendedCount = await runExclusiveOrBusy(app.db, 'subscription-expiry', 'The subscription expiry check',
      () => suspendExpiredTenants(app.db), { log: app.log });
    return success({ suspended_count: suspendedCount });
  });
}

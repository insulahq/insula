import type { FastifyInstance } from 'fastify';
import { bulkCronJobActionSchema, listPageQuerySchema } from '@insula/api-contracts';
import { authenticate, requireRole, requireTenantAccess, requireTenantRoleByMethod } from '../../middleware/auth.js';
import { createCronJobSchema, updateCronJobSchema } from './schema.js';
import * as service from './service.js';
import { bulkUpdateCronJobEnabled, bulkDeleteCronJobs } from './service.js';
import { success, paginated } from '../../shared/response.js';
import { parseBody } from '../../shared/validate-body.js';
import { parsePaginationParams } from '../../shared/pagination.js';
import { ApiError } from '../../shared/errors.js';

export async function cronJobRoutes(app: FastifyInstance): Promise<void> {
  // Phase 6: method-aware role guard — read for all tenant roles,
  // writes only for tenant_admin + staff.
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireTenantRoleByMethod());
  app.addHook('onRequest', requireTenantAccess());

  // POST /api/v1/admin/cron-jobs/bulk — bulk enable/disable/delete
  app.post('/admin/cron-jobs/bulk', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async (request) => {
    const body = parseBody(bulkCronJobActionSchema, request.body);

    if (body.action === 'enable') {
      const result = await bulkUpdateCronJobEnabled(app.db, body.cron_job_ids, true);
      return success(result);
    } else if (body.action === 'disable') {
      const result = await bulkUpdateCronJobEnabled(app.db, body.cron_job_ids, false);
      return success(result);
    } else {
      const result = await bulkDeleteCronJobs(app.db, body.cron_job_ids);
      return success(result);
    }
  });

  // GET /api/v1/admin/cron-jobs — list all cron jobs across all tenants
  //
  // ★ The guard is NOT inherited. This file's blanket hooks are
  // `requireTenantRoleByMethod()`, which permits tenant_admin and
  // tenant_user on GET, and `requireTenantAccess()`, which only compares a
  // `:tenantId` path param against the caller's claim — this route has no
  // such param, so the comparison is skipped and the request passes. A
  // tenant-panel token got HTTP 200 and a cross-tenant listing from the
  // running cluster. `ci-admin-route-role-check.sh` now fails the build on
  // an /admin/* route without its own role.
  app.get('/admin/cron-jobs', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async (request) => {
    const query = request.query as Record<string, unknown>;
    const { limit, cursor, sortParam } = parsePaginationParams(query);
    const search = typeof query.search === 'string' && query.search.length > 0 ? query.search : undefined;
    const result = await service.listAllCronJobs(app.db, { limit, cursor, sortParam, search });
    return paginated(result.data, result.pagination);
  });

  // GET /api/v1/tenants/:id/cron-jobs
  app.get('/tenants/:id/cron-jobs', {
    config: { apiQuery: listPageQuerySchema },
  }, async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const { limit, cursor, sortParam } = parsePaginationParams(query);
    const result = await service.listCronJobs(app.db, id, { limit, cursor, sortParam });
    return paginated(result.data, result.pagination);
  });

  // POST /api/v1/tenants/:id/cron-jobs
  app.post('/tenants/:id/cron-jobs', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = createCronJobSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'MISSING_REQUIRED_FIELD',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const job = await service.createCronJob(app.db, id, parsed.data);
    return reply.status(201).send(success(job));
  });

  // GET /api/v1/tenants/:id/cron-jobs/failure-email-info
  //
  // The address "tenant email" resolves to, and the per-tenant daily cap, so
  // the create/edit form can show who will actually be mailed. A static
  // segment, so it wins over `:cronJobId` below.
  app.get('/tenants/:id/cron-jobs/failure-email-info', async (request) => {
    const { id } = request.params as { id: string };
    return success(await service.getFailureEmailInfo(app.db, id));
  });

  // GET /api/v1/tenants/:id/cron-jobs/:cronJobId
  app.get('/tenants/:id/cron-jobs/:cronJobId', async (request) => {
    const { id, cronJobId } = request.params as { id: string; cronJobId: string };
    const job = await service.getCronJobById(app.db, id, cronJobId);
    return success(job);
  });

  // PATCH /api/v1/tenants/:id/cron-jobs/:cronJobId
  app.patch('/tenants/:id/cron-jobs/:cronJobId', async (request) => {
    const { id, cronJobId } = request.params as { id: string; cronJobId: string };
    const parsed = updateCronJobSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const updated = await service.updateCronJob(app.db, id, cronJobId, parsed.data);
    return success(updated);
  });

  // POST /api/v1/tenants/:id/cron-jobs/:cronJobId/run
  app.post('/tenants/:id/cron-jobs/:cronJobId/run', async (request) => {
    const { id, cronJobId } = request.params as { id: string; cronJobId: string };
    // A deployment cron execs into the tenant's pod, so the manual run needs
    // the same cluster access the scheduler has.
    const kubeconfigPath =
      ((app.config as Record<string, unknown> | undefined)?.KUBECONFIG_PATH as string | undefined)
      ?? process.env.KUBECONFIG;
    const job = await service.runCronJobNow(app.db, id, cronJobId, { kubeconfigPath });
    return success(job);
  });

  // DELETE /api/v1/tenants/:id/cron-jobs/:cronJobId
  app.delete('/tenants/:id/cron-jobs/:cronJobId', async (request, reply) => {
    const { id, cronJobId } = request.params as { id: string; cronJobId: string };
    await service.deleteCronJob(app.db, id, cronJobId);
    return reply.status(204).send();
  });
}

import { eq, and, asc, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { hostingPlans, tenants } from '../../db/schema.js';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import { createCacheMiddleware, clearCache } from '../../middleware/cache.js';
import { createPlanSchema, updatePlanSchema, type PlanTenantStorage } from '@insula/api-contracts';
import { assertStorageShrinkAllowed, growFollowerVolumes, planStorageFollowers, toMib } from './storage-cascade.js';

/**
 * The response-cache key for the plan list — every mutation below drops it.
 *
 * Without that, editing a plan looked like it silently did nothing: the PATCH
 * returned 200 with the new value, the row in the database changed, and the
 * list the panel re-read came back from this cache with the OLD numbers for
 * the next five minutes. No error, nothing to retry, and the operator
 * reasonably concluded the edit had not saved.
 */
const PLANS_CACHE_KEY = 'GET:/api/v1/plans';

/**
 * The old-model reservation a NEW plan stores for a tenant not yet moved to
 * shares: the inverse of the retired `max(1, cores x 2)` ceiling derivation.
 * Never offered, never shown; it goes with the legacy model.
 */
function legacyReservationFor(burstCores: number): string {
  return Math.max(0.1, Math.round((burstCores / 2) * 100) / 100).toFixed(2);
}

export async function planRoutes(app: FastifyInstance) {
  // GET /api/v1/plans — public, no auth
  //
  // Cached because this route is UNAUTHENTICATED: without it, anonymous
  // traffic reaches the database once per request. Ten seconds is enough for
  // that, and the TTL is the ceiling on how long the OTHER api replicas can
  // disagree with a just-saved edit — the cache is a per-process Map, so
  // clearing it below only clears it on the replica that served the write.
  // At five minutes that window was long enough to look permanent.
  app.get('/plans', { preHandler: createCacheMiddleware(10_000) }, async () => {
    /**
     * ★ ORDERED. Without this the admin panel's Edit button opened a
     * different plan each time.
     *
     * A bare SELECT returns rows in physical order, and Postgres rewrites a
     * tuple on UPDATE — so saving a plan moves it in the list. Reproduced on
     * production: `update hosting_plans set name = name where code='premium'`
     * changed no value and moved premium from the third row to the second.
     * The operator clicks Edit on "the second plan", gets the right form,
     * saves, and the next time "the second plan" is something else. Nothing
     * in the panel is wrong; the list under it had reordered.
     *
     * By price, then code. Price is the ladder these plans are sold on, and
     * `code` is unique, so the order is total — two rows can never tie and
     * fall back to physical order. It also matters for the ten-second
     * response cache above: an unordered result makes two cached bodies
     * differ for no reason.
     */
    const rows = await app.db.select().from(hostingPlans)
      .orderBy(asc(hostingPlans.monthlyPriceUsd), asc(hostingPlans.code));
    return { data: rows };
  });

  // POST /api/v1/admin/plans
  app.post('/admin/plans', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async (request, reply) => {
    const parsed = createPlanSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'MISSING_REQUIRED_FIELD',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const body = request.body as Record<string, unknown>;
    const id = crypto.randomUUID();
    await app.db.insert(hostingPlans).values({
      id,
      code: parsed.data.code,
      name: parsed.data.name,
      description: (body.description as string) ?? null,
      // Not a plan parameter any more (ADR-062). The column is the
      // reservation of a tenant still on the old model, and stays NOT NULL
      // until that model goes; the inverse of the old ceiling derivation
      // keeps such a tenant sized consistently with the ceiling.
      cpuLimit: legacyReservationFor(parsed.data.cpu_burst_cores),
      // Omitted tier -> NULL, the default share.
      ...(parsed.data.cpu_tier !== undefined ? { cpuTier: parsed.data.cpu_tier } : {}),
      cpuBurstCores: String(parsed.data.cpu_burst_cores),
      memoryLimit: parsed.data.memory_limit,
      storageLimit: parsed.data.storage_limit,
      monthlyPriceUsd: parsed.data.monthly_price_usd,
      maxSubUsers: (body.max_sub_users as number) ?? 3,
      maxMailboxes: (body.max_mailboxes as number) ?? 50,
      // Omitted -> DB default (application-limits.ts).
      ...(parsed.data.max_applications !== undefined ? { maxApplications: parsed.data.max_applications } : {}),
      // Omitted -> DB default (100 GB/month).
      ...(parsed.data.bandwidth_gb_limit !== undefined
        ? { bandwidthGbLimit: parsed.data.bandwidth_gb_limit }
        : {}),
      // Omitted -> DB default (1024 MB / 1 GiB). Use the Zod-parsed value so
      // the min(50)/max(102400) bounds are enforced (a sub-50 value would
      // otherwise disable mailbox creation for every tenant on the plan).
      maxMailboxSizeMb: parsed.data.max_mailbox_size_mb ?? 1024,
      // R6 PR 1: omitted -> DB defaults (50/h, 100/d)
      ...(parsed.data.email_hourly_send_limit !== undefined
        ? { emailHourlySendLimit: parsed.data.email_hourly_send_limit }
        : {}),
      ...(parsed.data.email_daily_send_limit !== undefined
        ? { emailDailySendLimit: parsed.data.email_daily_send_limit }
        : {}),
      // Omitted -> DB default (false: no plan grants custom containers unless
      // an admin opts in). Migration 0078.
      ...(parsed.data.allow_custom_containers !== undefined
        ? { allowCustomContainers: parsed.data.allow_custom_containers }
        : {}),
      features: parsed.data.features ?? null,
      status: 'active',
    });

    const [created] = await app.db.select().from(hostingPlans).where(eq(hostingPlans.id, id));
    clearCache(PLANS_CACHE_KEY);
    return reply.status(201).send(success(created));
  });

  // PATCH /api/v1/admin/plans/:id
  app.patch('/admin/plans/:id', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async (request) => {
    const { id } = request.params as { id: string };
    const parsed = updatePlanSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'MISSING_REQUIRED_FIELD',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const body = request.body as Record<string, unknown>;

    const [existing] = await app.db.select().from(hostingPlans).where(eq(hostingPlans.id, id));
    if (!existing) throw new ApiError('PLAN_NOT_FOUND', `Plan '${id}' not found`, 404);

    const updateValues: Record<string, unknown> = {};
    if (parsed.data.name !== undefined) updateValues.name = parsed.data.name;
    if (body.description !== undefined) updateValues.description = body.description;
    // ADR-062. `numeric` columns take a string; passing a JS number writes
    // something the driver stringifies differently from every other numeric
    // on this table.
    if (parsed.data.cpu_tier !== undefined) updateValues.cpuTier = parsed.data.cpu_tier;
    if (parsed.data.cpu_burst_cores !== undefined) updateValues.cpuBurstCores = String(parsed.data.cpu_burst_cores);
    if (parsed.data.memory_limit !== undefined) updateValues.memoryLimit = parsed.data.memory_limit;
    if (parsed.data.storage_limit !== undefined) updateValues.storageLimit = parsed.data.storage_limit;
    if (parsed.data.bandwidth_gb_limit !== undefined) updateValues.bandwidthGbLimit = parsed.data.bandwidth_gb_limit;
    if (parsed.data.monthly_price_usd !== undefined) updateValues.monthlyPriceUsd = parsed.data.monthly_price_usd;
    if (body.max_sub_users !== undefined) updateValues.maxSubUsers = body.max_sub_users;
    if (body.max_mailboxes !== undefined) updateValues.maxMailboxes = body.max_mailboxes;
    if (parsed.data.max_applications !== undefined) updateValues.maxApplications = parsed.data.max_applications;
    if (parsed.data.max_mailbox_size_mb !== undefined) updateValues.maxMailboxSizeMb = parsed.data.max_mailbox_size_mb;
    if (parsed.data.email_hourly_send_limit !== undefined) updateValues.emailHourlySendLimit = parsed.data.email_hourly_send_limit;
    if (parsed.data.email_daily_send_limit !== undefined) updateValues.emailDailySendLimit = parsed.data.email_daily_send_limit;
    if (parsed.data.allow_custom_containers !== undefined) updateValues.allowCustomContainers = parsed.data.allow_custom_containers;
    if (parsed.data.features !== undefined) updateValues.features = parsed.data.features;
    if (body.status !== undefined) updateValues.status = body.status;

    // A storage change reaches the volumes of the tenants that follow the plan
    // (storage-cascade.ts): a smaller size is refused here, before anything is
    // written, unless those tenants keep their current size.
    const storageTo = parsed.data.storage_limit;
    const storageChange = storageTo !== undefined && toMib(storageTo) !== toMib(existing.storageLimit)
      ? { newMib: toMib(storageTo), shrink: toMib(storageTo) < toMib(existing.storageLimit) }
      : null;
    const followers = storageChange ? await planStorageFollowers(app.db, id) : [];
    if (storageChange?.shrink) {
      assertStorageShrinkAllowed(existing.storageLimit, storageTo!, followers, parsed.data.keep_tenant_storage === true);
    }
    const kept = storageChange?.shrink ? followers : [];
    if (kept.length > 0) {
      // Together, so the tenants never follow the smaller plan, and are not
      // left pinned when the plan does not change.
      await app.db.transaction(async (tx) => {
        await tx.update(tenants)
          .set({ storageLimitOverride: String(existing.storageLimit) })
          .where(inArray(tenants.id, kept.map((t) => t.id)));
        await tx.update(hostingPlans).set(updateValues).where(eq(hostingPlans.id, id));
      });
    } else if (Object.keys(updateValues).length > 0) {
      await app.db.update(hostingPlans).set(updateValues).where(eq(hostingPlans.id, id));
    }

    const [updated] = await app.db.select().from(hostingPlans).where(eq(hostingPlans.id, id));

    // Cascade K8s ResourceQuota to all provisioned tenants on this plan
    // (only those without per-tenant overrides — overrides take precedence)
    // Memory and storage only: CPU is the share and ceiling, which are
    // delivered by CPU Scheduling's Re-apply (a changed ceiling replaces pods).
    // Tenants whose quota did not take the new size: their volume cannot grow past it.
    const quotaFailed = new Map<string, string>();
    if (parsed.data.memory_limit !== undefined || parsed.data.storage_limit !== undefined) {
      try {
        const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
        const { applyResourceQuota } = await import('../k8s-provisioner/service.js');
        const k8s = createK8sClients((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined);

        // Find all provisioned tenants on this plan without resource overrides
        const affectedTenants = await app.db.select().from(tenants)
          .where(and(
            eq(tenants.planId, id),
            eq(tenants.provisioningStatus, 'provisioned'),
          ));

        for (const tenant of affectedTenants) {
          try {
            await applyResourceQuota(k8s, tenant.kubernetesNamespace, {
              cpu: String(tenant.cpuLimitOverride ?? updated.cpuLimit),
              memory: String(tenant.memoryLimitOverride ?? updated.memoryLimit),
              storage: String(tenant.storageLimitOverride ?? updated.storageLimit),
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            quotaFailed.set(tenant.id, message);
            console.warn(`[plans] Failed to sync quota for tenant ${tenant.id}:`, message);
          }
        }

        console.log(`[plans] Synced ResourceQuota for ${affectedTenants.length} tenants on plan ${id}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        for (const f of followers) quotaFailed.set(f.id, message);
        console.warn('[plans] Failed to cascade quota update:', message);
      }
    }

    // R6 PR 1: plan send-limit changes affect every tenant on the plan
    // without overrides — re-sync the Stalwart throttle/quota objects.
    if (
      parsed.data.email_hourly_send_limit !== undefined
      || parsed.data.email_daily_send_limit !== undefined
    ) {
      try {
        const { reconcileStalwartSendLimits } = await import('../email-outbound/stalwart-throttles.js');
        await reconcileStalwartSendLimits(app.db, app.log);
      } catch (err) {
        app.log.warn({ err }, '[plans] send-limit reconcile failed (non-blocking)');
      }
    }

    // After the quota cascade: a PVC cannot grow past its namespace quota.
    let tenantStorage: PlanTenantStorage | undefined;
    if (storageChange && !storageChange.shrink) {
      const { newMib } = storageChange;
      const { resizeTenant } = await import('../storage-lifecycle/service.js');
      const { resolveSnapshotStore } = await import('../storage-lifecycle/snapshot-store.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const k8s = createK8sClients((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined);
      const platformNamespace = process.env.PLATFORM_NAMESPACE ?? 'platform';
      // An online grow takes no snapshot; the store only completes the context.
      const store = await resolveSnapshotStore(app.db, process.env as Record<string, unknown>);
      const grow = await growFollowerVolumes(followers, async (tenantId) => {
        const quotaError = quotaFailed.get(tenantId);
        if (quotaError) throw new Error(`its quota was not raised to the new size: ${quotaError}`);
        // Grow only: a follower whose volume is already larger keeps it.
        return resizeTenant(
          { db: app.db, k8s, store, platformNamespace },
          tenantId,
          { newMib, triggeredByUserId: request.user.sub ?? null, growOnly: true },
        );
      });
      for (const f of grow.failed) {
        app.log.warn({ tenantId: f.tenantId, reason: f.reason }, '[plans] storage grow for a tenant on the plan did not start');
      }
      tenantStorage = { ...grow, kept: 0 };
    } else if (storageChange) {
      tenantStorage = { grown: 0, kept: kept.length, failed: [] };
    }

    clearCache(PLANS_CACHE_KEY);
    return success(tenantStorage ? { ...updated, tenantStorage } : updated);
  });

  // DELETE /api/v1/admin/plans/:id — soft delete (set to deprecated)
  app.delete('/admin/plans/:id', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const [existing] = await app.db.select().from(hostingPlans).where(eq(hostingPlans.id, id));
    if (!existing) throw new ApiError('PLAN_NOT_FOUND', `Plan '${id}' not found`, 404);

    await app.db.update(hostingPlans).set({ status: 'deprecated' }).where(eq(hostingPlans.id, id));
    clearCache(PLANS_CACHE_KEY);
    return reply.status(204).send();
  });
}

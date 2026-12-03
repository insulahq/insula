/**
 * Restore-cart routes (ADR-034).
 *
 * Cart CRUD + bundle-browse + sequential executor. Operators add
 * typed items to a cart (files-paths, mailboxes-by-address,
 * deployments-by-id, domains-by-id, config-tables) and then
 * execute it.
 *
 * Phase 4.0 ships routes + bundle-browse + ONE executor wired
 * (config-tables — pure DB INSERT…ON CONFLICT, no external deps).
 * The other four executors are stubs that throw a clear
 * EXECUTOR_PHASE_4_PENDING error so a cart with those items marks
 * the item failed without taking down the rest of the cart.
 *
 * Auth: `authenticate + requirePanel('admin') + requireRole(...)`
 * — same pattern as tenant-bundles/routes.ts. The internal-download
 * endpoint (mirror of upload, used by Phase-4.x file/mailbox
 * executors) lives separately for HMAC-token auth.
 */

import { browseBundleDatabases } from './browse-databases.js';
import type { FastifyInstance } from 'fastify';
import { eq, asc, sql, and, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { authenticate, requireRole, requirePanel } from '../../middleware/auth.js';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import {
  restoreJobs,
  restoreItems,
  backupJobs,
  tenants,
  type NewRestoreJob,
  type NewRestoreItem,
  type RestoreJob,
} from '../../db/schema.js';
import {
  createRestoreCartSchema,
  addRestoreItemSchema,
  type RestoreJobDetail,
} from '@insula/api-contracts';
import {
  loadBundle,
  resolveStoreForBundle,
  readConfigDump,
  readMailboxAddresses,
  dispatchExecutor,
  toJobSummary,
  toItemInfo,
} from './shared.js';
import { browseFilesTree } from './browse-files-restic.js';
import { enrollCartTask, failInterruptedRun, finishCartTask, reportCartProgress } from './cart-task.js';
import { operatorNotificationText } from '../../shared/operator-only-text.js';
import { redactCredentialsForUi } from '../tenant-bundles/start-async.js';
import { createSnapshot, restoreSnapshot, snapshotCapBlocksRestore, waitForSnapshotReady } from '../tenant-snapshots/service.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { formatUtcMinute } from '../../shared/format-utc.js';

export async function backupRestoreRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requirePanel('admin'));
  app.addHook('onRequest', requireRole('super_admin', 'admin'));

  // ── GET /api/v1/admin/restores/carts ───────────────────────────────
  // List recent carts so operators can see + resume failed ones
  // without remembering cart IDs. Filterable by tenantId + status,
  // ordered newest first.
  app.get('/admin/restores/carts', {
    schema: { tags: ['Restore'], summary: 'List recent restore carts', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const q = request.query as { tenantId?: string; status?: string; limit?: string };
    const limit = Math.min(Math.max(parseInt(q.limit ?? '50', 10) || 50, 1), 200);
    const conditions = [];
    if (q.tenantId) conditions.push(eq(restoreJobs.tenantId, q.tenantId));
    if (q.status) conditions.push(eq(restoreJobs.status, q.status as RestoreJob['status']));
    const where = conditions.length === 0
      ? undefined
      : conditions.length === 1 ? conditions[0] : and(...conditions);
    const rows = where
      ? await app.db.select().from(restoreJobs).where(where).orderBy(sql`${restoreJobs.createdAt} DESC`).limit(limit)
      : await app.db.select().from(restoreJobs).orderBy(sql`${restoreJobs.createdAt} DESC`).limit(limit);

    // First-item bundleId per cart, so the admin panel can reopen a cart. One
    // query for the page. NOTE: `rows.map(toJobSummary)` would pass the array
    // INDEX as the second argument — always map with an explicit lambda here.
    const firstBundleByCart = new Map<string, string>();
    if (rows.length > 0) {
      const items = await app.db.select({
        restoreJobId: restoreItems.restoreJobId,
        bundleId: restoreItems.bundleId,
        seq: restoreItems.seq,
      }).from(restoreItems)
        .where(inArray(restoreItems.restoreJobId, rows.map((r) => r.id)))
        .orderBy(asc(restoreItems.seq));
      for (const it of items) {
        if (!firstBundleByCart.has(it.restoreJobId)) {
          firstBundleByCart.set(it.restoreJobId, it.bundleId);
        }
      }
    }
    return success({ data: rows.map((r) => toJobSummary(r, firstBundleByCart.get(r.id) ?? null)) });
  });

  // ── POST /api/v1/admin/restores/carts ──────────────────────────────
  app.post('/admin/restores/carts', {
    // A cart only collects what to restore; running it (…/execute) needs 'delete'.
    config: { apiScope: 'write' },
    schema: { tags: ['Restore'], summary: 'Create an empty restore cart', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const parsed = createRestoreCartSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '), 400);
    }
    const input = parsed.data;
    const [tenant] = await app.db.select().from(tenants).where(eq(tenants.id, input.tenantId)).limit(1);
    if (!tenant) throw new ApiError('NOT_FOUND', 'Tenant not found', 404);

    const initiatorUserId = (request as { user?: { sub?: string } }).user?.sub ?? null;
    const id = `rstr-${randomUUID()}`;
    const row: NewRestoreJob = {
      id,
      tenantId: input.tenantId,
      initiatorUserId,
      status: 'draft',
      description: input.description ?? null,
    };
    await app.db.insert(restoreJobs).values(row);
    reply.status(201).send(success({ id, tenantId: input.tenantId, status: 'draft' }));
  });

  // ── GET /api/v1/admin/restores/carts/:id ───────────────────────────
  app.get('/admin/restores/carts/:id', {
    schema: { tags: ['Restore'], summary: 'Get cart + items', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { id } = request.params as { id: string };
    const [job] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, id)).limit(1);
    if (!job) throw new ApiError('NOT_FOUND', 'Restore cart not found', 404);
    const items = await app.db.select().from(restoreItems)
      .where(eq(restoreItems.restoreJobId, id))
      .orderBy(asc(restoreItems.seq));
    const detail: RestoreJobDetail = {
      ...toJobSummary(job, items[0]?.bundleId ?? null),
      items: items.map(toItemInfo),
    };
    return success(detail);
  });

  // ── POST /api/v1/admin/restores/carts/:id/items ────────────────────
  // Adds an item with seq = MAX(seq) + 1 inside a serializable
  // transaction so two concurrent adds can't collide on the unique
  // index.
  app.post('/admin/restores/carts/:id/items', {
    // A cart only collects what to restore; running it (…/execute) needs 'delete'.
    config: { apiScope: 'write' },
    schema: { tags: ['Restore'], summary: 'Add an item to the cart', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { id: cartId } = request.params as { id: string };
    const parsed = addRestoreItemSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '), 400);
    }
    const input = parsed.data;
    const [job] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, cartId)).limit(1);
    if (!job) throw new ApiError('NOT_FOUND', 'Restore cart not found', 404);
    if (job.status !== 'draft') {
      throw new ApiError('VALIDATION_ERROR', `Cannot add items to cart in status '${job.status}' (must be 'draft')`, 400);
    }
    // Verify the bundle exists.
    const [bundle] = await app.db.select().from(backupJobs).where(eq(backupJobs.id, input.bundleId)).limit(1);
    if (!bundle) throw new ApiError('NOT_FOUND', 'Bundle not found', 404);
    if (bundle.tenantId !== job.tenantId) {
      throw new ApiError('VALIDATION_ERROR', 'Bundle belongs to a different tenant than the cart', 400);
    }

    // Atomic next-seq insert via subquery. Postgres serialises this
    // by row-locking restoreJobs[id] FOR UPDATE.
    const itemId = randomUUID();
    const newRow: NewRestoreItem = {
      id: itemId,
      restoreJobId: cartId,
      bundleId: input.bundleId,
      type: input.type,
      selector: input.selector as Record<string, unknown>,
      label: input.label ?? null,
      // Filled by transaction below.
      seq: 0,
    };
    await app.db.transaction(async (tx) => {
      // Lock the parent row so concurrent adds serialise.
      await tx.execute(sql`SELECT id FROM restore_jobs WHERE id = ${cartId} FOR UPDATE`);
      const r = await tx.execute(sql`
        SELECT COALESCE(MAX(seq) + 1, 0) AS next_seq
        FROM restore_items WHERE restore_job_id = ${cartId}
      `) as unknown as { rows: { next_seq: number }[] };
      const nextSeq = Number(r.rows[0]?.next_seq ?? 0);
      await tx.insert(restoreItems).values({ ...newRow, seq: nextSeq });
    });
    const [item] = await app.db.select().from(restoreItems).where(eq(restoreItems.id, itemId)).limit(1);
    reply.status(201).send(success(toItemInfo(item!)));
  });

  // ── DELETE /api/v1/admin/restores/carts/:id/items/:itemId ──────────
  app.delete('/admin/restores/carts/:id/items/:itemId', {
    schema: { tags: ['Restore'], summary: 'Remove an item from the cart', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { id: cartId, itemId } = request.params as { id: string; itemId: string };
    const [job] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, cartId)).limit(1);
    if (!job) throw new ApiError('NOT_FOUND', 'Restore cart not found', 404);
    if (job.status !== 'draft') {
      throw new ApiError('VALIDATION_ERROR', `Cannot remove items from cart in status '${job.status}'`, 400);
    }
    await app.db.delete(restoreItems)
      .where(and(eq(restoreItems.restoreJobId, cartId), eq(restoreItems.id, itemId)));
    reply.status(204).send();
  });

  // ── POST /api/v1/admin/restores/carts/:id/execute ──────────────────
  // Executes pending items sequentially. Idempotent — already-done
  // items are skipped. Failures stop the cart at that item; operator
  // re-invokes /execute to retry from the failed item.
  app.post('/admin/restores/carts/:id/execute', {
    schema: { tags: ['Restore'], summary: 'Execute pending items sequentially', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { id: cartId } = request.params as { id: string };
    // Atomic compare-and-swap: claim the cart by transitioning OUT of
    // any non-executing status into 'executing' in a single UPDATE …
    // WHERE … RETURNING. A concurrent second /execute hits the lock
    // and sees 0 rows updated → 409. Closes the TOCTOU gap that
    // would otherwise let two callers race-apply the same items.
    const claim = await app.db.execute(sql`
      UPDATE restore_jobs
      SET status = 'executing',
          -- When THIS run started: a retry hours later is not "running for hours".
          started_at = now(),
          finished_at = NULL,
          updated_at = now()
      WHERE id = ${cartId}
        AND status != 'executing'
      RETURNING id
    `) as unknown as { rows: Array<{ id: string }> };
    if (claim.rows.length === 0) {
      const [existing] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, cartId)).limit(1);
      if (!existing) throw new ApiError('NOT_FOUND', 'Restore cart not found', 404);
      throw new ApiError('CONFLICT', 'Cart is already executing — wait for completion', 409);
    }
    const [job] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, cartId)).limit(1);
    if (!job) throw new ApiError('NOT_FOUND', 'Restore cart vanished mid-claim', 404);

    const items = await app.db.select().from(restoreItems)
      .where(eq(restoreItems.restoreJobId, cartId))
      .orderBy(asc(restoreItems.seq));
    const alreadyDone = items.filter((it) => it.status === 'done' || it.status === 'skipped').length;

    // Set when a step has already recorded its own failure on the cart and
    // the task; anything else thrown below is an interrupted run.
    let settled = false;
    let firstFailureMsg: string | null = null;
    let ran = 0;
    try {
      // The run in the task center, re-opening its progress modal. The row goes
      // to whoever pressed Execute (the cart's creator when the call carries no
      // user); idempotent on (kind, ref_id), so a retry re-opens the same row.
      const taskUserId = request.user?.sub ?? job.initiatorUserId;
      if (taskUserId) {
        const [tenant] = await app.db.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, job.tenantId)).limit(1);
        await enrollCartTask(app.db, request.log, {
          cartId, tenantId: job.tenantId, userId: taskUserId, scope: 'admin', tenantName: tenant?.name ?? null,
          done: alreadyDone, total: items.length,
        });
      }

      // Pre-restore snapshot (ADR-034 §2). Only relevant when at least
      // one item touches the tenant PVC (files-paths). For DB-only
      // restores (config-tables, deployments-by-id, domains-by-id) and
      // mail-namespace restores (mailboxes-by-address), there is no
      // convenient rollback target today; the operator's safety net is
      // a fresh capture bundle taken before the restore.
      //
      // Idempotent: skip if the cart already recorded a snapshot id
      // (operator retried /execute after a partial failure).
      if (!job.preRestoreSnapshotId && items.some((it) => it.status !== 'done' && it.type === 'files-paths')) {
        try {
          const k8s = (app as unknown as { k8s?: ReturnType<typeof createK8sClients> }).k8s
            ?? createK8sClients((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined);
          // Pre-restore rollback safety = an on-server Longhorn snapshot
          // (instant, in-place revertable), NOT the retired off-site tar
          // snapshot. Create it and wait for `ready` so it's a valid
          // rollback target before the destructive files-paths restore runs.
          const created = await createSnapshot(
            { db: app.db, k8s },
            job.tenantId,
            { label: `pre-restore cart ${cartId}`, triggeredByUserId: job.initiatorUserId ?? null },
          );
          // Block /execute until the rollback target is ready. Longhorn is
          // usually <5s; 120s headroom covers a controller restart (nginx
          // proxy_read_timeout is 3600s, so it won't cut this short).
          const snap = await waitForSnapshotReady({ db: app.db, k8s }, job.tenantId, created.id, { timeoutMs: 120_000 });
          await app.db.update(restoreJobs)
            .set({ preRestoreSnapshotId: snap.id })
            .where(eq(restoreJobs.id, cartId));
          app.log.info({ cartId, snapshotId: snap.id, tenantId: job.tenantId }, 'tenant-backup-restore: pre-restore Longhorn snapshot ready');
        } catch (err) {
          // Snapshot failure is fatal for the cart — proceeding without
          // a rollback target on a files-paths item would violate the
          // ADR's safety guarantee. Mark the cart failed and surface a
          // clear error.
          app.log.error({ err, cartId, tenantId: job.tenantId }, 'tenant-backup-restore: pre-restore snapshot failed');
          const capped = snapshotCapBlocksRestore(err);
          await app.db.update(restoreJobs)
            .set({ status: 'failed', finishedAt: new Date(), lastError: capped ? `${capped.code}: ${capped.message}` : 'PRE_RESTORE_SNAPSHOT_FAILED: see server logs' })
            .where(eq(restoreJobs.id, cartId));
          // Finalize the chip task before re-throwing — otherwise the
          // task row sticks at status='running' until the orphan reaper
          // catches it 24h later. Best-effort (tracker errors must not
          // mask the snapshot error the operator needs to see).
          await finishCartTask(app.db, request.log, cartId, {
            ok: false,
            error: capped ? `${capped.code}: ${capped.message}` : 'PRE_RESTORE_SNAPSHOT_FAILED: the safety snapshot before the restore could not be taken',
          });
          settled = true;
          throw capped ?? new ApiError('SNAPSHOT_FAILED', 'Pre-restore snapshot failed; cart aborted to preserve current state', 500);
        }
      }

      for (const item of items) {
        if (item.status === 'done' || item.status === 'skipped') continue;
        // Mark applying.
        await app.db.update(restoreItems)
          .set({ status: 'applying', startedAt: new Date(), finishedAt: null, lastError: null })
          .where(eq(restoreItems.id, item.id));
        try {
          const store = await resolveStoreForBundle(app, item.bundleId);
          await dispatchExecutor(app, item, store);
          await app.db.update(restoreItems)
            .set({ status: 'done', finishedAt: new Date() })
            .where(eq(restoreItems.id, item.id));
          ran += 1;
          await reportCartProgress(app.db, request.log, cartId, alreadyDone + ran, items.length);
        } catch (err) {
          // Sanitise the executor error before persisting + returning.
          // Raw errors from S3/SSH/Drizzle can include hostnames, IPs,
          // bucket paths, or partial credential context: those keep a
          // generic label, and the raw error stays in the server log. An
          // ApiError is the platform's own account of what failed and is
          // shown, without a Job's pod logs (operatorNotificationText) — it
          // used to be cut to its code, so the cart said "see server logs"
          // where the reason was already known.
          const apiErr = err as ApiError & { code?: string };
          const safeCode = (typeof apiErr.code === 'string' && apiErr.code.length <= 64) ? apiErr.code : 'EXECUTOR_FAILED';
          const detail = err instanceof ApiError
          ? redactCredentialsForUi(operatorNotificationText(err.message))
          : 'restore item failed (see server logs)';
          const safeMsg = `${safeCode}: ${detail}`;
          app.log.error({ err, itemId: item.id, type: item.type, cartId }, 'tenant-backup-restore: executor threw');
          await app.db.update(restoreItems)
            .set({ status: 'failed', finishedAt: new Date(), lastError: safeMsg })
            .where(eq(restoreItems.id, item.id));
          firstFailureMsg = `item ${item.seq} (${item.label ?? item.type}): ${safeMsg}`;
          break;
        }
      }
    } catch (err) {
      if (!settled) {
        app.log.error({ err, cartId }, 'tenant-backup-restore: run interrupted');
        await failInterruptedRun(app.db, request.log, cartId, 'INTERRUPTED: the restore stopped on an unexpected error (see server logs); run the cart again to continue');
      }
      throw err;
    }

    const finalStatus = firstFailureMsg ? 'failed' : 'done';
    await app.db.update(restoreJobs)
      .set({
        status: finalStatus,
        finishedAt: new Date(),
        lastError: firstFailureMsg,
      })
      .where(eq(restoreJobs.id, cartId));

    // Mirror terminal state to the chip.
    await finishCartTask(app.db, request.log, cartId, {
      ok: finalStatus === 'done',
      error: firstFailureMsg,
      text: `${alreadyDone + ran} of ${items.length} item(s) restored`,
    });

    // Notify platform operators on cart failure so a stuck restore
    // is page-able. Fire-and-forget. We don't notify on success —
    // the operator triggered the cart and is already watching.
    if (finalStatus === 'failed' && firstFailureMsg) {
      try {
        // Dispatched, not fanned out by hand: the legacy path wrote an in-app
        // row and stopped — no template, no email, no delivery audit — for a
        // restore that stopped part-way through.
        const { notifyAdminOperationalEvent } = await import('../notifications/events.js');
        await notifyAdminOperationalEvent(app.db, 'database', {
          subsystem: 'Restore cart',
          // The cart id is not a name — the dispatcher would print "(unnamed)".
          objectLabel: `created ${formatUtcMinute(job.createdAt)} (tenant ${job.tenantId})`,
          detail: `The restore stopped at a failed item. ${firstFailureMsg}.`,
          severityLabel: 'failed',
          recommendedAction: "Re-invoke /execute to retry from the failed item, or roll back via the cart's pre-restore snapshot.",
        }, `restore-cart-failed:${cartId}`);
      } catch (notifyErr) {
        app.log.warn({ err: notifyErr, cartId }, 'tenant-backup-restore: failure-notification dispatch failed');
      }
    }

    const [refreshed] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, cartId)).limit(1);
    const refreshedItems = await app.db.select().from(restoreItems)
      .where(eq(restoreItems.restoreJobId, cartId))
      .orderBy(asc(restoreItems.seq));
    reply.send(success({
      ...toJobSummary(refreshed!),
      items: refreshedItems.map(toItemInfo),
    } satisfies RestoreJobDetail));
  });

  // ── DELETE /api/v1/admin/restores/carts/:id ────────────────────────
  app.delete('/admin/restores/carts/:id', {
    schema: { tags: ['Restore'], summary: 'Delete a draft cart', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const [job] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, id)).limit(1);
    if (!job) throw new ApiError('NOT_FOUND', 'Restore cart not found', 404);
    if (job.status === 'executing') {
      throw new ApiError('VALIDATION_ERROR', 'Cannot delete an executing cart; wait for completion or pause first', 400);
    }
    await app.db.delete(restoreJobs).where(eq(restoreJobs.id, id));
    reply.status(204).send();
  });

  // ── POST /api/v1/admin/restores/carts/:id/rollback ─────────────────
  // Roll the tenant data PVC back to the cart's pre-restore snapshot.
  // Only valid when:
  //   - cart.preRestoreSnapshotId is set (snapshot was taken)
  //   - cart.status is 'failed' or 'done' (not still executing)
  //   - the snapshot is still in 'ready' status (hasn't expired)
  // Hands off to tenant-snapshots/service.restoreSnapshot which does an
  // in-place Longhorn snapshotRevert (quiesce → revert → unquiesce).
  // Operator polls storage_operations for progress; the same
  // Storage Operations card surfaces it.
  app.post('/admin/restores/carts/:id/rollback', {
    schema: { tags: ['Restore'], summary: 'Roll back the tenant PVC to the cart\'s pre-restore snapshot', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { id: cartId } = request.params as { id: string };
    const [job] = await app.db.select().from(restoreJobs).where(eq(restoreJobs.id, cartId)).limit(1);
    if (!job) throw new ApiError('NOT_FOUND', 'Restore cart not found', 404);
    if (!job.preRestoreSnapshotId) {
      throw new ApiError(
        'NO_PRE_RESTORE_SNAPSHOT',
        'This cart has no pre-restore snapshot to roll back to. Snapshots are only taken when a cart contains files-paths items.',
        400,
      );
    }
    if (job.status === 'executing') {
      throw new ApiError('VALIDATION_ERROR', 'Cannot rollback while cart is executing — wait for completion or failure', 400);
    }
    const triggeredByUserId = (request as { user?: { sub?: string } }).user?.sub ?? null;
    try {
      const k8s = (app as unknown as { k8s?: ReturnType<typeof createK8sClients> }).k8s
        ?? createK8sClients((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined);
      // Roll back = in-place Longhorn snapshotRevert to the pre-restore
      // snapshot (quiesce → revert → unquiesce, tracked in storage_operations).
      const result = await restoreSnapshot(
        { db: app.db, k8s },
        job.tenantId,
        job.preRestoreSnapshotId,
        { triggeredByUserId },
      );
      app.log.info({ cartId, ...result }, 'tenant-backup-restore: rollback dispatched');
      reply.status(202).send(success({
        cartId,
        operationId: result.operationId,
        snapshotId: job.preRestoreSnapshotId,
      }));
    } catch (err) {
      app.log.error({ err, cartId, tenantId: job.tenantId }, 'tenant-backup-restore: rollback dispatch failed');
      if (err instanceof ApiError) throw err;
      throw new ApiError('ROLLBACK_FAILED', `Rollback dispatch failed: ${(err as Error).message}`, 500);
    }
  });

  // ── GET /api/v1/admin/tenant-bundles/:bundleId/browse/* ───────────
  // Bundle-browse routes — populate the cart UI's "what can I restore
  // from this bundle?" picker. Each call sources data from a single
  // bundle on the off-site target via BackupStore.readComponent +
  // parsing.

  app.get('/admin/tenant-bundles/:bundleId/browse/config-tables', async (request) => {
    const { bundleId } = request.params as { bundleId: string };
    const dump = await readConfigDump(app, bundleId);
    const tables = Object.entries(dump.tables ?? {}).map(([name, rows]) => ({
      name,
      rowCount: Array.isArray(rows) ? rows.length : 0,
    }));
    return success({ bundleId, tables });
  });

  app.get('/admin/tenant-bundles/:bundleId/browse/mailboxes', async (request) => {
    const { bundleId } = request.params as { bundleId: string };
    const job = await loadBundle(app, bundleId);
    const store = await resolveStoreForBundle(app, bundleId);
    const handle = await store.open(bundleId);
    if (!handle) throw new ApiError('NOT_FOUND', 'Bundle artefacts not found on remote target', 404);
    void job;
    return success({ bundleId, addresses: await readMailboxAddresses(store, handle) });
  });

  app.get('/admin/tenant-bundles/:bundleId/browse/databases', async (request) => {
    const { bundleId } = request.params as { bundleId: string };
    const job = await loadBundle(app, bundleId);
    return success(await browseBundleDatabases(app, bundleId, job.tenantId));
  });

  app.get('/admin/tenant-bundles/:bundleId/browse/deployments', async (request) => {
    const { bundleId } = request.params as { bundleId: string };
    const dump = await readConfigDump(app, bundleId);
    const rows = (dump.tables?.deployments ?? []) as Array<{ id: string; name: string }>;
    return success({
      bundleId,
      deployments: rows.map((d) => ({ id: d.id, name: d.name })),
    });
  });

  app.get('/admin/tenant-bundles/:bundleId/browse/domains', async (request) => {
    const { bundleId } = request.params as { bundleId: string };
    const dump = await readConfigDump(app, bundleId);
    const rows = (dump.tables?.domains ?? []) as Array<{ id: string; hostname: string }>;
    return success({
      bundleId,
      domains: rows.map((d) => ({ id: d.id, hostname: d.hostname })),
    });
  });

  app.get('/admin/tenant-bundles/:bundleId/browse/files/tree', async (request) => {
    const { bundleId } = request.params as { bundleId: string };
    const q = request.query as { path?: string };
    // Restic-native lazy tree browse: list the DIRECT CHILDREN of `path`
    // (a DISPLAY path relative to the snapshot root; '' = root). The
    // `/source` capture-root prefix is stripped server-side.
    const job = await loadBundle(app, bundleId);
    const result = await browseFilesTree(app, bundleId, job.tenantId, q.path);
    return success(result);
  });
}


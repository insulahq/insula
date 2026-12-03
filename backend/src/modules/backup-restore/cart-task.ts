/**
 * A restore cart's run, mirrored to the task center.
 *
 * Both execute routes (operator and tenant) enroll the run as a
 * `restore.cart` task whose target is the `restore-cart-progress` modal, so
 * the chip re-opens the step-by-step view of the run: closing the modal or
 * leaving the page never loses the restore. The operator route used to point
 * the row at an admin page that does not show the cart, and the tenant route
 * enrolled nothing at all.
 *
 * One row per cart, keyed by the cart id, whoever runs it: a DR recovery
 * adopts the row by that id as a child of its own, and a backup-target drain
 * waits for it. The row stays with whoever ran the cart first (a retry from
 * the other panel updates it but does not move it).
 *
 * Every call is best-effort: the cart rows are the record of the restore,
 * and a task-center write that fails must never fail or stop it.
 */
import type { FastifyBaseLogger } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { toSafeText } from '@insula/api-contracts';
import type { Database } from '../../db/index.js';
import { restoreItems, restoreJobs } from '../../db/schema.js';

export const RESTORE_CART_TASK_KIND = 'restore.cart';

export interface CartTaskStart {
  readonly cartId: string;
  readonly tenantId: string;
  /** The user who pressed Execute: the row lands in their chip. */
  readonly userId: string;
  /** `admin` for the operator route, `tenant` for the tenant route. */
  readonly scope: 'admin' | 'tenant';
  /** Shown on the row: a tenant name for the operator, nothing for the tenant. */
  readonly tenantName?: string | null;
  /** Items already restored by an earlier run, and in the cart. */
  readonly done: number;
  readonly total: number;
}

export async function enrollCartTask(db: Database, log: FastifyBaseLogger, a: CartTaskStart): Promise<void> {
  try {
    const { start } = await import('../tasks/service.js');
    await start(db, {
      kind: RESTORE_CART_TASK_KIND,
      // Idempotent on (kind, ref_id): a retry after a failed item re-opens the same row.
      refId: a.cartId,
      scope: a.scope,
      userId: a.userId,
      tenantId: a.tenantId,
      label: toSafeText(a.scope === 'admin'
        ? `Restore for ${a.tenantName ?? `tenant ${a.tenantId.slice(0, 8)}`}`
        : 'Restore from backup'),
      // A key in both panels' `src/tasks/modal-registry.tsx`; written out so
      // ci-task-modal-registry-check.sh sees it.
      target: {
        type: 'modal',
        modal: 'restore-cart-progress',
        modalProps: { cartId: a.cartId, tenantId: a.tenantId },
      },
      progressPct: a.total > 0 ? Math.round((a.done / a.total) * 100) : 0,
      progressText: toSafeText(`${a.done} of ${a.total} item(s) restored`),
      details: { cartId: a.cartId },
    });
  } catch (err) {
    log.warn({ err, cartId: a.cartId }, 'restore-cart: task-center enroll failed');
  }
}

/** After each item: how many of the run's items are through. */
export async function reportCartProgress(
  db: Database,
  log: FastifyBaseLogger,
  cartId: string,
  done: number,
  total: number,
): Promise<void> {
  try {
    const { progressByRef } = await import('../tasks/service.js');
    await progressByRef(db, RESTORE_CART_TASK_KIND, cartId, {
      pct: total > 0 ? Math.round((done / total) * 100) : null,
      text: toSafeText(`${done} of ${total} item(s) restored`),
    });
  } catch (err) {
    log.warn({ err, cartId }, 'restore-cart: task-center progress failed');
  }
}

export async function finishCartTask(
  db: Database,
  log: FastifyBaseLogger,
  cartId: string,
  outcome: { readonly ok: boolean; readonly error?: string | null; readonly text?: string },
): Promise<void> {
  try {
    const { finishByRef } = await import('../tasks/service.js');
    await finishByRef(db, RESTORE_CART_TASK_KIND, cartId, {
      status: outcome.ok ? 'succeeded' : 'failed',
      error: outcome.ok ? null : (outcome.error ?? 'The restore stopped at a failed item'),
      ...(outcome.text ? { text: toSafeText(outcome.text) } : {}),
    });
  } catch (err) {
    log.warn({ err, cartId }, 'restore-cart: task-center finish failed');
  }
}

/**
 * A run that stopped on an error none of its steps handled (a database error
 * while marking an item, say). Without this the cart stayed `executing` —
 * every retry answered 409 — its running item stayed `applying`, and the task
 * row stayed running until the reaper came a day later.
 */
export async function failInterruptedRun(
  db: Database,
  log: FastifyBaseLogger,
  cartId: string,
  reason: string,
): Promise<void> {
  try {
    const now = new Date();
    await db.update(restoreItems)
      .set({ status: 'failed', finishedAt: now, lastError: reason })
      .where(and(eq(restoreItems.restoreJobId, cartId), eq(restoreItems.status, 'applying')));
    await db.update(restoreJobs)
      .set({ status: 'failed', finishedAt: now, lastError: reason })
      .where(and(eq(restoreJobs.id, cartId), eq(restoreJobs.status, 'executing')));
  } catch (err) {
    log.error({ err, cartId }, 'restore-cart: could not mark an interrupted run failed');
  }
  await finishCartTask(db, log, cartId, { ok: false, error: reason });
}

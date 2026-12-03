/**
 * A restore cart's run in the task center: the row re-opens the progress
 * modal in whichever panel ran it, reports items through, and never lets a
 * task-center failure reach the restore.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../../db/index.js';

const start = vi.fn();
const progressByRef = vi.fn();
const finishByRef = vi.fn();
vi.mock('../tasks/service.js', () => ({
  start: (...a: unknown[]) => start(...a),
  progressByRef: (...a: unknown[]) => progressByRef(...a),
  finishByRef: (...a: unknown[]) => finishByRef(...a),
}));

const { enrollCartTask, reportCartProgress, finishCartTask, failInterruptedRun } = await import('./cart-task.js');

const db = {} as Database;
const warn = vi.fn();
const log = { warn } as unknown as FastifyBaseLogger;
const TENANT = '11111111-2222-3333-4444-555555555555';

describe('restore cart task', () => {
  beforeEach(() => { start.mockReset(); progressByRef.mockReset(); finishByRef.mockReset(); warn.mockReset(); });

  it('the operator\'s row names the tenant and re-opens the progress modal', async () => {
    await enrollCartTask(db, log, { cartId: 'cart-1', tenantId: TENANT, userId: 'admin-1', scope: 'admin', tenantName: 'Acme', done: 0, total: 3 });
    expect(start).toHaveBeenCalledWith(db, expect.objectContaining({
      kind: 'restore.cart',
      refId: 'cart-1',
      scope: 'admin',
      userId: 'admin-1',
      tenantId: TENANT,
      label: 'Restore for Acme',
      target: { type: 'modal', modal: 'restore-cart-progress', modalProps: { cartId: 'cart-1', tenantId: TENANT } },
      progressPct: 0,
      progressText: '0 of 3 item(s) restored',
    }));
  });

  it('the tenant\'s row lands in the tenant\'s chip with the same modal', async () => {
    await enrollCartTask(db, log, { cartId: 'cart-2', tenantId: TENANT, userId: 'user-a', scope: 'tenant', done: 1, total: 4 });
    const args = start.mock.calls[0]![1] as { scope: string; label: string; target: { modal: string }; progressPct: number; progressText: string };
    expect(args.scope).toBe('tenant');
    expect(args.label).toBe('Restore from backup');
    expect(args.target.modal).toBe('restore-cart-progress');
    // A retry counts the whole cart, as the progress modal does.
    expect(args.progressPct).toBe(25);
    expect(args.progressText).toBe('1 of 4 item(s) restored');
  });

  it('reports the share of items through', async () => {
    await reportCartProgress(db, log, 'cart-1', 2, 3);
    expect(progressByRef).toHaveBeenCalledWith(db, 'restore.cart', 'cart-1', { pct: 67, text: '2 of 3 item(s) restored' });
  });

  it('finishes failed with the reason, succeeded without one', async () => {
    await finishCartTask(db, log, 'cart-1', { ok: false, error: 'item x failed', text: '1 of 3 item(s) restored' });
    expect(finishByRef).toHaveBeenLastCalledWith(db, 'restore.cart', 'cart-1', { status: 'failed', error: 'item x failed', text: '1 of 3 item(s) restored' });
    await finishCartTask(db, log, 'cart-1', { ok: true, error: 'ignored' });
    expect(finishByRef).toHaveBeenLastCalledWith(db, 'restore.cart', 'cart-1', { status: 'succeeded', error: null });
  });

  it('a failure without a message still says why the row failed', async () => {
    await finishCartTask(db, log, 'cart-1', { ok: false, error: null });
    expect(finishByRef.mock.calls[0]![3]).toMatchObject({ status: 'failed', error: 'The restore stopped at a failed item' });
  });

  it('a task-center error is logged, never thrown into the restore', async () => {
    start.mockRejectedValueOnce(new Error('db down'));
    progressByRef.mockRejectedValueOnce(new Error('db down'));
    finishByRef.mockRejectedValueOnce(new Error('db down'));
    await expect(enrollCartTask(db, log, { cartId: 'c', tenantId: TENANT, userId: 'u', scope: 'tenant', done: 0, total: 1 })).resolves.toBeUndefined();
    await expect(reportCartProgress(db, log, 'c', 1, 1)).resolves.toBeUndefined();
    await expect(finishCartTask(db, log, 'c', { ok: true })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('an interrupted run fails its running item, the cart and the task, so a retry is not refused', async () => {
    const sets: unknown[] = [];
    const where = vi.fn(async () => undefined);
    const stub = { update: () => ({ set: (v: unknown) => { sets.push(v); return { where }; } }) } as unknown as Database;
    await failInterruptedRun(stub, log, 'cart-1', 'INTERRUPTED: x');
    expect(sets).toEqual([
      expect.objectContaining({ status: 'failed', lastError: 'INTERRUPTED: x' }),
      expect.objectContaining({ status: 'failed', lastError: 'INTERRUPTED: x' }),
    ]);
    expect(where).toHaveBeenCalledTimes(2);
    expect(finishByRef).toHaveBeenCalledWith(stub, 'restore.cart', 'cart-1', expect.objectContaining({ status: 'failed', error: 'INTERRUPTED: x' }));
  });

  it('an interrupted run still finishes the task when the database refuses the cart update', async () => {
    const stub = { update: () => { throw new Error('db down'); } } as unknown as Database;
    await failInterruptedRun(stub, { ...log, error: vi.fn() } as unknown as FastifyBaseLogger, 'cart-1', 'INTERRUPTED: x');
    expect(finishByRef).toHaveBeenCalledWith(stub, 'restore.cart', 'cart-1', expect.objectContaining({ status: 'failed' }));
  });
});

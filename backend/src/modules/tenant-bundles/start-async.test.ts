/**
 * A manual backup answers once its bundle is reserved, so the panel can open
 * the progress modal while the capture runs; and an early failure answers
 * with the error instead of never answering.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const runBundle = vi.fn();
vi.mock('./orchestrator.js', () => ({ runBundle: (...a: unknown[]) => runBundle(...a) }));
const finishByRef = vi.fn();
vi.mock('../tasks/service.js', () => ({ finishByRef: (...a: unknown[]) => finishByRef(...a) }));
const notifyTenantBackupEvent = vi.fn();
vi.mock('../notifications/events.js', () => ({ notifyTenantBackupEvent: (...a: unknown[]) => notifyTenantBackupEvent(...a) }));

const { startBundleInBackground } = await import('./start-async.js');

const log = { error: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
const sets: unknown[] = [];
const db = { update: () => ({ set: (v: unknown) => { sets.push(v); return { where: async () => undefined }; } }) };
const deps = { db } as never;
const input = { tenantId: 't1', triggeredByUserId: 'u1', label: 'tenant-run-now', initiator: 'tenant' } as never;

type Input = { onBundleReserved?: (id: string) => Promise<void> | void };

describe('startBundleInBackground', () => {
  beforeEach(() => { runBundle.mockReset(); finishByRef.mockReset(); notifyTenantBackupEvent.mockReset(); sets.length = 0; });

  it('answers with the bundle id while the capture is still running', async () => {
    let finishCapture: () => void = () => undefined;
    runBundle.mockImplementation(async (_d: unknown, i: Input) => {
      await i.onBundleReserved?.('bkp-1');
      await new Promise<void>((r) => { finishCapture = r; });
      return { bundleId: 'bkp-1', status: 'completed' };
    });
    await expect(startBundleInBackground(log, deps, input)).resolves.toBe('bkp-1');
    finishCapture();
  });

  it('a failure before the reservation is the answer, not a request that never ends', async () => {
    runBundle.mockRejectedValue(new Error('no target'));
    await expect(startBundleInBackground(log, deps, input)).rejects.toThrow('no target');
    expect(sets).toEqual([]);
  });

  it('a failure after it marks the bundle failed, credentials masked, and tells the task and the bell', async () => {
    let fail: (e: Error) => void = () => undefined;
    runBundle.mockImplementation(async (_d: unknown, i: Input) => {
      await i.onBundleReserved?.('bkp-2');
      await new Promise<void>((_r, rej) => { fail = rej; });
    });
    await expect(startBundleInBackground(log, deps, input)).resolves.toBe('bkp-2');
    fail(new Error('pool error postgres://app:hunter2@db:5432/x; diagnosis: pod p-1 on node node-a'));
    // The failure path loads the task and notification modules on demand.
    await vi.waitFor(() => expect(notifyTenantBackupEvent).toHaveBeenCalled(), { timeout: 10_000 });
    // The bundle row keeps the operator's detail (tenant reads cut it)...
    expect(sets[0]).toMatchObject({ status: 'failed', lastError: 'pool error postgres://app:***@db:5432/x; diagnosis: pod p-1 on node node-a' });
    // ...the tenant's own task row never carries it.
    expect(finishByRef).toHaveBeenCalledWith(db, 'backup.bundle', 'bkp-2', expect.objectContaining({
      status: 'failed', clearImmediately: true, error: 'pool error postgres://app:***@db:5432/x',
    }));
  });

  it('a bundle that ends without being reserved is answered, not left hanging', async () => {
    runBundle.mockResolvedValue({ bundleId: 'x', status: 'completed' });
    await expect(startBundleInBackground(log, deps, input)).rejects.toThrow('ended before it was reserved');
  });
});

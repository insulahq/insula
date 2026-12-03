/**
 * An on-demand system-database backup followed to its end: the Backup read as
 * the modal shows it, the task moved through its phases and finished, and the
 * health tick finishing a task whose watcher died.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as k8s from '@kubernetes/client-node';
import type { Database } from '../../db/index.js';

const start = vi.fn();
const progressByRef = vi.fn();
const finishByRef = vi.fn();
vi.mock('../tasks/service.js', () => ({
  start: (...a: unknown[]) => start(...a),
  progressByRef: (...a: unknown[]) => progressByRef(...a),
  finishByRef: (...a: unknown[]) => finishByRef(...a),
}));
const readBackupFailureReason = vi.fn();
vi.mock('../cnpg-backup-health/failure-reason.js', () => ({
  readBackupFailureReason: (...a: unknown[]) => readBackupFailureReason(...a),
}));

const {
  readBackupRun, enrollBackupTask, syncBackupTask, watchBackupRun, reconcileBackupTasks, phaseProgress, failureText, backupTaskRef,
} = await import('./progress.js');

const log = { warn: vi.fn() };
const NAME = 'on-demand-1764760000000';

function cr(status: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) {
  return {
    metadata: { name: NAME, namespace: 'platform', creationTimestamp: '2026-12-03T12:00:00Z', annotations: { 'insula.host/description': 'before the import' } },
    spec: { cluster: { name: 'system-db' }, method: 'plugin' },
    status,
    ...extra,
  };
}
function customReturning(...seq: unknown[]): k8s.CustomObjectsApi {
  const get = vi.fn();
  for (const v of seq) {
    if (v instanceof Error) get.mockRejectedValueOnce(v); else get.mockResolvedValueOnce(v);
  }
  return { getNamespacedCustomObject: get } as unknown as k8s.CustomObjectsApi;
}
const notFound = Object.assign(new Error('not found'), { code: 404 });

beforeEach(() => {
  start.mockReset(); progressByRef.mockReset(); finishByRef.mockReset(); readBackupFailureReason.mockReset(); log.warn.mockReset();
});

describe('readBackupRun', () => {
  it('reads a completed Backup with its instance, id and WAL range', async () => {
    const run = await readBackupRun({ custom: customReturning(cr({
      phase: 'completed', startedAt: '2026-12-03T12:00:02Z', stoppedAt: '2026-12-03T12:00:13Z',
      backupId: '20261203T120002', beginWal: '000000010000000000000010', endWal: '000000010000000000000011',
      instanceID: { podName: 'system-db-2' },
    })) }, 'platform', NAME);
    expect(run).toMatchObject({
      phase: 'completed', terminal: true, gone: false, clusterName: 'system-db', description: 'before the import',
      instance: 'system-db-2', backupId: '20261203T120002', endWal: '000000010000000000000011',
    });
    expect(phaseProgress(run).text).toBe('Completed in 11 s');
  });

  it('a Backup the operator has not picked up yet is pending', async () => {
    const run = await readBackupRun({ custom: customReturning(cr(undefined)) }, 'platform', NAME);
    expect(run).toMatchObject({ phase: 'pending', terminal: false });
  });

  it('a failed plugin Backup carries barman-cloud\'s own error line', async () => {
    readBackupFailureReason.mockResolvedValue({ text: 'Backup failed uploading data (conflict with recovery)', pod: 'system-db-1' });
    const run = await readBackupRun({ custom: customReturning(cr({ phase: 'failed', error: 'exit status 1' })), core: {} as k8s.CoreV1Api }, 'platform', NAME);
    expect(run.reason).toBe('Backup failed uploading data (conflict with recovery) (barman-cloud on system-db-1)');
    expect(failureText(run)).toBe('Backup failed uploading data (conflict with recovery) (barman-cloud on system-db-1) — CNPG reported: exit status 1');
  });

  it('a Backup that no longer exists is gone, not an error', async () => {
    const run = await readBackupRun({ custom: customReturning(notFound) }, 'platform', NAME);
    expect(run).toMatchObject({ gone: true, terminal: true });
    expect(failureText(run)).toMatch(/deleted before it finished/);
  });

  // The status route: it reads a failed Backup's sidecar log, so only for a
  // Backup "Backup now" created.
  it('onDemandOnly reads any other Backup as gone', async () => {
    const labelled = cr({ phase: 'completed' }, { metadata: { name: NAME, namespace: 'platform', labels: { 'insula.host/on-demand': 'true' } } });
    expect((await readBackupRun({ custom: customReturning(labelled) }, 'platform', NAME, { onDemandOnly: true })).gone).toBe(false);
    const scheduled = cr({ phase: 'failed' }, { metadata: { name: 'scheduled', namespace: 'platform' } });
    const run = await readBackupRun({ custom: customReturning(scheduled), core: {} as k8s.CoreV1Api }, 'platform', 'scheduled', { onDemandOnly: true });
    expect(run.gone).toBe(true);
    expect(readBackupFailureReason).not.toHaveBeenCalled();
  });

  it('any other API error is thrown', async () => {
    await expect(readBackupRun({ custom: customReturning(new Error('apiserver down')) }, 'platform', NAME)).rejects.toThrow('apiserver down');
  });
});

describe('the task', () => {
  const db = {} as Database;

  it('enrolls the run in the operator\'s task center with the progress modal', async () => {
    await enrollBackupTask(db, log, { userId: 'admin-1', namespace: 'platform', clusterName: 'system-db', backupName: NAME });
    expect(start).toHaveBeenCalledWith(db, expect.objectContaining({
      kind: 'postgres.backup',
      refId: `platform/${NAME}`,
      scope: 'admin',
      userId: 'admin-1',
      label: 'Database backup (system-db)',
      target: { type: 'modal', modal: 'postgres-backup-progress', modalProps: { namespace: 'platform', backupName: NAME } },
    }));
  });

  it('moves through the phases and finishes failed with the reason', async () => {
    const base = { backupName: NAME, namespace: 'platform', clusterName: 'system-db', description: null, gone: false, createdAt: null, startedAt: null, stoppedAt: null, backupId: null, beginWal: null, endWal: null, error: null, reason: null };
    expect(await syncBackupTask(db, log, { ...base, phase: 'running', terminal: false, instance: 'system-db-2' })).toBe(false);
    expect(progressByRef).toHaveBeenCalledWith(db, 'postgres.backup', `platform/${NAME}`, expect.objectContaining({ pct: 30, text: 'Backing up system-db-2' }));
    expect(await syncBackupTask(db, log, { ...base, phase: 'failed', terminal: true, instance: 'system-db-2', error: 'exit status 1' })).toBe(true);
    expect(finishByRef).toHaveBeenCalledWith(db, 'postgres.backup', `platform/${NAME}`, expect.objectContaining({ status: 'failed', error: 'CNPG reported: exit status 1' }));
  });

  it('a finish that could not be written is tried again', async () => {
    finishByRef.mockRejectedValueOnce(new Error('db down'));
    const base = { backupName: NAME, namespace: 'platform', clusterName: 'system-db', description: null, gone: false, createdAt: null, startedAt: null, stoppedAt: null, instance: null, backupId: null, beginWal: null, endWal: null, error: null, reason: null };
    expect(await syncBackupTask(db, log, { ...base, phase: 'completed', terminal: true })).toBe(false);
    expect(await syncBackupTask(db, log, { ...base, phase: 'completed', terminal: true })).toBe(true);
  });

  it('the task id fits the 64-character column', () => {
    expect(backupTaskRef('platform', NAME)).toBe(`platform/${NAME}`);
    expect(backupTaskRef('n'.repeat(50), NAME)).toBe(NAME);
  });

  it('a task-center error never reaches the request', async () => {
    start.mockRejectedValueOnce(new Error('db down'));
    await expect(enrollBackupTask(db, log, { userId: 'u', namespace: 'platform', clusterName: 'c', backupName: NAME })).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalled();
  });
});

describe('watchBackupRun', () => {
  it('follows the Backup until it completes, writing each phase once', async () => {
    const custom = customReturning(
      cr({ phase: 'pending' }),
      cr({ phase: 'started', instanceID: { podName: 'system-db-2' } }),
      new Error('apiserver blip'),
      cr({ phase: 'started', instanceID: { podName: 'system-db-2' } }),
      cr({ phase: 'completed', startedAt: '2026-12-03T12:00:02Z', stoppedAt: '2026-12-03T12:00:13Z' }),
    );
    await watchBackupRun({} as Database, { custom }, log, 'platform', NAME, { intervalMs: 1 });
    expect(progressByRef.mock.calls.map((c) => (c[3] as { text: string }).text)).toEqual(['Waiting for the backup to start', 'Backing up system-db-2']);
    expect(finishByRef).toHaveBeenCalledWith(expect.anything(), 'postgres.backup', `platform/${NAME}`, expect.objectContaining({ status: 'succeeded', text: 'Completed in 11 s' }));
  });

  it('stops when the API shuts down', async () => {
    const get = vi.fn(async () => cr({ phase: 'started' }));
    const stop = new AbortController();
    stop.abort();
    await watchBackupRun({} as Database, { custom: { getNamespacedCustomObject: get } as unknown as k8s.CustomObjectsApi }, log, 'platform', NAME, { intervalMs: 1, signal: stop.signal });
    expect(get).not.toHaveBeenCalled();
  });

  it('gives up after its time, leaving the task to the health tick', async () => {
    let t = 0;
    const get = vi.fn(async () => cr({ phase: 'running' }));
    await watchBackupRun({} as Database, { custom: { getNamespacedCustomObject: get } as unknown as k8s.CustomObjectsApi }, log, 'platform', NAME, {
      intervalMs: 1, maxMs: 3, now: () => { t += 1; return t; },
    });
    expect(finishByRef).not.toHaveBeenCalled();
    expect(get.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('reconcileBackupTasks (CNPG backup-health tick)', () => {
  it('finishes the open tasks whose Backup has ended or is gone', async () => {
    const row = (backupName: string) => ({ refId: `platform/${backupName}`, details: { namespace: 'platform', backupName } });
    const rows = [row(NAME), row('on-demand-2'), row('on-demand-3'), { refId: 'x', details: null }];
    const db = { select: () => ({ from: () => ({ where: async () => rows }) }) } as unknown as Database;
    const custom = customReturning(cr({ phase: 'completed' }), notFound, cr({ phase: 'running' }));
    expect(await reconcileBackupTasks(db, { custom }, log)).toBe(2);
    expect(finishByRef.mock.calls.map((c) => (c[3] as { status: string }).status)).toEqual(['succeeded', 'failed']);
    expect(progressByRef).toHaveBeenCalledTimes(1);
  });
});

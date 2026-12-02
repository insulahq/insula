import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BARMAN_PLUGIN_CONTAINER,
  readBackupFailureReason,
  reasonFromLog,
  __test,
} from './failure-reason.js';

// The sidecar's lines for a backup cancelled by a recovery conflict, as the
// plugin wrote them (stack traces shortened).
const BARMAN_ERROR = 'Backup failed uploading data (pg_backup_start command: canceling statement due to conflict with recovery)';
const FAILED_RUN = [
  '{"level":"info","ts":"2026-12-02T00:00:00.360Z","msg":"Starting backup","logging_pod":"system-db-1"}',
  '{"level":"info","ts":"2026-12-02T00:00:00.396Z","msg":"Starting barman-cloud-backup","logging_pod":"system-db-1"}',
  `{"level":"info","ts":"2026-12-02T00:02:14.437Z","logger":"barman-cloud-backup","msg":"2026-12-02 00:02:14,435 [3881] ERROR: ${BARMAN_ERROR}","pipe":"stderr","logging_pod":"system-db-1"}`,
  '{"level":"error","ts":"2026-12-02T00:02:15.855Z","msg":"while taking backup","logging_pod":"system-db-1","error":"exit status 1","stacktrace":"github.com/…"}',
  '{"level":"error","ts":"2026-12-02T00:02:15.871Z","msg":"Error while handling GRPC request","logging_pod":"system-db-1","error":"exit status 1","stacktrace":"github.com/…"}',
].join('\n');

const FROM = Date.parse('2026-12-01T23:59:50Z');
const TO = Date.parse('2026-12-02T00:02:25Z');

describe('reasonFromLog', () => {
  it("returns barman's own error line, not the exit status", () => {
    expect(reasonFromLog(FAILED_RUN, FROM, TO)).toBe(BARMAN_ERROR);
  });

  it('ignores lines outside the window — an earlier failure does not speak for this one', () => {
    const earlier = '{"level":"info","ts":"2026-12-01T18:00:30Z","logger":"barman-cloud-backup","msg":"2026-12-01 18:00:30,1 [77] ERROR: Barman cloud backup exception: connection refused","pipe":"stderr"}';
    expect(reasonFromLog(`${earlier}\n${FAILED_RUN}`, FROM, TO)).toBe(BARMAN_ERROR);
    expect(reasonFromLog(earlier, FROM, TO)).toBeNull();
  });

  it("another barman command's error in the window is not the backup's reason", () => {
    // A standby's sidecar restores WAL while it backs up.
    const walRestore = '{"level":"info","ts":"2026-12-02T00:01:00Z","logger":"barman-cloud-wal-restore","msg":"x [90] ERROR: WAL file not found in the recovery object store","pipe":"stderr"}';
    expect(reasonFromLog(`${walRestore}\n${FAILED_RUN}`, FROM, TO)).toBe(BARMAN_ERROR);
    expect(reasonFromLog(walRestore, FROM, TO)).toBeNull();
  });

  it('keeps every distinct barman error, oldest first', () => {
    const second = '{"level":"info","ts":"2026-12-02T00:02:14.5Z","logger":"barman-cloud-backup","msg":"x [3881] CRITICAL: Barman cloud backup exception: aborted","pipe":"stderr"}';
    expect(reasonFromLog(`${FAILED_RUN}\n${second}\n${FAILED_RUN}`, FROM, TO))
      .toBe(`${BARMAN_ERROR}; Barman cloud backup exception: aborted`);
  });

  it("falls back to the plugin's own error when barman wrote none", () => {
    const log = '{"level":"error","ts":"2026-12-02T00:00:01Z","msg":"while taking backup","error":"cannot get ObjectStore platform/system-postgres-objectstore: not found"}';
    expect(reasonFromLog(log, FROM, TO))
      .toBe('while taking backup: cannot get ObjectStore platform/system-postgres-objectstore: not found');
  });

  it('a log that only repeats the exit status has no reason', () => {
    const log = FAILED_RUN.split('\n').filter((l) => !l.includes('ERROR:')).join('\n');
    expect(reasonFromLog(log, FROM, TO)).toBeNull();
  });

  it('skips lines that are not JSON, and barman lines that are not errors', () => {
    const log = [
      'plain text from somewhere',
      '{"broken json',
      '{"level":"info","ts":"2026-12-02T00:01:00Z","logger":"barman-cloud-backup","msg":"x [1] WARNING: slow upload","pipe":"stderr"}',
      '{"level":"info","ts":"2026-12-02T00:01:00Z","msg":"ERROR: from some other logger"}',
    ].join('\n');
    expect(reasonFromLog(log, FROM, TO)).toBeNull();
  });

  it('flattens control characters and bounds the length', () => {
    const long = 'x'.repeat(1000);
    const log = `{"level":"info","ts":"2026-12-02T00:01:00Z","logger":"barman-cloud-backup","msg":"[1] ERROR: line one\\u001b[31m\\nline two ${long}"}`;
    const r = reasonFromLog(log, FROM, TO)!;
    expect(r.startsWith('line one [31m line two x')).toBe(true);
    expect(r).not.toMatch(/[\u0000-\u001f]/);
    expect(r.length).toBeLessThanOrEqual(300);
    expect(r.endsWith('…')).toBe(true);
  });
});

function fakeClients(cr: unknown, log: string | Error = FAILED_RUN, previousLog: string | Error = Object.assign(new Error('previous terminated container not found'), { code: 400 })) {
  return {
    custom: {
      getNamespacedCustomObject: vi.fn(async () => {
        if (cr instanceof Error) throw cr;
        return cr;
      }),
    },
    core: {
      readNamespacedPodLog: vi.fn(async (args: { previous?: boolean }) => {
        const out = args.previous ? previousLog : log;
        if (out instanceof Error) throw out;
        return out;
      }),
    },
  };
}
const gone = (code: number) => Object.assign(new Error(`HTTP ${code}`), { code });

const FAILED_CR = {
  metadata: { creationTimestamp: '2026-12-02T00:00:00Z' },
  status: {
    phase: 'failed',
    error: 'rpc error: code = Unknown desc = exit status 1',
    instanceID: { podName: 'system-db-1' },
    reconciliationStartedAt: '2026-12-02T00:00:00Z',
    reconciliationTerminatedAt: '2026-12-02T00:02:15Z',
  },
};
const NOW = Date.parse('2026-12-02T00:06:40Z');

describe('readBackupFailureReason', () => {
  beforeEach(() => __test.clearCache());

  it("reads the sidecar log of the instance that took the backup, from the backup's start", async () => {
    const c = fakeClients(FAILED_CR);
    const r = await readBackupFailureReason(c as never, 'platform', 'system-db-scheduled-backup-20261202000000', NOW);

    expect(r).toEqual({ text: BARMAN_ERROR, pod: 'system-db-1' });
    expect(c.custom.getNamespacedCustomObject).toHaveBeenCalledWith(expect.objectContaining({
      group: 'postgresql.cnpg.io', plural: 'backups', namespace: 'platform', name: 'system-db-scheduled-backup-20261202000000',
    }));
    const args = c.core.readNamespacedPodLog.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(args).toMatchObject({ name: 'system-db-1', namespace: 'platform', container: BARMAN_PLUGIN_CONTAINER });
    // 00:00:00 minus the slack, read at 00:06:40.
    expect(args.sinceSeconds).toBe(410);
    expect(args.limitBytes).toBeGreaterThan(0);
  });

  it('reads once per backup', async () => {
    const c = fakeClients(FAILED_CR);
    await readBackupFailureReason(c as never, 'platform', 'b1', NOW);
    await readBackupFailureReason(c as never, 'platform', 'b1', NOW + 300_000);
    expect(c.core.readNamespacedPodLog).toHaveBeenCalledOnce();
  });

  it('no instance pod on the CR → null, no log read', async () => {
    const c = fakeClients({ status: { phase: 'failed', reconciliationStartedAt: '2026-12-02T00:00:00Z' } });
    expect(await readBackupFailureReason(c as never, 'platform', 'b2', NOW)).toBeNull();
    expect(c.core.readNamespacedPodLog).not.toHaveBeenCalled();
  });

  it('a sidecar restarted since the backup: the run is read from the previous container', async () => {
    const c = fakeClients(FAILED_CR, '', FAILED_RUN);
    expect(await readBackupFailureReason(c as never, 'platform', 'b4', NOW)).toEqual({ text: BARMAN_ERROR, pod: 'system-db-1' });
    expect(c.core.readNamespacedPodLog.mock.calls.map((x) => (x[0] as { previous?: boolean }).previous ?? false)).toEqual([false, true]);
  });

  it('a pod that is gone gives null once, and is not asked again', async () => {
    const c = fakeClients(FAILED_CR, gone(404), gone(404));
    expect(await readBackupFailureReason(c as never, 'platform', 'b5', NOW)).toBeNull();
    expect(await readBackupFailureReason(c as never, 'platform', 'b5', NOW + 300_000)).toBeNull();
    expect(c.custom.getNamespacedCustomObject).toHaveBeenCalledOnce();
  });

  it('a Backup that is gone gives null', async () => {
    const c = fakeClients(gone(404));
    expect(await readBackupFailureReason(c as never, 'platform', 'b6', NOW)).toBeNull();
    expect(c.core.readNamespacedPodLog).not.toHaveBeenCalled();
  });

  it('a log read that fails throws and is tried again on the next call', async () => {
    const c = fakeClients(FAILED_CR, new Error('pods "system-db-1" not found'));
    await expect(readBackupFailureReason(c as never, 'platform', 'b3', NOW)).rejects.toThrow('not found');
    c.core.readNamespacedPodLog.mockResolvedValueOnce(FAILED_RUN);
    expect(await readBackupFailureReason(c as never, 'platform', 'b3', NOW)).toEqual({ text: BARMAN_ERROR, pod: 'system-db-1' });
  });
});

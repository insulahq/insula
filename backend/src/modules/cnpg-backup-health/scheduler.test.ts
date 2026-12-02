/**
 * Unit tests for the CNPG backup-failure notification scheduler.
 *
 * Mocks the readBackupHealth service + the notifications recipients
 * + the notifyUsers fan-out so we test the scheduler logic in isolation
 * (no real K8s API, no real DB, no real notification deliveries).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runTick } from './scheduler.js';
import { __test as failureReason } from './failure-reason.js';

// These fan-outs are dispatched now, not written per-admin. The legacy mock
// below stays only so the module graph resolves; the assertions read the
// categorised call, which is what carries the template, the email leg and the
// delivery audit the in-app-only path never had.
// Resolves true when the dispatch told someone — false for a repeat the dedupe key dropped.
const notifyBackupFailedMock = vi.fn(async (): Promise<boolean> => true);
const notifyOperationalMock = vi.fn(async () => undefined);
vi.mock('../notifications/events.js', () => ({
  notifyAdminBackupFailed: (...a: unknown[]) => notifyBackupFailedMock(...(a as [])),
  notifyAdminOperationalEvent: (...a: unknown[]) => notifyOperationalMock(...(a as [])),
}));
vi.mock('../notifications/service.js', () => ({
  notifyUsers: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../notifications/recipients.js', () => ({
  resolveRecipients: vi.fn(),
}));
vi.mock('./service.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    readBackupHealth: vi.fn(),
  };
});

import { notifyUsers } from '../notifications/service.js';
import { resolveRecipients } from '../notifications/recipients.js';
import { readBackupHealth, type ClusterBackupHealth } from './service.js';

const notifyUsersMock = notifyUsers as unknown as ReturnType<typeof vi.fn>;
const resolveRecipientsMock = resolveRecipients as unknown as ReturnType<typeof vi.fn>;
const readHealthMock = readBackupHealth as unknown as ReturnType<typeof vi.fn>;

const NOOP_LOG = { warn: vi.fn(), info: vi.fn() };

/**
 * The tick asks the database nothing about who has been told: that is the
 * dispatcher's business (the dedupe key). A database that answers a query
 * would hide a lookup creeping back in, so this one refuses every read.
 * (Recording the last successful backup fails on it too, and is caught.)
 */
function mockDb() {
  return { select: () => { throw new Error('the tick must not query the database'); } } as never;
}

const HEALTHY: ClusterBackupHealth = {
  clusterName: 'system-db',
  namespace: 'platform',
  state: 'healthy',
  lastSuccessfulBackup: {
    name: 'system-db-daily-1',
    namespace: 'platform',
    clusterName: 'system-db',
    method: 'barmanObjectStore',
    phase: 'completed',
    startedAt: '2026-05-06T10:00:00Z',
    stoppedAt: '2026-05-06T10:01:00Z',
    error: null,
  },
  mostRecentFailure: null,
  lastSuccessSecondsAgo: 3600,
  scheduledBackups: ['system-db-daily'],
  clusterHasBackupSpec: true,
};

const FAILING: ClusterBackupHealth = {
  clusterName: 'system-db',
  namespace: 'platform',
  state: 'failing',
  lastSuccessfulBackup: HEALTHY.lastSuccessfulBackup,
  mostRecentFailure: {
    name: 'system-db-daily-2',
    namespace: 'platform',
    clusterName: 'system-db',
    method: 'barmanObjectStore',
    phase: 'failed',
    startedAt: '2026-05-07T03:15:00Z',
    stoppedAt: '2026-05-07T03:15:30Z',
    error: 'cannot proceed with the backup as the cluster has no backup section',
  },
  lastSuccessSecondsAgo: 17 * 3600,
  scheduledBackups: ['system-db-daily'],
  clusterHasBackupSpec: true,
};

describe('cnpg-backup-health scheduler runTick', () => {
  beforeEach(() => {
    notifyUsersMock.mockClear();
    notifyBackupFailedMock.mockReset();
    notifyBackupFailedMock.mockResolvedValue(true);
    notifyOperationalMock.mockClear();
    resolveRecipientsMock.mockReset();
    readHealthMock.mockReset();
    NOOP_LOG.warn.mockClear();
    NOOP_LOG.info.mockClear();
    failureReason.clearCache();
  });

  it('healthy snapshot → no notifications', async () => {
    readHealthMock.mockResolvedValue([HEALTHY]);
    resolveRecipientsMock.mockResolvedValue(['admin-1']);

    await runTick(mockDb(), {} as never, NOOP_LOG);

    expect(notifyBackupFailedMock).not.toHaveBeenCalled();
  });

  it('newly-failed Backup CR → one admin notification', async () => {
    readHealthMock.mockResolvedValue([FAILING]);
    resolveRecipientsMock.mockResolvedValue(['admin-1', 'admin-2']);

    await runTick(mockDb(), {} as never, NOOP_LOG);

    // ONE categorised dispatch; recipient fan-out belongs to the dispatcher,
    // which is what gives a failed DATABASE BACKUP a template, an email leg
    // and a delivery audit it did not have on the in-app-only path.
    expect(notifyBackupFailedMock).toHaveBeenCalledOnce();
    const [, payload, dedupeKey] = notifyBackupFailedMock.mock.calls[0]! as unknown[];
    const p = payload as Record<string, string>;
    // Identity: which backup, on which cluster.
    expect(p.backupName).toContain('platform/system-db-daily-2');
    expect(p.backupName).toContain('platform/system-db');
    expect(p.errorMessage).toContain('no backup section');
    // dedupe key = `<namespace>/<backup-name>`
    expect(dedupeKey).toBe('cnpg-backup-failed:platform/system-db-daily-2');
  });

  it('a standing failure is reported every tick under one key, and logged as notified only when someone was told', async () => {
    readHealthMock.mockResolvedValue([FAILING]);
    resolveRecipientsMock.mockResolvedValue(['admin-1']);
    notifyBackupFailedMock.mockResolvedValueOnce(true).mockResolvedValue(false);

    await runTick(mockDb(), {} as never, NOOP_LOG);
    await runTick(mockDb(), {} as never, NOOP_LOG);
    await runTick(mockDb(), {} as never, NOOP_LOG);

    // Three reports, one key: the dispatcher delivers the first and drops the rest.
    expect((notifyBackupFailedMock.mock.calls as unknown[][]).map((c) => c[2])).toEqual([
      'cnpg-backup-failed:platform/system-db-daily-2',
      'cnpg-backup-failed:platform/system-db-daily-2',
      'cnpg-backup-failed:platform/system-db-daily-2',
    ]);
    // The log used to say "notified admins" on every one of them.
    const notified = (NOOP_LOG.info.mock.calls as unknown[][]).filter((c) => String(c[0]).includes('notified admins'));
    expect(notified).toHaveLength(1);
  });

  it('multiple clusters failing → one notification per Backup CR', async () => {
    const AUX_FAILING: ClusterBackupHealth = {
      ...FAILING,
      clusterName: 'postgres-aux',
      namespace: 'platform',
      mostRecentFailure: {
        ...FAILING.mostRecentFailure!,
        name: 'postgres-aux-system-backup-3',
        namespace: 'platform',
        clusterName: 'postgres-aux',
      },
    };
    readHealthMock.mockResolvedValue([FAILING, AUX_FAILING]);
    resolveRecipientsMock.mockResolvedValue(['admin-1']);

    await runTick(mockDb(), {} as never, NOOP_LOG);

    expect(notifyBackupFailedMock).toHaveBeenCalledTimes(2);
    // Dedupe key carries the identity now; there is no resourceId column on
    // the categorised payload because the category supplies the routing.
    const keys = (notifyBackupFailedMock.mock.calls as unknown[][]).map((c) => c[2]).sort();
    expect(keys).toEqual([
      'cnpg-backup-failed:platform/postgres-aux-system-backup-3',
      'cnpg-backup-failed:platform/system-db-daily-2',
    ]);
  });

  it('readBackupHealth throws → tick logs warning and returns', async () => {
    readHealthMock.mockRejectedValue(new Error('apiserver unavailable'));

    await runTick(mockDb(), {} as never, NOOP_LOG);

    expect(NOOP_LOG.warn).toHaveBeenCalled();
    expect(notifyBackupFailedMock).not.toHaveBeenCalled();
  });

  it('no admin recipients → log warning, do not throw', async () => {
    readHealthMock.mockResolvedValue([FAILING]);
    resolveRecipientsMock.mockResolvedValue([]);

    await runTick(mockDb(), {} as never, NOOP_LOG);

    expect(NOOP_LOG.warn).toHaveBeenCalled();
    expect(notifyBackupFailedMock).not.toHaveBeenCalled();
  });
  // A plugin backup's CR says only "exit status 1"; the notification carries
  // barman's own line from the sidecar log of the instance that ran it.
  const PLUGIN_FAILING: ClusterBackupHealth = {
    ...FAILING,
    mostRecentFailure: {
      ...FAILING.mostRecentFailure!,
      name: 'system-db-scheduled-backup-20261202000000',
      method: 'plugin',
      error: 'rpc error: code = Unknown desc = exit status 1',
    },
  };
  const backupCr = {
    status: {
      instanceID: { podName: 'system-db-1' },
      reconciliationStartedAt: '2026-12-02T00:00:00Z',
      reconciliationTerminatedAt: '2026-12-02T00:02:15Z',
    },
  };
  const sidecarLog = [
    '{"level":"info","ts":"2026-12-02T00:02:14.437Z","logger":"barman-cloud-backup","msg":"2026-12-02 00:02:14,435 [3881] ERROR: Backup failed uploading data (pg_backup_start command: canceling statement due to conflict with recovery)","pipe":"stderr"}',
    '{"level":"error","ts":"2026-12-02T00:02:15.855Z","msg":"while taking backup","error":"exit status 1"}',
  ].join('\n');

  it("a plugin backup's notification names barman's error and the pod it came from", async () => {
    readHealthMock.mockResolvedValue([PLUGIN_FAILING]);
    resolveRecipientsMock.mockResolvedValue(['admin-1']);
    const custom = { getNamespacedCustomObject: vi.fn(async () => backupCr) };
    const core = { readNamespacedPodLog: vi.fn(async () => sidecarLog) };

    await runTick(mockDb(), custom as never, NOOP_LOG, core as never);

    const p = notifyBackupFailedMock.mock.calls[0]![1] as unknown as Record<string, string>;
    expect(p.errorMessage).toMatch(
      /^barman-cloud on system-db-1: Backup failed uploading data \(pg_backup_start command: canceling statement due to conflict with recovery\)\. CNPG reported: rpc error: code = Unknown desc = exit status 1\. Last successful backup 17h ago\. /,
    );
    expect((core.readNamespacedPodLog.mock.calls[0] as unknown[])[0]).toMatchObject({ name: 'system-db-1', container: 'plugin-barman-cloud' });
  });

  it('when the log cannot be read, the notification still goes out with the CR error', async () => {
    readHealthMock.mockResolvedValue([PLUGIN_FAILING]);
    resolveRecipientsMock.mockResolvedValue(['admin-1']);
    const custom = { getNamespacedCustomObject: vi.fn(async () => backupCr) };
    const core = { readNamespacedPodLog: vi.fn(async () => { throw new Error('pods "system-db-1" not found'); }) };

    await runTick(mockDb(), custom as never, NOOP_LOG, core as never);

    expect(notifyBackupFailedMock).toHaveBeenCalledOnce();
    const p = notifyBackupFailedMock.mock.calls[0]![1] as unknown as Record<string, string>;
    expect(p.errorMessage).toMatch(/^rpc error: code = Unknown desc = exit status 1\. Last successful backup 17h ago\. /);
    expect(NOOP_LOG.warn).toHaveBeenCalled();
  });

  it('no reason in the log → the CR error alone, as a sentence', async () => {
    readHealthMock.mockResolvedValue([PLUGIN_FAILING]);
    resolveRecipientsMock.mockResolvedValue(['admin-1']);
    const custom = { getNamespacedCustomObject: vi.fn(async () => backupCr) };
    const core = { readNamespacedPodLog: vi.fn(async () => sidecarLog.split('\n')[1]!) };

    await runTick(mockDb(), custom as never, NOOP_LOG, core as never);

    const p = notifyBackupFailedMock.mock.calls[0]![1] as unknown as Record<string, string>;
    expect(p.errorMessage).toMatch(/^rpc error: code = Unknown desc = exit status 1\. Last successful/);
  });

  it('a backup that is not a plugin backup → no sidecar to read', async () => {
    readHealthMock.mockResolvedValue([FAILING]); // method barmanObjectStore
    resolveRecipientsMock.mockResolvedValue(['admin-1']);
    const custom = { getNamespacedCustomObject: vi.fn(async () => backupCr) };
    const core = { readNamespacedPodLog: vi.fn(async () => sidecarLog) };

    await runTick(mockDb(), custom as never, NOOP_LOG, core as never);

    expect(core.readNamespacedPodLog).not.toHaveBeenCalled();
    const p = notifyBackupFailedMock.mock.calls[0]![1] as unknown as Record<string, string>;
    expect(p.errorMessage).toMatch(/^cannot proceed with the backup as the cluster has no backup section\. Last successful/);
  });

  it('nobody to tell → the log is not read', async () => {
    readHealthMock.mockResolvedValue([PLUGIN_FAILING]);
    resolveRecipientsMock.mockResolvedValue([]);
    const custom = { getNamespacedCustomObject: vi.fn(async () => backupCr) };
    const core = { readNamespacedPodLog: vi.fn(async () => sidecarLog) };

    await runTick(mockDb(), custom as never, NOOP_LOG, core as never);

    expect(custom.getNamespacedCustomObject).not.toHaveBeenCalled();
    expect(core.readNamespacedPodLog).not.toHaveBeenCalled();
  });
});

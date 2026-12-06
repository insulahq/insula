/**
 * An operator's "Backup now" of a system database, followed in its progress
 * modal: the steps a barman-cloud plugin backup really goes through, the
 * result once it completes, barman's own reason when it fails, and the same
 * modal re-opened from the task center.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CnpgBackupRunStatus } from '@insula/api-contracts';

const apiFetch = vi.fn();
vi.mock('@/lib/api-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/api-client')>()),
  apiFetch: (...a: unknown[]) => apiFetch(...a),
}));

const { default: PostgresBackupProgressModal, backupSteps } = await import('@/components/backups/PostgresBackupProgressModal');
const { TaskModalHost } = await import('@/tasks/modal-registry');

const NAME = 'on-demand-1764765048000';

function run(over: Partial<CnpgBackupRunStatus> = {}): CnpgBackupRunStatus {
  return {
    backupName: NAME, namespace: 'platform', clusterName: 'system-db', description: 'before the import',
    phase: 'started', terminal: false, gone: false, createdAt: '2026-12-03T12:30:48Z',
    startedAt: '2026-12-03T12:30:49Z', stoppedAt: null, instance: 'system-db-1', backupId: null,
    beginWal: null, endWal: null, error: null, reason: null, ...over,
  };
}

function show(onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <PostgresBackupProgressModal namespace="platform" backupName={NAME} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

beforeEach(() => apiFetch.mockReset());

describe('backup steps', () => {
  const states = (r: CnpgBackupRunStatus) => backupSteps(r).map((s) => `${s.key}:${s.state}`);

  it('a plugin backup is one step while it reads `started`', () => {
    expect(states(run({ phase: 'pending', startedAt: null, instance: null }))).toEqual(['start:running', 'backup:waiting', 'done:waiting']);
    expect(states(run())).toEqual(['start:done', 'backup:running', 'done:waiting']);
    expect(states(run({ phase: 'completed', terminal: true }))).toEqual(['start:done', 'backup:done', 'done:done']);
  });

  it('a failure marks the step it stopped in', () => {
    expect(states(run({ phase: 'failed', terminal: true }))).toEqual(['start:done', 'backup:failed', 'done:waiting']);
    expect(states(run({ phase: 'failed', terminal: true, startedAt: null, instance: null }))).toEqual(['start:failed', 'backup:waiting', 'done:waiting']);
  });
});

describe('PostgresBackupProgressModal', () => {
  it('reads the Backup it was opened for, and says it is running', async () => {
    apiFetch.mockResolvedValue({ data: run() });
    show();
    expect((await screen.findByTestId('postgres-backup-status')).textContent).toBe('Running');
    expect(apiFetch).toHaveBeenCalledWith(`/api/v1/admin/cnpg-backup-now/platform/${NAME}`);
    expect(screen.getByText('“before the import”')).toBeInTheDocument();
    expect(screen.getByText(/keeps running if you close this/)).toBeInTheDocument();
    expect(screen.getByTestId('postgres-backup-progress-dismiss').textContent).toBe('Run in background');
  });

  it('a completed backup shows its id, instance and WAL range', async () => {
    apiFetch.mockResolvedValue({ data: run({
      phase: 'completed', terminal: true, stoppedAt: '2026-12-03T12:30:58Z', backupId: '20261203T123049',
      beginWal: '0000000100000001000000D9', endWal: '0000000100000001000000D9',
    }) });
    show();
    expect((await screen.findByTestId('postgres-backup-status')).textContent).toBe('Completed');
    expect(screen.getByText(/took 9 s/)).toBeInTheDocument();
    expect(screen.getByTestId('postgres-backup-result').textContent).toContain('20261203T123049');
    expect(screen.getByTestId('postgres-backup-step-done').textContent).toContain('WAL 0000000100000001000000D9 → 0000000100000001000000D9');
    expect(screen.getByTestId('postgres-backup-progress-dismiss').textContent).toBe('Close');
  });

  it('a failed backup shows barman-cloud\'s reason and CNPG\'s error', async () => {
    apiFetch.mockResolvedValue({ data: run({
      phase: 'failed', terminal: true, error: 'rpc error: code = Unknown desc = exit status 1',
      reason: 'Backup failed uploading data (conflict with recovery) (barman-cloud on system-db-1)',
    }) });
    show();
    const box = await screen.findByTestId('postgres-backup-error');
    expect(box.textContent).toContain('Backup failed uploading data (conflict with recovery) (barman-cloud on system-db-1)');
    expect(box.textContent).toContain('CNPG reported: rpc error: code = Unknown desc = exit status 1');
    expect(screen.getByTestId('postgres-backup-step-backup').getAttribute('data-state')).toBe('failed');
  });

  it('a deleted Backup says so', async () => {
    apiFetch.mockResolvedValue({ data: run({ phase: 'unknown', terminal: true, gone: true }) });
    show();
    expect((await screen.findByTestId('postgres-backup-gone')).textContent).toContain('no longer exists');
    expect(screen.getByTestId('postgres-backup-status').textContent).toBe('Deleted');
  });

  it('Escape on the window closes it', async () => {
    apiFetch.mockResolvedValue({ data: run() });
    const onClose = show();
    await screen.findByTestId('postgres-backup-status');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the task center opens the same modal from the task\'s target', async () => {
    apiFetch.mockResolvedValue({ data: run() });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TaskModalHost modal="postgres-backup-progress" props={{ namespace: 'platform', backupName: NAME }} onClose={() => undefined} />
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('postgres-backup-progress-modal')).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith(`/api/v1/admin/cnpg-backup-now/platform/${NAME}`);
  });
});

/**
 * An on-demand system-database backup, step by step.
 *
 * Opened by "Backup now" on Backups → System as soon as the Backup is
 * created, and from the task center (`postgres-backup-progress`, the
 * `postgres.backup` task) for as long as the row is there — closing it never
 * loses sight of the backup. Reads the Backup through
 * GET /admin/cnpg-backup-now/:namespace/:backupName, polled until it ends.
 */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Circle, Database, Loader2, X } from 'lucide-react';
import type { CnpgBackupRunStatus } from '@insula/api-contracts';

import { useCnpgBackupRun } from '@/hooks/use-cnpg-backup-now';

interface Props {
  readonly namespace: string;
  readonly backupName: string;
  readonly onClose: () => void;
}

type StepState = 'waiting' | 'running' | 'done' | 'failed';

interface Step {
  readonly key: string;
  readonly label: string;
  readonly state: StepState;
  readonly detail?: string | null;
}

/**
 * The run as steps. A barman-cloud plugin backup reads `started` from the
 * moment CNPG picks the instance until it is complete (checkpoint, base
 * backup, upload and the closing WAL all happen then), so that is one step,
 * not four that would never move. A failure marks the step it stopped in:
 * the backup step once CNPG had started it.
 */
export function backupSteps(run: CnpgBackupRunStatus): Step[] {
  const started = run.phase !== 'pending' && run.phase !== 'unknown' && (run.phase !== 'failed' || !!run.startedAt);
  const failed = run.phase === 'failed';
  const done = run.phase === 'completed';
  const startState: StepState = started ? 'done' : failed ? 'failed' : run.phase === 'pending' ? 'running' : 'waiting';
  const backupState: StepState = done ? 'done' : failed && started ? 'failed' : started ? 'running' : 'waiting';
  return [
    {
      key: 'start', label: 'Start the backup', state: startState,
      detail: run.instance ? `on ${run.instance}` : 'CNPG picks the instance to back up',
    },
    {
      key: 'backup', label: 'Back up and upload', state: backupState,
      detail: 'checkpoint, pg_basebackup through barman-cloud to the system backup target, and the WAL that makes it consistent',
    },
    {
      key: 'done', label: 'Backup complete', state: done ? 'done' : 'waiting',
      detail: done && run.endWal ? `WAL ${run.beginWal ?? '?'} → ${run.endWal}` : null,
    },
  ];
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

const BADGE: Readonly<Record<string, { label: string; cls: string }>> = {
  running: { label: 'Running', cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200' },
  completed: { label: 'Completed', cls: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200' },
  failed: { label: 'Failed', cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200' },
  gone: { label: 'Deleted', cls: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200' },
};

function StepIcon({ state }: { readonly state: StepState }) {
  if (state === 'done') return <CheckCircle2 className="h-4 w-4 flex-shrink-0 text-green-600 dark:text-green-400" role="img" aria-label="Done" />;
  if (state === 'running') return <Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-blue-600 dark:text-blue-400" role="img" aria-label="Running" />;
  if (state === 'failed') return <AlertCircle className="h-4 w-4 flex-shrink-0 text-red-600 dark:text-red-400" role="img" aria-label="Failed" />;
  return <Circle className="h-4 w-4 flex-shrink-0 text-gray-500 dark:text-gray-400" role="img" aria-label="Waiting" />;
}

export default function PostgresBackupProgressModal({ namespace, backupName, onClose }: Props) {
  const q = useCnpgBackupRun(namespace, backupName);
  const run = q.data?.data;
  const qc = useQueryClient();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const running = !!run && !run.terminal;

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => { before?.focus(); };
  }, []);
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  // Once it has ended, the backup list and the health card can show it.
  useEffect(() => {
    if (!run?.terminal) return;
    void qc.invalidateQueries({ queryKey: ['cnpg-backup-health'] });
    void qc.invalidateQueries({ queryKey: ['cnpg-backup-catalogue'] });
  }, [run?.terminal, qc]);

  const badge = !run ? null : run.gone ? BADGE.gone : run.phase === 'completed' ? BADGE.completed : run.phase === 'failed' ? BADGE.failed : BADGE.running;
  const since = run?.startedAt ?? run?.createdAt ?? null;
  const elapsed = since ? formatDuration((run?.stoppedAt && !running ? Date.parse(run.stoppedAt) : now) - Date.parse(since)) : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pg-backup-progress-title"
      data-testid="postgres-backup-progress-modal"
      ref={dialogRef}
      tabIndex={-1}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-xl bg-white shadow-xl dark:bg-gray-800">
        <header className="flex items-start justify-between gap-3 border-b border-gray-200 px-4 py-3 dark:border-gray-700">
          <div className="min-w-0">
            <h2 id="pg-backup-progress-title" className="flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-gray-100">
              <Database className="h-4 w-4" aria-hidden="true" /> Database backup
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
              {badge && (
                <span className={`rounded-full px-2 py-0.5 font-medium ${badge.cls}`} data-testid="postgres-backup-status" aria-live="polite">
                  {badge.label}
                </span>
              )}
              <code>{namespace}/{run?.clusterName || '…'}</code>
              {elapsed && <span>· {running ? 'running for' : 'took'} {elapsed}</span>}
            </div>
            {run?.description && (
              <p className="mt-1 break-words text-xs text-gray-600 dark:text-gray-300">“{run.description}”</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
            aria-label="Close"
            data-testid="postgres-backup-progress-close"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-3">
          {q.isLoading && !run && (
            <div className="flex items-center justify-center py-8 text-sm text-gray-500 dark:text-gray-400">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading…
            </div>
          )}
          {q.isError && !run && (
            <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-900/40 dark:text-red-200">
              {(q.error as Error).message}
            </div>
          )}
          {run?.gone && (
            <div className="rounded-md border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-200" data-testid="postgres-backup-gone">
              The Backup <code>{backupName}</code> no longer exists: it was deleted before this window could follow it to its end.
            </div>
          )}
          {run && !run.gone && (
            <>
              {run.phase === 'failed' && (
                <div className="mb-3 flex gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-900/40 dark:text-red-200" data-testid="postgres-backup-error">
                  <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                  <div className="min-w-0 space-y-1 whitespace-pre-wrap break-words">
                    {run.reason && <p>{run.reason}</p>}
                    <p>{run.error ? `CNPG reported: ${run.error}` : 'The backup failed without an error message.'}</p>
                  </div>
                </div>
              )}
              <ol className="space-y-2">
                {backupSteps(run).map((s) => (
                  <li key={s.key} className="flex items-start gap-2 rounded-md border border-gray-200 px-3 py-2 dark:border-gray-700" data-testid={`postgres-backup-step-${s.key}`} data-state={s.state}>
                    <span className="mt-0.5"><StepIcon state={s.state} /></span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{s.label}</p>
                      {s.detail && <p className="break-words text-xs text-gray-500 dark:text-gray-400">{s.detail}</p>}
                    </div>
                  </li>
                ))}
              </ol>
              {run.phase === 'completed' && (
                <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md bg-gray-50 p-3 text-xs dark:bg-gray-900/50" data-testid="postgres-backup-result">
                  <dt className="text-gray-500 dark:text-gray-400">Backup id</dt>
                  <dd className="break-all font-mono text-gray-900 dark:text-gray-100">{run.backupId ?? '—'}</dd>
                  <dt className="text-gray-500 dark:text-gray-400">Instance</dt>
                  <dd className="font-mono text-gray-900 dark:text-gray-100">{run.instance ?? '—'}</dd>
                  <dt className="text-gray-500 dark:text-gray-400">Backup name</dt>
                  <dd className="break-all font-mono text-gray-900 dark:text-gray-100">{backupName}</dd>
                </dl>
              )}
            </>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
          {running && (
            <p className="mr-auto text-xs text-gray-500 dark:text-gray-400">
              The backup keeps running if you close this. Open it again from the task center.
            </p>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-700"
            data-testid="postgres-backup-progress-dismiss"
          >
            {running ? 'Run in background' : 'Close'}
          </button>
        </footer>
      </div>
    </div>
  );
}

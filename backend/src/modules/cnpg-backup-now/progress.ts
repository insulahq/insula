/**
 * An on-demand system-database backup, followed to its end.
 *
 * "Backup now" used to answer with the new Backup's name and a banner, and
 * nothing followed it: the operator learnt whether it worked from the
 * catalogue, or from the failure notification up to five minutes later.
 * Now the request enrolls a `postgres.backup` task whose target is the
 * `postgres-backup-progress` modal, which the page opens at once and the
 * task center re-opens, and:
 *
 *   - the API process that created the Backup watches it (every few
 *     seconds) and moves the task through its phases, finishing it when the
 *     Backup completes or fails;
 *   - the CNPG backup-health tick (leased, every 5 minutes) finishes any
 *     task still running whose Backup has ended or is gone — the watcher's
 *     process may have restarted mid-backup.
 *
 * Every task write is best-effort: the Backup CR is the record of the
 * backup, and a task-center write that fails must never fail the request.
 */
import type * as k8s from '@kubernetes/client-node';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { toSafeText, type CnpgBackupRunPhase, type CnpgBackupRunStatus } from '@insula/api-contracts';
import type { Database } from '../../db/index.js';
import { tasks } from '../../db/schema.js';
import { readBackupFailureReason } from '../cnpg-backup-health/failure-reason.js';

export const POSTGRES_BACKUP_TASK_KIND = 'postgres.backup';

const CNPG_GROUP = 'postgresql.cnpg.io';
const CNPG_VERSION = 'v1';
const KNOWN: ReadonlySet<string> = new Set(['pending', 'started', 'running', 'finalizing', 'completed', 'failed']);

/** How often the watcher reads the Backup. */
export const WATCH_INTERVAL_MS = 3_000;
/** The watcher gives up after this; the health tick finishes the task then. */
export const WATCH_MAX_MS = 6 * 60 * 60 * 1000;

interface Log {
  warn(obj: unknown, msg?: string): void;
}

interface BackupCr {
  readonly metadata?: {
    readonly name?: string;
    readonly namespace?: string;
    readonly creationTimestamp?: string;
    readonly labels?: Record<string, string>;
    readonly annotations?: Record<string, string>;
  };
  readonly spec?: { readonly cluster?: { readonly name?: string }; readonly method?: string };
  readonly status?: {
    readonly phase?: string;
    readonly startedAt?: string;
    readonly stoppedAt?: string;
    readonly error?: string;
    readonly backupId?: string;
    readonly beginWal?: string;
    readonly endWal?: string;
    readonly instanceID?: { readonly podName?: string };
  };
}

export type BackupClients = { readonly custom: k8s.CustomObjectsApi; readonly core?: k8s.CoreV1Api };

/**
 * The task's natural id: a Backup's name is unique within its namespace. The
 * column holds 64 characters; past that the name alone (on-demand names carry
 * a millisecond timestamp). The sweep reads the Backup from the details.
 */
export function backupTaskRef(namespace: string, backupName: string): string {
  const full = `${namespace}/${backupName}`;
  return full.length <= 64 ? full : backupName.slice(0, 64);
}

function isNotFound(err: unknown): boolean {
  const e = err as { code?: number; statusCode?: number; response?: { statusCode?: number } };
  return (e.code ?? e.statusCode ?? e.response?.statusCode) === 404;
}

/**
 * The Backup as the modal shows it. A Backup that does not exist reads as
 * `gone` (terminal), never as an error: it was deleted, or never created.
 * The barman error line is read only for a failed plugin backup.
 */
export async function readBackupRun(
  clients: BackupClients,
  namespace: string,
  backupName: string,
  opts: {
    /**
     * Read only a Backup "Backup now" created (labelled
     * `insula.host/on-demand`); any other reads as gone. The status route
     * sets it: it reads barman's error from the instance's sidecar log, and
     * is not a way to read the logs of any Backup in any namespace.
     */
    readonly onDemandOnly?: boolean;
  } = {},
): Promise<CnpgBackupRunStatus> {
  let cr: BackupCr;
  try {
    cr = await clients.custom.getNamespacedCustomObject({
      group: CNPG_GROUP, version: CNPG_VERSION, namespace, plural: 'backups', name: backupName,
    } as unknown as Parameters<typeof clients.custom.getNamespacedCustomObject>[0]) as BackupCr;
  } catch (err) {
    if (!isNotFound(err)) throw err;
    return goneRun(namespace, backupName);
  }
  if (opts.onDemandOnly && cr.metadata?.labels?.['insula.host/on-demand'] !== 'true') {
    return goneRun(namespace, backupName);
  }
  const raw = (cr.status?.phase ?? '').toLowerCase();
  // An empty phase is a Backup the operator has not picked up yet.
  const phase: CnpgBackupRunPhase = raw === '' ? 'pending' : KNOWN.has(raw) ? raw as CnpgBackupRunPhase : 'unknown';
  let reason: string | null = null;
  if (phase === 'failed' && clients.core && (cr.spec?.method ?? 'plugin') === 'plugin') {
    try {
      const r = await readBackupFailureReason({ custom: clients.custom, core: clients.core }, namespace, backupName);
      reason = r ? `${r.text} (barman-cloud on ${r.pod})` : null;
    } catch {
      // The CR error stands alone; the health tick's notification tries again.
    }
  }
  return {
    backupName,
    namespace,
    clusterName: cr.spec?.cluster?.name ?? '',
    description: cr.metadata?.annotations?.['insula.host/description'] ?? null,
    phase,
    terminal: phase === 'completed' || phase === 'failed',
    gone: false,
    createdAt: cr.metadata?.creationTimestamp ?? null,
    startedAt: cr.status?.startedAt ?? null,
    stoppedAt: cr.status?.stoppedAt ?? null,
    instance: cr.status?.instanceID?.podName ?? null,
    backupId: cr.status?.backupId ?? null,
    beginWal: cr.status?.beginWal ?? null,
    endWal: cr.status?.endWal ?? null,
    error: cr.status?.error ?? null,
    reason,
  };
}

function goneRun(namespace: string, backupName: string): CnpgBackupRunStatus {
  return {
    backupName, namespace, clusterName: '', description: null, phase: 'unknown', terminal: true, gone: true,
    createdAt: null, startedAt: null, stoppedAt: null, instance: null, backupId: null,
    beginWal: null, endWal: null, error: null, reason: null,
  };
}

/**
 * What the chip says while the Backup is in a phase, and how far along that
 * is. A barman-cloud plugin backup goes from `started` straight to
 * `completed` (measured on lab DEV: started after 0.2 s, completed after
 * 10.7 s) — checkpoint, base backup, upload and the closing WAL all happen
 * while it reads `started`; `running` and `finalizing` belong to other
 * backup methods.
 */
export function phaseProgress(run: CnpgBackupRunStatus): { pct: number; text: string } {
  switch (run.phase) {
    case 'pending': return { pct: 5, text: 'Waiting for the backup to start' };
    case 'started':
    case 'running': return { pct: 30, text: `Backing up ${run.instance ?? 'the database'}` };
    case 'finalizing': return { pct: 90, text: 'Archiving the last WAL' };
    case 'completed': return { pct: 100, text: `Completed${duration(run) ? ` in ${duration(run)}` : ''}` };
    case 'failed': return { pct: 100, text: 'Failed' };
    default: return { pct: 5, text: 'Waiting for the backup' };
  }
}

function duration(run: CnpgBackupRunStatus): string | null {
  if (!run.startedAt || !run.stoppedAt) return null;
  const s = Math.max(0, Math.round((Date.parse(run.stoppedAt) - Date.parse(run.startedAt)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

/** Why the task failed, in the words the modal also shows. */
export function failureText(run: CnpgBackupRunStatus): string {
  if (run.gone) return 'The Backup no longer exists: it was deleted before it finished.';
  const parts = [run.reason, run.error ? `CNPG reported: ${run.error}` : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' — ') : 'The backup failed without an error message.';
}

export interface EnrollBackupTask {
  readonly userId: string;
  readonly namespace: string;
  readonly clusterName: string;
  readonly backupName: string;
}

export async function enrollBackupTask(db: Database, log: Log, a: EnrollBackupTask): Promise<void> {
  try {
    const { start } = await import('../tasks/service.js');
    await start(db, {
      kind: POSTGRES_BACKUP_TASK_KIND,
      refId: backupTaskRef(a.namespace, a.backupName),
      scope: 'admin',
      userId: a.userId,
      label: toSafeText(`Database backup (${a.clusterName})`),
      // A key in the admin panel's `src/tasks/modal-registry.tsx`; written out
      // so ci-task-modal-registry-check.sh sees it.
      target: {
        type: 'modal',
        modal: 'postgres-backup-progress',
        modalProps: { namespace: a.namespace, backupName: a.backupName },
      },
      progressPct: 0,
      progressText: toSafeText('Backup requested'),
      details: { namespace: a.namespace, clusterName: a.clusterName, backupName: a.backupName },
    });
  } catch (err) {
    log.warn({ err, backupName: a.backupName }, 'cnpg-backup-now: task-center enroll failed');
  }
}

/**
 * Bring the task in line with the Backup: progress while it runs, finished
 * once it has ended. Returns whether the task is finished — false when the
 * finish could not be written, so the watcher tries again.
 */
export async function syncBackupTask(db: Database, log: Log, run: CnpgBackupRunStatus): Promise<boolean> {
  const ref = backupTaskRef(run.namespace, run.backupName);
  try {
    const { finishByRef, progressByRef } = await import('../tasks/service.js');
    if (!run.terminal) {
      const p = phaseProgress(run);
      await progressByRef(db, POSTGRES_BACKUP_TASK_KIND, ref, {
        pct: p.pct, text: toSafeText(p.text), detailsPatch: { phase: run.phase, instance: run.instance },
      });
      return false;
    }
    const ok = run.phase === 'completed';
    await finishByRef(db, POSTGRES_BACKUP_TASK_KIND, ref, {
      status: ok ? 'succeeded' : 'failed',
      error: ok ? null : failureText(run),
      text: toSafeText(ok ? phaseProgress(run).text : run.gone ? 'Backup deleted' : 'Failed'),
      detailsPatch: { phase: run.phase, backupId: run.backupId, instance: run.instance },
    });
  } catch (err) {
    log.warn({ err, backupName: run.backupName }, 'cnpg-backup-now: task-center update failed');
    // A finish that was not written leaves the row running, which a
    // backup-target drain counts as in flight: keep trying.
    return false;
  }
  return true;
}

/**
 * Follow one Backup from this process until it ends (or WATCH_MAX_MS), then
 * stop. Never throws; a read that fails is retried on the next beat.
 */
export function watchBackupRun(
  db: Database,
  clients: BackupClients,
  log: Log,
  namespace: string,
  backupName: string,
  opts: {
    readonly intervalMs?: number;
    readonly maxMs?: number;
    readonly now?: () => number;
    /** Stops the watch (the API is shutting down); the health tick takes over. */
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> {
  const intervalMs = opts.intervalMs ?? WATCH_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const until = now() + (opts.maxMs ?? WATCH_MAX_MS);
  let lastPhase: string | null = null;
  return new Promise<void>((resolve) => {
    const beat = async (): Promise<void> => {
      if (opts.signal?.aborted) { resolve(); return; }
      try {
        const run = await readBackupRun(clients, namespace, backupName);
        // A phase the task already shows is not written again.
        if (run.terminal || run.phase !== lastPhase) {
          lastPhase = run.phase;
          if (await syncBackupTask(db, log, run)) { resolve(); return; }
        }
      } catch (err) {
        log.warn({ err, backupName }, 'cnpg-backup-now: reading the Backup failed; trying again');
      }
      if (now() >= until) { resolve(); return; }
      setTimeout(() => { void beat(); }, intervalMs).unref?.();
    };
    void beat();
  });
}

/**
 * Bring every open `postgres.backup` task in line with its Backup — finished
 * when the Backup has ended or is gone, its phase otherwise — for a watcher
 * that died with its process. Run from the CNPG backup-health tick. Returns
 * how many it finished.
 */
export async function reconcileBackupTasks(db: Database, clients: BackupClients, log: Log): Promise<number> {
  const open = await db.select({ refId: tasks.refId, details: tasks.details }).from(tasks).where(and(
    eq(tasks.kind, POSTGRES_BACKUP_TASK_KIND),
    inArray(tasks.status, ['queued', 'running']),
    isNull(tasks.clearedAt),
  ));
  let finished = 0;
  for (const { refId, details } of open) {
    const d = (details ?? {}) as { namespace?: unknown; backupName?: unknown };
    const namespace = typeof d.namespace === 'string' ? d.namespace : null;
    const backupName = typeof d.backupName === 'string' ? d.backupName : null;
    if (!namespace || !backupName) continue;
    try {
      const run = await readBackupRun(clients, namespace, backupName);
      if (await syncBackupTask(db, log, run)) finished += 1;
    } catch (err) {
      log.warn({ err, refId }, 'cnpg-backup-now: reconciling a backup task failed');
    }
  }
  return finished;
}

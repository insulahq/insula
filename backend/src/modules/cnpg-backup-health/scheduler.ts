/**
 * CNPG backup-failure notification scheduler.
 *
 * Sister to the existing backup-health scheduler (which watches K8s
 * Jobs labelled insula.host/backup-health-watch — used
 * for tenant-side backups). CNPG `Backup` CRs live in a separate API
 * group and are managed by the operator, not as Jobs, so this is a
 * dedicated tick.
 *
 * Each tick:
 *   1. Snapshot CNPG Backup health via readBackupHealth().
 *   2. Report each cluster's `mostRecentFailure` under the dedupe key
 *      `cnpg-backup-failed:<namespace>/<backup-name>` (CNPG names are
 *      timestamped and never reused).
 *
 * One notification per failed Backup, however many ticks see it: the
 * dispatcher delivers a dedupe key once per recipient. That is the only
 * dedupe — a standing failure is reported again on every tick and dropped
 * there. (A lookup that was meant to skip failures already reported used to
 * run first; it read a column the dispatcher never writes and never matched
 * a row, while the log line below claimed a notification on every tick.)
 *
 * Idempotent: a pod restart mid-tick leaves the recipients not yet told to
 * the next tick.
 *
 * Phase 2A.2 follow-up: closes the loop where operators only learn
 * about backup failures by visiting the admin Email Management page.
 * Now: operators get a notification the moment a Backup CR fails
 * (typical lag: 0-5min depending on tick alignment).
 */

import * as k8s from '@kubernetes/client-node';
import { resolveRecipients } from '../notifications/recipients.js';
import { readBackupHealth, type ClusterBackupHealth, type BackupRecord } from './service.js';
import { readBackupFailureReason } from './failure-reason.js';
import { recordSystemLastSuccess } from '../system-backup/footprint-store.js';
import { reconcileBackupTasks } from '../cnpg-backup-now/progress.js';
import type { Database } from '../../db/index.js';
import { safeTick } from '../../shared/safe-tick.js';
import { withSchedulerLease } from '../../shared/scheduler-lease.js';

/**
 * Default tick interval — 5 minutes balances freshness vs apiserver
 * load. Backup CRs typically fire on cron schedules (daily / hourly),
 * so 5min is plenty fast to catch a failure within useful time. The
 * existing tenant backup-health scheduler uses the same cadence.
 */
export const CNPG_BACKUP_HEALTH_TICK_MS = 5 * 60 * 1000;

export interface CnpgBackupHealthSchedulerDeps {
  readonly db: Database;
  readonly custom: k8s.CustomObjectsApi;
  /** Reads the barman-cloud sidecar log for the reason a backup failed. */
  readonly core?: k8s.CoreV1Api;
  readonly tickMs?: number;
  readonly logger?: { warn: (msg: string, err?: unknown) => void; info?: (msg: string) => void };
}

export function startCnpgBackupHealthScheduler(
  deps: CnpgBackupHealthSchedulerDeps,
): () => void {
  const tickMs = deps.tickMs ?? CNPG_BACKUP_HEALTH_TICK_MS;
  const log = deps.logger ?? {
    // eslint-disable-next-line no-console
    warn: (msg, err) => console.warn(`[cnpg-backup-health] ${msg}`, err ?? ''),
    // eslint-disable-next-line no-console
    info: (msg) => console.info(`[cnpg-backup-health] ${msg}`),
  };

  // One replica watches: the failure notification is deduplicated by a lookup,
  // not a constraint, so replicas ticking together each send it.
  const tick = (): void => safeTick(
    'cnpg-backup-health',
    () => withSchedulerLease(deps.db, 'cnpg-backup-health', tickMs * 1.5, () => runTick(deps.db, deps.custom, log, deps.core)),
    log,
  );
  tick();

  const timer = setInterval(tick, tickMs);

  return () => clearInterval(timer);
}

/**
 * One tick of the scheduler. Public for testability — the test injects
 * a fake CustomObjectsApi + DB and asserts the right notifications are
 * created.
 */
export async function runTick(
  db: Database,
  custom: k8s.CustomObjectsApi,
  log: { warn: (msg: string, err?: unknown) => void; info?: (msg: string) => void },
  core?: k8s.CoreV1Api,
): Promise<void> {
  // An operator's "Backup now" task whose watcher died with its process
  // (cnpg-backup-now/progress.ts) is brought in line with its Backup here —
  // first, so a health read that fails does not hold it back.
  await reconcileBackupTasks(db, { custom, ...(core ? { core } : {}) }, {
    warn: (obj, msg) => log.warn(msg ?? 'reconciling backup tasks', obj),
  }).catch((err: unknown) => log.warn('reconciling "Backup now" tasks failed', err));

  let snapshot: ReadonlyArray<ClusterBackupHealth>;
  try {
    snapshot = await readBackupHealth({ custom });
  } catch (err) {
    log.warn('readBackupHealth failed', err);
    return;
  }

  // The dashboard's SYSTEM "last backup" reads this — it may not touch k8s.
  await recordSystemLastSuccess(db, snapshot)
    .catch((err: unknown) => log.warn('recording the last system backup failed', err));

  for (const cluster of snapshot) {
    if (cluster.mostRecentFailure === null) continue;
    // eslint-disable-next-line no-await-in-loop
    await notifyForFailure(db, cluster, cluster.mostRecentFailure, log, core ? { custom, core } : null);
  }
}

async function notifyForFailure(
  db: Database,
  cluster: ClusterBackupHealth,
  backup: BackupRecord,
  log: { warn: (msg: string, err?: unknown) => void; info?: (msg: string) => void },
  clients: { readonly custom: k8s.CustomObjectsApi; readonly core: k8s.CoreV1Api } | null,
): Promise<void> {
  // CNPG backups are platform-level (not tenant-scoped) — every CNPG
  // cluster is shared infrastructure. Always notify admin recipients.
  const recipients = await resolveRecipients(db, { kind: 'admin' });
  if (recipients.length === 0) {
    log.warn(
      `no admin recipients for failed CNPG backup ${backup.namespace}/${backup.name} — notification skipped`,
    );
    return;
  }

  const crError = backup.error
    ? backup.error.slice(0, 500)
    : 'Backup CR entered Failed phase without an error message.';
  // A plugin backup's CR error is barman's exit status; the reason is in the
  // sidecar's log. Best effort — without it the CR error stands alone, and a
  // read that fails does not hold the notification back: the alert goes out
  // on this tick either way.
  let diagnosed: { text: string; pod: string } | null = null;
  if (clients && backup.method === 'plugin') {
    try {
      diagnosed = await readBackupFailureReason(clients, backup.namespace, backup.name);
    } catch (err) {
      log.warn(`reading why ${backup.namespace}/${backup.name} failed`, err);
    }
  }
  const reason = diagnosed
    ? `barman-cloud on ${diagnosed.pod}: ${endSentence(diagnosed.text)} CNPG reported: ${endSentence(crError)}`
    : endSentence(crError);

  // Add useful context: how long since last successful backup, what
  // recovery flow exists. Keep the body short — the admin UI surfaces
  // full detail in the Backup Health card.
  const recoveryHint = cluster.lastSuccessSecondsAgo !== null
    ? `Last successful backup ${formatAge(cluster.lastSuccessSecondsAgo)} ago.`
    : `No prior successful backup recorded.`;

  // Dispatched, not fanned out by hand. The legacy notifyUsers path this
  // replaces wrote an in-app row and stopped there — no template, no email,
  // no preference gate, no delivery audit — for a FAILED DATABASE BACKUP.
  const { notifyAdminBackupFailed } = await import('../notifications/events.js');
  const told = await notifyAdminBackupFailed(db, {
    backupName: `${backup.namespace}/${backup.name} (cluster ${cluster.namespace}/${cluster.clusterName})`,
    errorMessage:
      `${reason} ${recoveryHint} Inspect via /backups/system → Backups, or run `
      + `\`kubectl -n ${backup.namespace} get backup.postgresql.cnpg.io\`.`,
  }, `cnpg-backup-failed:${backup.namespace}/${backup.name}`);

  // Only when this tick told someone: a standing failure comes through here
  // every tick, and all but the first are dropped by the dedupe key.
  if (told) {
    log.info?.(
      `notified admins about failed backup ${backup.namespace}/${backup.name} (cluster ${cluster.namespace}/${cluster.clusterName})`,
    );
  }
}

/** The reason runs on into the recovery hint, so it must end a sentence. */
function endSentence(s: string): string {
  const t = s.trim();
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

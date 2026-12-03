/**
 * Start a tenant bundle and answer as soon as it is reserved.
 *
 * A manual backup (the operator's "Backup now", the tenant's "Run backup
 * now") opens its progress modal — the one the task center re-opens — from
 * the bundle id in the response. The tenant route waited for the WHOLE
 * bundle before answering, so its modal opened when the backup was already
 * over, or never, when a long bundle outlived the request. Both routes now
 * answer with the id once the orchestrator has inserted the row and reserved
 * the off-site directory; the capture carries on, and the modal polls it.
 *
 * Failure handling:
 *   - Per-component errors are recorded by the orchestrator on each
 *     backup_components row and aggregated into backup_jobs.last_error.
 *   - An unexpected throw from runBundle after the reservation (a lost
 *     database connection mid-orchestration, say) bypasses that path: the
 *     row is forced to `failed` so the polling modal stops spinning (caught
 *     end to end as a 32-minute hang), and the task row and the
 *     notification say so.
 *   - A throw BEFORE the reservation rejects the start, so the caller
 *     answers with the error. The operator route used to wait on a promise
 *     only the reservation resolved, and such a request never answered.
 */
import type { FastifyBaseLogger } from 'fastify';
import { eq } from 'drizzle-orm';
import { backupJobs } from '../../db/schema.js';
import { runBundle } from './orchestrator.js';
import { bundleNotificationLabel, notificationErrorText } from './notification-label.js';
import { tenantVisibleText } from '../../shared/operator-only-text.js';

type OrchestratorDeps = Parameters<typeof runBundle>[0];
type OrchestratorInput = Parameters<typeof runBundle>[1];

/**
 * Redact credentials before writing an error message to a UI-facing
 * column (`backup_jobs.last_error`). The orchestrator may catch
 * driver-level exceptions whose `message` includes the full DSN —
 * Drizzle/pg in particular tends to surface connection strings on
 * pool errors. Operator UIs surface this verbatim, so anything that
 * looks like a credential gets masked. Server logs receive the raw
 * unredacted message separately.
 */
export function redactCredentialsForUi(message: string): string {
  return message
    // <scheme>://user:password@host  →  <scheme>://user:***@host
    .replace(/([a-zA-Z][a-zA-Z0-9+\-.]*:\/\/[^:@/\s]+):[^@\s]+@/g, '$1:***@')
    // password=<value> / pwd=<value> in URL query / log strings
    .replace(/(password|pwd|secret|token)=[^\s&"']+/gi, '$1=***')
    // AWS access-key-id pattern
    .replace(/AKIA[A-Z0-9]{12,}/g, 'AKIA***')
    // 32+ char hex blobs (likely raw key material)
    .replace(/\b[0-9a-f]{32,}\b/gi, '***');
}

/** Resolves with the bundle id once reserved; rejects if the bundle fails before that. */
export function startBundleInBackground(
  log: FastifyBaseLogger,
  deps: OrchestratorDeps,
  input: OrchestratorInput,
): Promise<string> {
  let reservedBundleId: string | null = null;
  // Within a second of the row's started_at — what a reader recognises the
  // bundle by if the failure path has to notify (never its id).
  const acceptedAt = new Date();
  return new Promise<string>((resolve, reject) => {
    runBundle(deps, {
      ...input,
      onBundleReserved: async (id) => {
        reservedBundleId = id;
        resolve(id);
        await input.onBundleReserved?.(id);
      },
    }).then(() => {
      // Every path through the orchestrator reserves before it returns; a
      // return without it would otherwise leave this request unanswered.
      if (!reservedBundleId) reject(new Error('The bundle ended before it was reserved'));
    }).catch(async (err) => {
      const rawMsg = err instanceof Error ? err.message : String(err);
      // Full message goes to server logs only.
      log.error({ err: rawMsg, bundleId: reservedBundleId }, 'tenant-bundles: background runBundle failed');
      if (!reservedBundleId) {
        reject(err);
        return;
      }
      await markAbortedBundle(log, deps, input, reservedBundleId, rawMsg, acceptedAt);
    });
  });
}

async function markAbortedBundle(
  log: FastifyBaseLogger,
  deps: OrchestratorDeps,
  input: OrchestratorInput,
  bundleId: string,
  rawMsg: string,
  acceptedAt: Date,
): Promise<void> {
  // UI-visible message: redact connection-string credentials a misbehaving
  // driver might surface in err.message (Drizzle/pg, mysql, redis, etc.).
  // The full unredacted trace is in the server log above.
  const uiMsg = redactCredentialsForUi(rawMsg).slice(0, 2000);
  try {
    await deps.db
      .update(backupJobs)
      .set({ status: 'failed', lastError: uiMsg, finishedAt: new Date() })
      .where(eq(backupJobs.id, bundleId));
  } catch (updateErr) {
    log.error(
      { err: updateErr instanceof Error ? updateErr.message : String(updateErr) },
      'tenant-bundles: failed to mark background bundle as failed',
    );
  }
  // Mirror to the task chip + notifications bell so the session learns about
  // the failure without having to re-poll. The orchestrator does this in its
  // happy-path terminal block; this is the case where runBundle threw before
  // reaching that block. The chip entry is auto-cleared (clearImmediately) so
  // a permanent red row doesn't linger after the bell catches it.
  if (!input.triggeredByUserId) return;
  try {
    const { finishByRef } = await import('../tasks/service.js');
    const { toSafeText } = await import('@insula/api-contracts');
    await finishByRef(deps.db, 'backup.bundle', bundleId, {
      status: 'failed',
      text: toSafeText('aborted'),
      // A tenant's run-now row is read in the tenant's panel: no Job
      // diagnosis or pod logs (the bundle's own error is cut on read).
      error: input.initiator === 'tenant' ? tenantVisibleText(uiMsg) : uiMsg,
      clearImmediately: true,
    });
  } catch (e) {
    log.warn({ err: e }, 'tenant-bundles: background failure → finishByRef failed');
  }
  try {
    const { notifyTenantBackupEvent } = await import('../notifications/events.js');
    await notifyTenantBackupEvent(deps.db, input.tenantId, {
      subsystem: 'Backup bundle',
      objectLabel: bundleNotificationLabel({ label: input.label ?? null, startedAt: acceptedAt }),
      detail: `The bundle aborted: ${notificationErrorText([uiMsg], bundleId, 'tenant', 2000)}`,
      severityLabel: 'failed',
      recommendedAction: 'Re-run the backup from the Backups page.',
    }, `bundle-failed:${bundleId}`);
  } catch (e) {
    log.warn({ err: e }, 'tenant-bundles: background failure → notification dispatch failed');
  }
}

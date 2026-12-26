import type { FastifyInstance } from 'fastify';
import { ApiError } from '../../shared/errors.js';
import { isPostgresRestoreInProgressClusterWide } from './service.js';

// Postgres-PITR write lock: while a PITR restore is in flight,
// reject any non-GET request that would write to the platform DB
// (the source cluster is being torn down + replaced; writes during
// that window get lost). The restore endpoint itself is allowlisted
// so the operator can monitor status. Health checks (GET) are
// unaffected. Returns 503 RESTORE_IN_PROGRESS with a Retry-After
// hint so frontends can backoff cleanly.
export function registerPostgresRestoreWriteLock(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
    const url = request.url;
    // Allowlist: status check + the PITR endpoint itself + auth/login
    // (operator may need to re-login during the long restore).
    // Use exact path matches (with optional querystring) so future
    // routes added under /api/v1/admin/postgres-restore/ don't
    // automatically bypass the lock.
    const path = url.split('?')[0];
    if (
      path === '/api/v1/admin/postgres-restore'
      || path === '/api/v1/admin/postgres-restore/status'
      || path.startsWith('/api/v1/auth/')
      || path.startsWith('/api/v1/healthz')
    ) return;
    // Cluster-wide check: any replica's in-memory lock OR the
    // DB-backed lock written at the start of orchestration. With 3
    // platform-api replicas, only the replica running the
    // orchestration has the in-memory lock — the other two need the
    // DB lock to know to reject writes. One DB read per non-GET
    // request; cached briefly under load via the existing pg
    // connection pool.
    const lock = await isPostgresRestoreInProgressClusterWide(app.db);
    if (lock.inProgress) {
      // Thrown, not sent: a sent refusal that is still in the onSend hooks when
      // the client disconnects would let Fastify go on to run the write.
      reply.header('Retry-After', '60');
      throw new ApiError(
        'RESTORE_IN_PROGRESS',
        `Postgres PITR restore in progress (started ${lock.startedAt?.toISOString()}, snapshot ${lock.snapshot}, source=${lock.source}). Writes are blocked until the restore completes.`,
        503,
        undefined,
        'Wait for the restore to complete; poll GET /api/v1/admin/postgres-restore/status',
      );
    }
  });
}

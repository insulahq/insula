/**
 * pg-boss singleton bootstrap.
 *
 * pg-boss installs its own schema (default 'pgboss') on first start.
 * It is safe to call `getBoss()` repeatedly — the underlying instance
 * is constructed once per process. Tests inject a fake via
 * `setBossForTesting()`.
 */
import { PgBoss } from 'pg-boss';
import type pg from 'pg';
import { NOTIFICATIONS_EMAIL_QUEUE, NOTIFICATIONS_NTFY_QUEUE } from './types.js';
import { DB_KEEPALIVE, identifyDbServer } from '../../../db/index.js';
import { createStaleServerGuard, type StaleServerGuard } from '../../../db/stale-server-guard.js';

/** Minimum surface of pg-boss the rest of the queue module relies on.
 *  Lets us inject a fake in tests without polyfilling the whole class. */
export interface BossLike {
  start(): Promise<unknown>;
  stop(opts?: { graceful?: boolean; timeout?: number }): Promise<unknown>;
  createQueue(queue: string): Promise<unknown>;
  /** EventEmitter surface. Present so the mandatory 'error' listener below is
   *  type-checked; fakes may omit it (see attachErrorHandler). */
  on?(event: 'error', listener: (err: unknown) => void): unknown;
  /** pg-boss's own database layer; fakes may omit it (see openGuardedPool). */
  getDb?(): unknown;
  send(
    queue: string,
    data: unknown,
    options?: { startAfter?: Date | number | string; singletonKey?: string; retryLimit?: number },
  ): Promise<string | null>;
  work<T>(
    queue: string,
    options: { teamSize?: number; teamConcurrency?: number; batchSize?: number },
    handler: (jobs: ReadonlyArray<{ id: string; data: T }>) => Promise<void>,
  ): Promise<string>;
}

let instance: BossLike | null = null;
/** pg-boss's pool reaches the same database as the API's: one probe for both. */
function newPoolGuard(): StaleServerGuard {
  return createStaleServerGuard({ name: 'pg-boss', probe: identifyDbServer });
}

/** One per process, like the instance: its `verify` goes into pg-boss's pool. */
let poolGuard: StaleServerGuard = newPoolGuard();

function buildBoss(): BossLike {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL required for pg-boss bootstrap');
  }
  // We track retries in notification_deliveries ourselves and re-enqueue
  // via startAfter, so pg-boss-side retry is disabled at queue/send time.
  // pg-boss hands its whole config to its pg.Pool, so the pool's own keys
  // (not in pg-boss's option type) reach the pool from here.
  const options = {
    connectionString,
    // pg-boss internal schema — isolated from our migration namespace.
    schema: 'pgboss',
    ...DB_KEEPALIVE,
    verify: poolGuard.verify,
  };
  return new PgBoss(options) as unknown as BossLike;
}

/** pg-boss's default database layer: a pg.Pool it creates in open(). */
interface PgBossDb {
  readonly opened: boolean;
  readonly pool?: pg.Pool;
  open(): Promise<void>;
}

function isPgBossDb(db: unknown): db is PgBossDb {
  const d = db as Partial<PgBossDb> | null;
  return typeof d === 'object' && d !== null && typeof d.open === 'function' && typeof d.opened === 'boolean';
}

/**
 * Open pg-boss's pool before start() does (start() skips an opened one),
 * so the stale-server guard sees every connection from the first. Its
 * poller and job queries would otherwise hang ~15 minutes on connections to
 * a database server that failed over, like the API's own pool.
 */
async function openGuardedPool(boss: BossLike): Promise<void> {
  const db = boss.getDb?.();
  if (!isPgBossDb(db) || db.opened) return;
  await db.open();
  if (db.pool && typeof db.pool.on === 'function') {
    poolGuard.attach(db.pool);
    poolGuard.start();
  }
}

/**
 * pg-boss is an EventEmitter, and an EventEmitter that emits 'error' with NO
 * listener makes Node throw and KILL THE PROCESS. pg-boss's background poller
 * emits 'error' for any transient database problem, so without this listener a
 * routine Postgres restart takes platform-api down with it.
 *
 * during a DR suite that restarts the CNPG cluster:
 *
 *     error: the database system is shutting down     (SQLSTATE 57P03)
 *       at async #onPoll (pg-boss/dist/navigator.js)
 *     Emitted 'error' event on PgBoss instance
 *     -> container Terminated, Reason: Error, Exit Code: 1
 *
 * That is a self-inflicted outage on every ordinary DB event — CNPG failover,
 * a minor-version upgrade, a PITR promote, a node drain. It also defeats a
 * deliberate design choice elsewhere: the liveness/readiness probe uses a
 * SHALLOW /healthz specifically "so a RUNNING pod survives a brief DB blip"
 * (backend-deployment.yaml). The pod cannot survive a blip it is killed by.
 *
 * Log and carry on: pg-boss reconnects by itself, and the delivery rows are
 * tracked in notification_deliveries with a re-enqueue scan, so a poll lost
 * during the outage is recovered rather than dropped.
 */
function attachErrorHandler(boss: BossLike): void {
  // Fakes injected by tests may not implement `on`.
  if (typeof boss.on !== 'function') return;
  boss.on('error', (err: unknown) => {
    const e = err as { code?: string; message?: string } | undefined;
    // eslint-disable-next-line no-console
    console.error(
      '[pg-boss] background error (queue keeps running, pg-boss reconnects): ' +
        `${e?.code ? `[${e.code}] ` : ''}${e?.message ?? String(err)}`,
    );
  });
}

export async function getBoss(): Promise<BossLike> {
  if (!instance) {
    instance = buildBoss();
    // BEFORE start(): the poller can emit as soon as it is running, and an
    // unhandled 'error' at that point is fatal to the process.
    attachErrorHandler(instance);
    await openGuardedPool(instance);
    await instance.start();
    await instance.createQueue(NOTIFICATIONS_EMAIL_QUEUE);
    await instance.createQueue(NOTIFICATIONS_NTFY_QUEUE);
  }
  return instance;
}

export async function stopBoss(): Promise<void> {
  await poolGuard.stop();
  // A pool opened after this is a new one: a guard attaches to one pool.
  poolGuard = newPoolGuard();
  if (instance) {
    await instance.stop({ graceful: true, timeout: 5_000 });
    instance = null;
  }
}

/** Test-only seam. Production code MUST NOT call this. */
export function setBossForTesting(b: BossLike | null): void {
  instance = b;
}

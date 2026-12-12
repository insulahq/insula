import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';
import { createStaleServerGuard, type ServerIdentity, type StaleServerGuard } from './stale-server-guard.js';

let pool: pg.Pool | null = null;
let staleServerGuard: StaleServerGuard | null = null;

/** TCP keepalive on every pooled connection: an idle one whose server went
 *  without closing it is found and dropped from the pool, instead of being
 *  handed to the next request. */
export const DB_KEEPALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 } as const;

export function getDb(connectionString: string) {
  if (!pool) {
    // Records which server each connection reached (its `verify`); the probe
    // that closes connections to a replaced server only runs once
    // startDbServerWatch() is called, by the API server (not by one-shot CLI
    // commands).
    staleServerGuard = createStaleServerGuard({ name: 'platform-api' });
    pool = new pg.Pool({
      connectionString,
      max: 25,                          // Max connections in the pool
      idleTimeoutMillis: 60_000,        // Close idle connections after 60s
      connectionTimeoutMillis: 10_000,  // Timeout for new connections
      ...DB_KEEPALIVE,
      verify: staleServerGuard.verify,
    });
    staleServerGuard.attach(pool);
    // MANDATORY. pg.Pool is an EventEmitter and emits 'error' when an IDLE
    // pooled client's backend goes away — which is exactly what a Postgres
    // restart does to every idle connection at once. An EventEmitter that
    // emits 'error' with no listener makes Node throw and kill the process,
    // so without this a CNPG failover, minor-version upgrade, PITR promote or
    // node drain takes platform-api down with the database.
    //
    // Found alongside the identical bug in the pg-boss bootstrap, which was
    // caught crashing the API in a DR run (SQLSTATE 57P03, exit code 1). Two
    // independent paths, same root shape; fixing only one leaves the door open.
    //
    // Errors on an IDLE client are not tied to a caller — the query path
    // surfaces its own errors through the awaited promise — so log and carry
    // on. pg removes the broken client from the pool and reconnects on demand.
    // The deployment's shallow /healthz exists precisely so a RUNNING pod
    // rides out a brief DB blip; it cannot ride out one that kills it.
    pool.on('error', (err: Error & { code?: string }) => {
      // eslint-disable-next-line no-console
      console.error(
        `[db] idle client error (pool recovers, no request affected): ${err.code ? `[${err.code}] ` : ''}${err.message}`,
      );
    });
  }
  return drizzle(pool, { schema });
}

/**
 * Start closing pooled connections to a database server that was replaced
 * (failover, restart, restore) instead of letting queries on them hang until
 * TCP gives up. See stale-server-guard.ts. A no-op before getDb().
 */
export function startDbServerWatch(): void {
  staleServerGuard?.start();
}

/**
 * The database server the API pool's probe reaches now (null when none
 * answered, or before getDb()). pg-boss's guard shares it: one probe
 * connection per process, not one per pool, against max_connections 100.
 */
export function identifyDbServer(): Promise<ServerIdentity | null> {
  return staleServerGuard?.identifyServer() ?? Promise.resolve(null);
}

export async function closeDb(): Promise<void> {
  await staleServerGuard?.stop();
  staleServerGuard = null;
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/**
 * Borrow a raw pg.Client from the same pool the Drizzle instance uses.
 * Required for long-lived `LISTEN` consumers (the Task Tracker SSE
 * stream) — Drizzle has no surface for `LISTEN/NOTIFY`. Caller MUST
 * release the tenant when done. The pool is initialised on first
 * `getDb()` call; this throws if called before `getDb()`.
 */
export function getPool(): pg.Pool {
  if (!pool) {
    throw new Error('db pool not initialised — call getDb(connectionString) first');
  }
  return pool;
}

export type Database = ReturnType<typeof getDb>;

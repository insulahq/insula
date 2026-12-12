/**
 * pg-boss builds its pg.Pool itself, from its whole config. The keepalive
 * and the stale-server guard's `verify` only reach that pool if pg-boss
 * passes unknown keys through and opens the pool where bootstrap.ts expects;
 * a pg-boss release that changes either would drop them silently.
 */
import { describe, it, expect, afterAll } from 'vitest';
import type pg from 'pg';
import { isDbAvailable } from '../../../test-helpers/db.js';
import { getBoss, stopBoss } from './bootstrap.js';

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('pg-boss pool (integration)', () => {
  afterAll(async () => { await stopBoss(); });

  it('gets the keepalive and the stale-server guard', async () => {
    process.env.DATABASE_URL ??= 'postgresql://platform:local-dev-password@localhost:5432/platform_test';
    const boss = await getBoss();
    const db = boss.getDb?.() as { pool?: pg.Pool } | undefined;
    const pool = db?.pool;
    expect(pool).toBeDefined();
    expect(pool!.options).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
    expect(typeof pool!.options.verify).toBe('function');
    // attach(): the guard follows the pool's removals.
    expect(pool!.listenerCount('remove')).toBeGreaterThanOrEqual(1);

    // A connection opened through verify works as before.
    const { rows } = await pool!.query('SELECT 1 AS one');
    expect(rows[0].one).toBe(1);
  });
});

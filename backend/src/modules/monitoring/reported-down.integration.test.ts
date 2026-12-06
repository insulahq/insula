/**
 * Which tenants count as "reported down" for the HTTPS availability rules,
 * against a REAL Postgres: the window arithmetic runs on the database's own
 * clock, which a mocked client would agree with whatever it was told.
 *
 * Runs in the integration suite (DATABASE_URL) or against a throwaway database
 * (WORKLOAD_HEALTH_TEST_DATABASE_URL). Every table lives in this file's own schema.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import { reportedDownNamespaces } from './reported-down.js';

const url = process.env.WORKLOAD_HEALTH_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../db/migrations/${name}`, import.meta.url)), 'utf8');
const SCHEMA = 'reported_down_test';

describe.skipIf(!url)('tenants reported down (real Postgres)', () => {
  let pool: pg.Pool;
  let db: Database;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${SCHEMA}` });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query('CREATE TABLE tenants (id varchar(36) PRIMARY KEY)');
    await pool.query(migration('0135_tenant_workload_health_episodes.sql'));
    await pool.query(migration('0199_workload_recovery_notice.sql'));
    await pool.query(migration('0201_workload_health_up_between.sql'));
    db = drizzle(pool, { schema }) as unknown as Database;
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE tenant_workload_health_events, tenants CASCADE');
    await pool.query(`INSERT INTO tenants (id) VALUES ('t1'), ('t2'), ('t3'), ('t4')`);
  });

  /** An episode; `clearedAgoSec` null = still open. */
  const episode = (tenant: string, ns: string, reason: string, notifyCount: number, clearedAgoSec: number | null) => pool.query(
    `INSERT INTO tenant_workload_health_events
       (tenant_id, workload, namespace, desired_replicas, reason, first_seen_at, notify_count, cleared_at)
     VALUES ($1, 'site', $2, 1, $3, now() - interval '1 hour', $4,
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(secs => $5::int) END)`,
    [tenant, ns, reason, notifyCount, clearedAgoSec],
  );

  it('counts an open episode whose down alert went out', async () => {
    await episode('t1', 'tenant-a', 'not_ready', 1, null);
    expect(await reportedDownNamespaces(db, 420)).toEqual(['tenant-a']);
  });

  it('counts a server outage before the tenant alert\'s grace ends: the server\'s own notice reported it', async () => {
    await episode('t1', 'tenant-a', 'node_down', 0, null);
    expect(await reportedDownNamespaces(db, 420)).toEqual(['tenant-a']);
  });

  it('does not count an episode nobody was told about yet', async () => {
    await episode('t1', 'tenant-a', 'not_ready', 0, null);
    expect(await reportedDownNamespaces(db, 420)).toEqual([]);
  });

  it('keeps a recovered tenant out for as long as the window still holds its errors', async () => {
    await episode('t1', 'tenant-a', 'not_ready', 2, 300);   // back 5 min ago
    await episode('t2', 'tenant-b', 'node_down', 1, 3600);  // back an hour ago
    expect(await reportedDownNamespaces(db, 420)).toEqual(['tenant-a']);
    expect(await reportedDownNamespaces(db, 6 * 3600 + 120)).toEqual(['tenant-a', 'tenant-b']);
  });

  it('names each namespace once, sorted', async () => {
    await episode('t3', 'tenant-c', 'node_down', 1, null);
    await pool.query(`INSERT INTO tenant_workload_health_events (tenant_id, workload, namespace, desired_replicas, reason, notify_count)
                      VALUES ('t3', 'worker', 'tenant-c', 1, 'node_down', 1)`);
    await episode('t4', 'tenant-a', 'node_down', 1, null);
    expect(await reportedDownNamespaces(db, 420)).toEqual(['tenant-a', 'tenant-c']);
  });
});

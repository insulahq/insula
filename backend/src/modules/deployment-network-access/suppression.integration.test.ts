/**
 * Public Ingress suppression against a REAL Postgres: the one statement that
 * decides which of a tenant's domains stay off the public internet.
 *
 * Needs a database — CI's integration job provides DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Database } from '../../db/index.js';
import { deleteConfig } from './service.js';
import { syncDomainSuppression } from './suppression.js';

const url = process.env.DATABASE_URL;
const SCHEMA = 'network_access_suppression_test';

describe.skipIf(!url)('public Ingress suppression (real Postgres)', () => {
  let pool: pg.Pool;
  let db: Database;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${SCHEMA}` });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    // Only the columns the statement reads.
    await pool.query(`CREATE TABLE deployments (id varchar(36) PRIMARY KEY, tenant_id varchar(36) NOT NULL)`);
    await pool.query(`CREATE TABLE domains (id varchar(36) PRIMARY KEY, tenant_id varchar(36) NOT NULL,
      suppress_public_ingress boolean NOT NULL DEFAULT false)`);
    await pool.query(`CREATE TABLE ingress_routes (id varchar(36) PRIMARY KEY, domain_id varchar(36) NOT NULL,
      deployment_id varchar(36))`);
    await pool.query(`CREATE TABLE deployment_network_access_configs (deployment_id varchar(36) PRIMARY KEY,
      mode varchar(32) NOT NULL DEFAULT 'public')`);
    db = drizzle(pool) as unknown as Database;
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE deployments, domains, ingress_routes, deployment_network_access_configs');
  });

  /** A deployment of `tenant` with a route on each domain, in `mode` (no row when undefined). */
  const app = async (id: string, tenant: string, domainIds: string[], mode?: string): Promise<void> => {
    await pool.query('INSERT INTO deployments VALUES ($1, $2)', [id, tenant]);
    for (const d of domainIds) {
      await pool.query('INSERT INTO domains (id, tenant_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [d, tenant]);
      await pool.query('INSERT INTO ingress_routes VALUES ($1, $2, $3)', [`${id}-${d}`, d, id]);
    }
    if (mode) await pool.query('INSERT INTO deployment_network_access_configs VALUES ($1, $2)', [id, mode]);
  };
  const suppressed = async (): Promise<Record<string, boolean>> => {
    const { rows } = await pool.query('SELECT id, suppress_public_ingress AS s FROM domains ORDER BY id');
    return Object.fromEntries(rows.map((r: { id: string; s: boolean }) => [r.id, r.s]));
  };
  const setFlag = (id: string, value: boolean) =>
    pool.query('UPDATE domains SET suppress_public_ingress = $2 WHERE id = $1', [id, value]);

  it('suppresses exactly the domains a Ziti-mode app routes through, whatever shares them', async () => {
    await app('tunneler', 't-a', ['dom-shared-zrok', 'dom-shared-public', 'dom-ziti-only'], 'tunneler');
    await app('zrok', 't-a', ['dom-shared-zrok', 'dom-zrok-only'], 'zrok');
    await app('public', 't-a', ['dom-shared-public', 'dom-public-only'], 'public');

    const returned = await syncDomainSuppression(db, 't-a');

    expect([...returned].sort()).toEqual(['dom-shared-public', 'dom-shared-zrok', 'dom-ziti-only']);
    expect(await suppressed()).toEqual({
      'dom-public-only': false,
      'dom-shared-public': true,
      'dom-shared-zrok': true,
      'dom-ziti-only': true,
      'dom-zrok-only': false,
    });
  });

  it('brings back a domain left suppressed, also for an app with no network-access row', async () => {
    await app('back-to-public', 't-a', ['dom-a'], 'public');
    await app('no-row', 't-a', ['dom-b']);
    await setFlag('dom-a', true);
    await setFlag('dom-b', true);

    await syncDomainSuppression(db, 't-a');

    expect(await suppressed()).toEqual({ 'dom-a': false, 'dom-b': false });
  });

  it('never writes a domain that is already right, so a shared one is not cleared even for a moment', async () => {
    await app('tunneler', 't-a', ['dom-shared'], 'tunneler');
    await app('public', 't-a', ['dom-shared'], 'public');
    await setFlag('dom-shared', true);
    const xmin = async () => (await pool.query(`SELECT xmin::text AS x FROM domains WHERE id = 'dom-shared'`)).rows[0].x;
    const before = await xmin();

    await syncDomainSuppression(db, 't-a');

    expect(await xmin()).toBe(before);
    expect(await suppressed()).toEqual({ 'dom-shared': true });
  });

  it("leaves another tenant's domains alone", async () => {
    await app('tunneler', 't-a', ['dom-a'], 'tunneler');
    await app('other', 't-b', ['dom-b'], 'public');
    await setFlag('dom-b', true);

    const returned = await syncDomainSuppression(db, 't-a');

    expect([...returned]).toEqual(['dom-a']);
    expect(await suppressed()).toEqual({ 'dom-a': true, 'dom-b': true });
  });

  it('a sync waiting on a concurrent save reads that save once it commits', async () => {
    await app('switching', 't-a', ['dom-a'], 'public');
    const other = await pool.connect();
    try {
      // Another request holds the tenant's lock while it switches the app to Ziti mode.
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtextextended('network-access/t-a', 0))`);
      await other.query(`UPDATE deployment_network_access_configs SET mode = 'tunneler' WHERE deployment_id = 'switching'`);

      const sync = syncDomainSuppression(db, 't-a');
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(await suppressed()).toEqual({ 'dom-a': false });

      await other.query('COMMIT');
      await sync;
      expect(await suppressed()).toEqual({ 'dom-a': true });
    } finally {
      other.release();
    }
  });

  it('deleting a Ziti-mode config brings its domain back unless another Ziti-mode app uses it', async () => {
    await app('leaving', 't-a', ['dom-alone', 'dom-shared'], 'tunneler');
    await app('staying', 't-a', ['dom-shared'], 'tunneler');
    await syncDomainSuppression(db, 't-a');
    expect(await suppressed()).toEqual({ 'dom-alone': true, 'dom-shared': true });

    await deleteConfig(db, 'leaving');

    expect(await suppressed()).toEqual({ 'dom-alone': false, 'dom-shared': true });
    const { rowCount } = await pool.query(`SELECT 1 FROM deployment_network_access_configs WHERE deployment_id = 'leaving'`);
    expect(rowCount).toBe(0);
  });
});

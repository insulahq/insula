/**
 * One outage of a custom container, one notice — the two reads against a REAL
 * Postgres (time windows on the database's own clock, a prefix match on the
 * dedupe key, a join over the episode table).
 *
 * Lab DEV: a quota refusal of a custom container sent "Custom deployment
 * failed" at three minutes and "workloads down" at eight, each to the operator
 * and the tenant.
 *
 * Runs in the integration suite (DATABASE_URL) or against a throwaway database
 * (WORKLOAD_HEALTH_TEST_DATABASE_URL). Tables live in this file's own schema.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import {
  FAILURE_NOTICE_LEAD_MS,
  customFailureDedupeKey,
  reportedAsCustomFailure,
  reportedByWorkloadHealth,
  tenantFailureDedupeKey,
} from './failure-notice.js';

const url = process.env.WORKLOAD_HEALTH_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../db/migrations/${name}`, import.meta.url)), 'utf8');
const T = 't1';
const LEAD = FAILURE_NOTICE_LEAD_MS / 1000;

describe.skipIf(!url)('custom container failure vs workload-health — one notice (real Postgres)', () => {
  let pool: pg.Pool;
  let db: Database;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: '-c search_path=custom_failure_notice_test' });
    await pool.query('DROP SCHEMA IF EXISTS custom_failure_notice_test CASCADE');
    await pool.query('CREATE SCHEMA custom_failure_notice_test');
    await pool.query('CREATE TABLE tenants (id varchar(36) PRIMARY KEY)');
    await pool.query(`CREATE TABLE deployments (
      id varchar(36) PRIMARY KEY, tenant_id varchar(36) NOT NULL, name text NOT NULL,
      source text NOT NULL DEFAULT 'catalog', custom_spec jsonb)`);
    await pool.query(`CREATE TABLE notification_deliveries (
      id serial PRIMARY KEY, category_id varchar(64) NOT NULL, dedupe_key varchar(128),
      status varchar(16) NOT NULL DEFAULT 'queued', queued_at timestamptz NOT NULL DEFAULT now())`);
    await pool.query(migration('0135_tenant_workload_health_episodes.sql'));
    await pool.query(migration('0141_tenant_placement.sql'));
    await pool.query(migration('0186_tenant_placement_spare_copies.sql'));
    await pool.query(migration('0199_workload_recovery_notice.sql'));
    await pool.query(migration('0200_storage_failover_announced.sql'));
    await pool.query(migration('0201_workload_health_up_between.sql'));
    db = drizzle(pool, { schema }) as unknown as Database;
  });

  afterAll(async () => {
    await pool?.query('DROP SCHEMA IF EXISTS custom_failure_notice_test CASCADE');
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE tenant_workload_health_events, deployments, notification_deliveries, tenants CASCADE');
    await pool.query(`INSERT INTO tenants (id) VALUES ('${T}'), ('t2')`);
    await pool.query(`INSERT INTO deployments (id, tenant_id, name, source, custom_spec) VALUES
      ('cd-1', '${T}', 'e2e-quota', 'custom', '{}'),
      ('cd-stack', '${T}', 'shop', 'custom', '{"services":{"web":{},"worker":{}}}'),
      ('cat-1', '${T}', 'wordpress', 'catalog', NULL),
      ('cd-other', 't2', 'e2e-quota', 'custom', '{}')`);
  });

  /** One delivery row of a failure notice for `deployment`, queued `agoSec` ago. */
  const delivery = (deployment: string, agoSec: number, opts: { tenant?: boolean; status?: string; category?: string } = {}) => pool.query(
    `INSERT INTO notification_deliveries (category_id, dedupe_key, status, queued_at) VALUES ($1, $2, $3, now() - make_interval(secs => $4))`,
    [
      opts.category ?? (opts.tenant ? 'tenant.custom_deployment_failed' : 'admin.custom_deployment_failed'),
      opts.tenant ? tenantFailureDedupeKey(deployment, 'abcdef012345') : customFailureDedupeKey(deployment, 'abcdef012345'),
      opts.status ?? 'sent',
      agoSec,
    ],
  );
  /** The failure notice as reconcile.ts sends it: the operator's copy and the tenant's. */
  const notice = async (deployment: string, agoSec: number, status = 'sent') => {
    await delivery(deployment, agoSec, { status });
    await delivery(deployment, agoSec, { tenant: true, status });
  };
  /** An open episode whose current break began `downSec` ago. */
  const episode = (workload: string, opts: { downSec: number; firstSec?: number; toldAdminSec?: number; toldTenantSec?: number; tenant?: string }) => pool.query(
    `INSERT INTO tenant_workload_health_events
       (tenant_id, workload, namespace, desired_replicas, reason, first_seen_at, down_since, notify_count, told_admin_at, told_tenant_at)
     VALUES ($1, $2, 'tenant-acme', 1, 'quota_rejected', now() - make_interval(secs => $3), now() - make_interval(secs => $4), 1,
             now() - make_interval(secs => $5::int), now() - make_interval(secs => $6::int))`,
    [opts.tenant ?? T, workload, opts.firstSec ?? opts.downSec, opts.downSec, opts.toldAdminSec ?? null, opts.toldTenantSec ?? null],
  );
  const ago = (sec: number) => new Date(Date.now() - sec * 1000);

  describe('workload-health: did the container\'s failure notice already reach both readers in this break?', () => {
    it('★ yes, when the operator\'s and the tenant\'s copies were sent after the break began', async () => {
      await notice('cd-1', 5 * 60);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(true);
    });

    it('a copy still queued or being sent counts while young: it is on its way', async () => {
      await delivery('cd-1', 60, { status: 'queued' });
      await delivery('cd-1', 60, { tenant: true, status: 'sending' });
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(true);
    });

    it('★ a copy still queued minutes later is taken for stuck: it may bounce, and reached nobody yet', async () => {
      await delivery('cd-1', 5 * 60, { status: 'queued' });
      await delivery('cd-1', 5 * 60, { tenant: true });
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(false);
    });

    it('yes, for a notice sent shortly before workload-health opened the episode (a crash is reported at once)', async () => {
      await notice('cd-1', 8 * 60 + LEAD - 30);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(true);
    });

    it.each(['muted', 'rate_limited', 'failed', 'dlq', 'skipped'])('★ no, when the operator\'s copy was %s: it reached nobody', async (status) => {
      await delivery('cd-1', 60, { status });
      await delivery('cd-1', 60, { tenant: true });
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(false);
    });

    it('★ no, when only the operator was told: the tenant still hears it from workload-health', async () => {
      await delivery('cd-1', 60);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(false);
      await delivery('cd-1', 60, { tenant: true, status: 'muted' });
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(false);
    });

    it('★ no, for a notice of an EARLIER break of the same episode: a relapse is told again', async () => {
      // Two minutes refused, told; four and a half healthy; refused again. The
      // container's notice for the relapse is deduplicated (same reason), so
      // the relapse would reach nobody if this counted.
      await notice('cd-1', 9 * 60);
      // The relapse began two minutes ago; the notice is older than that, less the lead.
      expect(9 * 60).toBeGreaterThan(2 * 60 + LEAD);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(2 * 60))).toBe(false);
    });

    it('★ a quick relapse does not borrow the lead: the notice of the break before does not count', async () => {
      // Break 1 told at T0, the container ran for two minutes, broke again at
      // T0+3m: inside the lead, but not the same break.
      await notice('cd-1', 3 * 60);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(0), true)).toBe(true);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(0), false)).toBe(false);
    });

    it('no, when its own dedupe held the notice back (nothing was sent this break)', async () => {
      await notice('cd-1', 20 * 24 * 3600);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(false);
    });

    it('finds the container of a multi-service stack by its service workload', async () => {
      await notice('cd-stack', 60);
      expect(await reportedAsCustomFailure(db, T, 'shop-worker', ago(8 * 60))).toBe(true);
      expect(await reportedAsCustomFailure(db, T, 'shop', ago(8 * 60))).toBe(false);
    });

    it('no, for a catalog workload, another tenant\'s container, or another notice', async () => {
      await notice('cat-1', 60);
      await notice('cd-other', 60);
      await delivery('cd-1', 60, { category: 'admin.tenant_workloads_down' });
      await delivery('cd-1', 60, { tenant: true, category: 'tenant.workloads_down' });
      expect(await reportedAsCustomFailure(db, T, 'wordpress', ago(8 * 60))).toBe(false);
      expect(await reportedAsCustomFailure(db, T, 'e2e-quota', ago(8 * 60))).toBe(false);
    });
  });

  describe('custom containers: which readers did workload-health already tell in this break?', () => {
    const row = (name: string, customSpec: unknown = {}) => ({ tenantId: T, name, customSpec });

    it('★ both, when its "workloads down" reached the operator and the tenant during this break', async () => {
      // Unschedulable: workload-health speaks at eight minutes, the container fails at sixty.
      await episode('e2e-quota', { downSec: 60 * 60, toldAdminSec: 52 * 60, toldTenantSec: 52 * 60 });
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: true, tenant: true });
    });

    it('only the reader it reached: the other copy is still sent', async () => {
      await episode('e2e-quota', { downSec: 60 * 60, toldAdminSec: 52 * 60 });
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: true, tenant: false });
    });

    it('★ neither, when it was announced without telling anyone (held back for the container\'s own notice, or muted)', async () => {
      await episode('e2e-quota', { downSec: 20 * 60 });
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: false, tenant: false });
    });

    it('★ neither, when what it told was about an earlier break of the episode', async () => {
      await episode('e2e-quota', { firstSec: 40 * 60, downSec: 5 * 60, toldAdminSec: 30 * 60, toldTenantSec: 30 * 60 });
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: false, tenant: false });
    });

    it('a row from before down_since existed is read from its first break', async () => {
      await episode('e2e-quota', { downSec: 60 * 60, toldAdminSec: 52 * 60, toldTenantSec: 52 * 60 });
      await pool.query('UPDATE tenant_workload_health_events SET down_since = NULL');
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: true, tenant: true });
    });

    it('neither once the outage is over', async () => {
      await episode('e2e-quota', { downSec: 60 * 60, toldAdminSec: 52 * 60, toldTenantSec: 52 * 60 });
      await pool.query('UPDATE tenant_workload_health_events SET cleared_at = now()');
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: false, tenant: false });
    });

    it('looks at every workload of a stack, and only at this tenant', async () => {
      await episode('shop-web', { downSec: 30 * 60, toldAdminSec: 20 * 60, toldTenantSec: 20 * 60 });
      await episode('e2e-quota', { downSec: 30 * 60, toldAdminSec: 20 * 60, toldTenantSec: 20 * 60, tenant: 't2' });
      expect(await reportedByWorkloadHealth(db, row('shop', { services: { web: {}, worker: {} } }))).toEqual({ admin: true, tenant: true });
      expect(await reportedByWorkloadHealth(db, row('e2e-quota'))).toEqual({ admin: false, tenant: false });
    });
  });
});

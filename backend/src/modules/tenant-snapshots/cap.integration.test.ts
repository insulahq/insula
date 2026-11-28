/**
 * The per-tenant snapshot cap and the expiry, against a REAL Postgres: creates
 * sent at once must not pass the cap together (a mocked client agrees with
 * any count), and a snapshot on a new install expires after the 30-day
 * column default.
 *
 * Runs in the integration suite (DATABASE_URL).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, ne } from 'drizzle-orm';
import { isDbAvailable, runMigrations, cleanTables, closeTestDb, getTestDb } from '../../test-helpers/db.js';
import { seedPlan, seedRegion, seedTenant } from '../../test-helpers/fixtures.js';
import { tenantVolumeSnapshots } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { createSnapshot, __test } from './service.js';

const dbAvailable = await isDbAvailable();

// The VolumeSnapshot create is the only Kubernetes call createSnapshot makes.
// A short delay keeps several creates in flight at once.
const k8s = {
  custom: {
    createNamespacedCustomObject: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return {};
    },
  },
} as unknown as K8sClients;

describe.skipIf(!dbAvailable)('tenant snapshot cap and expiry (real Postgres)', () => {
  const db = () => getTestDb() as unknown as Database;
  let tenantId = '';

  beforeAll(async () => { await runMigrations(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTables();
    const region = await seedRegion(db());
    const plan = await seedPlan(db());
    tenantId = (await seedTenant(db(), region.id, plan.id)).id;
  });

  const usable = async () => (await db().select({ id: tenantVolumeSnapshots.id })
    .from(tenantVolumeSnapshots)
    .where(and(eq(tenantVolumeSnapshots.tenantId, tenantId), ne(tenantVolumeSnapshots.status, 'error')))).length;

  it('★ creates sent at once stop exactly at the cap', async () => {
    const max = __test.MAX_SNAPSHOTS_PER_TENANT;
    const results = await Promise.allSettled(
      Array.from({ length: max + 10 }, (_, i) => createSnapshot({ db: db(), k8s }, tenantId, { label: `burst ${i}` })),
    );
    const refused = results.filter((r) => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(max);
    expect(refused).toHaveLength(10);
    for (const r of refused) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'SNAPSHOT_LIMIT_REACHED', status: 409 });
    }
    expect(await usable()).toBe(max);
  });

  it('a new install keeps a snapshot for 30 days', async () => {
    const snap = await createSnapshot({ db: db(), k8s }, tenantId, {});
    const hours = (Date.parse(snap.expiresAt) - Date.parse(snap.createdAt)) / 3_600_000;
    expect(hours).toBe(720);
  });
});

/**
 * Which CPU model a catalog deployment is rendered under (ADR-062), against
 * real Postgres. The deployer is a spy: what is checked is the model each path
 * hands it, and that the resource breakdown splits a tier value across
 * reservation-era component floors instead of refusing it.
 *
 * The application has two components whose CPU floors (50m + 100m) exceed
 * every tier value — the shape every multi-component community entry has.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { cleanTables, closeTestDb, getTestDb, isDbAvailable, runMigrations } from '../../test-helpers/db.js';
import { seedPlan, seedRegion, seedTenant } from '../../test-helpers/fixtures.js';
import { catalogEntries, deployments, tenants } from '../../db/schema.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { DeployCatalogEntryInput } from './k8s-deployer.js';

const rendered: DeployCatalogEntryInput[] = [];
vi.mock('./k8s-deployer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./k8s-deployer.js')>()),
  deployCatalogEntry: vi.fn(async (_k8s: unknown, input: DeployCatalogEntryInput) => {
    rendered.push(input);
  }),
}));

const { getResourceBreakdown, redeployWithCurrentConfig, updateDeploymentResources } = await import('./service.js');

const dbAvailable = await isDbAvailable();
const notFound = Object.assign(new Error('not found'), { code: 404, statusCode: 404 });
const k8s = {
  core: {
    listNamespacedPod: vi.fn(async () => ({ items: [] })),
    deleteNamespacedPod: vi.fn(async () => undefined),
    readNamespacedResourceQuota: vi.fn(async () => { throw notFound; }),
  },
} as unknown as K8sClients;

describe.skipIf(!dbAvailable)('CPU model at render (integration)', () => {
  const db = () => getTestDb();
  let tenantId = '';
  let deploymentId = '';

  beforeAll(async () => { await runMigrations(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    rendered.length = 0;
    await cleanTables();
    const plan = await seedPlan(db(), { cpuTier: 'highest' });
    const tenant = await seedTenant(db(), (await seedRegion(db())).id, plan.id);
    tenantId = tenant.id;
    const entryId = randomUUID();
    await db().insert(catalogEntries).values({
      id: entryId,
      code: `wiki-${entryId.slice(0, 6)}`,
      name: 'Wiki',
      type: 'application',
      components: [
        { name: 'app', type: 'deployment', image: 'wiki:2', ports: [{ port: 3000 }], resourceShare: { weight: 2, minCpu: '50m', minMemory: '256Mi' } },
        { name: 'db', type: 'deployment', image: 'postgres:18', ports: [{ port: 5432 }], resourceShare: { weight: 1, minCpu: '100m', minMemory: '256Mi' } },
      ],
    } as typeof catalogEntries.$inferInsert);
    deploymentId = randomUUID();
    await db().insert(deployments).values({
      id: deploymentId, tenantId, name: 'wiki', catalogEntryId: entryId,
      cpuRequest: '100m', memoryRequest: '1Gi', status: 'running', storagePath: 'application/wiki/wiki',
    } as typeof deployments.$inferInsert);
  });

  const setMode = (mode: 'legacy' | 'tiered') =>
    db().update(tenants).set({ cpuSchedulingMode: mode }).where(eq(tenants.id, tenantId));
  const row = async () => (await db().select().from(deployments).where(eq(deployments.id, deploymentId)))[0]!;

  it('a resize renders under the tenant\'s own model', async () => {
    await setMode('legacy');
    await updateDeploymentResources(db(), tenantId, deploymentId, { cpu_request: '500m' }, k8s);
    await setMode('tiered');
    await updateDeploymentResources(db(), tenantId, deploymentId, { cpu_request: '500m' }, k8s);
    expect(rendered.map((r) => [r.cpuScheduling, r.cpuRequest])).toEqual([
      ['legacy', '500m'],
      // On shares the request is the tier (Highest = 100m), whatever was asked.
      ['tiered', '100m'],
    ]);
  });

  it('a deployment the share migration re-tiered renders on shares while its tenant is still legacy', async () => {
    // What the migration's re-tier does: store the prior request, then resize
    // to the tier value — the tenant is marked tiered only as the last step.
    await setMode('legacy');
    await db().update(deployments).set({ cpuRequestPreMigration: '500m' }).where(eq(deployments.id, deploymentId));
    await updateDeploymentResources(db(), tenantId, deploymentId, { cpu_request: '100m' }, k8s);
    // A migration that stopped there: a later redeploy and the breakdown agree.
    await redeployWithCurrentConfig(db(), await row(), k8s);
    expect(rendered.map((r) => [r.cpuScheduling, r.cpuRequest])).toEqual([['tiered', '100m'], ['tiered', '100m']]);
    const breakdown = await getResourceBreakdown(db(), tenantId, deploymentId);
    expect(breakdown.components.map((c) => c.cpu)).toEqual(['34m', '66m']);
  });

  it('a redeploy carries the tenant\'s model', async () => {
    await setMode('tiered');
    await redeployWithCurrentConfig(db(), await row(), k8s);
    expect(rendered.map((r) => r.cpuScheduling)).toEqual(['tiered']);
  });

  it('the breakdown splits a tier value across floors that exceed it, and still refuses on reservations', async () => {
    await setMode('tiered');
    const onShares = await getResourceBreakdown(db(), tenantId, deploymentId);
    expect(onShares.components.map((c) => [c.name, c.cpu])).toEqual([['app', '34m'], ['db', '66m']]);

    await setMode('legacy');
    await expect(getResourceBreakdown(db(), tenantId, deploymentId)).rejects.toMatchObject({
      code: 'INSUFFICIENT_RESOURCE_BUDGET',
      details: expect.objectContaining({ shortOn: 'cpu' }),
    });
  });
});

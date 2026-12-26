/**
 * A deployment that lacks a parameter its catalog entry requires, on real
 * Postgres: refused with the names of what is missing and no row left behind;
 * a parameter with a catalog default takes it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closeTestDb, cleanTables, getTestDb, isDbAvailable, runMigrations } from '../../test-helpers/db.js';
import { seedPlan, seedRegion, seedTenant } from '../../test-helpers/fixtures.js';
import { catalogEntries, deployments } from '../../db/schema.js';
import { createDeployment } from './service.js';

const dbAvailable = await isDbAvailable();
type Input = Parameters<typeof createDeployment>[2];

describe.skipIf(!dbAvailable)('required catalog parameters (integration)', () => {
  const db = () => getTestDb();
  let tenantId = '';
  let entryId = '';

  beforeAll(async () => { await runMigrations(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTables();
    const region = await seedRegion(db());
    const plan = await seedPlan(db());
    tenantId = (await seedTenant(db(), region.id, plan.id)).id;
    entryId = randomUUID();
    await db().insert(catalogEntries).values({
      id: entryId, code: 'shop', name: 'Shop', type: 'application', image: 'example.test/shop:1.0',
      components: [{ name: 'shop', type: 'deployment', image: 'example.test/shop:1.0', ports: [{ port: 8080, protocol: 'tcp' }] }],
      envVars: { fixed: { MODE: 'live' }, generated: ['SECRET_KEY'] },
      parameters: [
        { key: 'ADMIN_USER', label: 'Admin user', type: 'string', required: true, default: 'admin' },
        { key: 'ADMIN_PASSWORD', label: 'Admin password', type: 'secret', required: true },
        { key: 'ADMIN_EMAIL', label: 'Admin email', type: 'string', required: true },
        { key: 'MODE', label: 'Mode', type: 'string', required: true },
        { key: 'SECRET_KEY', label: 'Secret key', type: 'secret', required: true },
        { key: 'THEME', label: 'Theme', type: 'string' },
      ],
    } as unknown as typeof catalogEntries.$inferInsert);
  });

  const deploy = (configuration?: Record<string, unknown>) => createDeployment(
    db(), tenantId, { catalog_entry_id: entryId, name: 'shop-one', configuration } as Input, 'actor',
  );

  it('refuses it, names only what the tenant must give, and stores nothing', async () => {
    await expect(deploy()).rejects.toMatchObject({
      code: 'MISSING_REQUIRED_PARAMETERS', status: 400, details: { missing: ['ADMIN_PASSWORD', 'ADMIN_EMAIL'] },
    });
    await expect(deploy({ ADMIN_PASSWORD: 'given', ADMIN_EMAIL: ' ' })).rejects.toMatchObject({
      message: expect.stringContaining('Admin email (ADMIN_EMAIL)'), details: { missing: ['ADMIN_EMAIL'] },
    });
    expect(await db().select().from(deployments)).toHaveLength(0);
  });

  it('accepts it once they are given, and stores the catalog default for the rest', async () => {
    await deploy({ ADMIN_PASSWORD: 'given', ADMIN_EMAIL: 'shop@example.test', ADMIN_USER: '' });
    const [row] = await db().select().from(deployments);
    expect(row!.configuration).toMatchObject({
      ADMIN_USER: 'admin', ADMIN_PASSWORD: 'given', ADMIN_EMAIL: 'shop@example.test', MODE: 'live',
    });
    expect((row!.configuration as Record<string, string>).SECRET_KEY).toHaveLength(32);
  });

  it('keeps a value that differs from the default', async () => {
    await deploy({ ADMIN_PASSWORD: 'given', ADMIN_EMAIL: 'shop@example.test', ADMIN_USER: 'owner' });
    const [row] = await db().select().from(deployments);
    expect(row!.configuration).toMatchObject({ ADMIN_USER: 'owner' });
  });
});

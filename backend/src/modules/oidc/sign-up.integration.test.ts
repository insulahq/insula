/**
 * The first sign-in of an unknown person at a tenant provider that creates
 * tenants, against a real Postgres: what the new tenant is stored with, what
 * happens when it cannot be created, and the repair of the tenants that were
 * stored with a plan and region that do not exist (migration 0206).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { tenantResponseSchema } from '@insula/api-contracts';
import { isDbAvailable, runMigrations, closeTestDb, getTestDb } from '../../test-helpers/db.js';
import { seedPlan, seedRegion, seedTenant } from '../../test-helpers/fixtures.js';
import { hostingPlans, oidcProviders, regions, tenants, users } from '../../db/schema.js';
import { findOrCreateOidcUser } from './service.js';
import { getTenantById } from '../tenants/service.js';

const dbAvailable = await isDbAvailable();
const MIGRATION = readFileSync(
  fileURLToPath(new URL('../../db/migrations/0206_sso_signup_tenants_get_a_plan.sql', import.meta.url)), 'utf8');

describe.skipIf(!dbAvailable)('SSO sign-up that creates a tenant (integration)', () => {
  const db = () => getTestDb();
  const provider = {
    id: '00000000-0000-4000-8000-0000000000c1', displayName: 'Accounts', issuerUrl: 'https://id.example.test',
    clientId: 'client', clientSecretEncrypted: 'x', panelScope: 'tenant', enabled: 1, autoProvision: 1,
  } as unknown as typeof oidcProviders.$inferSelect;
  const claims = (over: Record<string, unknown> = {}) => ({
    sub: 'sub-1', iss: 'https://id.example.test', aud: 'client', exp: 9999999999, iat: 1000000000,
    email: 'New.Person@example.test', email_verified: true, name: 'New Person', ...over,
  }) as Parameters<typeof findOrCreateOidcUser>[1];
  const signUp = (over: Record<string, unknown> = {}) => findOrCreateOidcUser(db(), claims(over), provider);

  beforeAll(async () => { await runMigrations(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await db().execute(sql.raw('TRUNCATE TABLE users, tenants, hosting_plans, regions CASCADE'));
  });

  async function seedPlatform() {
    const other = await seedRegion(db());
    const home = await seedRegion(db());
    const cheap = await seedPlan(db(), { monthlyPriceUsd: '5.00' });
    await seedPlan(db(), { monthlyPriceUsd: '50.00' });
    await seedPlan(db(), { monthlyPriceUsd: '1.00', status: 'deprecated' });
    await seedTenant(db(), home.id, cheap.id, { isSystem: true });
    return { other, home, cheap };
  }

  it('stores the tenant on the cheapest active plan, in the platform\'s region', async () => {
    const { home, cheap } = await seedPlatform();
    const user = await signUp();
    expect(user).toMatchObject({ email: 'new.person@example.test', roleName: 'tenant_admin', panel: 'tenant' });
    const tenant = await getTenantById(db(), user!.tenantId!);
    expect(tenant).toMatchObject({
      planId: cheap.id, regionId: home.id, name: 'New Person', status: 'pending', provisioningStatus: 'unprovisioned',
    });
    expect(tenantResponseSchema.pick({ planId: true, regionId: true }).safeParse(tenant).success).toBe(true);
    // One login, without a password: no placeholder administrator beside it.
    expect(await db().select().from(users).where(eq(users.tenantId, tenant.id))).toHaveLength(1);
    expect(user!.passwordHash).toBeNull();
  });

  it('names the tenant after the address when the provider sends an empty name', async () => {
    await seedPlatform();
    const user = await signUp({ name: ' ' });
    expect((await getTenantById(db(), user!.tenantId!)).name).toBe('new.person');
  });

  it('takes a name of any length', async () => {
    await seedPlatform();
    const user = await signUp({ name: 'Maria Alexandra Fernandez '.repeat(12) });
    const tenant = await getTenantById(db(), user!.tenantId!);
    expect(tenant.kubernetesNamespace.length).toBeLessThanOrEqual(63);
    expect(user!.fullName).toHaveLength(255);
  });

  it('leaves no tenant behind when the address is an administrator\'s', async () => {
    await seedPlatform();
    await db().insert(users).values({
      id: crypto.randomUUID(), email: 'new.person@example.test', fullName: 'Admin', roleName: 'admin', panel: 'admin', status: 'active',
    });
    await expect(signUp()).rejects.toMatchObject({ code: 'EMAIL_IN_USE', status: 409 });
    expect(await db().select().from(tenants).where(eq(tenants.isSystem, false))).toHaveLength(0);
  });

  it('leaves exactly one tenant when the same person signs up twice at once', async () => {
    await seedPlatform();
    const [a, b, c] = await Promise.all([signUp(), signUp(), signUp()]);
    expect(new Set([a!.id, b!.id, c!.id]).size).toBe(1);
    const owned = await db().select().from(tenants).where(eq(tenants.isSystem, false));
    expect(owned).toHaveLength(1);
    expect(await db().select().from(users).where(eq(users.tenantId, owned[0]!.id))).toHaveLength(1);
  });

  it('refuses when no plan is on offer', async () => {
    await seedRegion(db());
    await seedPlan(db(), { status: 'deprecated' });
    await expect(signUp()).rejects.toMatchObject({ code: 'NO_ACTIVE_PLAN', status: 409 });
    expect(await db().select().from(tenants)).toHaveLength(0);
  });

  describe('migration 0206', () => {
    it('gives the tenants stored with "default" a real plan and region, and touches no other', async () => {
      const { other, home, cheap } = await seedPlatform();
      const dear = (await db().select().from(hostingPlans).where(eq(hostingPlans.monthlyPriceUsd, '50.00')))[0]!;
      const broken = await seedTenant(db(), 'default', 'default');
      const fine = await seedTenant(db(), other.id, dear.id);
      for (let run = 0; run < 2; run += 1) {
        await db().execute(sql.raw(MIGRATION));
        expect(await getTenantById(db(), broken.id)).toMatchObject({ planId: cheap.id, regionId: home.id });
        expect(await getTenantById(db(), fine.id)).toMatchObject({ planId: dear.id, regionId: other.id });
      }
    });

    it('changes nothing when there is no plan or region to give', async () => {
      const broken = await seedTenant(db(), 'default', 'default');
      await db().execute(sql.raw(MIGRATION));
      expect(await getTenantById(db(), broken.id)).toMatchObject({ planId: 'default', regionId: 'default' });
      expect(await db().select().from(regions)).toHaveLength(0);
    });
  });
});

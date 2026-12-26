import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { isDbAvailable, runMigrations, cleanTables, closeTestDb, getTestDb } from '../../test-helpers/db.js';
import { buildTestApp, generateToken } from '../../test-helpers/app.js';
import { seedDomain, seedRegion, seedPlan, seedTenant } from '../../test-helpers/fixtures.js';
import { mailboxes, mailboxQuotaEvents, emailDomains, tenantPlacementState, tenantStorageFailovers } from '../../db/schema.js';

const dbAvailable = await isDbAvailable();

/**
 * Every route of the tenants module, answering with real rows. The test app
 * enforces the declared contracts, so a wrong shape is a 500 here — but only
 * for data that exists: an empty list proves nothing. Hence one tenant with
 * every column filled and one with only the required ones.
 * (Storage placement needs a cluster and answers its empty form here; the
 * service returns the contract's own type.)
 */
describe.skipIf(!dbAvailable)('Tenants routes answer their contracts (integration)', () => {
  let app: FastifyInstance;
  let token: string;
  let full: string;
  let bare: string;
  let planId: string;
  let regionId: string;

  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
    expect(res.statusCode, `${method} ${url}: ${res.body.slice(0, 500)}`).toBeLessThan(300);
    return res.statusCode === 204 ? undefined : res.json().data;
  };

  beforeAll(async () => {
    await runMigrations();
    app = await buildTestApp();
    token = generateToken(app, { role: 'super_admin' });
  });

  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    await cleanTables();
    const db = getTestDb();
    regionId = (await seedRegion(db)).id;
    planId = (await seedPlan(db)).id;
    const now = new Date();
    bare = (await seedTenant(db, regionId, planId)).id;
    full = (await seedTenant(db, regionId, planId, {
      contactName: 'Ada Example', secondaryEmail: 'second@example.test', phoneE164: '+15550100',
      billingStreetAddress: '1 Example Street', billingPostalAddress: '1000', billingCity: 'Example', billingCountry: 'DE',
      privateWorkerSharedSecret: 'must-never-be-sent',
      cpuLimitOverride: '1.50', cpuBurstCoresOverride: '2.00', cpuMigratedAt: now, memoryLimitOverride: '2.00',
      storageLimitOverride: '10.00', bandwidthLimitOverride: 100, bandwidthGbUsed: '99.5', bandwidthCycleStart: now,
      bandwidthCapped: true, bandwidthCappedAt: now, maxSubUsersOverride: 5, monthlyPriceOverride: '9.99',
      includeInScheduledBundlesOverride: true, allowCustomContainersOverride: true, maxMailboxesOverride: 5,
      maxApplicationsOverride: 5, maxMailboxSizeMbOverride: 500, emailSendRateLimit: 10, emailSendRateLimitDaily: 100,
      timezone: 'UTC', nodeName: 'node-1', createdBy: 'system', subscriptionExpiresAt: now, suspendedAt: now, archivedAt: now,
    })).id;
    await db.insert(tenantPlacementState).values({
      tenantId: full, status: 'misplaced', primaryNode: 'node-1', actualNodes: ['node-2'], workloadNodes: ['node-2'],
      dataNodes: ['node-2'], attachedNodes: ['node-2'], reasons: ['on node-2'], misplacedSince: now,
    });
    await db.insert(tenantStorageFailovers).values({
      id: crypto.randomUUID(), tenantId: full, volumeName: 'volume-1', pvcName: 'pvc-1',
      remountRequestedAt: now, nodesBefore: ['node-1'], nodesAfter: ['node-2'],
    });
  });

  it('the list, a full tenant and one with only the required columns', async () => {
    expect(await call('GET', '/tenants')).toHaveLength(2);
    expect((await call('GET', `/tenants/${full}`)).billingAddress.city).toBe('Example');
    expect((await call('GET', `/tenants/${bare}`)).contactName).toBeNull();
    expect((await call('PATCH', `/tenants/${full}`, { name: 'Renamed' })).name).toBe('Renamed');
  });

  it('the SYSTEM tenant, whose plan and region are called `default`', async () => {
    const db = getTestDb();
    await seedRegion(db, { id: 'default' });
    await seedPlan(db, { id: 'default' });
    const system = (await seedTenant(db, 'default', 'default')).id;
    expect((await call('GET', `/tenants/${system}`)).planId).toBe('default');
    expect(await call('GET', '/tenants')).toHaveLength(3);
  });

  it('never sends the private-worker secret', async () => {
    const read = JSON.stringify(await call('GET', `/tenants/${full}`));
    const patched = JSON.stringify(await call('PATCH', `/tenants/${full}`, { name: 'Renamed' }));
    const exported = await app.inject({ method: 'GET', url: '/api/v1/admin/export', headers: { authorization: `Bearer ${token}` } });
    expect(exported.json().data.tenants).toHaveLength(2);
    for (const sent of [read, patched, exported.body]) {
      expect(sent).not.toContain('must-never-be-sent');
      expect(sent).not.toContain('privateWorkerSharedSecret');
    }
  });

  it('create, with and without the optional fields', async () => {
    const created = await call('POST', '/tenants', { name: 'Created', primary_email: 'created@example.com', plan_id: planId, region_id: regionId });
    expect(created.tenantUser.generatedPassword).toBeTruthy();
    const complete = await call('POST', '/tenants', {
      name: 'Complete', primary_email: 'complete@example.com', plan_id: planId, region_id: regionId,
      contact_name: 'Ada Example', phone_e164: '+15550100',
      billing_address: { street_address: '1 Example Street', postal_address: '1000', city: 'Example', country: 'DE' },
    });
    expect(complete.billingAddress.city).toBe('Example');
  });

  it('placement, storage placement and issues of every kind', async () => {
    const db = getTestDb();
    const domain = await seedDomain(db, full);
    const emailDomainId = crypto.randomUUID();
    const mailboxId = crypto.randomUUID();
    await db.insert(emailDomains).values({ id: emailDomainId, domainId: domain.id, tenantId: full });
    await db.insert(mailboxes).values({
      id: mailboxId, emailDomainId, tenantId: full, localPart: 'box', fullAddress: 'box@example.test', quotaMb: 100, usedMb: 100,
    });
    await db.insert(mailboxQuotaEvents).values({ mailboxId, threshold: 100 });

    const placement = await call('GET', `/tenants/${full}/placement`);
    expect(placement.placement).not.toBeNull();
    expect(placement.failovers).toHaveLength(1);
    expect((await call('GET', `/tenants/${bare}/placement`)).placement).toBeNull();
    await call('GET', `/tenants/${full}/storage-placement`);
    const kinds = (await call('GET', '/tenants/issues'))[full].map((i: { kind: string }) => i.kind).sort();
    expect(kinds).toEqual(['bandwidth_capped', 'mailbox_quota', 'placement_misplaced', 'subscription_expiring']);
  });

  it('team members, from creation to removal, and impersonation', async () => {
    const admin = await call('POST', `/tenants/${bare}/users`, { email: 'lead@example.com', full_name: 'Lead', role_name: 'tenant_admin' });
    const member = await call('POST', `/tenants/${bare}/users`, { email: 'member@example.com', full_name: 'Member' });
    expect(await call('GET', `/tenants/${bare}/users`)).toHaveLength(2);
    expect((await call('PATCH', `/tenants/${bare}/users/${member.id}`, { full_name: 'Changed' })).fullName).toBe('Changed');
    expect((await call('POST', `/tenants/${bare}/users/${member.id}/reset-password`)).password).toBeTruthy();
    expect((await call('POST', `/admin/impersonate/${bare}`)).user.id).toBe(admin.id);
    await call('DELETE', `/tenants/${bare}/users/${member.id}`);
  });

  it('an import names the row that failed', async () => {
    const result = await call('POST', '/admin/import?dry_run=true', { version: '1.0', tenants: [{ id: 'broken' }] });
    expect(result.errors).toEqual([{ resource: 'tenant', id: 'broken', error: expect.stringContaining('Missing required fields') }]);
  });

  it('bulk actions, and deleting one tenant', async () => {
    const missing = crypto.randomUUID();
    const suspended = await call('POST', '/admin/tenants/bulk', { tenant_ids: [bare, missing], action: 'suspend' });
    expect(suspended.succeeded.length + suspended.failed.length).toBe(2);
    expect(await call('DELETE', `/tenants/${full}`)).toHaveProperty('transitionId');
    const removed = await call('DELETE', '/admin/tenants/bulk', { tenant_ids: [bare, missing] });
    expect(removed.succeeded.length + removed.failed.length).toBe(2);
  });
});

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { registerAuth } from '../../middleware/auth.js';
import { hostingPlans, tenants } from '../../db/schema.js';

/**
 * PATCH /admin/plans/:id with a storage_limit change: the tenants that follow
 * the plan get their volumes grown, or keep their size when the plan shrinks;
 * a shrink is refused while they would be left over their limit.
 */

const calls: string[] = [];
const resizeTenant = vi.fn(async (_ctx: unknown, tenantId: string): Promise<{ operationId: string; noop?: boolean }> => {
  calls.push(`resize:${tenantId}`);
  if (tenantId === 'busy') throw new Error('another storage operation is running');
  if (tenantId === 'large') return { operationId: `op-${tenantId}`, noop: true };
  return { operationId: `op-${tenantId}` };
});
const applyResourceQuota = vi.fn(async (_k8s: unknown, ns: string) => {
  calls.push(`quota:${ns}`);
  if (ns === 'ns-noquota') throw new Error('quota admission webhook unavailable');
});

vi.mock('../storage-lifecycle/service.js', () => ({ resizeTenant }));
vi.mock('../storage-lifecycle/snapshot-store.js', () => ({ resolveSnapshotStore: vi.fn(async () => ({})) }));
vi.mock('../k8s-provisioner/k8s-client.js', () => ({ createK8sClients: vi.fn(() => ({})) }));
vi.mock('../k8s-provisioner/service.js', () => ({ applyResourceQuota }));

let followers: Array<{ id: string; name: string; status: string }> = [];
vi.mock('./storage-cascade.js', async (importActual) => ({
  ...(await importActual<typeof import('./storage-cascade.js')>()),
  planStorageFollowers: vi.fn(async () => followers),
}));

const { planRoutes } = await import('./routes.js');

let plan = { id: 'p1', code: 'big', storageLimit: '3.00', memoryLimit: '1.00', cpuLimit: '1' };
const updates: Array<{ table: string; values: Record<string, unknown> }> = [];
const onPlan = () => followers.map((f) => ({ ...f, kubernetesNamespace: `ns-${f.id}`, storageLimitOverride: null }));

const db: Record<string, unknown> = {
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    calls.push('tx');
    return fn(db);
  },
  select: () => ({
    from: (table: unknown) => ({
      where: async () => (table === hostingPlans ? [plan] : onPlan()),
      orderBy: async () => [plan],
    }),
  }),
  update: (table: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: async () => {
        const name = table === hostingPlans ? 'plans' : table === tenants ? 'tenants' : 'other';
        updates.push({ table: name, values });
        calls.push(`update:${name}`);
        if (name === 'plans') plan = { ...plan, ...values } as typeof plan;
      },
    }),
  }),
};

describe('PATCH /admin/plans/:id — storage reaches the tenants on the plan', () => {
  let app: FastifyInstance;
  let token: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    registerAuth(app);
    app.setErrorHandler(errorHandler);
    app.decorate('db', db);
    app.decorate('config', {});
    await app.register(planRoutes, { prefix: '/api/v1' });
    await app.ready();
    token = app.jwt.sign({ sub: 'admin-1', role: 'super_admin', panel: 'admin', iat: Math.floor(Date.now() / 1000) });
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    plan = { id: 'p1', code: 'big', storageLimit: '3.00', memoryLimit: '1.00', cpuLimit: '1' };
    followers = [
      { id: 't1', name: 'Alpha', status: 'active' },
      { id: 't2', name: 'Beta', status: 'archived' },
    ];
    updates.length = 0;
    calls.length = 0;
    resizeTenant.mockClear();
  });

  const patch = (body: Record<string, unknown>) => app.inject({
    method: 'PATCH',
    url: '/api/v1/admin/plans/p1',
    headers: { authorization: `Bearer ${token}` },
    payload: body,
  });

  it('a larger size grows the volumes of the tenants on the plan, after their quota', async () => {
    const res = await patch({ storage_limit: '5' });
    expect(res.statusCode).toBe(200);
    expect(resizeTenant).toHaveBeenCalledTimes(1);
    expect(resizeTenant.mock.calls[0][1]).toBe('t1');
    // Grow only: a follower whose volume is already larger must not be shrunk.
    expect(resizeTenant.mock.calls[0][2]).toEqual({ newMib: 5120, triggeredByUserId: 'admin-1', growOnly: true });
    expect(calls.indexOf('quota:ns-t1')).toBeLessThan(calls.indexOf('resize:t1'));
    expect(res.json().data.tenantStorage).toEqual({ grown: 1, kept: 0, failed: [] });
  });

  it('a grow that cannot start is reported, and the plan is still saved', async () => {
    followers = [{ id: 'busy', name: 'Busy', status: 'active' }, { id: 't1', name: 'Alpha', status: 'active' }];
    const res = await patch({ storage_limit: '5' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.tenantStorage).toEqual({
      grown: 1,
      kept: 0,
      failed: [{ tenantId: 'busy', name: 'Busy', reason: 'another storage operation is running' }],
    });
    expect(plan.storageLimit).toBe('5');
  });

  it('a smaller size is refused while tenants follow the plan, and nothing is written', async () => {
    const res = await patch({ storage_limit: '2' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: 'PLAN_STORAGE_SHRINK_AFFECTS_TENANTS',
      details: { tenantCount: 2, currentGi: 3, targetGi: 2 },
    });
    expect(updates).toEqual([]);
    expect(resizeTenant).not.toHaveBeenCalled();
  });

  it('keep_tenant_storage keeps them at the current size, in one transaction with the plan', async () => {
    const res = await patch({ storage_limit: '2', keep_tenant_storage: true });
    expect(res.statusCode).toBe(200);
    expect(calls.slice(0, 3)).toEqual(['tx', 'update:tenants', 'update:plans']);
    expect(updates[0]).toEqual({ table: 'tenants', values: { storageLimitOverride: '3.00' } });
    expect(updates[1]).toMatchObject({ table: 'plans', values: { storageLimit: '2' } });
    expect(resizeTenant).not.toHaveBeenCalled();
    expect(res.json().data.tenantStorage).toEqual({ grown: 0, kept: 2, failed: [] });
  });

  it('a smaller size with no tenant following the plan just changes the plan', async () => {
    followers = [];
    const res = await patch({ storage_limit: '2' });
    expect(res.statusCode).toBe(200);
    expect(updates.map((u) => u.table)).toEqual(['plans']);
    expect(res.json().data.tenantStorage).toEqual({ grown: 0, kept: 0, failed: [] });
  });

  it('a volume already larger is not counted, and one whose quota failed is not grown', async () => {
    followers = [
      { id: 'large', name: 'Large', status: 'active' },
      { id: 'noquota', name: 'No quota', status: 'active' },
      { id: 't1', name: 'Alpha', status: 'active' },
    ];
    const res = await patch({ storage_limit: '5' });
    expect(res.statusCode).toBe(200);
    expect(resizeTenant.mock.calls.map((c) => c[1])).toEqual(['large', 't1']);
    expect(res.json().data.tenantStorage).toEqual({
      grown: 1,
      kept: 0,
      failed: [{ tenantId: 'noquota', name: 'No quota', reason: 'its quota was not raised to the new size: quota admission webhook unavailable' }],
    });
  });

  it('the same size written differently changes nothing on the tenants', async () => {
    const res = await patch({ storage_limit: '3' });
    expect(res.statusCode).toBe(200);
    expect(resizeTenant).not.toHaveBeenCalled();
    expect(updates.map((u) => u.table)).toEqual(['plans']);
    expect(res.json().data.tenantStorage).toBeUndefined();
  });
});

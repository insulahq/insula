import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted so the vi.mock factory (also hoisted) can reference these
// without tripping the "Cannot access X before initialization" error.
const { mockListNamespacedPod, mockPatchNode, mockReadNode, mockDeleteK8sNode, mockListNode } = vi.hoisted(() => ({
  mockListNamespacedPod: vi.fn(),
  mockPatchNode: vi.fn(),
  mockReadNode: vi.fn(),
  mockDeleteK8sNode: vi.fn(),
  mockListNode: vi.fn(),
}));

const { mockNotifyNodeRemoved } = vi.hoisted(() => ({ mockNotifyNodeRemoved: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../notifications/events.js', () => ({
  notifyAdminNodeRemoved: mockNotifyNodeRemoved,
  notifyAdminNodeJoined: vi.fn(),
}));

vi.mock('../k8s-provisioner/k8s-client.js', () => ({
  createK8sClients: vi.fn().mockReturnValue({
    core: {
      listNamespacedPod: mockListNamespacedPod,
      patchNode: mockPatchNode,
      readNode: mockReadNode,
      deleteNode: mockDeleteK8sNode,
      listNode: mockListNode,
    },
  }),
}));

import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { nodeRoutes } from './routes.js';

const JWT_SECRET = 'test-jwt-secret-for-nodes-routes-unit-tests';

function makeSelectChain(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows),
        }),
      }),
      orderBy: vi.fn().mockResolvedValue(rows),
    }),
  };
}

interface MockDb {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
}

function buildApp() {
  const app = Fastify({ logger: false });
  const mockDb: MockDb = {
    select: vi.fn(),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
  };
  app.decorate('db', mockDb as unknown);
  app.decorate('config', { KUBECONFIG_PATH: '/tmp/test-kubeconfig.yaml' });
  return { app, mockDb };
}

async function setupApp() {
  const { app, mockDb } = buildApp();
  await app.register(fastifyJwt, { secret: JWT_SECRET });
  await app.register(nodeRoutes, { prefix: '/api/v1' });
  await app.ready();
  const adminToken = app.jwt.sign({ sub: 'admin-1', role: 'super_admin', panel: 'admin' });
  const tenantToken = app.jwt.sign({ sub: 'tenant-1', role: 'tenant_admin', panel: 'tenant', tenantId: 'c1' });
  return { app, mockDb, adminToken, tenantToken };
}

describe('Nodes routes', () => {
  beforeEach(() => {
    mockListNamespacedPod.mockReset();
    mockPatchNode.mockReset();
    mockReadNode.mockReset();
    mockDeleteK8sNode.mockReset();
    mockListNode.mockReset();
    mockNotifyNodeRemoved.mockClear();
    // listNode is called by listNodesEnriched on GET /admin/nodes and
    // again by PATCH (to enrich the response). Default to "empty list" —
    // the safeCall wrapper in service.ts uses this same fallback when
    // the K8s API is unreachable, so this faithfully simulates a
    // node-less cluster from the route's perspective.
    mockListNode.mockResolvedValue({ items: [] });
  });

  describe('GET /api/v1/admin/nodes', () => {
    it('rejects requests without auth (401)', async () => {
      const { app } = await setupApp();
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/nodes' });
      expect(res.statusCode).toBe(401);
    });

    it('rejects tenant_admin tokens (403)', async () => {
      const { app, tenantToken } = await setupApp();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/nodes',
        headers: { authorization: `Bearer ${tenantToken}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns list envelope with total', async () => {
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([
        { name: 'staging', role: 'server', canHostTenantWorkloads: true },
      ]));
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/nodes',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data).toHaveLength(1);
    });
  });

  describe('GET /api/v1/admin/nodes/:name', () => {
    it('returns 404 when node missing', async () => {
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([]));
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/nodes/nonexistent',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(404);
    });

    it('says whether the server is cordoned, as the list does', async () => {
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([
        { name: 'staging', role: 'server', canHostTenantWorkloads: true, labels: {}, taints: [] },
      ]));
      mockListNode.mockResolvedValue({ items: [{ metadata: { name: 'staging' }, spec: { unschedulable: true } }] });
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/nodes/staging',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.json().data).toMatchObject({ name: 'staging', cordoned: true, existsInKubernetes: true });
    });

    it('returns the node row on success', async () => {
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([
        { name: 'staging', role: 'server', canHostTenantWorkloads: true, labels: {}, taints: [] },
      ]));
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/nodes/staging',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.name).toBe('staging');
    });
  });

  describe('PATCH /api/v1/admin/nodes/:name', () => {
    it('returns 400 on schema violation (invalid role)', async () => {
      const { app, adminToken } = await setupApp();
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/nodes/staging',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { role: 'not-a-role' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns NODE_DEMOTION_BLOCKED when server→worker with system pods', async () => {
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([
        { name: 'staging', role: 'server', canHostTenantWorkloads: false, labels: {}, taints: [] },
      ]));
      mockListNamespacedPod.mockResolvedValueOnce({
        items: [{ metadata: { name: 'platform-api-xyz' } }],
      }).mockResolvedValue({ items: [] });
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/nodes/staging',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { role: 'worker' },
      });
      expect(res.statusCode).toBe(409);
      // Default Fastify error handler isn't wired in this minimal app,
      // so the envelope shape differs from production; assert on
      // statusCode + that we aborted before touching k8s writes.
      expect(mockPatchNode).not.toHaveBeenCalled();
    });

    it('allows force=true to bypass the safety check', async () => {

      const { app, mockDb, adminToken } = await setupApp();
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => {
        selectCallCount += 1;
        // First call (pre-update) shows server role; second (post-update
        // refresh) shows the new worker role so the handler has
        // something to return.
        return makeSelectChain([
          selectCallCount === 1
            ? { name: 'staging', role: 'server', canHostTenantWorkloads: false, labels: {}, taints: [] }
            : { name: 'staging', role: 'worker', canHostTenantWorkloads: true, labels: {}, taints: [] },
        ]);
      });
      mockPatchNode.mockResolvedValue({});
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/nodes/staging',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { role: 'worker', force: true },
      });
      expect(res.statusCode).toBe(200);
      expect(mockPatchNode).toHaveBeenCalled();
      expect(mockListNamespacedPod).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/v1/admin/nodes/:name/delete (orphan path)', () => {
    it('removes the inventory row when the k8s node is already gone', async () => {
      // Repro for the "I can't remove the orphaned node from the UI" bug:
      // admin clicks Remove orphan → POST /admin/nodes/:name/delete.
      // The DB still has the row but kubectl has no node by that name.
      // The handler must treat k8s readNode 404 as "already gone" and
      // still wipe the inventory row.
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([
        { name: 'orphan-3', role: 'worker', canHostTenantWorkloads: true, labels: {}, taints: [] },
      ]));
      const notFound = Object.assign(new Error('nodes "orphan-3" not found'), { code: 404 });
      mockReadNode.mockRejectedValue(notFound);

      // An orphan the node-sync reconciler already announced (removed_at set),
      // so deleting it from the panel must not announce the removal again.
      const returning = vi.fn().mockResolvedValue([{
        name: 'orphan-3', role: 'worker', publicIp: null, publicIpv6: null,
        lastSeenAt: new Date('2026-09-01T00:00:00Z'), removedAt: new Date('2026-09-01T00:01:00Z'),
      }]);
      const dbDelete = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning }) });
      // Override delete chain on the mock db: db.delete(table).where(...).returning(...).
      (app as unknown as { db: { delete: typeof dbDelete } }).db.delete = dbDelete;

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/nodes/orphan-3/delete',
        headers: { authorization: `Bearer ${adminToken}` },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toMatchObject({
        nodeName: 'orphan-3',
        deletedFromKubernetes: false,
        deletedFromInventory: true,
      });
      // Inventory cleanup actually ran.
      expect(dbDelete).toHaveBeenCalled();
      // We never called k8s.deleteNode — there was nothing to delete.
      expect(mockDeleteK8sNode).not.toHaveBeenCalled();
      // The node-sync reconciler already announced this removal.
      expect(mockNotifyNodeRemoved).not.toHaveBeenCalled();
    });

    it('announces the removal when the panel deletes a node nobody announced yet', async () => {
      const { app, mockDb, adminToken } = await setupApp();
      mockDb.select.mockReturnValue(makeSelectChain([
        { name: 'worker-9', role: 'worker', canHostTenantWorkloads: true, labels: {}, taints: [] },
      ]));
      mockReadNode.mockRejectedValue(Object.assign(new Error('not found'), { code: 404 }));
      const returning = vi.fn().mockResolvedValue([{
        name: 'worker-9', role: 'worker', publicIp: '192.0.2.9', publicIpv6: null,
        lastSeenAt: new Date('2026-10-01T11:59:00Z'), removedAt: null,
      }]);
      (app as unknown as { db: { delete: unknown } }).db.delete = vi.fn()
        .mockReturnValue({ where: vi.fn().mockReturnValue({ returning }) });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/nodes/worker-9/delete',
        headers: { authorization: `Bearer ${adminToken}` },
      });

      expect(res.statusCode).toBe(200);
      expect(mockNotifyNodeRemoved).toHaveBeenCalledTimes(1);
      expect(mockNotifyNodeRemoved.mock.calls[0][1]).toEqual({
        nodeName: 'worker-9',
        nodeRole: 'worker',
        addresses: '192.0.2.9',
        removalDetail: 'It was deleted from Cluster → Nodes in the admin panel.',
      });
    });

    it('rejects an invalid node name before touching k8s or db', async () => {
      const { app, adminToken } = await setupApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/nodes/..%2Fetc%2Fpasswd/delete',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(400);
      expect(mockReadNode).not.toHaveBeenCalled();
      expect(mockDeleteK8sNode).not.toHaveBeenCalled();
    });
  });
});

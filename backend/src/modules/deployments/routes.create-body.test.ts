/**
 * The create response must carry the new deployment.
 *
 * This plugin's preSerialization hook looks up the catalog entries a payload
 * names (platform-only-config), so it awaits a database round trip. An async
 * handler that calls `reply.send()` without returning the reply resolves
 * first, and Fastify then sends `undefined` itself: the client got
 * `201` with `content-length: 0` and no deployment id, although the
 * deployment was created. The panels read an empty body as `undefined`, so
 * only API clients (agents, scripts, the integration suites) saw it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.mock('../../middleware/auth.js', () => {
  const pass = async (): Promise<void> => {};
  return {
    authenticate: async (request: { user?: unknown }) => {
      request.user = { sub: 'user-1', role: 'super_admin' };
    },
    requireRole: () => pass,
    requireTenantAccess: () => pass,
    requireTenantRoleByMethod: () => pass,
  };
});

vi.mock('../k8s-provisioner/k8s-client.js', () => ({
  createK8sClients: () => {
    throw new Error('no cluster in unit tests');
  },
}));

const CATALOG_ID = '11111111-1111-4111-8111-111111111111';
const created = {
  id: 'dep-1',
  tenantId: 'tenant-1',
  catalogEntryId: CATALOG_ID,
  name: 'site',
  status: 'pending',
  configuration: { greeting: 'hello' },
};

vi.mock('./service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./service.js')>();
  return { ...actual, createDeployment: vi.fn(async () => created) };
});

const { deploymentRoutes } = await import('./routes.js');

/** A db whose catalog lookup resolves on a later tick, like a real round trip. */
function slowCatalogDb() {
  const rows = [{ id: CATALOG_ID, type: 'static' }];
  const where = () => new Promise((resolve) => setTimeout(() => resolve(rows), 25));
  return { select: () => ({ from: () => ({ where }) }) };
}

describe('POST /tenants/:tenantId/deployments response body', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    app.decorate('db', slowCatalogDb() as never);
    app.decorate('config', {} as never);
    await app.register(deploymentRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns 201 with the created deployment, not an empty body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/tenant-1/deployments',
      payload: { catalog_entry_id: CATALOG_ID, name: 'site' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.body.length).toBeGreaterThan(0);
    const body = res.json() as { data: { id: string; name: string } };
    expect(body.data.id).toBe('dep-1');
    expect(body.data.name).toBe('site');
  });
});

describe('deployments routes source', () => {
  // Every send in this plugin races the async preSerialization hook above, so
  // each one must hand the reply back to Fastify (`return reply...send(...)`).
  it('returns the reply from every reply.send call', () => {
    const source = readFileSync(fileURLToPath(new URL('./routes.ts', import.meta.url)), 'utf8');
    const bare = source
      .split('\n')
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      // Any statement that starts with the reply and ends up in .send(…):
      // reply.send(…), reply.status(…).send(…), reply.header(…).send(…).
      .filter(({ line }) => /^reply\b[^;]*\.send\(/.test(line));
    expect(bare.map(({ n, line }) => `${n}: ${line}`)).toEqual([]);
  });
});

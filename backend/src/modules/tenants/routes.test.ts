import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { registerAuth } from '../../middleware/auth.js';

const mockTenant = {
  id: 'c1',
  name: 'Acme Corp',
  primaryEmail: 'admin@acme.com',
  status: 'active',
  createdAt: new Date('2026-01-01').toISOString(),
};

// Mock the service module before importing routes
vi.mock('./service.js', () => ({
  createTenant: vi.fn().mockResolvedValue({ ...mockTenant, id: 'new-id' }),
  getTenantById: vi.fn().mockResolvedValue(mockTenant),
  getTenantDetail: vi.fn().mockResolvedValue({ ...mockTenant, createdBy: 'admin-1', createdByName: 'Ada Admin' }),
  listTenants: vi.fn().mockResolvedValue({
    data: [{ ...mockTenant, planName: 'Starter' }],
    pagination: { cursor: null, has_more: false, page_size: 1, total_count: 1 },
  }),
  updateTenant: vi.fn().mockResolvedValue({ ...mockTenant, name: 'Updated' }),
  // deleteTenant now returns { transitionId } so the route can wrap it
  // in the standard success envelope (the UI uses the id to open the
  // progress modal without polling-by-since races).
  deleteTenant: vi.fn().mockResolvedValue({ transitionId: 'tx-test-1' }),
}));

// Mock the sub-users-service so the routes layer can be tested
// without a live database. The tests here are purely about
// role-gating and request wiring; deeper behavior (plan limits,
// last-admin guard, etc.) is covered in sub-users-service.test.ts.
const listSubUsersMock = vi.fn().mockResolvedValue([
  {
    id: 'u1',
    email: 'alice@c1.com',
    fullName: 'Alice',
    roleName: 'tenant_admin',
    status: 'active',
    createdAt: new Date('2026-01-01'),
    lastLoginAt: null,
  },
]);
/**
 * Stand-in for the password the service generates. The real
 * generator is exercised in sub-users-service.test.ts; here we only
 * need a recognisable value to prove the route forwards it to the
 * client instead of dropping it.
 */
const GENERATED_TEST_PASSWORD = 'generated-by-the-service';

const createSubUserMock = vi.fn().mockImplementation(
  (_db: unknown, _tenantId: string, input: { email: string; full_name: string; role_name?: string }) => {
    return Promise.resolve({
      id: 'u-new',
      email: input.email,
      fullName: input.full_name,
      // Reflect the role from the payload so tests can assert the
      // route wires the parsed body through to the service.
      roleName: input.role_name ?? 'tenant_user',
      status: 'active',
      createdAt: new Date('2026-01-02'),
      generatedPassword: GENERATED_TEST_PASSWORD,
    });
  },
);
const deleteSubUserMock = vi.fn().mockResolvedValue(undefined);
const resetSubUserPasswordMock = vi.fn().mockResolvedValue(GENERATED_TEST_PASSWORD);
const updateSubUserMock = vi.fn().mockImplementation(
  (_db: unknown, _tenantId: string, userId: string, payload: { fullName?: string; roleName?: string; status?: string }) => {
    return Promise.resolve({
      id: userId,
      email: 'alice@c1.com',
      fullName: payload.fullName ?? 'Alice',
      roleName: payload.roleName ?? 'tenant_user',
      status: payload.status ?? 'active',
      createdAt: new Date('2026-01-01'),
      lastLoginAt: null,
    });
  },
);

const placementStore = vi.hoisted(() => ({
  listPlacements: vi.fn(async (): Promise<Map<string, unknown>> => new Map()),
  getPlacement: vi.fn(async () => null),
  listStorageFailovers: vi.fn(async () => []),
}));
vi.mock('../tenant-placement/store.js', () => placementStore);

vi.mock('./sub-users-service.js', () => ({
  listSubUsers: (...args: unknown[]) => listSubUsersMock(...args),
  createSubUser: (...args: unknown[]) => createSubUserMock(...args),
  updateSubUser: (...args: unknown[]) => updateSubUserMock(...args),
  resetSubUserPassword: (...args: unknown[]) => resetSubUserPasswordMock(...args),
  deleteSubUser: (...args: unknown[]) => deleteSubUserMock(...args),
  makeDrizzleSubUsersDb: vi.fn().mockReturnValue({}),
  getEffectiveMaxSubUsers: vi.fn().mockResolvedValue(10),
}));

const createHandoffCodeMock = vi.hoisted(() => vi.fn().mockResolvedValue('one-time-code'));
vi.mock('../auth/login-handoff.js', async (importActual) => ({
  ...(await importActual<typeof import('../auth/login-handoff.js')>()),
  createHandoffCode: createHandoffCodeMock,
}));
vi.mock('./impersonation.js', async (importActual) => ({
  ...(await importActual<typeof import('./impersonation.js')>()),
  findImpersonationTarget: vi.fn().mockResolvedValue({ id: 'u-owner', email: 'owner@acme.test', fullName: 'Owner' }),
}));
vi.mock('../tenant-archive/sessions.js', async (importActual) => ({
  ...(await importActual<typeof import('../tenant-archive/sessions.js')>()),
  assertTenantOpenForSignIn: vi.fn().mockResolvedValue(undefined),
}));

// Import routes AFTER mocking
const { tenantRoutes } = await import('./routes.js');

describe('tenant routes', () => {
  let app: FastifyInstance;
  let adminToken: string;
  let readOnlyToken: string;
  let supportToken: string;
  let tenantAdminToken: string;
  let tenantAdminNoTenantIdToken: string;
  let tenantUserToken: string;
  let otherTenantAdminToken: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    registerAuth(app);
    app.setErrorHandler(errorHandler);

    // Decorate with a stub db. Phase 3: routes that disable users or
    // reset passwords also revoke refresh tokens via
    // revokeAllUserRefreshTokens — that hits db.update().set().where().
    // Stub the chain so the route can complete; the service-layer
    // mocks supply the real assertion data.
    const noopUpdate = {
      set: () => ({ where: async () => undefined }),
    };
    app.decorate('db', { update: () => noopUpdate });
    await app.register(tenantRoutes, { prefix: '/api/v1' });
    await app.ready();

    const iat = Math.floor(Date.now() / 1000);
    adminToken = app.jwt.sign({ sub: 'admin-1', role: 'super_admin', panel: 'admin', iat });
    readOnlyToken = app.jwt.sign({ sub: 'reader-1', role: 'read_only', panel: 'admin', iat });
    supportToken = app.jwt.sign({ sub: 'support-1', role: 'support', panel: 'admin', iat });
    tenantAdminToken = app.jwt.sign({
      sub: 'ca-1', role: 'tenant_admin', panel: 'tenant', tenantId: 'c1', iat,
    });
    tenantAdminNoTenantIdToken = app.jwt.sign({
      // Phase 1 hardening: tenant-panel tokens without a tenantId
      // claim must be rejected by requireTenantAccess(). The bug
      // previously allowed them through whenever the URL-param
      // tenantId happened to be present.
      sub: 'ca-broken', role: 'tenant_admin', panel: 'tenant', iat,
    });
    tenantUserToken = app.jwt.sign({
      sub: 'cu-1', role: 'tenant_user', panel: 'tenant', tenantId: 'c1', iat,
    });
    otherTenantAdminToken = app.jwt.sign({
      sub: 'ca-2', role: 'tenant_admin', panel: 'tenant', tenantId: 'c2', iat,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    listSubUsersMock.mockClear();
    createSubUserMock.mockClear();
    updateSubUserMock.mockClear();
    resetSubUserPasswordMock.mockClear();
    deleteSubUserMock.mockClear();
  });

  it('GET /api/v1/tenants should require auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/tenants' });
    expect(res.statusCode).toBe(401);
  });

  it('GET /api/v1/tenants should require admin role', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('GET /api/v1/tenants should return paginated results for admin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
    expect(body.pagination).toBeDefined();
  });

  // The list's response schema is an allowlist: Fastify drops every property
  // it does not name. It once left out provisioningStatus, so the Plesk
  // migration dialog's target picker (which offers provisioned tenants only)
  // was always empty. Secrets on the row must stay dropped.
  it('GET /api/v1/tenants carries provisioningStatus, never a row secret', async () => {
    const { listTenants } = await import('./service.js');
    vi.mocked(listTenants).mockResolvedValueOnce({
      data: [{ ...mockTenant, planName: 'Starter', provisioningStatus: 'provisioned', privateWorkerSharedSecret: 's3cret' }],
      pagination: { cursor: null, has_more: false, page_size: 1, total_count: 1 },
    } as never);
    const res = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    const [row] = res.json().data as Array<Record<string, unknown>>;
    expect(row.provisioningStatus).toBe('provisioned');
    expect(row).not.toHaveProperty('privateWorkerSharedSecret');
    expect(res.body).not.toContain('s3cret');
  });

  it('GET /api/v1/tenants carries each row\'s placement, so the column can turn red', async () => {
    placementStore.listPlacements.mockResolvedValueOnce(new Map([['c1', {
      tenantId: 'c1', status: 'misplaced', primaryNode: 'node-a', storageTier: 'local',
      workloadNodes: ['node-b'], attachedNodes: ['node-b'], dataNodes: ['node-b'], actualNodes: ['node-b'],
      reasons: ['running on node-b'], misplacedSince: new Date('2026-10-02T05:10:00Z'), notifiedAt: null,
      checkedAt: new Date('2026-10-02T05:30:00Z'),
    }]]));
    const res = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    const rows = res.json().data as Array<{ id: string; placement: unknown }>;
    const row = rows.find((r) => r.id === 'c1');
    expect(row?.placement).toEqual({
      status: 'misplaced', primaryNode: 'node-a', actualNodes: ['node-b'], reasons: ['running on node-b'],
      misplacedSince: '2026-10-02T05:10:00.000Z', checkedAt: '2026-10-02T05:30:00.000Z',
    });
  });

  it('GET /api/v1/tenants still lists tenants when the placement read fails', async () => {
    placementStore.listPlacements.mockRejectedValueOnce(new Error('relation does not exist'));
    const res = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    expect((res.json().data as Array<{ placement: unknown }>).every((r) => r.placement === null)).toBe(true);
  });

  it('GET /api/v1/tenants/:id should return tenant', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('GET /api/v1/tenants/:id names the creating user, not just their id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ createdBy: 'admin-1', createdByName: 'Ada Admin' });
  });

  it('GET /api/v1/tenants keeps each row\'s plan name through the response schema', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    const row = (res.json().data as Array<{ id: string; planName?: unknown }>).find((r) => r.id === 'c1');
    // An undeclared key is stripped by Fastify's serializer — this fails if
    // the schema ever loses `planName`, not just if the service does.
    expect(row?.planName).toBe('Starter');
  });

  it('POST /api/v1/tenants should reject invalid body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(['MISSING_REQUIRED_FIELD', 'VALIDATION_ERROR']).toContain(res.json().error.code);
  });

  it('POST /api/v1/tenants should create tenant with valid body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        name: 'New Corp',
        contact_name: 'Jane Doe',
        primary_email: 'admin@newcorp.com',
        phone_e164: '+14155552671',
        billing_address: {
          street_address: '123 Main St',
          postal_address: 'PO Box 1',
          city: 'San Francisco',
          country: 'US',
        },
        plan_id: '550e8400-e29b-41d4-a716-446655440000',
        region_id: '550e8400-e29b-41d4-a716-446655440001',
      },
    });
    expect(res.statusCode).toBe(201);
  });

  it('PATCH /api/v1/tenants/:id should reject invalid field values', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/tenants/c1',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'invalid-status' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_FIELD_VALUE');
  });

  it('PATCH /api/v1/tenants/:id should update with valid data', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/tenants/c1',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: 'Updated Corp' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('DELETE /api/v1/tenants/:id returns 200 with a transitionId', async () => {
    // The route used to 204 with an empty body; it now returns
    // { data: { transitionId } } so the admin panel can open the
    // progress modal by ID without a polling-by-since race.
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/tenants/c1',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.transitionId).toBe('tx-test-1');
  });

  // ─── Sub-User Routes (Phase 1 regression coverage) ──────────────────────
  //
  // The previous version of tenants/routes.ts installed
  // `requireRole('super_admin','admin')` as a plugin-wide hook which
  // rejected tenant_admin / tenant_user tokens before the permissive
  // per-route hooks could run, producing 403 on GET /users. These
  // tests lock in the per-route hook structure and the tenant_user
  // read permission added alongside.

  describe('GET /api/v1/tenants/:tenantId/users', () => {
    it('returns 401 without auth', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/tenants/c1/users' });
      expect(res.statusCode).toBe(401);
    });

    it('rejects read_only admin with 403', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${readOnlyToken}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('allows super_admin', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toHaveLength(1);
      expect(listSubUsersMock).toHaveBeenCalledWith(expect.anything(), 'c1');
    });

    it('allows support role', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${supportToken}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('allows tenant_admin for their own tenant (regression: the plugin-wide hook bug)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('allows tenant_user read access for their own tenant', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantUserToken}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('rejects tenant_admin from another tenant (cross-tenant)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${otherTenantAdminToken}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CLIENT_ACCESS_DENIED');
    });

    it('rejects a tenant-panel token with no tenantId claim (Phase 1 hardening)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminNoTenantIdToken}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CLIENT_ACCESS_DENIED');
    });
  });

  describe('POST /api/v1/tenants/:tenantId/users', () => {
    const validBody = { email: 'new@c1.com', full_name: 'New User' };

    it('allows tenant_admin to create a sub-user in their own tenant', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(201);
      expect(createSubUserMock).toHaveBeenCalled();
    });

    it('rejects tenant_user (read-only cannot create)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantUserToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(403);
      expect(createSubUserMock).not.toHaveBeenCalled();
    });

    it('rejects support role (read-only staff cannot create)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${supportToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(403);
    });

    it('rejects tenant_admin from another tenant', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${otherTenantAdminToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(403);
    });

    it('rejects a malformed email (Zod validation)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { email: 'notanemail', full_name: 'Bad' },
      });
      expect(res.statusCode).toBe(400);
      expect(createSubUserMock).not.toHaveBeenCalled();
    });

    it('refuses a caller-supplied password instead of silently ignoring it', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { email: 'ok@c1.com', full_name: 'OK', password: 'hunter2hunter2' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_FIELD_VALUE');
      // The user must NOT be created: a 201 here would hand back an
      // account whose password is not the one the caller supplied.
      expect(createSubUserMock).not.toHaveBeenCalled();
    });

    it('returns the server-generated password in the create response', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.generatedPassword).toBe(GENERATED_TEST_PASSWORD);
    });

    it('rejects a missing full_name', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { email: 'ok@c1.com', full_name: '' },
      });
      expect(res.statusCode).toBe(400);
      expect(createSubUserMock).not.toHaveBeenCalled();
    });

    it('accepts role_name=tenant_admin in the body (Phase 2)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: {
          email: 'promoted@c1.com',
          full_name: 'Promoted',
          role_name: 'tenant_admin',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(createSubUserMock).toHaveBeenCalledWith(
        expect.anything(),
        'c1',
        expect.objectContaining({ role_name: 'tenant_admin' }),
        expect.anything(),
      );
      // Assert the roleName is reflected in the response body — this
      // catches bugs where the route forgets to pass role_name through.
      expect(res.json().data.roleName).toBe('tenant_admin');
    });

    it('rejects tenant_user attempting to create a tenant_admin (authz before body parse)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantUserToken}` },
        payload: {
          email: 'escalate@c1.com',
          full_name: 'Escalate',
          role_name: 'tenant_admin',
        },
      });
      expect(res.statusCode).toBe(403);
      expect(createSubUserMock).not.toHaveBeenCalled();
    });

    it('accepts role_name=tenant_user in the body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: {
          email: 'member@c1.com',
          full_name: 'Member',
          role_name: 'tenant_user',
        },
      });
      expect(res.statusCode).toBe(201);
    });

    it('rejects role_name outside the enum', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: {
          email: 'bad@c1.com',
          full_name: 'Bad',
          role_name: 'super_admin',
        },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('PATCH /api/v1/tenants/:tenantId/users/:userId (Phase 3)', () => {
    it('allows tenant_admin to rename a sub-user', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { full_name: 'Renamed' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.fullName).toBe('Renamed');
      expect(updateSubUserMock).toHaveBeenCalledWith(
        expect.anything(),
        'c1',
        'u1',
        expect.objectContaining({ fullName: 'Renamed' }),
      );
    });

    it('allows status changes (disable)', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { status: 'disabled' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe('disabled');
    });

    it('allows role changes', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { role_name: 'tenant_admin' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.roleName).toBe('tenant_admin');
    });

    it('rejects an empty patch body', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expect(updateSubUserMock).not.toHaveBeenCalled();
    });

    it('rejects invalid status values', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { status: 'pending' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects tenant_user (read-only cannot edit)', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantUserToken}` },
        payload: { full_name: 'Evil' },
      });
      expect(res.statusCode).toBe(403);
      expect(updateSubUserMock).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant edits', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${otherTenantAdminToken}` },
        payload: { full_name: 'Hack' },
      });
      expect(res.statusCode).toBe(403);
    });

    it('requires auth', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tenants/c1/users/u1',
        payload: { full_name: 'Anon' },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /api/v1/tenants/:tenantId/users/:userId/reset-password', () => {
    // The endpoint takes no input — a reset always regenerates.
    const validBody = {};

    it('regenerates the password and returns it to the caller', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users/u1/reset-password',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.password).toBe(GENERATED_TEST_PASSWORD);
      // No password argument — the service picks it.
      expect(resetSubUserPasswordMock).toHaveBeenCalledWith(
        expect.anything(),
        'c1',
        'u1',
      );
    });

    it('works with no request body at all', async () => {
      // The tenant panel sends a bodyless POST (apiFetch only sets a
      // Content-Type when there is a body), so `request.body` arrives
      // as undefined. Parsing that against an object schema without
      // normalising would 400 every real reset.
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users/u1/reset-password',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.password).toBe(GENERATED_TEST_PASSWORD);
    });

    it('refuses a caller-supplied new_password', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users/u1/reset-password',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
        payload: { new_password: 'brand-new-pw-123' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_FIELD_VALUE');
      // Critically: the password must NOT have been rotated. A 200
      // here would silently replace the credential with a different
      // random one than the caller asked for.
      expect(resetSubUserPasswordMock).not.toHaveBeenCalled();
    });

    it('rejects tenant_user (read-only cannot reset passwords)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users/u1/reset-password',
        headers: { authorization: `Bearer ${tenantUserToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(403);
      expect(resetSubUserPasswordMock).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant password resets', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users/u1/reset-password',
        headers: { authorization: `Bearer ${otherTenantAdminToken}` },
        payload: validBody,
      });
      expect(res.statusCode).toBe(403);
    });

    it('requires auth', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/users/u1/reset-password',
        payload: validBody,
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('DELETE /api/v1/tenants/:tenantId/users/:userId', () => {
    it('allows tenant_admin to delete a sub-user in their own tenant', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
      });
      expect(res.statusCode).toBe(204);
      expect(deleteSubUserMock).toHaveBeenCalledWith(expect.anything(), 'c1', 'u1');
    });

    it('rejects tenant_user', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${tenantUserToken}` },
      });
      expect(res.statusCode).toBe(403);
      expect(deleteSubUserMock).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/v1/tenants/c1/users/u1',
        headers: { authorization: `Bearer ${otherTenantAdminToken}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('requires auth', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/api/v1/tenants/c1/users/u1' });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /api/v1/admin/impersonate/:tenantId', () => {
    it('returns a single-use sign-in code, never a tenant token', async () => {
      createHandoffCodeMock.mockClear();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/impersonate/c1',
        headers: { authorization: `Bearer ${supportToken}` },
      });
      expect(res.statusCode).toBe(200);
      const { data } = res.json();
      expect(data.loginCode).toBe('one-time-code');
      expect(data).not.toHaveProperty('token');
      expect(JSON.stringify(data)).not.toMatch(/eyJ/);
      expect(data).toMatchObject({ impersonatedBy: 'support-1', expiresIn: 3600, user: { id: 'u-owner', tenantId: 'c1' } });
      expect(createHandoffCodeMock).toHaveBeenCalledWith(expect.anything(), {
        purpose: 'impersonation', userId: 'u-owner', impersonatorId: 'support-1', tenantId: 'c1',
      });
    });

    it('refuses read_only staff', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/impersonate/c1',
        headers: { authorization: `Bearer ${readOnlyToken}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('refuses a tenant user', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/impersonate/c1',
        headers: { authorization: `Bearer ${tenantAdminToken}` },
      });
      expect(res.statusCode).toBe(403);
    });
  });
});

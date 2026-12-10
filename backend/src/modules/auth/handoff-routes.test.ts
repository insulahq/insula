/**
 * "Login as tenant", tenant-panel half: the code the admin panel put in the
 * tab's URL is traded for the impersonation token once, and everything it
 * stands for is checked again at redemption.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { ApiError } from '../../shared/errors.js';

const handoff = vi.hoisted(() => ({ next: null as null | Record<string, unknown> }));
vi.mock('./login-handoff.js', async (importActual) => ({
  ...(await importActual<typeof import('./login-handoff.js')>()),
  consumeHandoffCode: vi.fn(async (_db: unknown, code: unknown, purpose: string) => {
    if (code !== 'good-code' || !handoff.next || purpose !== 'impersonation') {
      throw new ApiError('SIGN_IN_LINK_INVALID', 'invalid', 401);
    }
    const record = handoff.next;
    handoff.next = null; // single use
    return record;
  }),
}));

const target = vi.hoisted(() => ({ value: { id: 'u-tenant-admin', email: 'owner@shop.example.test', fullName: 'Owner' } }));
vi.mock('../tenants/impersonation.js', async (importActual) => ({
  ...(await importActual<typeof import('../tenants/impersonation.js')>()),
  findImpersonationTarget: vi.fn(async () => target.value),
}));
const tenantOpen = vi.hoisted(() => ({ open: true }));
vi.mock('../tenant-archive/sessions.js', () => ({
  assertTenantOpenForSignIn: vi.fn(async () => {
    if (!tenantOpen.open) throw new ApiError('TENANT_ARCHIVED', 'archived', 403);
  }),
}));

const { handoffRoutes } = await import('./handoff-routes.js');

/** db whose single users lookup answers with `staff`. */
function makeDb(staff: Record<string, unknown> | undefined) {
  const chain = { from: () => chain, where: () => chain, limit: async () => (staff ? [staff] : []) };
  return { select: () => chain };
}

describe('POST /auth/impersonation/exchange', () => {
  let app: FastifyInstance;
  let staff: Record<string, unknown> | undefined;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    app.setErrorHandler(errorHandler);
    app.decorate('db', new Proxy({}, { get: (_t, k) => (makeDb(staff) as Record<string | symbol, unknown>)[k] }));
    await app.register(handoffRoutes, { prefix: '/api/v1' });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    staff = { status: 'active', panel: 'admin', roleName: 'support' };
    tenantOpen.open = true;
    target.value = { id: 'u-tenant-admin', email: 'owner@shop.example.test', fullName: 'Owner' };
    handoff.next = {
      purpose: 'impersonation', userId: 'u-tenant-admin', impersonatorId: 'u-staff', tenantId: 't-1',
    };
  });

  const exchange = (code = 'good-code') => app.inject({
    method: 'POST', url: '/api/v1/auth/impersonation/exchange', payload: { code },
  });

  it('trades a valid code for a one-hour tenant_admin token naming the staff member', async () => {
    const res = await exchange();
    expect(res.statusCode).toBe(200);
    const { token, user, impersonatedBy, expiresIn } = res.json().data;
    expect(user).toMatchObject({ id: 'u-tenant-admin', role: 'tenant_admin', panel: 'tenant', tenantId: 't-1' });
    expect(impersonatedBy).toBe('u-staff');
    expect(expiresIn).toBe(3600);
    const claims = app.jwt.decode<Record<string, unknown>>(token) as Record<string, unknown>;
    expect(claims).toMatchObject({
      sub: 'u-tenant-admin', role: 'tenant_admin', panel: 'tenant', tenantId: 't-1', impersonatedBy: 'u-staff',
    });
    expect((claims.exp as number) - (claims.iat as number)).toBe(3600);
    // No session cookies: an impersonation is the token alone.
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('is single use', async () => {
    expect((await exchange()).statusCode).toBe(200);
    expect((await exchange()).statusCode).toBe(401);
  });

  it('refuses an unknown code', async () => {
    expect((await exchange('forged')).statusCode).toBe(401);
  });

  it('refuses when the staff member was disabled since asking', async () => {
    staff = { status: 'disabled', panel: 'admin', roleName: 'support' };
    expect((await exchange()).statusCode).toBe(401);
  });

  it('refuses when the staff member is no longer staff', async () => {
    staff = { status: 'active', panel: 'admin', roleName: 'read_only' };
    expect((await exchange()).statusCode).toBe(401);
  });

  it('refuses when the tenant was archived since', async () => {
    tenantOpen.open = false;
    expect((await exchange()).statusCode).toBe(403);
  });

  it('refuses when the tenant admin changed since', async () => {
    target.value = { id: 'u-someone-else', email: 'x@shop.example.test', fullName: 'X' };
    expect((await exchange()).statusCode).toBe(401);
  });
});

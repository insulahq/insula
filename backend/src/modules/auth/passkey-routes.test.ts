/**
 * Passkeys are a way to sign in as the account. Adding one asks the holder to
 * confirm it is them; under "Login as tenant" nobody may add, remove or
 * re-mode one — it would be a way back in after the impersonation ended.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { ApiError } from '../../shared/errors.js';

const svc = vi.hoisted(() => ({
  loadPasskeyConfig: vi.fn().mockReturnValue({}),
  beginRegistration: vi.fn().mockResolvedValue({ challenge: 'c' }),
  completeRegistration: vi.fn().mockResolvedValue({ id: 'pk1', nickname: 'Laptop' }),
  beginAuthentication: vi.fn(),
  completeAuthentication: vi.fn(),
  listPasskeys: vi.fn().mockResolvedValue([]),
  deletePasskey: vi.fn().mockResolvedValue(undefined),
  setPasskeyMode: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./passkey-service.js', () => svc);

const stepUp = vi.hoisted(() => ({ assertFreshStepUp: vi.fn() }));
vi.mock('./step-up-service.js', () => stepUp);

const { passkeyRoutes } = await import('./passkey-routes.js');

describe('passkey routes', () => {
  let app: FastifyInstance;
  let owner: string;
  let impersonating: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    app.setErrorHandler(errorHandler);
    const chain = { from: () => chain, where: () => chain, limit: async () => [{ mode: null }] };
    app.decorate('db', { select: () => chain, insert: () => ({ values: async () => undefined }) });
    await app.register(passkeyRoutes, { prefix: '/api/v1' });
    await app.ready();
    const iat = Math.floor(Date.now() / 1000);
    owner = app.jwt.sign({ sub: 'u1', role: 'tenant_admin', panel: 'tenant', tenantId: 't1', sid: 's1', iat });
    impersonating = app.jwt.sign({
      sub: 'u1', role: 'tenant_admin', panel: 'tenant', tenantId: 't1', impersonatedBy: 'staff-1', sid: 'imp:t1', iat,
    });
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    vi.clearAllMocks();
    stepUp.assertFreshStepUp.mockResolvedValue(undefined);
  });

  const call = (method: 'POST' | 'DELETE' | 'PATCH' | 'GET', url: string, token: string, payload?: unknown) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

  it.each([
    ['POST', '/auth/passkey/registration/options', { panel: 'tenant' }],
    ['POST', '/auth/passkey/registration/verify', { response: {}, nickname: 'x' }],
    ['DELETE', '/auth/passkey/pk1', undefined],
    ['PATCH', '/auth/passkey-mode', { mode: null }],
  ] as const)('%s %s is refused while impersonating', async (method, url, payload) => {
    const res = await call(method, url, impersonating, payload);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('IMPERSONATION_FORBIDDEN');
    expect(svc.beginRegistration).not.toHaveBeenCalled();
    expect(svc.completeRegistration).not.toHaveBeenCalled();
    expect(svc.deletePasskey).not.toHaveBeenCalled();
    expect(svc.setPasskeyMode).not.toHaveBeenCalled();
  });

  it('still lists passkeys while impersonating (reading changes nothing)', async () => {
    const res = await call('GET', '/auth/passkey', impersonating);
    expect(res.statusCode).toBe(200);
  });

  it('asks the owner to confirm before registration starts', async () => {
    stepUp.assertFreshStepUp.mockRejectedValue(new ApiError('STEP_UP_REQUIRED', 'Confirm it is you', 403));
    const res = await call('POST', '/auth/passkey/registration/options', owner, { panel: 'tenant' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('STEP_UP_REQUIRED');
    expect(svc.beginRegistration).not.toHaveBeenCalled();
    expect(stepUp.assertFreshStepUp).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ sub: 'u1' }), 'passkey_register', { passWithoutMethod: true },
    );
  });

  it('checks again when the passkey is saved', async () => {
    stepUp.assertFreshStepUp.mockRejectedValue(new ApiError('STEP_UP_REQUIRED', 'Confirm it is you', 403));
    const res = await call('POST', '/auth/passkey/registration/verify', owner, { response: {}, nickname: 'Laptop' });
    expect(res.statusCode).toBe(403);
    expect(svc.completeRegistration).not.toHaveBeenCalled();
  });

  it('registers after a fresh confirmation', async () => {
    const options = await call('POST', '/auth/passkey/registration/options', owner, { panel: 'tenant' });
    expect(options.statusCode).toBe(200);
    const saved = await call('POST', '/auth/passkey/registration/verify', owner, { response: {}, nickname: 'Laptop' });
    expect(saved.statusCode).toBe(200);
    expect(svc.completeRegistration).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ userId: 'u1' }));
  });

  it('lets the owner remove a passkey without a step-up', async () => {
    const res = await call('DELETE', '/auth/passkey/pk1', owner);
    expect(res.statusCode).toBe(204);
    expect(stepUp.assertFreshStepUp).not.toHaveBeenCalled();
  });
});

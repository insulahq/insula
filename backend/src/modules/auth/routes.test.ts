import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { hashNewPassword } from './service.js';

const mockUser = {
  id: 'u1',
  email: 'admin@example.com',
  passwordHash: await hashNewPassword('correct-password'),
  fullName: 'Admin User',
  roleName: 'admin',
  status: 'active',
};

const mockSet = vi.fn().mockReturnThis();
const mockWhere = vi.fn().mockResolvedValue([]);
const mockSelectWhere = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([mockUser]) });
const mockUpdateSet = vi.fn().mockReturnValue({ where: mockWhere });

// Phase 3: refresh-token-service issues a row on every login + refresh
// and revokes on logout / password change. Mock both insert / update /
// delete so the in-memory test stack doesn't crash on these calls.
const mockInsertValues = vi.fn().mockResolvedValue([]);
const mockDeleteWhere = vi.fn().mockResolvedValue({ rowCount: 0 });

const mockDb = {
  select: vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: mockSelectWhere,
    }),
  }),
  update: vi.fn().mockReturnValue({
    set: mockUpdateSet,
  }),
  insert: vi.fn().mockReturnValue({
    values: mockInsertValues,
  }),
  delete: vi.fn().mockReturnValue({
    where: mockDeleteWhere,
  }),
};

import { _resetGateUserCache } from './admin-ui-gate.js';

vi.mock('./service.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./service.js')>();
  return {
    ...original,
    authenticateUser: vi.fn().mockResolvedValue({
      id: 'u1',
      email: 'admin@example.com',
      fullName: 'Admin User',
      role: 'admin',
    }),
  };
});

vi.mock('./totp-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./totp-service.js')>()),
  isTotpEnabled: vi.fn().mockResolvedValue(false),
}));

vi.mock('../oidc/service.js', () => ({
  isLocalAuthDisabled: vi.fn().mockResolvedValue(false),
}));

vi.mock('./storage-notice-load.js', () => ({
  loadStorageNotice: vi.fn().mockResolvedValue(null),
}));

const { authRoutes } = await import('./routes.js');
const storageNoticeLoad = await import('./storage-notice-load.js');
const authService = await import('./service.js');
const totpService = await import('./totp-service.js');

describe('auth routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    app.setErrorHandler(errorHandler);

    app.decorate('db', mockDb);
    await app.register(authRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /api/v1/auth/login should return token on valid credentials', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@example.com', password: 'correct-password' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.token).toBeDefined();
    expect(body.data.user.email).toBe('admin@example.com');
    expect(body.data.user.role).toBe('admin');
  });

  // The route's 200 response SCHEMA must name the challenge fields: Fastify
  // drops every property a schema does not name, and a missing field here
  // once left second-factor users unable to finish a password sign-in.
  // Asserted through the real route + schema, the layer that bug lived in.
  it('POST /api/v1/auth/login hands a TOTP user the second-step challenge, not a session', async () => {
    vi.mocked(totpService.isTotpEnabled).mockResolvedValueOnce(true);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@example.com', password: 'correct-password' },
    });

    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.requires_totp).toBe(true);
    expect(typeof data.pre_auth_token).toBe('string');
    expect(app.jwt.decode<{ step: string }>(data.pre_auth_token)?.step).toBe('totp_2fa');
    expect(data.expires_in).toBeGreaterThan(0);
    expect(data.user).toMatchObject({ id: 'u1', email: 'admin@example.com' });
    expect(data.token).toBeUndefined();
    expect(data.refreshToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('POST /api/v1/auth/login should reject invalid email format', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'not-valid', password: 'anything' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('POST /api/v1/auth/login should reject missing password', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@example.com' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('GET /api/v1/auth/me should return user info with valid token', async () => {
    const token = app.jwt.sign({ sub: 'u1', role: 'super_admin', panel: 'admin', iat: Math.floor(Date.now() / 1000) });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.id).toBe('u1');
    expect(body.data.role).toBe('admin');
  });

  it('GET /api/v1/auth/me names the tenant\'s running snapshot restore so the panel can re-open its progress', async () => {
    const limit = vi.fn()
      .mockResolvedValueOnce([{ ...mockUser, tenantId: 't1', panel: 'tenant' }])
      .mockResolvedValueOnce([{ status: 'active', state: 'restoring', opId: 'op-1' }])
      .mockResolvedValueOnce([{ opType: 'restore', params: { mode: 'snapshot_revert', snapshotId: 's1' } }]);
    mockSelectWhere.mockReturnValueOnce({ limit }).mockReturnValueOnce({ limit }).mockReturnValueOnce({ limit });
    const token = app.jwt.sign({ sub: 'u1', role: 'tenant_admin', panel: 'tenant', iat: Math.floor(Date.now() / 1000) });

    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      storageLifecycleState: 'restoring',
      activeStorageOperation: { id: 'op-1', isSnapshotRestore: true },
    });
  });

  it('GET /api/v1/auth/me says which application is down after a failed automatic restart', async () => {
    const limit = vi.fn()
      .mockResolvedValueOnce([{ ...mockUser, tenantId: 't1', panel: 'tenant' }])
      .mockResolvedValueOnce([{ status: 'active', state: 'failed', opId: null }]);
    mockSelectWhere.mockReturnValueOnce({ limit }).mockReturnValueOnce({ limit });
    vi.mocked(storageNoticeLoad.loadStorageNotice)
      .mockResolvedValueOnce({ kind: 'workloads_down', workloads: ['sitewright'] });
    const token = app.jwt.sign({ sub: 'u1', role: 'tenant_admin', panel: 'tenant', iat: Math.floor(Date.now() / 1000) });

    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      storageLifecycleState: 'failed',
      storageNotice: { kind: 'workloads_down', workloads: ['sitewright'] },
    });
    expect(storageNoticeLoad.loadStorageNotice).toHaveBeenLastCalledWith(expect.anything(), 't1', 'failed', null);
  });

  it('GET /api/v1/auth/me still answers when the storage notice cannot be read', async () => {
    const limit = vi.fn()
      .mockResolvedValueOnce([{ ...mockUser, tenantId: 't1', panel: 'tenant' }])
      .mockResolvedValueOnce([{ status: 'active', state: 'failed', opId: null }]);
    mockSelectWhere.mockReturnValueOnce({ limit }).mockReturnValueOnce({ limit });
    vi.mocked(storageNoticeLoad.loadStorageNotice).mockRejectedValueOnce(new Error('db down'));
    const token = app.jwt.sign({ sub: 'u1', role: 'tenant_admin', panel: 'tenant', iat: Math.floor(Date.now() / 1000) });

    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });

    expect(res.statusCode).toBe(200);
    // Absent, not null: the banner falls back to the bare state.
    expect(res.json().data).toMatchObject({ storageLifecycleState: 'failed' });
    expect(res.json().data).not.toHaveProperty('storageNotice');
  });

  it('GET /api/v1/auth/me should reject without token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });

    // jwtVerify throws a Fastify error which gets caught by the error handler
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  // ─── PATCH /api/v1/auth/password ───

  it('PATCH /api/v1/auth/password should return 401 without auth', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/auth/password',
      payload: { current_password: 'old', new_password: 'newpass123' },
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('PATCH /api/v1/auth/password should return 400 with missing fields', async () => {
    const token = app.jwt.sign({ sub: 'u1', role: 'super_admin', panel: 'admin', iat: Math.floor(Date.now() / 1000) });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/auth/password',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('PATCH /api/v1/auth/password should return 400 when new_password is too short', async () => {
    const token = app.jwt.sign({ sub: 'u1', role: 'super_admin', panel: 'admin', iat: Math.floor(Date.now() / 1000) });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/auth/password',
      headers: { authorization: `Bearer ${token}` },
      payload: { current_password: 'correct-password', new_password: 'ab' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('PATCH /api/v1/auth/password should return 401 with wrong current password', async () => {
    const token = app.jwt.sign({ sub: 'u1', role: 'super_admin', panel: 'admin', iat: Math.floor(Date.now() / 1000) });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/auth/password',
      headers: { authorization: `Bearer ${token}` },
      payload: { current_password: 'wrong-password', new_password: 'newpass123' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_TOKEN');
  });

  it('PATCH /api/v1/auth/password should return 200 on successful password change', async () => {
    const token = app.jwt.sign({ sub: 'u1', role: 'super_admin', panel: 'admin', iat: Math.floor(Date.now() / 1000) });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/auth/password',
      headers: { authorization: `Bearer ${token}` },
      payload: { current_password: 'correct-password', new_password: 'newpass123' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.message).toBe('Password updated successfully');
  });

  // ─── Session cookie (Phase 7: subdomain auth_request) ───

  describe('platform_session cookie', () => {
    it('POST /auth/login sets platform_session cookie with SameSite=Lax when no SESSION_COOKIE_DOMAIN (dev)', async () => {
      const prev = process.env.SESSION_COOKIE_DOMAIN;
      delete process.env.SESSION_COOKIE_DOMAIN;
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'admin@example.com', password: 'correct-password' },
        });
        expect(res.statusCode).toBe(200);
        const setCookie = res.headers['set-cookie'];
        const header = Array.isArray(setCookie) ? setCookie.join('\n') : setCookie;
        expect(header).toMatch(/platform_session=/);
        expect(header).toMatch(/platform_refresh=/);
        expect(header).toMatch(/HttpOnly/i);
        expect(header).toMatch(/SameSite=Lax/i);
        expect(header).toMatch(/Secure/i);
        expect(header).toMatch(/Path=\//);
        // Phase 3: access cookie 1800s (30min), refresh cookie 86400s (24h).
        expect(header).toMatch(/Max-Age=1800/);
        expect(header).toMatch(/Max-Age=86400/);
        expect(header).not.toMatch(/Domain=/i);
      } finally {
        if (prev !== undefined) process.env.SESSION_COOKIE_DOMAIN = prev;
      }
    });

    /** The Set-Cookie lines of a response, by cookie name (several per name possible). */
    const cookiesOf = (res: { headers: Record<string, unknown> }) => {
      const raw = res.headers['set-cookie'];
      const lines = (Array.isArray(raw) ? raw : [raw]).filter((l): l is string => typeof l === 'string');
      return (name: string) => lines.filter((l) => l.startsWith(`${name}=`));
    };
    const live = (lines: string[]) => lines.filter((l) => !/Max-Age=0\b/.test(l));

    it('with SESSION_COOKIE_DOMAIN set, only the gate cookie spans subdomains; session and refresh stay host-only', async () => {
      const prev = process.env.SESSION_COOKIE_DOMAIN;
      process.env.SESSION_COOKIE_DOMAIN = '.staging.example.test';
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'admin@example.com', password: 'correct-password' },
        });
        expect(res.statusCode).toBe(200);
        const named = cookiesOf(res);
        const [session] = live(named('platform_session'));
        const [refresh] = live(named('platform_refresh'));
        const [gate] = live(named('platform_ui_gate'));
        expect(session).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=1800$/);
        expect(refresh).toMatch(/; Path=\/api\/v1\/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=86400$/);
        expect(gate).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=1800; Domain=\.staging\.example\.test$/);
        // Nothing is SameSite=None any more.
        expect(named('platform_session').concat(named('platform_refresh'), named('platform_ui_gate')).join('\n')).not.toMatch(/SameSite=None/);
        // The wide cookies earlier releases set are expired.
        expect(named('platform_session')).toContain('platform_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Domain=.staging.example.test');
        expect(named('platform_refresh')).toContain('platform_refresh=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Domain=.staging.example.test');
        // The gate token opens the gate, and nothing else.
        const gateToken = gate!.split(';')[0]!.slice('platform_ui_gate='.length);
        expect(app.jwt.decode<Record<string, unknown>>(gateToken)).toMatchObject({ use: 'admin_ui_gate', panel: 'admin' });
        const api = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${gateToken}` } });
        expect(api.statusCode).toBe(401);
      } finally {
        if (prev === undefined) delete process.env.SESSION_COOKIE_DOMAIN;
        else process.env.SESSION_COOKIE_DOMAIN = prev;
      }
    });

    it('POST /auth/logout clears platform_session cookie (Max-Age=0)', async () => {
      const token = app.jwt.sign({
        sub: 'u1', role: 'admin', panel: 'admin',
        exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000),
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const setCookie = res.headers['set-cookie'];
      const header = Array.isArray(setCookie) ? setCookie.join('\n') : setCookie;
      expect(header).toMatch(/platform_session=/);
      expect(header).toMatch(/Max-Age=0/);
      expect(header).toMatch(/platform_ui_gate=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0/);
      expect(header).toMatch(/platform_refresh=; Path=\/api\/v1\/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=0/);
    });
  });

  // ─── GET /auth/verify-admin-session (Phase 7: auth_request gate) ───

  describe('GET /auth/verify-admin-session', () => {
    // The gate reads the account's CURRENT role and status.
    function gateUser(row: { role: string; status: string; panel: string } | null) {
      _resetGateUserCache();
      mockSelectWhere.mockReturnValue({ limit: vi.fn().mockResolvedValue(row ? [row] : []) });
    }
    const cookieFor = (role: string, sub = `gate-${role}`) => `platform_session=${app.jwt.sign({
      sub, role, panel: 'admin',
      exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000),
    })}`;
    const forwarded = (host: string, uri: string, method = 'GET') => ({
      'x-forwarded-host': host, 'x-forwarded-uri': uri, 'x-forwarded-method': method,
    });

    it('returns 204 with a valid admin-panel cookie', async () => {
      gateUser({ role: 'admin', status: 'active', panel: 'admin' });
      // Use jti to avoid colliding with tokens the logout test added to the
      // in-memory denylist — they share sub/role/panel and are signed in the
      // same second, so without a differentiator the payloads are identical.
      const token = app.jwt.sign({
        sub: 'verify-cookie', role: 'admin', panel: 'admin',
        exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000),
        jti: 'verify-cookie-jti',
      });
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_session=${token}` },
      });
      expect(res.statusCode).toBe(204);
    });

    it('ignores Authorization Bearer (cookie-only gate — prevents Stalwart OAuth contamination)', async () => {
      // The gated UI (Stalwart web-admin) sends its own Authorization
      // Bearer on XHR calls. auth_request forwards headers, so Bearer
      // MUST NOT be consulted here — otherwise Stalwart's OAuth token
      // lands at our JWT verifier, fails, and the iframe redirects
      // cross-origin to /login (→ CORS "Failed to fetch" in browser).
      const token = app.jwt.sign({
        sub: 'u1', role: 'super_admin', panel: 'admin',
        exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000),
      });
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-session',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 401 without any credential', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/auth/verify-admin-session' });
      expect(res.statusCode).toBe(401);
    });

    it('returns 401 with an invalid cookie token', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: 'platform_session=garbage.not.jwt' },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 for a tenant-panel session (admin gate only)', async () => {
      const token = app.jwt.sign({
        sub: 'cu', role: 'tenant_user', panel: 'tenant', tenantId: 'c1',
        exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000),
      });
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_session=${token}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('accepts the gate cookie, and only a gate-only token in it', async () => {
      gateUser({ role: 'support', status: 'active', panel: 'admin' });
      const now = Math.floor(Date.now() / 1000);
      const gate = app.jwt.sign({ sub: 'gate-support', role: 'support', panel: 'admin', use: 'admin_ui_gate', iat: now, exp: now + 600 } as never);
      const ok = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_ui_gate=${gate}`, ...forwarded('stalwart.example.test', '/') },
      });
      expect(ok.statusCode).toBe(204);
      // An access token planted in the gate cookie is not a gate token.
      const access = app.jwt.sign({ sub: 'gate-support', role: 'support', panel: 'admin', iat: now, exp: now + 600 });
      const planted = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_ui_gate=${access}`, ...forwarded('stalwart.example.test', '/') },
      });
      expect(planted.statusCode).toBe(401);
    });

    it('refuses a gate cookie whose session has ended, though the token is still valid', async () => {
      // Sign-out ends the session; a copy of the gate cookie must stop
      // working with it, not when the token expires.
      _resetGateUserCache();
      const now = Math.floor(Date.now() / 1000);
      const gate = app.jwt.sign({ sub: 'gate-ended', role: 'admin', panel: 'admin', use: 'admin_ui_gate', sid: 'family-ended', iat: now, exp: now + 600 } as never);
      mockSelectWhere
        .mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([{ id: 'revoked-row' }]) })
        .mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'admin', status: 'active', panel: 'admin' }]) });
      const res = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_ui_gate=${gate}; ${cookieFor('super_admin')}`, ...forwarded('admin.example.test', '/longhorn/') },
      });
      // The gate cookie verified, so it speaks for the browser: no fallback
      // to the session cookie beside it.
      expect(res.statusCode).toBe(401);
    });

    it('admits a gate cookie whose session is live (rotations do not end it)', async () => {
      _resetGateUserCache();
      const now = Math.floor(Date.now() / 1000);
      const gate = app.jwt.sign({ sub: 'gate-live', role: 'admin', panel: 'admin', use: 'admin_ui_gate', sid: 'family-live', iat: now, exp: now + 600 } as never);
      mockSelectWhere
        .mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([]) })
        .mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'admin', status: 'active', panel: 'admin' }]) });
      const res = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_ui_gate=${gate}`, ...forwarded('admin.example.test', '/longhorn/') },
      });
      expect(res.statusCode).toBe(204);
    });

    it('falls back to the session cookie when the gate cookie is stale', async () => {
      gateUser({ role: 'admin', status: 'active', panel: 'admin' });
      const res = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_ui_gate=expired.or.garbage; ${cookieFor('admin')}`, ...forwarded('admin.example.test', '/longhorn/') },
      });
      expect(res.statusCode).toBe(204);
    });

    it('returns 403 once the account is disabled, though the token is still valid', async () => {
      gateUser({ role: 'admin', status: 'disabled', panel: 'admin' });
      const res = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: cookieFor('admin'), ...forwarded('admin.example.test', '/longhorn/') },
      });
      expect(res.statusCode).toBe(403);
    });

    it('goes by the CURRENT role: an admin demoted to support loses Longhorn at once', async () => {
      gateUser({ role: 'support', status: 'active', panel: 'admin' });
      const res = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: cookieFor('admin'), ...forwarded('admin.example.test', '/longhorn/') },
      });
      expect(res.statusCode).toBe(403);
    });

    it.each([
      // [role, host, uri, method, expected]
      ['super_admin', 'admin.example.test', '/longhorn/', 'GET', 204],
      ['admin', 'admin.example.test', '/v1/volumes/pvc-1', 'DELETE', 204],
      ['support', 'admin.example.test', '/longhorn/', 'GET', 403],
      ['billing', 'admin.example.test', '/v1/backupvolumes', 'GET', 403],
      ['support', 'stalwart.example.test', '/manage/directory', 'GET', 204],
      ['billing', 'stalwart.example.test', '/manage/directory', 'GET', 403],
      ['support', 'admin.example.test', '/metrics/vmui/', 'GET', 204],
      ['billing', 'admin.example.test', '/metrics/api/v1/query_range?query=up', 'GET', 204],
      ['support', 'admin.example.test', '/metrics/api/v1/admin/tsdb/delete_series?match[]=up', 'GET', 403],
      ['support', 'admin.example.test', '/metrics/api/v1/%61dmin/tsdb/delete_series', 'GET', 403],
      ['admin', 'admin.example.test', '/metrics/api/v1/admin/tsdb/delete_series', 'POST', 204],
      ['support', 'admin.example.test', '/somewhere-new/', 'GET', 403],
      ['admin', 'admin.example.test', '/somewhere-new/', 'GET', 204],
    ])('%s at %s%s (%s) → %i', async (role, host, uri, method, expected) => {
      gateUser({ role, status: 'active', panel: 'admin' });
      const res = await app.inject({
        method: 'GET', url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: cookieFor(role), ...forwarded(host, uri, method) },
      });
      expect(res.statusCode).toBe(expected);
    });

    it('returns 403 for an admin-panel read_only role (write gate for Stalwart UI)', async () => {
      gateUser({ role: 'read_only', status: 'active', panel: 'admin' });
      const token = app.jwt.sign({
        sub: 'ro', role: 'read_only', panel: 'admin',
        exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000),
      });
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-session',
        headers: { cookie: `platform_session=${token}` },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  // ─── GET /auth/verify-admin-email (oauth2-proxy gate) ───
  //
  // When oauth2-proxy sits in front of admin-only subdomains with
  // --set-xauthrequest=true, it sets X-Auth-Request-Email. Nginx passes that
  // header to this endpoint via auth_request, and we resolve it against our
  // users table + role allow-list.
  //
  // This endpoint is the OAuth2-proxy-mode equivalent of
  // /auth/verify-admin-session (cookie-mode). Overlays pick one gate or the
  // other via Kustomize components.

  describe('GET /auth/verify-admin-email', () => {
    const adminRow = { email: 'admin@example.com', roleName: 'admin', status: 'active', panel: 'admin' };
    const billingRow = { email: 'billing@example.com', roleName: 'billing', status: 'active', panel: 'admin' };
    const supportRow = { email: 'support@example.com', roleName: 'support', status: 'active', panel: 'admin' };
    const superRow = { email: 'root@example.com', roleName: 'super_admin', status: 'active', panel: 'admin' };
    const readOnlyRow = { email: 'ro@example.com', roleName: 'read_only', status: 'active', panel: 'admin' };
    const inactiveRow = { email: 'old@example.com', roleName: 'admin', status: 'disabled', panel: 'admin' };

    // mockReturnValueOnce accumulates across tests that don't consume the
    // mock (e.g. 401-header-missing never touches the DB). Use the sticky
    // mockReturnValue instead; each test sets what its own call will see,
    // and subsequent tests overwrite it cleanly.
    function mockDbLookup(rows: Array<{ email: string }>) {
      mockSelectWhere.mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      });
    }

    it('returns 401 when X-Auth-Request-Email header is missing', async () => {
      mockDbLookup([]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 401 when X-Auth-Request-Email header is empty', async () => {
      mockDbLookup([]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: { 'x-auth-request-email': '' },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 401 when the header is whitespace only (trim empties it)', async () => {
      mockDbLookup([]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: { 'x-auth-request-email': '   ' },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 when the email does not match any user', async () => {
      mockDbLookup([]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: { 'x-auth-request-email': 'nobody@example.com' },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 403 for a tenant_user role (structurally different from read_only)', async () => {
      mockDbLookup([{ email: 'cu@example.com', roleName: 'tenant_user', status: 'active' }]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: { 'x-auth-request-email': 'cu@example.com' },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 403 for a read_only user (matches session gate behaviour)', async () => {
      mockDbLookup([readOnlyRow]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: { 'x-auth-request-email': readOnlyRow.email },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 403 for a disabled user even with an allowed role', async () => {
      mockDbLookup([inactiveRow]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: { 'x-auth-request-email': inactiveRow.email },
      });
      expect(res.statusCode).toBe(403);
    });

    it.each([
      ['super_admin', superRow, '/longhorn/', 204],
      ['admin', adminRow, '/longhorn/', 204],
      ['billing', billingRow, '/longhorn/', 403],
      ['support', supportRow, '/longhorn/', 403],
      ['billing', billingRow, '/metrics/vmui/', 204],
      ['support', supportRow, '/metrics/vmui/', 204],
    ])('an active %s user at %s → %i (same per-UI rules as the cookie gate)', async (_label, row, uri, expected) => {
      mockDbLookup([row]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/verify-admin-email',
        headers: {
          'x-auth-request-email': row.email,
          'x-forwarded-host': 'admin.example.test', 'x-forwarded-uri': uri, 'x-forwarded-method': 'GET',
        },
      });
      expect(res.statusCode).toBe(expected);
    });
  });
});

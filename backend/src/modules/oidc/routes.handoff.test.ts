/**
 * The OIDC sign-in legs, end to end through the routes:
 *   /authorize accepts only a panel's /login as redirect_uri and binds the
 *   flow to the browser with a cookie; /callback refuses a flow finished in
 *   another browser and returns a single-use code (never a token) in the URL;
 *   /exchange trades the code once, only together with the binding cookie.
 */
import { ApiError } from '../../shared/errors.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import crypto from 'node:crypto';
import { errorHandler } from '../../middleware/error-handler.js';

const svc = vi.hoisted(() => ({
  getAuthStatus: vi.fn(),
  generatePkce: vi.fn().mockReturnValue({ codeVerifier: 'cv', codeChallenge: 'cc' }),
  buildAuthorizationUrl: vi.fn().mockResolvedValue('https://idp.example.test/authorize?x=1'),
  exchangeCodeForTokens: vi.fn().mockResolvedValue({ idToken: { sub: 's' }, provider: { panelScope: 'admin' } }),
  findOrCreateOidcUser: vi.fn().mockResolvedValue({
    id: 'u1', email: 'ops@example.test', fullName: 'Ops', roleName: 'admin', panel: 'admin', tenantId: null,
  }),
  getActiveUserForSession: vi.fn().mockResolvedValue({
    id: 'u1', email: 'ops@example.test', fullName: 'Ops', roleName: 'admin', panel: 'admin', tenantId: null,
  }),
  breakGlassLogin: vi.fn().mockResolvedValue({
    id: 'u1', email: 'ops@example.test', fullName: 'Ops', role: 'super_admin', panel: 'admin', tenantId: null,
  }),
  listProviders: vi.fn().mockResolvedValue([]),
  createProvider: vi.fn().mockResolvedValue({ id: 'p1' }),
  getGlobalSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('./service.js', () => svc);

// In-memory flow state, same contract as the Postgres store.
const pkceRows = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('./pkce-store.js', () => ({
  pkceStore: {
    set: async (_db: unknown, state: string, entry: Record<string, unknown>) => { pkceRows.set(state, entry); },
    get: async (_db: unknown, state: string) => pkceRows.get(state),
    delete: async (_db: unknown, state: string) => { pkceRows.delete(state); },
    pruneExpired: async () => undefined,
  },
}));

const configuredPanels = vi.hoisted(() => ({ urls: [] as Array<string | null> }));
vi.mock('./redirect-policy.js', async (importActual) => ({
  ...(await importActual<typeof import('./redirect-policy.js')>()),
  loadConfiguredPanelUrls: async () => configuredPanels.urls,
}));

// In-memory hand-off codes with the real module's rules: single use, bound
// to a cookie when created with one.
const codes = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('../auth/login-handoff.js', async (importActual) => {
  const real = await importActual<typeof import('../auth/login-handoff.js')>();
  return {
    ...real,
    pruneHandoffCodes: async () => undefined,
    createHandoffCode: async (_db: unknown, input: Record<string, unknown>) => {
      const code = crypto.randomBytes(32).toString('base64url');
      codes.set(code, { ...input, used: false });
      return code;
    },
    consumeHandoffCode: async (_db: unknown, code: unknown, purpose: string, readCookie: (n: string) => string | undefined) => {
      const row = typeof code === 'string' ? codes.get(code) : undefined;
      const fail = () => Object.assign(new Error('invalid'), { statusCode: 401, code: 'SIGN_IN_LINK_INVALID' });
      if (!row || row.used || row.purpose !== purpose) throw fail();
      const binding = row.binding as { cookieName: string; valueHash: string } | undefined;
      if (binding) {
        const presented = readCookie(binding.cookieName);
        if (!presented || real.sha256Hex(presented) !== binding.valueHash) throw fail();
      }
      row.used = true;
      return { purpose, userId: row.userId, impersonatorId: null, tenantId: null };
    },
  };
});

const issueSession = vi.hoisted(() => vi.fn());
vi.mock('../auth/session.js', () => ({ issueSession }));
vi.mock('../tenant-archive/sessions.js', () => ({
  tenantClosedForSignIn: vi.fn().mockResolvedValue(false),
  tenantArchivedError: () => new Error('archived'),
}));
vi.mock('../auth/totp-service.js', () => ({
  isTotpEnabled: vi.fn().mockResolvedValue(false),
  verifyTotpFactor: vi.fn(),
}));

const { oidcRoutes } = await import('./routes.js');

const ADMIN = 'admin.example.test';
const HEADERS = { host: ADMIN, 'x-forwarded-proto': 'https' };

function cookieFrom(setCookie: string | string[] | undefined): { name: string; value: string; raw: string } {
  const raw = (Array.isArray(setCookie) ? setCookie : [setCookie ?? '']).find((c) => c.startsWith('__Host-insula-oidc-')) ?? '';
  const [pair] = raw.split(';');
  const eqAt = pair.indexOf('=');
  return { name: pair.slice(0, eqAt), value: pair.slice(eqAt + 1), raw };
}

describe('OIDC sign-in hand-off', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    app.setErrorHandler(errorHandler);
    app.decorate('db', {});
    app.decorate('config', { PLATFORM_ENCRYPTION_KEY: '0'.repeat(64), CORS_ORIGINS: undefined });
    await app.register(oidcRoutes, { prefix: '/api/v1' });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    pkceRows.clear();
    codes.clear();
    configuredPanels.urls = [];
    issueSession.mockReset();
    issueSession.mockResolvedValue({
      token: 'access-jwt', refreshToken: 'refresh', expiresIn: 1800, refreshExpiresIn: 1, user: { id: 'u1' },
    });
    svc.findOrCreateOidcUser.mockClear();
  });

  const authorize = (redirectUri: string, headers: Record<string, string> = HEADERS) => app.inject({
    method: 'GET',
    url: `/api/v1/auth/oidc/authorize/prov-1?redirect_uri=${encodeURIComponent(redirectUri)}`,
    headers,
  });

  describe('/authorize: where a sign-in may return to', () => {
    it.each([
      ['another site', 'https://attacker.example.net/login'],
      ['another site with the panel path', 'https://attacker.example.net/c?u=https://admin.example.test/login'],
      ['a panel page other than /login', `https://${ADMIN}/dashboard`],
      ['/login with a query', `https://${ADMIN}/login?next=/x`],
      ['/login with a fragment', `https://${ADMIN}/login#x`],
      ['credentials in the URL', `https://user:pw@${ADMIN}/login`],
      ['a javascript: URL', 'javascript:alert(1)'],
      ['a relative URL', '/login'],
      ['the panel host over another scheme', `http://${ADMIN}/login`],
      ['a look-alike host', `https://${ADMIN}.attacker.example.net/login`],
    ])('refuses %s', async (_label, uri) => {
      const res = await authorize(uri);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_REDIRECT_URI');
      expect(pkceRows.size).toBe(0);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('accepts the /login page of the panel the request came through, and binds the flow to the browser', async () => {
      const res = await authorize(`https://${ADMIN}/login`);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('https://idp.example.test/authorize?x=1');
      const cookie = cookieFrom(res.headers['set-cookie']);
      expect(cookie.raw).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
      const [[, row]] = [...pkceRows.entries()];
      expect(row.frontendRedirect).toBe(`https://${ADMIN}/login`);
      expect(row.browserBindingHash).toBe(crypto.createHash('sha256').update(cookie.value).digest('hex'));
    });

    it('accepts a configured panel URL on another host (the tenant panel)', async () => {
      configuredPanels.urls = [`https://${ADMIN}`, 'https://tenant.example.test/'];
      const res = await authorize('https://tenant.example.test/login');
      expect(res.statusCode).toBe(302);
    });

    it('still refuses an unconfigured host when panel URLs are configured', async () => {
      configuredPanels.urls = [`https://${ADMIN}`, 'https://tenant.example.test'];
      const res = await authorize('https://evil.example.net/login');
      expect(res.statusCode).toBe(400);
    });
  });

  describe('/callback and /exchange', () => {
    async function startFlow() {
      const res = await authorize(`https://${ADMIN}/login`);
      const cookie = cookieFrom(res.headers['set-cookie']);
      const [state] = [...pkceRows.keys()];
      return { cookie, state };
    }

    it('refuses to finish a flow in a browser without the binding cookie (login CSRF)', async () => {
      const { state } = await startFlow();
      const res = await app.inject({
        method: 'GET', url: `/api/v1/auth/oidc/callback?code=c&state=${state}`, headers: HEADERS,
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toMatch(new RegExp(`^https://${ADMIN}/login\\?error=oidc_browser_mismatch`));
      expect(svc.findOrCreateOidcUser).not.toHaveBeenCalled();
      expect(codes.size).toBe(0);
    });

    it('refuses a wrong binding value', async () => {
      const { cookie, state } = await startFlow();
      const res = await app.inject({
        method: 'GET', url: `/api/v1/auth/oidc/callback?code=c&state=${state}`,
        headers: { ...HEADERS, cookie: `${cookie.name}=not-the-value` },
      });
      expect(res.headers.location).toMatch(/error=oidc_browser_mismatch/);
      expect(codes.size).toBe(0);
    });

    it('sends a refused sign-in back to the login page with its reason, and no code', async () => {
      const { cookie, state } = await startFlow();
      svc.findOrCreateOidcUser.mockRejectedValueOnce(new ApiError('EMAIL_IN_USE', 'Address in use.', 409));
      const cb = await app.inject({
        method: 'GET', url: `/api/v1/auth/oidc/callback?code=c&state=${state}`,
        headers: { ...HEADERS, cookie: `${cookie.name}=${cookie.value}` },
      });
      expect(cb.statusCode).toBe(302);
      const location = new URL(cb.headers.location as string);
      expect(location.origin + location.pathname).toBe(`https://${ADMIN}/login`);
      expect(Object.fromEntries(location.searchParams)).toEqual({ error: 'email_in_use', message: 'Address in use.' });
      expect(codes.size).toBe(0);
    });

    it('returns a single-use code, never a token, and the exchange yields a full session once', async () => {
      const { cookie, state } = await startFlow();
      const cb = await app.inject({
        method: 'GET', url: `/api/v1/auth/oidc/callback?code=c&state=${state}`,
        headers: { ...HEADERS, cookie: `${cookie.name}=${cookie.value}` },
      });
      expect(cb.statusCode).toBe(302);
      const location = new URL(cb.headers.location as string);
      expect(location.origin + location.pathname).toBe(`https://${ADMIN}/login`);
      expect([...location.searchParams.keys()]).toEqual(['oidc_code']);
      expect(cb.headers.location).not.toMatch(/token=|eyJ/);
      const code = location.searchParams.get('oidc_code') as string;

      // Another browser (no cookie) cannot redeem it.
      const stolen = await app.inject({
        method: 'POST', url: '/api/v1/auth/oidc/exchange', headers: HEADERS, payload: { code },
      });
      expect(stolen.statusCode).toBe(401);

      const ok = await app.inject({
        method: 'POST', url: '/api/v1/auth/oidc/exchange',
        headers: { ...HEADERS, cookie: `${cookie.name}=${cookie.value}` }, payload: { code },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data).toMatchObject({ token: 'access-jwt', refreshToken: 'refresh' });
      expect(issueSession).toHaveBeenCalledTimes(1);
      expect(issueSession.mock.calls[0][3]).toMatchObject({ id: 'u1', role: 'admin', panel: 'admin' });
      // The binding cookie is expired on the way out.
      const cleared = [ok.headers['set-cookie']].flat().join('\n');
      expect(cleared).toContain(`${cookie.name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);

      const replay = await app.inject({
        method: 'POST', url: '/api/v1/auth/oidc/exchange',
        headers: { ...HEADERS, cookie: `${cookie.name}=${cookie.value}` }, payload: { code },
      });
      expect(replay.statusCode).toBe(401);
    });

    it('a state is good for one callback only', async () => {
      const { cookie, state } = await startFlow();
      const headers = { ...HEADERS, cookie: `${cookie.name}=${cookie.value}` };
      await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/callback?code=c&state=${state}`, headers });
      const again = await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/callback?code=c&state=${state}`, headers });
      expect(again.statusCode).toBe(400);
    });

    it('refuses a malformed exchange body with the same 401', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/oidc/exchange', headers: HEADERS, payload: { nope: 1 } });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('break-glass', () => {
    it('issues a full, revocable session instead of a 24-hour token', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/auth/break-glass', headers: HEADERS,
        payload: { email: 'ops@example.test', password: 'pw', break_glass_secret: 's' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ token: 'access-jwt', refreshToken: 'refresh', breakGlass: true });
      expect(issueSession.mock.calls[0][3]).toMatchObject({ id: 'u1', role: 'super_admin', panel: 'admin' });
    });
  });

  describe('provider management is super_admin only', () => {
    const sign = (role: string) => app.jwt.sign({ sub: 'x', role, panel: 'admin', iat: Math.floor(Date.now() / 1000) });
    const body = { display_name: 'IdP', issuer_url: 'https://idp.example.test', client_id: 'c', client_secret: 's', panel_scope: 'admin' };

    it.each([
      ['POST', '/api/v1/admin/oidc/providers'],
      ['PATCH', '/api/v1/admin/oidc/providers/p1'],
      ['DELETE', '/api/v1/admin/oidc/providers/p1'],
      ['POST', '/api/v1/admin/oidc/providers/p1/test'],
      ['PUT', '/api/v1/admin/oidc/settings'],
    ])('%s %s refuses an admin', async (method, url) => {
      const res = await app.inject({
        method: method as 'POST', url, headers: { authorization: `Bearer ${sign('admin')}` }, payload: body,
      });
      expect(res.statusCode).toBe(403);
    });

    it('lets an admin read the providers', async () => {
      const res = await app.inject({
        method: 'GET', url: '/api/v1/admin/oidc/providers', headers: { authorization: `Bearer ${sign('admin')}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('lets a super_admin create a provider', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/oidc/providers',
        headers: { authorization: `Bearer ${sign('super_admin')}` }, payload: body,
      });
      expect(res.statusCode).toBe(201);
    });

    it('refuses super_admin as a provisioning role', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/oidc/providers',
        headers: { authorization: `Bearer ${sign('super_admin')}` }, payload: { ...body, default_role: 'super_admin' },
      });
      expect(res.statusCode).toBe(400);
      expect(svc.createProvider).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ default_role: 'super_admin' }), expect.anything());
    });
  });
});

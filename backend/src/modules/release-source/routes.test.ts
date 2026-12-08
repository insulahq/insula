import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { registerAuth } from '../../middleware/auth.js';
import { ApiError } from '../../shared/errors.js';
import { fakePlatformSettingsDb } from '../../test-helpers/fake-platform-settings.js';
import type { ReleaseSourceConfigMapApi } from './store.js';

const assertFreshStepUp = vi.fn();
vi.mock('../auth/step-up-service.js', () => ({
  assertFreshStepUp: (...args: unknown[]) => assertFreshStepUp(...args),
}));

const checkReleaseSource = vi.fn();
vi.mock('../platform-updates/poller/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../platform-updates/poller/index.js')>()),
  checkReleaseSource: (...args: unknown[]) => checkReleaseSource(...args),
}));

const { releaseSourceRoutes } = await import('./routes.js');

const MIRROR = { driver: 'http', base: 'https://releases.example.test/insula' } as const;

describe('release-source routes', () => {
  let app: FastifyInstance;
  let rows: Map<string, string>;
  let cmWrites: Record<string, string>[];
  let cmFails: boolean;
  const tokens = { super: '', admin: '', reader: '' };

  beforeEach(async () => {
    assertFreshStepUp.mockReset().mockResolvedValue(undefined);
    checkReleaseSource.mockReset();
    const fake = fakePlatformSettingsDb();
    rows = fake.rows;
    cmWrites = [];
    cmFails = false;
    const configMap: ReleaseSourceConfigMapApi = {
      read: async () => null,
      write: async (data) => {
        if (cmFails) throw new Error('connect ECONNREFUSED');
        cmWrites.push(data);
      },
      remove: async () => {},
    };
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    registerAuth(app);
    app.setErrorHandler(errorHandler);
    app.decorate('db', fake.db);
    await app.register(
      (instance) => releaseSourceRoutes(instance, { configMap: () => configMap, publicKeyPem: () => 'PEM' }),
      { prefix: '/api/v1' },
    );
    await app.ready();
    const iat = Math.floor(Date.now() / 1000);
    tokens.super = app.jwt.sign({ sub: 'u-super', role: 'super_admin', panel: 'admin', iat });
    tokens.admin = app.jwt.sign({ sub: 'u-admin', role: 'admin', panel: 'admin', iat });
    tokens.reader = app.jwt.sign({ sub: 'u-reader', role: 'read_only', panel: 'admin', iat });
  });

  afterAll(async () => { await app?.close(); });

  const call = (method: 'GET' | 'PUT' | 'POST', url: string, token: string, payload?: unknown) =>
    app.inject({ method, url: `/api/v1/admin/platform/${url}`, headers: { authorization: `Bearer ${token}` }, payload: payload as object });

  it('GET shows the default and where it came from', async () => {
    const res = await call('GET', 'release-source', tokens.admin);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ source: { driver: 'github', repo: 'insulahq/insula' }, origin: 'default', savedValueInvalid: false });
  });

  it('GET is refused to a read-only operator', async () => {
    expect((await call('GET', 'release-source', tokens.reader)).statusCode).toBe(403);
  });

  it('PUT is super_admin only', async () => {
    const res = await call('PUT', 'release-source', tokens.admin, { source: MIRROR });
    expect(res.statusCode).toBe(403);
    expect(rows.has('release_source')).toBe(false);
  });

  it('PUT refuses an http:// base with the reason', async () => {
    const res = await call('PUT', 'release-source', tokens.super, { source: { driver: 'http', base: 'http://releases.example.test' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('must use https://');
    expect(assertFreshStepUp).not.toHaveBeenCalled();
  });

  it('PUT asks for a fresh step-up, saves, and hands the source to the hosts', async () => {
    const res = await call('PUT', 'release-source', tokens.super, { source: MIRROR });
    expect(res.statusCode).toBe(200);
    expect(assertFreshStepUp).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sub: 'u-super' }), 'release_source');
    expect(JSON.parse(rows.get('release_source') ?? '')).toEqual(MIRROR);
    expect(cmWrites).toEqual([{ driver: 'http', base: MIRROR.base }]);
    expect(res.json().data).toEqual({ source: MIRROR, origin: 'setting', savedValueInvalid: false });
  });

  it('PUT saves nothing when the step-up is refused', async () => {
    assertFreshStepUp.mockRejectedValue(new ApiError('STEP_UP_REQUIRED', 'Confirm it is you.', 403, { methods: ['password'] }));
    const res = await call('PUT', 'release-source', tokens.super, { source: MIRROR });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('STEP_UP_REQUIRED');
    expect(rows.has('release_source')).toBe(false);
    expect(cmWrites).toEqual([]);
  });

  it('PUT says plainly when the hosts could not be told', async () => {
    cmFails = true;
    const res = await call('PUT', 'release-source', tokens.super, { source: MIRROR });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('RELEASE_SOURCE_HOSTS_NOT_UPDATED');
    expect(res.json().error.message).toContain('Save again to retry');
    // The setting itself is saved — the cluster already uses it.
    expect(JSON.parse(rows.get('release_source') ?? '')).toEqual(MIRROR);
  });

  it('POST check evaluates the draft source without saving it', async () => {
    checkReleaseSource.mockResolvedValue({ kind: 'verified', tag: 'v2026.12.5', version: '2026.12.5', manifest: {}, releasesFound: 7 });
    const res = await call('POST', 'release-source/check', tokens.super, { source: MIRROR });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ status: 'verified', releasesFound: 7, newestTag: 'v2026.12.5', version: '2026.12.5', reason: null });
    expect(checkReleaseSource).toHaveBeenCalledWith(expect.objectContaining({ source: MIRROR, publicKeyPem: 'PEM', includePrereleases: false }));
    expect(rows.has('release_source')).toBe(false);
  });

  it('POST check honours the prerelease setting and reports a refusal', async () => {
    rows.set('auto_update_include_prereleases', 'true');
    checkReleaseSource.mockResolvedValue({ kind: 'verify-failed', tag: 'v1.0.0', releasesFound: 1, reason: 'cosign signature did not verify' });
    const res = await call('POST', 'release-source/check', tokens.super, {});
    expect(res.json().data).toEqual({ status: 'verify-failed', releasesFound: 1, newestTag: 'v1.0.0', version: null, reason: 'cosign signature did not verify' });
    expect(checkReleaseSource).toHaveBeenCalledWith(expect.objectContaining({
      source: { driver: 'github', repo: 'insulahq/insula' }, includePrereleases: true,
    }));
  });

  it('POST check maps an unreadable list to unreachable', async () => {
    checkReleaseSource.mockResolvedValue({ kind: 'list-unreachable', releasesFound: 0 });
    const res = await call('POST', 'release-source/check', tokens.super, { source: MIRROR });
    expect(res.json().data).toMatchObject({ status: 'unreachable', newestTag: null });
  });

  it('POST check is super_admin only (it fetches a URL the caller chose)', async () => {
    expect((await call('POST', 'release-source/check', tokens.admin, { source: MIRROR })).statusCode).toBe(403);
    expect(checkReleaseSource).not.toHaveBeenCalled();
  });
});

/**
 * The import's encryption-key gate. What matters on a refusal is not the status
 * code but the absence of work: each tenant recover creates a namespace, volume
 * and quota first, so not one may be started.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DrEncryptionKeyPreflight } from '@insula/api-contracts';

const { preflight, metas } = vi.hoisted(() => ({ preflight: vi.fn(), metas: new Map<string, unknown>() }));
vi.mock('./bundle-key-preflight.js', () => ({ runBundleKeyPreflight: preflight }));
vi.mock('../backup-restore/shared.js', () => ({
  resolveDirectStoreForBundle: async () => ({
    listBundleIds: async () => [...metas.keys()],
    open: async (id: string) => ({ id }),
    getMeta: async (h: { id: string }) => metas.get(h.id),
  }),
}));

const { importMigrationTenants } = await import('./service.js');

const check = (verdict: DrEncryptionKeyPreflight['verdict']): DrEncryptionKeyPreflight => ({
  verdict, probed: 1, ok: 0, failed: verdict === 'mismatch' ? 1 : 0, summary: 'why', remedy: 'what to do',
  probes: [{ source: 'bundle_repository', ref: 't-new', label: 'New', verdict: verdict === 'mismatch' ? 'wrong_key' : 'ok' }],
});

function makeApp() {
  const inject = vi.fn(async () => ({ statusCode: 200, body: JSON.stringify({ data: { status: 'done', recreated: true } }) }));
  const app = {
    inject,
    db: { select: () => ({ from: () => ({ where: async () => [{ id: 't-here' }] }) }) },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  return { app, inject };
}
const run = (app: FastifyInstance, dryRun: boolean) =>
  importMigrationTenants(app, { targetConfigId: 'cfg-a', scope: 'all', dryRun }, 'Bearer x');

describe('migration import — encryption-key gate', () => {
  beforeEach(() => {
    preflight.mockReset();
    metas.clear();
    metas.set('b-1', { tenantId: 't-new', tenant: { name: 'New' }, capturedAt: '2026-01-01T00:00:00Z', components: { files: { sizeBytes: 1 } }, repoLayout: 'per-tenant' });
    metas.set('b-2', { tenantId: 't-here', tenant: { name: 'Here' }, capturedAt: '2026-01-01T00:00:00Z', components: {} });
  });

  it('★ refuses a wrong key before a single tenant is started', async () => {
    preflight.mockResolvedValue(check('mismatch'));
    const { app, inject } = makeApp();
    await expect(run(app, false)).rejects.toMatchObject({
      code: 'MIGRATION_ENCRYPTION_KEY_MISMATCH', status: 409, details: { tenant_ids: ['t-new'] },
    });
    expect(inject).not.toHaveBeenCalled();
  });

  it('reports a wrong key on a preview instead of refusing it', async () => {
    preflight.mockResolvedValue(check('mismatch'));
    const { app, inject } = makeApp();
    const r = await run(app, true);
    expect(r.encryptionKey.verdict).toBe('mismatch');
    expect(r.results).toHaveLength(2);
    expect(inject).not.toHaveBeenCalled();
  });

  it.each(['ok', 'unverified'] as const)('imports on "%s"', async (verdict) => {
    preflight.mockResolvedValue(check(verdict));
    const { app, inject } = makeApp();
    const r = await run(app, false);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(r.encryptionKey.verdict).toBe(verdict);
  });

  it('checks only the tenants it would import, with their bundle\'s layout', async () => {
    preflight.mockResolvedValue(check('ok'));
    await run(makeApp().app, true);
    expect(preflight.mock.calls[0]?.[2]).toEqual([
      { tenantId: 't-new', tenantName: 'New', bundleId: 'b-1', components: ['files'], repoLayout: 'per-tenant' },
    ]);
  });
});

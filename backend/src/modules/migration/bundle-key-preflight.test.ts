import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { DrEncryptionProbe, DrEncryptionProbeVerdict } from '@insula/api-contracts';
import { candidateRepoUris, decideBundleKeyGate, probeBundleKey, type BundleToCheck } from './bundle-key-preflight.js';
import {
  __resetResticSpawnForTest, __setResticSpawnForTest, deriveResticPassword, isResticWrongPasswordError,
  type BackupTarget, type ResticChildLike,
} from '../tenant-bundles/restic-driver.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY_SOURCE = 'a'.repeat(64);
const KEY_OTHER = 'b'.repeat(64);

const bundle = (over: Partial<BundleToCheck> = {}): BundleToCheck => ({
  tenantId: TENANT, tenantName: 'Acme', bundleId: 'bkp-1', components: ['files', 'config'], ...over,
});
const probe = (label: string, verdict: DrEncryptionProbeVerdict): DrEncryptionProbe => ({
  source: 'bundle_repository', ref: label, label, verdict,
});

describe('candidateRepoUris', () => {
  const target: BackupTarget = { kind: 'hostpath', hostPath: '/b' };
  it('opens only the repository meta.json names', () => {
    expect(candidateRepoUris(target, bundle({ repoLayout: 'per-tenant' }))).toEqual([`/b/restic/${TENANT}`]);
    expect(candidateRepoUris(target, bundle({ repoLayout: 'per-component', components: ['mailboxes'] })))
      .toEqual([`/b/restic-mailboxes/${TENANT}`]);
  });
  it('tries both layouts for a bundle that names none', () => {
    expect(candidateRepoUris(target, bundle())).toEqual([`/b/restic/${TENANT}`, `/b/restic-files/${TENANT}`]);
  });
  it('has nothing to open for a bundle without restic data', () => {
    expect(candidateRepoUris(target, bundle({ components: ['config', 'secrets'] }))).toEqual([]);
  });
});

describe('decideBundleKeyGate', () => {
  it('is ok only when every bundle opened', () => {
    expect(decideBundleKeyGate([probe('A', 'ok'), probe('B', 'ok')])).toMatchObject({ verdict: 'ok', ok: 2, failed: 0 });
  });
  it('is a mismatch as soon as one bundle has another key, and names the tenant', () => {
    const r = decideBundleKeyGate([probe('A', 'ok'), probe('B', 'wrong_key'), probe('C', 'absent')]);
    expect(r).toMatchObject({ verdict: 'mismatch', probed: 2, ok: 1, failed: 1 });
    expect(r.summary).toContain('1 of 3');
    expect(r.summary).toContain('B');
    expect(r.remedy).toContain('Leave these tenants out');
  });
  it('does not advise leaving tenants out when that would leave none', () => {
    const r = decideBundleKeyGate([probe('A', 'wrong_key')]);
    expect(r.remedy).toMatch(/^Bootstrap this cluster/);
  });
  it('★ never calls an unchecked bundle verified', () => {
    const r = decideBundleKeyGate([probe('A', 'ok'), probe('B', 'absent')]);
    expect(r.verdict).toBe('unverified');
    expect(r.summary).toContain('B');
    expect(decideBundleKeyGate([]).verdict).toBe('unverified');
  });
  it('keeps a long list of tenants short', () => {
    const r = decideBundleKeyGate(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n) => probe(n, 'wrong_key')));
    expect(r.summary).toContain('A, B, C, D, E and 2 more');
  });
});

describe('isResticWrongPasswordError', () => {
  it('knows restic\'s exit code and its message, and nothing else', () => {
    expect(isResticWrongPasswordError(new Error('restic snapshots exited 12: Fatal: …'))).toBe(true);
    expect(isResticWrongPasswordError(new Error('restic snapshots exited 1: Fatal: wrong password or no key found'))).toBe(true);
    expect(isResticWrongPasswordError(new Error('restic snapshots exited 10: Fatal: repository does not exist'))).toBe(false);
    expect(isResticWrongPasswordError(new Error('restic snapshots exited 1: dial tcp: connection refused'))).toBe(false);
  });
});

describe('probeBundleKey when restic does not finish', () => {
  afterEach(() => __resetResticSpawnForTest());
  const target: BackupTarget = { kind: 'hostpath', hostPath: '/b' };
  const log = { warn: vi.fn() };

  /** A restic that never exits by itself; `kill` ends it without an exit code. */
  const stuck = (killItself: boolean) => {
    const kill = vi.fn();
    __setResticSpawnForTest(() => {
      const ends: Array<(code: number | null) => void> = [];
      kill.mockImplementation(() => ends.forEach((cb) => cb(null)));
      if (killItself) setTimeout(() => ends.forEach((cb) => cb(null)), 5);
      return {
        stdout: Readable.from([]), stderr: Readable.from([]),
        stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
        on: (_e: string, cb: (code: number | null) => void) => ends.push(cb),
        kill,
      } as unknown as ResticChildLike;
    });
    return kill;
  };

  it('★ stops a restic that hangs, and does not call the key verified', async () => {
    const kill = stuck(false);
    await expect(probeBundleKey(target, bundle({ repoLayout: 'per-tenant' }), KEY_SOURCE, log, 20)).resolves.toBe('absent');
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  });
  it('★ does not take a restic killed from outside for a success', async () => {
    stuck(true);
    await expect(probeBundleKey(target, bundle({ repoLayout: 'per-tenant' }), KEY_SOURCE, log, 5_000)).resolves.toBe('absent');
  });
});

const hasRestic = (() => {
  try { execFileSync('restic', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

describe.skipIf(!hasRestic)('probeBundleKey against real restic repositories', () => {
  let root: string;
  let target: BackupTarget;
  const log = { warn: vi.fn() };
  const makeRepo = (path: string, keyHex: string): void => {
    const env = {
      ...process.env, RESTIC_PASSWORD: deriveResticPassword(keyHex, TENANT), RESTIC_CACHE_DIR: join(root, 'cache'),
    };
    execFileSync('restic', ['-r', path, 'init'], { env, stdio: 'ignore' });
    execFileSync('restic', ['-r', path, 'backup', '--tag', 'bundle-id=bkp-1', join(root, 'f')], { env, stdio: 'ignore' });
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'bundle-key-'));
    writeFileSync(join(root, 'f'), 'hello');
    target = { kind: 'hostpath', hostPath: root };
    makeRepo(join(root, 'restic-files', TENANT), KEY_SOURCE);
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('★ tells the source\'s key from another one', async () => {
    const b = bundle({ repoLayout: 'per-component' });
    await expect(probeBundleKey(target, b, KEY_SOURCE, log)).resolves.toBe('ok');
    await expect(probeBundleKey(target, b, KEY_OTHER, log)).resolves.toBe('wrong_key');
  }, 60_000);

  it('goes on to the older layout when there is no per-tenant repository', async () => {
    await expect(probeBundleKey(target, bundle(), KEY_SOURCE, log)).resolves.toBe('ok');
    await expect(probeBundleKey(target, bundle(), KEY_OTHER, log)).resolves.toBe('wrong_key');
  }, 60_000);

  it('a missing repository says nothing about the key', async () => {
    await expect(probeBundleKey(target, bundle({ repoLayout: 'per-tenant' }), KEY_OTHER, log)).resolves.toBe('absent');
  }, 60_000);
});

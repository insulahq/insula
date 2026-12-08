import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { pollAvailableVersion, type PollDeps } from './poll.js';
import { SETTING_KEYS, type GithubRelease } from './types.js';

// Real EC keypair so the orchestrator exercises the REAL verify path, not a stub.
let priv: KeyObject;
let pubPem: string;
let wrongPriv: KeyObject;

beforeAll(() => {
  const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  priv = kp.privateKey;
  pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  wrongPriv = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
});

function signB64(blob: Buffer, key: KeyObject): string {
  return cryptoSign('sha256', blob, key).toString('base64');
}

interface Harness {
  deps: PollDeps;
  settings: Map<string, string>;
  logs: Array<{ level: string; msg: string }>;
}

interface BuildOpts {
  releases?: readonly GithubRelease[] | null;
  manifestBytes?: Buffer | null;
  sigBytes?: Buffer | null;
  includePrereleases?: boolean;
  /** override fetchAsset entirely (for download-failure simulation) */
  fetchAsset?: (url: string) => Promise<Buffer | null>;
}

function manifestFor(version: string): Buffer {
  return Buffer.from(JSON.stringify({ version, images: { backend: `ghcr.io/x/backend:${version}` } }) + '\n');
}

function releaseWithSignedManifest(tag: string, key: KeyObject): { release: GithubRelease; manifest: Buffer; sig: Buffer } {
  const version = tag.replace(/^v/, '');
  const manifest = manifestFor(version);
  const sig = Buffer.from(signB64(manifest, key));
  const release: GithubRelease = {
    tagName: tag,
    draft: false,
    prerelease: false,
    assets: [
      { name: 'release-manifest.json', url: `https://x/${tag}/release-manifest.json` },
      { name: 'release-manifest.json.sig', url: `https://x/${tag}/release-manifest.json.sig` },
      { name: 'platform-ops-linux-amd64', url: `https://x/${tag}/bin` },
    ],
  };
  return { release, manifest, sig };
}

function build(opts: BuildOpts): Harness {
  const settings = new Map<string, string>();
  if (opts.includePrereleases) settings.set(SETTING_KEYS.includePrereleases, 'true');
  const logs: Array<{ level: string; msg: string }> = [];
  const deps: PollDeps = {
    getSetting: async (k) => settings.get(k) ?? null,
    setSetting: async (k, v) => { settings.set(k, v); },
    fetchReleases: async () => opts.releases ?? null,
    fetchAsset:
      opts.fetchAsset ??
      (async (url) => (url.endsWith('.sig') ? opts.sigBytes ?? null : opts.manifestBytes ?? null)),
    publicKeyPem: pubPem,
    now: () => new Date('2026-06-03T07:00:00.000Z'),
    log: (level, msg) => logs.push({ level, msg }),
  };
  return { deps, settings, logs };
}

describe('pollAvailableVersion — happy path', () => {
  it('verifies a signed release and persists available_version + metadata', async () => {
    const { release, manifest, sig } = releaseWithSignedManifest('v2026.6.5', priv);
    const h = build({ releases: [release], manifestBytes: manifest, sigBytes: sig });

    const res = await pollAvailableVersion(h.deps);

    expect(res.status).toBe('verified');
    expect(res.availableVersion).toBe('2026.6.5');
    expect(h.settings.get(SETTING_KEYS.availableVersion)).toBe('2026.6.5');
    expect(h.settings.get(SETTING_KEYS.availableSource)).toBe('verified-release');
    expect(h.settings.get(SETTING_KEYS.availableVerifiedAt)).toBe('2026-06-03T07:00:00.000Z');
    expect(h.settings.get(SETTING_KEYS.availableVerifyStatus)).toBe('verified');
    // W13: the BREAKING flag is persisted (default 'false' when the manifest omits it).
    expect(h.settings.get(SETTING_KEYS.availableBreaking)).toBe('false');
    expect(h.settings.get(SETTING_KEYS.lastUpdateCheck)).toBe('2026-06-03T07:00:00.000Z');
  });

  it('selects the newest stable across several releases', async () => {
    const a = releaseWithSignedManifest('v2026.6.4', priv);
    const b = releaseWithSignedManifest('v2026.6.6', priv);
    const h = build({
      releases: [a.release, b.release],
      fetchAsset: async (url) => {
        if (url.includes('v2026.6.6')) return url.endsWith('.sig') ? b.sig : b.manifest;
        return url.endsWith('.sig') ? a.sig : a.manifest;
      },
    });
    const res = await pollAvailableVersion(h.deps);
    expect(res.availableVersion).toBe('2026.6.6');
  });
});

describe('pollAvailableVersion — fail-closed paths (available_version never written)', () => {
  it('refuses an unsigned release (no manifest assets)', async () => {
    const release: GithubRelease = {
      tagName: 'v2026.6.5', draft: false, prerelease: false,
      assets: [{ name: 'platform-ops-linux-amd64', url: 'https://x/bin' }],
    };
    const h = build({ releases: [release] });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('unsigned');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
    expect(h.settings.get(SETTING_KEYS.availableVerifyStatus)).toBe('unsigned');
  });

  it('refuses a release whose signature does not verify (wrong key)', async () => {
    const { release, manifest } = releaseWithSignedManifest('v2026.6.5', priv);
    const badSig = Buffer.from(signB64(manifest, wrongPriv));
    const h = build({ releases: [release], manifestBytes: manifest, sigBytes: badSig });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('verify-failed');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
    expect(h.settings.get(SETTING_KEYS.availableVerifyStatus)).toBe('verify-failed');
  });

  it('refuses when the signed manifest version != the release tag (replay guard)', async () => {
    // Validly sign a manifest for 2026.6.5 but attach it to a v2026.9.9 release.
    const realManifest = manifestFor('2026.6.5');
    const realSig = Buffer.from(signB64(realManifest, priv));
    const release: GithubRelease = {
      tagName: 'v2026.9.9', draft: false, prerelease: false,
      assets: [
        { name: 'release-manifest.json', url: 'https://x/m' },
        { name: 'release-manifest.json.sig', url: 'https://x/m.sig' },
      ],
    };
    const h = build({ releases: [release], manifestBytes: realManifest, sigBytes: realSig });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('invalid-manifest');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
  });

  it('refuses a manifest that is signed but not valid JSON', async () => {
    const junk = Buffer.from('{not json');
    const sig = Buffer.from(signB64(junk, priv));
    const release: GithubRelease = {
      tagName: 'v2026.6.5', draft: false, prerelease: false,
      assets: [
        { name: 'release-manifest.json', url: 'https://x/m' },
        { name: 'release-manifest.json.sig', url: 'https://x/m.sig' },
      ],
    };
    const h = build({ releases: [release], manifestBytes: junk, sigBytes: sig });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('invalid-manifest');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
  });

  it('preserves last-known available_version on a previously-verified value when a newer release is unsigned', async () => {
    const release: GithubRelease = {
      tagName: 'v2026.9.9', draft: false, prerelease: false,
      assets: [{ name: 'platform-ops-linux-amd64', url: 'https://x/bin' }],
    };
    const h = build({ releases: [release] });
    h.settings.set(SETTING_KEYS.availableVersion, '2026.6.5'); // prior verified value
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('unsigned');
    expect(h.settings.get(SETTING_KEYS.availableVersion)).toBe('2026.6.5'); // untouched
  });
});

describe('pollAvailableVersion — connectivity + empty', () => {
  it('reports unreachable and only bumps last_update_check when GitHub is down', async () => {
    const h = build({ releases: null });
    h.settings.set(SETTING_KEYS.availableVersion, '2026.6.5');
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('unreachable');
    expect(h.settings.get(SETTING_KEYS.availableVersion)).toBe('2026.6.5');
    expect(h.settings.get(SETTING_KEYS.lastUpdateCheck)).toBe('2026-06-03T07:00:00.000Z');
  });

  it('reports no-releases for an empty repo', async () => {
    const h = build({ releases: [] });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('no-releases');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
  });

  it('reports unreachable when the manifest asset download fails', async () => {
    const { release } = releaseWithSignedManifest('v2026.6.5', priv);
    const h = build({ releases: [release], fetchAsset: async () => null });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('unreachable');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
  });

  it('preserves a prior verified status when the asset download fails (transient blip)', async () => {
    const { release } = releaseWithSignedManifest('v2026.6.5', priv);
    const h = build({ releases: [release], fetchAsset: async () => null });
    h.settings.set(SETTING_KEYS.availableVersion, '2026.6.4');
    h.settings.set(SETTING_KEYS.availableVerifyStatus, 'verified');
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('unreachable');
    // Status NOT regressed by a flaky network — both prior values intact.
    expect(h.settings.get(SETTING_KEYS.availableVerifyStatus)).toBe('verified');
    expect(h.settings.get(SETTING_KEYS.availableVersion)).toBe('2026.6.4');
    expect(h.settings.get(SETTING_KEYS.lastUpdateCheck)).toBe('2026-06-03T07:00:00.000Z');
  });

  it('honours auto_update_include_prereleases when selecting', async () => {
    const stable = releaseWithSignedManifest('v2026.6.5', priv);
    const pre = releaseWithSignedManifest('v2026.7.0-rc.1', priv);
    const preRel: GithubRelease = { ...pre.release, prerelease: true };
    const h = build({
      releases: [stable.release, preRel],
      includePrereleases: true,
      fetchAsset: async (url) => {
        if (url.includes('v2026.7.0-rc.1')) return url.endsWith('.sig') ? pre.sig : pre.manifest;
        return url.endsWith('.sig') ? stable.sig : stable.manifest;
      },
    });
    const res = await pollAvailableVersion(h.deps);
    expect(res.availableVersion).toBe('2026.7.0-rc.1');
  });
});

describe('pollAvailableVersion — release contents (ADR-064 §6)', () => {
  const contents = {
    hostMigrations: [{ key: '2026.10.7/0001-firewall-conf-own-directory.sh', phase: 'before-services', description: 'Moves the firewall config.' }],
    migrations: { sql: ['0154_platform_upgrade_runs.sql'], platform: ['0009_seed_wildcard_dns01_issuers'] },
  };
  const signed = (body: Record<string, unknown>) => {
    const manifest = Buffer.from(JSON.stringify({ version: '2026.6.5', ...body }));
    return { manifest, sig: Buffer.from(signB64(manifest, priv)) };
  };
  const release = () => releaseWithSignedManifest('v2026.6.5', priv).release;

  it('carries the release\'s k3s pin; a malformed one is dropped, the rest kept', async () => {
    for (const [k3s, want] of [['v1.36.5+k3s1', 'v1.36.5+k3s1'], ['1.36.5; rm', null]] as const) {
      const { manifest, sig } = signed({ ...contents, kubernetes: { k3s } });
      const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
      await pollAvailableVersion(h.deps);
      const stored = JSON.parse(h.settings.get(SETTING_KEYS.availableContents) ?? 'null');
      expect(stored.k3sVersion).toBe(want);
      expect(stored.hostMigrations).toEqual(contents.hostMigrations);
    }
  });

  it('stores what the release brings, once verified', async () => {
    const { manifest, sig } = signed(contents);
    const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
    await pollAvailableVersion(h.deps);
    expect(JSON.parse(h.settings.get(SETTING_KEYS.availableContents) ?? 'null')).toEqual({ ...contents, k3sVersion: null });
  });

  it('an older manifest without contents stores none (not stale contents of another release)', async () => {
    const { manifest, sig } = signed({});
    const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
    h.settings.set(SETTING_KEYS.availableContents, JSON.stringify(contents));
    await pollAvailableVersion(h.deps);
    expect(h.settings.get(SETTING_KEYS.availableContents)).toBe('');
  });

  it('a malformed entry is dropped, not rendered — and only that entry, even when signed', async () => {
    const { manifest, sig } = signed({
      ...contents,
      hostMigrations: [...contents.hostMigrations, { key: '../../etc/passwd', phase: 'before-services', description: 'escape attempt here' }],
    });
    const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
    await pollAvailableVersion(h.deps);
    expect(JSON.parse(h.settings.get(SETTING_KEYS.availableContents) ?? 'null')).toEqual({ ...contents, k3sVersion: null });
    expect(h.settings.get(SETTING_KEYS.availableVersion)).toBe('2026.6.5');
    expect(h.logs.some((l) => /dropped 1 malformed/.test(l.msg))).toBe(true);
  });

  describe('what an upgrade restarts, per earlier version (workloadChanges)', () => {
    const mail = { kind: 'Deployment', namespace: 'mail', name: 'stalwart-mail', change: 'restart' };
    const db = { kind: 'Cluster', namespace: 'platform', name: 'system-db', change: 'restart' };
    const stored = (h: ReturnType<typeof build>) => JSON.parse(h.settings.get(SETTING_KEYS.availableContents) ?? 'null');

    it('keeps the table, version by version', async () => {
      const table = { '2026.6.4': [mail, db], '2026.6.4-rc.2': [mail], '2026.6.3': [] };
      const { manifest, sig } = signed({ ...contents, workloadChanges: table });
      const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
      await pollAvailableVersion(h.deps);
      expect(stored(h).workloadChanges).toEqual(table);
    });

    it('drops a key that is not a release version with its entries, and a malformed entry alone', async () => {
      const { manifest, sig } = signed({
        ...contents,
        workloadChanges: {
          '2026.6.4': [mail, { kind: 'Deployment', namespace: 'mail', name: 'Bad Name; rm', change: 'restart' }, { ...db, change: 'explode' }],
          'latest': [db],
          '2026.6.3': 'not a list',
        },
      });
      const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
      await pollAvailableVersion(h.deps);
      expect(stored(h).workloadChanges).toEqual({ '2026.6.4': [mail] });
      expect(h.logs.some((l) => /dropped 4 malformed/.test(l.msg))).toBe(true);
    });

    it('a manifest from before the table stores no table — unknown, not "nothing restarts"', async () => {
      const { manifest, sig } = signed(contents);
      const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
      await pollAvailableVersion(h.deps);
      expect(stored(h)).not.toHaveProperty('workloadChanges');
    });
  });
});

describe('pollAvailableVersion — release pins (R49 P2)', () => {
  const signed = (body: Record<string, unknown>) => {
    const manifest = Buffer.from(JSON.stringify({ version: '2026.6.5', ...body }));
    return { manifest, sig: Buffer.from(signB64(manifest, priv)) };
  };
  const release = () => releaseWithSignedManifest('v2026.6.5', priv).release;

  it('verifies a release that names its commit and file hashes', async () => {
    const { manifest, sig } = signed({ commit: '0123456789abcdef0123456789abcdef01234567', assets: { 'insula-linux-amd64': { sha256: 'a'.repeat(64) } } });
    const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
    expect((await pollAvailableVersion(h.deps)).status).toBe('verified');
    expect(h.settings.get(SETTING_KEYS.availableVersion)).toBe('2026.6.5');
  });

  it('refuses a signed manifest whose pins are malformed, and records nothing of it', async () => {
    const { manifest, sig } = signed({ commit: 'v2026.6.5' });
    const h = build({ releases: [release()], manifestBytes: manifest, sigBytes: sig });
    const res = await pollAvailableVersion(h.deps);
    expect(res.status).toBe('invalid-manifest');
    expect(res.reason).toContain('commit');
    expect(h.settings.has(SETTING_KEYS.availableVersion)).toBe(false);
  });
});

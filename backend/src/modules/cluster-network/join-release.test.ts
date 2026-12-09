import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { ReleaseSource } from '@insula/api-contracts';
import type { ReleaseSourceClient } from '../release-source/client.js';
import type { ReleasePins } from '../release-source/pins.js';
import { planJoinDownloads, readJoinReleasePins } from './join-release.js';
import type { JoinRelease } from './join-script.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const signed = (b: Buffer, key = privateKey) => Buffer.from(`${sign('sha256', b, key).toString('base64')}\n`);

const MIRROR = 'https://releases.example.test/insula';
const IMAGE_SCRIPT = { url: 'https://raw.githubusercontent.com/insulahq/insula/v2026.12.6/scripts/join-node.sh', sha256: 'c'.repeat(64) };
const RELEASE: JoinRelease = { version: '2026.12.6', tag: '2026.12.6', repo: 'insulahq/insula', base: null };
const FULL_PINS: ReleasePins = {
  commit: null,
  assets: { 'insula-linux-amd64': 'a'.repeat(64), 'insula-linux-arm64': 'b'.repeat(64), 'join-node.sh': 'c'.repeat(64) },
};

/** A client serving `files[name]` for tag v2026.12.6; records what was fetched. */
function client(source: ReleaseSource, files: Record<string, Buffer | null>) {
  const fetched: string[] = [];
  const c: ReleaseSourceClient = {
    source,
    listReleases: async () => [],
    assetUrl: (tag, name) => (source.driver === 'http' ? `${source.base}/${tag}/${name}` : `https://github.com/${source.repo}/releases/download/${tag}/${name}`),
    isAllowedUrl: () => true,
    fetchAsset: async (url, _opts, why) => {
      fetched.push(url);
      const body = files[url.split('/').pop() ?? ''] ?? null;
      if (!body) why?.('HTTP 404');
      return body;
    },
    releaseNotes: async () => ({ notes: null, source: 'none', url: null }),
    latestStable: async () => ({ version: null, source: 'none' }),
  };
  return { c, fetched };
}

function release(manifest: Record<string, unknown>, sigKey = privateKey) {
  const body = Buffer.from(JSON.stringify(manifest));
  return { 'release-manifest.json': body, 'release-manifest.json.sig': signed(body, sigKey) };
}

const GITHUB: ReleaseSource = { driver: 'github', repo: 'insulahq/insula' };
const HTTP: ReleaseSource = { driver: 'http', base: MIRROR };

describe('readJoinReleasePins', () => {
  it('reads the pins of the release the cluster runs, through its source', async () => {
    const assets = { 'insula-linux-amd64': { sha256: 'a'.repeat(64) } };
    const { c, fetched } = client(HTTP, release({ version: '2026.12.6', assets }));
    const pins = await readJoinReleasePins(c, RELEASE, PEM);
    expect(pins.assets).toEqual({ 'insula-linux-amd64': 'a'.repeat(64) });
    expect(fetched).toEqual([`${MIRROR}/v2026.12.6/release-manifest.json`, `${MIRROR}/v2026.12.6/release-manifest.json.sig`]);
  });

  it('maps a DEV build stamp to its release, as the download does', async () => {
    const { c } = client(GITHUB, release({ version: '2026.12.6' }));
    const pins = await readJoinReleasePins(c, { ...RELEASE, version: '2026.12.6-d847808' }, PEM);
    expect(pins.assets).toEqual({});
  });

  it.each([
    ['signed by another key', release({ version: '2026.12.6' }, other.privateKey), 'signature did not verify'],
    ['of another release', release({ version: '2026.12.5' }), 'is for "2026.12.5", not 2026.12.6'],
    ['with malformed pins', release({ version: '2026.12.6', commit: 'main' }), 'pins are malformed'],
    ['missing', { 'release-manifest.json': null }, 'release-manifest.json: HTTP 404'],
  ])('refuses a manifest %s with an operator error, rendering nothing', async (_label, files, reason) => {
    const { c } = client(GITHUB, files);
    const err = await readJoinReleasePins(c, RELEASE, PEM).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'JOIN_RELEASE_UNVERIFIED', status: 503 });
    expect((err as Error).message).toContain(reason);
    expect((err as Error).message).toContain('github.com/insulahq/insula');
  });
});

describe('planJoinDownloads', () => {
  it('GitHub: the image\'s script by its commit or tag, and the CLI hashes', () => {
    const plan = planJoinDownloads(client(GITHUB, {}).c, RELEASE, IMAGE_SCRIPT, FULL_PINS);
    expect(plan).toEqual({ joinScript: IMAGE_SCRIPT, cliSha256: { amd64: 'a'.repeat(64), arm64: 'b'.repeat(64) } });
  });

  it('a release that names no files: as before, on the signature alone', () => {
    expect(planJoinDownloads(client(GITHUB, {}).c, RELEASE, IMAGE_SCRIPT, { commit: null, assets: {} }).cliSha256).toBeNull();
  });

  it('a mirror: the release\'s published copy, when it is this cluster\'s copy', () => {
    const plan = planJoinDownloads(client(HTTP, {}).c, { ...RELEASE, base: MIRROR }, IMAGE_SCRIPT, FULL_PINS);
    expect(plan.joinScript).toEqual({ url: `${MIRROR}/v2026.12.6/join-node.sh`, sha256: IMAGE_SCRIPT.sha256 });
  });

  it.each([
    ['another copy (a DEV build whose script changed)', { ...FULL_PINS.assets, 'join-node.sh': 'd'.repeat(64) }, 'not this cluster\'s copy'],
    ['none (a release from before the mirror)', { 'insula-linux-amd64': 'a'.repeat(64), 'insula-linux-arm64': 'b'.repeat(64) }, 'publishes none'],
    ['none, and no files at all', {}, 'publishes none'],
  ])('a mirror whose release publishes %s: refused with what to do', (_label, assets, reason) => {
    const err = (() => {
      try {
        planJoinDownloads(client(HTTP, {}).c, { ...RELEASE, base: MIRROR }, IMAGE_SCRIPT, { commit: null, assets });
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(err).toMatchObject({ code: 'JOIN_SCRIPT_NOT_ON_SOURCE' });
    expect((err as Error).message).toContain(reason);
  });

  it('refuses a release that names files but no CLI for an architecture', () => {
    const assets = { 'insula-linux-amd64': 'a'.repeat(64), 'join-node.sh': 'c'.repeat(64) };
    expect(() => planJoinDownloads(client(GITHUB, {}).c, RELEASE, IMAGE_SCRIPT, { commit: null, assets })).toThrow(/no insula CLI for arm64/);
  });
});

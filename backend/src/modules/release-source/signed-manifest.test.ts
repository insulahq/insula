import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { ReleaseSourceClient } from './client.js';
import { fetchSignedReleasePins } from './signed-manifest.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const DIGEST = `sha256:${'d'.repeat(64)}`;
const ARTIFACTS = { 'platform-manifests': { repository: 'ghcr.io/insulahq/insula/platform-manifests', digest: DIGEST } };

function release(manifest: Record<string, unknown>, key = privateKey): Record<string, Buffer> {
  const body = Buffer.from(JSON.stringify(manifest));
  return { 'release-manifest.json': body, 'release-manifest.json.sig': Buffer.from(`${sign('sha256', body, key).toString('base64')}\n`) };
}

function client(files: Record<string, Buffer>, opts: { throws?: boolean } = {}): { c: ReleaseSourceClient; fetched: string[] } {
  const fetched: string[] = [];
  const c = {
    source: { driver: 'http', base: 'https://releases.example.test' },
    assetUrl: (tag: string, name: string) => `https://releases.example.test/${tag}/${name}`,
    fetchAsset: async (url: string, _o: unknown, why?: (r: string) => void) => {
      fetched.push(url);
      if (opts.throws) throw new Error('socket hang up\nstack');
      const body = files[url.split('/').pop() ?? ''];
      if (!body) why?.('HTTP 404');
      return body ?? null;
    },
  } as unknown as ReleaseSourceClient;
  return { c, fetched };
}

describe('fetchSignedReleasePins', () => {
  it('reads the verified pins of the release, under its tag', async () => {
    const { c, fetched } = client(release({ version: '2026.12.6', artifacts: ARTIFACTS }));
    const r = await fetchSignedReleasePins(c, '2026.12.6', PEM);
    expect(r).toEqual({ ok: true, pins: { commit: null, assets: {}, manifests: { repository: 'ghcr.io/insulahq/insula/platform-manifests', digest: DIGEST } } });
    expect(fetched.sort()).toEqual([
      'https://releases.example.test/v2026.12.6/release-manifest.json',
      'https://releases.example.test/v2026.12.6/release-manifest.json.sig',
    ]);
  });

  it('maps a DEV build stamp to its release', async () => {
    const { c, fetched } = client(release({ version: '2026.12.6' }));
    expect((await fetchSignedReleasePins(c, 'v2026.12.6-abc1234', PEM)).ok).toBe(true);
    expect(fetched[0]).toContain('/v2026.12.6/');
  });

  it.each([
    ['a missing manifest', client({}).c, /release-manifest\.json: HTTP 404/],
    ['a fetch that throws', client({}, { throws: true }).c, /socket hang up$/],
    ['another key', client(release({ version: '2026.12.6' }, other.privateKey)).c, /did not verify/],
    ['another release', client(release({ version: '2026.12.5' })).c, /is for "2026\.12\.5", not 2026\.12\.6/],
    ['a malformed artifact', client(release({ version: '2026.12.6', artifacts: { 'platform-manifests': { repository: 'x', digest: DIGEST } } })).c, /pins are malformed/],
  ])('says where and why for %s, never throwing', async (_l, c, why) => {
    const r = await fetchSignedReleasePins(c, '2026.12.6', PEM);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.where).toBe('https://releases.example.test');
      expect(r.reason).toMatch(why);
    }
  });
});

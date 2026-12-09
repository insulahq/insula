import { describe, expect, it } from 'vitest';
import { createReleaseSourceClient, parseReleaseIndex } from './client.js';
import { fakeFetch, json, redirectTo, text } from '../../test-helpers/fake-fetch.js';

const BASE = 'https://releases.example.test/insula';
const limits = { maxBytes: 1024, timeoutMs: 5_000 };

function httpClient(routes: Parameters<typeof fakeFetch>[0], token?: string) {
  const f = fakeFetch(routes);
  const client = createReleaseSourceClient(
    { driver: 'http', base: BASE },
    { userAgent: 'test', githubToken: token, fetchImpl: f.fetch },
  );
  return { client, calls: f.calls };
}

function githubClient(routes: Parameters<typeof fakeFetch>[0], token?: string) {
  const f = fakeFetch(routes);
  const client = createReleaseSourceClient(
    { driver: 'github', repo: 'insulahq/insula' },
    { userAgent: 'test', githubToken: token, fetchImpl: f.fetch },
  );
  return { client, calls: f.calls };
}

describe('parseReleaseIndex', () => {
  it('reads tags and the prerelease flag', () => {
    expect(parseReleaseIndex(JSON.stringify({ releases: [
      { tag: 'v2026.12.5', prerelease: false },
      { tag: 'v2026.12.6-rc.1' },
    ] }))).toEqual([
      { tag: 'v2026.12.5', prerelease: false },
      // A tag with a prerelease part is a prerelease whatever the flag says.
      { tag: 'v2026.12.6-rc.1', prerelease: true },
    ]);
  });

  it('drops tags that are unfit for a URL path instead of guessing', () => {
    expect(parseReleaseIndex(JSON.stringify({ releases: [
      { tag: '../../etc' }, { tag: 'v1.2.3/../x' }, { tag: 2026 }, { tag: 'latest' }, { tag: 'v1.2.3' },
    ] }))).toEqual([{ tag: 'v1.2.3', prerelease: false }]);
  });

  it.each(['not json', '[]', '{}', '{"releases":{}}', 'null'])('rejects %s', (raw) => {
    expect(parseReleaseIndex(raw)).toBeNull();
  });
});

describe('http driver', () => {
  it('lists releases from index.json with the signed-manifest assets', async () => {
    const { client } = httpClient({
      [`${BASE}/index.json`]: json({ releases: [{ tag: 'v2026.12.5', prerelease: false }] }),
    });
    expect(await client.listReleases()).toEqual([{
      tagName: 'v2026.12.5',
      draft: false,
      prerelease: false,
      assets: [
        { name: 'release-manifest.json', url: `${BASE}/v2026.12.5/release-manifest.json` },
        { name: 'release-manifest.json.sig', url: `${BASE}/v2026.12.5/release-manifest.json.sig` },
      ],
    }]);
  });

  it('is unreachable (null) when index.json is missing or malformed', async () => {
    expect(await httpClient({ [`${BASE}/index.json`]: text('nope', 404) }).client.listReleases()).toBeNull();
    expect(await httpClient({ [`${BASE}/index.json`]: text('{oops') }).client.listReleases()).toBeNull();
  });

  it('never sends a GitHub token to the mirror', async () => {
    const { client, calls } = httpClient({
      [`${BASE}/index.json`]: json({ releases: [] }),
      [`${BASE}/v1.2.3/insula-linux-amd64`]: text('bin'),
    }, 'ghp_secret');
    await client.listReleases();
    await client.fetchAsset(client.assetUrl('v1.2.3', 'insula-linux-amd64'), limits);
    expect(calls.every((c) => c.headers.authorization === undefined)).toBe(true);
  });

  it('refuses a redirect to another host', async () => {
    const reasons: string[] = [];
    const { client, calls } = httpClient({
      [`${BASE}/v1.2.3/insula-linux-amd64`]: redirectTo('https://elsewhere.example.test/bin'),
      'https://elsewhere.example.test/bin': text('bin'),
    });
    const got = await client.fetchAsset(client.assetUrl('v1.2.3', 'insula-linux-amd64'), limits, (r) => reasons.push(r));
    expect(got).toBeNull();
    expect(calls).toHaveLength(1);
    expect(reasons[0]).toContain('refused host');
  });

  it('follows a redirect on its own host', async () => {
    const { client } = httpClient({
      [`${BASE}/v1.2.3/insula-linux-amd64`]: redirectTo('/insula/files/bin'),
      'https://releases.example.test/insula/files/bin': text('bin'),
    });
    expect(await client.fetchAsset(client.assetUrl('v1.2.3', 'insula-linux-amd64'), limits)).toEqual(Buffer.from('bin'));
  });

  it('refuses a tag or asset name that would change the URL path', () => {
    const { client } = httpClient({});
    expect(() => client.assetUrl('../v1', 'x')).toThrow(/release tag/);
    expect(() => client.assetUrl('v1.2.3', '../index.json')).toThrow(/asset name/);
  });

  it('reads release notes from RELEASE_NOTES.md; a 404 is "none", not an error', async () => {
    const { client } = httpClient({
      [`${BASE}/v1.2.3/RELEASE_NOTES.md`]: text('## Fixed\n- things\n'),
      [`${BASE}/v1.2.4/RELEASE_NOTES.md`]: text('', 404),
      [`${BASE}/v1.2.5/RELEASE_NOTES.md`]: text('', 503),
    });
    expect(await client.releaseNotes('v1.2.3')).toEqual({
      notes: '## Fixed\n- things', source: 'release', url: `${BASE}/v1.2.3/RELEASE_NOTES.md`,
    });
    expect(await client.releaseNotes('v1.2.4')).toEqual({ notes: null, source: 'none', url: null });
    expect(await client.releaseNotes('v1.2.5')).toEqual({ notes: null, source: 'unreachable', url: null });
  });

  it('latestStable picks the newest stable tag, numerically', async () => {
    const { client } = httpClient({
      [`${BASE}/index.json`]: json({ releases: [
        { tag: 'v2026.9.30' }, { tag: 'v2026.12.5' }, { tag: 'v2026.12.6-rc.1' }, { tag: 'v2026.10.1' },
      ] }),
    });
    expect(await client.latestStable()).toEqual({ version: '2026.12.5', source: 'releases' });
  });

  it('latestStable reports none and unreachable distinctly', async () => {
    expect(await httpClient({ [`${BASE}/index.json`]: json({ releases: [{ tag: 'v1.0.0-rc.1' }] }) }).client.latestStable())
      .toEqual({ version: null, source: 'none' });
    expect(await httpClient({}).client.latestStable()).toEqual({ version: null, source: 'unreachable' });
  });
});

describe('github driver', () => {
  const API = 'https://api.github.com/repos/insulahq/insula';

  it('lists releases from the Releases API', async () => {
    const { client } = githubClient({
      [`${API}/releases?per_page=30`]: json([
        { tag_name: 'v1.2.3', draft: false, prerelease: false, assets: [{ name: 'a', browser_download_url: 'https://github.com/x' }] },
        { tag_name: '' },
      ]),
    });
    expect(await client.listReleases()).toEqual([
      { tagName: 'v1.2.3', draft: false, prerelease: false, assets: [{ name: 'a', url: 'https://github.com/x' }] },
    ]);
  });

  it('builds the github.com download URL', () => {
    expect(githubClient({}).client.assetUrl('v1.2.3', 'insula-linux-arm64'))
      .toBe('https://github.com/insulahq/insula/releases/download/v1.2.3/insula-linux-arm64');
  });

  it('follows the CDN redirect and keeps the token off it', async () => {
    const { client, calls } = githubClient({
      'https://github.com/insulahq/insula/releases/download/v1.2.3/f': redirectTo('https://release-assets.githubusercontent.com/f?sig=1'),
      'https://release-assets.githubusercontent.com/f?sig=1': text('bytes'),
    }, 'ghp_secret');
    expect(await client.fetchAsset(client.assetUrl('v1.2.3', 'f'), limits)).toEqual(Buffer.from('bytes'));
    expect(calls[0].headers.authorization).toBe('Bearer ghp_secret');
    expect(calls[1].headers.authorization).toBeUndefined();
  });

  it('refuses an asset URL off the GitHub hosts (SSRF)', async () => {
    const { client, calls } = githubClient({});
    expect(await client.fetchAsset('https://169.254.169.254/latest', limits)).toBeNull();
    expect(client.isAllowedUrl('https://evilgithub.com/x')).toBe(false);
    expect(client.isAllowedUrl('http://github.com/x')).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('latestStable falls back to tags when no release is published', async () => {
    const { client } = githubClient({
      [`${API}/releases/latest`]: json({}, 404),
      [`${API}/tags?per_page=20`]: json([{ name: 'v0.4.2' }, { name: 'v0.5.0' }, { name: 'junk' }]),
    });
    expect(await client.latestStable()).toEqual({ version: '0.5.0', source: 'tags' });
  });

  it('latestStable is unreachable on a rate limit', async () => {
    const { client } = githubClient({ [`${API}/releases/latest`]: json({}, 403) });
    expect(await client.latestStable()).toEqual({ version: null, source: 'unreachable' });
  });
});

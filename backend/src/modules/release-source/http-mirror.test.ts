/**
 * The http driver end to end against a real HTTPS server: real fetch, real TLS
 * against a private CA (trusted the way the host binary trusts the system
 * store), real cosign-format signatures. The unit tests stub fetch; this one is
 * here so redirects, streaming and verification are proven on the wire too.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { checkReleaseSource } from '../platform-updates/poller/index.js';
import { verifyCosignSignature } from '../platform-updates/poller/verify.js';
import { createReleaseSourceClient } from './client.js';

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version']);
    return true;
  } catch {
    return false;
  }
}

const sign = (blob: Buffer, key: KeyObject) => cryptoSign('sha256', blob, key).toString('base64');

describe.skipIf(!hasOpenssl())('http release source over real HTTPS', () => {
  let dir = '';
  let server: https.Server;
  let base = '';
  let publicKeyPem = '';
  let originalCAs: string[] = [];
  const files = new Map<string, Buffer | string>();
  const seen: Array<{ path: string; authorization: string | undefined }> = [];
  const binary = Buffer.alloc(3 * 1024 * 1024, 7); // big enough to stream in many chunks

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'release-mirror-test-'));
    const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=release-test-ca');
    run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=localhost');
    writeFileSync(join(dir, 'ext'), 'subjectAltName=DNS:localhost');
    run('x509', '-req', '-in', 'srv.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.crt', '-days', '1', '-extfile', 'ext');

    // Trust the private CA the way trustSystemCertificates() would.
    originalCAs = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...originalCAs, readFileSync(join(dir, 'ca.crt'), 'utf8')]);

    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const publish = (tag: string, manifest: object, opts: { tamper?: boolean } = {}) => {
      const bytes = Buffer.from(JSON.stringify(manifest));
      files.set(`/mirror/${tag}/release-manifest.json`, opts.tamper ? Buffer.from(JSON.stringify({ ...manifest, breaking: true })) : bytes);
      files.set(`/mirror/${tag}/release-manifest.json.sig`, sign(bytes, privateKey));
    };
    publish('v1.0.0', { version: '1.0.0' });
    publish('v1.1.0-rc.1', { version: '1.1.0-rc.1' });
    files.set('/mirror/index.json', JSON.stringify({ releases: [{ tag: 'v1.0.0' }, { tag: 'v1.1.0-rc.1', prerelease: true }] }));
    files.set('/mirror/v1.0.0/RELEASE_NOTES.md', '## 1.0.0\n- first\n');
    files.set('/mirror/v1.0.0/insula-linux-amd64', binary);
    files.set('/mirror/v1.0.0/insula-linux-amd64.sig', sign(binary, privateKey));
    files.set('/mirror/moved', 'unused');
    // A mirror whose index points at a tampered manifest, and one that redirects off-host.
    files.set('/tampered/index.json', JSON.stringify({ releases: [{ tag: 'v2.0.0' }] }));
    const tamperedBytes = Buffer.from(JSON.stringify({ version: '2.0.0' }));
    files.set('/tampered/v2.0.0/release-manifest.json', Buffer.from(JSON.stringify({ version: '2.0.0', breaking: true })));
    files.set('/tampered/v2.0.0/release-manifest.json.sig', sign(tamperedBytes, privateKey));

    server = https.createServer(
      { key: readFileSync(join(dir, 'srv.key')), cert: readFileSync(join(dir, 'srv.crt')) },
      (req, res) => {
        const path = req.url ?? '';
        seen.push({ path, authorization: req.headers.authorization });
        if (path === '/offhost/index.json') {
          res.writeHead(302, { location: 'https://elsewhere.example.test/index.json' }).end();
          return;
        }
        if (path === '/relative/index.json') {
          res.writeHead(301, { location: '/mirror/index.json' }).end();
          return;
        }
        const body = files.get(path);
        if (body === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end(body);
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `https://localhost:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (originalCAs.length > 0) tls.setDefaultCACertificates(originalCAs);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const check = (path: string, includePrereleases = false) => checkReleaseSource({
    source: { driver: 'http', base: `${base}${path}` },
    env: { GITHUB_TOKEN: 'ghp_must_not_leave' },
    publicKeyPem,
    includePrereleases,
  });

  it('verifies the newest stable release', async () => {
    expect(await check('/mirror')).toMatchObject({ kind: 'verified', tag: 'v1.0.0', version: '1.0.0', releasesFound: 2 });
  });

  it('includes a release candidate when prereleases are on', async () => {
    expect(await check('/mirror', true)).toMatchObject({ kind: 'verified', tag: 'v1.1.0-rc.1' });
  });

  it('follows a same-host redirect', async () => {
    // /relative/index.json redirects to /mirror/index.json, so the list is read;
    // its assets are then looked for under /relative/…, where they 404.
    const e = await check('/relative');
    expect(e).toMatchObject({ kind: 'asset-unreachable', tag: 'v1.0.0' });
    expect(e.kind === 'asset-unreachable' && e.reason).toContain('HTTP 404');
    expect(seen.some((s) => s.path === '/mirror/index.json')).toBe(true);
  });

  it('refuses a tampered manifest', async () => {
    expect(await check('/tampered')).toMatchObject({ kind: 'verify-failed', tag: 'v2.0.0' });
  });

  it('refuses a redirect to another host', async () => {
    expect(await check('/offhost')).toMatchObject({ kind: 'list-unreachable' });
  });

  it('downloads a binary that verifies, and release notes', async () => {
    const client = createReleaseSourceClient({ driver: 'http', base: `${base}/mirror` }, { userAgent: 'test', githubToken: 'ghp_must_not_leave' });
    const bin = await client.fetchAsset(client.assetUrl('v1.0.0', 'insula-linux-amd64'), { maxBytes: 300 * 1024 * 1024, timeoutMs: 10_000 });
    const sig = await client.fetchAsset(client.assetUrl('v1.0.0', 'insula-linux-amd64.sig'), { maxBytes: 1024 * 1024, timeoutMs: 10_000 });
    expect(bin?.equals(binary)).toBe(true);
    expect(verifyCosignSignature(bin as Buffer, (sig as Buffer).toString('utf8'), publicKeyPem)).toBe(true);
    expect(await client.releaseNotes('v1.0.0')).toMatchObject({ source: 'release', notes: '## 1.0.0\n- first' });
    expect(await client.latestStable()).toEqual({ version: '1.0.0', source: 'releases' });
  });

  it('never sent the GitHub token to the mirror', () => {
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.every((s) => s.authorization === undefined)).toBe(true);
  });
});

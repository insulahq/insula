/**
 * R49 P2 — read a release's signed manifest and the pins it carries.
 *
 * One reader for every consumer that holds a manifest and its detached
 * signature: a host's self-upgrade, the join command the platform-api renders,
 * and the upgrade, which pins the release's manifests artifact by its digest. The poller and `insula release mirror` read the same fields through
 * `releasePinsFrom`; this adds the two checks every one of them makes first:
 * the signature verifies against the pinned key, and the manifest is the one
 * of the release asked for (a validly signed manifest of another release,
 * served under this tag, is refused).
 */
import { releaseTagFor } from '../../cli/platform-ops/self-upgrade/release-tag.js';
import { verifyCosignSignature } from '../platform-updates/poller/verify.js';
import { MANIFEST_ASSET, SIGNATURE_ASSET, type ReleaseSourceClient } from './client.js';
import { releasePinsFrom, type ReleasePins } from './pins.js';

export type ManifestSignatureCheck = (blob: Buffer, signatureB64: string, publicKeyPem: string) => boolean;

export type SignedManifestResult =
  | { readonly ok: true; readonly pins: ReleasePins }
  | { readonly ok: false; readonly reason: string };

/**
 * @param version The release's version as its manifest states it: the tag
 *   without its `v` (a DEV build stamp maps to its release first).
 */
export function readSignedManifestPins(
  manifest: Buffer,
  signature: Buffer,
  publicKeyPem: string,
  version: string,
  verify: ManifestSignatureCheck = verifyCosignSignature,
): SignedManifestResult {
  if (!verify(manifest, signature.toString('utf8').trim(), publicKeyPem)) {
    return { ok: false, reason: 'the release manifest signature did not verify' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest.toString('utf8'));
  } catch {
    return { ok: false, reason: 'the release manifest is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'the release manifest is not a JSON object' };
  }
  const fields = parsed as { readonly version?: unknown; readonly commit?: unknown; readonly assets?: unknown; readonly artifacts?: unknown };
  if (fields.version !== version) {
    return { ok: false, reason: `the release manifest is for ${JSON.stringify(fields.version)}, not ${version}` };
  }
  const pins = releasePinsFrom(fields);
  return pins.ok ? { ok: true, pins: pins.pins } : { ok: false, reason: `the release manifest's pins are malformed: ${pins.reason}` };
}

const MANIFEST_MAX_BYTES = 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 15_000;

export type FetchedReleasePins =
  | { readonly ok: true; readonly pins: ReleasePins }
  | { readonly ok: false; readonly where: string; readonly reason: string };

/** Where `client` reads releases from, for a message: the repository or the mirror's base URL. */
export function releaseSourceLabel(client: ReleaseSourceClient): string {
  return client.source.driver === 'github' ? `github.com/${client.source.repo}` : client.source.base;
}

/**
 * Fetch release `version`'s manifest and signature through `client` and read
 * its pins. `version` is the platform version (`2026.12.6`, a DEV build stamp
 * maps to its release); the assets are read under its tag. Never throws.
 */
export async function fetchSignedReleasePins(
  client: ReleaseSourceClient,
  version: string,
  publicKeyPem: string,
  verify: ManifestSignatureCheck = verifyCosignSignature,
): Promise<FetchedReleasePins> {
  const release = releaseTagFor(version.trim().replace(/^v/, ''));
  const tag = `v${release}`;
  const where = releaseSourceLabel(client);
  const fetchOne = async (name: string): Promise<Buffer | string> => {
    let reason = 'not found';
    try {
      const body = await client.fetchAsset(
        client.assetUrl(tag, name),
        { maxBytes: MANIFEST_MAX_BYTES, timeoutMs: MANIFEST_TIMEOUT_MS },
        (why) => { reason = why; },
      );
      return body ?? `${name}: ${reason}`;
    } catch (err) {
      return `${name}: ${(err as Error).message.split('\n')[0]?.slice(0, 200) ?? 'fetch failed'}`;
    }
  };
  const [manifest, signature] = await Promise.all([fetchOne(MANIFEST_ASSET), fetchOne(SIGNATURE_ASSET)]);
  if (typeof manifest === 'string') return { ok: false, where, reason: manifest };
  if (typeof signature === 'string') return { ok: false, where, reason: signature };
  const read = readSignedManifestPins(manifest, signature, publicKeyPem, release, verify);
  return read.ok ? read : { ok: false, where, reason: read.reason };
}

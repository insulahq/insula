/**
 * R49 P2 — read a release's signed manifest and the pins it carries.
 *
 * One reader for every consumer that holds a manifest and its detached
 * signature: a host's self-upgrade, and the join command the platform-api
 * renders. The poller and `insula release mirror` read the same fields through
 * `releasePinsFrom`; this adds the two checks every one of them makes first:
 * the signature verifies against the pinned key, and the manifest is the one
 * of the release asked for (a validly signed manifest of another release,
 * served under this tag, is refused).
 */
import { verifyCosignSignature } from '../platform-updates/poller/verify.js';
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
  const fields = parsed as { readonly version?: unknown; readonly commit?: unknown; readonly assets?: unknown };
  if (fields.version !== version) {
    return { ok: false, reason: `the release manifest is for ${JSON.stringify(fields.version)}, not ${version}` };
  }
  const pins = releasePinsFrom(fields);
  return pins.ok ? { ok: true, pins: pins.pins } : { ok: false, reason: `the release manifest's pins are malformed: ${pins.reason}` };
}

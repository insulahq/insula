/**
 * Version-poller orchestrator (W11). Fetches the release source's releases (R49:
 * GitHub or an http mirror), selects the newest eligible one, downloads its
 * cosign-signed `release-manifest.json`, verifies the signature against the
 * pinned key, and ONLY THEN persists `available_version`.
 *
 * The cosign verify is the single authenticity gate (a malicious release is
 * stopped here), so every non-`verified` path is fail-closed: `available_version`
 * is left exactly as it was, and a diagnostic `available_verify_status` is
 * recorded. Pure orchestration — all I/O (release-source fetch, asset download,
 * settings read/write, the pinned key, the clock) is injected via `PollDeps` so
 * the whole flow is unit-testable without a network or DB.
 */

import { verifyCosignSignature } from './verify.js';
import { selectRelease } from './select.js';
import { isValidVersion } from './semver.js';
import { releaseContentsFrom } from './release-contents.js';
import { releasePinsFrom } from '../../release-source/pins.js';
import {
  SETTING_KEYS,
  type GithubRelease,
  type PollResult,
  type PollStatus,
  type ReleaseManifest,
} from './types.js';

const MANIFEST_ASSET = 'release-manifest.json';
const SIGNATURE_ASSET = 'release-manifest.json.sig';

/** What evaluating a release source needs: reads only, nothing is recorded. */
export interface EvaluateDeps {
  /** Fetch + normalize the source's releases (any order); null = unreachable. */
  readonly fetchReleases: () => Promise<readonly GithubRelease[] | null>;
  /** Download a release asset's raw bytes; null = download failed. */
  readonly fetchAsset: (url: string) => Promise<Buffer | null>;
  /** The pinned trust anchor (PEM) — baked into the image from platform/cosign.pub. */
  readonly publicKeyPem: string;
  readonly log: (level: 'info' | 'warn', msg: string) => void;
}

export interface PollDeps extends EvaluateDeps {
  /** Read a platform_settings value (null when unset). */
  readonly getSetting: (key: string) => Promise<string | null>;
  /** Upsert a platform_settings value. */
  readonly setSetting: (key: string, value: string) => Promise<void>;
  readonly now: () => Date;
}

/**
 * The verdict on the newest eligible release a source offers. `verified` is
 * the only outcome anything may act on; every other kind is fail-closed.
 */
export type ReleaseEvaluation =
  | { readonly kind: 'list-unreachable'; readonly releasesFound: 0 }
  | { readonly kind: 'no-releases'; readonly releasesFound: number }
  | {
    readonly kind: 'unsigned' | 'asset-unreachable' | 'verify-failed' | 'invalid-manifest';
    readonly tag: string;
    readonly releasesFound: number;
    readonly reason: string;
  }
  | {
    readonly kind: 'verified';
    readonly tag: string;
    readonly version: string;
    readonly manifest: ReleaseManifest;
    readonly releasesFound: number;
  };

function manifestVersionMatchesTag(version: string, tagName: string): boolean {
  return version === tagName.replace(/^v/, '');
}

/** Select, download and verify the newest eligible release. Records nothing. */
export async function evaluateNewestRelease(deps: EvaluateDeps, includePrereleases: boolean): Promise<ReleaseEvaluation> {
  const releases = await deps.fetchReleases();
  if (releases === null) {
    deps.log('warn', '[version-poller] release source unreachable — keeping last-known available');
    return { kind: 'list-unreachable', releasesFound: 0 };
  }
  const releasesFound = releases.filter((r) => !r.draft).length;

  const selected = selectRelease(releases, { includePrereleases });
  if (!selected) {
    deps.log('info', '[version-poller] no eligible releases published yet');
    return { kind: 'no-releases', releasesFound };
  }
  const tag = selected.tagName;

  const manifestAsset = selected.assets.find((a) => a.name === MANIFEST_ASSET);
  const sigAsset = selected.assets.find((a) => a.name === SIGNATURE_ASSET);
  if (!manifestAsset || !sigAsset) {
    // Fail-closed: an unsigned release is never surfaced as available (the only
    // gate is the signature, so "no signature" === "do not trust").
    deps.log('warn', `[version-poller] release ${tag} has no signed manifest — refusing (fail-closed)`);
    return { kind: 'unsigned', tag, releasesFound, reason: 'missing release-manifest.json(.sig)' };
  }

  const manifestBytes = await deps.fetchAsset(manifestAsset.url);
  const sigBytes = await deps.fetchAsset(sigAsset.url);
  if (!manifestBytes || !sigBytes) {
    deps.log('warn', `[version-poller] failed to download manifest/sig for ${tag}`);
    return { kind: 'asset-unreachable', tag, releasesFound, reason: 'asset download failed' };
  }

  if (!verifyCosignSignature(manifestBytes, sigBytes.toString('utf8'), deps.publicKeyPem)) {
    deps.log('warn', `[version-poller] signature verification FAILED for ${tag} — refusing (fail-closed)`);
    return { kind: 'verify-failed', tag, releasesFound, reason: 'cosign signature did not verify' };
  }

  let manifest: ReleaseManifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8')) as ReleaseManifest;
  } catch {
    deps.log('warn', `[version-poller] manifest for ${tag} is not valid JSON — refusing`);
    return { kind: 'invalid-manifest', tag, releasesFound, reason: 'manifest not JSON' };
  }

  const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (!isValidVersion(version)) {
    deps.log('warn', `[version-poller] manifest for ${tag} has invalid version '${version}' — refusing`);
    return { kind: 'invalid-manifest', tag, releasesFound, reason: 'manifest version invalid' };
  }
  // The signed manifest's version is authoritative; bind it to the (attacker-
  // controllable) release tag so a valid signature can't be replayed under a
  // higher tag name.
  if (!manifestVersionMatchesTag(version, tag)) {
    deps.log('warn', `[version-poller] manifest version '${version}' != release tag '${tag}' — refusing`);
    return { kind: 'invalid-manifest', tag, releasesFound, reason: 'manifest/tag version mismatch' };
  }
  // R49 P2: the commit and file hashes the release names. Absent is fine (an
  // older release); present but malformed means the manifest is not what
  // release.yml wrote, so nothing it says is used.
  const pins = releasePinsFrom(manifest);
  if (!pins.ok) {
    deps.log('warn', `[version-poller] manifest for ${tag}: ${pins.reason} — refusing`);
    return { kind: 'invalid-manifest', tag, releasesFound, reason: `manifest pins: ${pins.reason}` };
  }
  return { kind: 'verified', tag, version, manifest, releasesFound };
}

/** Record the timestamp + diagnostic status for any terminal (non-verified) outcome. */
async function recordStatus(deps: PollDeps, status: PollStatus, nowIso: string): Promise<void> {
  await deps.setSetting(SETTING_KEYS.lastUpdateCheck, nowIso);
  await deps.setSetting(SETTING_KEYS.availableVerifyStatus, status);
}

export async function pollAvailableVersion(deps: PollDeps): Promise<PollResult> {
  const nowIso = deps.now().toISOString();
  const includePrereleases = (await deps.getSetting(SETTING_KEYS.includePrereleases)) === 'true';
  const e = await evaluateNewestRelease(deps, includePrereleases);

  switch (e.kind) {
    case 'list-unreachable':
      // Connectivity failure — preserve the last-known-good available_version and
      // only bump the check timestamp (don't regress the UI to "unknown").
      await deps.setSetting(SETTING_KEYS.lastUpdateCheck, nowIso);
      return { status: 'unreachable', selectedTag: null, availableVersion: null };
    case 'no-releases':
      await recordStatus(deps, 'no-releases', nowIso);
      return { status: 'no-releases', selectedTag: null, availableVersion: null };
    case 'asset-unreachable':
      // Transient connectivity failure (same class as the source being unreachable):
      // only bump last_update_check and DELIBERATELY leave availableVerifyStatus
      // untouched so a prior 'verified' isn't regressed by a flaky network blip.
      await deps.setSetting(SETTING_KEYS.lastUpdateCheck, nowIso);
      return { status: 'unreachable', selectedTag: e.tag, availableVersion: null, reason: e.reason };
    case 'unsigned':
    case 'verify-failed':
    case 'invalid-manifest':
      await recordStatus(deps, e.kind, nowIso);
      return { status: e.kind, selectedTag: e.tag, availableVersion: null, reason: e.reason };
    case 'verified':
      break;
  }

  const { tag, version, manifest } = e;
  // What the release brings (ADR-064 §6), for the upgrade review — written FIRST,
  // so an interrupted poll never pairs this version with another release's
  // contents. Signed with the manifest, still schema-checked: an older manifest
  // has none (''), and a malformed one is dropped rather than rendered.
  const contents = releaseContentsFrom(manifest);
  if (contents && contents.dropped > 0) {
    deps.log('warn', `[version-poller] ${tag}: dropped ${contents.dropped} malformed release-content entr(y/ies)`);
  }
  await deps.setSetting(SETTING_KEYS.availableContents, contents ? JSON.stringify(contents.contents) : '');
  await deps.setSetting(SETTING_KEYS.availableVersion, version);
  await deps.setSetting(SETTING_KEYS.availableSource, 'verified-release');
  await deps.setSetting(SETTING_KEYS.availableVerifiedAt, nowIso);
  await deps.setSetting(SETTING_KEYS.availableVerifyStatus, 'verified');
  // Carry the BREAKING flag from the verified manifest so W13's auto-upgrade
  // short-circuit is live (default false when the manifest omits it).
  await deps.setSetting(SETTING_KEYS.availableBreaking, String(manifest.breaking === true));
  await deps.setSetting(SETTING_KEYS.lastUpdateCheck, nowIso);
  deps.log('info', `[version-poller] verified release ${version} — available_version updated`);
  return { status: 'verified', selectedTag: tag, availableVersion: version };
}

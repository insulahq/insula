/**
 * R49 P2 — where a joining node downloads from, and what it must receive.
 *
 * The join command is rendered from the cluster's release source. Before it is
 * handed out, the platform-api reads the release's signed manifest through that
 * source and takes from it:
 * - the SHA-256 of the insula CLI for each architecture, which join-node.sh
 *   checks after the signature, so a validly signed binary of another release
 *   served under this tag is refused on the new node as it is by self-upgrade;
 * - for an https mirror, whether the release vouches for this cluster's own
 *   join-node.sh. The join line always pins the script by the image's copy; a
 *   mirror can only serve a release's published copy, so it must be that one.
 *
 * A release from before R49 P2 names no files: its join runs on the signature
 * alone, as before, and only from GitHub (a mirror then has no join script).
 */
import { releaseTagFor } from '../../cli/platform-ops/self-upgrade/release-tag.js';
import { ApiError } from '../../shared/errors.js';
import type { ReleaseSourceClient } from '../release-source/client.js';
import { MANIFEST_ASSET, SIGNATURE_ASSET } from '../release-source/client.js';
import { JOIN_SCRIPT_ASSET, type ReleasePins } from '../release-source/pins.js';
import { readSignedManifestPins } from '../release-source/signed-manifest.js';
import type { JoinNodeScript, JoinRelease } from './join-script.js';

export const JOIN_ARCHES = ['amd64', 'arm64'] as const;
export type JoinArch = (typeof JOIN_ARCHES)[number];

/** The CLI hash per architecture; null when the release names no files. */
export type JoinCliHashes = Readonly<Record<JoinArch, string>> | null;

export interface JoinDownloads {
  readonly joinScript: JoinNodeScript;
  readonly cliSha256: JoinCliHashes;
}

const MANIFEST_MAX_BYTES = 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 15_000;

interface UnverifiedDetail {
  readonly code: 'JOIN_RELEASE_UNVERIFIED' | 'JOIN_SCRIPT_NOT_ON_SOURCE';
  readonly title: string;
  readonly detail: string;
  readonly remediation: readonly string[];
}

function joinError(d: UnverifiedDetail): ApiError {
  return new ApiError(d.code, d.detail, 503, {
    operatorError: { code: d.code, title: d.title, detail: d.detail, remediation: [...d.remediation], retryable: d.code === 'JOIN_RELEASE_UNVERIFIED' },
  });
}

function unverified(tag: string, where: string, why: string): ApiError {
  return joinError({
    code: 'JOIN_RELEASE_UNVERIFIED',
    title: 'Release manifest not verified',
    detail:
      `The join command names the exact insula CLI of release ${tag}, read from its signed manifest at ${where}. ` +
      `That failed: ${why}. No command was rendered.`,
    remediation: [
      'Check that the release source (Platform Settings → Updates → Release source) answers, and "Check source" verifies.',
      'Try again: a source that was briefly unreachable needs no other change.',
    ],
  });
}

/** Read and verify release `release.tag`'s manifest through `client`; its pins, or an operator error. */
export async function readJoinReleasePins(
  client: ReleaseSourceClient,
  release: JoinRelease,
  publicKeyPem: string,
): Promise<ReleasePins> {
  const tag = `v${release.tag}`;
  const where = client.source.driver === 'github' ? `github.com/${client.source.repo}` : client.source.base;
  const fetchOne = async (name: string): Promise<Buffer> => {
    let reason = 'not found';
    const body = await client.fetchAsset(
      client.assetUrl(tag, name),
      { maxBytes: MANIFEST_MAX_BYTES, timeoutMs: MANIFEST_TIMEOUT_MS },
      (why) => { reason = why; },
    );
    if (!body) throw unverified(release.tag, where, `${name}: ${reason}`);
    return body;
  };
  const [manifest, signature] = await Promise.all([fetchOne(MANIFEST_ASSET), fetchOne(SIGNATURE_ASSET)]);
  const read = readSignedManifestPins(manifest, signature, publicKeyPem, releaseTagFor(release.version));
  if (!read.ok) throw unverified(release.tag, where, read.reason);
  return read.pins;
}

function cliHashes(pins: ReleasePins, tag: string): JoinCliHashes {
  if (Object.keys(pins.assets).length === 0) return null;
  const out: Partial<Record<JoinArch, string>> = {};
  for (const arch of JOIN_ARCHES) {
    const sha = pins.assets[`insula-linux-${arch}`];
    // A release that names files names all it publishes (pins.ts): one without
    // a CLI for an architecture is not a release a node can join from.
    if (!sha) throw unverified(tag, 'its manifest', `it names files but no insula CLI for ${arch}`);
    out[arch] = sha;
  }
  return out as Record<JoinArch, string>;
}

/**
 * Decide the join's downloads. `imageScript` is this platform-api image's own
 * join-node.sh: its hash is what the join line checks, wherever it is fetched.
 */
export function planJoinDownloads(
  client: ReleaseSourceClient,
  release: JoinRelease,
  imageScript: JoinNodeScript,
  pins: ReleasePins,
): JoinDownloads {
  const cliSha256 = cliHashes(pins, release.tag);
  if (client.source.driver === 'github') return { joinScript: imageScript, cliSha256 };

  const published = pins.assets[JOIN_SCRIPT_ASSET];
  if (published !== imageScript.sha256) {
    throw joinError({
      code: 'JOIN_SCRIPT_NOT_ON_SOURCE',
      title: 'Join script not on the release mirror',
      detail:
        `This cluster takes its releases from ${client.source.base}, which can only serve the join-node.sh that release ` +
        `${release.tag} publishes. ` +
        (published
          ? `That is not this cluster's copy (a DEV build whose script changed since ${release.tag}?).`
          : `Release ${release.tag} publishes none: it is older than the release mirror's join support.`),
      remediation: [
        'Upgrade the cluster to a release that publishes join-node.sh, then render the command again.',
        'Or join by hand: docs/operations/MULTI_NODE_RUNBOOK.md, "Add servers" / "Add a worker".',
      ],
    });
  }
  return {
    joinScript: { url: client.assetUrl(`v${release.tag}`, JOIN_SCRIPT_ASSET), sha256: imageScript.sha256 },
    cliSha256,
  };
}

/**
 * R49 — read a release's signed pins through the cluster's saved release
 * source. The upgrade reads the manifests digest it pins an OCI source to from
 * here, in the platform-api pod and in the host CLI alike; each passes the key
 * it pins (the image's copy, or the host's /etc/platform/cosign.pub).
 */
import type { Database } from '../../db/index.js';
import { releaseSourceClientFor } from '../platform-updates/poller/index.js';
import { fetchSignedReleasePins, type FetchedReleasePins } from './signed-manifest.js';
import { loadReleaseSourceState } from './store.js';

/** The pins of release `version` (`2026.12.6`), verified; never throws. */
export type ReleasePinsReader = (version: string) => Promise<FetchedReleasePins>;

/** The pod's reader: the key baked into the image (platform/cosign.pub). */
export async function podReleasePinsReader(db: Database, env: NodeJS.ProcessEnv = process.env): Promise<ReleasePinsReader> {
  const { readPinnedPublicKey } = await import('../platform-updates/poller/index.js');
  return releasePinsReader(db, () => readPinnedPublicKey(env), env);
}

export function releasePinsReader(db: Database, readPublicKey: () => string, env: NodeJS.ProcessEnv = process.env): ReleasePinsReader {
  return async (version) => {
    let pem: string;
    try {
      pem = readPublicKey();
    } catch (err) {
      return { ok: false, where: 'the platform signing key', reason: `it could not be read: ${(err as Error).message.split('\n')[0]}` };
    }
    let client;
    try {
      client = releaseSourceClientFor((await loadReleaseSourceState(db, env)).source, env);
    } catch (err) {
      return { ok: false, where: 'the saved release source', reason: (err as Error).message.split('\n')[0] ?? 'unreadable' };
    }
    return fetchSignedReleasePins(client, version, pem);
  };
}

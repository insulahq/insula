/**
 * Production wiring for the version-poller (W11). `realPollDeps` binds the pure
 * orchestrator (poll.ts) to real I/O: the configured release source (R49 —
 * GitHub by default, or an http mirror; see modules/release-source), the pinned
 * public key on disk, and the platform_settings table.
 */

import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { ReleaseSource } from '@insula/api-contracts';
import { platformSettings } from '../../../db/schema.js';
import type { Database } from '../../../db/index.js';
import { createReleaseSourceClient, isGithubHostUrl, type ReleaseSourceClient } from '../../release-source/client.js';
import { loadReleaseSourceState } from '../../release-source/store.js';
import { describeReleaseSource } from '../../release-source/resolve.js';
import { pollAvailableVersion, evaluateNewestRelease, type EvaluateDeps, type PollDeps, type ReleaseEvaluation } from './poll.js';
import type { PollResult } from './types.js';

export { pollAvailableVersion, evaluateNewestRelease } from './poll.js';
export type { PollDeps, EvaluateDeps, ReleaseEvaluation } from './poll.js';
export type { PollResult, PollStatus, GithubRelease, ReleaseAsset, ReleaseManifest } from './types.js';
export { SETTING_KEYS } from './types.js';

// The trust anchor is baked into the backend image from platform/cosign.pub.
const DEFAULT_PUBKEY_PATH = '/app/platform/cosign.pub';
const FETCH_TIMEOUT_MS = 15_000;
// The signed manifest is a few hundred bytes; cap downloads hard so a malicious
// release can't make the poller pull a huge "asset" into memory.
const MAX_ASSET_BYTES = 1024 * 1024; // 1 MiB

/**
 * Whether a GitHub-source asset URL may be fetched. Asset URLs come from the
 * API response (attacker-influenceable if that channel is MITM'd), so the host
 * is pinned — an internal address (SSRF) is refused. Kept as the poller's name
 * for the GitHub allowlist; an http source allows exactly its own host.
 */
export function isAllowedAssetHost(rawUrl: string): boolean {
  return isGithubHostUrl(rawUrl);
}

export function releaseSourceClientFor(source: ReleaseSource, env: NodeJS.ProcessEnv): ReleaseSourceClient {
  return createReleaseSourceClient(source, {
    // Optional token only raises the GitHub rate limit; the client never sends it elsewhere.
    githubToken: env.GITHUB_TOKEN,
    userAgent: 'insula-version-poller',
  });
}

function evaluateDepsFor(client: ReleaseSourceClient, publicKeyPem: string, log: EvaluateDeps['log']): EvaluateDeps {
  return {
    fetchReleases: () => client.listReleases(),
    fetchAsset: (url) => client.fetchAsset(url, { maxBytes: MAX_ASSET_BYTES, timeoutMs: FETCH_TIMEOUT_MS },
      (reason) => log('warn', `[version-poller] ${reason}`)),
    publicKeyPem,
    log,
  };
}

async function getSetting(db: Database, key: string): Promise<string | null> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, key));
  return row?.value ?? null;
}

async function setSetting(db: Database, key: string, value: string): Promise<void> {
  await db.insert(platformSettings).values({ key, value })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value } });
}

/** Read the pinned public key from disk. Throws if unreadable — the caller MUST
 * treat that as fatal (no key ⇒ nothing can be verified ⇒ never run). */
export function readPinnedPublicKey(env: NodeJS.ProcessEnv): string {
  const path = (env.PLATFORM_COSIGN_PUB_PATH ?? DEFAULT_PUBKEY_PATH).trim();
  return readFileSync(path, 'utf8');
}

export interface RealPollDepsOptions {
  readonly db: Database;
  readonly env: NodeJS.ProcessEnv;
  readonly publicKeyPem: string;
  readonly log: (level: 'info' | 'warn', msg: string) => void;
}

export function realPollDeps(opts: RealPollDepsOptions, client: ReleaseSourceClient): PollDeps {
  return {
    ...evaluateDepsFor(client, opts.publicKeyPem, opts.log),
    getSetting: (k) => getSetting(opts.db, k),
    setSetting: (k, v) => setSetting(opts.db, k, v),
    now: () => new Date(),
  };
}

/** Resolve the configured release source, then run one poll against it. */
export async function runVersionPoll(opts: RealPollDepsOptions): Promise<PollResult> {
  const { source } = await loadReleaseSourceState(opts.db, opts.env);
  opts.log('info', `[version-poller] release source: ${describeReleaseSource(source)}`);
  return pollAvailableVersion(realPollDeps(opts, releaseSourceClientFor(source, opts.env)));
}

/**
 * Evaluate a release source the way the poller would, recording nothing — the
 * admin "Check" action, run before a source is saved.
 */
export async function checkReleaseSource(opts: {
  readonly source: ReleaseSource;
  readonly env: NodeJS.ProcessEnv;
  readonly publicKeyPem: string;
  readonly includePrereleases: boolean;
}): Promise<ReleaseEvaluation> {
  const reasons: string[] = [];
  const log: EvaluateDeps['log'] = (_level, msg) => { reasons.push(msg); };
  const evaluation = await evaluateNewestRelease(
    evaluateDepsFor(releaseSourceClientFor(opts.source, opts.env), opts.publicKeyPem, log),
    opts.includePrereleases,
  );
  // An asset failure's own reason (HTTP status, refused redirect) beats the generic one.
  if (evaluation.kind === 'asset-unreachable') {
    const detail = reasons.find((r) => !r.includes('failed to download manifest/sig'));
    if (detail) return { ...evaluation, reason: detail.replace(/^\[version-poller\] /, '') };
  }
  return evaluation;
}

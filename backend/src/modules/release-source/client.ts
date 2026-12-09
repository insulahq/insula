/**
 * Release-source drivers (roadmap R49). Every consumer — the version poller,
 * the release-notes and latest-version reads, self-upgrade on the hosts, and
 * `insula release mirror` — reaches a release source only through this client,
 * so `github` and `http` behave the same everywhere.
 *
 * A source is transport, never trust: the caller verifies what it fetches
 * against the pinned cosign key. What this client guards is the fetch itself:
 * which hosts it may reach (every redirect hop is re-checked), how much it may
 * read, and that a GitHub token never travels to a non-GitHub host.
 *
 * Pure (no DB, no Kubernetes): the host binary bundles it.
 */

import { normalizeReleaseSourceBase, type ReleaseSource } from '@insula/api-contracts';
import type { GithubRelease } from '../platform-updates/poller/types.js';
import { fetchCapped } from './fetch-capped.js';

/** Release tags go into URL paths: SemVer/CalVer with a leading `v`, nothing else. */
export const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** Asset names go into URL paths too. */
const ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;

export const MANIFEST_ASSET = 'release-manifest.json';
export const SIGNATURE_ASSET = 'release-manifest.json.sig';
export const NOTES_ASSET = 'RELEASE_NOTES.md';
export const INDEX_FILE = 'index.json';

const GITHUB_API = 'https://api.github.com';
/**
 * github.com 302s a release-asset download to a pre-signed CDN URL. GitHub
 * moved that CDN from objects.githubusercontent.com to
 * release-assets.githubusercontent.com, so both are allowed; without the
 * second every asset download fails. Subdomains match too (api.github.com).
 */
export const GITHUB_HOST_ALLOWLIST: readonly string[] = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
];

const INDEX_MAX_BYTES = 1024 * 1024;
const NOTES_MAX_BYTES = 256 * 1024;
const LIST_TIMEOUT_MS = 15_000;
const NOTES_TIMEOUT_MS = 10_000;

export type LatestSource = 'releases' | 'tags' | 'none' | 'unreachable';

export interface ReleaseNotesResult {
  readonly notes: string | null;
  readonly source: 'release' | 'none' | 'unreachable';
  readonly url: string | null;
}

export interface ReleaseSourceClient {
  readonly source: ReleaseSource;
  /** The source's releases (any order); null when the source could not be read. */
  listReleases(): Promise<readonly GithubRelease[] | null>;
  /** The URL of one asset of one release. Throws on a tag or name unfit for a URL path. */
  assetUrl(tag: string, name: string): string;
  /** Whether a download may go to (or be redirected to) `url`. */
  isAllowedUrl(url: string): boolean;
  /** Download one asset; null when it could not be fetched. `why` receives the reason. */
  fetchAsset(url: string, opts: { readonly maxBytes: number; readonly timeoutMs: number }, why?: (reason: string) => void): Promise<Buffer | null>;
  releaseNotes(tag: string): Promise<ReleaseNotesResult>;
  /** Newest stable release, for the version card. */
  latestStable(): Promise<{ readonly version: string | null; readonly source: LatestSource }>;
}

export interface ReleaseSourceClientOptions {
  /** Raises the GitHub API rate limit. Sent to GitHub hosts only, never to an http source. */
  readonly githubToken?: string;
  readonly userAgent: string;
  readonly fetchImpl?: typeof fetch;
}

function checkPathPart(value: string, re: RegExp, what: string): string {
  if (!re.test(value)) throw new Error(`invalid ${what} for a release-source URL: ${JSON.stringify(value)}`);
  return value;
}

function isHttpsUrlOnHost(raw: string, accept: (host: string) => boolean): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.username && !u.password && accept(u.hostname.toLowerCase());
}

export function isGithubHostUrl(raw: string): boolean {
  return isHttpsUrlOnHost(raw, (h) => GITHUB_HOST_ALLOWLIST.some((a) => h === a || h.endsWith(`.${a}`)));
}

const STABLE_RE = /^\d+\.\d+\.\d+$/;

function compareStable(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function newestStable(tags: readonly string[]): string | null {
  const stable = tags.map((t) => t.replace(/^v/, '')).filter((t) => STABLE_RE.test(t));
  return stable.length > 0 ? [...stable].sort(compareStable).at(-1) ?? null : null;
}

// ─── github ──────────────────────────────────────────────────────────

interface GithubReleaseApi {
  readonly tag_name?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly assets?: ReadonlyArray<{ readonly name?: string; readonly browser_download_url?: string }>;
}

function normalizeGithubRelease(r: GithubReleaseApi): GithubRelease | null {
  if (typeof r.tag_name !== 'string' || r.tag_name.length === 0) return null;
  const assets = (r.assets ?? [])
    .filter((a): a is { name: string; browser_download_url: string } =>
      typeof a.name === 'string' && typeof a.browser_download_url === 'string')
    .map((a) => ({ name: a.name, url: a.browser_download_url }));
  return { tagName: r.tag_name, draft: r.draft === true, prerelease: r.prerelease === true, assets };
}

function githubClient(repo: string, opts: ReleaseSourceClientOptions): ReleaseSourceClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const token = opts.githubToken?.trim() || undefined;
  const apiHeaders = (): Record<string, string> => ({
    Accept: 'application/vnd.github+json',
    'User-Agent': opts.userAgent,
    // Pinned so a binary that lives on a host for months is not broken by a new API default.
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
  // A fresh signal per request: AbortSignal.timeout counts from creation.
  const apiGet = (path: string, timeoutMs: number) =>
    doFetch(`${GITHUB_API}/repos/${repo}${path}`, { signal: AbortSignal.timeout(timeoutMs), headers: apiHeaders() });

  return {
    source: { driver: 'github', repo },
    async listReleases() {
      try {
        const resp = await apiGet('/releases?per_page=30', LIST_TIMEOUT_MS);
        if (!resp.ok) return null;
        const data = (await resp.json()) as unknown;
        if (!Array.isArray(data)) return null;
        return (data as GithubReleaseApi[]).map(normalizeGithubRelease).filter((r): r is GithubRelease => r !== null);
      } catch {
        return null;
      }
    },
    assetUrl(tag, name) {
      return `https://github.com/${repo}/releases/download/${checkPathPart(tag, RELEASE_TAG_RE, 'release tag')}/${checkPathPart(name, ASSET_NAME_RE, 'asset name')}`;
    },
    isAllowedUrl: isGithubHostUrl,
    async fetchAsset(url, limits, why) {
      const r = await fetchCapped(url, {
        isAllowed: isGithubHostUrl,
        maxBytes: limits.maxBytes,
        timeoutMs: limits.timeoutMs,
        headers: { 'User-Agent': opts.userAgent, Accept: 'application/octet-stream' },
        authorization: token ? `Bearer ${token}` : undefined,
        fetchImpl: opts.fetchImpl,
      });
      if (r.ok) return r.body;
      why?.(r.reason);
      return null;
    },
    async releaseNotes(tag) {
      try {
        const resp = await apiGet(`/releases/tags/${encodeURIComponent(tag)}`, NOTES_TIMEOUT_MS);
        // 404 is the normal answer for a development build or an unpublished tag.
        if (resp.status === 404) return { notes: null, source: 'none', url: null };
        if (!resp.ok) return { notes: null, source: 'unreachable', url: null };
        const data = (await resp.json()) as { body?: string | null; html_url?: string | null };
        const body = (data.body ?? '').trim();
        return { notes: body.length > 0 ? body : null, source: body.length > 0 ? 'release' : 'none', url: data.html_url ?? null };
      } catch {
        return { notes: null, source: 'unreachable', url: null };
      }
    },
    async latestStable() {
      // Releases first: release.yml publishes only promoted versions.
      try {
        const resp = await apiGet('/releases/latest', NOTES_TIMEOUT_MS);
        if (resp.ok) {
          const data = (await resp.json()) as { tag_name?: string };
          const tag = (data.tag_name ?? '').replace(/^v/, '');
          if (STABLE_RE.test(tag)) return { version: tag, source: 'releases' };
        } else if (resp.status !== 404) {
          // 404 = no release published yet; anything else is a connectivity problem.
          return { version: null, source: 'unreachable' };
        }
      } catch {
        return { version: null, source: 'unreachable' };
      }
      // A repo that tags but has not published a release yet.
      try {
        const resp = await apiGet('/tags?per_page=20', NOTES_TIMEOUT_MS);
        if (resp.ok) {
          const tags = (await resp.json()) as Array<{ name?: string }>;
          const newest = newestStable(tags.map((t) => t.name ?? ''));
          if (newest) return { version: newest, source: 'tags' };
        }
      } catch {
        // fall through
      }
      return { version: null, source: 'none' };
    },
  };
}

// ─── http (static tree) ──────────────────────────────────────────────

interface IndexEntry {
  readonly tag: string;
  readonly prerelease: boolean;
}

/** Parse `index.json`. Entries with an unusable tag are dropped, never guessed at. */
export function parseReleaseIndex(raw: string): readonly IndexEntry[] | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const releases = (data as { releases?: unknown } | null)?.releases;
  if (!Array.isArray(releases)) return null;
  const out: IndexEntry[] = [];
  for (const entry of releases) {
    const tag = (entry as { tag?: unknown } | null)?.tag;
    if (typeof tag !== 'string' || !RELEASE_TAG_RE.test(tag)) continue;
    out.push({ tag, prerelease: (entry as { prerelease?: unknown }).prerelease === true || tag.includes('-') });
  }
  return out;
}

function httpClient(rawBase: string, opts: ReleaseSourceClientOptions): ReleaseSourceClient {
  const base = normalizeReleaseSourceBase(rawBase);
  const baseHost = new URL(base).host.toLowerCase();
  // Same host (and port) as the base, https only: a mirror serves its files itself.
  const isAllowed = (raw: string): boolean => {
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && !u.username && !u.password && u.host.toLowerCase() === baseHost;
    } catch {
      return false;
    }
  };
  const get = (url: string, maxBytes: number, timeoutMs: number) =>
    fetchCapped(url, {
      isAllowed,
      maxBytes,
      timeoutMs,
      headers: { 'User-Agent': opts.userAgent },
      fetchImpl: opts.fetchImpl,
    });
  const assetUrl = (tag: string, name: string) =>
    `${base}/${checkPathPart(tag, RELEASE_TAG_RE, 'release tag')}/${checkPathPart(name, ASSET_NAME_RE, 'asset name')}`;
  const readIndex = async (): Promise<readonly IndexEntry[] | null> => {
    const r = await get(`${base}/${INDEX_FILE}`, INDEX_MAX_BYTES, LIST_TIMEOUT_MS);
    return r.ok ? parseReleaseIndex(r.body.toString('utf8')) : null;
  };

  return {
    source: { driver: 'http', base },
    async listReleases() {
      const index = await readIndex();
      if (index === null) return null;
      return index.map((e) => ({
        tagName: e.tag,
        draft: false,
        prerelease: e.prerelease,
        assets: [MANIFEST_ASSET, SIGNATURE_ASSET].map((name) => ({ name, url: assetUrl(e.tag, name) })),
      }));
    },
    assetUrl,
    isAllowedUrl: isAllowed,
    async fetchAsset(url, limits, why) {
      const r = await get(url, limits.maxBytes, limits.timeoutMs);
      if (r.ok) return r.body;
      why?.(r.reason);
      return null;
    },
    async releaseNotes(tag) {
      let url: string;
      try {
        url = assetUrl(tag, NOTES_ASSET);
      } catch {
        return { notes: null, source: 'none', url: null };
      }
      const r = await get(url, NOTES_MAX_BYTES, NOTES_TIMEOUT_MS);
      if (!r.ok) return { notes: null, source: r.status === 404 ? 'none' : 'unreachable', url: null };
      const notes = r.body.toString('utf8').trim();
      return notes.length > 0 ? { notes, source: 'release', url } : { notes: null, source: 'none', url: null };
    },
    async latestStable() {
      const index = await readIndex();
      if (index === null) return { version: null, source: 'unreachable' };
      const newest = newestStable(index.filter((e) => !e.prerelease).map((e) => e.tag));
      return newest ? { version: newest, source: 'releases' } : { version: null, source: 'none' };
    },
  };
}

export function createReleaseSourceClient(source: ReleaseSource, opts: ReleaseSourceClientOptions): ReleaseSourceClient {
  return source.driver === 'github' ? githubClient(source.repo, opts) : httpClient(source.base, opts);
}

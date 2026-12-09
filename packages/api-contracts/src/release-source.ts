import { z } from 'zod';

/**
 * Release source (roadmap R49): where an install fetches its releases from —
 * the release list, the signed release manifest, the `insula` host binary and
 * the release notes. Transport only: everything fetched is verified against the
 * pinned cosign key, so a source is never a trust decision.
 *
 *   github  today's behaviour — the GitHub Releases API of `repo`
 *   http    a static tree any HTTPS server or bucket can serve:
 *             <base>/index.json                       { "releases": [{ "tag", "prerelease" }] }
 *             <base>/<tag>/release-manifest.json(.sig)
 *             <base>/<tag>/insula-linux-<arch>(.sig)
 *             <base>/<tag>/RELEASE_NOTES.md
 *
 * This file is imported by the host binary too (self-upgrade reads the source
 * from the cluster), so it must stay free of anything but zod.
 */

export const DEFAULT_RELEASE_REPO = 'insulahq/insula';

/**
 * GitHub `owner/repo`, in GitHub's own charset — nothing that adds a URL
 * segment, and no segment of dots only (`..` would climb the API path).
 */
export const RELEASE_REPO_RE = /^(?!\.+\/)[A-Za-z0-9_.-]+\/(?!\.+$)[A-Za-z0-9_.-]+$/;

const MAX_BASE_LENGTH = 500;

/** Hosts a source may never name: this machine, and link-local (cloud metadata). */
function isRefusedHost(hostname: string): boolean {
  // A trailing dot names the same host (`localhost.` is localhost).
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  // IPv4 literals arrive normalised by the URL parser (`2130706433` → 127.0.0.1).
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  if (!h.includes(':')) return false;
  // IPv6: unspecified, loopback, link-local, and IPv4-mapped forms of the above.
  if (h === '::' || h === '::1') return true;
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  const mapped = /^::ffff:(.+)$/.exec(h);
  if (mapped) {
    const inner = mapped[1];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(inner)) return isRefusedHost(inner);
    // The URL parser renders ::ffff:127.0.0.1 as ::ffff:7f00:1.
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(inner);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isRefusedHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
  }
  return false;
}

/**
 * Why `raw` is not usable as an http release-source base, or null when it is.
 * HTTPS only; no credentials, query or fragment (the base is concatenated with
 * paths); never loopback or link-local, so the setting cannot point the
 * platform's own fetches at itself or at a cloud metadata endpoint. Private and
 * CGNAT ranges are allowed: a mirror on the cluster network is the main use.
 */
export function releaseSourceBaseProblem(raw: string): string | null {
  if (raw.length > MAX_BASE_LENGTH) return `must be at most ${MAX_BASE_LENGTH} characters`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'is not a valid URL';
  }
  if (u.protocol !== 'https:') return 'must use https://';
  if (u.username || u.password) return 'must not contain credentials';
  if (u.search || raw.includes('?')) return 'must not contain a query string';
  if (u.hash || raw.includes('#')) return 'must not contain a fragment';
  if (isRefusedHost(u.hostname)) return 'must not point at this machine or a link-local address';
  return null;
}

/** The base with any trailing slashes removed, so `<base>/<path>` never doubles one. */
export function normalizeReleaseSourceBase(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export const releaseSourceSchema = z.discriminatedUnion('driver', [
  z.object({
    driver: z.literal('github'),
    repo: z.string().trim().max(140).regex(RELEASE_REPO_RE, 'must be a GitHub owner/repo'),
  }),
  z.object({
    driver: z.literal('http'),
    base: z.string().trim().transform(normalizeReleaseSourceBase).superRefine((value, ctx) => {
      const problem = releaseSourceBaseProblem(value);
      if (problem) ctx.addIssue({ code: 'custom', message: `The release source URL ${problem}.` });
    }),
  }),
]);
export type ReleaseSource = z.infer<typeof releaseSourceSchema>;

export const DEFAULT_RELEASE_SOURCE: ReleaseSource = { driver: 'github', repo: DEFAULT_RELEASE_REPO };

/**
 * Where the effective source came from: the saved setting, the
 * PLATFORM_RELEASES_REPO environment override (forks), or the built-in default.
 */
export const releaseSourceOriginSchema = z.enum(['setting', 'environment', 'default']);
export type ReleaseSourceOrigin = z.infer<typeof releaseSourceOriginSchema>;

// ─── GET /admin/platform/release-source ──────────────────────────────

export const releaseSourceStateSchema = z.object({
  source: releaseSourceSchema,
  origin: releaseSourceOriginSchema,
  /** The saved value could not be read and was ignored; `source` is the fallback. */
  savedValueInvalid: z.boolean(),
});
export type ReleaseSourceState = z.infer<typeof releaseSourceStateSchema>;

export const releaseSourceResponseSchema = z.object({ data: releaseSourceStateSchema });
export type ReleaseSourceResponse = z.infer<typeof releaseSourceResponseSchema>;

// ─── PUT /admin/platform/release-source ──────────────────────────────

export const updateReleaseSourceRequestSchema = z.object({ source: releaseSourceSchema });
export type UpdateReleaseSourceRequest = z.infer<typeof updateReleaseSourceRequestSchema>;

// ─── POST /admin/platform/release-source/check ───────────────────────

/** Checks `source` when given, else the saved one. Nothing is saved. */
export const checkReleaseSourceRequestSchema = z.object({ source: releaseSourceSchema.optional() });
export type CheckReleaseSourceRequest = z.infer<typeof checkReleaseSourceRequestSchema>;

/**
 * The poller's own verdict on the newest release the source offers, without
 * recording anything: `verified` is the only outcome the poller would act on.
 */
export const releaseSourceCheckStatusSchema = z.enum([
  'verified', 'unreachable', 'no-releases', 'unsigned', 'verify-failed', 'invalid-manifest',
]);
export type ReleaseSourceCheckStatus = z.infer<typeof releaseSourceCheckStatusSchema>;

export const releaseSourceCheckSchema = z.object({
  status: releaseSourceCheckStatusSchema,
  releasesFound: z.number().int().nonnegative(),
  newestTag: z.string().nullable(),
  version: z.string().nullable(),
  reason: z.string().nullable(),
});
export type ReleaseSourceCheck = z.infer<typeof releaseSourceCheckSchema>;

export const releaseSourceCheckResponseSchema = z.object({ data: releaseSourceCheckSchema });
export type ReleaseSourceCheckResponse = z.infer<typeof releaseSourceCheckResponseSchema>;

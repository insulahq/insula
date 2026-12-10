/**
 * Who may open which admin-only UI behind the Traefik forwardAuth gate
 * (`admin-auth-cookie` → GET /auth/verify-admin-session, or the oauth2-proxy
 * variant → GET /auth/verify-admin-email).
 *
 * One Middleware fronts every admin UI, and the UIs are not equally
 * dangerous: Longhorn has no login of its own and deletes volumes and
 * backups; Stalwart's web admin manages every mailbox; VMUI reads metrics
 * but the same route also reaches VictoriaMetrics' admin API. Traefik tells
 * the gate which UI is asking (X-Forwarded-Host / -Uri / -Method — with
 * trustForwardHeader: false it sets them itself), and the gate answers per UI.
 *
 * Role and status come from the database, not the token: a demoted or
 * disabled operator loses the UIs at once, not when the access token expires.
 */
import { and, eq, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { LRUCache } from 'lru-cache';
import { refreshTokens, users } from '../../db/schema.js';
import type { Database } from '../../db/index.js';

export type AdminUi = 'longhorn' | 'vmui' | 'stalwart' | 'unknown';

const FULL_ACCESS: ReadonlySet<string> = new Set(['super_admin', 'admin']);
const MAIL_ADMIN: ReadonlySet<string> = new Set(['super_admin', 'admin', 'support']);
const METRICS_READERS: ReadonlySet<string> = new Set(['super_admin', 'admin', 'support', 'billing']);

/**
 * The request path as the upstream will see it: query dropped, percent-
 * escapes decoded, runs of slashes collapsed. `null` when it does not decode
 * — treated as the most sensitive path.
 */
export function normalisedPath(uri: string | undefined): string | null {
  if (!uri) return '/';
  const raw = uri.split('?')[0]!.split('#')[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return decoded.replace(/\/{2,}/g, '/');
}

const segment = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/** Which UI a forwarded request is for. */
export function classifyAdminUi(forwardedHost: string | undefined, forwardedUri: string | undefined): AdminUi {
  const host = (forwardedHost ?? '').toLowerCase().split(':')[0]!;
  if (host.startsWith('stalwart.')) return 'stalwart';
  const path = normalisedPath(forwardedUri);
  if (path === null) return 'unknown';
  if (segment(path, '/longhorn') || segment(path, '/v1')) return 'longhorn';
  if (segment(path, '/metrics')) return 'vmui';
  return 'unknown';
}

/**
 * Read-only VictoriaMetrics surface: the VMUI app and the Prometheus query
 * API. Everything else under /metrics (tsdb admin, snapshots, imports,
 * internal endpoints, flags) is for full-access operators only.
 */
const METRICS_READ_PATH = new RegExp(
  '^/metrics(?:/?|/vmui(?:/.*)?'
  + '|/(?:prometheus/)?api/v1/(?:query|query_range|query_exemplars|series|labels|label/[^/]+/values'
  + '|metadata|status/(?:buildinfo|tsdb|top_queries|active_queries|config|flags))'
  + '|/(?:prometheus/)?vmui(?:/.*)?)$',
);

export function adminUiAllows(ui: AdminUi, role: string, method: string | undefined, forwardedUri: string | undefined): boolean {
  if (FULL_ACCESS.has(role)) return true;
  switch (ui) {
    case 'stalwart':
      return MAIL_ADMIN.has(role);
    case 'vmui': {
      if (!METRICS_READERS.has(role)) return false;
      const verb = (method ?? 'GET').toUpperCase();
      // VMUI queries with GET; POST is allowed for the query endpoints only
      // (long PromQL), never for anything that writes.
      const path = normalisedPath(forwardedUri);
      if (path === null || !METRICS_READ_PATH.test(path)) return false;
      return verb === 'GET' || verb === 'HEAD' || (verb === 'POST' && /\/api\/v1\/query(?:_range)?$/.test(path));
    }
    case 'longhorn':
    case 'unknown':
    default:
      return false;
  }
}

export interface GateUser {
  readonly role: string;
  readonly status: string;
  readonly panel: string;
}

// The gate runs for every request a UI makes (Longhorn polls); a few seconds
// of caching keeps it off the database without letting a disable linger.
const GATE_USER_TTL_MS = 5_000;
const gateUserCache = new LRUCache<string, GateUser | 'missing'>({ max: 1_000, ttl: GATE_USER_TTL_MS });

export async function loadGateUser(db: Database, userId: string): Promise<GateUser | null> {
  const cached = gateUserCache.get(userId);
  if (cached !== undefined) return cached === 'missing' ? null : cached;
  const [row] = await db
    .select({ role: users.roleName, status: users.status, panel: users.panel })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const value: GateUser | 'missing' = row ? { role: row.role, status: row.status, panel: row.panel } : 'missing';
  gateUserCache.set(userId, value);
  return value === 'missing' ? null : value;
}

// A session (refresh family) ended by sign-out, revocation, a password
// change, reuse detection or tenant archival: one of its tokens carries a
// revocation reason other than `rotated`. Rotation alone never ends it.
const sessionEndedCache = new LRUCache<string, boolean>({ max: 1_000, ttl: GATE_USER_TTL_MS });

/**
 * Whether the session a gate or access token names (`sid`, the refresh
 * family) has ended. The gate cookie outlives a sign-out in any copy of it,
 * like the access token; this ends its reach into the admin UIs with the
 * session instead of up to 30 minutes later.
 */
export async function isSessionEnded(db: Database, sessionId: string): Promise<boolean> {
  const cached = sessionEndedCache.get(sessionId);
  if (cached !== undefined) return cached;
  const [row] = await db
    .select({ id: refreshTokens.id })
    .from(refreshTokens)
    .where(and(
      eq(refreshTokens.familyId, sessionId),
      isNotNull(refreshTokens.revokedAt),
      or(isNull(refreshTokens.revokedReason), ne(refreshTokens.revokedReason, 'rotated')),
    ))
    .limit(1);
  const ended = row !== undefined;
  sessionEndedCache.set(sessionId, ended);
  return ended;
}

/** Tests only. */
export function _resetGateUserCache(): void {
  gateUserCache.clear();
  sessionEndedCache.clear();
}

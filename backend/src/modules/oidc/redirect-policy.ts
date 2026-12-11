/**
 * Where an OIDC sign-in may send the browser back to, and how the flow is bound
 * to the browser that started it.
 *
 * The callback redirects to the `redirect_uri` the authorize request named,
 * with a sign-in code attached. That URI used to be taken as given, so a link
 * to `/auth/oidc/authorize/<id>?redirect_uri=https://anywhere/` sent a signed-in
 * victim's session there. It is now accepted only when it is the `/login` page
 * of a panel origin the platform knows: the origin the authorize request itself
 * arrived on, the configured admin and tenant panel URLs, or a configured CORS
 * origin. In every overlay the CORS origins are the panels' own origins; they
 * are listed for a request whose Host a proxy rewrote (the Vite dev proxy).
 *
 * The flow needs each panel on the same origin as the API it calls (nginx, or
 * the Vite proxy, forwards `/api`): the binding cookie is a `__Host-` cookie on
 * that origin, and the panel's exchange call sends it same-origin. A panel on
 * another origin than its API could not finish a sign-in.
 */
import type { Database } from '../../db/index.js';
import { systemSettings } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';

export const PANEL_LOGIN_PATH = '/login';

/** Seconds the binding cookie lives — the authorize → callback → exchange window. */
export const OIDC_FLOW_COOKIE_TTL_SECONDS = 600;

function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The set of panel origins a sign-in may return to. */
export function buildAllowedOrigins(
  requestOrigin: string,
  configured: ReadonlyArray<string | null | undefined>,
  corsOrigins: string | undefined,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const candidate of [requestOrigin, ...configured, ...(corsOrigins ?? '').split(',')]) {
    const origin = originOf(candidate);
    if (origin) out.add(origin);
  }
  return out;
}

export async function loadConfiguredPanelUrls(db: Database): Promise<ReadonlyArray<string | null>> {
  const rows = await db.select({
    admin: systemSettings.adminPanelUrl,
    tenant: systemSettings.tenantPanelUrl,
  }).from(systemSettings).limit(1);
  const row = rows[0];
  return row ? [row.admin, row.tenant] : [];
}

function invalidRedirect(): ApiError {
  return new ApiError(
    'INVALID_REDIRECT_URI',
    'redirect_uri must be the /login page of this platform\'s admin or tenant panel',
    400,
  );
}

/**
 * Validate the authorize request's `redirect_uri`; returns the canonical
 * `<origin>/login` to store, or throws 400 INVALID_REDIRECT_URI.
 */
export function validateFrontendRedirect(raw: unknown, allowedOrigins: ReadonlySet<string>): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) throw invalidRedirect();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidRedirect();
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalidRedirect();
  if (url.username || url.password) throw invalidRedirect();
  if (url.pathname !== PANEL_LOGIN_PATH || url.search !== '' || url.hash !== '') throw invalidRedirect();
  if (!allowedOrigins.has(url.origin)) throw invalidRedirect();
  return `${url.origin}${PANEL_LOGIN_PATH}`;
}

/**
 * Name of the cookie that binds one OIDC flow to its browser. Per state, so two
 * tabs signing in at once do not overwrite each other's binding.
 */
export function oidcFlowCookieName(state: string): string {
  return `__Host-insula-oidc-${state.replace(/[^A-Za-z0-9]/g, '').slice(0, 16)}`;
}

/** Set-Cookie value for the binding cookie (maxAge 0 clears it). */
export function oidcFlowCookie(name: string, value: string, maxAgeSeconds: number): string {
  // __Host-: Secure, Path=/, no Domain — the cookie stays on the panel host the
  // flow started on. Lax: it rides the IdP's top-level redirect back to the
  // callback, and the panel's same-origin exchange POST.
  return [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

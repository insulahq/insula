/**
 * Finishing a sign-in: the access JWT, the DB-backed refresh token, the two
 * session cookies and the response body. Password, passkey and
 * password-plus-TOTP sign-ins all end here, so they cannot drift apart.
 */
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PLATFORM_SESSION_COOKIE } from '../../middleware/auth.js';
import { signAccessToken } from './access-token.js';
import {
  issueRefreshToken,
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
} from './refresh-token-service.js';

export const REFRESH_COOKIE = 'platform_refresh';
/**
 * The admin-UI gate cookie (Longhorn, VMUI, the Stalwart web admin). It is
 * the ONLY platform cookie that may span subdomains (SESSION_COOKIE_DOMAIN):
 * the Stalwart web admin lives on its own host. It carries a gate-only token
 * — `use: 'admin_ui_gate'` — that every API verifier refuses
 * (assertAccessToken), so a copy that reaches another subdomain opens the
 * gated UIs for at most its 30 minutes, never the API.
 */
export const ADMIN_UI_GATE_COOKIE = 'platform_ui_gate';
export const ADMIN_UI_GATE_USE = 'admin_ui_gate';
/** The refresh cookie is only ever read by /auth/refresh and /auth/logout. */
const REFRESH_COOKIE_PATH = '/api/v1/auth';
/** Roles some admin UI admits (admin-ui-gate.ts decides which UI). */
const GATE_ROLES: ReadonlySet<string> = new Set(['super_admin', 'admin', 'support', 'billing']);

interface CookieSpec {
  readonly name: string;
  readonly value: string;
  readonly maxAge: number;
  readonly sameSite: 'Lax' | 'Strict';
  readonly path?: string;
  readonly domain?: string;
}

function cookie(spec: CookieSpec): string {
  const parts = [
    `${spec.name}=${spec.value}`,
    `Path=${spec.path ?? '/'}`,
    'HttpOnly',
    'Secure',
    `SameSite=${spec.sameSite}`,
    `Max-Age=${spec.maxAge}`,
  ];
  if (spec.domain) parts.push(`Domain=${spec.domain}`);
  return parts.join('; ');
}

function sharedDomain(): string | undefined {
  const domain = process.env.SESSION_COOKIE_DOMAIN?.trim();
  return domain ? domain : undefined;
}

/**
 * Cookies earlier releases set and this one no longer does: the access and
 * refresh cookies with Domain=<apex> (sent to every subdomain), and the
 * refresh cookie on Path=/. Expired on every sign-in, refresh and sign-out,
 * so a browser does not keep sending them for the rest of their lifetime.
 */
function retiredCookies(): string[] {
  const domain = sharedDomain();
  const out = [cookie({ name: REFRESH_COOKIE, value: '', maxAge: 0, sameSite: 'Lax' })];
  if (domain) {
    out.push(cookie({ name: PLATFORM_SESSION_COOKIE, value: '', maxAge: 0, sameSite: 'Lax', domain }));
    out.push(cookie({ name: REFRESH_COOKIE, value: '', maxAge: 0, sameSite: 'Lax', domain }));
  }
  return out;
}

function gateCookie(value: string, maxAge: number): string {
  return cookie({ name: ADMIN_UI_GATE_COOKIE, value, maxAge, sameSite: 'Lax', domain: sharedDomain() });
}

/**
 * The session cookies. `platform_session` (the access JWT, for the node
 * terminal websocket and the gate on the admin host) and `platform_refresh`
 * are host-only; only the gate cookie may span subdomains.
 */
export function sessionCookies(accessToken: string, refreshToken: string, gateToken: string | null): string[] {
  return [
    cookie({ name: PLATFORM_SESSION_COOKIE, value: accessToken, maxAge: ACCESS_TOKEN_TTL_SECONDS, sameSite: 'Lax' }),
    refreshCookie(refreshToken),
    gateToken ? gateCookie(gateToken, ACCESS_TOKEN_TTL_SECONDS) : gateCookie('', 0),
    ...retiredCookies(),
  ];
}

/** Just the refresh cookie (a password change re-issues only that). */
export function refreshCookie(refreshToken: string): string {
  return cookie({
    name: REFRESH_COOKIE, value: refreshToken, maxAge: REFRESH_TOKEN_TTL_SECONDS,
    sameSite: 'Strict', path: REFRESH_COOKIE_PATH,
  });
}

export function clearedSessionCookies(): string[] {
  return [
    cookie({ name: PLATFORM_SESSION_COOKIE, value: '', maxAge: 0, sameSite: 'Lax' }),
    cookie({ name: REFRESH_COOKIE, value: '', maxAge: 0, sameSite: 'Strict', path: REFRESH_COOKIE_PATH }),
    gateCookie('', 0),
    ...retiredCookies(),
  ];
}

/**
 * The gate-only token for an admin-panel session whose role some admin UI
 * admits; null otherwise (tenant panel, impersonation, read_only).
 */
export function signAdminUiGateToken(
  app: FastifyInstance,
  input: { readonly userId: string; readonly role: string; readonly panel: string; readonly sessionId?: string },
): string | null {
  if (input.panel !== 'admin' || !GATE_ROLES.has(input.role)) return null;
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    sub: input.userId,
    role: input.role,
    panel: 'admin',
    use: ADMIN_UI_GATE_USE,
    iat: now,
    exp: now + ACCESS_TOKEN_TTL_SECONDS,
    jti: crypto.randomUUID(),
  };
  if (input.sessionId) payload.sid = input.sessionId;
  // Not a JwtPayload (no access-token caller may accept it), hence the cast.
  return app.jwt.sign(payload as never);
}

export function setSessionCookies(reply: FastifyReply, accessToken: string, refreshToken: string, gateToken: string | null): void {
  reply.header('Set-Cookie', sessionCookies(accessToken, refreshToken, gateToken));
}

export function clearSessionCookies(reply: FastifyReply): void {
  reply.header('Set-Cookie', clearedSessionCookies());
}

export function pickUserAgent(request: FastifyRequest): string | undefined {
  const ua = request.headers['user-agent'];
  if (typeof ua === 'string') return ua;
  if (Array.isArray(ua)) return ua[0];
  return undefined;
}

export interface SessionUser {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: string;
  readonly panel: string | null;
  readonly tenantId: string | null;
}

export interface SessionResponseData {
  readonly token: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly refreshExpiresIn: number;
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly fullName: string;
    readonly role: string;
    readonly panel: string | null;
    readonly tenantId: string | null;
  };
}

/** Issue the session for a user whose sign-in has fully succeeded. */
export async function issueSession(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  user: SessionUser,
): Promise<SessionResponseData> {
  const panel = (user.panel ?? 'admin') as 'admin' | 'tenant';
  // Refresh token first: its family is the session the access token names.
  const issued = await issueRefreshToken(app.db, {
    userId: user.id,
    panel,
    tenantId: user.tenantId ?? null,
    userAgent: pickUserAgent(request),
    ipAddress: request.ip,
  });
  const accessToken = signAccessToken(app, {
    userId: user.id,
    role: user.role,
    panel,
    tenantId: user.tenantId,
    sessionId: issued.familyId,
  });
  setSessionCookies(reply, accessToken, issued.token, signAdminUiGateToken(app, {
    userId: user.id, role: user.role, panel, sessionId: issued.familyId,
  }));
  return {
    token: accessToken,
    refreshToken: issued.token,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    refreshExpiresIn: REFRESH_TOKEN_TTL_SECONDS,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      panel: user.panel,
      tenantId: user.tenantId,
    },
  };
}

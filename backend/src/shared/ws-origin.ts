import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError } from './errors.js';
import { buildAllowedOrigins, loadConfiguredPanelUrls } from '../modules/oidc/redirect-policy.js';

/**
 * Whether a browser's WebSocket `Origin` belongs to the platform: the host
 * the request came in on (the panels proxy /api/ with `Host: $host`), a
 * configured panel URL, or a CORS origin. A request with no Origin is not
 * from a browser page (CLI, harness) and is left to the route's own auth.
 */
export function isAllowedWsOrigin(
  origin: string | undefined,
  requestHost: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (origin === undefined) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (requestHost && parsed.host === requestHost.toLowerCase()) return true;
  return allowedOrigins.has(parsed.origin);
}

/**
 * preValidation hook for WebSocket routes: refuses the upgrade (403) when a
 * browser page from another origin opens the socket. Defence in depth — the
 * routes authenticate with a token a foreign page cannot read — so a page
 * elsewhere cannot ride a session cookie into a socket.
 */
export function wsOriginGuard(app: FastifyInstance) {
  return async (request: FastifyRequest): Promise<void> => {
    const raw = request.headers.origin;
    const origin = Array.isArray(raw) ? raw[0] : raw;
    const host = request.headers.host;
    if (isAllowedWsOrigin(origin, host, new Set())) return;
    const allowed = buildAllowedOrigins('', await loadConfiguredPanelUrls(app.db), app.config?.CORS_ORIGINS);
    if (isAllowedWsOrigin(origin, host, allowed)) return;
    request.log.warn({ origin, host }, 'websocket upgrade refused: foreign Origin');
    throw new ApiError('ORIGIN_NOT_ALLOWED', 'This connection must be opened from the platform panels', 403);
  };
}

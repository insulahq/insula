/**
 * A request URL with its credentials taken out, for logs.
 *
 * Some links carry a credential in the URL because a browser navigation
 * cannot send an Authorization header — a download link, an app-preview
 * session, a WebSocket's token. Anyone who can read logs could use one
 * before it expires, so the access log never holds them. The panel nginx
 * does the same for its own log (frontend/access-log.conf).
 */

/** Path prefixes whose next segment is a credential. */
const TOKEN_PATH = /(\/api\/v1\/(?:system-backup\/secrets\/download|admin\/tenant-bundles\/exports|preview))\/[^/?#]+/;

/**
 * Query parameters that carry one: a WebSocket's single-use `token` and
 * access `jwt`, a sign-in hand-off code, an OAuth `code`/`state`. `replica`
 * names a pod and has no value in a log.
 */
const TOKEN_QUERY = /([?&])(token|jwt|replica|code|state|login_code|oidc_code|access_token|refresh_token)=([^&#]*)/gi;

export function redactUrl(url: string): string {
  return url.replace(TOKEN_PATH, '$1/[REDACTED]').replace(TOKEN_QUERY, '$1$2=[REDACTED]');
}

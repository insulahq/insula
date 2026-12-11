import type { ImpersonationExchangeResponseData, SessionResponseData } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';
import type { AuthUser } from '@/hooks/use-auth';

/**
 * The tenant panel is entered from another sign-in leg with a single-use code
 * in the /login URL, never a token:
 *   - `oidc_code`  — an SSO callback; redeemable only by this browser (its
 *                    binding cookie). Yields a full session.
 *   - `login_code` — an operator's "Login as tenant"; yields the one-hour
 *                    impersonation token and no refresh token.
 */
export interface HandedOverSession {
  readonly token: string;
  readonly refreshToken: string | null;
  readonly user: AuthUser;
}

export async function exchangeOidcCode(code: string): Promise<HandedOverSession> {
  const res = await apiFetch<{ data: SessionResponseData }>(
    '/api/v1/auth/oidc/exchange',
    { method: 'POST', body: JSON.stringify({ code }) },
  );
  return { token: res.data.token, refreshToken: res.data.refreshToken, user: res.data.user };
}

export async function exchangeImpersonationCode(code: string): Promise<HandedOverSession> {
  const res = await apiFetch<{ data: ImpersonationExchangeResponseData }>(
    '/api/v1/auth/impersonation/exchange',
    { method: 'POST', body: JSON.stringify({ code }) },
  );
  return { token: res.data.token, refreshToken: null, user: res.data.user };
}

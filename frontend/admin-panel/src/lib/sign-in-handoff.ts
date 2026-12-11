import type { SessionResponseData } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';
import type { AuthUser } from '@/hooks/use-auth';

/**
 * Trade the single-use sign-in code an OIDC callback put in the /login URL for
 * the session. The redirect never carries a token: the code is worthless once
 * redeemed, and only this browser (its binding cookie) can redeem it.
 */
export interface HandedOverSession {
  readonly token: string;
  readonly refreshToken: string;
  readonly user: AuthUser;
}

export async function exchangeOidcCode(code: string): Promise<HandedOverSession> {
  const res = await apiFetch<{ data: SessionResponseData }>('/api/v1/auth/oidc/exchange', {
    method: 'POST',
    body: JSON.stringify({ code }),
  });
  return { token: res.data.token, refreshToken: res.data.refreshToken, user: res.data.user };
}

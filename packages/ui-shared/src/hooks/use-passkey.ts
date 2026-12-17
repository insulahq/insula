import { useCallback, useEffect, useState } from 'react';
import {
  startRegistration,
  startAuthentication,
  browserSupportsWebAuthn,
} from '@simplewebauthn/browser';
import type { PasskeySummary, PasskeyMode } from '@insula/api-contracts';
import { apiFetch } from '@insula/panel-api';

/**
 * Passkeys for the signed-in user of `panel`, which the API needs to pick the
 * relying party and the account kind. Provides:
 *   • register(nickname)       — enroll a new passkey on the current user
 *   • loginUserless()          — sign in with passkey only (no email field)
 *   • list / remove / setMode  — manage existing credentials
 *
 * Backend-aligned errors propagate via the apiFetch ApiError envelope.
 */
export function usePasskey(panel: 'admin' | 'tenant') {
  const [supported, setSupported] = useState<boolean>(false);

  useEffect(() => {
    setSupported(typeof window !== 'undefined' && browserSupportsWebAuthn());
  }, []);

  /** Enroll a new credential. Caller must already be logged in. */
  const register = useCallback(async (nickname: string) => {
    const optionsResp = await apiFetch<{ data: unknown }>('/api/v1/auth/passkey/registration/options', {
      method: 'POST',
      body: JSON.stringify({ panel }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const attResp = await startRegistration({ optionsJSON: optionsResp.data as any });
    const verifyResp = await apiFetch<{ data: { id: string; nickname: string } }>('/api/v1/auth/passkey/registration/verify', {
      method: 'POST',
      body: JSON.stringify({ panel, response: attResp, nickname }),
    });
    return verifyResp.data;
  }, [panel]);

  /** Userless login. Browser shows passkey picker; no email needed. */
  const loginUserless = useCallback(async () => {
    const optionsResp = await apiFetch<{ data: unknown }>('/api/v1/auth/passkey/login/options', {
      method: 'POST',
      body: JSON.stringify({ panel }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const assertion = await startAuthentication({ optionsJSON: optionsResp.data as any });
    const verifyResp = await apiFetch<{
      data: {
        token: string;
        refreshToken: string;
        user: {
          id: string; email: string; fullName: string; role: string;
          panel?: string; tenantId?: string | null;
        };
      };
    }>('/api/v1/auth/passkey/login/verify', {
      method: 'POST',
      body: JSON.stringify({ panel, response: assertion }),
    });
    return verifyResp.data;
  }, [panel]);

  /** List the current user's passkeys + their mode. */
  const list = useCallback(async (): Promise<{ passkeys: PasskeySummary[]; mode: PasskeyMode }> => {
    const resp = await apiFetch<{ data: { passkeys: PasskeySummary[]; mode: PasskeyMode } }>('/api/v1/auth/passkey');
    return resp.data;
  }, []);

  /** Remove a passkey by id. */
  const remove = useCallback(async (id: string) => {
    await apiFetch(`/api/v1/auth/passkey/${id}`, { method: 'DELETE' });
  }, []);

  /** Switch passkey mode for the current user. */
  const setMode = useCallback(async (mode: PasskeyMode) => {
    await apiFetch('/api/v1/auth/passkey-mode', {
      method: 'PATCH',
      body: JSON.stringify({ mode }),
    });
  }, []);

  return { supported, register, loginUserless, list, remove, setMode };
}

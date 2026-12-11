/**
 * "Login as tenant" from an admin link lands on the page the link was about
 * (`next`), and only ever on a page of this panel.
 */
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Login from '../pages/Login';
import { apiFetch } from '@/lib/api-client';

vi.mock('@/lib/api-client', () => ({
  API_BASE: 'http://localhost:3000',
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(public readonly status: number, public readonly code: string, message: string) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

const USER = { id: 'u1', email: 'owner@example.test', role: 'tenant_admin', panel: 'tenant', tenantId: 't1' };

/** API answers: the panel's auth status, and the two hand-off exchanges. */
function apiAnswers(exchange: (path: string, body: unknown) => Promise<unknown>) {
  vi.mocked(apiFetch).mockImplementation(((path: string, init?: RequestInit) => {
    if (path.endsWith('/exchange')) return exchange(path, JSON.parse(String(init?.body ?? '{}')));
    return Promise.resolve({ data: { localAuthEnabled: true, providers: [] } });
  }) as typeof apiFetch);
}

function renderAt(url: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/" element={<p>Home page</p>} />
          <Route path="/email/:tab?" element={<p>Email page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  apiAnswers((path) => Promise.resolve(path.includes('/impersonation/')
    ? { data: { token: 'imp-jwt', user: USER, impersonatedBy: 'staff', expiresIn: 3600 } }
    : { data: { token: 'access-jwt', refreshToken: 'refresh', user: USER } }));
});

const exchangeCalls = () => vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).endsWith('/exchange'));

describe('impersonation login', () => {
  it('trades the one-time code and lands on the page named by next', async () => {
    renderAt(`/login?login_code=code-1&next=${encodeURIComponent('/email/mailboxes?mailbox=m1')}`);
    expect(await screen.findByText('Email page')).toBeInTheDocument();
    expect(exchangeCalls()).toHaveLength(1);
    const [path, init] = exchangeCalls()[0]!;
    expect(path).toBe('/api/v1/auth/impersonation/exchange');
    expect(JSON.parse(String(init?.body))).toEqual({ code: 'code-1' });
    expect(localStorage.getItem('auth_token')).toBe('imp-jwt');
    // An impersonation has no refresh token: it ends when the hour is up.
    expect(localStorage.getItem('auth_refresh_token')).toBeNull();
  });

  it('lands on the home page without next', async () => {
    renderAt('/login?login_code=code-1');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('never follows a next that leaves this panel', async () => {
    renderAt(`/login?login_code=code-1&next=${encodeURIComponent('//evil.example/steal')}`);
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('says so, and signs nobody in, when the code was already used or expired', async () => {
    const { ApiError } = await import('@/lib/api-client');
    apiAnswers(() => Promise.reject(new ApiError(401, 'SIGN_IN_LINK_INVALID', 'This sign-in link is invalid or has expired. Sign in again.')));
    renderAt('/login?login_code=spent');
    expect(await screen.findByText(/invalid or has expired/)).toBeInTheDocument();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it('no longer signs in from a token in the URL (the retired link shape)', async () => {
    renderAt(`/login?token=attacker-jwt&user=${encodeURIComponent(JSON.stringify(USER))}`);
    expect(await screen.findByRole('button', { name: /sign in/i })).toBeInTheDocument();
    expect(screen.queryByText('Home page')).toBeNull();
    expect(localStorage.getItem('auth_token')).toBeNull();
    expect(exchangeCalls()).toHaveLength(0);
  });
});

describe('SSO sign-in', () => {
  it('trades oidc_code for a full session', async () => {
    renderAt('/login?oidc_code=code-2');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    const [path] = exchangeCalls()[0]!;
    expect(path).toBe('/api/v1/auth/oidc/exchange');
    expect(localStorage.getItem('auth_token')).toBe('access-jwt');
    expect(localStorage.getItem('auth_refresh_token')).toBe('refresh');
  });
});

/**
 * The admin panel is entered from the SSO callback with a single-use code
 * (`oidc_code`), never a token in the URL; break-glass yields a full session.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Login from '../pages/Login';
import { apiFetch, ApiError } from '@/lib/api-client';
import { useAuth } from '@/hooks/use-auth';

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

const mockApiFetch = vi.mocked(apiFetch);
const USER = { id: 'u1', email: 'ops@example.test', fullName: 'Ops', role: 'admin' };

function renderAt(url: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/" element={<p>Dashboard</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const calls = (path: string) => mockApiFetch.mock.calls.filter(([url]) => url === path);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useAuth.setState({ token: null, refreshToken: null, user: null, isAuthenticated: false } as never);
  mockApiFetch.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/oidc/exchange') return { data: { token: 'access-jwt', refreshToken: 'refresh', user: USER } };
    if (url === '/api/v1/auth/break-glass') {
      return { data: { token: 'bg-jwt', refreshToken: 'bg-refresh', user: { ...USER, role: 'super_admin' }, breakGlass: true } };
    }
    return { data: { localAuthEnabled: true, providers: [] } };
  });
});

describe('SSO hand-off', () => {
  it('trades oidc_code once for a full session', async () => {
    renderAt('/login?oidc_code=code-1');
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(calls('/api/v1/auth/oidc/exchange')).toHaveLength(1);
    expect(JSON.parse(String(calls('/api/v1/auth/oidc/exchange')[0]![1]?.body))).toEqual({ code: 'code-1' });
    expect(localStorage.getItem('auth_token')).toBe('access-jwt');
    expect(localStorage.getItem('auth_refresh_token')).toBe('refresh');
  });

  it('shows why when the code is spent, and signs nobody in', async () => {
    mockApiFetch.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/oidc/exchange') {
        throw new ApiError(401, 'SIGN_IN_LINK_INVALID', 'This sign-in link is invalid or has expired. Sign in again.');
      }
      return { data: { localAuthEnabled: true, providers: [] } };
    });
    renderAt('/login?oidc_code=spent');
    expect(await screen.findByText(/invalid or has expired/)).toBeInTheDocument();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it('ignores a token in the URL (the retired callback shape)', async () => {
    renderAt(`/login?token=attacker-jwt&user=${encodeURIComponent(JSON.stringify(USER))}`);
    await waitFor(() => expect(screen.getByTestId('email-input')).toBeInTheDocument());
    expect(screen.queryByText('Dashboard')).toBeNull();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });
});

describe('break-glass', () => {
  it('stores the refresh token too, so the emergency session renews and can be revoked', async () => {
    renderAt('/login?emergency=true');
    await waitFor(() => expect(screen.getByTestId('break-glass-form')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('email-input'), { target: { value: 'ops@example.test' } });
    fireEvent.change(screen.getByTestId('password-input'), { target: { value: 'pw' } });
    fireEvent.change(screen.getByTestId('break-glass-secret-input'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByTestId('break-glass-button'));
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(localStorage.getItem('auth_token')).toBe('bg-jwt');
    expect(localStorage.getItem('auth_refresh_token')).toBe('bg-refresh');
  });
});

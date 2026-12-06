import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import PlansPage from '../pages/platform/PlansPage';
import { apiFetch } from '@/lib/api-client';

/**
 * Editing a plan's storage reaches the tenants that follow the plan. A smaller
 * size they would be left over is refused (409); the form then offers to keep
 * them at their size. A larger size grows their volumes, and the form says so,
 * with a retry for a tenant whose grow did not start.
 */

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

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { readonly children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    );
  };
}

const plan = {
  id: 'p1', code: 'big', name: 'Big', description: null,
  cpuTier: null, cpuBurstCores: '1.00',
  memoryLimit: '1.00', storageLimit: '3.00', bandwidthGbLimit: 100,
  monthlyPriceUsd: '5.00', maxSubUsers: 3, maxMailboxes: 50, maxApplications: 5,
  maxMailboxSizeMb: 1024, emailHourlySendLimit: 50, emailDailySendLimit: 100,
  allowCustomContainers: false, status: 'active',
};

const shrinkError = Object.assign(new Error('2 tenants on this plan have 3 GiB of storage'), {
  code: 'PLAN_STORAGE_SHRINK_AFFECTS_TENANTS',
  details: { tenantCount: 2, tenants: [{ id: 't1', name: 'Alpha' }, { id: 't2', name: 'Beta' }], currentGi: 3, targetGi: 2 },
});

const writes = () => mockApiFetch.mock.calls
  .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PATCH' || (init as { method?: string } | undefined)?.method === 'POST')
  .map(([url, init]) => ({ url: url as string, body: JSON.parse((init as { body?: string }).body ?? '{}') as Record<string, unknown> }));

async function editStorage(value: string) {
  render(<PlansPage />, { wrapper: createWrapper() });
  fireEvent.click(await screen.findByTestId('edit-plan-p1'));
  fireEvent.change(screen.getByTestId('plan-storage-input'), { target: { value } });
  fireEvent.submit(screen.getByTestId('edit-plan-form'));
}

describe('PlansPage — a storage edit reaches the tenants on the plan', () => {
  beforeEach(() => { mockApiFetch.mockReset(); });

  it('a refused smaller size offers to keep the tenants at theirs, and sends that', async () => {
    let patches = 0;
    mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PATCH') {
        patches += 1;
        if (patches === 1) throw shrinkError;
        return { data: { ...plan, storageLimit: '2.00', tenantStorage: { grown: 0, kept: 2, failed: [] } } };
      }
      return { data: url.includes('/plans') ? [plan] : {} };
    });
    await editStorage('2');

    const confirm = await screen.findByTestId('plan-storage-shrink');
    expect(confirm).toHaveTextContent('2 tenants on this plan have 3 GiB of storage');
    expect(screen.getByTestId('plan-storage-shrink-tenants')).toHaveTextContent('Alpha, Beta');
    // The refusal replaces the save buttons, and no red error is shown for it.
    expect(screen.queryByTestId('submit-plan')).toBeNull();
    expect(screen.queryByText(/^2 tenants on this plan have 3 GiB of storage$/)).toBeNull();

    fireEvent.click(screen.getByTestId('plan-storage-keep'));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[0].body).not.toHaveProperty('keep_tenant_storage');
    expect(writes()[1].body).toMatchObject({ storage_limit: '2', keep_tenant_storage: true });
    expect(await screen.findByTestId('plan-storage-kept')).toHaveTextContent('2 tenants keep their current storage');
  });

  it('editing the form after a refusal drops the stale confirmation', async () => {
    mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PATCH') throw shrinkError;
      return { data: url.includes('/plans') ? [plan] : {} };
    });
    await editStorage('2');
    await screen.findByTestId('plan-storage-shrink');
    fireEvent.change(screen.getByTestId('plan-storage-input'), { target: { value: '1' } });
    await waitFor(() => expect(screen.queryByTestId('plan-storage-shrink')).toBeNull());
    expect(screen.getByTestId('submit-plan')).toBeInTheDocument();
  });

  it('a larger size reports the growing volumes and retries one that did not start', async () => {
    mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PATCH') {
        return { data: { ...plan, storageLimit: '5.00', tenantStorage: { grown: 1, kept: 0, failed: [{ tenantId: 't2', name: 'Beta', reason: 'another storage operation is running' }] } } };
      }
      if (init?.method === 'POST') return { data: { operationId: 'op-1' } };
      return { data: url.includes('/plans') ? [plan] : {} };
    });
    await editStorage('5');

    expect(await screen.findByTestId('plan-storage-grown')).toHaveTextContent('The volume of 1 tenant on this plan is growing to 5 GiB');
    expect(screen.getByTestId('plan-storage-failed')).toHaveTextContent('Beta');
    fireEvent.click(screen.getByTestId('plan-storage-retry-t2'));
    await waitFor(() => expect(writes().some((w) => w.url.endsWith('/admin/tenants/t2/storage/resize'))).toBe(true));
    expect(writes().find((w) => w.url.endsWith('/storage/resize'))?.body).toEqual({ newMib: 5120, growOnly: true });
    expect(await screen.findByText('growing')).toBeInTheDocument();
  });

  it('a save that touches no tenant closes the form as before', async () => {
    mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PATCH') return { data: { ...plan, name: 'Bigger' } };
      return { data: url.includes('/plans') ? [plan] : {} };
    });
    render(<PlansPage />, { wrapper: createWrapper() });
    fireEvent.click(await screen.findByTestId('edit-plan-p1'));
    fireEvent.change(screen.getByTestId('plan-name-input'), { target: { value: 'Bigger' } });
    fireEvent.submit(screen.getByTestId('edit-plan-form'));
    await waitFor(() => expect(screen.queryByTestId('edit-plan-form')).toBeNull());
    expect(screen.queryByTestId('plan-storage-result')).toBeNull();
  });
});

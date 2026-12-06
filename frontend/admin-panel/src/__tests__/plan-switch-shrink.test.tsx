import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PlanCompare } from '../components/tenant-detail/LimitsTab';
import { apiFetch, ApiError } from '@/lib/api-client';

vi.mock('@/lib/api-client', () => ({
  API_BASE: 'http://localhost:3000',
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
      public readonly details?: Record<string, unknown>,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

const mockApiFetch = vi.mocked(apiFetch);

function plan(id: string, code: string, storageLimit: string) {
  return {
    id, code, name: code.toUpperCase(), status: 'active', monthlyPriceUsd: '10', cpuTier: 'high', cpuBurstCores: '1',
    memoryLimit: '1', storageLimit, bandwidthGbLimit: 100, maxMailboxes: 5, maxApplications: 5,
    emailDailySendLimit: 100, maxSubUsers: 2,
  };
}
const big = plan('p-big', 'big', '20');
const small = plan('p-small', 'small', '10');
const tenant = { id: 't1', name: 'Example Ltd' };

function renderCompare(onStorageOperation = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <PlanCompare
        tenant={tenant as never} tenantId="t1" plans={[big, small] as never} current={big as never}
        usage={{}} currency="USD" onStorageOperation={onStorageOperation}
      />
    </QueryClientProvider>,
  );
  return onStorageOperation;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('switching to a plan with less storage', () => {
  it('asks to confirm the shrink, then sends it confirmed and opens the resize progress', async () => {
    mockApiFetch
      .mockRejectedValueOnce(new ApiError(409, 'STORAGE_RESIZE_REQUIRED', 'Shrinking storage is destructive', { currentGi: 20, targetGi: 10 }))
      .mockResolvedValueOnce({ data: { tenant_id: 't1', plan: small, storage_operation_id: 'op-1' } });
    const onStorageOperation = renderCompare();

    fireEvent.click(screen.getByTestId('switch-plan-small'));
    fireEvent.click(screen.getByTestId('switch-plan-confirm'));
    expect(await screen.findByTestId('switch-plan-shrink')).toHaveTextContent('from 20 GiB to 10 GiB');
    expect(screen.getByTestId('switch-plan-confirm')).toHaveTextContent('Shrink storage and move to SMALL');
    expect(JSON.parse(String(mockApiFetch.mock.calls[0]?.[1]?.body))).not.toHaveProperty('confirm_destructive_shrink');

    fireEvent.click(screen.getByTestId('switch-plan-confirm'));
    await waitFor(() => expect(onStorageOperation).toHaveBeenCalledWith('op-1', true));
    expect(JSON.parse(String(mockApiFetch.mock.calls[1]?.[1]?.body))).toMatchObject({ plan_id: 'p-small', confirm_destructive_shrink: true });
    expect(screen.queryByTestId('switch-plan-dialog')).toBeNull();
  });

  it('opens the progress of a grow the switch started, as not destructive', async () => {
    mockApiFetch.mockResolvedValueOnce({ data: { tenant_id: 't1', plan: big, storage_operation_id: 'op-2' } });
    const onStorageOperation = renderCompare();
    fireEvent.click(screen.getByTestId('switch-plan-small'));
    fireEvent.click(screen.getByTestId('switch-plan-confirm'));
    await waitFor(() => expect(onStorageOperation).toHaveBeenCalledWith('op-2', false));
  });

  it('shows any other refusal in the dialog and offers no shrink', async () => {
    mockApiFetch.mockRejectedValueOnce(new ApiError(409, 'STORAGE_OPERATION_IN_PROGRESS', 'A storage operation is running'));
    const onStorageOperation = renderCompare();
    fireEvent.click(screen.getByTestId('switch-plan-small'));
    fireEvent.click(screen.getByTestId('switch-plan-confirm'));
    expect(await screen.findByText(/A storage operation is running/)).toBeInTheDocument();
    expect(screen.queryByTestId('switch-plan-shrink')).toBeNull();
    expect(onStorageOperation).not.toHaveBeenCalled();
  });
});

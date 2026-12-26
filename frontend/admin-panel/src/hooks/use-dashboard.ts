import type { ApiEnvelope, DashboardResponse, PlatformStatus } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function usePlatformStatus() {
  return useQuery({
    queryKey: ['platform-status'],
    queryFn: () => apiFetch<{ data: PlatformStatus }>('/api/v1/admin/status'),
    refetchInterval: 30_000,
  });
}

export function useDashboardMetrics() {
  return useQuery({
    queryKey: ['dashboard-metrics'],
    queryFn: () => apiFetch<ApiEnvelope<DashboardResponse>>('/api/v1/admin/dashboard'),
    refetchInterval: 60_000,
  });
}

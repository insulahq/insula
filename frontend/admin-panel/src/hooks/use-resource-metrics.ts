import type { TenantResourceMetrics } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

// Bulk fetch metrics for all tenants shown in list
export function useAllTenantMetrics(tenantIds: readonly string[]) {
  return useQuery({
    queryKey: ['all-tenant-metrics', ...tenantIds],
    queryFn: () => apiFetch<{ data: Record<string, TenantResourceMetrics | null> }>(
      `/api/v1/admin/tenants/resource-metrics?ids=${tenantIds.join(',')}`
    ),
    enabled: tenantIds.length > 0,
    staleTime: 60_000,
  });
}

export function useTenantMetrics(tenantId: string | undefined) {
  return useQuery({
    queryKey: ['tenant-metrics', tenantId],
    queryFn: () => apiFetch<{ data: TenantResourceMetrics }>(`/api/v1/tenants/${tenantId}/resource-metrics`),
    enabled: Boolean(tenantId),
    staleTime: 60_000,
  });
}

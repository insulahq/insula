import type { TenantResourceAvailability } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

/** Tenant-facing labels for the three shares. */
export const CPU_TIER_LABEL: Record<'normal' | 'high' | 'highest', string> = {
  normal: 'Normal',
  high: 'High',
  highest: 'Highest',
};


export function useResourceAvailability(tenantId: string | undefined) {
  return useQuery({
    queryKey: ['resource-availability', tenantId],
    queryFn: () => apiFetch<{ data: TenantResourceAvailability }>(
      `/api/v1/tenants/${tenantId}/resource-availability`
    ),
    enabled: Boolean(tenantId),
    staleTime: 30_000,
  });
}

import type { ApiEnvelope, CapacityCheckResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function useCapacityCheck(cpu: string, memory: string, storage: string, enabled = true) {
  return useQuery({
    queryKey: ['capacity-check', cpu, memory, storage],
    queryFn: () =>
      apiFetch<ApiEnvelope<CapacityCheckResponse>>('/api/v1/admin/platform/capacity-check', {
        method: 'POST',
        body: JSON.stringify({ cpu, memory, storage }),
      }),
    enabled,
    staleTime: 30_000,
  });
}

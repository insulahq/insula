import type { ApiEnvelope, HealthResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function useHealth() {
  return useQuery({
    queryKey: ['health'],
    queryFn: () => apiFetch<ApiEnvelope<HealthResponse>>('/api/v1/admin/health'),
    refetchInterval: 60_000,
  });
}

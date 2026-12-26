import type { HostingPlan, RegionResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function usePlans() {
  return useQuery({
    queryKey: ['plans'],
    queryFn: () => apiFetch<{ data: readonly HostingPlan[] }>('/api/v1/plans'),
    staleTime: 300_000,
  });
}

export function useRegions() {
  return useQuery({
    queryKey: ['regions'],
    queryFn: () => apiFetch<{ data: readonly RegionResponse[] }>('/api/v1/regions'),
    staleTime: 300_000,
  });
}

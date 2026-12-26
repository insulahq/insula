import { useQuery } from '@tanstack/react-query';
import type { PodCapacity, PodEntry, PodsResponse } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

export type { PodEntry, PodCapacity };

export function usePods() {
  return useQuery({
    queryKey: ['admin', 'pods'],
    queryFn: () => apiFetch<{ data: PodsResponse }>('/api/v1/admin/pods'),
    refetchInterval: 15_000,
  });
}

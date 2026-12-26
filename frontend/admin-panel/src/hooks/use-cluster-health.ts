import type { ComponentReadiness, NodeSubsystemReport } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function useClusterHealth() {
  return useQuery({
    queryKey: ['cluster-health'],
    queryFn: () => apiFetch<{ data: { components: readonly ComponentReadiness[] } }>('/api/v1/admin/cluster-health'),
    refetchInterval: 30_000,
  });
}

export function useNodeSubsystemHealth() {
  return useQuery({
    queryKey: ['cluster-health', 'nodes'],
    queryFn: () => apiFetch<{ data: { nodes: readonly NodeSubsystemReport[] } }>('/api/v1/admin/cluster-health/nodes'),
    refetchInterval: 60_000,
  });
}

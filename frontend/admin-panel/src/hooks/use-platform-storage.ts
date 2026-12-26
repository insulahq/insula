import type { ApiEnvelope, PlatformStorageInventory } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function usePlatformStorage() {
  return useQuery({
    queryKey: ['platform-storage'],
    queryFn: async () => {
      const res = await apiFetch<ApiEnvelope<PlatformStorageInventory>>('/api/v1/admin/platform/storage');
      return res.data;
    },
    // Longhorn state doesn't change fast; 30s staleness is plenty.
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 ? 2 : 1)} ${units[i]}`;
}

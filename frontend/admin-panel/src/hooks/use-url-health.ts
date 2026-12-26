import type { UrlHealthResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

/**
 * Polls the health endpoint every 30s (server caches 60s, so this is a safe
 * cadence). Refetches eagerly when the user returns to the tab so the badge
 * doesn't go stale during a long idle.
 */
export function useUrlHealth() {
  return useQuery({
    queryKey: ['url-health'],
    queryFn: () => apiFetch<{ data: UrlHealthResponse }>('/api/v1/admin/system-settings/url-health'),
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    staleTime: 15_000,
    select: (res) => res.data,
  });
}

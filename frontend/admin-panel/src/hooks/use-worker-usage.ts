import type { ApiEnvelope, WorkerUsageResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

/** Powers the worker selector in the Placement card, to pick the server with the most headroom. */
export function useWorkerUsageSummary() {
  return useQuery({
    queryKey: ['worker-usage-summary'],
    queryFn: () => apiFetch<ApiEnvelope<readonly WorkerUsageResponse[]>>('/api/v1/admin/nodes/worker-usage-summary'),
    // Usage drifts; 30s cache is enough for an interactive dropdown.
    staleTime: 30_000,
  });
}

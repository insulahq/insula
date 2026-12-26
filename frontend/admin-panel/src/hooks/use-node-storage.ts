import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiEnvelope, NodeStorageResponse, PatchNodeDiskRequest } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

export function useNodeStorage(name: string | undefined) {
  return useQuery({
    queryKey: ['node-storage', name],
    queryFn: () => {
      if (!name) throw new Error('useNodeStorage called without a name');
      return apiFetch<ApiEnvelope<NodeStorageResponse>>(
        `/api/v1/admin/nodes/${encodeURIComponent(name)}/storage`,
      );
    },
    enabled: Boolean(name),
    staleTime: 15_000,
  });
}

/** Wire shape from @insula/api-contracts. */
type PatchDiskInput = PatchNodeDiskRequest;

export function usePatchNodeDisk(nodeName: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ diskKey, input }: { diskKey: string; input: PatchDiskInput }) =>
      apiFetch<{ data: { nodeName: string; diskKey: string } & PatchDiskInput }>(
        `/api/v1/admin/nodes/${encodeURIComponent(nodeName)}/storage/${encodeURIComponent(diskKey)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(input),
        },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['node-storage', nodeName] });
    },
  });
}

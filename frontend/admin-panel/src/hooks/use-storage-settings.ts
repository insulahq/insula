import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { StorageLifecycleSettingsRequest, StorageLifecycleSettingsResponse } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

/** Wire shape from @insula/api-contracts. */
type StorageLifecycleSettingsUpdate = StorageLifecycleSettingsRequest;

export function useStorageLifecycleSettings() {
  return useQuery({
    queryKey: ['storage-lifecycle-settings'],
    queryFn: () => apiFetch<{ data: StorageLifecycleSettingsResponse }>('/api/v1/admin/settings/storage-lifecycle'),
  });
}

export function useUpdateStorageLifecycleSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: StorageLifecycleSettingsUpdate) =>
      apiFetch<{ data: StorageLifecycleSettingsResponse }>('/api/v1/admin/settings/storage-lifecycle', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['storage-lifecycle-settings'] });
    },
  });
}

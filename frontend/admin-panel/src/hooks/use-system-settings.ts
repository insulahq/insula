import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { SystemSettingsResponse, UpdateSystemSettingsRequest } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

export function useSystemSettings() {
  return useQuery({
    queryKey: ['system-settings'],
    queryFn: () => apiFetch<{ data: SystemSettingsResponse }>('/api/v1/admin/system-settings'),
    staleTime: 60_000,
  });
}

export function useUpdateSystemSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateSystemSettingsRequest) =>
      apiFetch<{ data: SystemSettingsResponse }>('/api/v1/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['system-settings'] });
    },
  });
}

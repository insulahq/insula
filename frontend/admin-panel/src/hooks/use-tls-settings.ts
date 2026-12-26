import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type { ApiEnvelope, TlsSettingsResponse } from '@insula/api-contracts';

export function useTlsSettings() {
  return useQuery({
    queryKey: ['tls-settings'],
    queryFn: () => apiFetch<ApiEnvelope<TlsSettingsResponse>>('/api/v1/admin/tls-settings'),
    staleTime: 60_000,
  });
}

export function useUpdateTlsSettings() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { clusterIssuerName?: string; autoTlsEnabled?: boolean }) =>
      apiFetch<ApiEnvelope<TlsSettingsResponse>>('/api/v1/admin/tls-settings', {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['tls-settings'] });
    },
  });
}

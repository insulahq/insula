import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type { ApiEnvelope, UpdateWebmailSettingsRequest, UpdateWebmailSettingsResponse, WebmailSettingsResponse } from '@insula/api-contracts';

export function useWebmailSettings() {
  return useQuery({
    queryKey: ['webmail-settings'],
    queryFn: () => apiFetch<ApiEnvelope<WebmailSettingsResponse>>('/api/v1/admin/webmail-settings'),
    staleTime: 60_000,
  });
}

// UpdateWebmailSettingsRequest comes from @insula/api-contracts (updateWebmailSettingsSchema) — the shape the backend parses with.

/**
 * Changing `defaultWebmailEngine` starts a background task: the answer carries
 * its `taskId`, and MailTaskProgressModal follows it.
 */
export function useUpdateWebmailSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateWebmailSettingsRequest) =>
      apiFetch<ApiEnvelope<UpdateWebmailSettingsResponse>>('/api/v1/admin/webmail-settings', {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['webmail-settings'] });
      // Bump the task-center chip immediately when the engine-flip task is
      // emitted — otherwise the operator waits up to 30s for the next poll.
      queryClient.invalidateQueries({ queryKey: ['task-center', 'me'] });
    },
  });
}

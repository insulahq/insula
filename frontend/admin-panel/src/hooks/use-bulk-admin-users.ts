import type { ApiEnvelope, BulkIdResult } from '@insula/api-contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function useBulkDeleteAdminUsers() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userIds: readonly string[]) =>
      apiFetch<ApiEnvelope<BulkIdResult>>('/api/v1/admin/users/bulk', {
        method: 'DELETE',
        body: JSON.stringify({ user_ids: userIds }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    },
  });
}

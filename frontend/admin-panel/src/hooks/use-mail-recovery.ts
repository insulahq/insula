import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  ApiEnvelope,
  MailRecoverResponse,
  MailRecoveryStatusResponse,
} from '@insula/api-contracts';

const KEY = ['mail', 'recovery-status'] as const;

export function useMailRecoveryStatus() {
  return useQuery({
    queryKey: KEY,
    queryFn: () => apiFetch<ApiEnvelope<MailRecoveryStatusResponse>>('/api/v1/admin/mail/recovery-status'),
    staleTime: 10_000,
    refetchInterval: 15_000,
    retry: false,
  });
}

export function useStartMailRecover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ targetNode, confirmTargetNode }: {
      targetNode: string;
      confirmTargetNode: string;
    }) =>
      apiFetch<ApiEnvelope<MailRecoverResponse>>('/api/v1/admin/mail/recover', {
        method: 'POST',
        body: JSON.stringify({ targetNode, confirmTargetNode }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEY });
      void qc.invalidateQueries({ queryKey: ['mail', 'placement'] });
      void qc.invalidateQueries({ queryKey: ['mail', 'health'] });
    },
  });
}

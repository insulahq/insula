import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  ApiEnvelope,
  MailDriftDeleteOrphanResponse,
  MailDriftDismissResponse,
  MailDriftListResponse,
  MailDriftRecreateResponse,
} from '@insula/api-contracts';

const QUERY_KEY = ['mail', 'drift'] as const;

export function useMailDrift() {
  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiFetch<ApiEnvelope<MailDriftListResponse>>('/api/v1/admin/mail/drift'),
    // Drift list rarely changes between user actions; 30s stale time
    // keeps the badge fresh without hammering the API.
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useDismissMailDrift() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ApiEnvelope<MailDriftDismissResponse>>(`/api/v1/admin/mail/drift/${id}/dismiss`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });
}

export function useRecreateMailDriftEmpty() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, confirmName }: { id: string; confirmName: string }) =>
      apiFetch<ApiEnvelope<MailDriftRecreateResponse>>(`/api/v1/admin/mail/drift/${id}/recreate-empty`, {
        method: 'POST',
        body: JSON.stringify({ confirmName }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
      // Mail health may reflect the new entry; also invalidate.
      void qc.invalidateQueries({ queryKey: ['mail', 'health'] });
    },
  });
}

/**
 * delete-orphan (R17.2): destroy an orphaned Stalwart Domain principal
 * (kind='orphan-domain') + its DKIM rows. Type-to-confirm enforced by
 * the modal; the server backstops with CONFIRM_NAME_MISMATCH and
 * refuses domains that still carry member principals
 * (ORPHAN_HAS_PRINCIPALS — possible PITR-rollback false orphan).
 */
export function useDeleteOrphanDomain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, confirmName }: { id: string; confirmName: string }) =>
      apiFetch<ApiEnvelope<MailDriftDeleteOrphanResponse>>(`/api/v1/admin/mail/drift/${id}/delete-orphan`, {
        method: 'POST',
        body: JSON.stringify({ confirmName }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });
}

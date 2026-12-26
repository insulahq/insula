import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  ApiEnvelope,
  MailSnapshotScheduleResponse,
  MailSnapshotScheduleUpdate,
} from '@insula/api-contracts';

const SCHEDULE_KEY = ['mail', 'snapshot', 'schedule'] as const;

export function useMailSnapshotSchedule() {
  return useQuery({
    queryKey: SCHEDULE_KEY,
    queryFn: () => apiFetch<ApiEnvelope<MailSnapshotScheduleResponse>>('/api/v1/admin/mail/snapshot-schedule'),
    staleTime: 30_000,
    retry: false,
  });
}

export function useUpdateMailSnapshotSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MailSnapshotScheduleUpdate) =>
      apiFetch<ApiEnvelope<MailSnapshotScheduleResponse>>('/api/v1/admin/mail/snapshot-schedule', {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: SCHEDULE_KEY });
      void qc.invalidateQueries({ queryKey: ['mail', 'snapshot', 'status'] });
    },
  });
}

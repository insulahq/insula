/**
 * use-cnpg-backup-now — operator "Backup Now" mutation hook.
 *
 * Posts to /api/v1/admin/cnpg-backup-now which creates a CNPG Backup
 * CR on the named cluster. The backend returns immediately after the
 * CR is accepted; the actual barman-cloud upload runs asynchronously.
 *
 * On success we invalidate the catalogue + health queries so the new
 * backup appears in the BackupListSection + the HealthCard's
 * last-backup-age line as soon as CNPG writes the first status update.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  CnpgBackupNowRequest,
  CnpgBackupNowResponse,
  CnpgBackupRunStatus,
} from '@insula/api-contracts';

export function useCnpgBackupNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CnpgBackupNowRequest) =>
      apiFetch<{ data: CnpgBackupNowResponse }>('/api/v1/admin/cnpg-backup-now', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      // Refresh the rolled-up health card + the per-cluster catalogue.
      // The new backup may not be visible immediately (CNPG plugin
      // sidecar takes a few seconds to start the pg_basebackup), but
      // the catalogue refetch puts it within the operator's next click.
      void qc.invalidateQueries({ queryKey: ['cnpg-backup-health'] });
      void qc.invalidateQueries({ queryKey: ['cnpg-backup-catalogue'] });
    },
  });
}

/** How often a running backup is re-read for its progress modal. */
const RUN_POLL_MS = 2_000;

/**
 * One on-demand backup's progress (GET /admin/cnpg-backup-now/:ns/:name),
 * polled until it has ended. The modal "Backup now" opens reads this, and
 * so does the same modal re-opened from the task center.
 */
export function useCnpgBackupRun(namespace: string, backupName: string) {
  return useQuery({
    queryKey: ['cnpg-backup-run', namespace, backupName],
    queryFn: () => apiFetch<{ data: CnpgBackupRunStatus }>(
      `/api/v1/admin/cnpg-backup-now/${encodeURIComponent(namespace)}/${encodeURIComponent(backupName)}`,
    ),
    // Slower after a failed read (an expired session, a Kubernetes outage)
    // instead of every 2 s for as long as the modal stays open.
    refetchInterval: (q) => (q.state.data?.data?.terminal ? false : q.state.status === 'error' ? RUN_POLL_MS * 5 : RUN_POLL_MS),
  });
}

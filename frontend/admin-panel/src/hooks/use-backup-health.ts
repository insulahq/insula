import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type { ApiEnvelope, BackupHealthResponse } from '@insula/api-contracts';

const REFETCH_MS = 60_000;

/**
 * Polls /admin/backup-health every 60s. The backend rolls up Job
 * health from labels — adding new backup jobs (with the
 * insula.host/backup-health-watch=true label) is a
 * pure YAML change, no hook update needed.
 */
export function useBackupHealth() {
  return useQuery({
    queryKey: ['backup-health'],
    queryFn: async () => {
      const res = await apiFetch<ApiEnvelope<BackupHealthResponse>>(
        '/api/v1/admin/backup-health',
      );
      return res.data;
    },
    refetchInterval: REFETCH_MS,
    refetchOnWindowFocus: false,
  });
}

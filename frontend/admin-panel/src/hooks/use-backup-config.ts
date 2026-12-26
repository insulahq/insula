import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  ApiEnvelope,
  BackupConfigResponse,
  BackupTargetTestResponse,
  MarkBackupTargetWritableRequest,
  MarkBackupTargetWritableResponse,
  SpeedtestResult,
  TargetUsageResponse,
} from '@insula/api-contracts';

export function useBackupConfigs() {
  return useQuery({
    queryKey: ['backup-configs'],
    queryFn: () => apiFetch<ApiEnvelope<readonly BackupConfigResponse[]>>('/api/v1/admin/backup-configs'),
  });
}

export function useCreateBackupConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<ApiEnvelope<BackupConfigResponse>>('/api/v1/admin/backup-configs', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backup-configs'] }),
  });
}

// Update by PATCH. id is part of the mutation args (not a hook param)
// so a single hook instance can edit any row — the parent component
// doesn't need to re-create the hook when the selected row changes.
export function useUpdateBackupConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Record<string, unknown> }) =>
      apiFetch<ApiEnvelope<BackupConfigResponse>>(`/api/v1/admin/backup-configs/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backup-configs'] }),
  });
}

export function useDeleteBackupConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/v1/admin/backup-configs/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backup-configs'] }),
  });
}

export function useTestBackupConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ApiEnvelope<BackupTargetTestResponse>>(`/api/v1/admin/backup-configs/${id}/test`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backup-configs'] }),
  });
}

// Test a backup target BEFORE persisting it. Called from the
// Create / Edit form so operators can confirm connectivity before they
// commit a config that wouldn't actually work when RecurringJob fires.
export function useTestBackupDraft() {
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<ApiEnvelope<BackupTargetTestResponse>>('/api/v1/admin/backup-configs/test-draft', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
  });
}

// DR safety: flip a frozen target back to read-write. The body carries
// the type-name confirmation + the integrity-acknowledgement checkbox;
// the backend rejects with CONFIRMATION_MISMATCH if the operator typed
// the name wrong. Response surfaces per-cluster CNPG resume outcomes so
// the modal can show the operator which clusters resumed archiving.
export function useMarkBackupTargetWritable() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, confirmation }: { id: string; confirmation: string }) =>
      apiFetch<ApiEnvelope<MarkBackupTargetWritableResponse>>(`/api/v1/admin/backup-configs/${id}/mark-writable`, {
        method: 'POST',
        body: JSON.stringify({ confirmation, acknowledgeIntegrity: true } satisfies MarkBackupTargetWritableRequest),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backup-configs'] }),
  });
}

// Phase 10: speedtest. Runs the upload+download Job and returns the
// final result. The Job surfaces in the task-center automatically via
// backend wiring — the UI opens a progress modal on click and closes
// it when this mutation resolves.

export function useSpeedtest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, payloadBytes }: { configId: string; payloadBytes?: number }) =>
      apiFetch<ApiEnvelope<SpeedtestResult>>(`/api/v1/admin/backup-configs/${configId}/speedtest`, {
        method: 'POST',
        body: JSON.stringify(payloadBytes ? { payloadBytes } : {}),
      }),
    // Refresh the backup-configs list so the new last_speedtest_*
    // fields land in the BackupSettings tile.
    onSettled: () => qc.invalidateQueries({ queryKey: ['backup-configs'] }),
  });
}

/**
 * What each target holds per class and how much room it has left — measured
 * every 6 hours (backup-config/target-usage.ts). Polls while a measurement runs.
 */
export function useBackupTargetUsage() {
  return useQuery({
    queryKey: ['backup-configs', 'usage'],
    queryFn: () => apiFetch<{ data: TargetUsageResponse }>('/api/v1/admin/backup-configs/usage'),
    staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.data?.targets?.some((t) => t.measuringSince) ? 10_000 : false),
  });
}

/** Measure one target now (202 — the result lands in useBackupTargetUsage). */
export function useRefreshTargetUsage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ data: { started: boolean } }>(`/api/v1/admin/backup-configs/${id}/usage/refresh`, { method: 'POST' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['backup-configs', 'usage'] }); },
  });
}

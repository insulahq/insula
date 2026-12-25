import { useMutation } from '@tanstack/react-query';
import type { ExportResponse, ImportResult } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

export function useExport() {
  return useMutation({
    mutationFn: () => apiFetch<{ data: ExportResponse }>('/api/v1/admin/export'),
  });
}

export function useImport() {
  return useMutation({
    mutationFn: (input: { data: Record<string, unknown>; dryRun: boolean }) =>
      apiFetch<{ data: ImportResult }>(
        `/api/v1/admin/import${input.dryRun ? '?dry_run=true' : ''}`,
        { method: 'POST', body: JSON.stringify(input.data) },
      ),
  });
}

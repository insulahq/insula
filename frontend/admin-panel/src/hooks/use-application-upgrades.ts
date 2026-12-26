import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  AdminDeploymentResponse,
  NumberedPageMeta,
  PaginatedResponse,
} from '@insula/api-contracts';

// ─── Admin Deployments ──────────────────────────────────────────────────────

export function useAdminDeployments(params?: { page?: number; limit?: number; status?: string; catalog_entry_id?: string; tenant_id?: string }) {
  const query = new URLSearchParams();
  if (params?.page) query.set('page', String(params.page));
  if (params?.limit) query.set('limit', String(params.limit));
  if (params?.status) query.set('status', String(params.status));
  if (params?.catalog_entry_id) query.set('catalog_entry_id', params.catalog_entry_id);
  if (params?.tenant_id) query.set('tenant_id', params.tenant_id);
  const qs = query.toString();

  return useQuery({
    queryKey: ['admin-deployments', qs],
    queryFn: () => apiFetch<PaginatedResponse<AdminDeploymentResponse, NumberedPageMeta>>(`/api/v1/admin/deployments${qs ? '?' + qs : ''}`),
    staleTime: 15_000,
    refetchInterval: 15_000,
  });
}

// ─── Bulk Actions ───────────────────────────────────────────────────────────

export function useBulkStartDeployments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => apiFetch('/api/v1/admin/deployments/bulk-start', { method: 'POST', body: JSON.stringify({ deployment_ids: ids }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin-deployments'] }); },
  });
}

export function useBulkStopDeployments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => apiFetch('/api/v1/admin/deployments/bulk-stop', { method: 'POST', body: JSON.stringify({ deployment_ids: ids }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin-deployments'] }); },
  });
}

export function useBulkDeleteDeployments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => apiFetch('/api/v1/admin/deployments/bulk-delete', { method: 'POST', body: JSON.stringify({ deployment_ids: ids }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin-deployments'] }); },
  });
}

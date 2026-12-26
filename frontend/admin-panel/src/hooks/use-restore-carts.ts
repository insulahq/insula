/**
 * React Query hooks for the tenant-backup-restore cart APIs (ADR-034).
 *
 * Mirrors the backend's POST /admin/restores/carts + bundle-browse
 * routes. Types are imported from @insula/api-contracts so the
 * UI and backend can never drift.
 */

import { useIsMutating, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { useRefreshTaskCenter } from '@/hooks/use-task-center';
import type {
  ApiEnvelope,
  BrowseDatabasesResponse,
  BundleBrowseConfigTablesResponse,
  BundleBrowseDeploymentsResponse,
  BundleBrowseDomainsResponse,
  BundleBrowseFilesTreeResponse,
  BundleBrowseMailboxesResponse,
  CreatedRestoreCart,
  RestoreItemInfo,
  RestoreItemPayload,
  RestoreItemType,
  RestoreJobDetail,
  RestoreJobSummary,
} from '@insula/api-contracts';

/**
 * List recent restore carts. The answer has two envelopes, `{ data: { data: [...] } }`. Auto-refreshes every 30s so an
 * operator watching a long-running cart sees status flips without
 * a manual refresh.
 */
export function useRestoreCarts(filters: { tenantId?: string; status?: string } = {}) {
  return useQuery({
    queryKey: ['restore-carts', filters],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (filters.tenantId) qs.set('tenantId', filters.tenantId);
      if (filters.status) qs.set('status', filters.status);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return apiFetch<ApiEnvelope<ApiEnvelope<RestoreJobSummary[]>>>(`/api/v1/admin/restores/carts${suffix}`);
    },
    refetchInterval: 30_000,
  });
}

/** How often a running cart is re-read: its items move every few seconds. */
const CART_POLL_MS = 2_000;

const executeKey = (cartId: string | null) => ['restore-cart', 'execute', cartId] as const;

export function useRestoreCart(cartId: string | null) {
  // While /execute is in flight the cart is polled whatever a read said: one
  // that landed before the server claimed the cart reads `draft`.
  const executeInFlight = useIsMutating({ mutationKey: executeKey(cartId) }) > 0;
  return useQuery({
    queryKey: ['restore-cart', cartId],
    enabled: !!cartId,
    queryFn: () => apiFetch<ApiEnvelope<RestoreJobDetail>>(`/api/v1/admin/restores/carts/${cartId}`),
    // The progress modal reads this query; a run that is not polled shows
    // nothing until /execute returns at the very end.
    refetchInterval: (q) => (executeInFlight || q.state.data?.data?.status === 'executing' ? CART_POLL_MS : false),
  });
}

export function useCreateRestoreCart() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { tenantId: string; description?: string }) =>
      apiFetch<{ data: CreatedRestoreCart }>('/api/v1/admin/restores/carts', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: (resp) => qc.invalidateQueries({ queryKey: ['restore-cart', resp.data.id] }),
  });
}

export function useAddRestoreItem(cartId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: RestoreItemPayload & { bundleId: string; label?: string }) =>
      apiFetch<ApiEnvelope<RestoreItemInfo>>(`/api/v1/admin/restores/carts/${cartId}/items`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['restore-cart', cartId] }),
  });
}

export function useRemoveRestoreItem(cartId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (itemId: string) =>
      apiFetch<{ data: null }>(`/api/v1/admin/restores/carts/${cartId}/items/${itemId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['restore-cart', cartId] }),
  });
}

export function useExecuteRestoreCart(cartId: string) {
  const qc = useQueryClient();
  const refreshTasks = useRefreshTaskCenter();
  const key = ['restore-cart', cartId];
  return useMutation({
    mutationKey: executeKey(cartId),
    mutationFn: () =>
      apiFetch<ApiEnvelope<RestoreJobDetail>>(`/api/v1/admin/restores/carts/${cartId}/execute`, {
        method: 'POST',
        body: '{}',
      }),
    // /execute answers only once the whole run is over. Mark the cart running
    // now, so its query polls the run's progress in the meantime, and fetch
    // the task center once the server has enrolled the run's row.
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<ApiEnvelope<RestoreJobDetail>>(key, (old) => (old ? { ...old, data: { ...old.data, status: 'executing' } } : old));
      setTimeout(refreshTasks, 1_500);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
}

export function useRollbackRestoreCart(cartId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<{ data: { cartId: string; operationId: string; snapshotId: string } }>(`/api/v1/admin/restores/carts/${cartId}/rollback`, {
        method: 'POST',
        body: '{}',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['restore-cart', cartId] }),
  });
}

export function useDeleteRestoreCart() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (cartId: string) =>
      apiFetch<{ data: null }>(`/api/v1/admin/restores/carts/${cartId}`, {
        method: 'DELETE',
      }),
    onSuccess: (_, cartId) => qc.invalidateQueries({ queryKey: ['restore-cart', cartId] }),
  });
}

// ── Bundle browse ───────────────────────────────────────────────────

export function useBrowseConfigTables(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'config-tables', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<ApiEnvelope<BundleBrowseConfigTablesResponse>>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/config-tables`),
  });
}

export function useBrowseDatabases(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'databases', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<{ readonly data: BrowseDatabasesResponse }>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/databases`),
  });
}

export function useBrowseMailboxes(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'mailboxes', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<ApiEnvelope<BundleBrowseMailboxesResponse>>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/mailboxes`),
  });
}

export function useBrowseDeployments(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'deployments', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<ApiEnvelope<BundleBrowseDeploymentsResponse>>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/deployments`),
  });
}

export function useBrowseDomains(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'domains', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<ApiEnvelope<BundleBrowseDomainsResponse>>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/domains`),
  });
}

// Restic-native lazy tree browse: one directory level per call. `path`
// is the directory to list (null/'' = root).
export function useBrowseFiles(bundleId: string | null, path: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'files', bundleId, path ?? ''],
    enabled: !!bundleId,
    queryFn: () => {
      const qs = new URLSearchParams();
      if (path) qs.set('path', path);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return apiFetch<ApiEnvelope<BundleBrowseFilesTreeResponse>>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/files/tree${suffix}`);
    },
  });
}

export type { RestoreItemType, RestoreItemInfo };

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
  BrowseDatabasesResponse,
  CreatedRestoreCart,
  RestoreItemInfo,
  RestoreItemPayload,
  RestoreItemType,
  RestoreJobDetail,
  RestoreJobSummary,
} from '@insula/api-contracts';

interface CartDetailResponse { readonly data: RestoreJobDetail }
interface CartSummaryResponse { readonly data: RestoreJobSummary }
interface CartItemResponse { readonly data: RestoreItemInfo }
// API envelope: success() wraps the handler's payload as {data: ...}.
// The list handler returns success({data: [...]}) so the over-the-wire
// shape is {data: {data: [...]}}. Earlier this interface declared
// only one level of `data` — consumers that did `q.data?.data ?? []`
// got the inner ENVELOPE OBJECT (not an array), and calling .map()
// on it threw "s.map is not a function" once any cart existed.
interface CartListResponse { readonly data: { readonly data: ReadonlyArray<RestoreJobSummary> } }

/**
 * List recent restore carts. Auto-refreshes every 30s so an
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
      return apiFetch<CartListResponse>(`/api/v1/admin/restores/carts${suffix}`);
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
    queryFn: () => apiFetch<CartDetailResponse>(`/api/v1/admin/restores/carts/${cartId}`),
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
      apiFetch<CartItemResponse>(`/api/v1/admin/restores/carts/${cartId}/items`, {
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
      apiFetch<CartDetailResponse>(`/api/v1/admin/restores/carts/${cartId}/execute`, {
        method: 'POST',
        body: '{}',
      }),
    // /execute answers only once the whole run is over. Mark the cart running
    // now, so its query polls the run's progress in the meantime, and fetch
    // the task center once the server has enrolled the run's row.
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<CartDetailResponse>(key, (old) => (old ? { ...old, data: { ...old.data, status: 'executing' } } : old));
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

interface BrowseConfigTablesResponse {
  readonly data: { readonly bundleId: string; readonly tables: ReadonlyArray<{ name: string; rowCount: number }> };
}
export function useBrowseConfigTables(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'config-tables', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<BrowseConfigTablesResponse>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/config-tables`),
  });
}

export function useBrowseDatabases(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'databases', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<{ readonly data: BrowseDatabasesResponse }>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/databases`),
  });
}

interface BrowseMailboxesResponse {
  readonly data: { readonly bundleId: string; readonly addresses: ReadonlyArray<string> };
}
export function useBrowseMailboxes(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'mailboxes', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<BrowseMailboxesResponse>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/mailboxes`),
  });
}

interface BrowseDeploymentsResponse {
  readonly data: { readonly bundleId: string; readonly deployments: ReadonlyArray<{ id: string; name: string }> };
}
export function useBrowseDeployments(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'deployments', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<BrowseDeploymentsResponse>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/deployments`),
  });
}

interface BrowseDomainsResponse {
  readonly data: { readonly bundleId: string; readonly domains: ReadonlyArray<{ id: string; hostname: string }> };
}
export function useBrowseDomains(bundleId: string | null) {
  return useQuery({
    queryKey: ['restore-browse', 'domains', bundleId],
    enabled: !!bundleId,
    queryFn: () => apiFetch<BrowseDomainsResponse>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/domains`),
  });
}

interface BrowseFilesResponse {
  readonly data: {
    readonly bundleId: string;
    readonly path: string;
    readonly entries: ReadonlyArray<{ name: string; path: string; type: 'file' | 'dir'; size: number }>;
  };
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
      return apiFetch<BrowseFilesResponse>(`/api/v1/admin/tenant-bundles/${bundleId}/browse/files/tree${suffix}`);
    },
  });
}

export type { RestoreItemType, RestoreItemInfo };

/**
 * Tenant-panel React Query hooks for the restore-cart APIs.
 *
 * Mirrors the admin-panel hooks but hits the tenant-scoped routes:
 *   /api/v1/tenants/:tenantId/restore-carts/...
 *   /api/v1/tenants/:tenantId/bundles/:bundleId/browse/...
 *
 * The tenant-scoped routes enforce `assertOwnership(bundle.tenantId
 * === path.tenantId)` and `tenant-restore-policy` server-side, so a
 * forged bundleId or table selector can't escape the tenant boundary
 * even from a tampered request.
 *
 * Shape matches `RestoreCartHooks` in @insula/ui-restore-cart
 * so the shared `RestoreCartLayout` renders identically for tenants.
 */

import type { ApiEnvelope, RestoreCartRef } from '@insula/api-contracts';
import { useIsMutating, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/hooks/use-auth';
import { useRefreshTaskCenter } from '@/hooks/use-task-center';
import type {
  AddRestoreItemInput,
  RestoreCartDetail,
  RestoreItemInfo,
  BrowseConfigTablesData,
  BrowseDeploymentsData,
  BrowseDomainsData,
  BrowseMailboxesData,
  BrowseDatabasesData,
  BrowseFilesData,
} from '@insula/ui-restore-cart';

const useTenantId = () => useAuth((s) => s.user?.tenantId) ?? '';
const tenantBase = (tenantId: string) => `/api/v1/tenants/${tenantId}`;

// ── Cart CRUD ─────────────────────────────────────────────────────

const executeKey = (cartId: string | null) => ['tenant-restore-cart', 'execute', cartId] as const;

export function useRestoreCart(cartId: string | null) {
  const tenantId = useTenantId();
  // While /execute is in flight the cart is polled whatever a read said: one
  // that landed before the server claimed the cart reads `draft`.
  const executeInFlight = useIsMutating({ mutationKey: executeKey(cartId) }) > 0;
  return useQuery({
    queryKey: ['tenant-restore-cart', cartId],
    enabled: !!(tenantId && cartId),
    queryFn: () => apiFetch<ApiEnvelope<RestoreCartDetail>>(`${tenantBase(tenantId)}/restore-carts/${cartId}`),
    refetchInterval: (q) => {
      const status = q?.state?.data?.data?.status;
      return executeInFlight || status === 'executing' ? 2000 : false;
    },
  });
}

export function useCreateRestoreCart() {
  const tenantId = useTenantId();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { tenantId: string; description?: string }) =>
      apiFetch<ApiEnvelope<RestoreCartRef>>(`${tenantBase(input.tenantId)}/restore-carts`, {
        method: 'POST',
        body: JSON.stringify({
          tenantId: input.tenantId,
          description: input.description ?? null,
        }),
      }),
    onSuccess: (resp) => qc.invalidateQueries({ queryKey: ['tenant-restore-cart', resp.data.id] }),
  });
}

export function useAddRestoreItem(cartId: string) {
  const tenantId = useTenantId();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AddRestoreItemInput & { bundleId: string; label?: string }) =>
      apiFetch<ApiEnvelope<RestoreItemInfo>>(`${tenantBase(tenantId)}/restore-carts/${cartId}/items`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tenant-restore-cart', cartId] }),
  });
}

export function useRemoveRestoreItem(cartId: string) {
  const tenantId = useTenantId();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (itemId: string) =>
      apiFetch<{ data: null }>(`${tenantBase(tenantId)}/restore-carts/${cartId}/items/${itemId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tenant-restore-cart', cartId] }),
  });
}

export function useExecuteRestoreCart(cartId: string) {
  const tenantId = useTenantId();
  const qc = useQueryClient();
  const refreshTasks = useRefreshTaskCenter();
  const key = ['tenant-restore-cart', cartId];
  return useMutation({
    mutationKey: executeKey(cartId),
    mutationFn: () =>
      apiFetch<ApiEnvelope<RestoreCartDetail>>(`${tenantBase(tenantId)}/restore-carts/${cartId}/execute`, {
        method: 'POST',
        body: '{}',
      }),
    // /execute answers only once the whole run is over. Mark the cart running
    // now, so its query polls the run's progress in the meantime, and fetch
    // the task center once the server has enrolled the run's row.
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<ApiEnvelope<RestoreCartDetail>>(key, (old) => (old ? { ...old, data: { ...old.data, status: 'executing' } } : old));
      setTimeout(refreshTasks, 1_500);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
}

// ── Bundle browse ───────────────────────────────────────────────────

const browseUrl = (tenantId: string, bundleId: string, sub: string) =>
  `${tenantBase(tenantId)}/bundles/${bundleId}/browse/${sub}`;

export function useBrowseConfigTables(bundleId: string | null) {
  const tenantId = useTenantId();
  return useQuery({
    queryKey: ['tenant-bundle-browse', 'config-tables', bundleId],
    enabled: !!(tenantId && bundleId),
    queryFn: () => apiFetch<ApiEnvelope<BrowseConfigTablesData>>(browseUrl(tenantId, bundleId!, 'config-tables')),
  });
}

export function useBrowseDeployments(bundleId: string | null) {
  const tenantId = useTenantId();
  return useQuery({
    queryKey: ['tenant-bundle-browse', 'deployments', bundleId],
    enabled: !!(tenantId && bundleId),
    queryFn: () => apiFetch<ApiEnvelope<BrowseDeploymentsData>>(browseUrl(tenantId, bundleId!, 'deployments')),
  });
}

export function useBrowseDomains(bundleId: string | null) {
  const tenantId = useTenantId();
  return useQuery({
    queryKey: ['tenant-bundle-browse', 'domains', bundleId],
    enabled: !!(tenantId && bundleId),
    queryFn: () => apiFetch<ApiEnvelope<BrowseDomainsData>>(browseUrl(tenantId, bundleId!, 'domains')),
  });
}

export function useBrowseDatabases(bundleId: string | null) {
  const tenantId = useTenantId();
  return useQuery({
    queryKey: ['tenant-bundle-browse', 'databases', bundleId],
    enabled: !!(tenantId && bundleId),
    queryFn: () => apiFetch<ApiEnvelope<BrowseDatabasesData>>(browseUrl(tenantId, bundleId!, 'databases')),
  });
}

export function useBrowseMailboxes(bundleId: string | null) {
  const tenantId = useTenantId();
  return useQuery({
    queryKey: ['tenant-bundle-browse', 'mailboxes', bundleId],
    enabled: !!(tenantId && bundleId),
    queryFn: () => apiFetch<ApiEnvelope<BrowseMailboxesData>>(browseUrl(tenantId, bundleId!, 'mailboxes')),
  });
}

// Restic-native lazy tree browse: one directory level per call. `path`
// is the directory to list (null/'' = root).
export function useBrowseFiles(bundleId: string | null, path: string | null) {
  const tenantId = useTenantId();
  return useQuery({
    queryKey: ['tenant-bundle-browse', 'files', bundleId, path ?? ''],
    enabled: !!(tenantId && bundleId),
    queryFn: () => {
      const qs = new URLSearchParams();
      if (path) qs.set('path', path);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return apiFetch<ApiEnvelope<BrowseFilesData>>(
        `${browseUrl(tenantId, bundleId!, 'files/tree')}${suffix}`,
      );
    },
  });
}

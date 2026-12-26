/**
 * Shared types for the Plesk-style restore-cart UI surface.
 *
 * Authoritative DTOs (RestoreItemInfo, RestoreJobDetail, etc.) live
 * in `@insula/api-contracts` and are re-exported here so the
 * UI layer + the backend can never drift, the browse answers (one per
 * picker) included. This module ADDS:
 *
 *   - `RestoreCartHooks` — the adapter interface each panel supplies
 *     to inject its own URL prefix + auth context into the shared
 *     layout.
 */

import type {
  AddRestoreItemInput,
  BrowseDatabasesResponse,
  BundleBrowseConfigTablesResponse,
  BundleBrowseDeploymentsResponse,
  BundleBrowseDomainsResponse,
  BundleBrowseFileEntry,
  BundleBrowseFilesTreeResponse,
  BundleBrowseMailboxesResponse,
  RestoreItemInfo,
  RestoreJobDetail,
  RestoreJobStatus,
  RestoreItemStatus,
  RestoreItemType,
} from '@insula/api-contracts';

// Re-exports so panel-side wrappers can `import { RestoreItemInfo }
// from '@insula/ui-restore-cart'` without also importing
// api-contracts directly.
export type {
  RestoreItemInfo,
  RestoreJobDetail,
  RestoreJobStatus,
  RestoreItemStatus,
  RestoreItemType,
  AddRestoreItemInput,
};

/** Alias matching the layout's internal naming. */
export type RestoreCartStatus = RestoreJobStatus;

/** Alias used by the picker `addItem` callbacks. */
export type RestoreItemPayload = AddRestoreItemInput;

/** Alias used by the layout's cart-detail consumers. */
export type RestoreCartDetail = RestoreJobDetail;

// ── Browse response shapes ───────────────────────────────────────────

export type BrowseConfigTablesData = BundleBrowseConfigTablesResponse;
export type BrowseDeploymentsData = BundleBrowseDeploymentsResponse;
export type BrowseDomainsData = BundleBrowseDomainsResponse;
export type BrowseDatabasesData = BrowseDatabasesResponse;
export type BrowseMailboxesData = BundleBrowseMailboxesResponse;
export type BrowseFilesEntry = BundleBrowseFileEntry;

/**
 * Restic-native lazy tree browse: one directory level per call. `path`
 * is the directory whose direct children `entries` lists ('' = root).
 * The UI walks the tree by re-calling with a child dir's `path`.
 */
export type BrowseFilesData = BundleBrowseFilesTreeResponse;

/**
 * Minimal shape the layout expects from a TanStack Query / Mutation
 * adapter. Each panel passes its own concrete hooks (admin vs tenant
 * URL prefix) that conform to this interface.
 */
export interface RestoreCartQueryResult<T> {
  readonly data?: { readonly data: T };
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly error: unknown;
}

export interface RestoreCartMutationResult<TVars, TData = unknown> {
  mutate(vars: TVars): void;
  mutateAsync?(vars: TVars): Promise<{ data: TData }>;
  readonly isPending: boolean;
  readonly data?: { readonly data: TData };
  readonly error: unknown;
}

/**
 * The bag of hooks the panel injects into the shared layout. Each
 * panel's hooks call its own URL prefix (admin: `/admin/...`, tenant:
 * `/tenants/:tenantId/...`) but the return shapes match this interface.
 *
 * Hook references MUST be stable across renders. The standard pattern
 * is to define them at module scope in `use-restore-carts.ts` and
 * pass the namespace object straight through — never construct
 * the `hooks` object inline on every render.
 */
export interface RestoreCartHooks {
  useCart(cartId: string | null): RestoreCartQueryResult<RestoreCartDetail>;
  useCreateCart(): RestoreCartMutationResult<
    { tenantId: string; description?: string },
    { id: string; tenantId: string; status: RestoreCartStatus }
  >;
  useAddItem(cartId: string): RestoreCartMutationResult<RestoreItemPayload & { label?: string }, RestoreItemInfo>;
  useRemoveItem(cartId: string): RestoreCartMutationResult<string>;
  useExecuteCart(cartId: string): RestoreCartMutationResult<void, RestoreCartDetail>;
  /** Admin-only; tenant panel omits. */
  useRollbackCart?(cartId: string): RestoreCartMutationResult<
    void,
    { cartId: string; operationId: string; snapshotId: string }
  >;
  // Browse hooks — each picker calls one.
  useBrowseConfigTables(bundleId: string | null): RestoreCartQueryResult<BrowseConfigTablesData>;
  useBrowseDeployments(bundleId: string | null): RestoreCartQueryResult<BrowseDeploymentsData>;
  useBrowseDomains(bundleId: string | null): RestoreCartQueryResult<BrowseDomainsData>;
  useBrowseDatabases(bundleId: string | null): RestoreCartQueryResult<BrowseDatabasesData>;
  useBrowseMailboxes(bundleId: string | null): RestoreCartQueryResult<BrowseMailboxesData>;
  // Lazy tree browse: `path` is the directory to list (null/'' = root).
  // One directory level per call.
  useBrowseFiles(
    bundleId: string | null,
    path: string | null,
  ): RestoreCartQueryResult<BrowseFilesData>;
}

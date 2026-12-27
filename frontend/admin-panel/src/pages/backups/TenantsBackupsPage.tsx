/**
 * `/backups/tenants` — Tenants backup-class page.
 *
 * B2 replaces the per-tenant rollup with two real
 * lists:
 *
 *   (a) Snapshots — one row per storage_snapshots entry across all
 *       tenants. Source: GET /admin/backups/tenants/snapshots.
 *       Actions: Restore… (RestorationWizard → rollback API), Delete.
 *
 *   (b) Backups — one row per tenant bundle. Source:
 *       GET /admin/tenant-bundles. Actions: Restore… (cart flow).
 *
 *   (c) Targets, Schedules & Retention — `<BackupRoutingTab>`.
 *
 * Headers carry global "Snapshot all eligible tenants" / "Bundle all
 * eligible tenants" buttons. Free-text + tenant filter for narrowing.
 */

import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Download,
  Package, Search, Loader2, Filter, Camera, Archive, RotateCw, AlertCircle, Trash2, Clock,
  ChevronDown,
  ChevronRight,
  Upload,
} from 'lucide-react';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { MAX_PAGE_LIMIT, formatSnapshotExpiry } from '@insula/api-contracts';
import type {
  BundleSummary,
  TenantsBackupsOverviewResponse,
  TenantBackupOverviewRow,
  RestoreJobSummary,
  TenantSnapshotListRow,
  TenantSnapshotListResponse,
} from '@insula/api-contracts';
import BackupClassPage from './BackupClassPage';
import RestorationWizard, { type RestoreArtifact } from '@/components/backups/RestorationWizard';
import { AdminBundleProgressModal } from '@/components/AdminBundleProgressModal';
import { BundleExportModal } from '@/components/BundleExportModal';
import { BundleImportModal } from '@/components/BundleImportModal';
import { useBackupConfigs } from '@/hooks/use-backup-config';
import { useShimAssignments } from '@/hooks/use-backup-rclone-shim';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import TimeCell from '@insula/ui-shared/components/ui/TimeCell';
import SnapshotDataSize from '@/components/SnapshotDataSize';
import SnapshotRestoreProgressModal from '@/components/SnapshotRestoreProgressModal';
import { DATA_SIZE_HELP, VOLUME_SIZE_HELP, formatVolumeSize } from '@/lib/format-snapshot-size';
import DeletedTenantsCard from '@/components/backups/DeletedTenantsCard';
import OverdueDatabaseBackupsCard from '@/components/backups/OverdueDatabaseBackupsCard';
import ClassStorageTotal from '@/components/backups/ClassStorageTotal';
import { formatBytes } from '@/lib/format-bytes';

// ── Types ────────────────────────────────────────────────────────────

/** GET /admin/backups/tenants/snapshots row — shape owned by api-contracts. */
type TenantSnapshotRow = TenantSnapshotListRow;

// ── Formatters ───────────────────────────────────────────────────────

// ── Hooks ────────────────────────────────────────────────────────────

function useTenantsRollup() {
  return useQuery({
    queryKey: ['admin', 'backups', 'tenants', 'overview'],
    queryFn: () => apiFetch<{ data: TenantsBackupsOverviewResponse }>(
      '/api/v1/admin/backups/tenants/overview',
    ),
    staleTime: 15_000,
  });
}

function useTenantSnapshots(tenantFilter: string | null) {
  return useQuery({
    queryKey: ['admin', 'backups', 'tenants', 'snapshots', tenantFilter],
    queryFn: () => apiFetch<{ data: TenantSnapshotListResponse }>(
      `/api/v1/admin/backups/tenants/snapshots${tenantFilter ? `?tenantId=${encodeURIComponent(tenantFilter)}` : ''}`,
    ),
    staleTime: 15_000,
  });
}

/**
 * Tooltip for the per-tenant repo size, naming HOW the number was obtained.
 *
 * "Measured" and "tracked" differ by about 0.01%, but they fail differently:
 * a tracked total is advanced by each snapshot's `data_added_packed` and only
 * ever grows, so between prunes it errs HIGH. Saying which one you are looking
 * at — and when it was last verified against the repository — is the
 * difference between a number and a number you can act on.
 */
function describeRepoSize(roll: TenantBackupOverviewRow | undefined): string {
  if (!roll || roll.repoTotalBytes == null) {
    return 'Not measured yet. The reclamation sweep measures every repository it has not seen; Refresh measures this one now.';
  }
  const verified = roll.repoVerifiedAt
    ? `last verified against the repository ${new Date(roll.repoVerifiedAt).toLocaleString()}`
    : 'never verified against the repository';
  if (roll.repoTotalSource === 'tracked') {
    return `Tracked: each backup adds what restic reported it wrote (${verified}). Re-measured after every prune.`;
  }
  return `Measured with restic stats --mode raw-data (${verified}).`;
}

/** Restore carts across all tenants — grouped per tenant in the Backups tab. */
function useAllRestoreCarts() {
  return useQuery({
    queryKey: ['admin', 'restores', 'carts', 'all'],
    queryFn: () => apiFetch<{ data: { data: ReadonlyArray<RestoreJobSummary> } }>(
      '/api/v1/admin/restores/carts?limit=200',
    ),
    staleTime: 15_000,
    select: (raw): ReadonlyArray<RestoreJobSummary> => raw?.data?.data ?? [],
  });
}

function useDeleteCart() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (cartId: string) =>
      apiFetch<void>(`/api/v1/admin/restores/carts/${cartId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'restores', 'carts', 'all'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'backups', 'tenants', 'overview'] });
    },
  });
}

/**
 * Measure a tenant's true restic repository size.
 *
 * Explicitly a button: `restic stats` walks the repository index over the
 * network. Neither stored size column can stand in for it — see
 * backend/src/modules/backups-overview/repo-stats.ts.
 */
function useRefreshRepoStats() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) =>
      apiFetch<{ data: { totalBytes: number; measuredAt: string; components: ReadonlyArray<{ component: string; totalBytes: number | null; error: string | null }> } }>(
        `/api/v1/admin/backups/tenants/${tenantId}/repo-stats/refresh`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'backups', 'tenants', 'overview'] });
    },
  });
}

function useTenantActions(tenantTargetId: string | null) {
  const qc = useQueryClient();
  const invalidate = (tenantId?: string) => {
    qc.invalidateQueries({ queryKey: ['admin', 'backups', 'tenants'] });
    qc.invalidateQueries({ queryKey: ['admin', 'tenant-bundles'] });
    // Also refresh the per-tenant Longhorn snapshot cache shared with
    // TenantSnapshotsPanel (TenantDetail → Snapshots tab), so it isn't
    // stale after a create/delete triggered from this cross-tenant page.
    if (tenantId) qc.invalidateQueries({ queryKey: ['admin-tenant-snapshots', tenantId] });
  };

  const snapshotNow = useMutation({
    // Longhorn on-server snapshot (operator token is authorized for any
    // tenant via the route's requireTenantAccess gate). Replaces the old
    // off-site tar snapshot, whose backup target no longer exists.
    mutationFn: (tenantId: string) =>
      apiFetch(`/api/v1/tenants/${tenantId}/snapshots`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: (_d, tenantId) => invalidate(tenantId),
  });

  const bundleNow = useMutation<
    { data?: { bundleId?: string; status?: string } },
    Error,
    string
  >({
    mutationFn: (tenantId: string) => {
      if (!tenantTargetId) {
        return Promise.reject(
          new Error(
            'No backup target bound to the tenant class. Bind one at /backups/tenants → Targets, Schedules & Retention first.',
          ),
        );
      }
      // async: true → orchestrator returns the bundleId as soon as
      // the backup_jobs row is inserted; the operator sees progress
      // via AdminBundleProgressModal which polls /admin/tenant-bundles/:id.
      return apiFetch<{ data?: { bundleId?: string; status?: string } }>(
        '/api/v1/admin/tenant-bundles',
        {
          method: 'POST',
          body: JSON.stringify({ tenantId, targetConfigId: tenantTargetId, async: true }),
        },
      );
    },
    onSuccess: () => invalidate(),
  });

  const deleteSnapshot = useMutation({
    mutationFn: ({ tenantId, snapshotId }: { tenantId: string; snapshotId: string }) =>
      apiFetch(`/api/v1/tenants/${tenantId}/snapshots/${snapshotId}`, { method: 'DELETE' }),
    onSuccess: (_d, vars) => invalidate(vars.tenantId),
  });

  const createCart = useMutation({
    mutationFn: ({ tenantId, bundleId }: { tenantId: string; bundleId?: string }) =>
      apiFetch<{ data: { id: string } }>('/api/v1/admin/restores/carts', {
        method: 'POST',
        body: JSON.stringify({ tenantId, ...(bundleId ? { bundleId } : {}) }),
      }),
  });

  return { snapshotNow, bundleNow, deleteSnapshot, createCart };
}

// ── Status pill ──────────────────────────────────────────────────────

function StatusPill({ status }: { readonly status: string }) {
  const tone =
    status === 'completed' || status === 'ready'
      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
      : status === 'failed' || status === 'errored'
        ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
        : status === 'running' || status === 'pending'
          ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
          : 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200';
  return <span className={`rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide ${tone}`}>{status}</span>;
}

// ── Filter bar ───────────────────────────────────────────────────────

interface FilterBarProps {
  readonly search: string;
  readonly setSearch: (v: string) => void;
  readonly rowCount: number;
}

function FilterBar({ search, setSearch, rowCount }: FilterBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="relative flex-1 min-w-[200px] max-w-md">
        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by label / target / status…"
          data-testid="tenants-backups-filter"
          className="w-full rounded-md border border-gray-300 bg-white py-1.5 pl-9 pr-3 text-sm placeholder:text-gray-500 dark:placeholder:text-gray-400 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
        />
      </div>
      {/* The tenant dropdown is gone: the search field beside it already
          matches on tenant name, so the two narrowed the same list by the
          same thing, and a dropdown of every tenant is the slower of the
          two to use once there are more than a handful. */}
      <span className="inline-flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400">
        <Filter size={12} /> {rowCount} row{rowCount === 1 ? '' : 's'}
      </span>
    </div>
  );
}

// ── Snapshots tab ────────────────────────────────────────────────────

interface SnapshotsTabProps {
  readonly rows: ReadonlyArray<TenantSnapshotRow>;
  readonly tenantOptions: ReadonlyArray<{ id: string; name: string }>;
  readonly isLoading: boolean;
  readonly search: string;
  readonly setSearch: (v: string) => void;
  readonly selectedTenantId: string | null;
  readonly setSelectedTenantId: (v: string | null) => void;
  readonly tenantPendingSnapshot: string | null;
  readonly snapshotAll: () => void;
  readonly snapshotAllPending: boolean;
  readonly onSnapshot: (tenantId: string) => void;
  readonly onDelete: (row: TenantSnapshotRow) => void;
  readonly onRestore: (row: TenantSnapshotRow) => void;
  readonly deletePendingFor: string | null;
  /** system_settings.snapshot_expiry_hours (undefined while loading). */
  readonly expiryHours?: number;
}

function SnapshotsTab(p: SnapshotsTabProps) {
  const filtered = useMemo(() => {
    const q = p.search.toLowerCase();
    return p.rows.filter((r) => {
      if (p.selectedTenantId && r.tenantId !== p.selectedTenantId) return false;
      if (!q) return true;
      return (
        (r.label ?? '').toLowerCase().includes(q)
        || r.status.toLowerCase().includes(q)
        || (r.targetName ?? '').toLowerCase().includes(q)
        || (r.tenantName ?? '').toLowerCase().includes(q)
        || r.subsystem.toLowerCase().includes(q)
      );
    });
  }, [p.rows, p.search, p.selectedTenantId]);
  const { sortedData, sortKey, sortDirection, onSort } = useSortable(filtered, 'createdAt', 'desc');
  const th = { currentKey: sortKey, direction: sortDirection, onSort, className: '!px-4 !py-2 text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400' };

  return (
    <div className="space-y-4">
      <FilterBar
        search={p.search}
        setSearch={p.setSearch}
        rowCount={filtered.length}
      />
      <div
        className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700/60 dark:bg-amber-900/20 dark:text-amber-200"
        data-testid="tenant-snapshots-ttl-notice"
      >
        <Clock size={13} className="mt-0.5 flex-shrink-0" />
        <span>
          Snapshots are <strong>temporary</strong> on-cluster block copies for quick rollback — each one is
          automatically reaped {p.expiryHours != null ? formatSnapshotExpiry(p.expiryHours) : 'a configured time'} after
          it was taken (Platform → Limits &amp; Regional → Snapshot Retention). For durable, off-site copies use <strong>Backups</strong>.
        </span>
      </div>
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={p.snapshotAll}
          disabled={p.snapshotAllPending || p.tenantOptions.length === 0}
          className="inline-flex items-center gap-1.5 rounded-md border border-brand-300 bg-brand-50 px-3 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-50 dark:border-brand-700 dark:bg-brand-900/30 dark:text-brand-300"
          data-testid="tenants-snapshot-all"
        >
          {p.snapshotAllPending ? <Loader2 size={12} className="animate-spin" /> : <Camera size={12} />}
          Snapshot all eligible tenants
        </button>
      </div>

      {p.isLoading && filtered.length === 0 ? (
        <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"><Loader2 size={14} className="animate-spin" /> Loading…</div>
      ) : filtered.length === 0 ? (
        <div className="rounded border border-dashed border-gray-300 bg-gray-50 px-3 py-6 text-center text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-400">
          {p.rows.length === 0
            ? 'No snapshots yet. Use "Snapshot all eligible tenants" above or trigger a per-tenant snapshot below.'
            : 'No snapshots match the filter.'}
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700">
          <table className="min-w-full divide-y divide-gray-200 text-sm dark:divide-gray-700">
            <thead className="bg-gray-50 dark:bg-gray-800">
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                <SortableHeader label="Tenant" sortKey="tenantName" {...th} />
                <SortableHeader label="Label" sortKey="label" {...th} />
                <SortableHeader label="Subsystem" sortKey="subsystem" {...th} />
                <SortableHeader label="Status" sortKey="status" {...th} />
                <SortableHeader label="Volume size" sortKey="sizeBytes" {...th} title={VOLUME_SIZE_HELP} className={`${th.className} text-right`} />
                <SortableHeader label="Data size" sortKey="dataSizeBytes" {...th} title={DATA_SIZE_HELP} className={`${th.className} text-right`} />
                <SortableHeader label="Created" sortKey="createdAt" {...th} className={`${th.className} text-right`} />
                <SortableHeader label="Expires" sortKey="expiresAt" {...th} className={`${th.className} text-right`} />
                <th className="px-4 py-2">Target</th>
                <th className="px-4 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 bg-white dark:divide-gray-700 dark:bg-gray-900">
              {sortedData.map((r) => {
                const delBusy = p.deletePendingFor === r.id;
                return (
                  <tr key={r.id} className="hover:bg-gray-50 dark:hover:bg-gray-800">
                    <td className="px-4 py-2 font-mono text-xs">{r.tenantName ?? '(missing)'}</td>
                    <td className="px-4 py-2 text-xs">{r.label ?? <span className="text-gray-500 dark:text-gray-400">unlabeled</span>}</td>
                    <td className="px-4 py-2 text-xs"><code>{r.subsystem}</code></td>
                    <td className="px-4 py-2"><StatusPill status={r.status} /></td>
                    <td className="px-4 py-2 text-right tabular-nums text-xs">{formatVolumeSize(r.sizeBytes)}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-xs">
                      <SnapshotDataSize bytes={r.dataSizeBytes} testId={`tenant-snap-data-size-${r.id}`} />
                    </td>
                    <td className="px-4 py-2 text-right text-xs text-gray-500 dark:text-gray-400"><TimeCell iso={r.createdAt} /></td>
                    <td className="px-4 py-2 text-right text-xs text-gray-500 dark:text-gray-400"><TimeCell iso={r.expiresAt} mode="until" /></td>
                    <td className="px-4 py-2 text-xs">{r.targetName ?? <span className="text-gray-500 dark:text-gray-400">none</span>}</td>
                    <td className="px-4 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => p.onRestore(r)}
                          className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-0.5 text-[11px] font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                          data-testid={`tenant-snap-restore-${r.id}`}
                        >
                          <RotateCw size={11} /> Restore…
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (window.confirm(`Delete snapshot "${r.label ?? r.id}"? This cannot be undone.`)) {
                              p.onDelete(r);
                            }
                          }}
                          disabled={delBusy}
                          className="inline-flex items-center gap-1 rounded border border-rose-300 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-700 dark:bg-rose-900/30 dark:text-rose-300"
                          data-testid={`tenant-snap-delete-${r.id}`}
                        >
                          {delBusy ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />}
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <details className="rounded-lg border border-gray-200 bg-white p-3 text-xs dark:border-gray-700 dark:bg-gray-800">
        <summary className="cursor-pointer font-medium text-gray-700 dark:text-gray-300">
          Trigger a snapshot for a single tenant
        </summary>
        <ul className="mt-2 space-y-1">
          {p.tenantOptions.map((t) => {
            const busy = p.tenantPendingSnapshot === t.id;
            return (
              <li key={t.id} className="flex items-center justify-between">
                <span className="font-mono text-xs">{t.name}</span>
                <button
                  type="button"
                  onClick={() => p.onSnapshot(t.id)}
                  disabled={busy}
                  className="inline-flex items-center gap-1 rounded border border-brand-300 bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-50 dark:border-brand-700 dark:bg-brand-900/30 dark:text-brand-300"
                  data-testid={`tenant-row-snapshot-${t.id}`}
                >
                  {busy ? <Loader2 size={11} className="animate-spin" /> : <Camera size={11} />}
                  Snapshot
                </button>
              </li>
            );
          })}
        </ul>
      </details>
    </div>
  );
}

// ── Backups tab ──────────────────────────────────────────────────────

interface BackupsTabProps {
  readonly tenantOptions: ReadonlyArray<{ id: string; name: string }>;
  readonly isLoading: boolean;
  readonly search: string;
  readonly setSearch: (v: string) => void;
  readonly selectedTenantId: string | null;
  readonly setSelectedTenantId: (v: string | null) => void;
  readonly tenantPendingBundle: string | null;
  readonly bundleAll: () => void;
  readonly bundleAllPending: boolean;
  readonly onBundle: (tenantId: string) => void;
  readonly onRestore: (row: BundleSummary) => void;
  /** Reopen an existing restore cart at the bundle it was started from. */
  readonly onResumeCart: (cart: RestoreJobSummary) => void;
  readonly tenantTargetBound: boolean;
  /** Per-tenant rollup including the inclusion-in-scheduled-bundles flag. */
  readonly rollupRows: ReadonlyArray<TenantBackupOverviewRow>;
  /** Set/clear the per-tenant scheduled-bundles override. */
  readonly onSetInclusionOverride: (tenantId: string, override: 'inherit' | 'on' | 'off') => void;
  /** Tenant id with an inclusion PATCH in flight (spinner). */
  readonly inclusionPendingFor: string | null;
}

/**
 * Ceiling on the auto-paging walk below. 100 rows a page × 50 pages is 5,000
 * bundles — years of nightlies for one tenant — so reaching it means the
 * server is answering `has_more` unconditionally, not that a tenant really has
 * that many. Bounded so a server bug cannot spin the browser forever.
 */
const MAX_AUTO_PAGES = 50;

/**
 * EVERY bundle for ONE tenant, fetched only when that tenant's group is open.
 *
 * The page used to fetch a page of bundles across ALL tenants up front and
 * group what came back. That is the wrong shape twice over: the operator opens
 * this page to ask "how is THIS tenant covered", and a cross-tenant page can
 * only ever hold a few rows per tenant — which is how tenants holding 26
 * bundles displayed 2. It also meant a tenant whose bundles all fell outside
 * that page did not appear in the list at all.
 *
 * Now nothing is fetched until a group is opened, and then it is that tenant's
 * COMPLETE history: the query follows its own cursor to the end rather than
 * asking the operator to press "load more" until the list stops growing. The
 * tenant list itself comes from the rollup, which already carries every
 * tenant's name, bundle count and repository size.
 */
function useAllBundlesForTenant(tenantId: string, enabled: boolean) {
  const q = useInfiniteQuery({
    queryKey: ['admin', 'tenant-bundles', 'all', tenantId],
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ tenantId, limit: String(MAX_PAGE_LIMIT) });
      if (pageParam) qs.set('cursor', pageParam);
      return apiFetch<{
        data: ReadonlyArray<BundleSummary> | { data?: ReadonlyArray<BundleSummary> };
        pagination?: { cursor?: string | null; has_more?: boolean; total_count?: number };
      }>(`/api/v1/admin/tenant-bundles?${qs.toString()}`);
    },
    getNextPageParam: (last, allPages) => {
      // Hard stop. The cursor comes from the server, and a server that always
      // answered has_more would otherwise spin this forever; MAX_PAGE_LIMIT ×
      // this is far past any real tenant's history.
      if (allPages.length >= MAX_AUTO_PAGES) return null;
      const pg = (last as { pagination?: { cursor?: string | null; has_more?: boolean } }).pagination;
      return pg?.has_more ? (pg.cursor ?? null) : null;
    },
    staleTime: 15_000,
    select: (raw): ReadonlyArray<BundleSummary> => {
      const rows: BundleSummary[] = [];
      for (const page of raw.pages ?? []) {
        const top = page?.data;
        // Accept the canonical `{data: [...]}` envelope and the legacy
        // double-wrap an older platform-api still in the wild may send.
        if (Array.isArray(top)) rows.push(...top);
        else if (top && typeof top === 'object' && 'data' in top && Array.isArray((top as { data?: unknown }).data)) {
          rows.push(...(top as { data: ReadonlyArray<BundleSummary> }).data);
        }
      }
      return rows;
    },
  });

  // Walk to the end on the operator's behalf.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  useEffect(() => {
    if (!enabled || !hasNextPage || isFetchingNextPage) return;
    void fetchNextPage();
  }, [enabled, hasNextPage, isFetchingNextPage, fetchNextPage]);

  return q;
}

/**
 * One tenant's bundle table. Mounts when the group opens, which is what
 * triggers the fetch — so a page with 25 tenants issues no bundle requests
 * until the operator asks about one.
 */
function TenantBundleTable({
  tenantId, expectedCount, onRestore,
}: {
  readonly tenantId: string;
  /** From the rollup, so "loading 26" is shown rather than a bare spinner. */
  readonly expectedCount: number | undefined;
  readonly onRestore: (row: BundleSummary) => void;
}) {
  const q = useAllBundlesForTenant(tenantId, true);
  const rows = q.data ?? [];
  const [exporting, setExporting] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const qc = useQueryClient();
  const deleteBundle = useMutation({
    mutationFn: (bundleId: string) =>
      apiFetch<void>(`/api/v1/admin/tenant-bundles/${bundleId}`, { method: 'DELETE' }),
    onSuccess: () => {
      // Both the per-tenant list and the rollup counts above it.
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-bundles'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'backups', 'tenants', 'overview'] });
    },
  });
  // `isFetching` rather than `isLoading`: isLoading is only true for the FIRST
  // page, and this query walks several. A table that stopped showing progress
  // after page 1 would look finished while still filling in.
  const busy = q.isFetching || q.hasNextPage;

  if (q.isError) {
    return (
      <p className="px-2 py-3 text-xs text-red-600 dark:text-red-400" data-testid={`tenant-bundle-error-${tenantId}`}>
        {q.error instanceof Error ? q.error.message : 'Could not load this tenant\u2019s backups'}
      </p>
    );
  }

  if (rows.length === 0 && busy) {
    return (
      <p className="flex items-center gap-2 px-2 py-4 text-xs text-gray-500 dark:text-gray-400" data-testid={`tenant-bundle-loading-${tenantId}`}>
        <Loader2 size={13} className="animate-spin" />
        {expectedCount ? `Loading ${expectedCount} backup${expectedCount === 1 ? '' : 's'}\u2026` : 'Loading backups\u2026'}
      </p>
    );
  }

  if (rows.length === 0) {
    return (
      <p className="px-2 py-4 text-xs text-gray-500 dark:text-gray-400" data-testid={`tenant-bundle-empty-${tenantId}`}>
        No backups for this tenant yet.
      </p>
    );
  }

  return (
    <>
      <table className="min-w-full divide-y divide-gray-200 text-sm dark:divide-gray-700">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
            <th className="px-2 py-1">Label</th>
            <th className="px-2 py-1">Status</th>
            <th
              className="px-2 py-1 text-right"
              title="Everything this bundle captured, at its logical size. Do not add these up — each nightly bundle re-states the tenant's whole footprint."
            >
              Bundle Size
            </th>
            <th
              className="px-2 py-1 text-right"
              title="What this bundle actually added to the repository, after deduplication and compression. These DO add up — their sum is the repo size."
            >
              Restic Size
            </th>
            <th className="px-2 py-1 text-right">Created</th>
            <th className="px-2 py-1">Initiator</th>
            <th className="px-2 py-1 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
          {rows.map((r) => {
            // On a target tenant backups are no longer bound to: restorable,
            // never deleted there (by an operator or by expiry), so it stays
            // listed past its expiry date.
            const unbound = r.targetPlacement && !r.targetPlacement.bound ? r.targetPlacement.name : null;
            const pastExpiry = r.expiresAt !== null && new Date(r.expiresAt).getTime() < Date.now();
            return (
            <tr key={r.id} className="hover:bg-gray-50 dark:hover:bg-gray-800">
              <td className="px-2 py-1 text-xs">
                {r.label ?? <span className="text-gray-500 dark:text-gray-400">unlabeled</span>}
                {unbound && (
                  <span
                    className="ml-1.5 rounded bg-amber-100 px-1 py-px text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
                    data-testid={`tenant-bundle-unbound-${r.id}`}
                    title={`Stored on ${unbound}, which tenant backups are no longer bound to. It can be restored; Insula does not delete from that target${pastExpiry ? ', so it is kept past its expiry date' : ''}.`}
                  >
                    {pastExpiry ? `expired · kept on ${unbound}` : `on ${unbound}`}
                  </span>
                )}
              </td>
              <td className="px-2 py-1"><StatusPill status={r.status} /></td>
              <td className="px-2 py-1 text-right tabular-nums text-xs">{r.sizeBytes > 0 ? formatBytes(r.sizeBytes) : '—'}</td>
              <td className="px-2 py-1 text-right tabular-nums text-xs">
                {r.resticAddedBytes == null
                  // Not 0: bundles captured before this shipped have no
                  // figure, and an unchanged tenant legitimately adds
                  // nothing. Rendering "0 B" for both would make the
                  // first look like the second.
                  ? <span className="text-gray-500 dark:text-gray-400" title="Captured before this was recorded">—</span>
                  : formatBytes(r.resticAddedBytes)}
              </td>
              <td className="px-2 py-1 text-right text-xs text-gray-500 dark:text-gray-400"><TimeCell iso={r.createdAt} /></td>
              <td className="px-2 py-1 text-xs"><code>{r.initiator}</code></td>
              <td className="px-2 py-1 text-right">
                <button
                  type="button"
                  onClick={() => onRestore(r)}
                  // `partial` bundles can be restored — they're missing one
                  // or more components (typically mailboxes when Stalwart
                  // is misconfigured), but the components that DID complete
                  // still have valid artifacts and are restorable via the
                  // cart, which skips items whose component is missing.
                  disabled={r.status !== 'completed' && r.status !== 'partial'}
                  className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-0.5 text-[11px] font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  data-testid={`tenant-bundle-restore-${r.id}`}
                  title={
                    r.status === 'completed' ? 'Open the Restoration Wizard'
                    : r.status === 'partial' ? 'Open the Restoration Wizard (some components are missing — see bundle detail)'
                    : `Bundles in '${r.status}' state cannot be restored`
                  }
                >
                  <RotateCw size={11} /> Restore…
                </button>
                {/* Export downloads the bundle itself, through the signed
                    single-use URL the tenant export already uses — no Blob
                    buffering, so a large bundle streams rather than filling
                    a tab's memory. */}
                <button
                  type="button"
                  onClick={() => {
                    // No password: encrypting here would prompt for one the operator
                    // has no way to hand on. Encrypted export stays on the
                    // bundle detail page, which asks for it properly.
                    setExporting(r.id);
                  }}
                  disabled={exporting === r.id || (r.status !== 'completed' && r.status !== 'partial')}
                  className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-0.5 text-[11px] font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  data-testid={`tenant-bundle-export-${r.id}`}
                  title="Download this bundle as a tar.gz"
                >
                  {exporting === r.id ? <Loader2 size={11} className="animate-spin" /> : <Download size={11} />}
                  Export
                </button>
                {/* Inside the cell, not the row: a <div> child of <tr> is
                    invalid HTML and gets hoisted out of the table. The dialog
                    is position:fixed, so its parent does not affect layout. */}
                {exporting === r.id && (
                  <BundleExportModal bundleId={r.id} onClose={() => setExporting(null)} />
                )}
                <button
                  type="button"
                  onClick={() => {
                    // Named in the prompt: a bundle id means nothing to the
                    // reader, and this is not recoverable.
                    const what = r.label ? `"${r.label}"` : `from ${new Date(r.createdAt).toLocaleString()}`;
                    if (!window.confirm(`Delete the bundle ${what}? The stored data is removed and this cannot be undone.`)) return;
                    setRowError(null);
                    deleteBundle.mutate(r.id, {
                      onError: (e) => setRowError(e instanceof Error ? e.message : 'Delete failed'),
                    });
                  }}
                  disabled={unbound !== null || (deleteBundle.isPending && deleteBundle.variables === r.id)}
                  className="inline-flex items-center gap-1 rounded border border-red-300 px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-50 disabled:opacity-40 dark:border-red-700 dark:text-red-300 dark:hover:bg-red-900/30"
                  data-testid={`tenant-bundle-delete-${r.id}`}
                  title={unbound
                    ? `Stored on ${unbound}, which tenant backups are no longer bound to — Insula does not delete from it. Bind tenant backups to ${unbound} again to delete this bundle.`
                    : 'Delete this bundle and its stored data'}
                >
                  {deleteBundle.isPending && deleteBundle.variables === r.id
                    ? <Loader2 size={11} className="animate-spin" />
                    : <Trash2 size={11} />}
                  Delete
                </button>
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
      {rowError && (
        <p className="px-2 py-1 text-[11px] text-red-600 dark:text-red-400" data-testid={`tenant-bundle-row-error-${tenantId}`}>
          {rowError}
        </p>
      )}
      {busy && (
        // Still walking the cursor. Says so under the rows already drawn, so a
        // partially-loaded list is never mistaken for the whole history.
        <p className="flex items-center gap-2 px-2 py-2 text-[11px] text-gray-500 dark:text-gray-400" data-testid={`tenant-bundle-loading-more-${tenantId}`}>
          <Loader2 size={12} className="animate-spin" />
          Loaded {rows.length}{expectedCount ? ` of ${expectedCount}` : ''}\u2026
        </p>
      )}
    </>
  );
}

function BackupsTab(p: BackupsTabProps) {
  // ── Grouping ───────────────────────────────────────────────────────
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroup = (tenantId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(tenantId)) next.delete(tenantId); else next.add(tenantId);
      return next;
    });
  };

  const cartsQ = useAllRestoreCarts();
  const deleteCart = useDeleteCart();
  const refreshStats = useRefreshRepoStats();

  const cartsByTenant = useMemo(() => {
    const m = new Map<string, RestoreJobSummary[]>();
    for (const c of cartsQ.data ?? []) {
      const list = m.get(c.tenantId);
      if (list) list.push(c); else m.set(c.tenantId, [c]);
    }
    return m;
  }, [cartsQ.data]);

  const rollupByTenant = useMemo(
    () => new Map(p.rollupRows.map((r) => [r.tenantId, r])),
    [p.rollupRows],
  );

  // The tenant list comes from the ROLLUP, not from a page of bundles.
  //
  // Deriving it from fetched rows meant a tenant appeared only if one of its
  // bundles happened to be in the page — so a tenant with no recent backup, or
  // simply an unlucky position in a cross-tenant ordering, was missing from a
  // page whose whole job is telling you who is covered. The rollup has every
  // tenant, with the count and repository size already attached.
  const groups = useMemo(() => {
    const q = p.search.toLowerCase();
    return p.rollupRows
      .filter((r) => {
        if (p.selectedTenantId && r.tenantId !== p.selectedTenantId) return false;
        if (!q) return true;
        return r.tenantName.toLowerCase().includes(q);
      })
      .map((r) => ({ tenantId: r.tenantId, tenantName: r.tenantName }))
      .sort((a, b) => a.tenantName.localeCompare(b.tenantName, undefined, { sensitivity: 'base' }));
  }, [p.rollupRows, p.search, p.selectedTenantId]);

  return (
    <div className="space-y-4">
      <FilterBar
        search={p.search}
        setSearch={p.setSearch}
        rowCount={groups.length}
      />
      {/* Inclusion summary + editor — which tenants the platform-global
          daily scheduler bundles (hosting_plans.include_in_scheduled_bundles
          with per-tenant override), editable in place. */}
      {(() => {
        const total = p.rollupRows.length;
        // A suspended tenant's backups are paused: it is not in tonight's run
        // even when its plan includes it.
        const pausedCount = p.rollupRows.filter((r) => r.backupsPaused).length;
        // An archived tenant has nothing left to back up: its archive bundle is its backup.
        const archivedCount = p.rollupRows.filter((r) => r.archived).length;
        const included = p.rollupRows.filter((r) => r.includedInScheduledBundles && !r.backupsPaused && !r.archived).length;
        const excludedCount = total - included - pausedCount - archivedCount;
        if (total === 0) return null;
        const sortedRollup = [...p.rollupRows]
          .sort((a, b) => a.tenantName.localeCompare(b.tenantName, undefined, { sensitivity: 'base' }));
        return (
          <details
            className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs dark:border-gray-700 dark:bg-gray-800/50"
            data-testid="tenant-inclusion-summary"
          >
            <summary className="cursor-pointer font-medium text-gray-700 dark:text-gray-300">
              Scheduled inclusion: {included}/{total} tenants in the daily backup cron
              {(excludedCount > 0 || pausedCount > 0 || archivedCount > 0) && ` (${[
                excludedCount > 0 ? `${excludedCount} excluded` : null,
                pausedCount > 0 ? `${pausedCount} paused — suspended` : null,
                archivedCount > 0 ? `${archivedCount} archived` : null,
              ].filter(Boolean).join(', ')})`}
            </summary>
            <div className="mt-2 space-y-1 text-gray-600 dark:text-gray-400">
              <ul className="divide-y divide-gray-200 dark:divide-gray-700">
                {sortedRollup.map((r) => {
                  const busy = p.inclusionPendingFor === r.tenantId;
                  return (
                    <li
                      key={r.tenantId}
                      className="flex flex-wrap items-center justify-between gap-2 py-1"
                      data-testid={`inclusion-row-${r.tenantId}`}
                    >
                      <span className="flex items-center gap-2">
                        <span className="font-mono text-[11px]">{r.tenantName}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide ${
                            r.archived
                              ? 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
                              : r.backupsPaused
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
                              : r.includedInScheduledBundles
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                              : 'bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                          }`}
                          title={r.archived
                            ? 'Archived: nothing is backed up any more; its archive bundle is kept for the archive\u2019s window'
                            : r.backupsPaused ? 'Backups are paused while this tenant is suspended; its existing backups are kept' : undefined}
                          data-testid={`inclusion-state-${r.tenantId}`}
                        >
                          {r.archived ? 'archived' : r.backupsPaused ? 'paused — suspended' : r.includedInScheduledBundles ? 'included' : 'excluded'}
                        </span>
                      </span>
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        {busy && <Loader2 size={11} className="animate-spin text-gray-400" />}
                        {/* Replaces the "Trigger a bundle for a single
                            tenant" section, which made you pick a tenant
                            from a dropdown that duplicated this very list. */}
                        <button
                          type="button"
                          onClick={() => p.onBundle(r.tenantId)}
                          disabled={p.tenantPendingBundle === r.tenantId || !p.tenantTargetBound || r.backupsPaused || r.archived}
                          className="inline-flex items-center gap-1 rounded border border-gray-300 px-1.5 py-0.5 text-[11px] text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                          data-testid={`inclusion-bundle-now-${r.tenantId}`}
                          title={r.archived
                            ? 'This tenant is archived — restore it to back it up again'
                            : r.backupsPaused
                            ? 'Backups are paused while this tenant is suspended — reactivate it to back it up'
                            : p.tenantTargetBound ? 'Create a bundle for this tenant now' : 'Bind a target on tab (c) first'}
                        >
                          {p.tenantPendingBundle === r.tenantId
                            ? <Loader2 size={10} className="animate-spin" />
                            : <Archive size={10} />}
                          Backup now
                        </button>
                        <select
                          value={r.scheduledBundlesOverride}
                          disabled={busy}
                          onChange={(e) => p.onSetInclusionOverride(r.tenantId, e.target.value as 'inherit' | 'on' | 'off')}
                          className="rounded border border-gray-300 bg-white px-1.5 py-0.5 text-[11px] disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                          data-testid={`inclusion-override-${r.tenantId}`}
                        >
                          <option value="inherit">Inherit plan{r.planName ? ` (${r.planName})` : ''}</option>
                          <option value="on">Always include</option>
                          <option value="off">Exclude from schedule</option>
                        </select>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                “Inherit plan” follows the plan's <code>include_in_scheduled_bundles</code> default; the explicit
                options override it for this tenant only. Changes take effect at the next scheduled run.
              </p>
              {/* The fleet-wide action belongs with the list of who is IN the
                  schedule — it acts on exactly the tenants shown above, and
                  sitting in the page header it read as applying to whatever
                  the filter happened to be. */}
              <div className="mt-2 flex justify-end border-t border-gray-200 pt-2 dark:border-gray-700">
                <button
                  type="button"
                  onClick={p.bundleAll}
                  disabled={p.bundleAllPending || p.tenantOptions.length === 0 || !p.tenantTargetBound}
                  className="inline-flex items-center gap-1.5 rounded-md border border-brand-300 bg-brand-50 px-3 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-50 dark:border-brand-700 dark:bg-brand-900/30 dark:text-brand-300"
                  data-testid="tenants-bundle-all"
                  title={p.tenantTargetBound ? 'Create a bundle for every eligible tenant' : 'Bind a target on tab (c) first'}
                >
                  {p.bundleAllPending ? <Loader2 size={12} className="animate-spin" /> : <Archive size={12} />}
                  Bundle all eligible tenants
                </button>
              </div>
            </div>
          </details>
        );
      })()}

      {p.isLoading && groups.length === 0 ? (
        <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"><Loader2 size={14} className="animate-spin" /> Loading…</div>
      ) : groups.length === 0 ? (
        <div className="rounded border border-dashed border-gray-300 bg-gray-50 px-3 py-6 text-center text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-400">
          {p.rollupRows.length === 0
            ? 'No tenants yet.'
            : 'No tenants match the filter.'}
        </div>
      ) : (
        // Grouped by tenant. A flat cross-tenant list answers "what happened
        // recently"; an operator looking at backups is almost always asking
        // "how is THIS tenant covered", which meant scanning a mixed table.
        // Each group collapses to one line and opens onto that tenant's
        // bundles, sizes and restore carts.
        <div className="space-y-2" data-testid="tenant-backup-groups">
          {groups.map((g) => {
            const open = expanded.has(g.tenantId);
            const carts = cartsByTenant.get(g.tenantId) ?? [];
            const roll = rollupByTenant.get(g.tenantId);
            const statsBusy = refreshStats.isPending && refreshStats.variables === g.tenantId;
            return (
              <div
                key={g.tenantId}
                className="overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700"
                data-testid={`tenant-backup-group-${g.tenantId}`}
              >
                <button
                  type="button"
                  onClick={() => toggleGroup(g.tenantId)}
                  aria-expanded={open}
                  className="flex w-full items-center gap-3 bg-gray-50 px-4 py-2 text-left hover:bg-gray-100 dark:bg-gray-800 dark:hover:bg-gray-700"
                  data-testid={`tenant-backup-group-toggle-${g.tenantId}`}
                >
                  {open ? <ChevronDown size={14} className="shrink-0 text-gray-500" /> : <ChevronRight size={14} className="shrink-0 text-gray-500" />}
                  <span className="font-medium text-gray-900 dark:text-gray-100">{g.tenantName}</span>
                  {roll?.archived && (
                    <span
                      className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-700 dark:bg-slate-700 dark:text-slate-200"
                      title="Archived: its archive bundle is its backup, kept for the archive's window"
                      data-testid={`tenant-backup-archived-${g.tenantId}`}
                    >
                      Archived
                    </span>
                  )}
                  {/* The count is the tenant's real total, from the rollup.
                      There is no longer any other number it could be: the
                      group holds no bundles until it is opened. */}
                  <span className="rounded-full bg-gray-200 px-2 py-0.5 text-[11px] text-gray-700 dark:bg-gray-700 dark:text-gray-300">
                    {roll?.bundleCount ?? 0} backup{(roll?.bundleCount ?? 0) === 1 ? '' : 's'}
                  </span>
                  {carts.length > 0 && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                      {carts.length} restore cart{carts.length === 1 ? '' : 's'}
                    </span>
                  )}
                  <span className="ml-auto flex items-center gap-4 text-xs text-gray-500 dark:text-gray-400">
                    {/* ONE storage number. The logical "bundles <size>" sum
                        that used to sit here answered a question nobody
                        asked: on a tenant holding 15 GB it read 452 GB,
                        because every nightly bundle re-states the whole
                        footprint. Repo size is what the target actually
                        holds. */}
                    <span
                      className="tabular-nums"
                      title={describeRepoSize(roll)}
                      data-testid={`tenant-repo-size-${g.tenantId}`}
                    >
                      repo {roll?.repoTotalBytes != null ? formatBytes(roll.repoTotalBytes) : 'not measured yet'}
                    </span>
                  </span>
                </button>

                {open && (
                  <div className="space-y-3 border-t border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-900">
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() => refreshStats.mutate(g.tenantId)}
                        disabled={statsBusy}
                        className="inline-flex items-center gap-1 rounded border border-brand-300 bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-50 dark:border-brand-700 dark:bg-brand-900/30 dark:text-brand-300"
                        data-testid={`tenant-repo-refresh-${g.tenantId}`}
                        title="Run restic stats against this tenant's repository. Walks the repo index, so it takes a moment."
                      >
                        {statsBusy ? <Loader2 size={11} className="animate-spin" /> : <RotateCw size={11} />}
                        Refresh repo size
                      </button>
                      <span className="text-gray-500 dark:text-gray-400">
                        Last backup size {roll && roll.bundleBytes > 0 ? formatBytes(roll.bundleBytes / Math.max(roll.bundleCount, 1)) : '—'} avg ·
                        {' '}
                        {/* The SIZE and a TIME, not just a date. This read
                            "repo measured <date>" with no figure and no
                            clock, so a refresh that worked perfectly well
                            looked like it had done nothing — press it twice
                            in one day and not a character changed. */}
                        {roll?.repoStatsAt
                          ? `repo ${roll.repoTotalBytes != null ? formatBytes(roll.repoTotalBytes) : 'measured'}, ${new Date(roll.repoStatsAt).toLocaleString()}`
                          : 'repo never measured'}
                      </span>
                      {refreshStats.isSuccess && refreshStats.variables === g.tenantId && (
                        <span className="text-green-600 dark:text-green-400" data-testid={`repo-refresh-done-${g.tenantId}`}>
                          measured {formatBytes(refreshStats.data.data.totalBytes)}
                        </span>
                      )}
                      {refreshStats.isError && refreshStats.variables === g.tenantId && (
                        <span className="text-red-600 dark:text-red-400">
                          {refreshStats.error instanceof Error ? refreshStats.error.message : 'Could not measure the repository'}
                        </span>
                      )}
                    </div>

                    {carts.length > 0 && (
                      <div data-testid={`tenant-carts-${g.tenantId}`}>
                        <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          Restore carts
                        </h4>
                        <ul className="space-y-1">
                          {carts.map((c) => (
                            <li
                              key={c.id}
                              className="flex items-center gap-2 rounded border border-gray-100 px-2 py-1 text-xs dark:border-gray-700"
                              data-testid={`admin-cart-row-${c.id}`}
                            >
                              <span className="font-mono text-gray-700 dark:text-gray-300">{c.id.slice(0, 12)}…</span>
                              <StatusPill status={c.status} />
                              <span className="text-gray-500 dark:text-gray-400">{c.description ?? 'no description'}</span>
                              <span className="ml-auto flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => p.onResumeCart(c)}
                                  disabled={!c.bundleId || c.status === 'executing'}
                                  title={!c.bundleId
                                    ? 'This cart has no items yet — nothing to resume'
                                    : c.status === 'executing'
                                      ? 'This restore is already running'
                                      : 'Reopen this cart where it was left'}
                                  className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-0.5 text-[11px] font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                                  data-testid={`admin-cart-resume-${c.id}`}
                                >
                                  <RotateCw size={10} /> Resume
                                </button>
                                <button
                                  type="button"
                                  onClick={() => deleteCart.mutate(c.id)}
                                  disabled={c.status === 'executing' || (deleteCart.isPending && deleteCart.variables === c.id)}
                                  title={c.status === 'executing'
                                    ? 'A running restore cannot be deleted'
                                    : 'Delete this restore cart'}
                                  className="inline-flex items-center gap-1 rounded border border-red-300 px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-50 disabled:opacity-40 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-900/30"
                                  data-testid={`admin-cart-delete-${c.id}`}
                                >
                                  {deleteCart.isPending && deleteCart.variables === c.id
                                    ? <Loader2 size={10} className="animate-spin" />
                                    : <Trash2 size={10} />}
                                  Delete
                                </button>
                              </span>
                            </li>
                          ))}
                        </ul>
                        {deleteCart.isError && (
                          <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                            {deleteCart.error instanceof Error ? deleteCart.error.message : 'Could not delete the cart'}
                          </p>
                        )}
                      </div>
                    )}

<TenantBundleTable
                      tenantId={g.tenantId}
                      expectedCount={roll?.bundleCount}
                      onRestore={p.onRestore}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* "Trigger a bundle for a single tenant" lived here: a second list
          of every tenant, each with a Bundle button, duplicating the
          Scheduled Inclusion list directly above. Backup now sits on those
          rows instead. */}
    </div>
  );
}

// ── Page ─────────────────────────────────────────────────────────────

export default function TenantsBackupsPage() {
  const [search, setSearch] = useState('');
  // Deep-linkable tenant filter (?tenant=<id>) — TenantDetail links here
  // to show one tenant's full backup history.
  const [params] = useSearchParams();
  const [selectedTenantId, setSelectedTenantId] = useState<string | null>(params.get('tenant'));
  const navigate = useNavigate();
  const qc = useQueryClient();

  const { data: shimResp } = useShimAssignments();
  const tenantTargetId =
    shimResp?.data?.assignments?.find((a) => a.className === 'tenant')?.targetId ?? null;
  const tenantTargetBound = !!tenantTargetId;

  const { data: rollupData, isLoading: rollupLoading, refetch: refetchRollup } = useTenantsRollup();
  const [showImport, setShowImport] = useState(false);
  const { data: backupConfigs } = useBackupConfigs();
  // `enabled`, not `active` — `active` designates the single Longhorn
  // BackupTarget and is not consulted by the tenant-bundle (shim) path.
  const importTargets = useMemo(
    () => (backupConfigs?.data ?? [])
      .filter((c: { enabled?: number; read_only?: boolean; readOnly?: boolean }) =>
        (c.enabled ?? 1) !== 0 && !(c.read_only ?? c.readOnly))
      .map((c: { id: string; name: string }) => ({ id: c.id, name: c.name, active: true })),
    [backupConfigs],
  );
  const tenantOptions = useMemo(
    () => (rollupData?.data?.rows ?? [])
      .map((r: TenantBackupOverviewRow) => ({ id: r.tenantId, name: r.tenantName }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    [rollupData],
  );

  // Per-tenant scheduled-bundles override (inclusion editor in BackupsTab).
  const setInclusion = useMutation({
    mutationFn: ({ tenantId, override }: { tenantId: string; override: 'inherit' | 'on' | 'off' }) =>
      // Same route the tenant editor uses (PATCH /api/v1/tenants/:id,
      // requireRole super_admin|admin) — there is no /admin/tenants path.
      apiFetch(`/api/v1/tenants/${tenantId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          include_in_scheduled_bundles_override: override === 'inherit' ? null : override === 'on',
        }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'backups', 'tenants', 'overview'] }),
  });

  const snapshotsQ = useTenantSnapshots(selectedTenantId);

  const { snapshotNow, bundleNow, deleteSnapshot, createCart } = useTenantActions(tenantTargetId);

  const [error, setError] = useState<string | null>(null);
  const [wizardSnap, setWizardSnap] = useState<TenantSnapshotRow | null>(null);
  // The snapshot restore started from the wizard — opens the step-by-step
  // progress modal (the task-center chip re-opens it after a close).
  const [restoreProgress, setRestoreProgress] = useState<{ tenantId: string; operationId: string } | null>(null);
  const [wizardBundle, setWizardBundle] = useState<BundleSummary | null>(null);
  const [snapshotAllPending, setSnapshotAllPending] = useState(false);
  const [bundleAllPending, setBundleAllPending] = useState(false);
  // Bundle id of the most recent ad-hoc "Bundle now" click — opens
  // the AdminBundleProgressModal. Cleared via modal Dismiss/Close
  // (the bundle keeps running in the background regardless).
  const [progressBundleId, setProgressBundleId] = useState<string | null>(null);

  const fireMany = async (
    tenantIds: ReadonlyArray<string>,
    fn: (id: string) => Promise<unknown>,
    label: string,
  ): Promise<void> => {
    setError(null);
    const results = await Promise.allSettled(tenantIds.map((id) => fn(id)));
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    if (failed.length > 0) {
      const first = failed[0].reason;
      const msg = first instanceof Error ? first.message : String(first);
      setError(`${label}: ${failed.length}/${tenantIds.length} tenants failed (${msg})`);
    }
  };

  const eligibleForBundle = (rollupData?.data?.rows ?? [])
    .filter((r) => r.includedInScheduledBundles && !r.backupsPaused && !r.archived)
    .map((r) => r.tenantId);
  const allTenantIds = tenantOptions.map((t) => t.id);

  const handlers = {
    snapshotAll: async () => {
      setSnapshotAllPending(true);
      try {
        await fireMany(allTenantIds, (id) => snapshotNow.mutateAsync(id), 'Snapshot all');
      } finally {
        setSnapshotAllPending(false);
      }
    },
    bundleAll: async () => {
      setBundleAllPending(true);
      try {
        await fireMany(eligibleForBundle, (id) => bundleNow.mutateAsync(id), 'Bundle all');
      } finally {
        setBundleAllPending(false);
      }
    },
    onSnapshot: (tenantId: string) => {
      setError(null);
      snapshotNow.mutate(tenantId, {
        onError: (e) => setError(`Snapshot failed: ${e instanceof Error ? e.message : String(e)}`),
      });
    },
    onBundle: (tenantId: string) => {
      setError(null);
      bundleNow.mutate(tenantId, {
        onSuccess: (res) => {
          const id = res?.data?.bundleId;
          if (id) setProgressBundleId(id);
        },
        onError: (e) => setError(`Bundle failed: ${e instanceof Error ? e.message : String(e)}`),
      });
    },
    onDelete: (row: TenantSnapshotRow) => {
      setError(null);
      deleteSnapshot.mutate({ tenantId: row.tenantId, snapshotId: row.id }, {
        onError: (e) => setError(`Delete failed: ${e instanceof Error ? e.message : String(e)}`),
      });
    },
    onRestoreSnap: (row: TenantSnapshotRow) => {
      setError(null);
      setWizardSnap(row);
    },
    onRestoreBundle: (row: BundleSummary) => {
      setError(null);
      setWizardBundle(row);
    },
    // Reopen an EXISTING cart rather than starting a new one. The admin
    // RestoreCart page already reads `?cartId=`, so resuming is navigation —
    // the piece that was missing was surfacing the carts at all.
    onResumeCart: (cart: RestoreJobSummary) => {
      setError(null);
      if (!cart.bundleId) return;
      navigate(
        `/backups/restore?bundleId=${encodeURIComponent(cart.bundleId)}`
        + `&tenantId=${encodeURIComponent(cart.tenantId)}`
        + `&cartId=${encodeURIComponent(cart.id)}`,
      );
    },
  };

  const buildSnapArtifact = (row: TenantSnapshotRow): RestoreArtifact => ({
    kind: 'snapshot',
    id: row.id,
    displayName: `${row.tenantName ?? row.tenantId} / ${row.label ?? row.id}`,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
  });

  const buildBundleArtifact = (row: BundleSummary): RestoreArtifact => ({
    kind: 'tenant-bundle',
    id: row.id,
    displayName: `${row.tenantName ?? row.tenantId} / bundle ${row.id.slice(0, 8)}`,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    cartUrl: `/backups/restore?tenantId=${row.tenantId}&bundleId=${row.id}`,
  });

  const errorBanner = error ? (
    <div role="alert" className="flex items-start gap-2 rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-700 dark:bg-rose-900/30 dark:text-rose-200">
      <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
      <span className="flex-1">{error}</span>
      <button type="button" aria-label="Dismiss error" onClick={() => setError(null)} className="text-rose-700 hover:underline dark:text-rose-300">×</button>
    </div>
  ) : null;

  return (
    <>
      <BundleImportModal
        open={showImport}
        onClose={() => setShowImport(false)}
        scope="admin"
        tenants={tenantOptions}
        targets={importTargets}
        onImported={() => { void refetchRollup(); }}
      />
      <BackupClassPage
        page="/backups/tenants"
        icon={Package}
        title="Tenant Backups"
        subtitle="Per-tenant snapshots (PVC block copies) and bundles (files + mailboxes + config). One row per snapshot or bundle — filter by tenant or free-text to drill in."
        shimClass="tenant"
        scheduleSubsystems={['tenant_bundle']}
        snapshotsTab={
          <div className="space-y-3">
            {errorBanner}
            <SnapshotsTab
              rows={snapshotsQ.data?.data?.rows ?? []}
              isLoading={snapshotsQ.isLoading}
              search={search}
              setSearch={setSearch}
              tenantOptions={tenantOptions}
              selectedTenantId={selectedTenantId}
              setSelectedTenantId={setSelectedTenantId}
              tenantPendingSnapshot={snapshotNow.isPending ? (snapshotNow.variables ?? null) : null}
              snapshotAll={handlers.snapshotAll}
              snapshotAllPending={snapshotAllPending}
              onSnapshot={handlers.onSnapshot}
              onDelete={handlers.onDelete}
              onRestore={handlers.onRestoreSnap}
              deletePendingFor={deleteSnapshot.isPending ? (deleteSnapshot.variables?.snapshotId ?? null) : null}
              expiryHours={snapshotsQ.data?.data?.expiryHours}
            />
          </div>
        }
        backupsTab={
          <div className="space-y-3">
            {errorBanner}
            <ClassStorageTotal cls="tenant" />
            <OverdueDatabaseBackupsCard />
            <DeletedTenantsCard />
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => setShowImport(true)}
                className="inline-flex items-center gap-2 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                data-testid="import-bundle"
              >
                <Upload className="h-4 w-4" /> Import bundle
              </button>
            </div>
            <BackupsTab
              // The page's only up-front fetch is the rollup — the tenant
              // list with each one's backup count and repository size.
              // Bundles load per tenant, when a group is opened.
              isLoading={rollupLoading}
              search={search}
              setSearch={setSearch}
              tenantOptions={tenantOptions}
              selectedTenantId={selectedTenantId}
              setSelectedTenantId={setSelectedTenantId}
              tenantPendingBundle={bundleNow.isPending ? (bundleNow.variables ?? null) : null}
              bundleAll={handlers.bundleAll}
              bundleAllPending={bundleAllPending}
              onBundle={handlers.onBundle}
              onRestore={handlers.onRestoreBundle}
              onResumeCart={handlers.onResumeCart}
              tenantTargetBound={tenantTargetBound}
              rollupRows={rollupData?.data?.rows ?? []}
              onSetInclusionOverride={(tenantId, override) => {
                setError(null);
                setInclusion.mutate({ tenantId, override }, {
                  onError: (e) => setError(`Inclusion change failed: ${e instanceof Error ? e.message : String(e)}`),
                });
              }}
              inclusionPendingFor={setInclusion.isPending ? (setInclusion.variables?.tenantId ?? null) : null}
            />
          </div>
        }
      />

      {wizardSnap && (
        <RestorationWizard
          artifact={buildSnapArtifact(wizardSnap)}
          onClose={() => setWizardSnap(null)}
          onSubmit={async () => {
            // Longhorn in-place revert (snapshotRevert). Operator token is
            // authorized for any tenant via requireTenantAccess.
            const r = await apiFetch<{ data: { operationId: string } }>(
              `/api/v1/tenants/${wizardSnap.tenantId}/snapshots/${wizardSnap.id}/restore`,
              { method: 'POST' },
            );
            return { taskId: r.data.operationId };
          }}
          onCompleted={(operationId) => setRestoreProgress({ tenantId: wizardSnap.tenantId, operationId })}
        />
      )}

      {restoreProgress && (
        <SnapshotRestoreProgressModal
          tenantId={restoreProgress.tenantId}
          operationId={restoreProgress.operationId}
          onClose={() => { setRestoreProgress(null); void snapshotsQ.refetch(); }}
        />
      )}

      {wizardBundle && (
        <RestorationWizard
          artifact={buildBundleArtifact(wizardBundle)}
          onClose={() => setWizardBundle(null)}
          onSubmit={async () => {
            const cart = await createCart.mutateAsync({ tenantId: wizardBundle.tenantId, bundleId: wizardBundle.id });
            navigate(`/backups/restore?cartId=${cart.data.id}&tenantId=${wizardBundle.tenantId}&bundleId=${wizardBundle.id}`);
            return { taskId: cart.data.id };
          }}
        />
      )}

      {progressBundleId && (
        <AdminBundleProgressModal
          bundleId={progressBundleId}
          onClose={() => setProgressBundleId(null)}
        />
      )}
    </>
  );
}

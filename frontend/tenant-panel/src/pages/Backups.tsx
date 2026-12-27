import { useState } from 'react';
import { Archive, Download, Lock, Loader2, AlertCircle, Play, RotateCcw, Trash2, Upload } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  useTenantBundles,
  useTenantRestoreCarts,
  useDeleteRestoreCart,
  useRunBundleNow,
  downloadTenantDataExport,
} from '@/hooks/use-tenant-backups';
import { BundleProgressModal } from '@/components/BundleProgressModal';
import { BundleExportModal } from '@/components/BundleExportModal';
import { BundleImportModal } from '@/components/BundleImportModal';
import { useTenantContext } from '@/hooks/use-tenant-context';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import TimeCell from '@insula/ui-shared/components/ui/TimeCell';
import DatabaseBackupsCard from '@/components/DatabaseBackupsCard';

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function StatusBadge({ status }: { readonly status: string }) {
  const colorMap: Record<string, string> = {
    completed: 'bg-green-50 text-green-700 border-green-200 dark:bg-green-900/40 dark:text-green-300 dark:border-green-700',
    running: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700',
    pending: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-700',
    partial: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-700',
    failed: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-900/40 dark:text-red-300 dark:border-red-700',
    expired: 'bg-gray-50 text-gray-600 border-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:border-gray-600',
  };
  const colors = colorMap[status.toLowerCase()] ?? 'bg-gray-50 text-gray-600 border-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:border-gray-600';
  return <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${colors}`}>{status}</span>;
}

export default function Backups() {
  const bundlesQ = useTenantBundles();
  const cartsQ = useTenantRestoreCarts();
  const deleteCart = useDeleteRestoreCart();
  // Confirm before discarding — a cart can represent real selection work, and
  // the action is not undoable.
  const [cartToDelete, setCartToDelete] = useState<string | null>(null);
  const runNow = useRunBundleNow();
  const bundles = bundlesQ.data?.data ?? [];
  const carts = cartsQ.data?.data ?? [];
  // Track the in-flight bundle id from the most recent run-now click
  // so we can open BundleProgressModal. Cleared via modal onClose.
  const [progressBundleId, setProgressBundleId] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const { tenantId } = useTenantContext();
  // Top-level (Rules of Hooks) — the table renders conditionally below.
  const { sortedData: sortedBundles, sortKey, sortDirection, onSort } = useSortable(bundles, 'createdAt', 'desc');
  // SortableHeader defaults to px-5/py-3 — override to this table's px-6.
  const th = {
    currentKey: sortKey,
    direction: sortDirection,
    onSort,
    className: '!px-6 !py-3 font-medium text-gray-500 dark:text-gray-400',
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-50 text-blue-600 dark:bg-blue-900/40 dark:text-blue-400">
          <Archive size={20} />
        </div>
        <div className="min-w-0 flex-1 basis-64">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100" data-testid="backups-heading">
            Backups
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Your bundles, on-demand captures, and restore tools. Scheduled backups are managed centrally by your platform admins.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowImport(true)}
          className="inline-flex items-center gap-2 rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          data-testid="import-bundle"
        >
          <Upload className="h-4 w-4" /> Import bundle
        </button>
        <button
          type="button"
          onClick={() =>
            runNow.mutate(undefined, {
              onSuccess: (res) => {
                const id = res?.data?.bundleId;
                if (id) setProgressBundleId(id);
              },
            })
          }
          disabled={runNow.isPending}
          className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          data-testid="run-backup-now"
        >
          {runNow.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
          Run backup now
        </button>
      </div>
      {runNow.error && (
        <div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-700 dark:bg-red-900/40 dark:text-red-200">
          <AlertCircle size={16} className="mt-0.5 flex-shrink-0" />
          <span>{(runNow.error as Error).message}</span>
        </div>
      )}

      <DatabaseBackupsCard />

      {carts.length > 0 && (
        <div
          className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800"
          data-testid="tenant-cart-history"
        >
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
            <RotateCcw className="h-4 w-4" /> Recent restore carts
          </h2>
          <ul className="space-y-1.5">
            {carts.slice(0, 5).map((c) => {
              // Resumable only when we know which bundle it was drawn from — an
              // empty draft has no items and nothing to reopen onto. It can
              // still be deleted, which is the useful action for one anyway.
              const resumable = Boolean(c.bundleId) && c.status !== 'executing';
              const rowBody = (
                <>
                  <div className="flex-1 text-left">
                    <p className="font-mono text-gray-900 dark:text-gray-100">{c.id.slice(0, 16)}…</p>
                    <p className="text-gray-500 dark:text-gray-400">
                      {c.description ?? 'no description'} · created <TimeCell iso={c.createdAt} />
                    </p>
                  </div>
                  <span
                    className={
                      'rounded-full px-2 py-0.5 text-xs font-medium ' +
                      (c.status === 'done'
                        ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                        : c.status === 'failed'
                        ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
                        : c.status === 'executing'
                        ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                        : 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300')
                    }
                  >
                    {c.status}
                  </span>
                </>
              );
              return (
                <li
                  key={c.id}
                  className="flex items-center gap-2 rounded-md border border-gray-100 px-3 py-1.5 text-xs dark:border-gray-700"
                  data-testid={`cart-history-row-${c.id}`}
                >
                  {resumable ? (
                    <Link
                      to={`/backups/restore/${c.bundleId}?cart=${encodeURIComponent(c.id)}`}
                      className="flex flex-1 items-center justify-between gap-2 rounded hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      title="Open this restore cart where you left off"
                      data-testid={`cart-resume-${c.id}`}
                    >
                      {rowBody}
                    </Link>
                  ) : (
                    <div className="flex flex-1 items-center justify-between gap-2">{rowBody}</div>
                  )}
                  <button
                    type="button"
                    onClick={() => setCartToDelete(c.id)}
                    disabled={c.status === 'executing' || deleteCart.isPending}
                    title={c.status === 'executing'
                      ? 'A running restore cannot be deleted — wait for it to finish'
                      : 'Delete this restore cart'}
                    className="rounded p-1 text-gray-500 dark:text-gray-400 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-900/30 dark:hover:text-red-400"
                    data-testid={`cart-delete-${c.id}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        {bundlesQ.isLoading && (
          <div className="flex items-center justify-center py-16" data-testid="backups-loading">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-gray-200 border-t-blue-600" />
            <span className="ml-3 text-sm text-gray-500 dark:text-gray-400">Loading bundles…</span>
          </div>
        )}
        {bundlesQ.isError && (
          <div className="px-6 py-16 text-center" data-testid="backups-error">
            <p className="text-sm text-red-600">Failed to load bundles: {(bundlesQ.error as Error)?.message ?? 'Unknown error'}</p>
          </div>
        )}
        {!bundlesQ.isLoading && !bundlesQ.isError && bundles.length === 0 && (
          <div className="px-6 py-16 text-center" data-testid="backups-empty">
            <Archive size={40} className="mx-auto text-gray-300 dark:text-gray-600" />
            <p className="mt-3 text-sm font-medium text-gray-900 dark:text-gray-100">No bundles yet</p>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              Click &quot;Run backup now&quot; to create one, or wait for the next scheduled bundle.
            </p>
          </div>
        )}
        {!bundlesQ.isLoading && !bundlesQ.isError && bundles.length > 0 && (
          <div className="overflow-x-auto" data-testid="backups-table">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/50">
                  <SortableHeader label="Bundle" sortKey="label" {...th} />
                  <SortableHeader label="Initiator" sortKey="initiator" {...th} />
                  <SortableHeader label="Status" sortKey="status" {...th} />
                  {/* Two sizes, as in the admin panel. "Bundle Size" is what
                      this bundle captured; because every nightly bundle
                      re-states the whole site, adding those up wildly
                      overstates what is stored. "Restic Size" is what it
                      actually added after deduplication — the figure that
                      answers "what is this costing me". */}
                  <SortableHeader label="Bundle Size" sortKey="sizeBytes" {...th} className={`hidden sm:table-cell ${th.className}`} />
                  <SortableHeader label="Restic Size" sortKey="resticAddedBytes" {...th} className={`hidden md:table-cell ${th.className}`} />
                  <SortableHeader label="Created" sortKey="createdAt" {...th} className={`hidden lg:table-cell ${th.className}`} />
                  <SortableHeader label="Expires" sortKey="expiresAt" {...th} className={`hidden lg:table-cell ${th.className}`} />
                  <th className="px-6 py-3 font-medium text-gray-500 dark:text-gray-400">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sortedBundles.map((b) => (
                  <tr key={b.id} className="border-b border-gray-100 dark:border-gray-700 last:border-0">
                    <td className="px-6 py-3 font-mono text-xs text-gray-900 dark:text-gray-100">
                      {b.label ?? b.id.slice(0, 12)}
                    </td>
                    <td className="px-6 py-3 text-gray-600 dark:text-gray-400">{b.initiator}</td>
                    <td className="px-6 py-3">
                      <StatusBadge status={b.status} />
                      {/* A bundle can finish while a database dump in it
                          failed; the bundle status cannot say so. */}
                      {b.databaseDumps?.status === 'degraded' && (
                        <span
                          className="mt-1 block text-xs text-amber-700 dark:text-amber-300"
                          data-testid={`bundle-db-dumps-degraded-${b.id}`}
                          title="See Database backups above for which databases and why"
                        >
                          Not every database dumped
                        </span>
                      )}
                    </td>
                    <td className="hidden px-6 py-3 text-gray-600 dark:text-gray-400 sm:table-cell">{formatBytes(b.sizeBytes)}</td>
                    <td className="hidden px-6 py-3 text-gray-600 dark:text-gray-400 md:table-cell">
                      {b.resticAddedBytes == null
                        // Bundles captured before this was recorded have no
                        // figure. "0 B" would claim it stored nothing.
                        ? <span className="text-gray-500 dark:text-gray-400" title="Captured before this was recorded">—</span>
                        : formatBytes(b.resticAddedBytes)}
                    </td>
                    <td className="hidden px-6 py-3 text-gray-500 dark:text-gray-400 lg:table-cell"><TimeCell iso={b.createdAt} /></td>
                    <td className="hidden px-6 py-3 text-gray-500 dark:text-gray-400 lg:table-cell">
                      <TimeCell iso={b.expiresAt} mode="until" />
                    </td>
                    <td className="px-6 py-3">
                      <div className="flex items-center gap-2">
                        {(b.status === 'completed' || b.status === 'partial') && (
                          <Link
                            to={`/backups/restore/${b.id}`}
                            className="inline-flex items-center gap-1 rounded-md border border-blue-300 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 dark:border-blue-700 dark:text-blue-300 dark:hover:bg-blue-950"
                            data-testid={`restore-from-${b.id}`}
                            title="Open a restore cart for this bundle"
                          >
                            <RotateCcw size={12} /> Restore
                          </Link>
                        )}
                        {/* Export the bundle itself. The GDPR button beside
                            this one appears only on bundles that already
                            carry that artifact, so until now a tenant could
                            see their backups and not take one away. */}
                        {(b.status === 'completed' || b.status === 'partial') && (
                          <button
                            type="button"
                            onClick={() => setExporting(b.id)}
                            disabled={exporting === b.id}
                            className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                            data-testid={`export-bundle-${b.id}`}
                            title="Download this bundle as a tar.gz"
                          >
                            {exporting === b.id
                              ? <Loader2 size={12} className="animate-spin" />
                              : <Download size={12} />}
                            Export
                          </button>
                        )}
                        {/* Inside the cell, not the row: a <div> child of <tr>
                            is invalid HTML and the parser hoists it out of the
                            table. The dialog is position:fixed. */}
                        {exporting === b.id && (
                          <BundleExportModal bundleId={b.id} onClose={() => setExporting(null)} />
                        )}
                        {b.exportArtifact && b.status === 'completed' && (
                          <button
                            type="button"
                            onClick={async () => {
                              try { await downloadTenantDataExport(b.id); }
                              catch (e) { window.alert(`Download failed: ${(e as Error).message}`); }
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-purple-300 px-2 py-1 text-xs font-medium text-purple-700 hover:bg-purple-50 dark:border-purple-700 dark:text-purple-300 dark:hover:bg-purple-950"
                            title="Download the encrypted GDPR data-export."
                          >
                            <Download size={12} /> GDPR <Lock size={10} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {progressBundleId && (
        <BundleProgressModal
          bundleId={progressBundleId}
          onClose={() => setProgressBundleId(null)}
        />
      )}

      {cartToDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-cart-title"
          data-testid="cart-delete-confirm"
        >
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl dark:bg-gray-800">
            <h2 id="delete-cart-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
              Delete this restore cart?
            </h2>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
              The cart and everything selected in it are discarded. Your backups are
              not affected — only this restore selection. This cannot be undone.
            </p>
            {deleteCart.isError && (
              <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-900/30 dark:text-red-300">
                {deleteCart.error instanceof Error
                  ? deleteCart.error.message
                  : 'Could not delete the cart.'}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setCartToDelete(null); deleteCart.reset(); }}
                disabled={deleteCart.isPending}
                className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  deleteCart.mutate(cartToDelete, {
                    // Only dismiss on success — a 409 (cart started executing
                    // between render and click) must stay visible.
                    onSuccess: () => setCartToDelete(null),
                  });
                }}
                disabled={deleteCart.isPending}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                data-testid="cart-delete-confirm-button"
              >
                {deleteCart.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Delete cart
              </button>
            </div>
          </div>
        </div>
      )}
    <BundleImportModal
        open={showImport}
        onClose={() => setShowImport(false)}
        scope="tenant"
        tenantId={tenantId ?? undefined}
      />
    </div>
  );
}

// ScheduleEditor was removed. Per platform policy, tenants
// can no longer set their own backup schedule — scheduled bundles
// are driven by a single platform-global cron. Operators inclusion-
// gate per-plan via `hosting_plans.include_in_scheduled_bundles`.

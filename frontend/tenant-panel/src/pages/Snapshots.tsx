import { useEffect, useRef, useState } from 'react';
import { Camera, Loader2, Trash2, Plus, X, Info, Clock, RotateCcw, AlertTriangle } from 'lucide-react';
import {
  useSnapshots,
  useCreateSnapshot,
  useDeleteSnapshot,
  useRestoreSnapshot,
} from '@/hooks/use-snapshots';
import { DEFAULT_SNAPSHOT_EXPIRY_HOURS, formatSnapshotExpiry, type TenantSnapshot } from '@insula/api-contracts';
import { useRefreshTaskCenter } from '@/hooks/use-task-center';
import SnapshotCreateProgressModal from '@/components/SnapshotCreateProgressModal';
import SnapshotRestoreProgressModal from '@/components/SnapshotRestoreProgressModal';
import SnapshotDataSize from '@/components/SnapshotDataSize';
import { DATA_SIZE_HELP, VOLUME_SIZE_HELP, formatVolumeSize } from '@/lib/format-snapshot-size';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import { useMyLifecycle } from '@/hooks/use-my-lifecycle';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import TimeCell from '@insula/ui-shared/components/ui/TimeCell';

function StatusBadge({ status }: { readonly status: string }) {
  const map: Record<string, string> = {
    ready: 'bg-green-50 text-green-700 border-green-200 dark:bg-green-900/40 dark:text-green-300 dark:border-green-700',
    creating: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700',
    error: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-900/40 dark:text-red-300 dark:border-red-700',
    deleting: 'bg-gray-50 text-gray-600 border-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:border-gray-600',
  };
  const c = map[status] ?? map.deleting;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${c}`}>
      {status === 'creating' && <Loader2 size={10} className="animate-spin" />}
      {status}
    </span>
  );
}

export default function Snapshots() {
  const snapsQ = useSnapshots();
  const createSnap = useCreateSnapshot();
  const deleteSnap = useDeleteSnapshot();
  const restoreSnap = useRestoreSnapshot();

  const snapshots = snapsQ.data?.data?.snapshots ?? [];
  const expiry = formatSnapshotExpiry(snapsQ.data?.data?.expiryHours ?? DEFAULT_SNAPSHOT_EXPIRY_HOURS);
  // Top-level (Rules of Hooks) — the table renders conditionally below.
  const { sortedData: sortedSnapshots, sortKey, sortDirection, onSort } = useSortable(snapshots, 'createdAt', 'desc');
  // SortableHeader defaults to px-5/py-3 — override to this table's px-6.
  const th = {
    currentKey: sortKey,
    direction: sortDirection,
    onSort,
    className: '!px-6 !py-3 font-medium text-gray-500 dark:text-gray-400',
  };

  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TenantSnapshot | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<TenantSnapshot | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreOpId, setRestoreOpId] = useState<string | null>(null);
  const [createTaskSnapId, setCreateTaskSnapId] = useState<string | null>(null);
  const refreshTasks = useRefreshTaskCenter();

  // This page stays mounted during a storage op (LifecycleGate
  // allowDuringStorageOp) so a restore's progress dialog survives it. While
  // an op runs, nothing here may start another one; and a restore started
  // before a reload or a navigation re-opens its progress.
  const lifecycle = useMyLifecycle().data;
  const storageState = lifecycle?.storageLifecycleState ?? null;
  const storageBusy = storageState !== null && storageState !== 'idle' && storageState !== 'failed';
  const BUSY_HINT = 'Unavailable while a storage operation is running';
  const activeRestoreId = lifecycle?.activeStorageOperation?.isSnapshotRestore
    ? lifecycle.activeStorageOperation.id
    : null;
  const dismissedRestoreId = useRef<string | null>(null);
  useEffect(() => {
    if (activeRestoreId && !restoreOpId && dismissedRestoreId.current !== activeRestoreId) {
      setRestoreOpId(activeRestoreId);
    }
  }, [activeRestoreId, restoreOpId]);

  const onCreate = () => {
    setCreateError(null);
    createSnap.mutate(label, {
      onSuccess: (res) => {
        setCreateOpen(false);
        setLabel('');
        // Show the task-center progress modal + nudge the chip to pick up
        // the just-enrolled task.
        setCreateTaskSnapId(res.data.id);
        refreshTasks();
      },
      onError: (e) => setCreateError(e instanceof Error ? e.message : 'Failed to create snapshot'),
    });
  };

  const onDelete = () => {
    if (!confirmDelete) return;
    deleteSnap.mutate(confirmDelete.id, { onSuccess: () => setConfirmDelete(null) });
  };

  const onRestore = () => {
    if (!confirmRestore) return;
    setRestoreError(null);
    restoreSnap.mutate(confirmRestore.id, {
      onSuccess: (res) => {
        setConfirmRestore(null);
        setRestoreOpId(res.data.operationId);
      },
      onError: (e) => setRestoreError(e instanceof Error ? e.message : 'Failed to start restore'),
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-900/40 dark:text-indigo-400">
          <Camera size={20} />
        </div>
        <div className="min-w-0 flex-1 basis-64">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100" data-testid="snapshots-heading">
            Snapshots
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            On-server recovery points of your files. Quick to take and restore — but they live on the same server.
          </p>
        </div>
        <button
          type="button"
          onClick={() => { setCreateOpen(true); setCreateError(null); setLabel(''); }}
          disabled={storageBusy}
          title={storageBusy ? BUSY_HINT : undefined}
          className="inline-flex items-center gap-2 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50 dark:disabled:opacity-40"
          data-testid="create-snapshot"
        >
          <Plus className="h-4 w-4" /> Take snapshot
        </button>
      </div>

      <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-300" data-testid="snapshots-notice">
        <Info size={16} className="mt-0.5 flex-shrink-0" />
        <span>
          Snapshots auto-delete after <strong>{expiry}</strong> and are stored on the same server — they are not
          off-site backups. For durable backups, use the <strong>Backups</strong> page.
        </span>
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        {snapsQ.isLoading && (
          <div className="flex items-center justify-center py-16" data-testid="snapshots-loading">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-gray-200 border-t-indigo-600" />
            <span className="ml-3 text-sm text-gray-500 dark:text-gray-400">Loading snapshots…</span>
          </div>
        )}
        {snapsQ.isError && (
          <div className="px-6 py-16 text-center" data-testid="snapshots-error">
            <p className="text-sm text-red-600">Failed to load snapshots: {(snapsQ.error as Error)?.message ?? 'Unknown error'}</p>
          </div>
        )}
        {!snapsQ.isLoading && !snapsQ.isError && snapshots.length === 0 && (
          <div className="px-6 py-16 text-center" data-testid="snapshots-empty">
            <Camera size={40} className="mx-auto text-gray-300 dark:text-gray-600" />
            <p className="mt-3 text-sm font-medium text-gray-900 dark:text-gray-100">No snapshots yet</p>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              Take a snapshot before a risky change so you can roll back quickly.
            </p>
          </div>
        )}
        {!snapsQ.isLoading && !snapsQ.isError && snapshots.length > 0 && (
          <div className="overflow-x-auto" data-testid="snapshots-table">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/50">
                  <SortableHeader label="Label" sortKey="label" {...th} />
                  <SortableHeader label="Status" sortKey="status" {...th} />
                  <SortableHeader label="Volume size" sortKey="sizeBytes" {...th} title={VOLUME_SIZE_HELP} className={`hidden sm:table-cell ${th.className}`} />
                  <SortableHeader label="Data size" sortKey="dataSizeBytes" {...th} title={DATA_SIZE_HELP} className={`hidden sm:table-cell ${th.className}`} />
                  <SortableHeader label="Created" sortKey="createdAt" {...th} className={`hidden lg:table-cell ${th.className}`} />
                  <SortableHeader label="Expires" sortKey="expiresAt" {...th} />
                  <th className="px-6 py-3 font-medium text-gray-500 dark:text-gray-400">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sortedSnapshots.map((s) => (
                  <tr key={s.id} className="border-b border-gray-100 dark:border-gray-700 last:border-0" data-testid={`snapshot-row-${s.id}`}>
                    <td className="px-6 py-3 text-gray-900 dark:text-gray-100">{s.label || <span className="font-mono text-xs text-gray-500 dark:text-gray-400">{s.id.slice(0, 12)}</span>}</td>
                    <td className="px-6 py-3">
                      <StatusBadge status={s.status} />
                      {s.status === 'error' && s.lastError && (
                        <p className="mt-1 max-w-xs truncate text-xs text-red-500" title={s.lastError}>{s.lastError}</p>
                      )}
                    </td>
                    <td className="hidden px-6 py-3 text-gray-600 dark:text-gray-400 sm:table-cell" data-testid={`snapshot-volume-size-${s.id}`}>{formatVolumeSize(s.sizeBytes)}</td>
                    <td className="hidden px-6 py-3 sm:table-cell">
                      <SnapshotDataSize bytes={s.dataSizeBytes} testId={`snapshot-data-size-${s.id}`} />
                    </td>
                    <td className="hidden px-6 py-3 text-gray-500 dark:text-gray-400 lg:table-cell"><TimeCell iso={s.createdAt} /></td>
                    <td className="px-6 py-3 text-gray-500 dark:text-gray-400">
                      <span className="inline-flex items-center gap-1"><Clock size={12} /> <TimeCell iso={s.expiresAt} mode="until" /></span>
                    </td>
                    <td className="px-6 py-3">
                      <div className="flex items-center gap-2">
                        {s.status === 'ready' && (
                          // Reverts the live volume in place to this snapshot
                          // (Longhorn snapshotRevert). Destructive — guarded by
                          // a confirm modal below.
                          <button
                            type="button"
                            onClick={() => { setConfirmRestore(s); setRestoreError(null); }}
                            disabled={storageBusy}
                            className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700 dark:disabled:opacity-40"
                            data-testid={`restore-snapshot-${s.id}`}
                            title={storageBusy ? BUSY_HINT : 'Restore your storage to this snapshot'}
                          >
                            <RotateCcw size={12} /> Restore
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(s)}
                          disabled={storageBusy}
                          title={storageBusy ? BUSY_HINT : undefined}
                          className="inline-flex items-center gap-1 rounded-md border border-red-300 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-700 dark:text-red-300 dark:hover:bg-red-950 dark:disabled:opacity-40"
                          data-testid={`delete-snapshot-${s.id}`}
                        >
                          <Trash2 size={12} /> Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create modal */}
      {createOpen && (
        <Modal title="Take a snapshot" onClose={() => setCreateOpen(false)}>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            Captures the current state of your files. It will auto-delete in {expiry}.
          </p>
          <label className="mt-4 block text-sm font-medium text-gray-700 dark:text-gray-300" htmlFor="snap-label">
            Label <span className="font-normal text-gray-500 dark:text-gray-400">(optional)</span>
          </label>
          <input
            id="snap-label"
            type="text"
            value={label}
            maxLength={200}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g. before plugin update"
            className="mt-1 w-full rounded-md border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
            data-testid="snapshot-label-input"
          />
          {createError && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{createError}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setCreateOpen(false)} className="rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700">Cancel</button>
            <button type="button" onClick={onCreate} disabled={createSnap.isPending} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50" data-testid="confirm-create-snapshot">
              {createSnap.isPending ? <Loader2 size={14} className="animate-spin" /> : <Camera size={14} />} Take snapshot
            </button>
          </div>
        </Modal>
      )}

      {/* Delete confirm modal */}
      {confirmDelete && (
        <Modal title="Delete snapshot?" onClose={() => setConfirmDelete(null)}>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            Permanently delete the snapshot{confirmDelete.label ? ` “${confirmDelete.label}”` : ''}? This can't be undone, but
            it won't affect your live files.
          </p>
          {deleteSnap.error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{(deleteSnap.error as Error).message}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmDelete(null)} className="rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700">Cancel</button>
            <button type="button" onClick={onDelete} disabled={deleteSnap.isPending} className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50" data-testid="confirm-delete-snapshot">
              {deleteSnap.isPending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Delete
            </button>
          </div>
        </Modal>
      )}

      {/* Restore confirm modal (destructive) */}
      {confirmRestore && (
        <Modal title="Restore this snapshot?" onClose={() => setConfirmRestore(null)}>
          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-300">
            <AlertTriangle size={16} className="mt-0.5 flex-shrink-0" />
            <span>
              This <strong>replaces all your current files</strong> with the snapshot
              {confirmRestore.label ? ` “${confirmRestore.label}”` : ''} taken {new Date(confirmRestore.createdAt).toLocaleString()}.
              Your site goes offline for a moment while it's restored, then restarts. Anything changed since the snapshot is lost.
            </span>
          </div>
          {restoreError && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{restoreError}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmRestore(null)} className="rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700">Cancel</button>
            <button type="button" onClick={onRestore} disabled={restoreSnap.isPending} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50" data-testid="confirm-restore-snapshot">
              {restoreSnap.isPending ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />} Restore
            </button>
          </div>
        </Modal>
      )}

      {/* Restore progress modal — step-by-step timeline of the restore */}
      {restoreOpId && (
        <SnapshotRestoreProgressModal
          operationId={restoreOpId}
          onClose={() => { dismissedRestoreId.current = restoreOpId; setRestoreOpId(null); snapsQ.refetch(); }}
        />
      )}

      {/* Create progress modal — task-center driven */}
      {createTaskSnapId && (
        <SnapshotCreateProgressModal snapshotId={createTaskSnapId} onClose={() => { setCreateTaskSnapId(null); snapsQ.refetch(); }} />
      )}
    </div>
  );
}

function Modal({ title, onClose, children }: { readonly title: string; readonly onClose: () => void; readonly children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl dark:bg-gray-800">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{title}</h2>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"><X size={18} /></button>
        </div>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

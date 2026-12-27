import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, CheckCircle2, AlertTriangle, X } from 'lucide-react';
import clsx from 'clsx';
import type { CopyRefusal } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';
import NodeText from '@/components/nodes/NodeText';

/**
 * Shared progress modal for lifecycle & storage operations.
 *
 * Polls `/api/v1/admin/storage/operations/:opId` every 1.5s. Renders a
 * stepwise progress bar with the current state + message and an error
 * banner with remediation when the op fails. Close button is disabled
 * until the op reaches a terminal state (idle / failed).
 *
 * Used by resize, suspend, resume, archive, restore, snapshot, and any
 * storage-lifecycle op that writes to `storage_operations`.
 */

interface StorageOperationResponse {
  readonly data: {
    readonly id: string;
    readonly opType: string;
    readonly state:
      | 'idle'
      | 'snapshotting'
      | 'quiescing'
      | 'resizing'
      | 'replacing'
      | 'restoring'
      | 'unquiescing'
      | 'archiving'
      | 'failed';
    readonly progressPct: number;
    readonly progressMessage: string | null;
    readonly lastError: string | null;
    readonly completedAt: string | null;
    /** A tenant move records here why its data could not follow (contracts `tenantMoveOperationSchema`). */
    readonly params?: { readonly copyBlocker?: CopyRefusal | null } | null;
  };
}

interface OperationProgressModalProps {
  readonly operationId: string | null;
  readonly title?: string;
  readonly onClose: () => void;
  /**
   * Rendered once the operation finishes SUCCESSFULLY.
   *
   * Exists for the follow-up an operation creates but cannot itself do — a
   * destructive resize leaves the old volume Released, and the moment the
   * operator learns the resize worked is the moment to offer clearing it up.
   * Not rendered on failure: the source volume is the fallback then.
   */
  readonly onSuccessSlot?: ReactNode;
}

export default function OperationProgressModal({ operationId, title, onClose, onSuccessSlot }: OperationProgressModalProps) {
  const { data, error } = useQuery<StorageOperationResponse, Error>({
    queryKey: ['operation-progress', operationId],
    queryFn: () => apiFetch(`/api/v1/admin/storage/operations/${operationId}`),
    enabled: operationId !== null,
    refetchInterval: (q) => {
      const s = q.state.data?.data.state;
      if (!s) return 1500;
      return s === 'idle' || s === 'failed' ? false : 1500;
    },
  });

  const op = data?.data;
  const isTerminal = op && (op.state === 'idle' || op.state === 'failed');
  const isFailure = op?.state === 'failed';
  // Finished, but not done: a move that left the tenant running on the target
  // with its data still on the node it came from. Green would send the
  // operator away from a tenant doing all its disk I/O across the network.
  const isLeftBehind = Boolean(isTerminal && !isFailure && op?.params?.copyBlocker);

  // Track whether the user has already dismissed so we don't re-open
  // on late polls. Reset whenever operationId changes.
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => { setDismissed(false); }, [operationId]);

  if (!operationId || dismissed) return null;

  return (
    <div
      className="fixed inset-0 z-60 flex items-center justify-center bg-black/50 p-4"
      data-testid="operation-progress-modal"
      onClick={(e) => { if (e.target === e.currentTarget) { setDismissed(true); onClose(); } }}
    >
      <div className="w-full max-w-lg rounded-xl bg-white dark:bg-gray-800 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {title ?? (op ? `${op.opType.replace(/_/g, ' ')} operation` : 'Operation in progress')}
          </h2>
          <div className="flex items-center gap-2">
            {/* "Run in Background" — the storage op continues server-side
                regardless of whether this modal is open. The operator
                can re-open progress from the Task Center chip. */}
            <button
              type="button"
              onClick={() => { setDismissed(true); onClose(); }}
              className="rounded-md border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
              data-testid="operation-progress-dismiss"
            >
              {isTerminal ? 'Close' : 'Run in Background'}
            </button>
            <button
              type="button"
              onClick={() => { setDismissed(true); onClose(); }}
              className="text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
              data-testid="operation-progress-close"
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="p-5 space-y-3">
          {error && !op && (
            <div className="rounded-md bg-red-50 dark:bg-red-900/20 p-3 text-sm text-red-800 dark:text-red-200" data-testid="operation-progress-error">
              Could not load operation status: {error.message}
            </div>
          )}

          {op && (
            <>
              <div className="flex items-center gap-2 text-sm">
                {isFailure ? (
                  <AlertTriangle size={18} className="text-red-500" />
                ) : isLeftBehind ? (
                  <AlertTriangle size={18} className="text-amber-500" />
                ) : isTerminal ? (
                  <CheckCircle2 size={18} className="text-green-500" />
                ) : (
                  <Loader2 size={18} className="animate-spin text-blue-500" />
                )}
                <span className={clsx(
                  'font-medium capitalize',
                  isFailure ? 'text-red-700 dark:text-red-300' :
                  isLeftBehind ? 'text-amber-700 dark:text-amber-300' :
                  isTerminal ? 'text-green-700 dark:text-green-300' :
                  'text-gray-900 dark:text-gray-100',
                )}>
                  {isLeftBehind ? 'Data not moved' : op.state}
                </span>
                <span className="ml-auto text-xs font-mono text-gray-500 dark:text-gray-400">
                  {op.progressPct}%
                </span>
              </div>

              <div className="h-2 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                <div
                  className={clsx(
                    'h-full transition-all duration-300',
                    isFailure ? 'bg-red-500' : isLeftBehind ? 'bg-amber-500' : isTerminal ? 'bg-green-500' : 'bg-blue-500',
                  )}
                  style={{ width: `${op.progressPct}%` }}
                  role="progressbar"
                  aria-valuenow={op.progressPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                />
              </div>

              {op.progressMessage && (isLeftBehind ? (
                <div className="rounded-md bg-amber-50 dark:bg-amber-900/20 p-3 text-sm text-amber-800 dark:text-amber-200" data-testid="operation-progress-left-behind">
                  <NodeText text={op.progressMessage} />
                </div>
              ) : (
                <p className="text-sm text-gray-600 dark:text-gray-300"><NodeText text={op.progressMessage} /></p>
              ))}

              {op.lastError && (
                <div className="rounded-md bg-red-50 dark:bg-red-900/20 p-3 text-sm" data-testid="operation-progress-last-error">
                  <p className="font-medium text-red-800 dark:text-red-200">Operation failed</p>
                  <p className="mt-1 text-xs text-red-700 dark:text-red-300 whitespace-pre-wrap"><NodeText text={op.lastError} /></p>
                </div>
              )}

              {isTerminal && !isFailure && (
                <p className="text-xs text-gray-500 dark:text-gray-400">Completed at {op.completedAt ? new Date(op.completedAt).toLocaleString() : 'just now'}</p>
              )}

              {/* Success-only follow-up. Withheld on failure on purpose: if
                  the operation did not finish, the source volume is the
                  fallback, and offering to delete it then would be offering to
                  destroy the recovery path. */}
              {isTerminal && !isFailure && !isLeftBehind && onSuccessSlot}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Pieces the cart panel and the progress modal share: the cart's status
 * badge, an item's status icon and type name, and an item's output.
 */
import { AlertCircle, CheckCircle2, Circle, Loader2, MinusCircle } from 'lucide-react';

import type { RestoreCartStatus, RestoreItemInfo, RestoreItemStatus, RestoreItemType } from './restore-cart-types.js';

const CART_STATUS: Readonly<Record<RestoreCartStatus, { label: string; cls: string }>> = {
  draft: { label: 'Draft', cls: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200' },
  executing: { label: 'Running', cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200' },
  paused: { label: 'Paused', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200' },
  done: { label: 'Done', cls: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200' },
  failed: { label: 'Failed', cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200' },
};

export function CartStatusBadge({ status }: { readonly status: RestoreCartStatus }) {
  const s = CART_STATUS[status] ?? CART_STATUS.draft;
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${s.cls}`} data-testid="restore-cart-status">
      {s.label}
    </span>
  );
}

export function ItemStatusIcon({ status }: { readonly status: RestoreItemStatus }) {
  if (status === 'done') return <CheckCircle2 className="h-4 w-4 flex-shrink-0 text-green-600 dark:text-green-400" aria-label="Done" />;
  if (status === 'applying') return <Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-blue-600 dark:text-blue-400" aria-label="Running" />;
  if (status === 'failed') return <AlertCircle className="h-4 w-4 flex-shrink-0 text-red-600 dark:text-red-400" aria-label="Failed" />;
  if (status === 'skipped') return <MinusCircle className="h-4 w-4 flex-shrink-0 text-gray-500 dark:text-gray-400" aria-label="Skipped" />;
  return <Circle className="h-4 w-4 flex-shrink-0 text-gray-500 dark:text-gray-400" aria-label="Waiting" />;
}

export function itemTypeLabel(type: RestoreItemType): string {
  switch (type) {
    case 'config-tables': return 'Config tables';
    case 'deployments-by-id': return 'Deployment(s)';
    case 'domains-by-id': return 'Domain(s)';
    case 'mailboxes-by-address': return 'Mailbox(es)';
    case 'files-paths': return 'File(s)';
    case 'databases-by-id': return 'Database(s)';
    default: return type;
  }
}

/**
 * What an item reported and, when it failed, why — in full. Both are
 * multi-line (a database restore writes one line per instance and one per
 * failed database), so they keep their line breaks and wrap long lines
 * instead of being cut at the panel's edge.
 */
export function ItemOutput({ item }: { readonly item: RestoreItemInfo }) {
  return (
    <>
      {item.progressMessage && (
        <pre
          className="mt-1 whitespace-pre-wrap break-words rounded bg-gray-50 px-2 py-1 font-mono text-xs text-gray-700 dark:bg-gray-900/60 dark:text-gray-300"
          data-testid={`restore-item-output-${item.id}`}
        >
          {item.progressMessage}
        </pre>
      )}
      {item.lastError && (
        <pre
          className="mt-1 whitespace-pre-wrap break-words rounded bg-red-50 px-2 py-1 font-mono text-xs text-red-700 dark:bg-red-900/30 dark:text-red-300"
          data-testid={`restore-item-error-${item.id}`}
        >
          {item.lastError}
        </pre>
      )}
    </>
  );
}

/** "45 s", "3 min 05 s", "1 h 02 min". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

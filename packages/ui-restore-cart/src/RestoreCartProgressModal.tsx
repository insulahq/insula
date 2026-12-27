/**
 * A restore cart's run, step by step.
 *
 * Opens when the cart is executed, and from the task center for as long as
 * the run's task row is there, so closing it (or leaving the page) never
 * loses sight of a restore. Shows each item with its state, its timing and
 * its whole output; a restore that copies files first takes a safety
 * snapshot, which is shown as its own step.
 *
 * Presentation only: the panel passes the cart (from its own polling query)
 * and, outside the cart page, how to open it.
 */
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Circle, Loader2, X } from 'lucide-react';

import { CartStatusBadge, ItemOutput, ItemStatusIcon, formatDuration, itemTypeLabel } from './cart-status.js';
import type { RestoreCartDetail, RestoreItemInfo } from './restore-cart-types.js';

export interface RestoreCartProgressModalProps {
  readonly cart: RestoreCartDetail | undefined;
  readonly isLoading: boolean;
  readonly error: unknown;
  readonly onClose: () => void;
  /** Outside the cart page: go to it (to retry a failed item, say). */
  readonly onOpenCart?: () => void;
  /**
   * The Execute call's own error. Shown when the cart has nothing to say for
   * it — a refusal before the run began (409, already running) or a lost
   * connection — instead of a window that shows a cart which never started.
   */
  readonly runError?: unknown;
}

type StepState = 'waiting' | 'running' | 'done' | 'failed';

/**
 * The safety snapshot a cart with files in it takes before any item runs.
 * Null when the cart has no files item (no snapshot is taken).
 */
export function snapshotStep(cart: RestoreCartDetail): StepState | null {
  if (!cart.items.some((i) => i.type === 'files-paths')) return null;
  if (cart.preRestoreSnapshotId) return 'done';
  const anyStarted = cart.items.some((i) => i.status !== 'pending');
  if (cart.status === 'executing') return anyStarted ? 'waiting' : 'running';
  if (cart.status === 'failed' && !anyStarted) return 'failed';
  return 'waiting';
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function itemTiming(item: RestoreItemInfo, now: number): string | null {
  if (!item.startedAt) return null;
  const start = Date.parse(item.startedAt);
  if (item.status === 'applying') return `running for ${formatDuration(now - start)}`;
  if (item.finishedAt) return `took ${formatDuration(Date.parse(item.finishedAt) - start)}`;
  return null;
}

export function RestoreCartProgressModal(p: RestoreCartProgressModalProps) {
  const { cart, isLoading, error, onClose, onOpenCart, runError } = p;
  const running = cart?.status === 'executing';
  const now = useNow(running);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  // Focus moves into the dialog when it opens and back to what had it when it
  // closes (the Execute button, or the task center row).
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => { before?.focus(); };
  }, []);

  const items = cart?.items ?? [];
  const finished = items.filter((i) => i.status === 'done' || i.status === 'skipped').length;
  const pct = items.length > 0 ? Math.round((finished / items.length) * 100) : 0;
  const snapshot = cart ? snapshotStep(cart) : null;
  const elapsed = cart?.startedAt
    ? formatDuration((cart.finishedAt && !running ? Date.parse(cart.finishedAt) : now) - Date.parse(cart.startedAt))
    : null;
  const showRunError = !!runError && !running && !cart?.lastError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="restore-cart-progress-title"
      data-testid="restore-cart-progress-modal"
      ref={dialogRef}
      tabIndex={-1}
      // On the dialog, not the window: a window listener would close every
      // stacked modal (a task-center host may hold several) on one press.
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
    >
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl bg-white shadow-xl dark:bg-gray-800">
        <header className="flex items-start justify-between gap-3 border-b border-gray-200 px-4 py-3 dark:border-gray-700">
          <div className="min-w-0">
            <h2 id="restore-cart-progress-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
              Restore progress
            </h2>
            {cart && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                <CartStatusBadge status={cart.status} />
                <span data-testid="restore-cart-progress-count" aria-live="polite">{finished} of {items.length} item(s) restored</span>
                {elapsed && <span>· {running ? 'running for' : 'took'} {elapsed}</span>}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
            aria-label="Close"
            data-testid="restore-cart-progress-close"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        {cart && (
          <div
            className="h-1.5 w-full bg-gray-100 dark:bg-gray-700"
            role="progressbar"
            aria-label="Items restored"
            aria-valuemin={0}
            aria-valuemax={items.length}
            aria-valuenow={finished}
          >
            <div
              className={`h-1.5 transition-all ${cart.status === 'failed' ? 'bg-red-500' : 'bg-green-500'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-4 py-3">
          {isLoading && !cart && (
            <div className="flex items-center justify-center py-8 text-sm text-gray-500 dark:text-gray-400">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading…
            </div>
          )}
          {!!error && !cart && (
            <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-900/40 dark:text-red-200">
              {error instanceof Error ? error.message : 'The restore could not be loaded.'}
            </div>
          )}
          {showRunError && (
            <div
              className="mb-3 flex gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-900/40 dark:text-red-200"
              data-testid="restore-cart-progress-run-error"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
              <span className="min-w-0 whitespace-pre-wrap break-words">
                {runError instanceof Error ? runError.message : 'The restore could not be started.'}
              </span>
            </div>
          )}
          {/* A retry keeps the last run's error on the cart until it ends. */}
          {cart?.lastError && !running && (
            <div
              className="mb-3 flex gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-900/40 dark:text-red-200"
              data-testid="restore-cart-progress-error"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
              <span className="min-w-0 whitespace-pre-wrap break-words">{cart.lastError}</span>
            </div>
          )}
          {cart && (
            <ol className="space-y-2">
              {snapshot && <SnapshotStep state={snapshot} snapshotId={cart.preRestoreSnapshotId} />}
              {items.map((it) => (
                <li
                  key={it.id}
                  className="rounded-md border border-gray-200 px-3 py-2 dark:border-gray-700"
                  data-testid={`restore-cart-progress-item-${it.id}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <ItemStatusIcon status={it.status} />
                    <span className="rounded bg-gray-100 px-1 text-xs text-gray-600 dark:bg-gray-700 dark:text-gray-300">{it.seq}</span>
                    <span className="min-w-0 break-words text-sm font-medium text-gray-900 dark:text-gray-100">
                      {it.label ?? itemTypeLabel(it.type)}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400">{itemTypeLabel(it.type)}</span>
                    {itemTiming(it, now) && (
                      <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">{itemTiming(it, now)}</span>
                    )}
                  </div>
                  <ItemOutput item={it} />
                </li>
              ))}
            </ol>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
          {running && (
            <p className="mr-auto text-xs text-gray-500 dark:text-gray-400">
              The restore keeps running if you close this. Open it again from the task center.
            </p>
          )}
          {onOpenCart && (
            <button
              type="button"
              onClick={onOpenCart}
              className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
              data-testid="restore-cart-progress-open-cart"
            >
              Open cart
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-700"
            data-testid="restore-cart-progress-dismiss"
          >
            {running ? 'Run in background' : 'Close'}
          </button>
        </footer>
      </div>
    </div>
  );
}

const SNAPSHOT_TEXT: Readonly<Record<StepState, string>> = {
  waiting: 'Taken before the first file is restored, so the files can be rolled back.',
  running: 'Taking a snapshot of the volume so the files can be rolled back…',
  done: 'The volume can be rolled back to this snapshot.',
  failed: 'The snapshot could not be taken, so nothing was restored.',
};

function SnapshotStep({ state, snapshotId }: { readonly state: StepState; readonly snapshotId: string | null }) {
  const icon = state === 'done'
    ? <CheckCircle2 className="h-4 w-4 flex-shrink-0 text-green-600 dark:text-green-400" aria-label="Done" />
    : state === 'running'
      ? <Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-blue-600 dark:text-blue-400" aria-label="Running" />
      : state === 'failed'
        ? <AlertCircle className="h-4 w-4 flex-shrink-0 text-red-600 dark:text-red-400" aria-label="Failed" />
        : <Circle className="h-4 w-4 flex-shrink-0 text-gray-500 dark:text-gray-400" aria-label="Waiting" />;
  return (
    <li className="rounded-md border border-gray-200 px-3 py-2 dark:border-gray-700" data-testid="restore-cart-progress-snapshot">
      <div className="flex items-center gap-2">
        {icon}
        <span className="text-sm font-medium text-gray-900 dark:text-gray-100">Safety snapshot</span>
        {snapshotId && <code className="text-xs text-gray-500 dark:text-gray-400">{snapshotId}</code>}
      </div>
      <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">{SNAPSHOT_TEXT[state]}</p>
    </li>
  );
}

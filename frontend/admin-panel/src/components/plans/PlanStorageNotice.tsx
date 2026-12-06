import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import type { PlanTenantStorage } from '@insula/api-contracts';
import { useResizeTenant } from '@/hooks/use-storage-lifecycle';

/** The 409 PLAN_STORAGE_SHRINK_AFFECTS_TENANTS details: the tenants a smaller plan size would leave over their limit. */
export interface PlanStorageShrink {
  readonly tenantCount: number;
  readonly tenants: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly currentGi: number;
  readonly targetGi: number;
}

interface ShrinkConfirmProps {
  readonly shrink: PlanStorageShrink;
  readonly pending: boolean;
  readonly onKeep: () => void;
  readonly onCancel: () => void;
}

/**
 * A smaller plan size never shrinks a tenant's volume. The plan can still get
 * the smaller size if the tenants that follow it keep theirs as a limit of
 * their own.
 */
export function PlanStorageShrinkConfirm({ shrink, pending, onKeep, onCancel }: ShrinkConfirmProps) {
  const { tenantCount: n, tenants, currentGi, targetGi } = shrink;
  const more = n - tenants.length;
  return (
    <div className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 text-sm text-amber-900 dark:text-amber-200" data-testid="plan-storage-shrink">
      <p className="flex items-start gap-2 font-medium">
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        {n === 1 ? '1 tenant on this plan has' : `${n} tenants on this plan have`} {currentGi} GiB of storage, and changing a plan never shrinks a tenant&apos;s volume.
      </p>
      <p className="mt-1 text-amber-800 dark:text-amber-300">
        Save the plan at {targetGi} GiB and keep {n === 1 ? 'this tenant' : 'these tenants'} at {currentGi} GiB as a limit of {n === 1 ? 'its' : 'their'} own?
        New tenants, and tenants moved to the plan later, get {targetGi} GiB.
      </p>
      <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" data-testid="plan-storage-shrink-tenants">
        {tenants.map((t) => t.name).join(', ')}{more > 0 ? `, and ${more} more` : ''}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" onClick={onKeep} disabled={pending} className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50" data-testid="plan-storage-keep">
          {pending && <Loader2 size={12} className="animate-spin" />} Keep their {currentGi} GiB and save
        </button>
        <button type="button" onClick={onCancel} disabled={pending} className="rounded-lg border border-amber-300 dark:border-amber-700 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40">
          Back to the form
        </button>
      </div>
    </div>
  );
}

interface ResultProps {
  readonly result: PlanTenantStorage;
  readonly sizeGi: number;
  readonly onClose: () => void;
}

/** What the saved storage change did to the tenants on the plan, with a retry for each grow that did not start. */
export function PlanStorageResult({ result, sizeGi, onClose }: ResultProps) {
  const resize = useResizeTenant();
  const [retried, setRetried] = useState<Record<string, 'started' | string>>({});
  const retry = async (tenantId: string) => {
    try {
      // Grow only, like the plan edit: a volume that became larger meanwhile stays as it is.
      await resize.mutateAsync({ tenantId, newMib: Math.round(sizeGi * 1024), growOnly: true });
      setRetried((r) => ({ ...r, [tenantId]: 'started' }));
    } catch (err) {
      setRetried((r) => ({ ...r, [tenantId]: err instanceof Error ? err.message : 'Failed' }));
    }
  };
  return (
    <div className="rounded-lg border border-green-300 dark:border-green-800 bg-green-50 dark:bg-green-900/20 p-3 text-sm text-green-900 dark:text-green-200" data-testid="plan-storage-result">
      <p className="flex items-start gap-2 font-medium">
        <CheckCircle2 size={16} className="mt-0.5 shrink-0" /> Plan saved.
      </p>
      {result.grown > 0 && (
        <p className="mt-1" data-testid="plan-storage-grown">
          The {result.grown === 1 ? 'volume of 1 tenant' : `volumes of ${result.grown} tenants`} on this plan {result.grown === 1 ? 'is' : 'are'} growing to {sizeGi} GiB, online.
        </p>
      )}
      {result.kept > 0 && (
        <p className="mt-1" data-testid="plan-storage-kept">
          {result.kept === 1 ? '1 tenant keeps its' : `${result.kept} tenants keep their`} current storage as a limit of {result.kept === 1 ? 'its' : 'their'} own.
        </p>
      )}
      {result.failed.length > 0 && (
        <div className="mt-2 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-2 text-amber-900 dark:text-amber-200" data-testid="plan-storage-failed">
          <p className="text-xs font-medium">These volumes did not start growing and are still smaller than {sizeGi} GiB:</p>
          <ul className="mt-1 space-y-1 text-xs">
            {result.failed.map((f) => (
              <li key={f.tenantId} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{f.name}</span>
                <span className="text-amber-800 dark:text-amber-300">{retried[f.tenantId] && retried[f.tenantId] !== 'started' ? retried[f.tenantId] : f.reason}</span>
                {retried[f.tenantId] === 'started'
                  ? <span className="text-green-700 dark:text-green-300">growing</span>
                  : (
                    <button type="button" onClick={() => retry(f.tenantId)} disabled={resize.isPending} className="rounded border border-amber-300 dark:border-amber-700 px-2 py-0.5 hover:bg-amber-100 dark:hover:bg-amber-900/40 disabled:opacity-50" data-testid={`plan-storage-retry-${f.tenantId}`}>
                      Retry
                    </button>
                  )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mt-2">
        <button type="button" onClick={onClose} className="rounded-lg border border-green-300 dark:border-green-800 px-3 py-1.5 text-xs text-green-900 dark:text-green-200 hover:bg-green-100 dark:hover:bg-green-900/40" data-testid="plan-storage-close">
          Close
        </button>
      </div>
    </div>
  );
}

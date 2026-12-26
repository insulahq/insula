import { useEffect } from 'react';
import { Loader2, RefreshCw, X, Cpu, MemoryStick, HardDrive, Mail } from 'lucide-react';
import { useResourceMetrics, useRefreshMetrics } from '@/hooks/use-resource-metrics';
import { useMailboxUsage } from '@/hooks/use-email';
import { useTenantContext } from '@/hooks/use-tenant-context';
import { useResourceAvailability as useTenantCpuModel } from '@/hooks/use-resource-availability';
import { resourceBarColor, resourcePercent, resourceRatio } from '@insula/ui-shared/lib/resource-usage';

interface ResourceMetricsModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

/**
 * Placeholder for a value the API did not give us a number for.
 *
 * These formatters render fields typed `number` by a HAND-WRITTEN interface in
 * use-resource-metrics.ts — the resource-metrics response is not built from a
 * shared Zod contract, so TypeScript cannot catch the server sending null.
 * When it does, `null.toFixed()` throws during render, and the app-level
 * ErrorBoundary replaces the WHOLE panel with "Something went wrong" until a
 * hard reload. A missing number must degrade to a dash, not take the SPA down.
 */
const NO_VALUE = '—';

/** True for null, undefined and NaN — none of which can be formatted. */
function isUnusable(value: number | null | undefined): value is null | undefined {
  return value == null || Number.isNaN(value);
}

/** Format CPU values: e.g. 0.02 cores, 1.0 cores */
function formatCpu(value: number | null | undefined): string {
  if (isUnusable(value)) return NO_VALUE;
  if (value >= 10) return `${value.toFixed(0)} cores`;
  if (value >= 1) return `${value.toFixed(1)} cores`;
  return `${value.toFixed(2)} cores`;
}

/** Smart format for memory/storage: < 1 Gi show as Mi, else Gi */
function formatBytes(valueGi: number | null | undefined): string {
  if (isUnusable(valueGi)) return NO_VALUE;
  if (valueGi <= 0) return '0 Mi';
  if (valueGi < 0.001) {
    const mb = valueGi * 1024;
    return `${mb.toFixed(2)} Mi`;
  }
  if (valueGi < 1) {
    const mi = valueGi * 1024;
    if (mi >= 100) return `${mi.toFixed(0)} Mi`;
    if (mi >= 10) return `${mi.toFixed(1)} Mi`;
    return `${mi.toFixed(2)} Mi`;
  }
  if (valueGi >= 10) return `${valueGi.toFixed(0)} Gi`;
  return `${valueGi.toFixed(1)} Gi`;
}

/** Compact format for header tags */
// One decimal below ten, matching the dashboard tile — the header chip sat
// beside it reading "0.00/1.0", two different precisions for the same
// quantity on the same screen.
function formatCpuCompact(value: number | null | undefined): string {
  if (isUnusable(value)) return NO_VALUE;
  if (value >= 10) return value.toFixed(0);
  return value.toFixed(1);
}

function formatBytesCompact(valueGi: number | null | undefined): string {
  if (isUnusable(valueGi)) return NO_VALUE;
  if (valueGi <= 0) return '0Mi';
  if (valueGi < 1) {
    const mi = valueGi * 1024;
    if (mi >= 100) return `${mi.toFixed(0)}Mi`;
    if (mi >= 10) return `${mi.toFixed(1)}Mi`;
    return `${mi.toFixed(2)}Mi`;
  }
  if (valueGi >= 10) return `${valueGi.toFixed(0)}Gi`;
  return `${valueGi.toFixed(1)}Gi`;
}

/** Format relative time from ISO string */
function relativeTime(isoString: string): string {
  const now = Date.now();
  const then = new Date(isoString).getTime();
  const diffMs = now - then;

  if (diffMs < 0) return 'just now';

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return 'just now';

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;

  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function ProgressBar({ ratio }: { readonly ratio: number }) {
  const pct = Math.min(Math.max(ratio * 100, 0), 100);

  let barColor: string;
  if (ratio >= 0.8) {
    barColor = 'bg-red-500 dark:bg-red-400';
  } else if (ratio >= 0.5) {
    barColor = 'bg-amber-500 dark:bg-amber-400';
  } else {
    barColor = 'bg-green-500 dark:bg-green-400';
  }

  return (
    <div className="h-2.5 w-full rounded-full bg-gray-200 dark:bg-gray-700">
      <div
        className={`h-2.5 rounded-full transition-all ${barColor}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function ResourceSection({
  icon,
  label,
  inUse,
  reserved,
  available,
  formatValue,
  inUseLabel,
  reservedLabel,
  availableLabel,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly inUse: number | null;
  /** Null hides the reservation band and row entirely. */
  readonly reserved: number | null;
  readonly available: number | null;
  readonly formatValue: (v: number | null) => string;
  readonly inUseLabel: string;
  readonly reservedLabel: string;
  readonly availableLabel: string;
}) {
  // Shared policy — see packages/ui-shared/src/lib/resource-usage.ts. This used to warn at 50% and go
  // red at 80%, so a tenant at 60% of plan saw an alarming orange bar here and
  // a normal one on the Resource Usage page, for the same number.
  const inUseRatio = resourceRatio(inUse, available);
  const inUsePct = resourcePercent(inUse, available);
  const reservedPct = reserved === null ? 0 : resourcePercent(reserved, available);
  const barColor = resourceBarColor(inUseRatio);

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {icon}
        <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{label}</span>
      </div>
      {/* Combined bar: grey=reserved, colored=in-use */}
      <div className="relative h-3 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
        {/* Reserved (grey) layer — absent when there is no reservation */}
        {reserved !== null && (
          <div
            className="absolute inset-y-0 left-0 bg-gray-400/40 dark:bg-gray-500/40 rounded-full"
            style={{ width: `${reservedPct}%` }}
          />
        )}
        {/* In-use (colored) layer */}
        <div
          className={`absolute inset-y-0 left-0 rounded-full transition-all ${barColor}`}
          style={{ width: `${inUsePct}%` }}
        />
      </div>
      <p className="text-xs text-gray-600 dark:text-gray-400">
        {reserved === null
          ? `${formatValue(inUse)} used / ${formatValue(available)} ceiling`
          : `${formatValue(inUse)} used / ${formatValue(reserved)} reserved / ${formatValue(available)} available`}
      </p>
      <div className="space-y-1 pl-1">
        <div className="flex justify-between text-xs">
          <span className="text-gray-500 dark:text-gray-400">In Use</span>
          <span className="font-medium text-gray-700 dark:text-gray-300">
            {formatValue(inUse)}
            <span className="ml-1 text-gray-400 dark:text-gray-500">({inUseLabel})</span>
          </span>
        </div>
        {reserved !== null && (
          <div className="flex justify-between text-xs">
            <span className="text-gray-500 dark:text-gray-400">Reserved</span>
            <span className="font-medium text-gray-700 dark:text-gray-300">
              {formatValue(reserved)}
              <span className="ml-1 text-gray-400 dark:text-gray-500">({reservedLabel})</span>
            </span>
          </div>
        )}
        <div className="flex justify-between text-xs">
          <span className="text-gray-500 dark:text-gray-400">Available</span>
          <span className="font-medium text-gray-700 dark:text-gray-300">
            {formatValue(available)}
            <span className="ml-1 text-gray-400 dark:text-gray-500">({availableLabel})</span>
          </span>
        </div>
      </div>
    </div>
  );
}

export default function ResourceMetricsModal({ open, onClose }: ResourceMetricsModalProps) {
  const { data, isLoading } = useResourceMetrics();
  const refreshMetrics = useRefreshMetrics();
  const { tenantId } = useTenantContext();
  const { data: mailboxUsageData } = useMailboxUsage(tenantId ?? undefined);
  const { data: tenantCpuData } = useTenantCpuModel(tenantId ?? undefined);
  const tieredCpu = tenantCpuData?.data?.cpuModel === 'tiered';

  useEffect(() => {
    if (open) {
      refreshMetrics.mutate();
    }
  }, [open]);

  if (!open) return null;

  const metrics = data?.data;
  const mailboxUsage = mailboxUsageData?.data;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        data-testid="resource-metrics-modal"
      >
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            Resource Usage Details
          </h2>
          <button
            onClick={onClose}
            className="rounded-md p-1.5 text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 hover:text-gray-600 dark:hover:text-gray-300"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {isLoading && (
          <div className="flex items-center justify-center py-10">
            <Loader2 size={24} className="animate-spin text-gray-400" />
          </div>
        )}

        {!isLoading && !metrics && (
          <p className="text-sm text-gray-500 dark:text-gray-400 text-center py-10">
            No metrics data available.
          </p>
        )}

        {metrics && (
          <div className="space-y-5">
            {/* ★ No reservation row for a tiered tenant (ADR-062): there
                is no CPU reservation to report, and `available` here is the
                burst ceiling rather than a plan limit. */}
            <ResourceSection
              icon={<Cpu size={16} className="text-blue-500 dark:text-blue-400" />}
              label="CPU"
              inUse={metrics.cpu.inUse}
              reserved={tieredCpu ? null : metrics.cpu.reserved}
              available={metrics.cpu.available}
              formatValue={formatCpu}
              inUseLabel="actual current consumption"
              reservedLabel="allocated by deployments"
              availableLabel={tieredCpu ? 'burst ceiling from your plan' : 'subscription plan limit'}
            />

            <div className="border-t border-gray-100 dark:border-gray-700" />

            <ResourceSection
              icon={<MemoryStick size={16} className="text-purple-500 dark:text-purple-400" />}
              label="Memory"
              inUse={metrics.memory.inUse}
              reserved={metrics.memory.reserved}
              available={metrics.memory.available}
              formatValue={formatBytes}
              inUseLabel="actual current consumption"
              reservedLabel="allocated by deployments"
              availableLabel="subscription plan limit"
            />

            <div className="border-t border-gray-100 dark:border-gray-700" />

            <ResourceSection
              icon={<HardDrive size={16} className="text-emerald-500 dark:text-emerald-400" />}
              label="Storage"
              inUse={metrics.storage.inUse}
              reserved={metrics.storage.reserved}
              available={metrics.storage.available}
              formatValue={formatBytes}
              inUseLabel="actual disk space used"
              reservedLabel="PVC allocated capacity"
              availableLabel="subscription plan limit"
            />

            {mailboxUsage && (
              <>
                <div className="border-t border-gray-100 dark:border-gray-700" />
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Mail size={16} className="text-rose-500 dark:text-rose-400" />
                      <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                        Mail accounts
                      </span>
                    </div>
                    <span
                      className="text-sm font-semibold text-gray-900 dark:text-gray-100"
                      data-testid="mail-accounts-count"
                    >
                      {mailboxUsage.current} / {mailboxUsage.limit}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                    <div
                      className={
                        mailboxUsage.current >= mailboxUsage.limit
                          ? 'h-2 rounded-full bg-red-500 dark:bg-red-400'
                          : mailboxUsage.current / Math.max(1, mailboxUsage.limit) >= 0.8
                            ? 'h-2 rounded-full bg-amber-500 dark:bg-amber-400'
                            : 'h-2 rounded-full bg-rose-500 dark:bg-rose-400'
                      }
                      style={{
                        width: `${Math.min(100, (mailboxUsage.current / Math.max(1, mailboxUsage.limit)) * 100)}%`,
                      }}
                    />
                  </div>
                  <p className="text-xs text-gray-400 dark:text-gray-500 pl-1">
                    {mailboxUsage.source === 'tenant_override'
                      ? 'Limit set by per-tenant override'
                      : 'Limit from hosting plan'}
                  </p>
                </div>
              </>
            )}

            {(metrics.cpu.inUse === 0 && (metrics.cpu.reserved ?? 0) > 0) || (metrics.memory.inUse === 0 && (metrics.memory.reserved ?? 0) > 0) ? (
              <p className="text-xs text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-3 py-2">
                Exact resource usage will be available within 60 seconds after pod start.
              </p>
            ) : null}

            <div className="border-t border-gray-100 dark:border-gray-700" />

            <div className="flex items-center justify-between">
              <span className="text-xs text-gray-400 dark:text-gray-500">
                Last updated: {relativeTime(metrics.lastUpdatedAt)}
              </span>
              <button
                onClick={() => refreshMetrics.mutate()}
                disabled={refreshMetrics.isPending}
                className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
                data-testid="refresh-metrics-button"
              >
                <RefreshCw size={12} className={refreshMetrics.isPending ? 'animate-spin' : ''} />
                Refresh
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Re-export compact formatters for use in Header tags
export { formatCpuCompact, formatBytesCompact };

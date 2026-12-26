import { Cpu, MemoryStick, HardDrive, Gauge, Mail, ArrowUpDown, Loader2, RefreshCw } from 'lucide-react';
import clsx from 'clsx';
import { useTenantContext } from '@/hooks/use-tenant-context';
import { useResourceAvailability as useTenantCpuModel, CPU_TIER_LABEL } from '@/hooks/use-resource-availability';
import { useResourceMetrics, useRefreshMetrics } from '@/hooks/use-resource-metrics';
import {
  resourceBarColor, resourcePercent, resourceRatio, resourceStatus,
  formatCpu, formatGiB as formatBytes,
} from '@insula/ui-shared/lib/resource-usage';
import { useMailboxUsage } from '@/hooks/use-email';
import { useSubscription } from '@/hooks/use-subscription';
import { useBandwidth, type TenantBandwidthUsage } from '@/hooks/use-bandwidth';

/**
 * Round-4 Phase C: dedicated Resource Usage dashboard.
 *
 * Gap scan HIGH-5: the backend exposes
 * `GET /api/v1/tenants/:id/resource-metrics` and
 * `GET /api/v1/tenants/:id/resource-availability` but the tenant
 * panel only consumed them inside:
 *   1. The header ResourceUsagePanel pill (quick summary)
 *   2. The ResourceMetricsModal (popup, no permalink)
 *   3. The ResourceRequirementCheck component (deployment gate)
 *
 * This new page gives tenants a permalink dashboard view of their
 * plan limits vs actual usage across CPU, memory, storage, and
 * mail accounts. Plan limits come from the subscription endpoint
 * added alongside this phase; metrics come from the existing
 * useResourceMetrics hook.
 */
export interface ResourceUsageProps {
  /**
   * Rendered inside Monitoring's tab strip, which already carries the page
   * heading. Standalone it keeps its own, so the old route still reads as a
   * page rather than a headless fragment.
   */
  readonly embedded?: boolean;
}

export default function ResourceUsage({ embedded = false }: ResourceUsageProps = {}) {
  const { tenantId } = useTenantContext();
  const { data: metricsData, isLoading: metricsLoading } = useResourceMetrics();
  const refresh = useRefreshMetrics();
  const { data: mailboxUsageData } = useMailboxUsage(tenantId ?? undefined);
  const { data: subscriptionData } = useSubscription(tenantId ?? undefined);
  // Which CPU model governs this tenant — one source, see
  // use-resource-availability.
  const { data: tenantCpuData } = useTenantCpuModel(tenantId ?? undefined);
  const tenantCpu = tenantCpuData?.data;
  const tieredCpu = tenantCpu?.cpuModel === 'tiered';
  const { data: bandwidthData } = useBandwidth();

  const metrics = metricsData?.data;
  const mailboxUsage = mailboxUsageData?.data;
  const bandwidth = bandwidthData?.data;
  const subscription = subscriptionData?.data;
  const plan = subscription?.plan;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          {!embedded && <Gauge size={28} className="text-gray-700 dark:text-gray-300" />}
          <div>
            {!embedded && (
              <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100" data-testid="resource-usage-heading">
                Resource Usage
              </h1>
            )}
            {plan && (
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Limits from your <span className="font-semibold">{plan.name}</span> plan
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
          data-testid="refresh-button"
        >
          <RefreshCw size={14} className={refresh.isPending ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {metricsLoading && (
        <div className="flex items-center justify-center py-12">
          <Loader2 size={24} className="animate-spin text-brand-500" />
        </div>
      )}

      {!metricsLoading && !metrics && (
        <div className="rounded-xl border border-dashed border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-900 px-5 py-12 text-center text-sm text-gray-500 dark:text-gray-400">
          No metrics data available. Metrics are collected every 60 seconds — try
          refreshing in a moment.
        </div>
      )}

      {metrics && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* ★ No reservation band for a tiered tenant (ADR-062).
              They have no CPU reservation: an application asks for a share
              and is bounded by the plan's ceiling. `available` is that
              ceiling here — see tenant-display-limits.ts — so the honest
              card is used-against-ceiling with nothing else on the bar. */}
          <ResourceCard
            icon={<Cpu size={18} className="text-blue-500 dark:text-blue-400" />}
            label="CPU"
            inUse={metrics.cpu.inUse}
            reserved={tieredCpu ? null : metrics.cpu.reserved}
            available={metrics.cpu.available}
            unit="cores"
            formatValue={orDash(formatCpu)}
            testId="cpu-card"
            limitLabel={tieredCpu ? 'Ceiling' : 'Available'}
            note={tieredCpu
              ? `Your applications share the machine at the ${tenantCpu?.cpuTier ? CPU_TIER_LABEL[tenantCpu.cpuTier].toLowerCase() : 'standard'} level and burst to the ceiling when it is free.`
              : undefined}
          />
          <ResourceCard
            icon={<MemoryStick size={18} className="text-purple-500 dark:text-purple-400" />}
            label="Memory"
            inUse={metrics.memory.inUse}
            reserved={metrics.memory.reserved}
            available={metrics.memory.available}
            unit="GB"
            formatValue={orDash(formatBytes)}
            testId="memory-card"
          />
          <ResourceCard
            icon={<HardDrive size={18} className="text-emerald-500 dark:text-emerald-400" />}
            label="Storage"
            inUse={metrics.storage.inUse}
            reserved={metrics.storage.reserved}
            available={metrics.storage.available}
            unit="GB"
            formatValue={orDash(formatBytes)}
            testId="storage-card"
          />
          {mailboxUsage && (
            <div
              className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm"
              data-testid="mailbox-card"
            >
              <div className="mb-3 flex items-center gap-2">
                <Mail size={18} className="text-rose-500 dark:text-rose-400" />
                <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                  Mail Accounts
                </h2>
              </div>
              <MailProgressBar
                current={mailboxUsage.current}
                limit={mailboxUsage.limit}
                source={mailboxUsage.source}
              />
            </div>
          )}
          {bandwidth && <BandwidthCard usage={bandwidth} />}
        </div>
      )}

      {metrics && (
        <p className="text-xs text-gray-400 dark:text-gray-500 text-right">
          Last updated: {new Date(metrics.lastUpdatedAt).toLocaleString()}
        </p>
      )}
    </div>
  );
}

/** A reading the API could not take is shown as a dash, not as zero. */
const orDash = (format: (value: number) => string) => (value: number | null): string =>
  value === null ? '—' : format(value);

function ResourceCard({
  icon,
  label,
  inUse,
  reserved,
  available,
  unit,
  formatValue,
  testId,
  limitLabel = 'Available',
  note,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly inUse: number | null;
  /** Null hides the band and the column: the resource has no reservation. */
  readonly reserved: number | null;
  readonly available: number | null;
  readonly unit: string;
  readonly formatValue: (v: number | null) => string;
  readonly testId: string;
  readonly limitLabel?: string;
  readonly note?: string;
}) {
  // Shared policy — see packages/ui-shared/src/lib/resource-usage.ts. `available` is the PLAN LIMIT.
  const ratio = resourceRatio(inUse, available);
  const pct = resourcePercent(inUse, available);
  const reservedPct = reserved === null ? 0 : resourcePercent(reserved, available);
  const status = resourceStatus(ratio);
  const atWarning = status === 'warning';
  const atCritical = status === 'critical';
  const barColor = resourceBarColor(ratio);

  return (
    <div
      className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm"
      data-testid={testId}
    >
      <div className="mb-3 flex items-center gap-2">
        {icon}
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{label}</h2>
      </div>

      <div className="mb-3 flex items-baseline gap-2">
        <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">
          {formatValue(inUse)}
        </span>
        <span className="text-sm text-gray-500 dark:text-gray-400">
          / {formatValue(available)} {unit}
        </span>
        <span className="ml-auto text-sm font-medium text-gray-600 dark:text-gray-300">
          {inUse === null || available === null ? '—' : `${pct.toFixed(0)}%`}
        </span>
      </div>

      {/* Stacked bar: reserved (lighter), in-use (solid) */}
      <div className="relative h-3 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
        {/* Reserved track — absent when the resource has no reservation */}
        {reserved !== null && (
          <div
            className="absolute inset-y-0 left-0 bg-gray-300 dark:bg-gray-600"
            style={{ width: `${reservedPct}%` }}
          />
        )}
        {/* In-use bar on top */}
        <div
          className={clsx('absolute inset-y-0 left-0 transition-all', barColor)}
          style={{ width: `${pct}%` }}
        />
      </div>

      <dl className={clsx('mt-3 grid gap-2 text-xs', reserved === null ? 'grid-cols-2' : 'grid-cols-3')}>
        <div>
          <dt className="text-gray-500 dark:text-gray-400">In use</dt>
          <dd className="font-medium text-gray-900 dark:text-gray-100">{formatValue(inUse)}</dd>
        </div>
        {reserved !== null && (
          <div>
            <dt className="text-gray-500 dark:text-gray-400">Reserved</dt>
            <dd className="font-medium text-gray-900 dark:text-gray-100">{formatValue(reserved)}</dd>
          </div>
        )}
        <div>
          <dt className="text-gray-500 dark:text-gray-400">{limitLabel}</dt>
          <dd className="font-medium text-gray-900 dark:text-gray-100">{formatValue(available)}</dd>
        </div>
      </dl>
      {note && <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{note}</p>}

      {atCritical && (
        <p className="mt-3 rounded-md bg-red-50 dark:bg-red-900/20 px-3 py-1.5 text-xs text-red-600 dark:text-red-400">
          Plan limit reached. Upgrade or free up resources.
        </p>
      )}
      {atWarning && !atCritical && (
        <p className="mt-3 rounded-md bg-amber-50 dark:bg-amber-900/20 px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400">
          Approaching plan limit.
        </p>
      )}
    </div>
  );
}

function MailProgressBar({
  current,
  limit,
  source,
}: {
  readonly current: number;
  readonly limit: number;
  readonly source: 'plan' | 'tenant_override';
}) {
  const pct = limit > 0 ? Math.min(100, (current / limit) * 100) : 0;
  const atCritical = pct >= 100;
  const atWarning = pct >= 80;
  const barColor = atCritical
    ? 'bg-red-500'
    : atWarning
      ? 'bg-amber-500'
      : 'bg-rose-500';

  return (
    <>
      <div className="mb-3 flex items-baseline gap-2">
        <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">{current}</span>
        <span className="text-sm text-gray-500 dark:text-gray-400">/ {limit} mailboxes</span>
        <span className="ml-auto text-sm font-medium text-gray-600 dark:text-gray-300">
          {pct.toFixed(0)}%
        </span>
      </div>
      <div className="h-3 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
        <div
          className={clsx('h-3 rounded-full transition-all', barColor)}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">
        {source === 'tenant_override' ? 'Limit set by per-tenant override' : 'Limit from hosting plan'}
      </p>
    </>
  );
}

function BandwidthCard({ usage }: { readonly usage: TenantBandwidthUsage }) {
  const pct = Math.min(100, usage.usedPct);
  const atCritical = usage.capped || usage.usedPct >= 100;
  const atWarning = usage.usedPct >= 80;
  const barColor = atCritical
    ? 'bg-red-500 dark:bg-red-400'
    : atWarning
      ? 'bg-amber-500 dark:bg-amber-400'
      : 'bg-brand-500 dark:bg-brand-400';
  const resetDate = usage.cycleStart
    ? new Date(new Date(usage.cycleStart).getUTCFullYear(), new Date(usage.cycleStart).getUTCMonth() + 1, 1)
    : null;

  return (
    <div
      className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm"
      data-testid="bandwidth-card"
    >
      <div className="mb-3 flex items-center gap-2">
        <ArrowUpDown size={18} className="text-cyan-500 dark:text-cyan-400" />
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Bandwidth</h2>
        <span className="ml-auto text-xs text-gray-400 dark:text-gray-500">this month</span>
      </div>

      <div className="mb-3 flex items-baseline gap-2">
        <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">
          {usage.usedGb.toFixed(usage.usedGb >= 10 ? 0 : 1)}
        </span>
        <span className="text-sm text-gray-500 dark:text-gray-400">/ {usage.limitGb} GB</span>
        <span className="ml-auto text-sm font-medium text-gray-600 dark:text-gray-300">
          {usage.usedPct.toFixed(0)}%
        </span>
      </div>

      <div className="h-3 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
        <div
          className={clsx('h-3 rounded-full transition-all', barColor)}
          style={{ width: `${pct}%` }}
        />
      </div>

      <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">
        {usage.source === 'override'
          ? 'Limit set by per-tenant override'
          : usage.source === 'plan'
            ? 'Limit from hosting plan'
            : 'Default monthly allowance'}
        {resetDate && <> · resets {resetDate.toLocaleDateString()}</>}
      </p>

      {/* Scheduled backups run inside this tenant's namespace, so their upload
          is measured like any other egress. It is subtracted before metering —
          say so, because the figure above is otherwise unexplainable against a
          nightly spike the tenant can see elsewhere in the panel. */}
      <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
        Backups scheduled by the platform are not counted. A backup you start yourself is.
      </p>

      {usage.capped && (
        <p className="mt-3 rounded-md bg-red-50 dark:bg-red-900/20 px-3 py-1.5 text-xs text-red-600 dark:text-red-400">
          Monthly bandwidth cap reached — your sites show a maintenance page until the month resets.
          Upgrade your plan or raise the limit to restore serving.
        </p>
      )}
      {atWarning && !usage.capped && (
        <p className="mt-3 rounded-md bg-amber-50 dark:bg-amber-900/20 px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400">
          Approaching your monthly bandwidth allowance.
        </p>
      )}
    </div>
  );
}



import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Search, Loader2, Ban, PlayCircle, Trash2, LogIn, Server, CreditCard } from 'lucide-react';
import StatusBadge from '@/components/ui/StatusBadge';
import TenantIssuesChip from '@/components/tenants/TenantIssuesChip';
import PlacementCell from '@/components/tenants/PlacementCell';
import { useTenantIssues } from '@/hooks/use-tenant-issues';
import TenantHealthChip from '@/components/outage/TenantHealthChip';
import PaginationBar from '@/components/ui/PaginationBar';
import { ALL_ROWS } from '@/hooks/use-table-view';
import BulkActionBar, { SelectCheckbox } from '@/components/ui/BulkActionBar';
import BulkRunModal from '@/components/BulkRunModal';
import CreateTenantModal from '@/components/CreateTenantModal';
import { useTenants } from '@/hooks/use-tenants';
import { useCursorPagination } from '@/hooks/use-cursor-pagination';
import { useSelection } from '@/hooks/use-selection';
import { useLoginAsTenant } from '@/hooks/use-impersonate';
import ErrorPanel from '@insula/ui-shared/components/ErrorPanel';
import TenantDeletedBanner from '@/components/tenants/TenantDeletedBanner';
import TenantListFilter, { NO_TENANT_FILTER, filtersOf, type TenantFilter } from '@/components/tenants/TenantListFilter';
import type { OperatorError, TenantResourceMetrics } from '@insula/api-contracts';
import { useBulkRun } from '@/hooks/use-bulk-run';
import {
  changeTenantPlanItem,
  moveTenantToNodeItem,
  runTenantBulkItem,
  useInvalidateTenantQueries,
  type BulkTarget,
  type TenantBulkAction,
  type TenantChangeItem,
} from '@/hooks/use-bulk-tenants';
import { sortRows } from '@insula/ui-shared/hooks/use-sortable';
import { useServerSort } from '@/hooks/use-server-sort';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import BulkTenantChangeModal, { type TenantChangeKind } from '@/components/tenants/BulkTenantChangeModal';
import { useAllTenantMetrics, } from '@/hooks/use-resource-metrics';
import { useNodeLabel } from '@/hooks/use-node-labels';
import { formatMetricsCpu, formatMetricsBytes, isMetricValue, METRIC_UNAVAILABLE } from '@/lib/format-metrics';
import { tenantSortAccessors } from '@/lib/tenant-list-sort';

/**
 * Columns the server cannot order by — live readings (CPU / memory / storage
 * in use) and the node on screen (placement, see lib/tenant-list-sort.ts).
 * Sorting by one reads every tenant and orders them here, unpaged; every other
 * column the server sorts and pages through. Value: how the note names it.
 */
const LIVE_SORT_LABELS: Readonly<Record<string, string>> = {
  cpu: 'CPU in use',
  memory: 'memory in use',
  storage: 'storage in use',
  placement: 'placement',
};

/** The server order a live sort starts from, so tenants with equal values read alphabetically. */
const LIVE_SORT_BASE = 'name:asc';

export default function TenantsListTab() {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filter, setFilter] = useState<TenantFilter>(NO_TENANT_FILTER);
  const filters = useMemo(() => filtersOf(filter), [filter]);
  const filtered = Object.keys(filters).length > 0;
  const [showCreate, setShowCreate] = useState(false);
  const [confirmAction, setConfirmAction] = useState<TenantBulkAction | null>(null);
  const [changeKind, setChangeKind] = useState<TenantChangeKind | null>(null);

  const navigate = useNavigate();
  const pagination = useCursorPagination({ defaultLimit: 20 });

  useEffect(() => {
    pagination.resetPagination();
  }, [debouncedSearch, filters]);

  // The server sorts the whole list and pages through it in that order; a
  // sort change starts again from page one (a cursor belongs to its order).
  const { sortKey, sortDirection, onSort, sortParam } = useServerSort('name', 'asc', pagination.resetPagination);
  const liveSortLabel: string | undefined = LIVE_SORT_LABELS[sortKey];
  const liveSort = liveSortLabel !== undefined;
  // "All" rows per page reads every page of the list, in the server's order.
  // A live sort reads them all too: the order it needs exists only here.
  const showAll = liveSort || pagination.limit === ALL_ROWS;
  const serverSort = liveSort ? LIVE_SORT_BASE : sortParam;
  const { data, isLoading, error } = useTenants(showAll
    ? { search: debouncedSearch || undefined, filters, all: true, sort: serverSort }
    : { search: debouncedSearch || undefined, filters, limit: pagination.limit, cursor: pagination.cursor, sort: serverSort });

  const tenants = useMemo(() => data?.data ?? [], [data]);
  const totalCount = data?.pagination?.total_count ?? 0;
  const hasMore = data?.pagination?.has_more ?? false;
  const nextCursor = data?.pagination?.cursor ?? null;

  const tenantIds = tenants.map((c) => c.id);
  const { data: metricsData, isLoading: metricsLoading } = useAllTenantMetrics(tenantIds);
  const metricsMap: Record<string, TenantResourceMetrics | null> = useMemo(() => metricsData?.data ?? {}, [metricsData]);
  const nodeLabel = useNodeLabel();
  // A live column sorts by what it shows — metrics by the in-use figure,
  // placement by the node name on screen (see lib/tenant-list-sort.ts).
  // Any other column arrives in the server's order and is shown as it came.
  const sortAccessors = useMemo(() => tenantSortAccessors(metricsMap, nodeLabel), [metricsMap, nodeLabel]);
  const sortedTenants = useMemo(
    () => (liveSort ? sortRows(tenants, sortKey, sortDirection, sortAccessors) : tenants),
    [liveSort, tenants, sortKey, sortDirection, sortAccessors],
  );

  // "Login as tenant" straight from the list — the same impersonation action as
  // the tenant detail header, without the detour through it. `pendingLoginId`
  // keeps the spinner on the row that was actually clicked; the mutation's own
  // isPending is shared across every row.
  const loginAs = useLoginAsTenant();
  const [pendingLoginId, setPendingLoginId] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<OperatorError | null>(null);
  const handleLoginAs = async (tenantId: string) => {
    setPendingLoginId(tenantId);
    setLoginError(null);
    try {
      const opened = await loginAs.open(tenantId);
      if (!opened) {
        setLoginError({
          code: 'TENANT_PANEL_URL_UNSET',
          title: 'Tenant Panel URL is not configured',
          detail: 'Logging in as a tenant opens the tenant panel in a new tab, and no address is configured for it.',
          remediation: ['Set the Tenant Panel URL in System Settings, then try again.'],
          retryable: false,
        });
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      setLoginError({
        code: 'IMPERSONATION_FAILED',
        title: 'Could not start a tenant session',
        detail: raw,
        remediation: [
          'Confirm the tenant has an active tenant_admin user — impersonation needs one to sign in as.',
          'Check that your admin role still carries the impersonate permission.',
        ],
        retryable: true,
        diagnostics: { error: raw },
      });
    } finally {
      setPendingLoginId(null);
    }
  };

  // ADR-040: SYSTEM tenant is shown in the list but never selectable
  // for bulk suspend / delete / reactivate. Bulk endpoints already
  // reject SYSTEM ids defensively; this is the UI affordance.
  const selectableTenants = tenants.filter((t) => !t.isSystem);

  // One fleet-wide fetch; the badge renders on every row that has an issue.
  const { data: issuesData } = useTenantIssues();
  const issuesMap = issuesData?.data ?? {};

  const selection = useSelection<{ id: string }>(pagination.cursor);
  const bulkRun = useBulkRun();
  const invalidateTenants = useInvalidateTenantQueries();

  const handleSearchChange = (value: string) => {
    setSearch(value);
    const key = '__searchTimeout';
    const w = window as unknown as Record<string, ReturnType<typeof setTimeout>>;
    clearTimeout(w[key]);
    w[key] = setTimeout(() => setDebouncedSearch(value), 300);
  };

  // In table order, and never the SYSTEM tenant (it is not selectable).
  const selectedRows = sortedTenants.filter((t) => !t.isSystem && selection.isSelected(t.id));
  const selectedTenants = selectedRows.map((t) => ({ id: t.id, label: t.name }));

  const handleBulkAction = () => {
    if (!confirmAction) return;
    const action = confirmAction;
    bulkRun.start({
      title: BULK_TITLES[action],
      noun: 'tenant',
      items: selectedTenants,
      runItem: (item) => runTenantBulkItem(action, item),
      onSettled: invalidateTenants,
      // Keep only what still needs doing selected, so a re-run touches just those.
      onClose: (remainingIds) => selection.setSelection(remainingIds),
    });
    setConfirmAction(null);
  };

  // Change placement / Change plan: the same per-tenant request the tenant
  // page sends, sequenced by the shared bulk runner like the actions above.
  const handleChange = (kind: TenantChangeKind, target: BulkTarget, notifyTenant: boolean) => {
    const items: TenantChangeItem[] = selectedRows.map((t) => ({
      id: t.id,
      label: t.name,
      sublabel: kind === 'placement'
        ? `now on ${t.nodeName ? nodeLabel(t.nodeName) : 'auto'}`
        : `now on ${t.planName ?? 'no plan'}`,
      planId: t.planId,
      nodeName: t.nodeName ?? null,
      misplaced: t.placement?.status === 'misplaced',
    }));
    bulkRun.start({
      title: kind === 'placement' ? `Change placement to ${target.label}` : `Change plan to ${target.label}`,
      noun: 'tenant',
      items,
      runItem: (item) => (kind === 'placement'
        ? moveTenantToNodeItem(item, target)
        : changeTenantPlanItem(item, target, notifyTenant)),
      onSettled: invalidateTenants,
      onClose: (remainingIds) => selection.setSelection(remainingIds),
    });
    setChangeKind(null);
  };

  return (
    <div className="space-y-6">
      <TenantDeletedBanner />
      {loginError && (
        <ErrorPanel
          error={loginError}
          severity="error"
          testId="login-as-tenant-error"
          onRetry={loginError.retryable && pendingLoginId === null
            ? () => setLoginError(null)
            : undefined}
        />
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-sm">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="search"
            placeholder="Search name, plan or placement…"
            title={'Matches the tenant name and contact email, the plan, and the placement: a node by its name or alias '
              + '(Auto tenants by the node they run on), "auto" for tenants with no node pin, "misplaced" for tenants '
              + 'off their primary node.'}
            value={search}
            onChange={(e) => handleSearchChange(e.target.value)}
            className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 py-2 pl-9 pr-4 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
            data-testid="tenant-search"
          />
        </div>
        <TenantListFilter filter={filter} onChange={setFilter} />
        <div className="hidden flex-1 sm:block" />
        <button
          onClick={() => setShowCreate(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-brand-600"
        >
          <Plus size={16} />
          Add Tenant
        </button>
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        {isLoading && (
          <div className="flex items-center justify-center py-10">
            <Loader2 size={24} className="animate-spin text-gray-400" />
          </div>
        )}

        {error && (
          <div className="px-5 py-10 text-center text-sm text-red-500 dark:text-red-400">
            {error instanceof Error ? error.message : 'Failed to load tenants'}
          </div>
        )}

        {!isLoading && !error && (
          <>
            <div className="overflow-x-auto">
              <table className="w-full" data-testid="tenants-table">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-700 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    <th className="w-10 px-3 py-3">
                      <SelectCheckbox
                        checked={selection.isAllSelected(selectableTenants)}
                        indeterminate={selection.isIndeterminate(selectableTenants)}
                        onChange={() => selection.isAllSelected(selectableTenants) ? selection.deselectAll() : selection.selectAll(selectableTenants)}
                      />
                    </th>
                    <SortableHeader label="Tenant" sortKey="name" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
                    <SortableHeader label="Status" sortKey="status" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
                    <SortableHeader label="CPU" sortKey="cpu" currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-3" className="hidden md:table-cell text-xs" title="Sorted by CPU in use" />
                    <SortableHeader label="Memory" sortKey="memory" currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-3" className="hidden md:table-cell text-xs" title="Sorted by memory in use" />
                    <SortableHeader label="Storage" sortKey="storage" currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-3" className="hidden md:table-cell text-xs" title="Sorted by storage in use" />
                    <SortableHeader label="Placement" sortKey="placement" currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-3" className="hidden xl:table-cell text-xs" title="Sorted by node name" />
                    <SortableHeader label="Tier" sortKey="storageTier" currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-3" className="hidden xl:table-cell text-xs" />
                    <SortableHeader label="Plan" sortKey="planName" currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-3" className="hidden lg:table-cell text-xs" />
                    <SortableHeader label="Expires" sortKey="subscriptionExpiresAt" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="hidden lg:table-cell" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {sortedTenants.map((tenant) => (
                    <tr
                      key={tenant.id}
                      className={`transition-colors cursor-pointer ${
                        selection.isSelected(tenant.id)
                          ? 'bg-brand-50 dark:bg-brand-900/20'
                          : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                      }`}
                      onClick={() => navigate(`/tenants/${tenant.id}`)}
                    >
                      <td className="w-10 px-3 py-3.5" onClick={(e) => e.stopPropagation()}>
                        <SelectCheckbox
                          checked={selection.isSelected(tenant.id)}
                          onChange={() => selection.toggle(tenant.id)}
                          disabled={tenant.isSystem}
                          aria-label={tenant.isSystem
                            ? 'SYSTEM tenant cannot be bulk-selected (platform-protected)'
                            : `Select ${tenant.name}`}
                        />
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-gray-900 dark:text-gray-100">
                            {tenant.name}
                          </span>
                          {tenant.isSystem && (
                            <span
                              className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                              title="SYSTEM tenant — owns the platform apex domain and reserved mailbox space. Cannot be suspended, archived, or deleted."
                            >
                              SYSTEM
                            </span>
                          )}
                          {/* Same action as the tenant detail header, one click
                              earlier. stopPropagation because the whole row
                              navigates to the detail page. */}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleLoginAs(tenant.id);
                            }}
                            disabled={loginAs.isPending}
                            title={loginAs.isUnconfigured
                              ? 'Tenant Panel URL is not configured — set it in System Settings'
                              : `Open the tenant panel as ${tenant.name}`}
                            className="inline-flex items-center gap-1 rounded-md border border-brand-200 dark:border-brand-800 bg-brand-50 dark:bg-brand-900/20 px-2 py-0.5 text-xs font-medium text-brand-700 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-900/40 disabled:opacity-50"
                            data-testid={`login-as-tenant-${tenant.id}`}
                          >
                            {loginAs.isPending && pendingLoginId === tenant.id
                              ? <Loader2 size={11} className="animate-spin" />
                              : <LogIn size={11} />}
                            Login
                          </button>
                        </div>
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge status={tenant.status} />
                          {tenant.storageLifecycleState && tenant.storageLifecycleState !== 'idle' && (
                            <StatusBadge status={tenant.storageLifecycleState} />
                          )}
                          {/* Availability, not lifecycle: renders only when this
                              tenant is actually impaired. Click for what broke
                              and how to recover it. */}
                          <TenantHealthChip tenantId={tenant.id} />
                          {/* Open conditions the tenant or the operator can
                              act on — quota, expiry, bandwidth cap. Derived
                              from the same thresholds the notifications fire
                              from, so the badge and the message agree. */}
                          <TenantIssuesChip issues={issuesMap[tenant.id]} />
                        </div>
                      </td>
                      <MetricsCell metrics={metricsMap[tenant.id]} loading={metricsLoading} resource="cpu" tenantStatus={tenant.status} />
                      <MetricsCell metrics={metricsMap[tenant.id]} loading={metricsLoading} resource="memory" tenantStatus={tenant.status} />
                      <MetricsCell metrics={metricsMap[tenant.id]} loading={metricsLoading} resource="storage" tenantStatus={tenant.status} />
                      <td className="hidden px-3 py-3.5 text-xs xl:table-cell">
                        <PlacementCell nodeName={tenant.nodeName} placement={tenant.placement} />
                      </td>
                      <td className="hidden px-3 py-3.5 text-xs xl:table-cell">
                        {tenant.storageTier === 'ha' ? (
                          <span className="rounded-full bg-indigo-100 px-2 py-0.5 font-medium text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300">HA</span>
                        ) : (
                          <span className="rounded-full bg-gray-100 px-2 py-0.5 font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-300">local</span>
                        )}
                      </td>
                      <td className="hidden px-3 py-3.5 text-sm lg:table-cell" data-testid={`tenant-plan-${tenant.id}`}>
                        {tenant.planName
                          ? <span className="text-gray-700 dark:text-gray-300">{tenant.planName}</span>
                          : <span className="text-gray-400 dark:text-gray-500" title="No hosting plan matches this tenant's plan">—</span>}
                      </td>
                      <ExpiryCell expiresAt={tenant.subscriptionExpiresAt ?? null} />
                    </tr>
                  ))}
                  {tenants.length === 0 && (
                    <tr>
                      <td colSpan={10} className="px-5 py-10 text-center text-sm text-gray-500 dark:text-gray-400">
                        {debouncedSearch || filtered
                          ? `No tenants found matching your ${debouncedSearch && filtered ? 'search and filter' : debouncedSearch ? 'search' : 'filter'}.`
                          : 'No tenants yet. Click "Add Tenant" to create one.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {liveSort ? (
              <p
                className="border-t border-gray-200 px-4 py-3 text-sm text-gray-600 dark:border-gray-700 dark:text-gray-400"
                data-testid="tenants-live-sort-note"
              >
                {hasMore
                  ? `Sorted by ${liveSortLabel}, a live value: showing the first ${tenants.length} of ${totalCount} tenants.`
                  : `Sorted by ${liveSortLabel}, a live value: showing all ${tenants.length} tenants.`}
                {' '}Sort by another column to page through them.
              </p>
            ) : (
              <PaginationBar
                totalCount={totalCount}
                pageSize={pagination.limit}
                pageIndex={pagination.pageIndex}
                hasPrevPage={pagination.hasPrevPage}
                hasNextPage={hasMore}
                onNext={() => nextCursor && pagination.goNext(nextCursor)}
                onPrev={pagination.goPrev}
                onPageSizeChange={pagination.setPageSize}
                allowAll
              />
            )}
          </>
        )}
      </div>

      <BulkActionBar selectedCount={selection.selectedCount} onDeselectAll={selection.deselectAll}>
        <button
          onClick={() => setConfirmAction('suspend')}
          className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-600 transition-colors"
        >
          <Ban size={14} />
          Suspend
        </button>
        <button
          onClick={() => setConfirmAction('reactivate')}
          className="inline-flex items-center gap-1.5 rounded-md bg-green-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-600 transition-colors"
        >
          <PlayCircle size={14} />
          Reactivate
        </button>
        <button
          onClick={() => setConfirmAction('delete')}
          className="inline-flex items-center gap-1.5 rounded-md bg-red-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-600 transition-colors"
        >
          <Trash2 size={14} />
          Delete
        </button>
        <button
          onClick={() => setChangeKind('placement')}
          className="inline-flex items-center gap-1.5 rounded-md bg-brand-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-600 dark:bg-brand-600 dark:hover:bg-brand-500 transition-colors"
          data-testid="bulk-change-placement"
        >
          <Server size={14} />
          Change placement
        </button>
        <button
          onClick={() => setChangeKind('plan')}
          className="inline-flex items-center gap-1.5 rounded-md bg-brand-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-600 dark:bg-brand-600 dark:hover:bg-brand-500 transition-colors"
          data-testid="bulk-change-plan"
        >
          <CreditCard size={14} />
          Change plan
        </button>
      </BulkActionBar>

      {changeKind && (
        <BulkTenantChangeModal
          kind={changeKind}
          count={selectedRows.length}
          onCancel={() => setChangeKind(null)}
          onConfirm={(target, notifyTenant) => handleChange(changeKind, target, notifyTenant)}
        />
      )}

      {confirmAction && (
        <div className="fixed inset-0 z-60 flex items-center justify-center bg-black/50" onClick={() => setConfirmAction(null)}>
          <div className="w-full max-w-sm rounded-xl bg-white dark:bg-gray-800 p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
              {BULK_TITLES[confirmAction]} {selectedTenants.length} tenant{selectedTenants.length !== 1 ? 's' : ''}?
            </h3>
            <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
              {confirmAction === 'delete'
                ? 'This will permanently delete the selected tenants and their data. This action cannot be undone.'
                : confirmAction === 'suspend'
                  ? 'Suspended tenants will lose access to their hosting services.'
                  : 'Reactivated tenants will regain access to their hosting services.'}
            </p>
            <div className="mt-4 flex justify-end gap-3">
              <button
                onClick={() => setConfirmAction(null)}
                className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleBulkAction}
                disabled={selectedTenants.length === 0}
                className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-white transition-colors disabled:opacity-50 ${
                  confirmAction === 'delete'
                    ? 'bg-red-500 hover:bg-red-600 dark:bg-red-600 dark:hover:bg-red-500'
                    : confirmAction === 'suspend'
                      ? 'bg-amber-500 hover:bg-amber-600 dark:bg-amber-600 dark:hover:bg-amber-500'
                      : 'bg-green-500 hover:bg-green-600 dark:bg-green-600 dark:hover:bg-green-500'
                }`}
                data-testid="bulk-confirm"
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      <CreateTenantModal open={showCreate} onClose={() => setShowCreate(false)} />

      <BulkRunModal controller={bulkRun} />
    </div>
  );
}

const BULK_TITLES: Readonly<Record<TenantBulkAction, string>> = {
  suspend: 'Suspend',
  reactivate: 'Reactivate',
  delete: 'Delete',
};

// ─── Metrics Cell Helpers ────────────────────────────────────────────────────


function MetricsCell({
  metrics,
  loading,
  resource,
  tenantStatus,
}: {
  readonly metrics: TenantResourceMetrics | null | undefined;
  readonly loading: boolean;
  readonly resource: 'cpu' | 'memory' | 'storage';
  readonly tenantStatus?: string;
}) {
  if (tenantStatus === 'suspended' || tenantStatus === 'archived') {
    return (
      <td className="hidden px-3 py-3.5 text-xs font-mono text-gray-400 dark:text-gray-500 md:table-cell">
        —
      </td>
    );
  }

  if (loading) {
    return (
      <td className="hidden px-3 py-3.5 md:table-cell">
        <Loader2 size={12} className="animate-spin text-gray-400" />
      </td>
    );
  }

  if (!metrics) {
    return (
      <td className="hidden px-3 py-3.5 text-xs font-mono text-gray-400 dark:text-gray-500 md:table-cell">
        —
      </td>
    );
  }

  const resourceData = metrics[resource] as
    | { inUse: number | null; reserved: number | null; available: number | null }
    | undefined;
  const inUse = resourceData?.inUse ?? null;
  const available = resourceData?.available ?? null;

  // No usable reading — show a dash rather than a green dot next to "—/—",
  // which would read as "healthy, nothing used".
  if (!isMetricValue(inUse) || !isMetricValue(available)) {
    return (
      <td className="hidden px-3 py-3.5 text-xs font-mono text-gray-400 dark:text-gray-500 md:table-cell">
        <span title={`No ${resource} reading for this tenant`}>{METRIC_UNAVAILABLE}</span>
      </td>
    );
  }

  const ratio = available > 0 ? inUse / available : 0;

  let dotColor: string;
  if (ratio >= 0.8) {
    dotColor = 'bg-red-500';
  } else if (ratio >= 0.5) {
    dotColor = 'bg-amber-500';
  } else {
    dotColor = 'bg-green-500';
  }

  const formatter = resource === 'cpu' ? formatMetricsCpu : formatMetricsBytes;
  const display = `${formatter(inUse)}/${formatter(available)}`;

  return (
    <td className="hidden px-3 py-3.5 md:table-cell">
      <span className="inline-flex items-center gap-1.5 text-xs font-mono text-gray-600 dark:text-gray-400">
        <span className={`inline-block h-1.5 w-1.5 rounded-full ${dotColor}`} />
        {display}
      </span>
    </td>
  );
}

/**
 * Subscription expiry. Replaced the Created column, which told an operator
 * nothing actionable — every tenant was created at some point, but only some
 * are about to lapse.
 *
 * Colour carries the urgency so a lapsing tenant is visible without reading
 * dates: red once past, amber inside 30 days, plain otherwise. `null` means no
 * expiry was ever set, which is a real and common state (perpetual tenants) —
 * rendered as "never", not as a dash, so it is not confused with missing data.
 */
function ExpiryCell({ expiresAt }: { expiresAt: string | null }) {
  if (!expiresAt) {
    return (
      <td className="hidden px-5 py-3.5 text-sm lg:table-cell">
        <span className="italic text-gray-400 dark:text-gray-500" title="No subscription expiry set">
          never
        </span>
      </td>
    );
  }

  const when = new Date(expiresAt);
  if (Number.isNaN(when.getTime())) {
    return (
      <td className="hidden px-5 py-3.5 text-sm lg:table-cell">
        <span className="text-gray-400 dark:text-gray-500">—</span>
      </td>
    );
  }

  const days = Math.ceil((when.getTime() - Date.now()) / 86_400_000);
  const tone = days < 0
    ? 'text-red-600 dark:text-red-400 font-medium'
    : days <= 30
      ? 'text-amber-600 dark:text-amber-400 font-medium'
      : 'text-gray-500 dark:text-gray-400';
  const title = days < 0
    ? `Expired ${Math.abs(days)} day(s) ago`
    : days === 0
      ? 'Expires today'
      : `Expires in ${days} day(s)`;

  return (
    <td className="hidden px-5 py-3.5 text-sm lg:table-cell">
      <span className={tone} title={title}>{when.toLocaleDateString()}</span>
    </td>
  );
}

import { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { KEPT_DATABASES_ROOT } from '@insula/api-contracts';
import { API_BASE } from '@/lib/api-client';
import { AppWindow, Search, Loader2, AlertCircle, AlertTriangle, X, Globe, HardDrive, Cpu, Heart, Settings2, Network, Box, Play, Square, Eye, ExternalLink, Star, Flame, ChevronDown, Rocket, Trash2, Container, Server, RotateCcw, Check, LayoutGrid, List, ArrowUpCircle } from 'lucide-react';
import ResourceRequirementCheck from '@/components/ResourceRequirementCheck';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { useTenantContext } from '@/hooks/use-tenant-context';
import { useCanManage } from '@/hooks/use-can-manage';
import { useSubscription } from '@/hooks/use-subscription';
import ReadOnlyNotice from '@/components/ReadOnlyNotice';
import { useCatalog } from '@/hooks/use-catalog';
import { useDeployments, useUpdateDeployment, useDeleteDeployment, useRestoreDeployment, usePermanentDeleteDeployment, useDeploymentLiveMetrics, useDeletePreview, useRestartDeployment } from '@/hooks/use-deployments';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import DeployWorkloadModal from '@/components/DeployWorkloadModal';
import InstalledAppDetailModal from '@/components/InstalledAppDetailModal';
import AppPreviewModal from '@insula/ui-shared/components/AppPreviewModal';
import { CustomContainersTab } from '@/components/custom-deployments/CustomContainersTab';
import { getStatusColor } from '@/lib/status-colors';
import ErrorPanel from '@insula/ui-shared/components/ErrorPanel';
import { describeDeploymentError } from '@insula/ui-shared/lib/describe-deployment-error';
import { extractOperatorError } from '@insula/ui-shared/lib/extract-operator-error';
import type { CatalogEntry, Deployment } from '@/types/api';
import { useResourceMetrics } from '@/hooks/use-resource-metrics';
import { resourceBarColor, resourcePercent, resourceRatio, formatGiB } from '@insula/ui-shared/lib/resource-usage';
import { cpuCeilingCores, cpuCores, formatCpuCeiling } from '@/lib/cpu-ceiling';
import { useResourceAvailability as useTenantCpuModel } from '@/hooks/use-resource-availability';
import { useTabParam } from '@/hooks/use-tab-param';
import type { TabOf } from '@/routes/tabbed-pages';
import { useApplicationUsage, applicationRoom } from '@/hooks/use-application-usage';
import { isTransitionalDeploymentStatus } from '@/lib/deployment-polling';
import ApplicationUsagePill, { applicationLimitNotice } from '@/components/ApplicationUsagePill';
import { usePrivateWorkersAccess } from '@/hooks/use-private-workers-access';
import PrivateWorkers from '@/pages/PrivateWorkers';

type Tab = TabOf<'/applications'>;

const TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'installed', label: 'Installed Apps' },
  { id: 'catalog', label: 'Application Catalog' },
  { id: 'custom', label: 'Custom Containers' },
  { id: 'workers', label: 'Private Workers' },
] as const;

const TYPE_FILTERS = ['All', 'Applications', 'Runtimes', 'Static', 'Databases', 'Services'] as const;

// ─── Installed-tab view mode ─────────────────────────────────────────────────
//
// Cards are the better default for a handful of apps; a tenant with dozens
// wants the dense list (the same shape the admin panel's Installed tab uses).
type ViewMode = 'grid' | 'list';
const VIEW_MODE_KEY = 'tenant.applications.viewMode';

function readStoredViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}
type TypeFilter = typeof TYPE_FILTERS[number];
const TYPE_FILTER_MAP: Record<TypeFilter, string | null> = {
  All: null,
  Applications: 'application',
  Runtimes: 'runtime',
  Static: 'static',
  Databases: 'database',
  Services: 'service',
};


export default function Applications() {
  const { tenantId } = useTenantContext();
  const canManage = useCanManage();
  // Custom Containers (ADR-036) is gated by the tenant's subscription. When not
  // allowed, hide the tab entirely — existing custom deployments still appear
  // and stay manageable under "Installed Apps". Migration 0078.
  const { data: subscription, isError: subscriptionFailed } = useSubscription(tenantId ?? undefined);
  const allowCustomContainers = subscription?.data.allowCustomContainers ?? false;
  // Private workers come with "Allow Custom Containers": the tab is there
  // while the subscription allows them — or while the tenant still has
  // workers from before, since this is the only place to delete them.
  const privateWorkers = usePrivateWorkersAccess(tenantId ?? undefined);
  const visibleTabs = useMemo(
    () => TABS.filter((tab) => (tab.id !== 'custom' || allowCustomContainers)
      && (tab.id !== 'workers' || privateWorkers.listed)),
    [allowCustomContainers, privateWorkers.listed],
  );
  // The subscription's application limit (deployments/application-limit.ts).
  // Unknown counts as room — the API refuses a deploy that does not fit.
  const { data: appUsage } = useApplicationUsage(tenantId ?? undefined);
  const { atLimit } = applicationRoom(appUsage);
  const { data: deploymentsForNames } = useDeployments(tenantId ?? undefined);
  const existingDeploymentNames = useMemo(
    () => (deploymentsForNames?.data ?? []).filter(d => d.status !== 'deleted').map(d => d.name),
    [deploymentsForNames],
  );

  const [activeTab, setActiveTab] = useTabParam('/applications');
  // If the active tab is no longer visible (e.g. Custom Containers access was
  // revoked mid-session), fall back to Installed so the body isn't left blank.
  // Only once the tabs are KNOWN: while the subscription (and, for Private
  // Workers, the worker list) is loading, both gated tabs read as hidden, and
  // a deep link to /applications/workers or /applications/custom bounced to
  // Installed before they appeared.
  const tabsSettled = (subscription !== undefined || subscriptionFailed) && privateWorkers.settled;
  useEffect(() => {
    if (tabsSettled && !visibleTabs.some((tab) => tab.id === activeTab)) setActiveTab('installed');
  }, [visibleTabs, activeTab, tabsSettled]);
  const [deployModalOpen, setDeployModalOpen] = useState(false);
  const [deployPreSelectedImage, setDeployPreSelectedImage] = useState<string | null>(null);

  const openDeployModal = (imageId?: string) => {
    setDeployPreSelectedImage(imageId ?? null);
    setDeployModalOpen(true);
  };

  return (
    <div className="space-y-6">
      {/* Stacks on mobile: at the old `flex items-center justify-between` the
          action sat beside the title and squeezed the subheadline into a
          three-line wrap on a phone. Column below `sm`, row from `sm` up, so
          the button lands under the subheadline where there is room for its
          full label. */}
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600 dark:bg-brand-900/40 dark:text-brand-400">
            <AppWindow size={20} />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100" data-testid="applications-heading">Applications</h1>
              <ApplicationUsagePill usage={appUsage} />
            </div>
            <p className="text-sm text-gray-500 dark:text-gray-400">Browse the catalog and manage your deployed applications.</p>
          </div>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => openDeployModal()}
            disabled={atLimit}
            title={atLimit && appUsage ? applicationLimitNotice(appUsage) : undefined}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-blue-600"
            data-testid="deploy-button"
          >
            <Rocket size={14} />
            Deploy Application
          </button>
        )}
      </div>

      {!canManage && <ReadOnlyNotice message="You have read-only access. Deploying, updating, and deleting applications require administrator access." />}

      {canManage && atLimit && appUsage && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300"
          data-testid="applications-limit-notice"
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <span>{applicationLimitNotice(appUsage)}</span>
        </div>
      )}

      <div className="border-b border-gray-200 dark:border-gray-700">
        <nav className="-mb-px flex gap-6" data-testid="tab-bar" data-tab-strip>
          {visibleTabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              aria-current={activeTab === tab.id ? 'true' : undefined}
              className={clsx(
                'whitespace-nowrap border-b-2 px-1 py-3 text-sm font-medium transition-colors',
                activeTab === tab.id
                  ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600 hover:text-gray-700 dark:hover:text-gray-300',
              )}
              data-testid={`tab-${tab.id}`}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </div>

      {activeTab === 'catalog' && <CatalogTab onDeploy={atLimit ? undefined : openDeployModal} />}
      {activeTab === 'installed' && <InstalledTab atLimit={atLimit} />}
      {activeTab === 'custom' && allowCustomContainers && tenantId && (
        <CustomContainersTab tenantId={tenantId} canManage={canManage} atLimit={atLimit} />
      )}
      {activeTab === 'workers' && privateWorkers.listed && <PrivateWorkers embedded atLimit={atLimit} />}

      <DeployWorkloadModal
        open={deployModalOpen}
        onClose={() => { setDeployModalOpen(false); setDeployPreSelectedImage(null); }}
        preSelectedImageId={deployPreSelectedImage}
        onSuccess={() => setActiveTab('installed')}
        existingNames={existingDeploymentNames}
      />
    </div>
  );
}

// ─── Helpers ────────────────────────────────────────────────────────────────

interface ComponentEntry {
  readonly name?: string;
  readonly type?: string;
  readonly image?: string;
  readonly ports?: readonly { readonly port?: number; readonly protocol?: string; readonly ingress?: boolean }[];
  readonly optional?: boolean;
}

interface ParameterEntry {
  readonly key?: string;
  readonly label?: string;
  readonly type?: string;
  readonly default?: unknown;
  readonly required?: boolean;
}

interface VolumeEntry {
  readonly local_path?: string;
  readonly container_path?: string;
  readonly description?: string;
  readonly optional?: boolean;
}

interface IngressPort {
  readonly port?: number;
  readonly protocol?: string;
  readonly tls?: boolean;
  readonly description?: string;
}

interface HostPort {
  readonly port?: number;
  readonly protocol?: string;
  readonly component?: string;
  readonly description?: string;
  readonly optional?: boolean;
  readonly remappable?: boolean;
}

interface NetworkingData {
  readonly ingress_ports?: readonly IngressPort[];
  readonly host_ports?: readonly HostPort[];
  readonly websocket?: boolean;
}

interface ResourceTier {
  readonly cpu?: string;
  readonly memory?: string;
  readonly storage?: string;
}

interface ResourcesData {
  readonly recommended?: ResourceTier;
  readonly minimum?: ResourceTier;
}

interface HealthCheckData {
  readonly path?: string;
  readonly port?: number;
  readonly initial_delay_seconds?: number;
  readonly period_seconds?: number;
}

function asComponents(val: unknown): readonly ComponentEntry[] {
  return Array.isArray(val) ? val : [];
}
function asParameters(val: unknown): readonly ParameterEntry[] {
  return Array.isArray(val) ? val : [];
}
function asVolumes(val: unknown): readonly VolumeEntry[] {
  return Array.isArray(val) ? val : [];
}
function asNetworking(val: unknown): NetworkingData {
  return (val && typeof val === 'object' ? val : {}) as NetworkingData;
}
function asResources(val: unknown): ResourcesData {
  return (val && typeof val === 'object' ? val : {}) as ResourcesData;
}
function asHealthCheck(val: unknown): HealthCheckData {
  return (val && typeof val === 'object' ? val : {}) as HealthCheckData;
}

function friendlyStatusMessage(status: string, statusMessage: string | null): string {
  if (!statusMessage) {
    if (status === 'deploying') return 'Setting up deployment...';
    if (status === 'pending') return 'Starting...';
    return '';
  }
  const msg = statusMessage.toLowerCase();
  if (msg.includes('pulling') || msg.includes('imagepull')) return 'Downloading image...';
  if (msg.includes('creating') || msg.includes('scheduled')) return 'Deploying...';
  if (msg.includes('not found') || msg.includes('pvc')) return 'Waiting for storage...';
  if (msg.includes('replica')) return 'Starting application...';
  return statusMessage;
}

function getIconUrl(entryId: string | null | undefined): string | null {
  if (!entryId) return null;
  return `${API_BASE}/api/v1/catalog/${entryId}/icon`;
}

function AppIcon({ entryId, size = 40 }: { readonly entryId?: string | null; readonly size?: number }) {
  const [failed, setFailed] = useState(false);
  const url = getIconUrl(entryId);
  if (!url || failed) {
    return (
      <div className="flex items-center justify-center rounded-lg bg-gray-100 dark:bg-gray-700" style={{ width: size, height: size }}>
        <AppWindow size={size * 0.5} className="text-gray-400" />
      </div>
    );
  }
  return (
    <img
      src={url}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="rounded-lg object-contain"
      style={{ width: size, height: size }}
    />
  );
}

// ─── Catalog Tab ───────────────────────────────────────────────────────────

/** `onDeploy` is absent when the subscription has no room for another application. */
function CatalogTab({ onDeploy }: { readonly onDeploy?: (imageId: string) => void }) {
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('All');
  const [selectedEntry, setSelectedEntry] = useState<CatalogEntry | null>(null);
  const { data: response, isLoading, isError, error } = useCatalog();

  const entries = response?.data ?? [];

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      if (entry.category) set.add(entry.category);
    }
    return Array.from(set).sort();
  }, [entries]);

  const filteredEntries = useMemo(() => {
    let result = entries;

    const typeValue = TYPE_FILTER_MAP[typeFilter];
    if (typeValue) {
      result = result.filter((entry) => entry.type === typeValue);
    }

    if (search.trim()) {
      const term = search.toLowerCase();
      result = result.filter(
        (entry) =>
          entry.name.toLowerCase().includes(term) ||
          entry.code.toLowerCase().includes(term) ||
          (entry.description ?? '').toLowerCase().includes(term),
      );
    }

    if (categoryFilter) {
      result = result.filter((entry) => (entry.category ?? 'other') === categoryFilter);
    }

    result = [...result].sort((a, b) => {
      if ((a.featured ?? 0) !== (b.featured ?? 0)) return (b.featured ?? 0) - (a.featured ?? 0);
      if ((a.popular ?? 0) !== (b.popular ?? 0)) return (b.popular ?? 0) - (a.popular ?? 0);
      return a.name.localeCompare(b.name);
    });

    return result;
  }, [search, categoryFilter, typeFilter, entries]);

  const handleCardClick = useCallback((entry: CatalogEntry) => {
    setSelectedEntry(entry);
  }, []);

  const handleClose = useCallback(() => {
    setSelectedEntry(null);
  }, []);

  return (
    <div className="space-y-4" data-testid="catalog-tab">
      <div className="flex items-center gap-3">
        <div className="relative max-w-sm flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="search"
            placeholder="Search catalog..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 py-2 pl-9 pr-4 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            data-testid="catalog-search"
          />
        </div>
        {categories.length > 0 && (
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 py-2 pl-3 pr-8 text-sm text-gray-700 dark:text-gray-300 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            data-testid="category-filter"
          >
            <option value="">All categories</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="flex flex-wrap gap-2" data-testid="type-filter-pills">
        {TYPE_FILTERS.map((tf) => (
          <button
            key={tf}
            type="button"
            onClick={() => setTypeFilter(tf)}
            className={clsx(
              'rounded-full px-3 py-1 text-xs font-medium transition-colors',
              typeFilter === tf
                ? 'bg-blue-600 text-white dark:bg-blue-500'
                : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600',
            )}
            data-testid={`type-filter-${tf.toLowerCase()}`}
          >
            {tf}
          </button>
        ))}
      </div>

      {isLoading && (
        <div className="flex items-center justify-center py-12" data-testid="loading-spinner">
          <Loader2 size={24} className="animate-spin text-blue-600" />
          <span className="ml-2 text-sm text-gray-500 dark:text-gray-400">Loading catalog...</span>
        </div>
      )}

      {isError && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-700 dark:text-red-400" data-testid="error-message">
          <AlertCircle size={16} />
          <span>Failed to load application catalog: {error?.message ?? 'Unknown error'}</span>
        </div>
      )}

      {!isLoading && !isError && (
        <>
          {filteredEntries.length === 0 ? (
            <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-5 py-10 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="catalog-empty">
              No entries found matching your filters.
            </div>
          ) : (
            <TenantCatalogSections entries={filteredEntries} onCardClick={handleCardClick} />
          )}
          <div className="text-sm text-gray-500 dark:text-gray-400">
            {filteredEntries.length} entr{filteredEntries.length !== 1 ? 'ies' : 'y'}
          </div>
        </>
      )}

      {selectedEntry && (
        <AppDetailPanel entry={selectedEntry} onClose={handleClose} onDeploy={onDeploy} />
      )}
    </div>
  );
}

function CatalogSectionHeading({ icon: Icon, title, count, color }: { readonly icon: React.ElementType; readonly title: string; readonly count: number; readonly color: string }) {
  return (
    <div className="flex items-center gap-2 mb-3">
      <Icon size={18} className={color} />
      <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
      <span className="text-xs text-gray-500 dark:text-gray-400">({count})</span>
    </div>
  );
}

function TenantCatalogSections({
  entries,
  onCardClick,
}: {
  readonly entries: readonly CatalogEntry[];
  readonly onCardClick: (entry: CatalogEntry) => void;
}) {
  const featuredEntries = useMemo(() => entries.filter((e) => e.featured), [entries]);
  const popularEntries = useMemo(() => entries.filter((e) => e.popular), [entries]);

  return (
    <div className="space-y-6" data-testid="catalog-grid">
      {featuredEntries.length > 0 && (
        <div data-testid="catalog-section-featured">
          <CatalogSectionHeading icon={Star} title="Featured" count={featuredEntries.length} color="text-amber-500" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {featuredEntries.map((entry) => (
              <TenantCatalogCard key={`featured-${entry.id}`} entry={entry} onCardClick={onCardClick} />
            ))}
          </div>
        </div>
      )}

      {popularEntries.length > 0 && (
        <div data-testid="catalog-section-popular">
          <CatalogSectionHeading icon={Flame} title="Popular" count={popularEntries.length} color="text-orange-500" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {popularEntries.map((entry) => (
              <TenantCatalogCard key={`popular-${entry.id}`} entry={entry} onCardClick={onCardClick} />
            ))}
          </div>
        </div>
      )}

      <div data-testid="catalog-section-all">
        <CatalogSectionHeading icon={LayoutGrid} title="All Applications" count={entries.length} color="text-gray-500 dark:text-gray-400" />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {entries.map((entry) => (
            <TenantCatalogCard key={`all-${entry.id}`} entry={entry} onCardClick={onCardClick} />
          ))}
        </div>
      </div>
    </div>
  );
}

function TenantCatalogCard({
  entry,
  onCardClick,
}: {
  readonly entry: CatalogEntry;
  readonly onCardClick: (entry: CatalogEntry) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onCardClick(entry)}
      className="cursor-pointer rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm transition-shadow hover:shadow-md text-left"
      data-testid={`catalog-card-${entry.code}`}
    >
      <div className="mb-3 flex items-start justify-between">
        <div className="flex items-center gap-3">
          <AppIcon entryId={entry.id} size={40} />
          <div>
            <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">{entry.name}</h3>
            <div className="mt-0.5 flex items-center gap-2">
              <span className="text-xs text-gray-500 dark:text-gray-400">v{entry.version}</span>
              {entry.url && (
                <a href={entry.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 rounded-md bg-brand-50 dark:bg-brand-900/30 px-2 py-0.5 text-xs font-medium text-brand-600 dark:text-brand-400 hover:bg-brand-100 dark:hover:bg-brand-800/50 transition-colors">
                  <ExternalLink size={10} /> Official Website
                </a>
              )}
              {entry.documentation && (
                <a href={entry.documentation} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 rounded-md bg-emerald-50 dark:bg-emerald-900/30 px-2 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-800/50 transition-colors">
                  <ExternalLink size={10} /> User Manual
                </a>
              )}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <span className="inline-flex rounded-full bg-purple-50 dark:bg-purple-900/20 px-2.5 py-0.5 text-xs font-medium text-purple-700 dark:text-purple-300">
            {entry.type ?? 'unknown'}
          </span>
          <span className="inline-flex rounded-full bg-blue-50 dark:bg-blue-900/20 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300">
            {entry.category ?? 'other'}
          </span>
          {entry.featured ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 dark:bg-amber-900/20 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
              <Star size={12} className="fill-amber-400 text-amber-400" /> Featured
            </span>
          ) : null}
          {entry.popular ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-orange-50 dark:bg-orange-900/20 px-2.5 py-0.5 text-xs font-medium text-orange-700 dark:text-orange-300">
              <Flame size={12} className="fill-orange-400 text-orange-400" /> Popular
            </span>
          ) : null}
        </div>
      </div>
      <p className="mb-4 line-clamp-2 text-sm text-gray-600 dark:text-gray-400">{entry.description}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span className="inline-flex items-center rounded bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-gray-600 dark:text-gray-300">
          {Array.isArray(entry.components) ? entry.components.length : 0} component{(Array.isArray(entry.components) ? entry.components.length : 0) !== 1 ? 's' : ''}
        </span>
      </div>
      {(Array.isArray(entry.tags) ? entry.tags : []).length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1">
          {(Array.isArray(entry.tags) ? entry.tags : []).map((tag) => (
            <span
              key={tag}
              className="inline-flex rounded-full bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

// ─── Application Detail Panel ───────────────────────────────────────────────

function SectionHeading({ icon: Icon, title }: { readonly icon: React.ElementType; readonly title: string }) {
  return (
    <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2">
      <Icon size={16} className="text-blue-600 dark:text-blue-400" />
      {title}
    </h3>
  );
}

function CollapsibleSection({ title, children }: { readonly title: string; readonly children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors rounded-lg"
      >
        {title}
        <ChevronDown size={16} className={clsx('text-gray-400 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="border-t border-gray-200 dark:border-gray-700 p-4 space-y-6">
          {children}
        </div>
      )}
    </div>
  );
}

function AppDetailPanel({
  entry,
  onClose,
  onDeploy,
}: {
  readonly entry: CatalogEntry;
  readonly onClose: () => void;
  readonly onDeploy?: (entryId: string) => void;
}) {
  const components = asComponents(entry.components);
  const parameters = asParameters(entry.parameters);
  const networking = asNetworking(entry.networking);
  const volumes = asVolumes(entry.volumes);
  const resources = asResources(entry.resources);
  const healthCheck = asHealthCheck(entry.healthCheck);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4" data-testid="app-detail-panel">
      <div
        className="relative my-8 w-full max-w-3xl rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-xl"
        role="dialog"
        aria-label={`${entry.name} details`}
      >
        {/* Close button */}
        <button
          type="button"
          onClick={onClose}
          className="absolute right-4 top-4 rounded-md p-1 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
          data-testid="detail-close-button"
        >
          <X size={20} />
        </button>

        <div className="p-6 space-y-6">
          {/* Header */}
          <div>
            <div className="flex items-start justify-between pr-8">
              <div className="flex items-center gap-4">
                <AppIcon entryId={entry.id} size={48} />
                <div>
                  <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100">{entry.name}</h2>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span className="text-sm text-gray-500 dark:text-gray-400">v{entry.version}</span>
                    {entry.url && (
                      <a href={entry.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-md bg-brand-100 dark:bg-brand-900/40 px-2.5 py-1 text-xs font-medium text-brand-700 dark:text-brand-300 hover:bg-brand-200 dark:hover:bg-brand-800/50 transition-colors">
                        <ExternalLink size={12} /> Official Website
                      </a>
                    )}
                    {entry.documentation && (
                      <a href={entry.documentation} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-md bg-emerald-100 dark:bg-emerald-900/40 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-800/50 transition-colors">
                        <ExternalLink size={12} /> User Manual
                      </a>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <span className="inline-flex rounded-full bg-blue-50 dark:bg-blue-900/20 px-3 py-1 text-xs font-medium text-blue-700 dark:text-blue-300">
                  {entry.category ?? 'other'}
                </span>
                {entry.featured ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 dark:bg-amber-900/20 px-3 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                    <Star size={12} className="fill-amber-400 text-amber-400" /> Featured
                  </span>
                ) : null}
                {entry.popular ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-orange-50 dark:bg-orange-900/20 px-3 py-1 text-xs font-medium text-orange-700 dark:text-orange-300">
                    <Flame size={12} className="fill-orange-400 text-orange-400" /> Popular
                  </span>
                ) : null}
              </div>
            </div>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">{entry.description}</p>
          </div>

          {/* Resource Requirements */}
          {(resources.recommended ?? resources.minimum) && (
            <div>
              <SectionHeading icon={Cpu} title="Resource Requirements" />
              <div className="grid grid-cols-2 gap-4">
                {resources.recommended && (
                  <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-2">Recommended</p>
                    <div className="space-y-1 text-sm">
                      <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400">CPU</span><span className="font-medium text-gray-900 dark:text-gray-100">{resources.recommended.cpu}</span></div>
                      <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400">Memory</span><span className="font-medium text-gray-900 dark:text-gray-100">{resources.recommended.memory}</span></div>
                      <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400">Storage</span><span className="font-medium text-gray-900 dark:text-gray-100">{resources.recommended.storage}</span></div>
                    </div>
                  </div>
                )}
                {resources.minimum && (
                  <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-2">Minimum</p>
                    <div className="space-y-1 text-sm">
                      <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400">CPU</span><span className="font-medium text-gray-900 dark:text-gray-100">{resources.minimum.cpu}</span></div>
                      <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400">Memory</span><span className="font-medium text-gray-900 dark:text-gray-100">{resources.minimum.memory}</span></div>
                      <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400">Storage</span><span className="font-medium text-gray-900 dark:text-gray-100">{resources.minimum.storage}</span></div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Resource Availability Check */}
          <ResourceRequirementCheck
            minimumCpu={resources.minimum?.cpu}
            minimumMemory={resources.minimum?.memory}
            minimumStorage={resources.minimum?.storage}
          />

          <CollapsibleSection title="App Details">
          {/* Components */}
          {components.length > 0 && (
            <div>
              <SectionHeading icon={Box} title="Components" />
              <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                <table className="w-full text-sm" data-testid="components-table">
                  <thead>
                    <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      <th className="px-3 py-2">Name</th>
                      <th className="px-3 py-2">Type</th>
                      <th className="px-3 py-2">Image</th>
                      <th className="px-3 py-2">Ports</th>
                      <th className="px-3 py-2"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {components.map((comp) => (
                      <tr key={comp.name ?? Math.random()}>
                        <td className="px-3 py-2 font-medium text-gray-900 dark:text-gray-100">{comp.name}</td>
                        <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{comp.type}</td>
                        <td className="px-3 py-2 font-mono text-xs text-gray-500 dark:text-gray-400">{comp.image}</td>
                        <td className="px-3 py-2 text-gray-600 dark:text-gray-400">
                          {(comp.ports ?? []).map((p) => `${p.port}/${p.protocol}${p.ingress ? ' (ingress)' : ''}`).join(', ') || '-'}
                        </td>
                        <td className="px-3 py-2">
                          {comp.optional && (
                            <span className="inline-flex rounded-full bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300">
                              optional
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Parameters */}
          {parameters.length > 0 && (
            <div>
              <SectionHeading icon={Settings2} title="Parameters" />
              <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                <table className="w-full text-sm" data-testid="parameters-table">
                  <thead>
                    <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      <th className="px-3 py-2">Label</th>
                      <th className="px-3 py-2">Key</th>
                      <th className="px-3 py-2">Type</th>
                      <th className="px-3 py-2">Default</th>
                      <th className="px-3 py-2"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {parameters.map((param) => (
                      <tr key={param.key ?? Math.random()}>
                        <td className="px-3 py-2 font-medium text-gray-900 dark:text-gray-100">{param.label ?? param.key}</td>
                        <td className="px-3 py-2 font-mono text-xs text-gray-500 dark:text-gray-400">{param.key}</td>
                        <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{param.type ?? 'string'}</td>
                        <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{param.default != null ? String(param.default) : '-'}</td>
                        <td className="px-3 py-2">
                          {param.required && (
                            <span className="inline-flex rounded-full bg-red-50 dark:bg-red-900/20 px-2 py-0.5 text-xs font-medium text-red-600 dark:text-red-400">
                              required
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Networking */}
          {((networking.ingress_ports ?? []).length > 0 || (networking.host_ports ?? []).length > 0 || networking.websocket != null) && (
            <div>
              <SectionHeading icon={Network} title="Networking" />
              <div className="space-y-3">
                {(networking.ingress_ports ?? []).length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Ingress Ports</p>
                    <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                            <th className="px-3 py-2">Port</th>
                            <th className="px-3 py-2">Protocol</th>
                            <th className="px-3 py-2">TLS</th>
                            <th className="px-3 py-2">Description</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                          {(networking.ingress_ports ?? []).map((p, i) => (
                            <tr key={i}>
                              <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{p.port}</td>
                              <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{p.protocol}</td>
                              <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{p.tls ? 'Yes' : 'No'}</td>
                              <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{p.description ?? '-'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
                {(networking.host_ports ?? []).length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Host Ports</p>
                    <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                            <th className="px-3 py-2">Port</th>
                            <th className="px-3 py-2">Protocol</th>
                            <th className="px-3 py-2">Component</th>
                            <th className="px-3 py-2">Description</th>
                            <th className="px-3 py-2"></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                          {(networking.host_ports ?? []).map((p, i) => (
                            <tr key={i}>
                              <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{p.port}</td>
                              <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{p.protocol}</td>
                              <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{p.component ?? '-'}</td>
                              <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{p.description ?? '-'}</td>
                              <td className="px-3 py-2 flex gap-1">
                                {p.optional && <span className="inline-flex rounded-full bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300">optional</span>}
                                {p.remappable && <span className="inline-flex rounded-full bg-blue-50 dark:bg-blue-900/20 px-2 py-0.5 text-xs text-blue-600 dark:text-blue-400">remappable</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
                {networking.websocket != null && (
                  <div className="flex items-center gap-2">
                    <Globe size={14} className="text-gray-400" />
                    <span className="text-sm text-gray-600 dark:text-gray-400">
                      WebSocket: {networking.websocket ? (
                        <span className="inline-flex rounded-full bg-green-50 dark:bg-green-900/20 px-2 py-0.5 text-xs font-medium text-green-600 dark:text-green-400">supported</span>
                      ) : (
                        <span className="text-gray-500 dark:text-gray-400">not required</span>
                      )}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Volumes */}
          {volumes.length > 0 && (
            <div>
              <SectionHeading icon={HardDrive} title="Volumes" />
              <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                <table className="w-full text-sm" data-testid="volumes-table">
                  <thead>
                    <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      <th className="px-3 py-2">Local Path</th>
                      <th className="px-3 py-2">Container Path</th>
                      <th className="px-3 py-2">Description</th>
                      <th className="px-3 py-2"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {volumes.map((vol, i) => (
                      <tr key={vol.local_path ?? i}>
                        <td className="px-3 py-2 font-medium text-gray-900 dark:text-gray-100">{vol.local_path}</td>
                        <td className="px-3 py-2 font-mono text-xs text-gray-500 dark:text-gray-400">{vol.container_path}</td>
                        <td className="px-3 py-2 text-gray-600 dark:text-gray-400">{vol.description ?? '-'}</td>
                        <td className="px-3 py-2">
                          {vol.optional && (
                            <span className="inline-flex rounded-full bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300">
                              optional
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Health Check */}
          {healthCheck.path && (
            <div>
              <SectionHeading icon={Heart} title="Health Check" />
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                <div><span className="text-xs font-medium text-gray-500 dark:text-gray-400">Path</span><p className="text-sm text-gray-900 dark:text-gray-100">{healthCheck.path}</p></div>
                <div><span className="text-xs font-medium text-gray-500 dark:text-gray-400">Port</span><p className="text-sm text-gray-900 dark:text-gray-100">{healthCheck.port ?? '-'}</p></div>
                <div><span className="text-xs font-medium text-gray-500 dark:text-gray-400">Initial Delay</span><p className="text-sm text-gray-900 dark:text-gray-100">{healthCheck.initial_delay_seconds != null ? `${healthCheck.initial_delay_seconds}s` : '-'}</p></div>
                <div><span className="text-xs font-medium text-gray-500 dark:text-gray-400">Period</span><p className="text-sm text-gray-900 dark:text-gray-100">{healthCheck.period_seconds != null ? `${healthCheck.period_seconds}s` : '-'}</p></div>
              </div>
            </div>
          )}

          </CollapsibleSection>

          {/* Footer */}
          <div className="flex items-center justify-end gap-3 border-t border-gray-200 dark:border-gray-700 pt-4">
            <button
              type="button"
              onClick={() => { if (onDeploy) { onDeploy(entry.id); onClose(); } }}
              disabled={!onDeploy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              data-testid="install-button"
            >
              Deploy
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
              data-testid="close-button"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Installed Tab ──────────────────────────────────────────────────────────

// Status colors now imported from @/lib/status-colors

function formatTimeAgo(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diffMs = now - then;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;
  const diffDays = Math.floor(diffHrs / 24);
  return `${diffDays}d ago`;
}

/**
 * Dense list rendering of installed deployments — the same shape the admin
 * panel's Installed tab uses, so an operator moving between the two panels
 * reads the same table.
 *
 * Deliberately NOT a second copy of the card: it carries the identifying
 * columns and the same four actions, and anything richer (metrics, errors in
 * full, config) is one click away in the detail modal. Duplicating the card's
 * metric bars per row is what makes a list view slower than the grid it was
 * meant to speed up.
 */
/**
 * Compact live CPU / memory readout for a table row.
 *
 * The list view showed a Type badge — a static label the operator already knows
 * from the Application column — while the one thing they cannot see anywhere in
 * the list was whether an app is near its limit. The grid view has had usage
 * bars all along; this brings the same information to the list.
 *
 * Fetches only for RUNNING deployments: a stopped app has no metrics to report
 * and polling for them is a request per row per interval that can only ever
 * return zero.
 */
function UsageIndicator({
  deploymentId,
  request,
  type,
  enabled,
  ceilingCores = null,
}: {
  readonly deploymentId: string;
  readonly request: string;
  readonly type: 'cpu' | 'memory';
  readonly enabled: boolean;
  /** CPU only: what the app can burst to (lib/cpu-ceiling), shown instead of the request. */
  readonly ceilingCores?: number | null;
}) {
  const { tenantId } = useTenantContext();
  const { data } = useDeploymentLiveMetrics(tenantId ?? undefined, enabled ? deploymentId : undefined);
  const metrics = data?.data;

  if (!enabled) return <span className="text-xs text-gray-500 dark:text-gray-400">—</span>;
  if (!metrics) return <span className="text-xs text-gray-500 dark:text-gray-400">…</span>;

  let used = 0;
  let limit = 0;
  let label = '';
  let limitLabel = request;
  if (type === 'cpu') {
    used = metrics.cpuUsed ?? 0;
    limit = ceilingCores ?? cpuCores(request);
    if (ceilingCores != null) limitLabel = formatCpuCeiling(ceilingCores);
    label = `${Math.round(used * 1000)}m`;
  } else {
    used = metrics.memoryUsedMi ?? 0;
    if (request.endsWith('Gi')) limit = parseFloat(request) * 1024;
    else if (request.endsWith('Mi')) limit = parseFloat(request);
    else limit = parseFloat(request) || 0;
    label = `${Math.round(used)}Mi`;
  }

  const pct = limit > 0 ? Math.min((used / limit) * 100, 100) : 0;
  // Same thresholds as the grid view, so one app does not read as healthy in
  // one view and hot in the other.
  const barColor = pct >= 80 ? 'bg-red-500' : pct >= 50 ? 'bg-amber-500' : 'bg-green-500';

  return (
    <div className="min-w-[70px]" data-testid={`usage-${type}-${deploymentId}`}>
      <div className="text-xs text-gray-700 dark:text-gray-300">
        {label}
        {limit > 0 && <span className="text-gray-500 dark:text-gray-400"> / {limitLabel}</span>}
      </div>
      {limit > 0 && (
        <div className="mt-1 h-1 w-full rounded-full bg-gray-200 dark:bg-gray-600 overflow-hidden">
          <div className={clsx('h-full rounded-full transition-all', barColor)} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

/**
 * Compact disk figure for the list view.
 *
 * Deliberately NOT `DeploymentStorageDisplay` — that renders a labelled,
 * boxed card with a progress bar, which is right for the grid tile and wrong
 * inside a table cell. Both read the same `storageUsedFormatted` from the same
 * live-metrics hook, so the two views cannot disagree about the number.
 *
 * `enabled` mirrors the grid's condition (anything not deleted/deleting) rather
 * than the CPU/Memory columns' `status === 'running'`: a stopped app still
 * occupies its volume, so blanking the figure would misreport it as using none.
 */
function StorageCell({ deploymentId, enabled }: { readonly deploymentId: string; readonly enabled: boolean }) {
  const { tenantId } = useTenantContext();
  const { data } = useDeploymentLiveMetrics(tenantId ?? undefined, enabled ? deploymentId : undefined);
  const metrics = data?.data;

  if (!enabled) return <span className="text-xs text-gray-500 dark:text-gray-400">—</span>;
  if (!metrics) return <span className="text-xs text-gray-500 dark:text-gray-400">…</span>;
  // 0 bytes is a real answer (an app with no volume), distinct from "not yet
  // measured" — show a dash rather than a misleading "0 B".
  if (!metrics.storageUsedBytes) return <span className="text-xs text-gray-500 dark:text-gray-400">—</span>;

  return (
    <span className="text-xs text-gray-700 dark:text-gray-300" data-testid={`list-disk-${deploymentId}`}>
      {metrics.storageUsedFormatted}
    </span>
  );
}

function DeploymentListView({
  deployments, getCatalogEntryName, catalogMap, isPending, burstCores,
  onSelect, onToggle, onForceStop, onPreview, onDelete,
}: {
  readonly deployments: readonly Deployment[];
  /** The plan's CPU burst ceiling under the tier model, or null. */
  readonly burstCores: number | null;
  readonly getCatalogEntryName: (catalogEntryId: string | null, source?: string | null) => string;
  readonly catalogMap: ReadonlyMap<string, CatalogEntry>;
  readonly isPending: boolean;
  readonly onSelect: (id: string) => void;
  readonly onToggle: (id: string, currentStatus: string) => void;
  readonly onForceStop: (id: string) => void;
  readonly onPreview: (d: { id: string; name: string }) => void;
  readonly onDelete: (d: { id: string; name: string }) => void;
}) {
  const rows = useMemo(() => deployments.map((d) => ({
    ...d,
    // Flattened so useSortable can order by what the column actually shows —
    // sorting "Application" by catalogEntryId would order by opaque UUID.
    appName: getCatalogEntryName(d.catalogEntryId, d.source),
    typeLabel: d.source === 'custom'
      ? (d.customSpec?.sourceMode === 'compose' ? 'Compose' : 'Docker')
      : (d.catalogEntryId ? catalogMap.get(d.catalogEntryId)?.type ?? 'unknown' : 'unknown'),
  })), [deployments, getCatalogEntryName, catalogMap]);

  const { sortedData, sortKey, sortDirection, onSort } = useSortable(rows, 'name');

  return (
    <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
      <table className="w-full text-sm" data-testid="installed-list">
        <thead className="border-b border-gray-200 dark:border-gray-700 text-left text-xs font-medium uppercase text-gray-500 dark:text-gray-400">
          <tr>
            <SortableHeader label="Name" sortKey="name" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Application" sortKey="appName" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
            {/* CPU and Memory replace Type. Not sortable: the figure is live
                per-row telemetry fetched by each cell, so there is nothing on
                the row object to order by — a sortable header that silently did
                nothing would be worse than none. */}
            <th className="px-5 py-3">CPU</th>
            <th className="px-5 py-3">Memory</th>
            <th className="px-5 py-3">Disk</th>
            <SortableHeader label="Status" sortKey="status" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
            <th className="px-5 py-3 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
          {sortedData.map((deployment) => {
            const isTransitioning = isTransitionalDeploymentStatus(deployment.status);
            const showStopOnStuck = deployment.status === 'failed';
            return (
              <tr
                key={deployment.id}
                className="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/40"
                onClick={() => onSelect(deployment.id)}
                data-testid={`installed-row-${deployment.id}`}
              >
                <td className="px-5 py-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-brand-50 text-brand-600 dark:bg-brand-900/40 dark:text-brand-400">
                      <AppWindow size={14} />
                    </div>
                    <span className="font-medium text-gray-900 dark:text-gray-100">{deployment.name}</span>
                  </div>
                </td>
                <td className="px-5 py-3 text-gray-600 dark:text-gray-400">{deployment.appName}</td>
                <td className="px-5 py-3">
                  <UsageIndicator
                    deploymentId={deployment.id}
                    request={deployment.cpuRequest ?? ''}
                    type="cpu"
                    enabled={deployment.status === 'running'}
                    ceilingCores={cpuCeilingCores(deployment, burstCores)}
                  />
                </td>
                <td className="px-5 py-3">
                  <UsageIndicator
                    deploymentId={deployment.id}
                    request={deployment.memoryRequest ?? ''}
                    type="memory"
                    enabled={deployment.status === 'running'}
                  />
                </td>
                <td className="px-5 py-3">
                  <StorageCell
                    deploymentId={deployment.id}
                    enabled={!['deleted', 'deleting'].includes(deployment.status)}
                  />
                </td>
                <td className="px-5 py-3">
                  <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${getStatusColor(deployment.status)}`}>
                    {isTransitioning && <Loader2 size={10} className="animate-spin" />}
                    {deployment.status}
                  </span>
                </td>
                <td className="px-5 py-3">
                  <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => {
                        if (showStopOnStuck) onForceStop(deployment.id);
                        else onToggle(deployment.id, deployment.status);
                      }}
                      disabled={isPending || (isTransitioning && !showStopOnStuck)}
                      className={clsx(
                        'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                        deployment.status === 'running' || showStopOnStuck
                          ? 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/40'
                          : 'bg-green-50 text-green-600 hover:bg-green-100 dark:bg-green-900/20 dark:text-green-400 dark:hover:bg-green-900/40',
                      )}
                      data-testid={`row-toggle-${deployment.id}`}
                    >
                      {(deployment.status === 'running' || showStopOnStuck) ? <Square size={11} /> : <Play size={11} />}
                      {(deployment.status === 'running' || showStopOnStuck) ? 'Stop' : 'Start'}
                    </button>
                    {deployment.status === 'running' && (
                      <button
                        type="button"
                        onClick={() => onPreview({ id: deployment.id, name: deployment.name })}
                        className="rounded-md border border-gray-200 dark:border-gray-700 p-1 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                        title="Preview"
                        data-testid={`row-preview-${deployment.id}`}
                      >
                        <Eye size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelect(deployment.id)}
                      className="rounded-md border border-gray-200 dark:border-gray-700 p-1 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      title="Details"
                      data-testid={`row-details-${deployment.id}`}
                    >
                      <Settings2 size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => onDelete({ id: deployment.id, name: deployment.name })}
                      disabled={isTransitioning && !showStopOnStuck}
                      className="rounded-md border border-red-200 dark:border-red-700 p-1 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50 disabled:cursor-not-allowed"
                      title="Delete"
                      data-testid={`row-delete-${deployment.id}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function InstalledTab({ atLimit }: { readonly atLimit: boolean }) {
  const { tenantId } = useTenantContext();
  const queryClient = useQueryClient();
  const { data: catalogData } = useCatalog();
  const updateDeployment = useUpdateDeployment(tenantId ?? undefined);
  const deleteDeployment = useDeleteDeployment(tenantId ?? undefined);
  const restoreDeployment = useRestoreDeployment(tenantId ?? undefined);
  const permanentDeleteDeployment = usePermanentDeleteDeployment(tenantId ?? undefined);
  const restartDeployment = useRestartDeployment(tenantId ?? undefined);
  // The CPU ceiling every app's usage is shown against (lib/cpu-ceiling).
  const { data: tenantCpuData } = useTenantCpuModel(tenantId ?? undefined);
  const burstCores = tenantCpuData?.data?.cpuModel === 'tiered' ? tenantCpuData.data.cpuBurstCores ?? null : null;
  const [softDeleteConfirm, setSoftDeleteConfirm] = useState<{ id: string; name: string } | null>(null);
  const [permanentDeleteConfirm, setPermanentDeleteConfirm] = useState<{ id: string; name: string } | null>(null);
  const [deleteDataFolder, setDeleteDataFolder] = useState(false);
  // Reset alongside deleteDataFolder when the modal OPENS — never remembered.
  const [permanentDataFolder, setPermanentDataFolder] = useState(false);
  const [selectedDeploymentId, setSelectedDeploymentId] = useState<string | null>(null);
  const [previewDeployment, setPreviewDeployment] = useState<{ id: string; name: string } | null>(null);
  const [search, setSearch] = useState('');
  // Persisted: a tenant who prefers the dense list should not have to re-pick
  // it on every visit. Read lazily so the first paint is already correct.
  const [viewMode, setViewMode] = useState<ViewMode>(() => readStoredViewMode());

  useEffect(() => {
    try { localStorage.setItem(VIEW_MODE_KEY, viewMode); } catch { /* private mode — in-memory only */ }
  }, [viewMode]);

  // ─── Delete preview for soft-delete modal ─────────────────────────────────
  const deletePreview = useDeletePreview(tenantId ?? undefined, softDeleteConfirm?.id);

  // ─── Notification state (Issue 6) ──────────────────────────────────────────
  interface Notification {
    readonly id: string;
    readonly type: 'success' | 'error' | 'info';
    readonly message: string;
  }
  const [notifications, setNotifications] = useState<readonly Notification[]>([]);
  const notifIdRef = useRef(0);

  const addNotification = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    const id = String(++notifIdRef.current);
    setNotifications((prev) => [...prev, { id, type, message }]);
    setTimeout(() => {
      setNotifications((prev) => prev.filter((n) => n.id !== id));
    }, 5000);
  }, []);

  const dismissNotification = useCallback((id: string) => {
    setNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  // ─── Deployments with auto-refresh ─────────────────────────────────────────
  // Poll at 15 s to catch a crash without a page reload, and every 3 s while a
  // row is changing state (the comment here promised that; the code polled
  // at 15 s throughout).
  const { data: deploymentsData, isLoading: deploymentsLoading, error } = useDeployments(
    tenantId ?? undefined,
    { pollByStatus: true },
  );

  const allDeployments = deploymentsData?.data ?? [];

  const activeDeployments = useMemo(() => allDeployments.filter(d => d.status !== 'deleted'), [allDeployments]);
  const deletedDeployments = useMemo(() => allDeployments.filter(d => d.status === 'deleted'), [allDeployments]);

  const catalogMap = useMemo(() => {
    const map = new Map<string, CatalogEntry>();
    for (const entry of catalogData?.data ?? []) {
      map.set(entry.id, entry);
    }
    return map;
  }, [catalogData]);

  const getCatalogEntryName = (catalogEntryId: string | null, source?: string | null) => {
    if (!catalogEntryId) return source === 'custom' ? 'Custom Application' : 'Unknown';
    const entry = catalogMap.get(catalogEntryId);
    return entry?.name ?? 'Unknown';
  };

  // Search matches what the tenant can actually SEE on a card — the deployment
  // name, the application it came from, its type and its status — rather than
  // the name alone. Someone hunting "the failed one" or "the databases" is
  // searching by the label in front of them.
  const matchesSearch = useCallback((deployment: typeof allDeployments[number]): boolean => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const type = deployment.source === 'custom'
      ? (deployment.customSpec?.sourceMode === 'compose' ? 'compose' : 'docker')
      : (deployment.catalogEntryId ? catalogMap.get(deployment.catalogEntryId)?.type ?? '' : '');
    return [
      deployment.name,
      getCatalogEntryName(deployment.catalogEntryId, deployment.source),
      deployment.status,
      type,
      deployment.source ?? '',
    ].filter(Boolean).join(' ').toLowerCase().includes(q);
    // `getCatalogEntryName` closes over `catalogMap`, which IS in the deps —
    // listing it too would only re-create this on every render.
  }, [search, catalogMap]);

  const visibleActive = useMemo(() => activeDeployments.filter(matchesSearch), [activeDeployments, matchesSearch]);
  const visibleDeleted = useMemo(() => deletedDeployments.filter(matchesSearch), [deletedDeployments, matchesSearch]);
  const totalVisible = visibleActive.length + visibleDeleted.length;
  const totalDeployments = activeDeployments.length + deletedDeployments.length;

  const selectedDeployment = allDeployments.find(d => d.id === selectedDeploymentId) ?? null;
  const selectedCatalogEntry = selectedDeployment?.catalogEntryId
    ? catalogMap.get(selectedDeployment.catalogEntryId) ?? null
    : null;

  const handleToggleStatus = useCallback((deploymentId: string, currentStatus: string) => {
    const newStatus = currentStatus === 'running' ? 'stopped' : 'running';
    updateDeployment.mutate(
      { deploymentId, status: newStatus as 'running' | 'stopped' },
      {
        onSuccess: () => queryClient.invalidateQueries({ queryKey: ['deployments'] }),
        onError: (err) => addNotification('error', err instanceof Error ? err.message : 'Operation failed'),
      },
    );
  }, [updateDeployment, addNotification, queryClient]);

  const handleDelete = useCallback(async (deploymentId: string) => {
    try {
      await deleteDeployment.mutateAsync(deploymentId);
      setSoftDeleteConfirm(null);
      addNotification('success', 'Deployment stopped and ingress routes unlinked');
    } catch {
      addNotification('error', 'Failed to delete deployment');
    }
  }, [deleteDeployment, addNotification]);

  const isLoading = deploymentsLoading;

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20" data-testid="installed-loading">
        <Loader2 className="h-8 w-8 animate-spin text-gray-500 dark:text-gray-400" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-6 text-center" data-testid="installed-error">
        <p className="text-sm text-red-600 dark:text-red-400">
          Failed to load applications. Please try again later.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-8" data-testid="installed-tab">
      {/* ── Notifications (Issue 6) ── */}
      {notifications.length > 0 && (
        <div className="space-y-2" data-testid="deployment-notifications">
          {notifications.map((n) => (
            <div
              key={n.id}
              className={clsx(
                'flex items-center gap-2 rounded-lg border px-3 py-2 text-sm',
                n.type === 'success' && 'border-green-200 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-900/20 dark:text-green-400',
                n.type === 'error' && 'border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400',
                n.type === 'info' && 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-400',
              )}
            >
              {n.type === 'success' && <Check size={14} className="text-green-500 dark:text-green-400 shrink-0" />}
              {n.type === 'error' && <AlertTriangle size={14} className="text-red-500 dark:text-red-400 shrink-0" />}
              {n.type === 'info' && <Loader2 size={14} className="animate-spin text-blue-500 dark:text-blue-400 shrink-0" />}
              <span className="flex-1">{n.message}</span>
              <button
                type="button"
                onClick={() => dismissNotification(n.id)}
                className="ml-auto shrink-0 rounded p-0.5 hover:bg-black/5 dark:hover:bg-white/10"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* ── Toolbar: search + view mode ── */}
      {totalDeployments > 0 && (
        <div className="flex flex-wrap items-center gap-3" data-testid="installed-toolbar">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name, application, type, status…"
              className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 py-2 pl-9 pr-3 text-sm text-gray-700 dark:text-gray-300 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
              data-testid="installed-search"
            />
          </div>
          <span className="text-sm text-gray-500 dark:text-gray-400" data-testid="installed-count">
            {search.trim()
              ? `${totalVisible} of ${totalDeployments}`
              : `${totalDeployments} deployment${totalDeployments !== 1 ? 's' : ''}`}
          </span>
          <div className="ml-auto flex items-center rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-0.5" role="group" aria-label="View mode">
            {([
              { mode: 'grid' as const, Icon: LayoutGrid, label: 'Grid view' },
              { mode: 'list' as const, Icon: List, label: 'List view' },
            ]).map(({ mode, Icon, label }) => (
              <button
                key={mode}
                type="button"
                onClick={() => setViewMode(mode)}
                aria-label={label}
                aria-pressed={viewMode === mode}
                title={label}
                className={clsx(
                  'rounded-md p-1.5 transition-colors',
                  viewMode === mode
                    ? 'bg-brand-50 text-brand-600 dark:bg-brand-900/40 dark:text-brand-300'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300',
                )}
                data-testid={`view-mode-${mode}`}
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Search that matches nothing is a real answer — say so rather than
          rendering an empty page that looks like a failed load. */}
      {totalDeployments > 0 && totalVisible === 0 && (
        <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-5 py-10 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="installed-no-matches">
          No deployments match “{search.trim()}”.
        </div>
      )}

      {/* ── Active Deployments ── */}
      {visibleActive.length > 0 && (
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Deployments</h3>
          {viewMode === 'list' ? (
            <DeploymentListView
              deployments={visibleActive}
              getCatalogEntryName={getCatalogEntryName}
              catalogMap={catalogMap}
              isPending={updateDeployment.isPending}
              burstCores={burstCores}
              onSelect={setSelectedDeploymentId}
              onToggle={handleToggleStatus}
              onForceStop={(id) => updateDeployment.mutate({ deploymentId: id, status: 'stopped' })}
              onPreview={setPreviewDeployment}
              onDelete={setSoftDeleteConfirm}
            />
          ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {visibleActive.map((deployment) => {
              const isTransitioning = isTransitionalDeploymentStatus(deployment.status);
              // Long-stuck = pending/deploying with a stale updated_at (>5min) OR
              // any failed row. The status-reconciler escalates pending→failed
              // after 60min, but the customer needs an escape hatch sooner —
              // 5min is enough to know K8s has had time to report progress.
              const STUCK_THRESHOLD_MS = 5 * 60 * 1000;
              const isLongStuck = isTransitioning &&
                Date.now() - new Date(deployment.updatedAt).getTime() > STUCK_THRESHOLD_MS;
              const showStopOnStuck = isLongStuck || deployment.status === 'failed';

              return (
                <div
                  key={deployment.id}
                  className={clsx(
                    'cursor-pointer rounded-xl border bg-white dark:bg-gray-800 p-5 shadow-sm transition-shadow hover:shadow-md',
                    isTransitioning
                      ? 'animate-pulse border-blue-200 dark:border-blue-800'
                      : 'border-gray-200 dark:border-gray-700',
                  )}
                  onClick={() => setSelectedDeploymentId(deployment.id)}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-50 text-brand-600 dark:bg-brand-900/40 dark:text-brand-400">
                        <AppWindow size={20} />
                      </div>
                      <div>
                        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                          {deployment.name}
                          {deployment.source === 'custom' && deployment.customSpec?.sourceMode === 'compose' && (
                            <span className="ml-1.5 text-xs font-normal text-gray-500 dark:text-gray-400">
                              {Object.keys(deployment.customSpec.services).join(' · ')}
                            </span>
                          )}
                        </h3>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="text-xs text-gray-500 dark:text-gray-400">
                            {getCatalogEntryName(deployment.catalogEntryId, deployment.source)}
                          </p>
                          <span className="inline-flex rounded-full bg-purple-50 dark:bg-purple-900/20 px-2 py-0.5 text-[10px] font-medium text-purple-700 dark:text-purple-300">
                            {deployment.source === 'custom'
                              ? (deployment.customSpec?.sourceMode === 'compose' ? 'Compose' : 'Docker')
                              : (deployment.catalogEntryId ? (catalogMap.get(deployment.catalogEntryId)?.type ?? 'unknown') : 'unknown')}
                          </span>
                          {/* "Update available" — surfaced when the deployment's installed
                              version differs from the catalog entry's latest version.
                              Chain-precision is handled in the modal; this is a "you
                              should click in to see what's available" indicator. */}
                          {(() => {
                            const entry = deployment.catalogEntryId
                              ? catalogMap.get(deployment.catalogEntryId)
                              : null;
                            const installed = deployment.installedVersion;
                            const latest = entry?.latestVersion;
                            if (entry && installed && latest && installed !== latest) {
                              return (
                                <span
                                  className="inline-flex items-center gap-0.5 rounded-full bg-amber-50 dark:bg-amber-900/30 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                                  title={`Latest: v${latest} (you have v${installed})`}
                                  data-testid={`update-available-${deployment.id}`}
                                >
                                  <ArrowUpCircle size={10} />
                                  Update available
                                </span>
                              );
                            }
                            return null;
                          })()}
                        </div>
                      </div>
                    </div>
                    {isTransitioning ? (
                      <div className="flex flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <Loader2 size={14} className="animate-spin text-amber-500" />
                          <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
                            {deployment.status === 'pending' && updateDeployment.variables?.status === 'running' ? 'Starting'
                              : deployment.status === 'pending' && updateDeployment.variables?.status === 'stopped' ? 'Stopping'
                              : deployment.status === 'deploying' ? 'Deploying'
                              : deployment.status === 'upgrading' ? 'Upgrading'
                              : deployment.status === 'deleting' ? 'Deleting'
                              : deployment.status === 'pending' ? 'Starting'
                              : deployment.status}{isLongStuck ? ' (taking longer than expected)' : '...'}
                          </span>
                        </div>
                        {friendlyStatusMessage(deployment.status, deployment.statusMessage ?? null) && (
                          <span className="text-[11px] text-gray-500 dark:text-gray-400 line-clamp-1 pl-5">
                            {friendlyStatusMessage(deployment.status, deployment.statusMessage ?? null)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${getStatusColor(deployment.status)}`}
                      >
                        {deployment.status === 'running' ? 'Running'
                          : deployment.status === 'stopped' ? 'Stopped'
                          : deployment.status === 'failed' ? 'Failed'
                          : deployment.status}
                      </span>
                    )}
                  </div>

                  {/* Error on the card. Both statuses render the same decoded
                      panel: a plain sentence plus a "More details" table. The
                      two used to print `lastError` verbatim, which for a quota
                      rejection is the Kubernetes API's entire JSON body —
                      line-clamped to two lines of `{"kind":"Status",…`. */}
                  {deployment.lastError && (
                    <div className="mt-3" data-testid={`last-error-${deployment.id}`}>
                      <ErrorPanel
                        error={describeDeploymentError(deployment.lastError)}
                        severity={deployment.status === 'failed' ? 'error' : 'warn'}
                        compact
                      />
                    </div>
                  )}

                  <div className="mt-4 grid grid-cols-2 gap-2 text-center">
                    <DeploymentMetricBar
                      label="CPU"
                      deploymentId={deployment.id}
                      request={deployment.cpuRequest}
                      enabled={deployment.status === 'running'}
                      type="cpu"
                      ceilingCores={cpuCeilingCores(deployment, burstCores)}
                    />
                    <DeploymentMetricBar
                      label="Memory"
                      deploymentId={deployment.id}
                      request={deployment.memoryRequest}
                      enabled={deployment.status === 'running'}
                      type="memory"
                    />
                    <DeploymentStorageDisplay
                      deploymentId={deployment.id}
                      enabled={!['deleted', 'deleting'].includes(deployment.status)}
                    />
                  </div>

                  {(!isTransitioning || showStopOnStuck) && (
                  <div className="mt-4 flex gap-2">
                    {/* For stuck deployments, force the action to "Stop" — the
                        normal toggle would try to start a stuck row, which is
                        not what the customer wants. Stop scales to 0 and the
                        reconciler then settles the row to 'stopped'. */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (showStopOnStuck && (isTransitioning || deployment.status === 'failed')) {
                          updateDeployment.mutate({ deploymentId: deployment.id, status: 'stopped' });
                        } else {
                          handleToggleStatus(deployment.id, deployment.status);
                        }
                      }}
                      disabled={updateDeployment.isPending}
                      className={`flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                        deployment.status === 'running' || showStopOnStuck
                          ? 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/40'
                          : 'bg-green-50 text-green-600 hover:bg-green-100 dark:bg-green-900/20 dark:text-green-400 dark:hover:bg-green-900/40'
                      }`}
                      data-testid={`toggle-app-${deployment.id}`}
                      title={showStopOnStuck ? 'Stop the stuck deployment — preserves data and config' : undefined}
                    >
                      {updateDeployment.isPending ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : (deployment.status === 'running' || showStopOnStuck) ? (
                        <Square size={16} />
                      ) : (
                        <Play size={16} />
                      )}
                      {deployment.status === 'running' || showStopOnStuck ? 'Stop' : 'Start'}
                    </button>
                    {deployment.status === 'running' && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setPreviewDeployment({ id: deployment.id, name: deployment.name }); }}
                        className="flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                        data-testid={`preview-app-${deployment.id}`}
                        title="View the running app in a sandboxed preview — no route needed"
                      >
                        <Eye size={14} />
                        Preview
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setSelectedDeploymentId(deployment.id); }}
                      className="flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      data-testid={`details-app-${deployment.id}`}
                    >
                      <Settings2 size={14} />
                      Details
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setSoftDeleteConfirm({ id: deployment.id, name: deployment.name }); }}
                      disabled={isTransitioning && !showStopOnStuck}
                      className="rounded-lg border border-red-200 dark:border-red-700 bg-white dark:bg-gray-800 px-2.5 py-2 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50 disabled:cursor-not-allowed"
                      data-testid={`delete-app-${deployment.id}`}
                      title="Delete (use Stop instead to keep data + config)"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  )}
                </div>
              );
            })}
          </div>
          )}
        </div>
      )}

      {/* ── Recently Deleted ── */}
      {visibleDeleted.length > 0 && (
        <div className="space-y-4" data-testid="deleted-deployments-section">
          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-gray-200 dark:bg-gray-700" />
            <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400">Recently Deleted</h3>
            <div className="h-px flex-1 bg-gray-200 dark:bg-gray-700" />
          </div>
          {/* A refused restore says why — the application limit, most often.
              It used to fail without a word. */}
          {restoreDeployment.error && (
            <ErrorPanel error={extractOperatorError(restoreDeployment.error)} compact testId="restore-app-error" />
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {visibleDeleted.map((deployment) => (
              <div
                key={deployment.id}
                className="cursor-pointer rounded-xl border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 p-5 opacity-50 transition-opacity hover:opacity-70"
                onClick={() => setSelectedDeploymentId(deployment.id)}
                data-testid={`deleted-card-${deployment.id}`}
              >
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                      <AppWindow size={20} />
                    </div>
                    <div>
                      <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                        {deployment.name}
                      </h3>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {getCatalogEntryName(deployment.catalogEntryId)}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${getStatusColor('deleted')}`}>
                      deleted
                    </span>
                    {deployment.deletedAt && (
                      <span className="text-[10px] text-gray-500 dark:text-gray-400">
                        Deleted {formatTimeAgo(deployment.deletedAt)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); restoreDeployment.mutate(deployment.id); }}
                    disabled={restoreDeployment.isPending || atLimit}
                    title={atLimit ? 'Your subscription has no room for another application — delete one you no longer need first.' : undefined}
                    className="flex flex-1 items-center justify-center gap-2 rounded-lg border border-green-300 dark:border-green-700 px-3 py-2 text-sm font-medium text-green-700 dark:text-green-400 hover:bg-green-50 dark:hover:bg-green-900/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    data-testid={`restore-app-${deployment.id}`}
                  >
                    {restoreDeployment.isPending ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <RotateCcw size={16} />
                    )}
                    Restore
                  </button>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); setPermanentDeleteConfirm({ id: deployment.id, name: deployment.name }); setDeleteDataFolder(false); setPermanentDataFolder(false); }}
                    className="rounded-lg bg-red-50 dark:bg-red-900/20 px-3 py-2 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/40 transition-colors"
                    data-testid={`permanent-delete-app-${deployment.id}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeDeployments.length === 0 && deletedDeployments.length === 0 && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-12 text-center" data-testid="installed-empty">
          <Box className="mx-auto h-12 w-12 text-gray-500 dark:text-gray-400" />
          <h3 className="mt-4 text-sm font-medium text-gray-900 dark:text-gray-100">
            No applications installed yet
          </h3>
          <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
            Browse the Available tab to find and install applications.
          </p>
        </div>
      )}

      <InstalledAppDetailModal
        open={!!selectedDeploymentId}
        deployment={selectedDeployment}
        catalogEntry={selectedCatalogEntry}
        tenantId={tenantId ?? undefined}
        onClose={() => setSelectedDeploymentId(null)}
        onToggleStatus={(id, newStatus) => {
          updateDeployment.mutate({ deploymentId: id, status: newStatus });
        }}
        isToggling={updateDeployment.isPending}
        onRestart={(id) => {
          restartDeployment.mutate(id);
        }}
      />

      {previewDeployment && tenantId && (
        <AppPreviewModal
          tenantId={tenantId}
          deploymentId={previewDeployment.id}
          deploymentName={previewDeployment.name}
          onClose={() => setPreviewDeployment(null)}
        />
      )}

      {/* Soft-Delete Confirmation Modal */}
      {softDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" data-testid="soft-delete-modal">
          <div className="fixed inset-0 bg-black/50" onClick={() => setSoftDeleteConfirm(null)} />
          <div className="relative w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl">
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100 mb-2">Delete Deployment</h2>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-3">
              Are you sure you want to delete <span className="font-semibold text-gray-900 dark:text-gray-100">{softDeleteConfirm.name}</span>?
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
              Deleting will de-activate this deployment but not remove any data.
            </p>

            {/* Affected ingress routes warning */}
            {deletePreview.isLoading && (
              <div className="flex items-center gap-2 mb-4 text-sm text-gray-500 dark:text-gray-400">
                <Loader2 size={14} className="animate-spin" />
                <span>Loading affected routes...</span>
              </div>
            )}
            {deletePreview.data?.data && deletePreview.data.data.affectedRoutes.length > 0 && (
              <div className="mb-4 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3">
                <div className="flex items-center gap-1.5 mb-2">
                  <AlertTriangle size={14} className="text-amber-600 dark:text-amber-400 shrink-0" />
                  <span className="text-sm font-medium text-amber-700 dark:text-amber-300">
                    Deleting this deployment will unlink the following ingress routes:
                  </span>
                </div>
                <ul className="space-y-1 ml-5">
                  {deletePreview.data.data.affectedRoutes.map((route) => (
                    <li key={route.id} className="text-sm text-amber-700 dark:text-amber-300">
                      <code className="rounded bg-amber-100 dark:bg-amber-900/40 px-1.5 py-0.5 text-xs font-mono">{route.hostname}{route.path}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSoftDeleteConfirm(null)}
                className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => { await handleDelete(softDeleteConfirm.id); }}
                disabled={deleteDeployment.isPending || deletePreview.isLoading}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
                data-testid={`confirm-soft-delete-${softDeleteConfirm.id}`}
              >
                {deleteDeployment.isPending && <Loader2 size={14} className="animate-spin" />}
                {deletePreview.data?.data?.affectedRoutes && deletePreview.data.data.affectedRoutes.length > 0
                  ? 'Delete & Unlink Routes'
                  : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Permanent Delete Confirmation Modal */}
      {permanentDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" data-testid="permanent-delete-modal">
          <div className="fixed inset-0 bg-black/50" onClick={() => setPermanentDeleteConfirm(null)} />
          <div className="relative w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl">
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100 mb-2">Permanently Delete</h2>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
              Are you sure you want to permanently delete <span className="font-semibold text-gray-900 dark:text-gray-100">{permanentDeleteConfirm.name}</span>? This action cannot be undone.
            </p>
            <label className="flex items-center gap-2 mb-6 cursor-pointer">
              <input
                type="checkbox"
                checked={deleteDataFolder}
                onChange={(e) => setDeleteDataFolder(e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 dark:border-gray-600 text-red-600 focus:ring-red-500"
                data-testid="delete-data-folder-checkbox"
              />
              <span className="text-sm text-gray-700 dark:text-gray-300">
                Also remove data folder <code className="rounded bg-gray-100 dark:bg-gray-700 px-1 py-0.5 text-xs">/{allDeployments.find(d => d.id === permanentDeleteConfirm.id)?.storagePath ?? permanentDeleteConfirm.name}</code>
              </span>
            </label>
            {/* R48: a database's data sits in the protected folder; kept, it
                moves out to where the file manager can reach it. */}
            {!deleteDataFolder && (() => {
              const d = allDeployments.find((x) => x.id === permanentDeleteConfirm.id);
              const isDb = d?.catalogEntryId ? catalogMap.get(d.catalogEntryId)?.type === 'database' : false;
              return isDb ? (
                <p className="-mt-4 mb-6 ml-6 text-xs text-gray-500 dark:text-gray-400" data-testid="delete-keeps-database-data">
                  The data is kept: it moves to <code className="rounded bg-gray-100 dark:bg-gray-700 px-1 py-0.5">/{KEPT_DATABASES_ROOT}/{permanentDeleteConfirm.name}</code>, where the file manager and SFTP can reach the raw files.
                </p>
              ) : null;
            })()}
            {/* The deployment row is destroyed regardless — only the FILES are
                recoverable, and only while they sit in the bin. Said plainly
                because a data folder can be many GB and it keeps counting
                against the tenant's storage for the whole retention window. */}
            {deleteDataFolder && (
              <div className="-mt-4 mb-6 ml-6">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  The folder moves to the recycle bin, where it still counts toward your storage until it expires or you empty the bin. Restoring returns the files only — not the deployment.
                </p>
                <label className="mt-2 flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={permanentDataFolder}
                    onChange={(e) => setPermanentDataFolder(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 dark:border-gray-600 text-red-600 focus:ring-red-500"
                    data-testid="permanent-data-folder-checkbox"
                  />
                  <span className="text-sm text-gray-700 dark:text-gray-300">
                    Delete permanently <span className="text-gray-500 dark:text-gray-400">(skip recycle bin, frees space now)</span>
                  </span>
                </label>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPermanentDeleteConfirm(null)}
                className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await permanentDeleteDeployment.mutateAsync({ deploymentId: permanentDeleteConfirm.id, deleteData: deleteDataFolder, permanentData: permanentDataFolder });
                    setPermanentDeleteConfirm(null);
                    setDeleteDataFolder(false);
                    setPermanentDataFolder(false);
                    addNotification('success', 'Deployment permanently deleted');
                  } catch {
                    addNotification('error', 'Failed to permanently delete deployment');
                  }
                }}
                disabled={permanentDeleteDeployment.isPending}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
                data-testid={`confirm-permanent-delete-${permanentDeleteConfirm.id}`}
              >
                {permanentDeleteDeployment.isPending && <Loader2 size={14} className="animate-spin" />}
                Permanently Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Live metrics bar for deployment tiles ──────────────────────────────────

function DeploymentMetricBar({
  label,
  deploymentId,
  request,
  enabled,
  type,
  ceilingCores = null,
}: {
  readonly label: string;
  readonly deploymentId: string;
  readonly request: string;
  readonly enabled: boolean;
  readonly type: 'cpu' | 'memory';
  /** CPU only: what the app can burst to (lib/cpu-ceiling), shown instead of the request. */
  readonly ceilingCores?: number | null;
}) {
  const { tenantId } = useTenantContext();
  const { data } = useDeploymentLiveMetrics(
    tenantId ?? undefined,
    enabled ? deploymentId : undefined,
  );
  const metrics = data?.data;

  // Parse request value for ratio calculation
  let requestNum = 0;
  let usedNum = 0;
  let usedLabel = '';

  if (type === 'cpu' && ceilingCores != null) {
    // "<used> / <ceiling>", no request: under tiers the request is a share,
    // not a size, and reads as the app's room when it is not.
    usedNum = metrics?.cpuUsed ?? 0;
    const used = metrics ? `${(usedNum * 1000).toFixed(0)}m` : '—';
    return (
      <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 px-2 py-1.5" data-testid={`grid-cpu-${deploymentId}`}>
        <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100" title={`Bursts to ${formatCpuCeiling(ceilingCores)}`}>
          {used} <span className="text-gray-500 dark:text-gray-400">/ {formatCpuCeiling(ceilingCores)}</span>
        </p>
        {metrics && (() => {
          const pct = Math.min((usedNum / ceilingCores) * 100, 100);
          const barColor = pct >= 80 ? 'bg-red-500' : pct >= 50 ? 'bg-amber-500' : 'bg-green-500';
          return (
            <div className="mt-1 h-1.5 w-full rounded-full bg-gray-200 dark:bg-gray-600 overflow-hidden">
              <div className={clsx('h-full rounded-full transition-all', barColor)} style={{ width: `${pct}%` }} />
            </div>
          );
        })()}
      </div>
    );
  }

  if (type === 'cpu') {
    requestNum = cpuCores(request);
    usedNum = metrics?.cpuUsed ?? 0;
    usedLabel = metrics ? `${(usedNum * 1000).toFixed(0)}m` : '';
  } else {
    // Memory: convert request to Mi
    if (request.endsWith('Gi')) requestNum = parseFloat(request) * 1024;
    else if (request.endsWith('Mi')) requestNum = parseFloat(request);
    else requestNum = parseFloat(request) || 0;
    usedNum = metrics?.memoryUsedMi ?? 0;
    usedLabel = metrics ? `${Math.round(usedNum)}Mi` : '';
  }

  const ratio = requestNum > 0 ? usedNum / (type === 'cpu' ? requestNum : requestNum) : 0;
  const pct = Math.min(ratio * 100, 100);
  const barColor = pct >= 80 ? 'bg-red-500' : pct >= 50 ? 'bg-amber-500' : 'bg-green-500';

  return (
    <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 px-2 py-1.5">
      <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{request}</p>
      {metrics && (
        <>
          <div className="mt-1 h-1.5 w-full rounded-full bg-gray-200 dark:bg-gray-600 overflow-hidden">
            <div className={clsx('h-full rounded-full transition-all', barColor)} style={{ width: `${pct}%` }} />
          </div>
          <p className="text-[10px] text-gray-500 dark:text-gray-400 mt-0.5">{usedLabel} used</p>
        </>
      )}
    </div>
  );
}

// Exported for unit tests — the bar's denominator was silently wrong for
// months precisely because nothing rendered it in isolation.
export function DeploymentStorageDisplay({ deploymentId, enabled }: { readonly deploymentId: string; readonly enabled: boolean }) {
  const { tenantId } = useTenantContext();
  const { data } = useDeploymentLiveMetrics(tenantId ?? undefined, enabled ? deploymentId : undefined);
  const { data: metricsData } = useResourceMetrics();
  const resources = metricsData?.data;
  const metrics = data?.data;
  if (!metrics?.storageUsedBytes || metrics.storageUsedBytes === 0) return null;

  // The denominator used to be a hardcoded `10` ("relative to 10GB reference").
  // It never tracked anything: it happened to match the old default volume, so
  // after a tenant's storage was enlarged to 100 GB an app holding 6 GB still
  // rendered 60% — and amber, because the old thresholds warned from 50%. Divide
  // by the tenant's real storage limit, which is what the volume is sized to and
  // what every other bar on the platform uses.
  const usedGb = metrics.storageUsedBytes / (1024 * 1024 * 1024);
  const limitGb = resources?.storage.available ?? 0;
  const ratio = resourceRatio(usedGb, limitGb);
  const pct = resourcePercent(usedGb, limitGb);
  const barColor = resourceBarColor(ratio);

  return (
    <div className="col-span-2 rounded-lg bg-gray-50 dark:bg-gray-700/50 px-2 py-1.5">
      <p className="text-xs text-gray-500 dark:text-gray-400">Disk Usage</p>
      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
        {metrics.storageUsedFormatted}
        {limitGb > 0 && (
          <span className="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">
            of {formatGiB(limitGb)} GB
          </span>
        )}
      </p>
      <div className="mt-1 h-1.5 w-full rounded-full bg-gray-200 dark:bg-gray-600 overflow-hidden">
        <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

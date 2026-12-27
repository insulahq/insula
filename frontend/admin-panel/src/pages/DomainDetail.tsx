import { useState, type FormEvent } from 'react';
import { dnsRecordFieldsFor } from '@insula/api-contracts';
import ManagedCertificateCard from '@/components/ManagedCertificateCard';
import { useParams, Link } from 'react-router-dom';
import {
  ArrowLeft, Loader2, AlertCircle, Plus, Trash2, Globe, X,
  CheckCircle, CheckCircle2, Network, Upload, ShieldCheck,
} from 'lucide-react';
import { VerificationChecksTable } from '@insula/ui-shared/components/VerificationChecksTable';
import clsx from 'clsx';
import StatusBadge from '@/components/ui/StatusBadge';
import { HostnameLink } from '@insula/ui-shared/components/HostnameLink';
import { useDomains, useVerifyDomain } from '@/hooks/use-domains';
import { useIngressSettings } from '@/hooks/use-ingress-settings';
import { useDnsRecords, useCreateDnsRecord, useDeleteDnsRecord } from '@/hooks/use-dns-records';
import { useIngressRoutes, useCreateIngressRoute, useUpdateIngressRoute, useDeleteIngressRoute } from '@insula/ui-shared/hooks/use-ingress-routes';
import { useDeployments, useTenantPrivateWorkers } from '@/hooks/use-deployments';
import TenantFolderPicker from '@/components/TenantFolderPicker';
import { useCatalog } from '@/hooks/use-catalog';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { useSslCert, useUploadSslCert, useDeleteSslCert } from '@insula/ui-shared/hooks/use-ssl-certs';
import CertDownloadCard from '@/components/CertDownloadCard';
import ErrorPanel from '@insula/ui-shared/components/ErrorPanel';
import RouteOperationStatus, { type RouteOperation, type RouteRemovalResult } from '@insula/ui-shared/components/routes/RouteOperationStatus';
import { extractOperatorError } from '@insula/ui-shared/lib/extract-operator-error';

const INPUT_CLASS =
  'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-700 placeholder:text-gray-500 dark:placeholder:text-gray-400 dark:text-gray-300 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

type Tab = 'routing' | 'dns' | 'ssl';

export default function DomainDetail() {
  const { tenantId, domainId } = useParams<{ tenantId: string; domainId: string }>();
  const [activeTab, setActiveTab] = useState<Tab>('routing');
  const [showVerifyModal, setShowVerifyModal] = useState(false);
  const verifyDomain = useVerifyDomain(tenantId);

  const { data: domainsData, isLoading: domainLoading } = useDomains(tenantId, { limit: 100 });
  const domain = domainsData?.data?.find((d) => d.id === domainId);

  if (domainLoading) {
    return (
      <div className="flex items-center justify-center py-20" data-testid="domain-detail-loading">
        <Loader2 size={24} className="animate-spin text-brand-500" />
      </div>
    );
  }

  if (!domain) {
    return (
      <div className="py-20 text-center text-gray-500 dark:text-gray-400" data-testid="domain-not-found">
        <p>Domain not found.</p>
        <Link to="/tenants/domains" className="mt-2 text-brand-500 hover:underline">Back to Domains</Link>
      </div>
    );
  }

  const tabs: { key: Tab; label: string; icon: React.ReactNode }[] = [
    { key: 'routing', label: 'Routing', icon: <Network size={14} /> },
    { key: 'dns', label: 'DNS Records', icon: <Globe size={14} /> },
    { key: 'ssl', label: 'SSL/TLS', icon: <ShieldCheck size={14} /> },
  ];

  return (
    <div className="space-y-6" data-testid="domain-detail-page">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Link
          to="/tenants/domains"
          className="inline-flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
          data-testid="back-to-domains"
        >
          <ArrowLeft size={16} />
          Domains
        </Link>
        <span className="text-gray-500 dark:text-gray-400">/</span>
        <h1 className="min-w-0 break-all text-xl font-bold text-gray-900 dark:text-gray-100" data-testid="domain-name-heading">
          <HostnameLink host={domain.domainName} />
        </h1>
        <StatusBadge status={domain.status as 'verified' | 'unverified' | 'active' | 'pending' | 'suspended' | 'deleted'} />
        <button
          type="button"
          onClick={() => {
            setShowVerifyModal(true);
            verifyDomain.mutate(domainId!);
          }}
          disabled={verifyDomain.isPending}
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-brand-300 dark:border-brand-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-brand-600 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/30 disabled:opacity-50"
          data-testid="verify-dns-button"
        >
          {verifyDomain.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
          Verify Now
        </button>
      </div>

      {/* Verify DNS Modal */}
      {showVerifyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" data-testid="verify-dns-modal">
          <div className="w-full max-w-lg rounded-xl bg-white dark:bg-gray-800 p-6 shadow-xl">
            <div className="flex items-start justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">DNS Verification</h2>
              <button
                type="button"
                onClick={() => { setShowVerifyModal(false); verifyDomain.reset(); }}
                className="text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                data-testid="verify-modal-close"
              >
                <X size={18} />
              </button>
            </div>

            {verifyDomain.isPending && (
              <div className="mt-4 flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400" data-testid="verify-modal-spinner">
                <Loader2 size={16} className="animate-spin text-brand-500" />
                Verifying DNS for <span className="font-medium">{domain.domainName}</span>…
              </div>
            )}

            {verifyDomain.isSuccess && verifyDomain.data?.data && (
              verifyDomain.data.data.verified ? (
                <div className="mt-4 space-y-3" data-testid="verify-modal-success">
                  <div className="flex items-center gap-2 text-sm text-green-700 dark:text-green-300">
                    <CheckCircle2 size={18} className="shrink-0 text-green-500 dark:text-green-400" />
                    <span>DNS verification passed</span>
                  </div>
                  <VerificationChecksTable checks={verifyDomain.data.data.checks} />
                </div>
              ) : (
                <div className="mt-4 space-y-3" data-testid="verify-modal-failure">
                  <div className="flex items-center gap-2 text-sm font-medium text-red-700 dark:text-red-300">
                    <AlertCircle size={18} className="shrink-0 text-red-500 dark:text-red-400" />
                    DNS verification failed for <span className="font-semibold">{domain.domainName}</span>
                  </div>
                  {verifyDomain.data.data.checks.filter((c) => c.status === 'fail').length > 0 && (
                    <ul className="space-y-1 text-xs text-gray-700 dark:text-gray-300">
                      {verifyDomain.data.data.checks
                        .filter((c) => c.status === 'fail')
                        .map((c) => (
                          <li key={c.type} className="flex items-start gap-1.5">
                            <AlertCircle size={12} className="mt-0.5 shrink-0 text-red-400" />
                            {c.detail}
                          </li>
                        ))}
                    </ul>
                  )}
                  <VerificationChecksTable checks={verifyDomain.data.data.checks} />
                  <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 p-3 text-xs text-gray-600 dark:text-gray-400">
                    {domain.dnsMode === 'cname' && <>
                      Update the A/AAAA or CNAME record at the customer's DNS provider so{' '}
                      <span className="font-medium">{domain.domainName}</span> resolves to a platform cluster IP.
                      After updating, click <span className="font-medium">Verify Now</span> to recheck.
                    </>}
                    {domain.dnsMode === 'primary' && <>
                      Customer must set nameservers to the platform nameservers at their registrar, then click{' '}
                      <span className="font-medium">Verify Now</span>.
                    </>}
                    {domain.dnsMode === 'secondary' && <>
                      Confirm the primary DNS server allows AXFR to this platform, then click{' '}
                      <span className="font-medium">Verify Now</span>.
                    </>}
                  </div>
                </div>
              )
            )}

            {verifyDomain.isError && (
              <div className="mt-4 flex items-center gap-2 text-sm text-red-700 dark:text-red-300" data-testid="verify-modal-error">
                <AlertCircle size={16} className="shrink-0" />
                {verifyDomain.error instanceof Error ? verifyDomain.error.message : 'Verification request failed.'}
              </div>
            )}

            <div className="mt-5 flex justify-end gap-2">
              {(verifyDomain.isSuccess || verifyDomain.isError) && (
                <button
                  type="button"
                  onClick={() => { verifyDomain.reset(); verifyDomain.mutate(domainId!); }}
                  disabled={verifyDomain.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-brand-300 dark:border-brand-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-brand-600 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/30 disabled:opacity-50"
                  data-testid="verify-modal-retry"
                >
                  <CheckCircle size={14} />
                  Verify Now
                </button>
              )}
              <button
                type="button"
                onClick={() => { setShowVerifyModal(false); verifyDomain.reset(); }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                data-testid="verify-modal-close-btn"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex gap-1 border-b border-gray-200 dark:border-gray-700" data-tab-strip>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            aria-current={activeTab === tab.key ? 'true' : undefined}
            className={clsx(
              'inline-flex items-center gap-1.5 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors',
              activeTab === tab.key
                ? 'border-brand-500 text-brand-600 dark:text-brand-400'
                : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300',
            )}
            data-testid={`tab-${tab.key}`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'routing' && (
        <>
          {(() => {
            const rawDomain = domain as Record<string, unknown>;
            const verifiedAt = rawDomain.verifiedAt ? new Date(rawDomain.verifiedAt as string) : null;
            const cacheAt = rawDomain.verificationCacheAt ? new Date(rawDomain.verificationCacheAt as string) : null;
            const ago = (d: Date) => {
              const diffMs = Date.now() - d.getTime();
              const diffMin = Math.floor(diffMs / 60000);
              if (diffMin < 60) return `${diffMin}m ago`;
              const diffH = Math.floor(diffMin / 60);
              if (diffH < 24) return `${diffH}h ago`;
              return `${Math.floor(diffH / 24)}d ago`;
            };
            if (!verifiedAt && !cacheAt) return null;
            return (
              <div className="flex gap-4 text-xs text-gray-500 dark:text-gray-400" data-testid="domain-verification-timestamps">
                {verifiedAt
                  ? <span>Last verified: <span className="font-medium">{ago(verifiedAt)}</span></span>
                  : <span className="italic">Never verified</span>
                }
                {cacheAt && <span>Last checked: <span className="font-medium">{ago(cacheAt)}</span></span>}
              </div>
            );
          })()}
          <RoutingTab tenantId={tenantId!} domainId={domainId!} domainName={domain.domainName} dnsMode={domain.dnsMode} />
        </>
      )}
      {activeTab === 'dns' && <DnsRecordsTab tenantId={tenantId!} domainId={domainId!} />}
      {activeTab === 'ssl' && <SslTlsTab tenantId={tenantId!} domainId={domainId!} sslAutoRenew={domain.sslAutoRenew} domainName={domain.domainName} />}
    </div>
  );
}

// ─── Routing Tab ─────────────────────────────────────────────────────────────

function RoutingTab({ tenantId, domainId, domainName, dnsMode }: {
  readonly tenantId: string;
  readonly domainId: string;
  readonly domainName: string;
  readonly dnsMode: string;
}) {
  const { data: routesData, isLoading } = useIngressRoutes(tenantId, domainId);
  const { data: deploymentsData } = useDeployments(tenantId);
  const { data: ingressSettingsData } = useIngressSettings();
  const ingressBaseDomain = ingressSettingsData?.data?.ingressBaseDomain ?? '';
  const createRoute = useCreateIngressRoute(tenantId, domainId);
  const updateRoute = useUpdateIngressRoute(tenantId, domainId);
  const deleteRoute = useDeleteIngressRoute(tenantId, domainId);

  const [newHostname, setNewHostname] = useState('');
  // Optional at create time — operator can leave the route unassigned and
  // bind a deployment later via the Deployment dropdown in the routes
  // table. Migration 0085 lets the row sit in a "draft" state with both
  // target columns null; the Ingress reconciler skips it until bound.
  const [newDeploymentId, setNewDeploymentId] = useState('');

  const routes = routesData?.data ?? [];
  const deployments = deploymentsData?.data ?? [];
  // A private worker is a route target too; the selector listed deployments only.
  const { data: workersData } = useTenantPrivateWorkers(tenantId);
  const routableWorkers = (workersData?.data?.items ?? []).filter((w) => w.status !== 'revoked');

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<RouteRemovalResult | null>(null);
  const hostnameOf = (routeId: string | undefined) => routes.find((r) => r.id === routeId)?.hostname ?? 'the route';

  // What the server is working on right now. A removal waits on the DNS
  // server and can take most of a minute; without this nothing on the page
  // moved, and a second click only earned a 404.
  const pending: RouteOperation | null =
    deleteRoute.isPending ? { kind: 'remove', hostname: hostnameOf(deleteRoute.variables) }
    : createRoute.isPending && createRoute.variables ? { kind: 'add', hostname: createRoute.variables.hostname }
    : updateRoute.isPending ? { kind: 'update', hostname: hostnameOf(updateRoute.variables?.routeId) }
    : null;

  const handleDeleteRoute = (routeId: string) => {
    const hostname = hostnameOf(routeId);
    setRemoval(null);
    deleteRoute.mutate(routeId, {
      onSuccess: (res) => setRemoval({ hostname, dnsWarning: res?.data?.dnsWarning ?? null }),
      onSettled: () => setConfirmDeleteId(null),
    });
  };

  const handleAddRoute = (e: FormEvent) => {
    e.preventDefault();
    if (!newHostname) return;
    setRemoval(null);
    createRoute.mutate(
      {
        hostname: newHostname,
        deployment_id: newDeploymentId || undefined,
      },
      {
        onSuccess: () => {
          setNewHostname('');
          setNewDeploymentId('');
        },
      },
    );
  };

  const handleAssignDeployment = (routeId: string, value: string | null) => {
    setRemoval(null);
    // One target per route: a worker clears the deployment, and back.
    if (value?.startsWith('pw:')) {
      updateRoute.mutate({ routeId, private_worker_id: value.slice(3), deployment_id: null });
      return;
    }
    updateRoute.mutate({ routeId, deployment_id: value, private_worker_id: null });
  };

  const [folderPickerRouteId, setFolderPickerRouteId] = useState<string | null>(null);
  const [folderPickerField, setFolderPickerField] = useState<'app_root' | 'site_folder'>('app_root');
  const { data: catalogData } = useCatalog();
  /**
   * Where the pod mounts the tenant volume, straight from the catalog manifest
   * — the same value the renderer uses to build DocumentRoot and open_basedir,
   * so the paths shown here are the paths in the generated config.
   */
  const multihostSitesRoot = (catalogEntryId?: string): string | null => {
    if (!catalogEntryId) return null;
    const entries = (Array.isArray(catalogData) ? catalogData : catalogData?.data) ?? [];
    const entry = entries.find(
      (e: { id?: string }) => e.id === catalogEntryId,
    ) as { multihost?: { sites_root?: string } | null } | undefined;
    return entry?.multihost?.sites_root ?? null;
  };

  /**
   * Assign the folder a hostname serves on a multi-host deployment.
   *
   * The file manager chroots into the tenant PVC, so the picker's `/` IS the
   * storage root and the leading slash is stripped to get the root-relative
   * form the API stores.
   */
  const handleAssignFolder = (
    routeId: string,
    absolutePath: string | null,
    field: 'app_root' | 'site_folder' = 'site_folder',
  ) => {
    const folder = absolutePath ? absolutePath.replace(/^\/+/, '') : null;
    // Choosing an application root moves the document root with it — the
    // document root must live inside the sandbox, and the server validates the
    // pair as it will be AFTER the write, so both go in ONE patch.
    const patch = field === 'app_root'
      ? { routeId, app_root: folder || null, site_folder: folder || null }
      : { routeId, site_folder: folder || null };
    updateRoute.mutate(
      patch,
      {
        // onSuccess, not onSettled: closing the picker on failure too made a
        // rejected assignment look exactly like an accepted one — the dialog
        // shut and the row was unchanged. On failure the picker stays open and
        // `updateRoute.error` is rendered below the table.
        onSuccess: () => setFolderPickerRouteId(null),
      },
    );
  };

  const isCname = dnsMode === 'cname';
  const isSecondary = dnsMode === 'secondary';

  return (
    <div className="space-y-6" data-testid="routing-tab">
      {/* Explanation */}
      <div className="rounded-lg bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 px-4 py-3 text-sm text-blue-800 dark:text-blue-300">
        {isCname && (
          <p>This is a <strong>CNAME domain</strong>. Add a route and assign a deployment. The tenant points their DNS to the platform's ingress hostname.</p>
        )}
        {dnsMode === 'primary' && (
          <p>This is a <strong>Primary DNS domain</strong>. Add routes for hostnames (apex or subdomains). For subdomains, a CNAME record is auto-created. For the apex, A/AAAA records point to the platform ingress.</p>
        )}
        {isSecondary && (
          <p>This is a <strong>Secondary DNS domain</strong> (read-only zone). Add routes for hostnames that resolve to the platform ingress, then assign deployments.</p>
        )}
      </div>

      <RouteOperationStatus pending={pending} removal={removal} />

      {/* Existing Routes */}
      {isLoading ? (
        <div className="flex items-center gap-2 py-4">
          <Loader2 size={16} className="animate-spin text-brand-500" />
          <span className="text-sm text-gray-500 dark:text-gray-400">Loading routes...</span>
        </div>
      ) : routes.length === 0 ? (
        <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400">
          No ingress routes configured. Add a hostname to start routing traffic.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
          <table className="w-full text-sm" data-testid="routes-table">
            <thead>
              <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                <th className="px-4 py-3">Hostname</th>
                <th className="px-4 py-3">CNAME Target</th>
                <th className="px-4 py-3">Deployment</th>
                <th className="px-4 py-3">TLS</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
              {routes.map((route) => {
                const removingThis = deleteRoute.isPending && deleteRoute.variables === route.id;
                const updatingThis = updateRoute.isPending && updateRoute.variables?.routeId === route.id;
                return (
                <tr
                  key={route.id}
                  className={clsx('hover:bg-gray-50 dark:hover:bg-gray-800/50', removingThis && 'opacity-60')}
                  aria-busy={removingThis || updatingThis}
                >
                  <td className="px-4 py-3">
                    {/* Not a link: the admin panel has no route-detail page (the
                        tenant panel's /domains/:id/routes/:id has no admin twin),
                        and this row already edits the route's target inline. */}
                    <div className="flex items-center gap-2" data-testid={`route-link-${route.id}`}>
                      <span className="font-medium text-gray-900 dark:text-gray-100">{route.hostname}</span>
                      {/* Read-only here: switching a route on or off is the
                          tenant's, in the tenant panel. */}
                      {!route.enabled && (
                        <span
                          className="inline-flex rounded-full border border-gray-300 bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600 dark:border-gray-600 dark:bg-gray-700/60 dark:text-gray-300"
                          title="Switched off in the tenant panel: not served, settings kept"
                          data-testid={`route-inactive-${route.id}`}
                        >
                          Inactive
                        </span>
                      )}
                      {route.isApex ? (
                        <span className="inline-flex rounded bg-amber-50 dark:bg-amber-900/20 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-300">apex</span>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-gray-500 dark:text-gray-400">
                    {/* Plain ingress base domain as customer-facing CNAME target;
                        slug-prefixed ingressCname is kept internally for K8s routing. */}
                    {ingressBaseDomain || route.ingressCname}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1.5">
                      <select
                        value={route.privateWorkerId ? `pw:${route.privateWorkerId}` : route.deploymentId ?? ''}
                        onChange={(e) => handleAssignDeployment(route.id, e.target.value || null)}
                        // One update at a time: the mutation tracks only the latest
                        // call, so a second row changed mid-flight would hide the
                        // first one's spinner while its request is still running.
                        disabled={removingThis || updateRoute.isPending}
                        className="rounded-md border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-2 py-1 text-xs text-gray-900 dark:text-gray-100 focus:border-brand-500 focus:outline-none disabled:opacity-60"
                        data-testid={`route-deployment-${route.id}`}
                      >
                        <option value="">Not assigned</option>
                        {deployments.map((d) => (
                          <option key={d.id} value={d.id}>{d.name} ({d.status})</option>
                        ))}
                        {routableWorkers.length > 0 && (
                          <optgroup label="Private workers">
                            {routableWorkers.map((w) => (
                              <option key={w.id} value={`pw:${w.id}`}>
                                {w.name} (private worker{w.status === 'pending' ? ', not connected yet' : ''})
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                      {updatingThis && (
                        <Loader2 size={14} className="animate-spin text-brand-500" aria-label="Updating route" data-testid={`route-updating-${route.id}`} />
                      )}
                    </div>
                    {/* Site folder — only for a deployment serving several
                        hostnames. Without this an admin could bind a route to a
                        multi-host app and have no way to say which folder it
                        serves: the site would quietly show the app's document
                        root with nothing explaining why. */}
                    {(() => {
                      const target = deployments.find((d) => d.id === route.deploymentId) as
                        { multihostEnabled?: boolean; catalogEntryId?: string } | undefined;
                      if (!target?.multihostEnabled) return null;
                      const folder = (route as { siteFolder?: string | null }).siteFolder ?? null;
                      const appRoot = (route as { appRoot?: string | null }).appRoot ?? folder;
                      // The absolute paths the generated vhost uses — an app's
                      // own config file wants these literally.
                      const sitesRoot = multihostSitesRoot(target.catalogEntryId);
                      const abs = (rel: string | null) => (rel && sitesRoot ? `${sitesRoot}/${rel}` : null);
                      // The two ABSOLUTE paths an app's own config file needs.
                      // The sandbox is described in words rather than printed
                      // as a value: composing it here duplicated the renderer's
                      // knowledge and went stale as soon as session storage
                      // added a third entry.
                      const pathHint = appRoot && sitesRoot
                        ? [
                            `Application root:  ${abs(appRoot)}`,
                            `Document root:     ${abs(folder)}`,
                            '',
                            'This site can only read inside its application root.',
                          ].join('\n')
                        : 'Folder this hostname serves';
                      return (
                        <div className="mt-1 flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => { setFolderPickerField('app_root'); setFolderPickerRouteId(route.id); }}
                            className="inline-flex items-center gap-1 rounded border border-gray-200 dark:border-gray-600 px-1.5 py-0.5 font-mono text-[11px] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                            data-testid={`app-root-button-${route.id}`}
                            title={pathHint}
                          >
                            {appRoot ?? 'document root'}
                          </button>
                          {appRoot && (
                            <button
                              type="button"
                              onClick={() => { setFolderPickerField('site_folder'); setFolderPickerRouteId(route.id); }}
                              className="inline-flex items-center gap-1 rounded border border-dashed border-gray-200 dark:border-gray-600 px-1.5 py-0.5 font-mono text-[11px] text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                              data-testid={`site-folder-button-${route.id}`}
                              title={pathHint}
                            >
                              docroot: {folder === appRoot ? '(app root)' : folder?.slice(appRoot.length + 1)}
                            </button>
                          )}
                          {folder && (
                            <button
                              type="button"
                              onClick={() => handleAssignFolder(route.id, null)}
                              className="text-[11px] text-gray-500 dark:text-gray-400 hover:text-red-500"
                              data-testid={`site-folder-clear-${route.id}`}
                              title="Serve the deployment's document root instead"
                            >
                              clear
                            </button>
                          )}
                        </div>
                      );
                    })()}
                  </td>
                  <td className="px-4 py-3">
                    <span className={clsx(
                      'inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
                      route.tlsMode === 'auto' ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300' :
                      route.tlsMode === 'custom' ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300' :
                      'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300',
                    )}>
                      {route.tlsMode}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={route.status as 'active' | 'pending' | 'error'} />
                  </td>
                  <td className="px-4 py-3">
                    {removingThis ? (
                      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-gray-500 dark:text-gray-400" data-testid={`route-removing-${route.id}`}>
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Removing…
                      </span>
                    ) : confirmDeleteId === route.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleDeleteRoute(route.id)}
                          disabled={deleteRoute.isPending}
                          className="rounded-md bg-red-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50 dark:bg-red-700 dark:hover:bg-red-600"
                          data-testid={`route-delete-confirm-${route.id}`}
                        >
                          Remove
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-md border border-gray-200 px-2 py-0.5 text-xs text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                          data-testid={`route-delete-cancel-${route.id}`}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(route.id)}
                        disabled={deleteRoute.isPending}
                        className="rounded-md p-1 text-gray-500 dark:text-gray-400 hover:text-red-500 disabled:opacity-40 dark:hover:text-red-400"
                        title="Delete route"
                        aria-label={`Delete route ${route.hostname}`}
                        data-testid={`route-delete-${route.id}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Add Route Form */}
      <form onSubmit={handleAddRoute} className="flex items-end gap-3 flex-wrap" data-testid="add-route-form">
        <div className="flex-1 min-w-[220px]">
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Add Hostname
          </label>
          <input
            type="text"
            value={newHostname}
            onChange={(e) => setNewHostname(e.target.value)}
            placeholder={isCname ? domainName : `subdomain.${domainName}`}
            className={INPUT_CLASS}
            data-testid="new-hostname-input"
          />
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {isCname
              ? 'For CNAME domains, use the domain name itself.'
              : `Enter the full hostname (e.g., ${domainName} for apex, or blog.${domainName} for a subdomain). ` +
                `Wildcards work at any depth — *.${domainName} or *.shop.${domainName} — matching exactly one label ` +
                `and requiring a DNS-01 wildcard certificate.`
            }
          </p>
        </div>
        <div className="flex-1 min-w-[220px]">
          {/* Optional at create — operator may want to wire up TLS / WAF
              / rate-limit settings on a draft route before a deployment
              exists. The Deployment column dropdown in the routes table
              below assigns / re-assigns the target post-create. */}
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Deployment <span className="text-xs font-normal text-gray-500 dark:text-gray-400">(optional — assign later)</span>
          </label>
          <select
            value={newDeploymentId}
            onChange={(e) => setNewDeploymentId(e.target.value)}
            className={INPUT_CLASS}
            data-testid="new-route-deployment-input"
          >
            <option value="">— leave unassigned —</option>
            {deployments.map((d) => (
              <option key={d.id} value={d.id}>{d.name} ({d.status})</option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          disabled={!newHostname || createRoute.isPending}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50"
          data-testid="add-route-button"
        >
          {createRoute.isPending ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
          Add Route
        </button>
      </form>

      {createRoute.error && (
        <ErrorPanel
          error={extractOperatorError(createRoute.error)}
          severity="error"
          compact
          testId="add-route-error"
        />
      )}

      {/* Browses the TENANT's storage: any folder may serve a hostname, not
          only children of the deployment's own storage path. Read-only — an
          admin picks an existing folder rather than creating one on the
          tenant's behalf. */}
      {folderPickerRouteId && (() => {
          const r = routes.find((x) => x.id === folderPickerRouteId) as
            { siteFolder?: string | null; appRoot?: string | null } | undefined;
          const currentAppRoot = r?.appRoot ?? r?.siteFolder ?? null;
          const choosingAppRoot = folderPickerField === 'app_root';
          return (
            <TenantFolderPicker
              tenantId={tenantId}
              title={choosingAppRoot ? 'Choose the application root' : 'Choose the document root'}
              description={choosingAppRoot
                ? "The application's top folder. The site's PHP is sandboxed to it, so a data folder outside the web root must still live inside it."
                : 'The folder served on the web. Restricted to the application root.'}
              initialPath={choosingAppRoot ? '/' : `/${(r?.siteFolder ?? currentAppRoot ?? '').replace(/^\/+/, '')}`}
              confineTo={choosingAppRoot ? undefined : (currentAppRoot ?? undefined)}
              isPending={updateRoute.isPending}
              onClose={() => setFolderPickerRouteId(null)}
              onConfirm={(path) => handleAssignFolder(folderPickerRouteId, path, folderPickerField)}
            />
          );
      })()}

      {updateRoute.error && (
        <ErrorPanel
          error={extractOperatorError(updateRoute.error)}
          severity="error"
          compact
          testId="route-update-error"
        />
      )}

      {deleteRoute.error && (
        <ErrorPanel
          error={extractOperatorError(deleteRoute.error)}
          severity="error"
          compact
          testId="route-delete-error"
        />
      )}
    </div>
  );
}

// ─── DNS Records Tab ──────────────────────────────────────────────────────────

function DnsRecordsTab({ tenantId, domainId }: { readonly tenantId: string; readonly domainId: string }) {
  const { data: response, isLoading, isError } = useDnsRecords(tenantId, domainId);
  const createRecord = useCreateDnsRecord(tenantId, domainId);
  const deleteRecord = useDeleteDnsRecord(tenantId, domainId);
  const [showForm, setShowForm] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  const records = response?.data ?? [];
  const { sortedData: sortedRecords, sortKey, sortDirection, onSort } = useSortable(records, 'recordName');

  const [form, setForm] = useState({
    record_type: 'A' as const,
    record_name: '',
    record_value: '',
    ttl: '3600',
    priority: '',
    weight: '',
    port: '',
  });

  // The form carried a `priority` in state but never rendered an input for
  // it, so it was always '' — every MX created here was refused by the DNS
  // server. SRV needs weight+port on top.
  const fields = dnsRecordFieldsFor(form.record_type);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const numeric = (raw: string) => (raw.trim() === '' ? undefined : Number(raw));
      await createRecord.mutateAsync({
        record_type: form.record_type,
        record_name: form.record_name || undefined,
        record_value: form.record_value,
        ttl: Number(form.ttl) || 3600,
        priority: fields.priority ? numeric(form.priority) : undefined,
        weight: fields.srvFields ? numeric(form.weight) : undefined,
        port: fields.srvFields ? numeric(form.port) : undefined,
      });
      setForm({ record_type: 'A', record_name: '', record_value: '', ttl: '3600', priority: '', weight: '', port: '' });
      setShowForm(false);
    } catch { /* error available via createRecord.error */ }
  };

  const handleDelete = async (recordId: string) => {
    try {
      await deleteRecord.mutateAsync(recordId);
      setDeleteConfirmId(null);
    } catch { /* error available via deleteRecord.error */ }
  };

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm" data-testid="dns-records-section">
      <div className="flex flex-wrap items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-4 gap-2">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">DNS Records</h2>
        <button
          type="button"
          onClick={() => setShowForm((p) => !p)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-3 py-2 text-sm font-medium text-white hover:bg-brand-600"
          data-testid="add-dns-record-button"
        >
          {showForm ? <X size={14} /> : <Plus size={14} />}
          {showForm ? 'Cancel' : 'Add Record'}
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleCreate} className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4" data-testid="dns-record-form">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
            <div>
              <label htmlFor="dns-type" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Type</label>
              <select
                id="dns-type"
                value={form.record_type}
                onChange={(e) => setForm({ ...form, record_type: e.target.value as 'A' })}
                className={INPUT_CLASS}
                data-testid="dns-type-select"
              >
                {['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'NS', 'CAA'].map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="dns-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Name</label>
              <input
                id="dns-name"
                type="text"
                className={INPUT_CLASS}
                placeholder="@"
                value={form.record_name}
                onChange={(e) => setForm({ ...form, record_name: e.target.value })}
                data-testid="dns-name-input"
              />
            </div>
            <div>
              <label htmlFor="dns-value" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Value</label>
              <input
                id="dns-value"
                type="text"
                className={INPUT_CLASS}
                placeholder={fields.valuePlaceholder}
                value={form.record_value}
                onChange={(e) => setForm({ ...form, record_value: e.target.value })}
                required
                data-testid="dns-value-input"
              />
            </div>
            <div>
              <label htmlFor="dns-ttl" className="block text-xs font-medium text-gray-700 dark:text-gray-300">TTL</label>
              <input
                id="dns-ttl"
                type="number"
                className={INPUT_CLASS}
                placeholder="3600"
                value={form.ttl}
                onChange={(e) => setForm({ ...form, ttl: e.target.value })}
                data-testid="dns-ttl-input"
              />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={createRecord.isPending}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50"
                data-testid="submit-dns-record"
              >
                {createRecord.isPending && <Loader2 size={14} className="animate-spin" />}
                Add
              </button>
            </div>
          </div>

          {(fields.priority || fields.srvFields) && (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-5">
              {fields.priority && (
                <div>
                  <label htmlFor="dns-priority" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Priority</label>
                  <input id="dns-priority" type="number" min={0} max={65535} className={INPUT_CLASS} placeholder="10" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} required data-testid="dns-priority-input" />
                </div>
              )}
              {fields.srvFields && (
                <>
                  <div>
                    <label htmlFor="dns-weight" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Weight</label>
                    <input id="dns-weight" type="number" min={0} max={65535} className={INPUT_CLASS} placeholder="5" value={form.weight} onChange={(e) => setForm({ ...form, weight: e.target.value })} required data-testid="dns-weight-input" />
                  </div>
                  <div>
                    <label htmlFor="dns-port" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Port</label>
                    <input id="dns-port" type="number" min={0} max={65535} className={INPUT_CLASS} placeholder="5060" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} required data-testid="dns-port-input" />
                  </div>
                </>
              )}
            </div>
          )}

          {fields.valueHint && (
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400" data-testid="dns-value-hint">{fields.valueHint}</p>
          )}
          {createRecord.error && (
            <div className="mt-3 flex items-center gap-2 text-sm text-red-600 dark:text-red-400" data-testid="dns-create-error">
              <AlertCircle size={14} />
              {createRecord.error instanceof Error ? createRecord.error.message : 'Failed to create record'}
            </div>
          )}
        </form>
      )}

      {isLoading && (
        <div className="flex items-center justify-center py-8">
          <Loader2 size={20} className="animate-spin text-brand-500" />
        </div>
      )}

      {isError && (
        <div className="px-5 py-6 text-center text-sm text-red-500 dark:text-red-400" data-testid="dns-records-error">
          Failed to load DNS records.
        </div>
      )}

      {!isLoading && !isError && (
        <table className="w-full" data-testid="dns-records-table">
          <thead>
            <tr className="border-b border-gray-100 dark:border-gray-700 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
              <SortableHeader label="Type" sortKey="recordType" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
              <SortableHeader label="Name" sortKey="recordName" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
              <SortableHeader label="Value" sortKey="recordValue" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
              <SortableHeader label="TTL" sortKey="ttl" currentKey={sortKey} direction={sortDirection} onSort={onSort} />
              <th className="px-5 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
            {sortedRecords.map((record) => (
              <tr key={record.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                <td className="px-5 py-3 text-sm">
                  <span className="rounded bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">
                    {record.recordType}
                  </span>
                </td>
                <td className="px-5 py-3 text-sm text-gray-900 dark:text-gray-100">{record.recordName ?? '@'}</td>
                <td className="px-5 py-3 text-sm font-mono text-gray-600 dark:text-gray-400 max-w-xs truncate">{record.recordValue}</td>
                <td className="px-5 py-3 text-sm text-gray-500 dark:text-gray-400">{record.ttl}</td>
                <td className="px-5 py-3 text-right">
                  {deleteConfirmId === record.id ? (
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleDelete(record.id)}
                        disabled={deleteRecord.isPending}
                        className="rounded-md bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                        data-testid={`confirm-delete-dns-${record.id}`}
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteConfirmId(null)}
                        className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setDeleteConfirmId(record.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-red-200 dark:border-red-800 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
                      data-testid={`delete-dns-${record.id}`}
                    >
                      <Trash2 size={12} />
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {records.length === 0 && (
              <tr>
                <td colSpan={5} className="px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400">
                  No DNS records. Click "Add Record" to create one.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ─── SSL/TLS Tab ──────────────────────────────────────────────────────────────

const TEXTAREA_CLASS =
  'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm font-mono text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-700 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

function SslTlsTab({ tenantId, domainId, sslAutoRenew, domainName }: {
  readonly tenantId: string;
  readonly domainId: string;
  readonly domainName: string;
  readonly sslAutoRenew: number;
}) {
  const { data: certData, isLoading, isError, error } = useSslCert(tenantId, domainId);
  const uploadCert = useUploadSslCert(tenantId, domainId);
  const deleteCert = useDeleteSslCert(tenantId, domainId);

  const [showUploadForm, setShowUploadForm] = useState(false);
  const [certificate, setCertificate] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [caBundle, setCaBundle] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState(false);

  const cert = certData?.data ?? null;
  const hasCustomCert = Boolean(cert);
  const isAutoTls = sslAutoRenew === 1;

  const tlsMode = hasCustomCert ? 'custom' : isAutoTls ? 'auto' : 'none';

  const handleUpload = async (e: FormEvent) => {
    e.preventDefault();
    if (!certificate.trim() || !privateKey.trim()) return;
    try {
      await uploadCert.mutateAsync({
        certificate: certificate.trim(),
        private_key: privateKey.trim(),
        ca_bundle: caBundle.trim() || undefined,
      });
      setCertificate('');
      setPrivateKey('');
      setCaBundle('');
      setShowUploadForm(false);
    } catch {
      // error shown via uploadCert.error
    }
  };

  const handleDelete = async () => {
    try {
      await deleteCert.mutateAsync();
      setDeleteConfirm(false);
    } catch {
      // error shown via deleteCert.error
    }
  };

  return (
    <div className="space-y-6" data-testid="ssl-tls-tab">
      {/* TLS Mode Indicator */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        <div className="border-b border-gray-100 dark:border-gray-700 px-5 py-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">TLS Mode</h2>
        </div>
        <div className="px-5 py-4">
          <div className="flex items-center gap-3">
            <span className={clsx(
              'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium',
              tlsMode === 'auto' && 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300',
              tlsMode === 'custom' && 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300',
              tlsMode === 'none' && 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300',
            )} data-testid="tls-mode-badge">
              <ShieldCheck size={14} />
              {tlsMode === 'auto' && 'Automatic (Let\'s Encrypt)'}
              {tlsMode === 'custom' && 'Custom Certificate'}
              {tlsMode === 'none' && 'No TLS'}
            </span>
          </div>
          <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
            {tlsMode === 'auto' && 'TLS certificates are automatically provisioned and renewed via Let\'s Encrypt. Upload a custom certificate to override.'}
            {tlsMode === 'custom' && 'A custom TLS certificate has been uploaded. Delete it to revert to automatic provisioning.'}
            {tlsMode === 'none' && 'TLS is not configured for this domain. Enable auto-TLS or upload a custom certificate.'}
          </p>
        </div>
      </div>

      {/* Managed (automatic) certificates — cert-manager's own view,
          including the failures the old Secret-presence check could not
          see. The card below is about an operator-supplied cert. */}
      <ManagedCertificateCard tenantId={tenantId} domainId={domainId} canManage />

      {/* Current Certificate Status */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        <div className="flex flex-wrap items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-4 gap-2">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Certificate Status</h2>
          {!hasCustomCert && (
            <button
              type="button"
              onClick={() => setShowUploadForm((p) => !p)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-3 py-2 text-sm font-medium text-white hover:bg-brand-600"
              data-testid="upload-cert-toggle"
            >
              {showUploadForm ? <X size={14} /> : <Upload size={14} />}
              {showUploadForm ? 'Cancel' : 'Upload Certificate'}
            </button>
          )}
        </div>

        {isLoading && (
          <div className="flex items-center justify-center py-8">
            <Loader2 size={20} className="animate-spin text-brand-500" />
          </div>
        )}

        {isError && !(error instanceof Error && 'status' in error && (error as { status: number }).status === 404) && (
          <div className="px-5 py-6 text-center text-sm text-red-500 dark:text-red-400" data-testid="ssl-cert-error">
            Failed to load certificate status.
          </div>
        )}

        {!isLoading && hasCustomCert && cert && (
          <div className="px-5 py-4 space-y-3" data-testid="ssl-cert-details">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <dt className="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Subject</dt>
                <dd className="mt-1 text-sm text-gray-900 dark:text-gray-100 font-mono">{cert.subject ?? 'N/A'}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Issuer</dt>
                <dd className="mt-1 text-sm text-gray-900 dark:text-gray-100 font-mono">{cert.issuer ?? 'N/A'}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Expires</dt>
                <dd className="mt-1 text-sm text-gray-900 dark:text-gray-100">
                  {cert.expiresAt ? new Date(cert.expiresAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : 'N/A'}
                  {cert.expiresAt && new Date(cert.expiresAt) < new Date() && (
                    <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-red-50 dark:bg-red-900/20 px-2 py-0.5 text-xs font-medium text-red-700 dark:text-red-300">
                      <AlertCircle size={10} />
                      Expired
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Uploaded</dt>
                <dd className="mt-1 text-sm text-gray-900 dark:text-gray-100">
                  {new Date(cert.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}
                </dd>
              </div>
            </div>

            <div className="flex items-center gap-2 border-t border-gray-100 dark:border-gray-700 pt-4">
              <button
                type="button"
                onClick={() => setShowUploadForm((p) => !p)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-brand-300 dark:border-brand-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-brand-600 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/30"
                data-testid="replace-cert-button"
              >
                <Upload size={14} />
                Replace Certificate
              </button>
              {deleteConfirm ? (
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleDelete}
                    disabled={deleteCert.isPending}
                    className="rounded-lg bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    data-testid="confirm-delete-cert"
                  >
                    {deleteCert.isPending ? <Loader2 size={14} className="inline animate-spin" /> : 'Confirm Delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteConfirm(false)}
                    className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setDeleteConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 dark:border-red-800 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
                  data-testid="delete-cert-button"
                >
                  <Trash2 size={14} />
                  Delete Certificate
                </button>
              )}
            </div>

            {deleteCert.error && (
              <ErrorPanel
                error={extractOperatorError(deleteCert.error)}
                severity="error"
                compact
                testId="delete-cert-error"
              />
            )}
          </div>
        )}

        {!isLoading && !hasCustomCert && !isError && !showUploadForm && (
          <div className="px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="no-custom-cert">
            {isAutoTls
              ? 'Using automatic TLS via Let\'s Encrypt. Upload a custom certificate to override.'
              : 'No TLS certificate configured. Upload a custom certificate to enable HTTPS.'}
          </div>
        )}

        {/* Upload Form */}
        {showUploadForm && (
          <form onSubmit={handleUpload} className="border-t border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-5 space-y-4" data-testid="ssl-upload-form">
            <div>
              <label htmlFor="ssl-certificate" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                PEM Certificate *
              </label>
              <textarea
                id="ssl-certificate"
                rows={6}
                value={certificate}
                onChange={(e) => setCertificate(e.target.value)}
                placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"
                className={TEXTAREA_CLASS}
                required
                data-testid="ssl-cert-input"
              />
            </div>
            <div>
              <label htmlFor="ssl-private-key" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Private Key *
              </label>
              <textarea
                id="ssl-private-key"
                rows={6}
                value={privateKey}
                onChange={(e) => setPrivateKey(e.target.value)}
                placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----"
                className={TEXTAREA_CLASS}
                required
                data-testid="ssl-key-input"
              />
            </div>
            <div>
              <label htmlFor="ssl-ca-bundle" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                CA Bundle <span className="text-gray-500 dark:text-gray-400">(optional)</span>
              </label>
              <textarea
                id="ssl-ca-bundle"
                rows={4}
                value={caBundle}
                onChange={(e) => setCaBundle(e.target.value)}
                placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"
                className={TEXTAREA_CLASS}
                data-testid="ssl-ca-input"
              />
            </div>
            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={uploadCert.isPending || !certificate.trim() || !privateKey.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50"
                data-testid="submit-cert-upload"
              >
                {uploadCert.isPending ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                Upload Certificate
              </button>
              <button
                type="button"
                onClick={() => { setShowUploadForm(false); setCertificate(''); setPrivateKey(''); setCaBundle(''); }}
                className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-2 text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50"
              >
                Cancel
              </button>
            </div>
            {uploadCert.error && (
              <ErrorPanel
                error={extractOperatorError(uploadCert.error)}
                severity="error"
                compact
                testId="upload-cert-error"
              />
            )}
          </form>
        )}
      </div>

      <CertDownloadCard tenantId={tenantId} domainId={domainId} domainName={domainName} />
    </div>
  );
}

import { useState, type FormEvent } from 'react';
import ConfirmToken from '@insula/ui-shared/components/ui/ConfirmToken';
import { dnsRecordFieldsFor } from '@insula/api-contracts';
import type { DnsRecordDiffEntry } from '@insula/api-contracts';
import ManagedCertificateCard from '@/components/ManagedCertificateCard';
import { HostnameLink } from '@insula/ui-shared/components/HostnameLink';
import { useCanManage } from '@/hooks/use-can-manage';
import { useParams, Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Loader2, AlertCircle, Plus, Trash2, Globe, X,
  CheckCircle, Network, Pencil, Check, RefreshCw, Lock,
  ArrowLeftRight, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, Upload, ShieldCheck, FolderOpen,
  Search, HelpCircle,
} from 'lucide-react';
import { MultihostRootsHelpModal, ClearDocumentRootConfirm } from '@/components/MultihostRootsHelp';
import { VerificationChecksTable } from '@insula/ui-shared/components/VerificationChecksTable';
import clsx from 'clsx';
import { useTenantContext } from '@/hooks/use-tenant-context';
import { useDomains, useVerifyDomain, useDeleteDomain, useDnsProviderGroups, useMigrateDomainDns, useDomainDeletePreview, useIngressBaseDomain, useRefreshRouteDns } from '@/hooks/use-domains';
import { useIngressRoutes, useCreateIngressRoute, useUpdateIngressRoute, useDeleteIngressRoute } from '@insula/ui-shared/hooks/use-ingress-routes';
import { useEmailDomains } from '@/hooks/use-email';
import { useDeployments } from '@/hooks/use-deployments';
import { usePrivateWorkers } from '@/hooks/use-private-workers';
import { useCustomDeployments } from '@/hooks/use-custom-deployments';
import { useCatalog } from '@/hooks/use-catalog';
import {
  useDnsRecords, useCreateDnsRecord, useUpdateDnsRecord, useDeleteDnsRecord,
  useDnsRecordDiff, usePullDnsRecord, usePushDnsRecord,
  useRemoveLocalDnsRecord, useRemoveRemoteDnsRecord,
} from '@/hooks/use-dns-records';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { useSslCert, useUploadSslCert, useDeleteSslCert } from '@insula/ui-shared/hooks/use-ssl-certs';
import CertDownloadSection from '@/components/CertDownloadSection';
import ErrorPanel from '@insula/ui-shared/components/ErrorPanel';
import RouteOperationStatus, { type RouteOperation, type RouteRemovalResult } from '@insula/ui-shared/components/routes/RouteOperationStatus';
import RouteActiveToggle from '@/components/routes/RouteActiveToggle';
import { extractOperatorError } from '@insula/ui-shared/lib/extract-operator-error';
import FolderPickerDialog from '@/components/FolderPickerDialog';

/**
 * Alphabetical by name, case-insensitive.
 *
 * The deployment pickers rendered in whatever order the API returned, which is
 * creation order — so a tenant with a dozen apps had to hunt for the one they
 * wanted. localeCompare with base sensitivity keeps 'Api' and 'api' adjacent
 * rather than splitting on case.
 */
function sortByName<T extends { readonly name: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}


const INPUT_CLASS =
  'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500';

type Tab = 'routing' | 'dns' | 'ssl';

export default function DomainDetail() {
  const { domainId } = useParams<{ domainId: string }>();
  const { tenantId } = useTenantContext();
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<Tab>('routing');
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showMigrateModal, setShowMigrateModal] = useState(false);
  const [showVerifyModal, setShowVerifyModal] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const verifyDomain = useVerifyDomain(tenantId ?? undefined);
  const refreshRouteDns = useRefreshRouteDns(tenantId ?? undefined);
  const deleteDomain = useDeleteDomain(tenantId ?? undefined);
  const migrateDns = useMigrateDomainDns(tenantId ?? undefined);
  const { data: groupsData } = useDnsProviderGroups();
  const groups = groupsData?.data ?? [];
  // Round-3: load the cascade preview only when the modal is open so
  // the dashboard doesn't eagerly fetch it for every domain row.
  const deletePreview = useDomainDeletePreview(
    tenantId ?? undefined,
    domainId,
    showDeleteModal,
  );

  const { data: domainsData, isLoading } = useDomains(tenantId ?? undefined);
  const domain = domainsData?.data?.find((d) => d.id === domainId);

  // Auto-verify dropped: cron re-verifies every 24h; page-mount auto-fire caused
  // duplicate DNS calls and delayed page render on every visit.

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20" data-testid="domain-detail-loading">
        <Loader2 size={24} className="animate-spin text-blue-600" />
      </div>
    );
  }

  if (!domain) {
    return (
      <div className="py-20 text-center text-gray-500 dark:text-gray-400" data-testid="domain-not-found">
        <p>Domain not found.</p>
        <Link to="/domains" className="mt-2 text-blue-600 hover:underline">Back to Domains</Link>
      </div>
    );
  }

  const tabs: { key: Tab; label: string; icon: React.ReactNode }[] = [
    { key: 'routing', label: 'Ingress Routes', icon: <Network size={14} /> },
    // DNS Records are shown in every mode — even in CNAME mode the records
    // (the CNAME target the tenant points at, plus any apex / MX / TXT they
    // manage) are useful to view, so the tab is always available.
    { key: 'dns', label: 'DNS Records', icon: <Globe size={14} /> },
    { key: 'ssl', label: 'SSL/TLS', icon: <ShieldCheck size={14} /> },
  ];


  return (
    <div className="space-y-6" data-testid="domain-detail-page">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Link
          to="/domains"
          className="inline-flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
          data-testid="back-to-domains"
        >
          <ArrowLeft size={16} />
          Domains
        </Link>
        <span className="text-gray-500 dark:text-gray-400">/</span>
        <h1 className="min-w-0 break-all text-xl font-bold text-gray-900 dark:text-gray-100" data-testid="domain-name-heading">
          <HostnameLink host={domain.domainName} />
        </h1>
        {/* Verification status badge */}
        {domain.status === 'verified' && (
          <span className="inline-flex items-center gap-1 rounded-full bg-green-100 dark:bg-green-900/30 px-2.5 py-0.5 text-xs font-medium text-green-700 dark:text-green-300" data-testid="domain-verified-badge">
            <CheckCircle2 size={12} />
            Verified
          </span>
        )}
        {(domain.status === 'unverified' || domain.status === 'pending') && (
          <span className="inline-flex items-center gap-1 rounded-full bg-yellow-100 dark:bg-yellow-900/30 px-2.5 py-0.5 text-xs font-medium text-yellow-700 dark:text-yellow-300" data-testid="domain-unverified-badge">
            <AlertCircle size={12} />
            Unverified
          </span>
        )}
        <span
          className={clsx(
            'inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium',
            domain.dnsMode === 'primary' ? 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300' :
            domain.dnsMode === 'cname' ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300' :
            'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300',
          )}
          data-testid="domain-dns-mode-badge"
        >
          {domain.dnsMode === 'primary' ? 'Primary DNS' : domain.dnsMode === 'cname' ? 'CNAME Mode' : 'Secondary'}
        </span>
        {(() => {
          const dnsGroupId = (domain as Record<string, unknown>).dnsGroupId as string | null | undefined;
          const groupName = dnsGroupId ? groups.find((g) => g.id === dnsGroupId)?.name : null;
          return (
            <span className="rounded-full bg-indigo-50 dark:bg-indigo-900/20 px-2.5 py-0.5 text-xs font-medium text-indigo-600 dark:text-indigo-400" data-testid="domain-dns-group-badge">
              {groupName ?? 'Default DNS Group'}
            </span>
          );
        })()}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {groups.length > 1 && (
            <button
              type="button"
              onClick={() => setShowMigrateModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/30"
              data-testid="migrate-dns-button"
            >
              <RefreshCw size={14} />
              Migrate DNS
            </button>
          )}
          {/* Primary mode only: in cname/secondary mode the platform does not
              control the zone, so there is nothing to refresh. */}
          {domain.dnsMode === 'primary' && (
            <button
              type="button"
              onClick={() => refreshRouteDns.mutate(domainId!)}
              disabled={refreshRouteDns.isPending}
              title="Re-create this domain's ingress DNS records from the current set of ingress-enabled nodes. Use after adding or removing a node."
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
              data-testid="refresh-route-dns-button"
            >
              {refreshRouteDns.isPending ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Refresh Route DNS
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setShowVerifyModal(true);
              verifyDomain.mutate(domainId!);
            }}
            disabled={verifyDomain.isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-300 dark:border-blue-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 disabled:opacity-50"
            data-testid="verify-dns-button"
          >
            {verifyDomain.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
            Verify Now
          </button>
          <button
            type="button"
            onClick={() => setShowDeleteModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30"
            data-testid="delete-domain-button"
          >
            <Trash2 size={14} />
            Delete Domain
          </button>
        </div>
      </div>
      {/* Verify DNS Modal */}
      {showVerifyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" data-testid="verify-dns-modal">
          <div className="w-full max-w-lg rounded-xl bg-white dark:bg-gray-800 p-6 shadow-xl">
            <div className="flex items-start justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                DNS Verification
              </h2>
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
                <Loader2 size={16} className="animate-spin text-blue-500" />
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
                    {domain.dnsMode === 'cname' && (
                      <>
                        Update your A/AAAA or CNAME record at your DNS provider so{' '}
                        <span className="font-medium">{domain.domainName}</span> resolves to one of our cluster IPs.
                        After updating, click <span className="font-medium">Verify Now</span> to recheck.
                        DNS changes can take up to 24 hours to propagate.
                      </>
                    )}
                    {domain.dnsMode === 'primary' && (
                      <>
                        Set your domain's nameservers to our platform nameservers at your registrar.
                        After updating, click <span className="font-medium">Verify Now</span> to recheck.
                        Nameserver changes can take up to 48 hours to propagate.
                      </>
                    )}
                    {domain.dnsMode === 'secondary' && (
                      <>
                        Ensure your primary DNS server is configured to allow AXFR zone transfers to this platform.
                        After updating, click <span className="font-medium">Verify Now</span> to recheck.
                      </>
                    )}
                  </div>
                  {(() => {
                    const rawDomain = domain as Record<string, unknown>;
                    const cacheAt = rawDomain.verificationCacheAt ? new Date(rawDomain.verificationCacheAt as string) : null;
                    return cacheAt ? (
                      <div className="text-xs text-gray-500 dark:text-gray-400">
                        Last checked: {cacheAt.toLocaleString()}
                      </div>
                    ) : null;
                  })()}
                </div>
              )
            )}

            {verifyDomain.isError && (
              <div className="mt-4 flex items-center gap-2 text-sm text-red-700 dark:text-red-300" data-testid="verify-modal-error">
                <AlertCircle size={16} className="shrink-0" />
                {verifyDomain.error instanceof Error ? verifyDomain.error.message : 'Verification request failed.'}
              </div>
            )}

            {(() => {
              const isVerified = verifyDomain.isSuccess && verifyDomain.data?.data?.verified === true;
              const isFailed = (verifyDomain.isSuccess && !verifyDomain.data?.data?.verified) || verifyDomain.isError;
              return (
                <div className="mt-5 flex justify-end gap-2">
                  {isFailed && (
                    <button
                      type="button"
                      onClick={() => { verifyDomain.reset(); verifyDomain.mutate(domainId!); }}
                      disabled={verifyDomain.isPending}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-blue-300 dark:border-blue-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 disabled:opacity-50"
                      data-testid="verify-modal-retry"
                    >
                      <CheckCircle size={14} />
                      Verify Again
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { setShowVerifyModal(false); verifyDomain.reset(); }}
                    className={isVerified
                      ? 'inline-flex items-center gap-1.5 rounded-lg bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700'
                      : 'inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                    }
                    data-testid="verify-modal-close-btn"
                  >
                    Close
                  </button>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {showDeleteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" data-testid="delete-domain-modal">
          <div className="w-full max-w-xl rounded-xl bg-white dark:bg-gray-800 p-6 shadow-xl max-h-[90vh] overflow-y-auto">
            <h2 className="text-lg font-semibold text-red-600 dark:text-red-400">Delete Domain</h2>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
              This will permanently delete the following resources. This action cannot be undone.
            </p>

            {/*
              Round-3: dynamic cascade preview. The modal fetches the exact
              list of resources that will be removed via
              GET /api/v1/tenants/:cid/domains/:did/delete-preview so tenants
              can see every DNS record, mailbox, alias, ingress route, and
              webmail Ingress by name BEFORE they confirm.
            */}
            <div className="mt-4 rounded-lg border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-900/20 p-4" data-testid="delete-preview-list">
              {deletePreview.isLoading && (
                <div className="flex items-center gap-2 text-sm text-amber-700 dark:text-amber-300">
                  <Loader2 size={14} className="animate-spin" />
                  Loading cascade list…
                </div>
              )}
              {deletePreview.isError && (
                <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400">
                  <AlertCircle size={14} />
                  Failed to load cascade preview — delete anyway at your own risk.
                </div>
              )}
              {deletePreview.data?.data && (
                <div className="space-y-3 text-sm">
                  <div className="font-medium text-amber-800 dark:text-amber-200">
                    Cascade summary for {deletePreview.data.data.domainName}
                  </div>

                  {deletePreview.data.data.dnsRecords.length > 0 && (
                    <div data-testid="delete-preview-dns">
                      <div className="font-medium text-gray-700 dark:text-gray-300">
                        {deletePreview.data.data.dnsRecords.length} DNS record(s):
                      </div>
                      <ul className="ml-4 mt-1 list-disc text-xs text-gray-600 dark:text-gray-400">
                        {deletePreview.data.data.dnsRecords.slice(0, 20).map((r) => (
                          <li key={r.id}>
                            {r.type} {r.name ?? '(apex)'}
                          </li>
                        ))}
                        {deletePreview.data.data.dnsRecords.length > 20 && (
                          <li className="italic">
                            …and {deletePreview.data.data.dnsRecords.length - 20} more
                          </li>
                        )}
                      </ul>
                    </div>
                  )}

                  {deletePreview.data.data.emailDomain && (
                    <div data-testid="delete-preview-email">
                      <div className="font-medium text-gray-700 dark:text-gray-300">
                        Email hosting (DKIM keys + configuration)
                      </div>
                      {deletePreview.data.data.emailDomain.mailboxes.length > 0 && (
                        <ul className="ml-4 mt-1 list-disc text-xs text-gray-600 dark:text-gray-400">
                          <li className="font-medium">
                            {deletePreview.data.data.emailDomain.mailboxes.length} mailbox(es):
                          </li>
                          {deletePreview.data.data.emailDomain.mailboxes.slice(0, 10).map((m) => (
                            <li key={m.id} className="ml-4">{m.fullAddress}</li>
                          ))}
                          {deletePreview.data.data.emailDomain.mailboxes.length > 10 && (
                            <li className="ml-4 italic">
                              …and {deletePreview.data.data.emailDomain.mailboxes.length - 10} more
                            </li>
                          )}
                        </ul>
                      )}
                      {deletePreview.data.data.emailDomain.aliases.length > 0 && (
                        <ul className="ml-4 mt-1 list-disc text-xs text-gray-600 dark:text-gray-400">
                          <li className="font-medium">
                            {deletePreview.data.data.emailDomain.aliases.length} alias(es):
                          </li>
                          {deletePreview.data.data.emailDomain.aliases.slice(0, 10).map((a) => (
                            <li key={a.id} className="ml-4">{a.sourceAddress}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {deletePreview.data.data.ingressRoutes.length > 0 && (
                    <div data-testid="delete-preview-routes">
                      <div className="font-medium text-gray-700 dark:text-gray-300">
                        {deletePreview.data.data.ingressRoutes.length} ingress route(s):
                      </div>
                      <ul className="ml-4 mt-1 list-disc text-xs text-gray-600 dark:text-gray-400">
                        {deletePreview.data.data.ingressRoutes.slice(0, 10).map((r) => (
                          <li key={r.id}>{r.hostname}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {deletePreview.data.data.webmailIngressHostname && (
                    <div data-testid="delete-preview-webmail">
                      <div className="font-medium text-gray-700 dark:text-gray-300">
                        Webmail site:
                      </div>
                      <ul className="ml-4 mt-1 list-disc text-xs text-gray-600 dark:text-gray-400">
                        <li>{deletePreview.data.data.webmailIngressHostname}</li>
                      </ul>
                    </div>
                  )}

                  <div className="border-t border-amber-200 dark:border-amber-900/50 pt-2 text-xs text-amber-700 dark:text-amber-300">
                    The DNS zone will also be removed from the authoritative DNS
                    provider(s) and the TLS certificate will be deleted from the
                    cluster.
                  </div>
                </div>
              )}
            </div>

            <div className="mt-4">
              <label htmlFor="delete-confirm-input" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                Type <ConfirmToken value={domain.domainName} className="font-bold text-gray-900 dark:text-gray-100" /> to confirm
              </label>
              <input
                id="delete-confirm-input"
                type="text"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                placeholder={domain.domainName}
                className={INPUT_CLASS + ' mt-1'}
                data-testid="delete-confirm-input"
              />
            </div>
            {deleteDomain.isError && (
              <div className="mt-3 flex items-center gap-2 text-sm text-red-600 dark:text-red-400">
                <AlertCircle size={14} />
                {deleteDomain.error instanceof Error ? deleteDomain.error.message : 'Failed to delete domain'}
              </div>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setShowDeleteModal(false); setDeleteConfirmText(''); }}
                className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600"
                data-testid="delete-cancel-button"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  deleteDomain.mutate(domainId!, {
                    onSuccess: () => {
                      setShowDeleteModal(false);
                      setDeleteConfirmText('');
                      navigate('/domains');
                    },
                  });
                }}
                disabled={deleteConfirmText !== domain.domainName || deleteDomain.isPending}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                data-testid="delete-confirm-button"
              >
                {deleteDomain.isPending && <Loader2 size={14} className="animate-spin" />}
                Delete Domain
              </button>
            </div>
          </div>
        </div>
      )}

      {showMigrateModal && (
        <MigrateDnsModal
          domainId={domainId!}
          currentGroupId={(domain as Record<string, unknown>).dnsGroupId as string | null | undefined}
          groups={groups}
          migrateDns={migrateDns}
          onClose={() => setShowMigrateModal(false)}
        />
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
                ? 'border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200',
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
      {activeTab === 'dns' && <DnsTab tenantId={tenantId!} domainId={domainId!} />}
      {activeTab === 'ssl' && <SslTlsTab tenantId={tenantId!} domainId={domainId!} sslAutoRenew={domain.sslAutoRenew} domainName={domain.domainName} />}
    </div>
  );
}

// ─── Migrate DNS Modal ────────────────────────────────────────────────────────

function MigrateDnsModal({ domainId, currentGroupId, groups, migrateDns, onClose }: {
  readonly domainId: string;
  readonly currentGroupId: string | null | undefined;
  readonly groups: readonly import('@/hooks/use-domains').DnsProviderGroup[];
  readonly migrateDns: ReturnType<typeof useMigrateDomainDns>;
  readonly onClose: () => void;
}) {
  const [targetGroupId, setTargetGroupId] = useState('');

  const availableGroups = groups.filter((g) => g.id !== currentGroupId);
  const currentGroup = currentGroupId ? groups.find((g) => g.id === currentGroupId) : null;

  const handleMigrate = () => {
    if (!targetGroupId) return;
    migrateDns.mutate(
      { domainId, target_group_id: targetGroupId },
      { onSuccess: () => onClose() },
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" data-testid="migrate-dns-modal">
      <div className="mx-4 w-full max-w-md rounded-xl bg-white dark:bg-gray-800 p-6 shadow-xl">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Migrate DNS</h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
          Move this domain from <span className="font-medium text-gray-900 dark:text-gray-100">{currentGroup?.name ?? 'Default Group'}</span> to a different DNS provider group. All DNS records will be synced to the new group.
        </p>
        <div className="mt-4">
          <label htmlFor="target-group-select" className="block text-sm font-medium text-gray-700 dark:text-gray-300">Target Group</label>
          <select
            id="target-group-select"
            value={targetGroupId}
            onChange={(e) => setTargetGroupId(e.target.value)}
            className="mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            data-testid="migrate-target-group-select"
          >
            <option value="">Select a group...</option>
            {availableGroups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}{g.isDefault ? ' (default)' : ''}</option>
            ))}
          </select>
        </div>
        {migrateDns.isError && (
          <div className="mt-3 flex items-center gap-2 text-sm text-red-600 dark:text-red-400">
            <AlertCircle size={14} />
            {migrateDns.error instanceof Error ? migrateDns.error.message : 'Migration failed'}
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600"
            data-testid="migrate-cancel-button"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleMigrate}
            disabled={!targetGroupId || migrateDns.isPending}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            data-testid="migrate-confirm-button"
          >
            {migrateDns.isPending && <Loader2 size={14} className="animate-spin" />}
            Migrate
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Managed Webmail Row (read-only) ────────────────────────────────────────
//
// surfaces the platform-managed `webmail.<domain>` Ingress
// on the Routing tab as a non-editable row. Only renders when the
// matching email_domains row has `webmailEnabled === 1`. The route
// itself is created by toggling per-domain webmail on the Email tab —
// editing it from this page would be confusing (it isn't a
// user-configurable ingress route).

interface ManagedWebmailRowProps {
  readonly tenantId: string;
  readonly domainId: string;
}

function ManagedWebmailRow({ tenantId, domainId }: ManagedWebmailRowProps) {
  const { data: emailDomainsData } = useEmailDomains(tenantId);
  const ed = emailDomainsData?.data?.find((row) => row.domainId === domainId);

  if (!ed || ed.webmailEnabled !== 1) {
    return null;
  }

  const hostname = `webmail.${ed.domainName}`;
  const status = ed.webmailStatus ?? 'pending';
  const statusBadge = (() => {
    switch (status) {
      case 'ready':
        return {
          label: 'Ready',
          cls: 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300',
          icon: <CheckCircle size={12} />,
        };
      case 'ready_no_tls':
        return {
          label: 'Ready (no TLS yet)',
          cls: 'bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300',
          icon: <AlertCircle size={12} />,
        };
      case 'failed':
        return {
          label: 'Failed',
          cls: 'bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300',
          icon: <AlertCircle size={12} />,
        };
      case 'pending':
      default:
        return {
          label: 'Provisioning…',
          cls: 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300',
          icon: <Loader2 size={12} className="animate-spin" />,
        };
    }
  })();

  return (
    <div
      className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50 px-4 py-3 opacity-90"
      data-testid="managed-webmail-row"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300">
            <Lock size={14} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-medium text-gray-700 dark:text-gray-200 truncate" data-testid="managed-webmail-hostname">
                {hostname}
              </span>
              <span className="inline-flex items-center rounded bg-gray-200 dark:bg-gray-700 px-1.5 py-0.5 text-xs text-gray-600 dark:text-gray-300">
                managed
              </span>
            </div>
            <div className="text-xs text-gray-500 dark:text-gray-400">
              Platform-managed webmail Ingress — toggle on the Email tab.
            </div>
          </div>
        </div>
        <span
          className={clsx(
            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap',
            statusBadge.cls,
          )}
          data-testid="managed-webmail-status"
          title={ed.webmailStatusMessage ?? statusBadge.label}
        >
          {statusBadge.icon}
          {statusBadge.label}
        </span>
      </div>
    </div>
  );
}

// ─── Routing Tab ─────────────────────────────────────────────────────────────

/** Route-target option values for a private worker: `pw:<id>` (deployment ids are bare). */
const WORKER_OPTION_PREFIX = 'pw:';

function RoutingTab({ tenantId, domainId, domainName, dnsMode }: {
  readonly tenantId: string;
  readonly domainId: string;
  readonly domainName: string;
  readonly dnsMode: string;
}) {
  const navigate = useNavigate();
  const { data: routesData, isLoading } = useIngressRoutes(tenantId, domainId);
  const { data: deploymentsData } = useDeployments(tenantId);
  const { data: customDeploymentsData } = useCustomDeployments(tenantId);
  // A private worker is a route target too (the API always took
  // private_worker_id); the selector used to list deployments only, so a
  // worker could not be put behind a domain from the panel at all.
  const { data: privateWorkersData } = usePrivateWorkers(tenantId);
  const routableWorkers = (privateWorkersData?.data?.items ?? []).filter((w) => w.status !== 'revoked');
  const { data: catalogData } = useCatalog();
  const { data: ingressBaseData } = useIngressBaseDomain();
  const ingressBaseDomain = ingressBaseData?.data?.ingressBaseDomain ?? '';
  const createRoute = useCreateIngressRoute(tenantId, domainId);
  const updateRoute = useUpdateIngressRoute(tenantId, domainId);
  // Its own mutation, so an inline target or folder edit started while a
  // switch is in flight cannot overwrite what the status line reports.
  const toggleRoute = useUpdateIngressRoute(tenantId, domainId);
  const deleteRoute = useDeleteIngressRoute(tenantId, domainId);

  const [subdomain, setSubdomain] = useState('');
  const [subdomainError, setSubdomainError] = useState<string | null>(null);
  const [showAddRoute, setShowAddRoute] = useState(false);
  // Round-4 Phase A: confirm-before-delete pattern for ingress routes.
  // Previously a single click deleted the route immediately, which
  // could drop live traffic. Now clicking the trash icon arms a
  // "Confirm" state and a second click performs the delete.
  const [deleteRouteConfirmId, setDeleteRouteConfirmId] = useState<string | null>(null);
  const [assigningRouteId, setAssigningRouteId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<RouteRemovalResult | null>(null);
  const [folderPickerRouteId, setFolderPickerRouteId] = useState<string | null>(null);
  /** Which of the two roots the open picker is choosing. */
  const [folderPickerField, setFolderPickerField] = useState<'app_root' | 'site_folder'>('app_root');
  /**
   * Where the pod mounts the tenant volume, straight from the catalog
   * manifest — the same value the renderer uses to build DocumentRoot and
   * open_basedir, so the paths shown here are the paths in the generated
   * config rather than a hard-coded guess that could drift from the image.
   */
  const multihostSitesRoot = (catalogEntryId?: string): string | null => {
    if (!catalogEntryId) return null;
    const entries = (Array.isArray(catalogData) ? catalogData : catalogData?.data) ?? [];
    const entry = entries.find(
      (e: { id?: string }) => e.id === catalogEntryId,
    ) as { multihost?: { sites_root?: string } | null } | undefined;
    return entry?.multihost?.sites_root ?? null;
  };
  const [folderError, setFolderError] = useState<unknown>(null);
  /** Route whose docroot/approot explainer is open. */
  const [rootsHelpRoute, setRootsHelpRoute] = useState<{
    hostname: string;
    appRoot: string | null;
    siteFolder: string | null;
    sitesRoot: string | null;
  } | null>(null);
  /** Route awaiting confirmation to have its document root cleared. */
  const [clearDocRootRoute, setClearDocRootRoute] = useState<{ id: string; hostname: string } | null>(null);
  /** Route being switched on or off, and why the last switch failed. */
  const [togglingRouteId, setTogglingRouteId] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<unknown>(null);

  const rawRoutes = routesData?.data ?? [];
  const [routeQuery, setRouteQuery] = useState('');
  const allDeployments = deploymentsData?.data ?? [];
  const customDeployments = customDeploymentsData?.data ?? [];
  const catalogEntries = catalogData?.data ?? [];

  // Only show deployments whose catalog entry has ingress-capable ports
  // (i.e. at least one component with a port marked ingress: true, or
  // the entry type is 'runtime'/'static'/'application' — database/service
  // types never serve HTTP traffic).
  const catalogMap = new Map(catalogEntries.map((e) => [e.id, e]));
  const deployments = sortByName(allDeployments.filter((d) => {
    if (d.source === 'custom') return false; // handled separately via customDeployments
    const entry = d.catalogEntryId ? catalogMap.get(d.catalogEntryId) : undefined;
    if (!entry) return true; // If catalog not loaded yet, show all to avoid hiding valid options
    // Check for explicit ingress ports in components
    const hasIngressPort = entry.components?.some((c) =>
      c.ports?.some((p) => p.ingress === true),
    ) ?? false;
    if (hasIngressPort) return true;
    // Fall back to type-based check: runtimes, statics, and applications serve HTTP
    return entry.type === 'runtime' || entry.type === 'static' || entry.type === 'application';
  }));

  // Custom deployments that have at least one ingressEligible port.
  const ingressableCustom = sortByName(customDeployments.filter((cd) => {
    const services = Object.values(cd.customSpec?.services ?? {});
    return services.some(svc => (svc.ports ?? []).some(p => p.ingressEligible && p.exposeAsService));
  }));

  // Decorate each route with the deployment NAME so both search and sort work
  // on what the operator actually sees. The route itself only carries an id,
  // and sorting a column of names by hidden uuid is indistinguishable from not
  // sorting at all.
  const deploymentNameById = new Map<string, string>([
    ...deployments.map((d) => [d.id, d.name] as const),
    ...ingressableCustom.map((cd) => [cd.id, cd.name] as const),
  ]);
  const workerNameById = new Map(routableWorkers.map((w) => [w.id, w.name] as const));
  const decoratedRoutes = rawRoutes.map((r) => ({
    ...r,
    deploymentName: r.privateWorkerId
      ? workerNameById.get(r.privateWorkerId) ?? ''
      : r.deploymentId ? deploymentNameById.get(r.deploymentId) ?? '' : '',
  }));

  const query = routeQuery.trim().toLowerCase();
  const filteredRoutes = query
    ? decoratedRoutes.filter((r) =>
        [r.hostname, (r as Record<string, unknown>).path as string | undefined, r.deploymentName]
          .some((v) => (v ?? '').toLowerCase().includes(query)))
    : decoratedRoutes;

  // Alphabetical by hostname by default — the order an operator scans in.
  const { sortedData: visibleRoutes, sortKey, sortDirection, onSort } = useSortable(filteredRoutes, 'hostname');
  const routes = decoratedRoutes;

  /**
   * Validate the subdomain part, which may be a wildcard.
   *
   * Wildcards are allowed at any depth (`*`, `*.shop`), matching what
   * the backend accepts — the shared validator in @insula/api-contracts
   * has the final say, this is just the immediate hint. `*` must be a
   * WHOLE leftmost label: `*x` is not a wildcard, it is a hostname with
   * an illegal character.
   */
  const validateSubdomain = (value: string): string | null => {
    if (!value) return null; // empty = apex, valid
    if (value.length > 63) return 'Max 63 characters';
    const labels = value.split('.');
    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i];
      if (label === '*') {
        if (i !== 0) return 'A wildcard must be the leftmost label (e.g. *.shop)';
        continue;
      }
      if (label.includes('*')) return "Use '*' as a whole label, e.g. *.shop";
      if (!label) return 'Empty label';
      if (/[^a-zA-Z0-9-]/.test(label)) return 'Only letters, numbers, and hyphens allowed';
      if (label.startsWith('-') || label.endsWith('-')) return 'Cannot start or end with a hyphen';
    }
    return null;
  };

  const handleSubdomainChange = (value: string) => {
    setSubdomain(value);
    setSubdomainError(validateSubdomain(value));
  };

  const handleAddRoute = (e: FormEvent) => {
    e.preventDefault();
    const error = validateSubdomain(subdomain);
    if (error) { setSubdomainError(error); return; }
    const hostname = subdomain ? `${subdomain}.${domainName}` : domainName;
    const fd = e.target as HTMLFormElement;
    const pathValue = (fd.elements.namedItem('path') as HTMLInputElement)?.value?.trim();
    // Send path only if non-empty; backend defaults to "/"
    const path = pathValue || undefined;
    setRemoval(null);
    createRoute.mutate({ hostname, path }, {
      onSuccess: () => { setSubdomain(''); setSubdomainError(null); setShowAddRoute(false); },
    });
  };

  const hostnameOf = (routeId: string | undefined) => routes.find((r) => r.id === routeId)?.hostname ?? 'the route';

  // What the server is working on right now. A removal waits on the DNS
  // server and can take most of a minute; without this nothing on the page
  // moved while it did.
  const pendingOnPage: RouteOperation | null =
    deleteRoute.isPending ? { kind: 'remove', hostname: hostnameOf(deleteRoute.variables) }
    : toggleRoute.isPending
      ? { kind: toggleRoute.variables?.enabled ? 'activate' : 'deactivate', hostname: hostnameOf(toggleRoute.variables?.routeId) }
    : updateRoute.isPending ? { kind: 'update', hostname: hostnameOf(updateRoute.variables?.routeId) }
    : null;

  const handleToggleActive = async (routeId: string, enabled: boolean) => {
    setTogglingRouteId(routeId);
    setToggleError(null);
    setRemoval(null);
    try {
      await toggleRoute.mutateAsync({ routeId, enabled });
    } catch (err) {
      setToggleError(err);
    } finally {
      setTogglingRouteId(null);
    }
  };

  const handleDeleteRoute = (routeId: string) => {
    const hostname = hostnameOf(routeId);
    setRemoval(null);
    deleteRoute.mutate(routeId, {
      onSuccess: (res) => setRemoval({ hostname, dnsWarning: res?.data?.dnsWarning ?? null }),
      onSettled: () => setDeleteRouteConfirmId(null),
    });
  };

  /**
   * Assign the folder a hostname serves.
   *
   * The picker browses the tenant's whole storage, and the file manager chroots
   * into the PVC — so its `/` IS the storage root and the leading slash is
   * stripped to get the root-relative form the API stores.
   */
  const handleAssignFolder = async (
    routeId: string,
    absolutePath: string | null,
    field: 'app_root' | 'site_folder' = 'site_folder',
  ) => {
    setAssigningRouteId(routeId);
    setFolderError(null);
    try {
      const folder = absolutePath ? absolutePath.replace(/^\/+/, '') : null;
      // Choosing an application root moves the document root with it, because
      // the document root must live inside the sandbox. Sending both in ONE
      // patch matters: the server validates the pair as it will be after the
      // write, so two sequential calls would fail on the intermediate state.
      const patch = field === 'app_root'
        ? { routeId, app_root: folder || null, site_folder: folder || null }
        : { routeId, site_folder: folder || null };
      await updateRoute.mutateAsync(patch);
      setFolderPickerRouteId(null);
    } catch (err) {
      // A rejected assignment used to be swallowed here: the dialog closed and
      // the row was unchanged, so a 400 was indistinguishable from success.
      // Keep the picker open so another folder can be chosen without
      // re-navigating, and say what the server refused.
      setFolderError(err);
    } finally {
      setAssigningRouteId(null);
    }
  };

  const handleAssignDeployment = async (routeId: string, value: string | null) => {
    setAssigningRouteId(routeId);
    try {
      if (!value) {
        await updateRoute.mutateAsync({ routeId, deployment_id: null, private_worker_id: null, service_port: null });
        return;
      }
      if (value.startsWith(WORKER_OPTION_PREFIX)) {
        // The route carries one target: picking a worker clears the deployment.
        await updateRoute.mutateAsync({
          routeId, private_worker_id: value.slice(WORKER_OPTION_PREFIX.length), deployment_id: null, service_port: null,
        });
        return;
      }
      // Value may be `deploymentId` (catalog) or `deploymentId:port` (custom multi-port).
      const [deploymentId, portStr] = value.split(':');
      const parsedPort = portStr ? parseInt(portStr, 10) : NaN;
      const service_port = Number.isFinite(parsedPort) ? parsedPort : null;
      await updateRoute.mutateAsync({ routeId, deployment_id: deploymentId, service_port });
    } finally {
      setAssigningRouteId(null);
    }
  };

  const isCname = dnsMode === 'cname';

  return (
    <div className="space-y-6" data-testid="routing-tab">
      <div className="rounded-lg bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 px-4 py-3 text-sm text-blue-800 dark:text-blue-300">
        {isCname ? (
          <p>Create ingress routes for your domain and assign it to workloads to expose your apps.</p>
        ) : dnsMode === 'primary' ? (
          <p>Create Ingress Routes to expose your apps to a domain name (FQDN) and allow public traffic flow.</p>
        ) : (
          <p>Add routes for hostnames that resolve to the platform. Assign each to a deployed workload.</p>
        )}
      </div>

      {/* 2026-05-18: read-only "Webmail" row surfaces the
          platform-managed `webmail.<domain>` Ingress when the tenant
          has opted into the per-domain webmail subdomain. Greyed out
          + not interactive — the route is created/destroyed by
          toggling Email → Settings → "Enable per-domain webmail",
          not by editing rows here. Provisioning status badge mirrors
          email_domains.webmail_status. */}
      <ManagedWebmailRow tenantId={tenantId} domainId={domainId} />

      {/* Browses the tenant's whole storage: any folder may serve a hostname,
          not only children of the deployment's own storage path. Creating
          folders is intentionally not offered here — a site folder should be
          one that already holds the site. */}
      {folderPickerRouteId && (() => {
        const r = routes.find((x) => x.id === folderPickerRouteId) as
          { siteFolder?: string | null; appRoot?: string | null } | undefined;
        const currentAppRoot = r?.appRoot ?? r?.siteFolder ?? null;
        const choosingAppRoot = folderPickerField === 'app_root';
        return (
          <FolderPickerDialog
            title={choosingAppRoot ? 'Choose the application root' : 'Choose the document root'}
            description={choosingAppRoot
              ? "The application's top folder. The site's PHP is sandboxed to it, so everything the app needs — including a data folder outside the web root — must live inside."
              : 'The folder actually served on the web. Restricted to the application root: an app cannot serve a folder it is not allowed to read.'}
            initialPath={choosingAppRoot ? '/' : `/${(r?.siteFolder ?? currentAppRoot ?? '').replace(/^\/+/, '')}`}
            confineTo={choosingAppRoot ? undefined : (currentAppRoot ?? undefined)}
            confirmLabel="Use this folder"
            allowCreate={false}
            isPending={assigningRouteId === folderPickerRouteId}
            onClose={() => { setFolderPickerRouteId(null); setFolderError(null); }}
            onConfirm={(path) => handleAssignFolder(folderPickerRouteId, path, folderPickerField)}
          />
        );
      })()}

      {rootsHelpRoute && (
        <MultihostRootsHelpModal
          hostname={rootsHelpRoute.hostname}
          appRoot={rootsHelpRoute.appRoot}
          siteFolder={rootsHelpRoute.siteFolder}
          sitesRoot={rootsHelpRoute.sitesRoot}
          onClose={() => setRootsHelpRoute(null)}
        />
      )}

      {clearDocRootRoute && (
        <ClearDocumentRootConfirm
          hostname={clearDocRootRoute.hostname}
          isPending={assigningRouteId === clearDocRootRoute.id}
          onCancel={() => setClearDocRootRoute(null)}
          onConfirm={() => {
            // Close first: handleAssignFolder surfaces failures through the
            // shared ErrorPanel below, which the open dialog would cover.
            const id = clearDocRootRoute.id;
            setClearDocRootRoute(null);
            void handleAssignFolder(id, null);
          }}
        />
      )}

      {folderError !== null && (
        <ErrorPanel
          error={extractOperatorError(folderError)}
          severity="error"
          compact
          testId="site-folder-error"
        />
      )}

      <RouteOperationStatus pending={pendingOnPage} removal={removal} />

      {toggleError !== null && (
        <ErrorPanel
          error={extractOperatorError(toggleError)}
          severity="error"
          compact
          testId="route-toggle-error"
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

      {isLoading ? (
        <div className="flex items-center gap-2 py-4">
          <Loader2 size={16} className="animate-spin text-blue-600" />
          <span className="text-sm text-gray-500 dark:text-gray-400">Loading routes...</span>
        </div>
      ) : routes.length === 0 ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400">
            No routes configured yet.
          </div>
          <div>
            <button
              type="button"
              onClick={() => { setSubdomainError(null); setShowAddRoute(true); }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
              data-testid="add-route-button"
            >
              <Plus size={14} />
              Add Ingress Route
            </button>
          </div>
        </div>
      ) : (() => {
        const showPathColumn = routes.some((r) => {
          const rPath = (r as Record<string, unknown>).path as string | undefined;
          return rPath && rPath !== '/';
        });
        return (
          <>
            {routes.length > 1 && (
              <div className="mb-3 relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500" />
                <input
                  type="search"
                  value={routeQuery}
                  onChange={(e) => setRouteQuery(e.target.value)}
                  placeholder="Search hostname, path or deployment…"
                  aria-label="Search ingress routes"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 pl-9 pr-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 focus:border-blue-500 focus:outline-none"
                  data-testid="routes-search"
                />
              </div>
            )}
            <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
              <table className="w-full text-sm" data-testid="routes-table">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    <SortableHeader label="Hostname" sortKey="hostname" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-4 py-3" />
                    {showPathColumn && (
                      <SortableHeader label="Path Prefix" sortKey="path" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-4 py-3" />
                    )}
                    {dnsMode !== 'primary' && <th className="px-4 py-3">CNAME Target</th>}
                    <SortableHeader label="Deployment" sortKey="deploymentName" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-4 py-3" />
                    <th className="px-4 py-3">TLS</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {visibleRoutes.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-6 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="routes-no-match">
                        No routes match “{routeQuery}”.
                      </td>
                    </tr>
                  )}
                  {visibleRoutes.map((route) => {
                    const removingThis = deleteRoute.isPending && deleteRoute.variables === route.id;
                    return (
                    <tr
                      key={route.id}
                      className={clsx('hover:bg-gray-50 dark:hover:bg-gray-800/50 cursor-pointer', removingThis && 'opacity-60')}
                      onClick={() => navigate(`/domains/${domainId}/routes/${route.id}`)}
                      data-testid={`route-row-${route.id}`}
                      aria-busy={removingThis || assigningRouteId === route.id}
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className={clsx(
                            'font-medium',
                            route.enabled ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400',
                          )}>{route.hostname}</span>
                          {route.isApex ? (
                            <span className="inline-flex rounded bg-amber-50 dark:bg-amber-900/20 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-300">apex</span>
                          ) : null}
                        </div>
                      </td>
                      {showPathColumn && (
                        <td className="px-4 py-3 font-mono text-xs text-gray-500 dark:text-gray-400">
                          {((route as Record<string, unknown>).path as string) || '/'}
                        </td>
                      )}
                      {dnsMode !== 'primary' && (
                        <td className="px-4 py-3 font-mono text-xs text-gray-500 dark:text-gray-400">
                          {/* Show the plain ingress base domain as the customer-facing CNAME target.
                              The slug-prefixed route.ingressCname is still used internally by the
                              K8s ingress reconciler — only the display label changes here. */}
                          {ingressBaseDomain || route.ingressCname}
                        </td>
                      )}
                      <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center gap-2">
                          <select
                            value={(() => {
                              if (route.privateWorkerId) return `${WORKER_OPTION_PREFIX}${route.privateWorkerId}`;
                              if (!route.deploymentId) return '';
                              const isCustom = ingressableCustom.some(cd => cd.id === route.deploymentId);
                              return isCustom && route.servicePort ? `${route.deploymentId}:${route.servicePort}` : route.deploymentId;
                            })()}
                            onChange={(e) => handleAssignDeployment(route.id, e.target.value || null)}
                            disabled={assigningRouteId !== null}
                            className="rounded-md border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-2 py-1 text-xs text-gray-900 dark:text-gray-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
                          >
                            <option value="">Not assigned</option>
                            {deployments.map((d) => (
                              <option key={d.id} value={d.id}>{d.name} ({d.status})</option>
                            ))}
                            {ingressableCustom.map((cd) => {
                              const services = Object.values(cd.customSpec?.services ?? {});
                              const allPorts = services.flatMap(svc =>
                                (svc.ports ?? []).filter(p => p.ingressEligible && p.exposeAsService),
                              );
                              if (allPorts.length === 1) {
                                return (
                                  <option key={cd.id} value={cd.id}>{cd.name} (custom, :{allPorts[0].containerPort})</option>
                                );
                              }
                              return allPorts.map(p => (
                                <option key={`${cd.id}:${p.containerPort}`} value={`${cd.id}:${p.containerPort}`}>
                                  {cd.name} (custom, :{p.containerPort}{p.name ? ` – ${p.name}` : ''})
                                </option>
                              ));
                            })}
                            {routableWorkers.length > 0 && (
                              <optgroup label="Private workers">
                                {routableWorkers.map((w) => (
                                  <option key={w.id} value={`${WORKER_OPTION_PREFIX}${w.id}`} data-testid={`route-target-worker-${w.id}`}>
                                    {w.name} (private worker{w.status === 'pending' ? ', not connected yet' : ''})
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                          {assigningRouteId === route.id && <Loader2 size={14} className="animate-spin text-blue-500" />}
                        </div>
                        {/* Site folder — only for a deployment serving several
                            hostnames. When the deployment is not multi-host the
                            concept does not exist, so nothing is shown rather
                            than a disabled control nobody can explain. */}
                        {(() => {
                          const target = deployments.find((d) => d.id === route.deploymentId) as
                            { multihostEnabled?: boolean; catalogEntryId?: string } | undefined;
                          if (!target?.multihostEnabled) return null;
                          const folder = (route as { siteFolder?: string | null }).siteFolder ?? null;
                          const appRoot = (route as { appRoot?: string | null }).appRoot ?? folder;
                          // The absolute paths the generated vhost uses. An app's
                          // own config file wants these literally — Nextcloud's
                          // datadirectory, a framework's storage path — so they
                          // are surfaced rather than left to be reconstructed.
                          const sitesRoot = multihostSitesRoot(target.catalogEntryId);
                          const abs = (rel: string | null) =>
                            rel && sitesRoot ? `${sitesRoot}/${rel}` : null;
                          // The two ABSOLUTE paths an app's own config file needs.
                          //
                          // The sandbox is described in words, not printed as a
                          // value: composing `${appRoot}:/tmp` here duplicated
                          // knowledge that lives in the renderer, and it silently
                          // went stale the moment session storage moved and
                          // added a third entry. A tooltip that states a wrong
                          // open_basedir is worse than one that does not state it.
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
                                disabled={assigningRouteId !== null}
                                className="inline-flex items-center gap-1 rounded border border-gray-200 dark:border-gray-600 px-1.5 py-0.5 font-mono text-[11px] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50"
                                data-testid={`app-root-button-${route.id}`}
                                title={pathHint}
                              >
                                <FolderOpen size={11} />
                                {appRoot ?? 'document root'}
                              </button>
                              {/* Document root — only meaningful once an app root
                                  exists, and only worth showing when it can
                                  differ from it. Confined to the app root by the
                                  picker, because outside it the site's own PHP
                                  could not read its document root. */}
                              {appRoot && (
                                <button
                                  type="button"
                                  onClick={() => { setFolderPickerField('site_folder'); setFolderPickerRouteId(route.id); }}
                                  disabled={assigningRouteId !== null}
                                  className="inline-flex items-center gap-1 rounded border border-dashed border-gray-200 dark:border-gray-600 px-1.5 py-0.5 font-mono text-[11px] text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50"
                                  data-testid={`site-folder-button-${route.id}`}
                                  title={pathHint}
                                >
                                  docroot: {folder === appRoot ? '(app root)' : folder?.slice(appRoot.length + 1)}
                                </button>
                              )}
                              {folder && (
                                <button
                                  type="button"
                                  onClick={() => setClearDocRootRoute({ id: route.id, hostname: route.hostname })}
                                  disabled={assigningRouteId !== null}
                                  className="inline-flex items-center rounded p-0.5 text-gray-500 dark:text-gray-400 hover:bg-red-50 hover:text-red-500 disabled:opacity-50 dark:hover:bg-red-900/30"
                                  data-testid={`site-folder-clear-${route.id}`}
                                  aria-label={`Clear the document root for ${route.hostname}`}
                                  title="Clear the document root — serve the application root instead"
                                >
                                  <X size={12} />
                                </button>
                              )}
                              {/* Help sits last so it never separates a path
                                  button from the control that clears it. */}
                              <button
                                type="button"
                                onClick={() => setRootsHelpRoute({
                                  hostname: route.hostname,
                                  appRoot,
                                  siteFolder: folder,
                                  sitesRoot,
                                })}
                                className="inline-flex items-center rounded p-0.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                                data-testid={`roots-help-${route.id}`}
                                aria-label={`How document root and application root work for ${route.hostname}`}
                                title="How these paths work"
                              >
                                <HelpCircle size={12} />
                              </button>
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={clsx(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                            route.tlsMode === 'auto' ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300' :
                            route.tlsMode === 'custom' ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300' :
                            'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300',
                          )}
                          data-testid={`route-tls-badge-${route.id}`}
                        >
                          {route.tlsMode !== 'none' && <Lock size={10} />}
                          {route.tlsMode === 'auto' ? 'Auto (TLS)' : route.tlsMode === 'custom' ? 'Custom' : 'None'}
                        </span>
                      </td>
                      <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                        <RouteActiveToggle
                          hostname={route.hostname}
                          enabled={route.enabled}
                          isPending={togglingRouteId === route.id}
                          disabled={togglingRouteId !== null || removingThis}
                          onChange={(enabled) => void handleToggleActive(route.id, enabled)}
                          testId={`route-active-toggle-${route.id}`}
                        />
                      </td>
                      <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                        {removingThis ? (
                          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-gray-500 dark:text-gray-400" data-testid={`route-removing-${route.id}`}>
                            <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Removing…
                          </span>
                        ) : deleteRouteConfirmId === route.id ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleDeleteRoute(route.id)}
                              disabled={deleteRoute.isPending}
                              className="rounded-md bg-red-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                              data-testid={`route-delete-confirm-${route.id}`}
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteRouteConfirmId(null)}
                              className="rounded-md border border-gray-200 dark:border-gray-600 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                              data-testid={`route-delete-cancel-${route.id}`}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setDeleteRouteConfirmId(route.id)}
                            disabled={deleteRoute.isPending}
                            className="rounded-md p-1 text-gray-500 dark:text-gray-400 hover:text-red-500 disabled:opacity-40 dark:hover:text-red-400"
                            data-testid={`route-delete-${route.id}`}
                            aria-label="Delete route"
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
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => { setSubdomainError(null); setShowAddRoute(true); }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                data-testid="add-route-button"
              >
                <Plus size={14} />
                Add Ingress Route
              </button>
            </div>
          </>
        );
      })()}

      {showAddRoute && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" data-testid="add-route-modal">
          <div className="w-full max-w-xl rounded-xl bg-white dark:bg-gray-800 p-6 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Add Ingress Route</h2>
              <button
                type="button"
                onClick={() => { setShowAddRoute(false); setSubdomain(''); setSubdomainError(null); createRoute.reset(); }}
                className="text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleAddRoute} className="space-y-4" data-testid="add-route-form">
              <div>
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Hostname</label>
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={subdomain}
                    onChange={(e) => handleSubdomainChange(e.target.value)}
                    placeholder="(root)"
                    className={clsx(INPUT_CLASS, 'flex-1', subdomainError && 'border-red-400 dark:border-red-600 focus:border-red-500 focus:ring-red-500')}
                    data-testid="new-subdomain-input"
                  />
                  <span className="text-sm font-mono text-gray-500 dark:text-gray-400 shrink-0">.{domainName}</span>
                </div>
                {subdomainError && (
                  <p className="mt-1 text-xs text-red-600 dark:text-red-400" data-testid="subdomain-error">{subdomainError}</p>
                )}
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Enter subdomain (e.g., &apos;my-app&apos;) or leave empty to use the root domain. DNS records will be created automatically.
                  Use <code className="rounded bg-gray-100 px-1 dark:bg-gray-700">*</code> for a wildcard that answers for every
                  subdomain (<code className="rounded bg-gray-100 px-1 dark:bg-gray-700">*.shop</code> works too). A wildcard matches
                  exactly one level and needs a wildcard certificate, which requires this domain to use the platform&apos;s DNS.
                </p>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Path Prefix</label>
                <input type="text" name="path" placeholder="(all traffic)" className={INPUT_CLASS} data-testid="new-route-path-input" />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  URL path for this route, e.g. &quot;/api/&quot; or leave empty to route all requests.
                </p>
              </div>
              {createRoute.isPending && createRoute.variables && (
                <RouteOperationStatus pending={{ kind: 'add', hostname: createRoute.variables.hostname }} removal={null} />
              )}
              {createRoute.error && (
                <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-700 dark:text-red-400">
                  <AlertCircle size={16} />
                  <span>{createRoute.error instanceof Error ? createRoute.error.message : 'Failed to create route'}</span>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { setShowAddRoute(false); setSubdomain(''); setSubdomainError(null); createRoute.reset(); }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-600"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!!subdomainError || createRoute.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {createRoute.isPending ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
                  Create Route
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── DNS Tab ──────────────────────────────────────────────────────────────────

function DnsTab({ tenantId, domainId }: { readonly tenantId: string; readonly domainId: string }) {
  const { data: response, isLoading, isError } = useDnsRecords(tenantId, domainId);
  const createRecord = useCreateDnsRecord(tenantId, domainId);
  const updateRecord = useUpdateDnsRecord(tenantId, domainId);
  const deleteRecord = useDeleteDnsRecord(tenantId, domainId);
  const [showForm, setShowForm] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const [editValues, setEditValues] = useState<{ record_value: string; ttl: number; priority?: number; weight?: number; port?: number }>({ record_value: '', ttl: 3600 });
  const recordsRaw = response?.data ?? [];
  const { sortedData: records, sortKey, sortDirection, onSort } = useSortable(recordsRaw, 'recordName');

  const [form, setForm] = useState({
    record_type: 'A' as const,
    record_name: '',
    record_value: '',
    ttl: '3600',
    priority: '',
    weight: '',
    port: '',
  });

  // MX needs a priority; SRV needs priority+weight+port; CAA needs its
  // flags/tag inline. Without these inputs the form could only ever produce
  // records the DNS server rejects.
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
    } catch { /* error via createRecord.error */ }
  };

  const handleDelete = async (id: string) => {
    try { await deleteRecord.mutateAsync(id); setDeleteConfirmId(null); }
    catch { /* error via deleteRecord.error */ }
  };

  const startEditing = (r: typeof recordsRaw[number]) => {
    setEditingRecordId(r.id);
    setEditValues({
      record_value: r.recordValue ?? '',
      ttl: r.ttl,
      priority: r.priority ?? undefined,
      weight: r.weight ?? undefined,
      port: r.port ?? undefined,
    });
  };

  const cancelEditing = () => {
    setEditingRecordId(null);
    setEditValues({ record_value: '', ttl: 3600 });
  };

  const handleSaveEdit = async () => {
    if (!editingRecordId) return;
    try {
      await updateRecord.mutateAsync({
        recordId: editingRecordId,
        record_value: editValues.record_value,
        ttl: editValues.ttl,
        priority: editValues.priority,
        weight: editValues.weight,
        port: editValues.port,
      });
      cancelEditing();
    } catch { /* error via updateRecord.error */ }
  };

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm" data-testid="dns-records-section">
      <div className="flex flex-wrap items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-4 gap-2">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">DNS Records</h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowSyncModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-gray-700 px-3 py-2 text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/30"
            data-testid="sync-records-button"
          >
            <ArrowLeftRight size={14} />
            Sync Records
          </button>
          <button
            type="button"
            onClick={() => setShowForm((p) => !p)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700"
            data-testid="add-dns-record-button"
          >
            {showForm ? <X size={14} /> : <Plus size={14} />}
            {showForm ? 'Cancel' : 'Add Record'}
          </button>
        </div>
      </div>

      {/* Old sync-from-server modal removed — replaced by Sync Records diff modal */}

      {showForm && (
        <form onSubmit={handleCreate} className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4" data-testid="dns-record-form">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <label htmlFor="dns-type" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Type</label>
              <select id="dns-type" value={form.record_type} onChange={(e) => setForm({ ...form, record_type: e.target.value as 'A' })} className={INPUT_CLASS} data-testid="dns-type-select">
                {/* No SOA: a zone has exactly one and the authoritative
                    server owns it — the provider refuses a second. */}
                {['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'NS', 'CAA', 'PTR', 'ALIAS', 'DNAME'].map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="dns-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Name</label>
              <input id="dns-name" type="text" className={INPUT_CLASS} placeholder="@" value={form.record_name} onChange={(e) => setForm({ ...form, record_name: e.target.value })} data-testid="dns-name-input" />
            </div>
            <div>
              <label htmlFor="dns-value" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Value</label>
              <input id="dns-value" type="text" className={INPUT_CLASS} placeholder={fields.valuePlaceholder} value={form.record_value} onChange={(e) => setForm({ ...form, record_value: e.target.value })} required data-testid="dns-value-input" />
            </div>
            <div className="flex items-end">
              <button type="submit" disabled={createRecord.isPending} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50" data-testid="submit-dns-record">
                {createRecord.isPending && <Loader2 size={14} className="animate-spin" />}
                Add
              </button>
            </div>
          </div>

          {(fields.priority || fields.srvFields) && (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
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
            <div className="mt-3 flex items-center gap-2 text-sm text-red-600" data-testid="dns-create-error">
              <AlertCircle size={14} />
              {createRecord.error instanceof Error ? createRecord.error.message : 'Failed to create record'}
            </div>
          )}
        </form>
      )}

      {updateRecord.error && (
        <div className="border-b border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-5 py-3 text-sm text-red-600 dark:text-red-400 flex items-center gap-2" data-testid="dns-update-error">
          <AlertCircle size={14} />
          {updateRecord.error instanceof Error ? updateRecord.error.message : 'Failed to update record'}
        </div>
      )}

      {isLoading && <div className="flex items-center justify-center py-8"><Loader2 size={20} className="animate-spin text-blue-600" /></div>}
      {isError && <div className="px-5 py-6 text-center text-sm text-red-500" data-testid="dns-records-error">Failed to load DNS records.</div>}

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
            {records.map((r) => (
              <tr
                key={r.id}
                className="hover:bg-gray-50 dark:hover:bg-gray-700/50"
                onDoubleClick={() => { if (editingRecordId !== r.id) startEditing(r); }}
              >
                <td className="px-5 py-3 text-sm">
                  <span className="rounded bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs font-medium dark:text-gray-300">{r.recordType}</span>
                </td>
                <td className="px-5 py-3 text-sm text-gray-900 dark:text-gray-100">{r.recordName ?? '@'}</td>
                {editingRecordId === r.id ? (
                  <>
                    <td className="px-5 py-2">
                      <input
                        type="text"
                        value={editValues.record_value}
                        onChange={(e) => setEditValues({ ...editValues, record_value: e.target.value })}
                        className={INPUT_CLASS}
                        data-testid={`edit-value-${r.id}`}
                      />
                      {/* MX/SRV keep their numeric fields in separate columns;
                          editing the value alone would push an unpublishable
                          record and the API would reject it. */}
                      {(() => {
                        const f = dnsRecordFieldsFor(r.recordType);
                        if (!f.priority && !f.srvFields) return null;
                        const num = (v: string) => (v.trim() === '' ? undefined : Number(v));
                        return (
                          <div className="mt-1.5 flex items-center gap-1.5">
                            {f.priority && (
                              <input
                                type="number" min={0} max={65535}
                                value={editValues.priority ?? ''}
                                onChange={(e) => setEditValues({ ...editValues, priority: num(e.target.value) })}
                                className={INPUT_CLASS + ' w-20'}
                                placeholder="prio"
                                aria-label="Priority"
                                data-testid={`edit-priority-${r.id}`}
                              />
                            )}
                            {f.srvFields && (
                              <>
                                <input
                                  type="number" min={0} max={65535}
                                  value={editValues.weight ?? ''}
                                  onChange={(e) => setEditValues({ ...editValues, weight: num(e.target.value) })}
                                  className={INPUT_CLASS + ' w-20'}
                                  placeholder="weight"
                                  aria-label="Weight"
                                  data-testid={`edit-weight-${r.id}`}
                                />
                                <input
                                  type="number" min={0} max={65535}
                                  value={editValues.port ?? ''}
                                  onChange={(e) => setEditValues({ ...editValues, port: num(e.target.value) })}
                                  className={INPUT_CLASS + ' w-20'}
                                  placeholder="port"
                                  aria-label="Port"
                                  data-testid={`edit-port-${r.id}`}
                                />
                              </>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-5 py-2">
                      <input
                        type="number"
                        value={editValues.ttl}
                        onChange={(e) => setEditValues({ ...editValues, ttl: Number(e.target.value) || 3600 })}
                        className={INPUT_CLASS + ' w-24'}
                        min={60}
                        max={86400}
                        data-testid={`edit-ttl-${r.id}`}
                      />
                    </td>
                    <td className="px-5 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={handleSaveEdit}
                          disabled={updateRecord.isPending}
                          className="inline-flex items-center gap-1 rounded-md bg-green-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-green-700 disabled:opacity-50"
                          data-testid={`save-edit-dns-${r.id}`}
                        >
                          {updateRecord.isPending ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={cancelEditing}
                          className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                          data-testid={`cancel-edit-dns-${r.id}`}
                        >
                          Cancel
                        </button>
                      </div>
                    </td>
                  </>
                ) : (
                  <>
                    <td className="px-5 py-3 text-sm font-mono text-gray-600 dark:text-gray-400 max-w-xs truncate">{r.recordValue}</td>
                    <td className="px-5 py-3 text-sm text-gray-500 dark:text-gray-400">{r.ttl}</td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => startEditing(r)}
                          className="inline-flex items-center gap-1 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                          data-testid={`edit-dns-${r.id}`}
                        >
                          <Pencil size={12} /> Edit
                        </button>
                        {deleteConfirmId === r.id ? (
                          <>
                            <button type="button" onClick={() => handleDelete(r.id)} disabled={deleteRecord.isPending} className="rounded-md bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50" data-testid={`confirm-delete-dns-${r.id}`}>Confirm</button>
                            <button type="button" onClick={() => setDeleteConfirmId(null)} className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50">Cancel</button>
                          </>
                        ) : (
                          <button type="button" onClick={() => setDeleteConfirmId(r.id)} className="inline-flex items-center gap-1 rounded-md border border-red-200 dark:border-red-700 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30" data-testid={`delete-dns-${r.id}`}>
                            <Trash2 size={12} /> Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </>
                )}
              </tr>
            ))}
            {records.length === 0 && (
              <tr><td colSpan={5} className="px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400">No DNS records configured.</td></tr>
            )}
          </tbody>
        </table>
      )}

      {showSyncModal && (
        <SyncRecordsModal tenantId={tenantId} domainId={domainId} onClose={() => setShowSyncModal(false)} />
      )}
    </div>
  );
}

// ─── Sync Records Modal ──────────────────────────────────────────────────────

function SyncRecordsModal({ tenantId, domainId, onClose }: {
  readonly tenantId: string;
  readonly domainId: string;
  readonly onClose: () => void;
}) {
  const { data: diffData, isLoading, isFetching, isError, error: diffError, refetch } = useDnsRecordDiff(tenantId, domainId, true);
  const pullRecord = usePullDnsRecord(tenantId, domainId);
  const pushRecord = usePushDnsRecord(tenantId, domainId);
  const removeLocal = useRemoveLocalDnsRecord(tenantId, domainId);
  const removeRemote = useRemoveRemoteDnsRecord(tenantId, domainId);
  const [completedActions, setCompletedActions] = useState<Set<string>>(new Set());
  // `${entryKey}|local` or `${entryKey}|remote` while that removal awaits a second click.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // The last failed action. Failures used to be unhandled promise rejections:
  // the button just stopped spinning and nothing said why.
  const [actionError, setActionError] = useState<unknown>(null);

  const diff = diffData?.data ?? [];
  const busy = pullRecord.isPending || pushRecord.isPending || removeLocal.isPending || removeRemote.isPending;

  const markCompleted = (key: string) => {
    setCompletedActions((prev) => new Set([...prev, key]));
  };

  const entryKey = (entry: DnsRecordDiffEntry) => `${entry.type}|${entry.name}|${entry.local?.value ?? ''}|${entry.remote?.value ?? ''}`;

  /** Run one row's action; a failure is shown, never thrown into the void. */
  const run = async (entry: DnsRecordDiffEntry, action: () => Promise<unknown>): Promise<boolean> => {
    setActionError(null);
    try {
      await action();
      markCompleted(entryKey(entry));
      return true;
    } catch (err) {
      setActionError(err);
      return false;
    }
  };

  const pullInput = (entry: DnsRecordDiffEntry) => ({
    type: entry.type,
    name: entry.name,
    value: entry.remote!.value,
    ttl: entry.remote!.ttl,
    local_id: entry.local?.id,
  });

  const pushInput = (entry: DnsRecordDiffEntry) => ({
    type: entry.type,
    name: entry.name,
    value: entry.local!.value,
    ttl: entry.local!.ttl,
    priority: entry.local!.priority ?? undefined,
    weight: entry.local!.weight ?? undefined,
    port: entry.local!.port ?? undefined,
    // A conflict's Push REPLACES the server's value instead of adding a second one.
    ...(entry.status === 'conflict' && entry.remote ? { replaces: entry.remote.value } : {}),
  });

  const handlePull = (entry: DnsRecordDiffEntry) =>
    entry.remote ? run(entry, () => pullRecord.mutateAsync(pullInput(entry))) : Promise.resolve(false);

  const handlePush = (entry: DnsRecordDiffEntry) =>
    entry.local ? run(entry, () => pushRecord.mutateAsync(pushInput(entry))) : Promise.resolve(false);

  const handleRemoveLocal = (entry: DnsRecordDiffEntry) => {
    setConfirmRemove(null);
    return entry.local ? run(entry, () => removeLocal.mutateAsync(entry.local!.id)) : Promise.resolve(false);
  };

  const handleRemoveRemote = (entry: DnsRecordDiffEntry) => {
    setConfirmRemove(null);
    return entry.remote
      ? run(entry, () => removeRemote.mutateAsync({ type: entry.type, name: entry.name, value: entry.remote!.value }))
      : Promise.resolve(false);
  };

  const handlePullAllMissing = async () => {
    for (const entry of diff.filter((e) => e.status === 'remote_only' && !completedActions.has(entryKey(e)))) {
      if (!(await handlePull(entry))) return;
    }
  };

  const handlePushAllMissing = async () => {
    for (const entry of diff.filter((e) => e.status === 'local_only' && !completedActions.has(entryKey(e)))) {
      if (!(await handlePush(entry))) return;
    }
  };

  const handleRefresh = () => {
    setCompletedActions(new Set());
    setConfirmRemove(null);
    setActionError(null);
    refetch();
  };

  const statusIcon = (entry: DnsRecordDiffEntry) => {
    if (completedActions.has(entryKey(entry))) {
      return <CheckCircle2 size={16} className="text-green-500" />;
    }
    switch (entry.status) {
      case 'in_sync': return <CheckCircle2 size={16} className="text-green-500" />;
      case 'conflict': return <AlertCircle size={16} className="text-red-500" />;
      case 'remote_only': return <ArrowDownToLine size={16} className="text-blue-500" />;
      case 'local_only': return <ArrowUpFromLine size={16} className="text-amber-500" />;
    }
  };

  const statusBg = (entry: DnsRecordDiffEntry) => {
    if (completedActions.has(entryKey(entry))) return 'bg-green-50 dark:bg-green-900/10';
    switch (entry.status) {
      case 'in_sync': return 'bg-green-50 dark:bg-green-900/10';
      case 'conflict': return 'bg-red-50 dark:bg-red-900/10';
      case 'remote_only': return 'bg-blue-50 dark:bg-blue-900/10';
      case 'local_only': return 'bg-amber-50 dark:bg-amber-900/10';
    }
  };

  const remoteOnlyCount = diff.filter((e) => e.status === 'remote_only' && !completedActions.has(entryKey(e))).length;
  const localOnlyCount = diff.filter((e) => e.status === 'local_only' && !completedActions.has(entryKey(e))).length;
  const conflictCount = diff.filter((e) => e.status === 'conflict' && !completedActions.has(entryKey(e))).length;

  const pullButton = (entry: DnsRecordDiffEntry, key: string) => (
    <button
      type="button"
      onClick={() => handlePull(entry)}
      disabled={busy}
      title={entry.status === 'conflict' ? "Replace the local value with the DNS server's" : 'Add the DNS server\'s record to the local list'}
      className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
      data-testid={`pull-${key}`}
    >
      <ArrowDownToLine size={10} /> Pull
    </button>
  );

  const pushButton = (entry: DnsRecordDiffEntry, key: string) => (
    <button
      type="button"
      onClick={() => handlePush(entry)}
      disabled={busy}
      title={entry.status === 'conflict' ? "Replace the DNS server's value with the local one" : 'Publish the local record to the DNS server'}
      className="inline-flex items-center gap-1 rounded-md bg-green-600 px-2 py-1 text-xs font-medium text-white hover:bg-green-700 disabled:opacity-50"
      data-testid={`push-${key}`}
    >
      Push <ArrowUpFromLine size={10} />
    </button>
  );

  const removeButton = (entry: DnsRecordDiffEntry, key: string, side: 'local' | 'remote') => {
    const confirmKey = `${key}|${side}`;
    const label = side === 'local' ? 'Remove local' : 'Remove on server';
    if (confirmRemove === confirmKey) {
      return (
        <span className="inline-flex items-center gap-1" data-testid={`confirm-remove-${side}-${key}`}>
          <span className="text-xs text-red-700 dark:text-red-300">
            {side === 'local' ? 'Remove from this list only?' : 'Remove from the DNS server only?'}
          </span>
          <button
            type="button"
            onClick={() => (side === 'local' ? handleRemoveLocal(entry) : handleRemoveRemote(entry))}
            disabled={busy}
            className="rounded-md bg-red-600 px-2 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
            data-testid={`confirm-remove-${side}-yes-${key}`}
          >
            Remove
          </button>
          <button
            type="button"
            onClick={() => setConfirmRemove(null)}
            className="rounded-md border border-gray-300 dark:border-gray-600 px-2 py-1 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            Cancel
          </button>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={() => setConfirmRemove(confirmKey)}
        disabled={busy}
        title={side === 'local'
          ? 'Delete the local row and leave the DNS server as it is'
          : 'Withdraw this value from the DNS server and leave the local list as it is'}
        className="inline-flex items-center gap-1 rounded-md border border-red-300 dark:border-red-700 bg-white dark:bg-gray-800 px-2 py-1 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50"
        data-testid={`remove-${side}-${key}`}
      >
        <Trash2 size={10} /> {label}
      </button>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" data-testid="sync-records-modal">
      <div className="mx-4 w-full max-w-5xl max-h-[80vh] flex flex-col rounded-xl bg-white dark:bg-gray-800 shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 dark:border-gray-700 px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Sync Records</h2>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              Compares this domain&apos;s records here (local) with the DNS server (remote). Nothing changes until you
              pick an action: Push and Pull copy one side to the other, Remove deletes from one side only.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={isFetching}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50"
              data-testid="sync-refresh-button"
            >
              {isFetching ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Refresh
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              data-testid="sync-modal-close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {isLoading && (
            <div className="flex items-center justify-center py-12">
              <Loader2 size={24} className="animate-spin text-blue-600" />
              <span className="ml-2 text-sm text-gray-500 dark:text-gray-400">Comparing records...</span>
            </div>
          )}

          {isError && (
            <ErrorPanel
              error={extractOperatorError(diffError)}
              severity="error"
              compact
              testId="sync-diff-error"
            />
          )}

          {actionError !== null && (
            <div className="mb-3">
              <ErrorPanel
                error={extractOperatorError(actionError)}
                severity="error"
                compact
                testId="sync-action-error"
              />
            </div>
          )}

          {!isLoading && !isError && diff.length === 0 && (
            <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
              <CheckCircle2 size={32} className="mx-auto mb-2 text-green-500" />
              All records are in sync.
            </div>
          )}

          {!isLoading && !isError && diff.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
              <table className="w-full text-sm" data-testid="sync-diff-table">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    <th className="px-3 py-2.5 w-10">Status</th>
                    <th className="px-3 py-2.5 w-16">Type</th>
                    <th className="px-3 py-2.5 w-32">Name</th>
                    <th className="px-3 py-2.5">Local Value</th>
                    <th className="px-3 py-2.5">Remote Value</th>
                    <th className="px-3 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {diff.map((entry) => {
                    const key = entryKey(entry);
                    const done = completedActions.has(key);
                    return (
                      <tr key={key} className={statusBg(entry)} data-testid={`sync-row-${entry.status}`}>
                        <td className="px-3 py-2.5">{statusIcon(entry)}</td>
                        <td className="px-3 py-2.5">
                          <span className="rounded bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 text-xs font-medium dark:text-gray-300">{entry.type}</span>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-xs text-gray-900 dark:text-gray-100">{entry.name}</td>
                        <td className="px-3 py-2.5 font-mono text-xs text-gray-600 dark:text-gray-400 max-w-[200px] truncate">
                          {entry.local ? (
                            <span title={entry.local.value}>{entry.local.value}<span className="ml-1 text-gray-500 dark:text-gray-400">(TTL:{entry.local.ttl})</span></span>
                          ) : (
                            <span className="italic text-gray-500 dark:text-gray-400">--</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-xs text-gray-600 dark:text-gray-400 max-w-[200px] truncate">
                          {entry.remote ? (
                            <span title={entry.remote.value}>{entry.remote.value}<span className="ml-1 text-gray-500 dark:text-gray-400">(TTL:{entry.remote.ttl})</span></span>
                          ) : (
                            <span className="italic text-gray-500 dark:text-gray-400">--</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {done ? (
                            <span className="text-xs text-green-600 dark:text-green-400 font-medium">Done</span>
                          ) : entry.status === 'in_sync' ? (
                            <span className="text-xs text-green-600 dark:text-green-400 font-medium">In Sync</span>
                          ) : (
                            <div className="inline-flex flex-wrap items-center justify-end gap-1">
                              {entry.remote && pullButton(entry, key)}
                              {entry.local && pushButton(entry, key)}
                              {entry.local && removeButton(entry, key, 'local')}
                              {entry.remote && removeButton(entry, key, 'remote')}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {!isLoading && !isError && (remoteOnlyCount > 0 || localOnlyCount > 0 || conflictCount > 0) && (
          <div className="flex items-center justify-between border-t border-gray-200 dark:border-gray-700 px-6 py-4">
            <div className="text-xs text-gray-500 dark:text-gray-400">
              {conflictCount > 0 && (
                <span className="mr-3 text-red-600 dark:text-red-400 font-medium">{conflictCount} conflicts</span>
              )}
              {remoteOnlyCount > 0 && <span className="mr-3">{remoteOnlyCount} remote only</span>}
              {localOnlyCount > 0 && <span>{localOnlyCount} local only</span>}
            </div>
            <div className="flex items-center gap-2">
              {remoteOnlyCount > 0 && (
                <button
                  type="button"
                  onClick={handlePullAllMissing}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  data-testid="pull-all-missing"
                >
                  {pullRecord.isPending && <Loader2 size={12} className="animate-spin" />}
                  <ArrowDownToLine size={14} />
                  Pull All Missing
                </button>
              )}
              {localOnlyCount > 0 && (
                <button
                  type="button"
                  onClick={handlePushAllMissing}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50"
                  data-testid="push-all-missing"
                >
                  {pushRecord.isPending && <Loader2 size={12} className="animate-spin" />}
                  <ArrowUpFromLine size={14} />
                  Push All Missing
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── SSL/TLS Tab ──────────────────────────────────────────────────────────────

const SSL_TEXTAREA_CLASS =
  'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm font-mono text-gray-900 dark:bg-gray-700 dark:text-gray-100 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500';

function SslTlsTab({ tenantId, domainId, sslAutoRenew, domainName }: {
  readonly tenantId: string;
  readonly domainId: string;
  readonly domainName: string;
  readonly sslAutoRenew: number;
}) {
  const canManage = useCanManage();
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

  // Detect local dev CA: if auto TLS and the cert issuer contains
  // "local-ca", "Local CA", or similar local development CA strings,
  // display a distinct label instead of "Let's Encrypt".
  const isLocalCa = isAutoTls && (
    cert?.issuer?.toLowerCase().includes('local-ca') ||
    cert?.issuer?.toLowerCase().includes('local ca') ||
    cert?.issuer?.toLowerCase().includes('local development') ||
    false
  );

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
              {tlsMode === 'auto' && (isLocalCa ? 'Automatic (Local Dev CA)' : 'Automatic (Let\'s Encrypt)')}
              {tlsMode === 'custom' && 'Custom Certificate'}
              {tlsMode === 'none' && 'No TLS'}
            </span>
          </div>
          <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
            {tlsMode === 'auto' && (isLocalCa
              ? 'TLS certificates are automatically provisioned by the local development CA. Upload a custom certificate to override.'
              : 'TLS certificates are automatically provisioned and renewed via Let\'s Encrypt. Upload a custom certificate to override.')}
            {tlsMode === 'custom' && 'A custom TLS certificate has been uploaded. Delete it to revert to automatic provisioning.'}
            {tlsMode === 'none' && 'TLS is not configured for this domain. Enable auto-TLS or upload a custom certificate.'}
          </p>
        </div>
      </div>

      {/* Managed (automatic) certificates — what cert-manager actually
          has, including failures. The custom-certificate card below is
          about a certificate the tenant supplies instead. */}
      <ManagedCertificateCard tenantId={tenantId} domainId={domainId} canManage={canManage} />

      {/* Current Certificate Status */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        <div className="flex flex-wrap items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-4 gap-2">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Certificate Status</h2>
          {!hasCustomCert && (
            <button
              type="button"
              onClick={() => setShowUploadForm((p) => !p)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700"
              data-testid="upload-cert-toggle"
            >
              {showUploadForm ? <X size={14} /> : <Upload size={14} />}
              {showUploadForm ? 'Cancel' : 'Upload Certificate'}
            </button>
          )}
        </div>

        {isLoading && (
          <div className="flex items-center justify-center py-8">
            <Loader2 size={20} className="animate-spin text-blue-600" />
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-blue-300 dark:border-blue-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30"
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
              <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400" data-testid="delete-cert-error">
                <AlertCircle size={14} />
                {deleteCert.error instanceof Error ? deleteCert.error.message : 'Failed to delete certificate'}
              </div>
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
                className={SSL_TEXTAREA_CLASS}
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
                className={SSL_TEXTAREA_CLASS}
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
                className={SSL_TEXTAREA_CLASS}
                data-testid="ssl-ca-input"
              />
            </div>
            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={uploadCert.isPending || !certificate.trim() || !privateKey.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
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
              <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400" data-testid="upload-cert-error">
                <AlertCircle size={14} />
                {uploadCert.error instanceof Error ? uploadCert.error.message : 'Failed to upload certificate'}
              </div>
            )}
          </form>
        )}
      </div>

      <CertDownloadSection tenantId={tenantId} domainId={domainId} domainName={domainName} />
    </div>
  );
}

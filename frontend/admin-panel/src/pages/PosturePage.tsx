/**
 * Posture — Security Hub → Posture.
 *
 * Renamed from `SecurityHardeningSettings.tsx`. Read-mostly observability
 * for cluster hardening posture. WAF / Banned IPs / WAF Exclusions tabs
 * moved to the sibling Web Defense page; the L4 enforcement toggle also
 * moved there as a top-of-page banner.
 *
 * 9 tabs remain:
 *   1. Overview          — banner summary + node table
 *   2. SSH Lockdown      — per-node SSH posture + guided runbook modal
 *   3. Mesh Status       — detected mesh provider per node + install hints
 *   4. Firewall Posture  — mode, peer counts, public ports per node
 *   5. Node Hardening    — CIS-style check matrix
 *   6. K8s Posture       — pod security standards + privileged pods
 *   7. Authentication    — Dex / oauth2-proxy health + failed-login counts
 *   8. Network Policies  — bulk-apply egress NetworkPolicy templates (P2.4.1): catalog +
 *                          coverage + dry-run preview -> confirm -> apply, plus remove
 *   9. Security Events   — recent audit log entries (security-relevant)
 *
 * Mounted at /security/posture. Super_admin gated at the route level.
 */

import LocalTime from '@insula/ui-shared/components/ui/LocalTime';
import { localZoneTitle } from '@insula/ui-shared/lib/format-timestamp';
import { utcOffsetLabel } from '@insula/ui-shared/lib/format-traffic';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ChevronLeft,
  ShieldAlert,
  RefreshCw,
  Lock,
  Network,
  Activity,
  HardDrive,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Clock,
  Info,
  Copy,
  Filter,
  Globe,
  Play,
  Pause,
  Ban,
  Trash2,
  Plus,
  ShieldOff,
  Database,
} from 'lucide-react';
import {
  useSecurityHardeningSnapshot,
  useRefreshSecurityHardening,
  useNetworkPolicyHardening,
  useApplyNetworkPolicyTemplate,
  useRemoveNetworkPolicyHardening,
  useOperatorTrust,
  useAddOperatorTrust,
} from '@/hooks/use-security-hardening';
import { useRefreshWafScraper, useWafEvents } from '@/hooks/use-waf-events';
import { useDebouncedValue } from '@insula/ui-shared/hooks/use-debounced-value';
import { SkeletonLoader } from '@/components/ui/SkeletonLoader';
import {
  useCreateWafRuleExclusion,
  useDeleteWafRuleExclusion,
  useUpdateWafRuleExclusion,
  useWafRuleExclusions,
} from '@/hooks/use-waf-rule-exclusions';
import {
  useAddCrowdsecAllowlistEntry,
  useAddCrowdsecBan,
  useAddCrowdsecStaticBan,
  useCalibrateAutoban,
  useCrowdsecAllowlist,
  useCrowdsecAutobanConfig,
  useCrowdsecAutobanRuns,
  useCrowdsecConsoleStatus,
  useCrowdsecDecisions,
  useCrowdsecL4Status,
  useCrowdsecStatus,
  useDeleteCrowdsecDecision,
  useDisenrollCrowdsecConsole,
  useEnrollCrowdsecConsole,
  usePatchCrowdsecAutobanConfig,
  usePatchCrowdsecConsoleMeta,
  usePatchCrowdsecL4Mode,
  usePruneCrowdsecBouncers,
  useRemoveCrowdsecAllowlistEntry,
} from '@/hooks/use-crowdsec';
import type {
  NodeSecuritySnapshot,
  DatabaseIsolationEntry,
  Fail2banBannedIp,
  NamespacePss,
  PublicPortsPerNode,
  SecurityEvent,
  CisFinding,
  CisSeverity,
  SecurityHardeningSnapshot,
  WafEvent,
  WafEventScope,
  WafEventSeverity,
  WafEventsQuery,
  WafEventsResponse,
  WafScraperStatus,
  CrowdsecAllowlistEntry,
  CrowdsecDecision,
  CrowdsecDecisionScope,
  CrowdsecListDecisionsQuery,
  CrowdsecStatus,
  CrowdsecAutobanCalibrationResponse,
  CrowdsecAutobanConfig,
  CrowdsecAutobanOutcome,
  CrowdsecAutobanRun,
  CrowdsecL4Mode,
  WafRuleExclusion,
  WafRuleExclusionScope,
  NetworkPolicyTemplate,
  NetworkPolicyTemplateId,
} from '@insula/api-contracts';
import { buildHostnameRegexFromEventHost } from '@insula/api-contracts';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { useSortable, type SortAccessors, type SortDirection, type UseSortableResult } from '@insula/ui-shared/hooks/use-sortable';
import { useNodeLabel } from '@/hooks/use-node-labels';
import { useTabParam } from '@/hooks/use-tab-param';
import type { TabOf } from '@/routes/tabbed-pages';
import NodeName from '@/components/nodes/NodeName';

type TabId = TabOf<'/security/posture'>;

const TABS: ReadonlyArray<{ readonly id: TabId; readonly label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'ssh', label: 'SSH Lockdown' },
  { id: 'mesh', label: 'Mesh Status' },
  { id: 'firewall', label: 'Firewall Posture' },
  { id: 'hardening', label: 'Node Hardening' },
  { id: 'k8s', label: 'K8s Posture' },
  { id: 'auth', label: 'Authentication' },
  { id: 'netpol', label: 'Network Policies' },
  { id: 'events', label: 'Security Events' },
];


export default function PosturePage() {
  const [activeTab, setActiveTab] = useTabParam('/security/posture');
  const { data, isLoading, isError, error, refetch, isFetching } = useSecurityHardeningSnapshot();
  const refresh = useRefreshSecurityHardening();

  const snapshot = data?.data;

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <div className="flex items-center gap-3">
          <ShieldAlert size={24} className="text-brand-600 dark:text-brand-400" />
          <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100">Posture</h1>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-400 max-w-3xl">
          Per-node SSH posture, mesh detection, firewall observability, and CIS-style hardening checks.
          Read-mostly &mdash; destructive changes (e.g. moving SSH off public :22) surface as guided runbooks
          driven by <code>insula bootstrap --ssh-via-mesh</code>. Pending peers and trusted ranges are managed
          on the <Link to="/security/network-trust" className="text-brand-600 hover:underline dark:text-brand-400">Network Trust</Link> page.
          CrowdSec bans, WAF events, and L4 enforcement live on
          <Link to="/security/web-defense" className="text-brand-600 hover:underline dark:text-brand-400 ml-1">Web Defense</Link>.
        </p>
      </header>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="border-b border-gray-200 dark:border-gray-700 min-w-0 flex-1">
          <nav className="flex gap-1 -mb-px" data-testid="security-hardening-tabs" data-tab-strip>
            {TABS.map((t) => {
              const isActive = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  aria-current={activeTab === t.id ? 'true' : undefined}
                  className={[
                    'px-4 py-2 text-sm font-medium whitespace-nowrap border-b-2 transition-colors',
                    isActive
                      ? 'border-brand-500 text-brand-600 dark:text-brand-400'
                      : 'border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200',
                  ].join(' ')}
                  data-testid={`tab-${t.id}`}
                >
                  {t.label}
                </button>
              );
            })}
          </nav>
        </div>
        <div className="flex items-center gap-2 sm:ml-4">
          <button
            type="button"
            onClick={() => {
              void refresh.mutateAsync();
            }}
            disabled={refresh.isPending}
            className="inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            data-testid="probe-refresh"
            title="Bump the probe DaemonSet annotation to force an early collect"
          >
            <RefreshCw size={14} className={refresh.isPending ? 'animate-spin' : ''} />
            Refresh probe
          </button>
          <button
            type="button"
            onClick={() => {
              void refetch();
            }}
            disabled={isFetching}
            className="inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            data-testid="snapshot-refetch"
          >
            <RefreshCw size={14} className={isFetching ? 'animate-spin' : ''} />
            Reload
          </button>
        </div>
      </div>

      {isLoading && <SkeletonLoader />}
      {isError && (
        <div className="rounded-lg border border-red-300 bg-red-50 dark:bg-red-900/20 dark:border-red-700 p-4 text-sm text-red-700 dark:text-red-300">
          Failed to load snapshot: {error instanceof Error ? error.message : String(error)}
        </div>
      )}
      {snapshot && activeTab === 'overview' && <OverviewTab snapshot={snapshot} />}
      {snapshot && activeTab === 'ssh' && <SshTab snapshot={snapshot} />}
      {snapshot && activeTab === 'mesh' && <MeshTab snapshot={snapshot} />}
      {snapshot && activeTab === 'firewall' && <FirewallTab snapshot={snapshot} />}
      {snapshot && activeTab === 'hardening' && <HardeningTab snapshot={snapshot} />}
      {snapshot && activeTab === 'k8s' && <K8sPostureTab snapshot={snapshot} />}
      {snapshot && activeTab === 'auth' && <AuthTab snapshot={snapshot} />}
      {snapshot && activeTab === 'netpol' && <NetworkPolicyTab />}
      {snapshot && activeTab === 'events' && <EventsTab snapshot={snapshot} />}
    </div>
  );
}

// ─── Overview tab ───────────────────────────────────────────────────────

// ─── Table sorting ──────────────────────────────────────────────────────

/** What the SSH badge says, so the column sorts by it. */
const SSH_MODE_LABEL: Record<NodeSecuritySnapshot['ssh']['restrictionMode'], string> = {
  public: 'public',
  'mesh-only': 'mesh only',
  'trusted-only': 'trusted only',
  'mesh-and-trusted': 'mesh + trusted',
};

const listText = (items: ReadonlyArray<string | number>): string | null => (items.length > 0 ? items.join(', ') : null);
const meshProvider = (n: NodeSecuritySnapshot): string | null => (n.mesh.provider === 'none' ? null : n.mesh.provider);
const nodeNameOf = (n: NodeSecuritySnapshot): string => n.name;
const portsNodeNameOf = (p: PublicPortsPerNode): string => p.nodeName;

const OVERVIEW_NODE_SORT: SortAccessors<NodeSecuritySnapshot> = {
  ssh: (n) => SSH_MODE_LABEL[n.ssh.restrictionMode],
  mesh: meshProvider,
  critical: (n) => n.hardening.cisFindings.filter((f) => !f.passing && f.severity === 'critical').length,
  probe: (n) => n.lastUpdatedAt,
};

const SSH_NODE_SORT: SortAccessors<NodeSecuritySnapshot> = {
  ssh: (n) => SSH_MODE_LABEL[n.ssh.restrictionMode],
  port: (n) => n.ssh.sshdFlags.port,
  permitRootLogin: (n) => n.ssh.sshdFlags.permitRootLogin,
  passwordAuthentication: (n) => n.ssh.sshdFlags.passwordAuthentication,
  allowUsers: (n) => listText(n.ssh.sshdFlags.allowUsers),
  // "n/a" when fail2ban's state could not be read: no count to sort by.
  fail2ban: (n) => (n.fail2ban.dbPresent ? n.fail2ban.bannedNowCount : null),
};

const MESH_NODE_SORT: SortAccessors<NodeSecuritySnapshot> = {
  mesh: meshProvider,
  interfaceName: (n) => n.mesh.interfaceName,
  interfaceIp: (n) => n.mesh.interfaceIp,
  peerCount: (n) => n.mesh.peerCount,
  lastHandshake: (n) => n.mesh.lastHandshakeAgeSeconds,
};

const PUBLIC_PORTS_SORT: SortAccessors<PublicPortsPerNode> = {
  tcp: (p) => listText(p.tcp),
  udp: (p) => listText(p.udp),
};

const DB_ISOLATION_SORT: SortAccessors<DatabaseIsolationEntry> = {
  grantees: (d) => listText(d.connectGrantees),
};

interface PodListRow { namespace: string; name: string; reasons: ReadonlyArray<string> }
const POD_SORT: SortAccessors<PodListRow> = { reason: (p) => listText(p.reasons) };

const EVENT_SORT: SortAccessors<SecurityEvent> = {
  resource: (e) => `${e.resourceType}${e.resourceName ? ` · ${e.resourceName}` : ''}`,
};

/**
 * A node table sorted by the name each row shows — the operator's alias when
 * one is set, which is what `<NodeName>` renders.
 */
function useNodeSort<T>(rows: readonly T[], nameOf: (row: T) => string, accessors: SortAccessors<T>): UseSortableResult<T> {
  const nodeLabel = useNodeLabel();
  const withNode = useMemo<SortAccessors<T>>(
    () => ({ ...accessors, node: (r) => nodeLabel(nameOf(r)) }),
    [accessors, nameOf, nodeLabel],
  );
  return useSortable(rows, 'node', 'asc', withNode);
}

/** A posture-table header cell that sorts its table. */
function SortTh({ label, sortKey, sort, title }: {
  label: string;
  sortKey: string;
  title?: string;
  sort: { readonly sortKey: string; readonly sortDirection: SortDirection; readonly onSort: (key: string) => void };
}) {
  return (
    <SortableHeader
      label={label}
      sortKey={sortKey}
      currentKey={sort.sortKey}
      direction={sort.sortDirection}
      onSort={sort.onSort}
      padding="px-4 py-2"
      className="text-left"
      title={title}
    />
  );
}

function OverviewTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const nodeSort = useNodeSort(snapshot.nodes, nodeNameOf, OVERVIEW_NODE_SORT);
  const counts = useMemo(() => {
    let nodesPublicSSH = 0;
    let nodesWithFailingCritical = 0;
    let staleNodes = 0;
    for (const n of snapshot.nodes) {
      if (n.ssh.restrictionMode === 'public') nodesPublicSSH++;
      if (n.hardening.cisFindings.some((f) => !f.passing && f.severity === 'critical')) nodesWithFailingCritical++;
      if (n.stale) staleNodes++;
    }
    return { nodesPublicSSH, nodesWithFailingCritical, staleNodes };
  }, [snapshot]);

  return (
    <section className="space-y-4">
      {/* Top banner — surfaces the headline risks */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <SummaryCard
          variant={counts.nodesPublicSSH === 0 ? 'good' : 'bad'}
          icon={Lock}
          label="SSH publicly exposed"
          value={`${counts.nodesPublicSSH} of ${snapshot.nodes.length} nodes`}
          subtle={counts.nodesPublicSSH > 0 ? 'Run --ssh-via-mesh on affected nodes' : 'All nodes scoped'}
        />
        <SummaryCard
          variant={counts.nodesWithFailingCritical === 0 ? 'good' : 'bad'}
          icon={ShieldAlert}
          label="Critical CIS failures"
          value={`${counts.nodesWithFailingCritical} of ${snapshot.nodes.length} nodes`}
          subtle={counts.nodesWithFailingCritical > 0 ? 'See Node Hardening tab' : 'All critical checks pass'}
        />
        <SummaryCard
          variant={counts.staleNodes === 0 ? 'good' : 'warn'}
          icon={Clock}
          label="Stale probe reports"
          value={`${counts.staleNodes} of ${snapshot.nodes.length} nodes`}
          subtle={counts.staleNodes > 0 ? 'Probe pod may be down' : 'All probe reports < 5 min old'}
        />
      </div>

      {/* Per-node summary */}
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 text-sm font-medium text-gray-900 dark:text-gray-100">
          Nodes
        </div>
        <table className="min-w-full text-sm" data-testid="overview-nodes-table">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
            <tr>
              <SortTh label="Node" sortKey="node" sort={nodeSort} />
              <SortTh label="SSH" sortKey="ssh" sort={nodeSort} />
              <SortTh label="Mesh" sortKey="mesh" sort={nodeSort} />
              <SortTh label="Critical findings" sortKey="critical" sort={nodeSort} />
              <SortTh label="Probe" sortKey="probe" sort={nodeSort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {nodeSort.sortedData.map((n) => (
              <tr key={n.name}>
                <td className="px-4 py-2 font-medium text-gray-900 dark:text-gray-100"><NodeName name={n.name} /></td>
                <td className="px-4 py-2"><SshBadge mode={n.ssh.restrictionMode} /></td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.mesh.provider === 'none' ? '—' : n.mesh.provider}</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.hardening.cisFindings.filter((f) => !f.passing && f.severity === 'critical').length}</td>
                <td className="px-4 py-2">{n.stale ? <StaleBadge /> : <FreshBadge ts={n.lastUpdatedAt} />}</td>
              </tr>
            ))}
            {snapshot.nodes.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-gray-500 dark:text-gray-400">No probe reports yet — DaemonSet may still be rolling out.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Phase 2 cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {snapshot.calicoWg && (
          <Phase2Card
            icon={Network}
            title="Calico WireGuard (UDP/51821)"
            ok={snapshot.calicoWg.publicKeyAuthConfirmed}
            metric={`${snapshot.calicoWg.listeningNodes} / ${snapshot.calicoWg.totalNodes} nodes`}
            note="Pod-to-pod encryption (separate from operator SSH-via-mesh)"
          />
        )}
        {snapshot.auditLogHealth && (
          <Phase2Card
            icon={Activity}
            title="Audit log health"
            ok={!snapshot.auditLogHealth.gapSuspected && snapshot.auditLogHealth.rowCountMonotonic !== false}
            metric={
              snapshot.auditLogHealth.lastInsertAt
                ? `${snapshot.auditLogHealth.secondsSinceLastInsert ?? 0}s since last insert`
                : 'no inserts on record'
            }
            note={
              snapshot.auditLogHealth.rowCountMonotonic === false
                ? 'Row count went DOWN — possible audit-log tampering'
                : snapshot.auditLogHealth.gapSuspected
                  ? 'Gap suspected — audit logger may be down'
                  : `~${snapshot.auditLogHealth.rollingHourlyRate.toFixed(1)} rows/hour (7d avg)`
            }
          />
        )}
        <Phase2Card
          icon={ShieldAlert}
          title="TLS certs overdue for renewal"
          ok={snapshot.certExpiries.length === 0}
          metric={`${snapshot.certExpiries.length} certs`}
          note={snapshot.certExpiries.length > 0 ? `Soonest: ${snapshot.certExpiries[0].name} (${snapshot.certExpiries[0].daysRemaining}d)` : 'Every certificate is renewing on schedule'}
        />
        <Phase2Card
          icon={HardDrive}
          title="Backup targets"
          ok={snapshot.backupTargets.every((t) => t.encryptionAtRest && (t.daysSinceLastSnapshot ?? 0) < 7)}
          metric={`${snapshot.backupTargets.length} targets`}
          note={(() => {
            const unencrypted = snapshot.backupTargets.filter((t) => !t.encryptionAtRest).length;
            const stale = snapshot.backupTargets.filter((t) => (t.daysSinceLastSnapshot ?? 0) >= 7).length;
            if (unencrypted > 0) return `${unencrypted} target(s) unencrypted`;
            if (stale > 0) return `${stale} target(s) > 7d since last snapshot`;
            return 'All targets encrypted + recent';
          })()}
        />
        {snapshot.reservedHostnameCollisions.length > 0 && (
          <Phase2Card
            icon={AlertTriangle}
            title="Reserved hostname collisions"
            ok={false}
            metric={`${snapshot.reservedHostnameCollisions.length} attempts`}
            note="Tenant tried to register a reserved platform hostname (ADR-040)"
          />
        )}
        <DatabaseIsolationCard isolation={snapshot.databaseIsolation} />
      </div>

      <DatabaseIsolationTable isolation={snapshot.databaseIsolation} />
    </section>
  );
}

/**
 * Summary card for the connection-layer isolation of the platform's databases
 * (ROADMAP R36).
 *
 * Three states, not two. `null` means the CNPG primary could not be reached or
 * the read-back could not be parsed — it renders as "unknown", never as
 * "isolated". A posture card that shows a failed readout as the safe state is
 * strictly worse than no card at all.
 */
export function DatabaseIsolationCard({ isolation }: { isolation: SecurityHardeningSnapshot['databaseIsolation'] }) {
  if (!isolation) {
    return (
      <Phase2Card
        icon={Database}
        title="Database connection isolation"
        ok={false}
        metric="unknown"
        note="Could not read pg_database from the CNPG primary — this is not a clean bill of health"
      />
    );
  }
  const open = isolation.databases.filter((d) => d.publicConnect);
  const total = isolation.databases.length;
  const atRisk = isolation.atRisk.length;
  return (
    <Phase2Card
      icon={Database}
      title="Database connection isolation"
      ok={open.length === 0 && atRisk === 0}
      metric={`${total - open.length} / ${total} isolated`}
      note={
        atRisk > 0
          ? `${atRisk} connected role(s) cannot reconnect — grant CONNECT explicitly`
          : open.length > 0
            ? `PUBLIC still holds CONNECT on: ${open.map((d) => d.datname).join(', ')}`
            : 'Every database refuses PUBLIC; owners + metrics exporter granted'
      }
    />
  );
}

/**
 * Per-database detail.
 *
 * Rendered only when there is something an operator can act on — an open
 * database, a role about to be locked out, or an unreadable state. A table of
 * four green rows on every page load trains people to stop reading it.
 */
export function DatabaseIsolationTable({ isolation }: { isolation: SecurityHardeningSnapshot['databaseIsolation'] }) {
  const open = isolation?.databases.filter((d) => d.publicConnect) ?? [];
  const sort = useSortable(open, 'datname', 'asc', DB_ISOLATION_SORT);
  if (!isolation) return null;
  if (open.length === 0 && isolation.atRisk.length === 0) return null;

  return (
    <div
      className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 overflow-hidden"
      data-testid="db-isolation-detail"
    >
      <div className="px-4 py-2 text-sm font-medium text-amber-900 dark:text-amber-200 flex items-center gap-2">
        <Database size={14} />
        Database connection isolation — action needed
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="bg-amber-100/60 dark:bg-amber-900/30 text-amber-900 dark:text-amber-200 text-xs uppercase">
            <tr>
              <SortTh label="Database" sortKey="datname" sort={sort} />
              <SortTh label="Owner" sortKey="owner" sort={sort} />
              <th className="px-4 py-2 text-left">PUBLIC CONNECT</th>
              <SortTh label="Explicit CONNECT grantees" sortKey="grantees" sort={sort} />
            </tr>
          </thead>
          <tbody>
            {sort.sortedData.map((d) => (
              <tr key={d.datname} className="border-t border-amber-200 dark:border-amber-800">
                <td className="px-4 py-2 font-mono text-gray-900 dark:text-gray-100">{d.datname}</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-300">{d.owner}</td>
                <td className="px-4 py-2 text-amber-700 dark:text-amber-300">granted</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-300">
                  {d.connectGrantees.length > 0 ? d.connectGrantees.join(', ') : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isolation.atRisk.length > 0 && (
        <div className="px-4 py-3 border-t border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200">
          <span className="font-medium">Connected but cannot reconnect:</span>{' '}
          {isolation.atRisk.map((r) => `${r.usename} → ${r.datname}`).join(', ')}
          <div className="mt-1 text-amber-800/80 dark:text-amber-300/80">
            These sessions keep working until they reconnect, then fail. Grant CONNECT explicitly,
            or point the service at its own database.
          </div>
        </div>
      )}
      <div className="px-4 py-2 border-t border-amber-200 dark:border-amber-800 text-xs text-amber-800/80 dark:text-amber-300/80">
        The db-isolation converger re-applies this every 5 minutes; a row here that persists across
        two refreshes means the apply is failing — check the platform-api log for <code>db-isolation</code>.
      </div>
    </div>
  );
}

// ─── SSH tab ────────────────────────────────────────────────────────────

function SshTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const [openModalNode, setOpenModalNode] = useState<NodeSecuritySnapshot | null>(null);
  const [bannedNode, setBannedNode] = useState<NodeSecuritySnapshot | null>(null);
  const sort = useNodeSort(snapshot.nodes, nodeNameOf, SSH_NODE_SORT);
  return (
    <section className="space-y-4">
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <table className="min-w-full text-sm" data-testid="ssh-table">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
            <tr>
              <SortTh label="Node" sortKey="node" sort={sort} />
              <SortTh label="Mode" sortKey="ssh" sort={sort} />
              <SortTh label="Port" sortKey="port" sort={sort} />
              <SortTh label="PermitRootLogin" sortKey="permitRootLogin" sort={sort} />
              <SortTh label="PasswordAuth" sortKey="passwordAuthentication" sort={sort} />
              <SortTh label="AllowUsers" sortKey="allowUsers" sort={sort} />
              <SortTh label="fail2ban (banned)" sortKey="fail2ban" sort={sort} />
              <th className="px-4 py-2 text-left">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {sort.sortedData.map((n) => (
              <tr key={n.name}>
                <td className="px-4 py-2 font-medium text-gray-900 dark:text-gray-100"><NodeName name={n.name} /></td>
                <td className="px-4 py-2"><SshBadge mode={n.ssh.restrictionMode} /></td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.ssh.sshdFlags.port}</td>
                <td className="px-4 py-2"><SshdFlagCell value={n.ssh.sshdFlags.permitRootLogin} good="no" /></td>
                <td className="px-4 py-2"><SshdFlagCell value={n.ssh.sshdFlags.passwordAuthentication} good="no" /></td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.ssh.sshdFlags.allowUsers.join(', ') || <span className="text-gray-500 dark:text-gray-400">—</span>}</td>
                <td className="px-4 py-2"><Fail2banCell node={n} onOpen={() => setBannedNode(n)} /></td>
                <td className="px-4 py-2">
                  {n.ssh.restrictionMode === 'public' && (
                    <button
                      type="button"
                      onClick={() => setOpenModalNode(n)}
                      className="text-sm text-brand-600 hover:underline dark:text-brand-400"
                      data-testid={`ssh-lockdown-${n.name}`}
                    >
                      Restrict to mesh
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {bannedNode && <Fail2banModal node={bannedNode} onClose={() => setBannedNode(null)} />}

      {openModalNode && (
        <SshLockdownModal node={openModalNode} onClose={() => setOpenModalNode(null)} />
      )}
    </section>
  );
}

// ─── Mesh tab ───────────────────────────────────────────────────────────

function MeshTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const sort = useNodeSort(snapshot.nodes, nodeNameOf, MESH_NODE_SORT);
  return (
    <section className="space-y-4">
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <table className="min-w-full text-sm" data-testid="mesh-table">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
            <tr>
              <SortTh label="Node" sortKey="node" sort={sort} />
              <SortTh label="Provider" sortKey="mesh" sort={sort} />
              <SortTh label="Interface" sortKey="interfaceName" sort={sort} />
              <SortTh label="IP" sortKey="interfaceIp" sort={sort} />
              <SortTh label="Peers" sortKey="peerCount" sort={sort} />
              <SortTh label="Last handshake" sortKey="lastHandshake" sort={sort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {sort.sortedData.map((n) => (
              <tr key={n.name}>
                <td className="px-4 py-2 font-medium text-gray-900 dark:text-gray-100"><NodeName name={n.name} /></td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.mesh.provider === 'none' ? <span className="text-gray-500 dark:text-gray-400">none detected</span> : n.mesh.provider}</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.mesh.interfaceName ?? '—'}</td>
                <td className="px-4 py-2 font-mono text-xs text-gray-700 dark:text-gray-200">{n.mesh.interfaceIp ?? '—'}</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.mesh.peerCount ?? '—'}</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{n.mesh.lastHandshakeAgeSeconds !== null ? `${n.mesh.lastHandshakeAgeSeconds}s ago` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4">
        <h3 className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-3">Install mesh agent on a node</h3>
        <p className="text-xs text-gray-600 dark:text-gray-400 mb-3">
          The platform doesn't bundle these — install on each node manually, then run <code>insula bootstrap --ssh-via-mesh &lt;iface&gt;</code>.
        </p>
        <InstallSnippets />
      </div>
    </section>
  );
}

// ─── Firewall tab ───────────────────────────────────────────────────────

function OperatorTrustCard() {
  const { data: trust, isError } = useOperatorTrust();
  const add = useAddOperatorTrust();
  if (!trust) {
    // The card is safety-critical (lockout warning) — on error say so rather
    // than vanish. (No card during the brief initial load is fine.)
    if (isError) {
      return (
        <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-3 text-xs text-gray-500 dark:text-gray-400" data-testid="operator-trust-card">
          Could not determine whether your connection is in a trusted range.
        </div>
      );
    }
    return null;
  }
  if (trust.isTrusted) {
    return (
      <div className="rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 flex items-center gap-2" data-testid="operator-trust-card">
        <CheckCircle2 size={16} className="shrink-0" />
        <span>Your connection{trust.ip ? <> (<span className="font-mono">{trust.ip}</span>)</> : ''} is in a trusted range — a lockdown won’t lock you out.</span>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 px-4 py-3 text-sm text-amber-800 dark:text-amber-200" data-testid="operator-trust-card">
      <div className="flex items-start gap-2">
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        <div className="flex-1">
          <strong>Your current connection is not in any trusted range.</strong>
          <p className="mt-1 text-xs">
            {trust.ip
              ? <>You’re connecting from <span className="font-mono">{trust.ip}</span> (via {trust.source}). Locking down SSH or enabling L4 enforce could lock you out.</>
              : <>Your client IP couldn’t be determined (source: {trust.source}) — add a trusted range manually on the Cluster Network page.</>}
          </p>
          {add.isError && <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">{add.error?.message ?? 'Add failed'}</p>}
        </div>
        {trust.canAdd && (
          <button
            type="button"
            onClick={() => add.mutate()}
            disabled={add.isPending || add.isSuccess}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
            data-testid="operator-trust-add"
            title={`Adds ${trust.suggestedCidr} as a ClusterTrustedRange`}
          >
            {add.isPending ? <RefreshCw size={12} className="animate-spin" /> : <Plus size={12} />} Add my IP ({trust.suggestedCidr})
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The firewall drops untrusted connections without recording their source IPs
 * (`counter drop`, no log) — capturing those would mean continuous drop-logging
 * on public nodes. The actual denied source IPs the platform DOES track are
 * CrowdSec decisions, managed on Web Defense; this cross-link bridges there.
 * (R11 P2.3.1 — the firewall-drop-log version is intentionally not built.)
 */
function DeniedSourcesCrossLink() {
  // Everything CrowdSec is denying, community feed included — the default
  // (platform) read asks the LAPI for platform origins only. limit 1: only
  // the count is shown here.
  const { data } = useCrowdsecDecisions({ source: 'all', limit: 1 });
  const total = data?.data?.totalActive;
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-2.5 text-xs text-gray-600 dark:text-gray-400 flex flex-wrap items-center justify-between gap-2" data-testid="denied-sources-crosslink">
      <span>
        {typeof total === 'number'
          ? <><strong className="text-gray-900 dark:text-gray-100">{total}</strong> source IP{total === 1 ? '' : 's'} currently denied by CrowdSec.</>
          : <>Source IPs being denied are tracked by CrowdSec.</>}{' '}
        Review them or allow a wrongly-blocked one on Web Defense.
      </span>
      <Link to="/security/web-defense" className="shrink-0 inline-flex items-center gap-1 text-brand-600 dark:text-brand-400 hover:underline" data-testid="denied-sources-webdefense-link">
        Web Defense →
      </Link>
    </div>
  );
}

function FirewallTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const sort = useNodeSort(snapshot.firewall.publicPortsPerNode, portsNodeNameOf, PUBLIC_PORTS_SORT);
  return (
    <section className="space-y-4">
      <OperatorTrustCard />
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <Stat label="Firewall mode" value={snapshot.firewall.mode} />
        <Stat label="Trusted ranges (v4 / v6)" value={`${snapshot.firewall.trustedRangesV4Count} / ${snapshot.firewall.trustedRangesV6Count}`} />
        <Stat label="Cluster peers (v4 / v6)" value={`${snapshot.firewall.clusterPeersV4Count} / ${snapshot.firewall.clusterPeersV6Count}`} />
        <Stat label="Denied (last 60s)" value={snapshot.firewall.deniedCountWindow.available ? String(snapshot.firewall.deniedCountWindow.denies ?? 0) : 'unavailable'} />
      </div>
      <DeniedSourcesCrossLink />
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 text-sm font-medium text-gray-900 dark:text-gray-100">
          Public ports per node
        </div>
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
            <tr>
              <SortTh label="Node" sortKey="node" sort={sort} />
              <SortTh label="Public TCP" sortKey="tcp" sort={sort} />
              <SortTh label="Public UDP" sortKey="udp" sort={sort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {sort.sortedData.map((p) => (
              <tr key={p.nodeName}>
                <td className="px-4 py-2 font-medium text-gray-900 dark:text-gray-100"><NodeName name={p.nodeName} /></td>
                <td className="px-4 py-2 font-mono text-xs text-gray-700 dark:text-gray-200">{p.tcp.join(', ') || '—'}</td>
                <td className="px-4 py-2 font-mono text-xs text-gray-700 dark:text-gray-200">{p.udp.join(', ') || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-xs text-gray-600 dark:text-gray-400">
        Manage trusted ranges and pending peers on the{' '}
        <Link to="/security/network-trust" className="text-brand-600 hover:underline dark:text-brand-400">Network Trust</Link>{' '}
        page.
      </div>
    </section>
  );
}

// ─── Node Hardening tab ─────────────────────────────────────────────────

function HardeningTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const [hideInfo, setHideInfo] = useState(true);

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-gray-600 dark:text-gray-400">CIS-style checks evaluated on every probe loop ({snapshot.nodes.length} node{snapshot.nodes.length === 1 ? '' : 's'}).</p>
        <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200">
          <input
            type="checkbox"
            checked={hideInfo}
            onChange={(e) => setHideInfo(e.target.checked)}
            data-testid="hide-info-toggle"
          />
          Hide info-only checks
        </label>
      </div>
      {snapshot.nodes.map((n) => (
        <details key={n.name} open className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
          <summary className="px-4 py-3 cursor-pointer text-sm font-medium text-gray-900 dark:text-gray-100">
            <NodeName name={n.name} />
            <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">{n.hardening.osPretty} · kernel {n.hardening.kernelVersion}</span>
          </summary>
          <div className="px-4 pb-4 space-y-1">
            {n.hardening.cisFindings.filter((f) => !hideInfo || f.severity !== 'info').map((f) => (
              <FindingRow key={f.id} finding={f} />
            ))}
          </div>
        </details>
      ))}
    </section>
  );
}

// ─── K8s Posture tab ────────────────────────────────────────────────────

function K8sPostureTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const posture = snapshot.k8sPosture;
  const pssSort = useSortable<NamespacePss>(posture?.namespacePss ?? [], 'namespace', 'asc');
  if (!posture) {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700 p-4 text-sm">
        K8s posture data unavailable — backend could not list pods or namespaces. Check platform-api ServiceAccount RBAC.
      </div>
    );
  }
  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <Stat label="Total pods" value={String(posture.totalPodCount)} />
        <Stat label="Privileged pods" value={String(posture.privilegedPods.length)} />
        <Stat label="hostPath pods" value={String(posture.hostPathPods.length)} />
        <Stat label="hostNetwork pods" value={String(posture.hostNetworkPods.length)} />
      </div>

      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 text-sm font-medium text-gray-900 dark:text-gray-100">
          Namespace Pod Security Standard labels
        </div>
        <table className="min-w-full text-sm" data-testid="pss-table">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
            <tr>
              <SortTh label="Namespace" sortKey="namespace" sort={pssSort} />
              <SortTh label="Enforce" sortKey="enforceLevel" sort={pssSort} />
              <SortTh label="Warn" sortKey="warnLevel" sort={pssSort} />
              <SortTh label="Audit" sortKey="auditLevel" sort={pssSort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {pssSort.sortedData.map((ns) => (
              <tr key={ns.namespace}>
                <td className="px-4 py-2 font-mono text-xs text-gray-900 dark:text-gray-100">{ns.namespace}</td>
                <td className="px-4 py-2"><PssBadge level={ns.enforceLevel} /></td>
                <td className="px-4 py-2"><PssBadge level={ns.warnLevel} /></td>
                <td className="px-4 py-2"><PssBadge level={ns.auditLevel} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <PodListCard title="Privileged pods" pods={posture.privilegedPods} testid="privileged-pods-table" />
      <PodListCard title="hostPath users" pods={posture.hostPathPods} testid="hostpath-pods-table" />
      <PodListCard title="hostNetwork users" pods={posture.hostNetworkPods} testid="hostnet-pods-table" />
    </section>
  );
}

function PssBadge({ level }: { level: 'privileged' | 'baseline' | 'restricted' | 'unset' }) {
  if (level === 'restricted') return <Badge tone="good" icon={CheckCircle2}>restricted</Badge>;
  if (level === 'baseline') return <Badge tone="warn" icon={Info}>baseline</Badge>;
  if (level === 'privileged') return <Badge tone="bad" icon={XCircle}>privileged</Badge>;
  return <span className="text-xs text-gray-500 dark:text-gray-400">unset</span>;
}

function PodListCard({ title, pods, testid }: { title: string; pods: ReadonlyArray<PodListRow>; testid: string }) {
  const sort = useSortable(pods, 'namespace', 'asc', POD_SORT);
  if (pods.length === 0) {
    return (
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 text-sm text-gray-500 dark:text-gray-400">
        <span className="font-medium text-gray-900 dark:text-gray-100">{title}</span> — none.
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
      <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 text-sm font-medium text-gray-900 dark:text-gray-100">
        {title} ({pods.length})
      </div>
      <table className="min-w-full text-sm" data-testid={testid}>
        <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
          <tr>
            <SortTh label="Namespace" sortKey="namespace" sort={sort} />
            <SortTh label="Pod" sortKey="name" sort={sort} />
            <SortTh label="Reason" sortKey="reason" sort={sort} />
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
          {sort.sortedData.map((p) => (
            <tr key={`${p.namespace}/${p.name}`}>
              <td className="px-4 py-2 font-mono text-xs text-gray-700 dark:text-gray-200">{p.namespace}</td>
              <td className="px-4 py-2 text-gray-900 dark:text-gray-100">{p.name}</td>
              <td className="px-4 py-2 text-xs text-gray-700 dark:text-gray-200">{p.reasons.join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Auth tab ───────────────────────────────────────────────────────────

function AuthTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  const auth = snapshot.authPosture;
  if (!auth) {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700 p-4 text-sm">
        Authentication posture unavailable.
      </div>
    );
  }
  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <Stat label="Failed logins (24h)" value={String(auth.failedLogins24h)} />
        <Stat label="Failed logins (7d)" value={String(auth.failedLogins7d)} />
        <Stat
          label="Oldest active session"
          value={
            auth.oldestActiveSessionAgeSeconds !== null
              ? `${Math.floor(auth.oldestActiveSessionAgeSeconds / 3600)}h`
              : '—'
          }
        />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <Phase2Card
          icon={CheckCircle2}
          title="Dex OIDC"
          ok={auth.dexHealthy === true}
          metric={auth.dexHealthy === null ? 'not deployed' : auth.dexHealthy ? 'healthy' : 'degraded'}
          note="External identity provider for admin SSO"
        />
        <Phase2Card
          icon={CheckCircle2}
          title="oauth2-proxy"
          ok={auth.oauth2ProxyHealthy === true}
          metric={auth.oauth2ProxyHealthy === null ? 'not deployed' : auth.oauth2ProxyHealthy ? 'healthy' : 'degraded'}
          note="Forward-auth gate for admin-only Ingresses"
        />
      </div>
    </section>
  );
}

// ─── NetworkPolicy templates tab (Phase 2.4.1 — bulk apply) ────────────

function NetworkPolicyTab() {
  const { data, isLoading, isError } = useNetworkPolicyHardening();
  const [apply, setApply] = useState<NetworkPolicyTemplate | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);

  if (isLoading) return <div className="text-sm text-gray-500 dark:text-gray-400">Loading templates…</div>;
  if (isError || !data) {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700 p-4 text-sm text-amber-800 dark:text-amber-200">
        NetworkPolicy templates unavailable — could not read the cluster.
      </div>
    );
  }
  const templates = data.data;
  const appliedCount = (id: NetworkPolicyTemplateId) => data.coverage.filter((c) => c.templateId === id).length;
  const totalHardened = data.coverage.length;

  return (
    <section className="space-y-4">
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 text-sm text-gray-700 dark:text-gray-200 space-y-2">
        <p>
          Bulk-apply an <strong>egress-restricting</strong> NetworkPolicy to all tenant namespaces. Tenant
          pods can egress freely by default; these templates lock that down. <strong>This can break tenant
          apps that need outbound</strong> (external APIs, the mail relay) — apply deliberately.
        </p>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Opt a tenant out with the label <code className="font-mono">insula.host/netpol-hardening=optout</code>.
          Namespaces that already have a custom egress policy are skipped automatically. Apply previews the
          affected namespaces (dry-run) before writing anything.
        </p>
        <div className="flex items-center justify-between pt-1">
          <div className="text-xs text-gray-600 dark:text-gray-400" data-testid="netpol-coverage">
            <strong className="text-gray-900 dark:text-gray-100">{totalHardened}</strong> of {data.tenantNamespaceCount} tenant
            namespaces hardened · {data.optedOut.length} opted out
          </div>
          {totalHardened > 0 && (
            <button
              type="button"
              onClick={() => setRemoveOpen(true)}
              className="inline-flex items-center gap-1 rounded-md border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/20 px-2.5 py-1 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40"
              data-testid="netpol-remove-all"
            >
              <ShieldOff size={12} /> Remove all hardening…
            </button>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {templates.map((t) => (
          <div key={t.id} className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t.title}</h3>
              {appliedCount(t.id) > 0 && (
                <span className="rounded-full bg-brand-100 dark:bg-brand-900/40 px-2 py-0.5 text-xs font-medium text-brand-700 dark:text-brand-300">
                  {appliedCount(t.id)} active
                </span>
              )}
            </div>
            <p className="text-xs text-gray-600 dark:text-gray-400 mt-1 flex-1">{t.description}</p>
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-brand-600 dark:text-brand-400">Preview manifest</summary>
              <pre className="mt-1 overflow-x-auto rounded bg-gray-50 dark:bg-gray-900 p-2 text-[11px] leading-tight text-gray-700 dark:text-gray-300">{t.manifestPreview}</pre>
            </details>
            <button
              type="button"
              onClick={() => setApply(t)}
              className="mt-3 inline-flex items-center justify-center gap-1 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 px-3 py-1.5 text-xs font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/40"
              data-testid={`netpol-apply-${t.id}`}
            >
              <Network size={12} /> Apply to tenants…
            </button>
          </div>
        ))}
      </div>
      {apply && <NetpolApplyModal template={apply} onClose={() => setApply(null)} />}
      {removeOpen && <NetpolRemoveModal onClose={() => setRemoveOpen(false)} />}
    </section>
  );
}

function NetpolApplyModal({ template, onClose }: { template: NetworkPolicyTemplate; onClose: () => void }) {
  const dryRun = useApplyNetworkPolicyTemplate();
  const realApply = useApplyNetworkPolicyTemplate();
  const [typed, setTyped] = useState('');
  // Run the dry-run preview once when the modal opens.
  useEffect(() => {
    dryRun.mutate({ templateId: template.id, apply: false, excludeNamespaces: [] });
  }, []);
  const preview = dryRun.data;
  const result = realApply.data;
  const busy = dryRun.isPending || realApply.isPending;

  return (
    <div className="fixed inset-0 z-60 flex items-center justify-center bg-black/50 p-4" onClick={onClose} data-testid="netpol-apply-modal">
      <div className="w-full max-w-lg rounded-xl bg-white dark:bg-gray-800 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 px-6 py-4">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-gray-900 dark:text-gray-100">
            <AlertTriangle size={18} className="text-amber-500" /> Apply “{template.title}”
          </h2>
          <button onClick={onClose} className="rounded-md p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"><XCircle size={18} /></button>
        </div>
        <div className="px-6 py-5 space-y-4 text-sm">
          {result ? (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20 px-3 py-2.5 text-emerald-800 dark:text-emerald-200">
              Applied to <strong>{result.affectedNamespaces.length}</strong> namespace(s); {result.skipped.length} skipped.
            </div>
          ) : (
            <>
              <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-3 py-2.5 text-amber-800 dark:text-amber-200 text-xs">
                {template.description} Affected tenant pods will lose any outbound traffic this template doesn’t allow.
              </div>
              {dryRun.isPending && <p className="text-gray-500 dark:text-gray-400 text-xs">Computing affected namespaces…</p>}
              {preview && (
                <div className="space-y-2">
                  <p className="text-gray-700 dark:text-gray-200">
                    Will apply to <strong>{preview.affectedNamespaces.length}</strong> tenant namespace(s)
                    {preview.skipped.length > 0 && <> · <span className="text-gray-500 dark:text-gray-400">{preview.skipped.length} skipped (opt-out / custom egress)</span></>}.
                  </p>
                  {preview.affectedNamespaces.length > 0 && (
                    <pre className="max-h-32 overflow-y-auto rounded bg-gray-50 dark:bg-gray-900 p-2 text-[11px] text-gray-600 dark:text-gray-400" data-testid="netpol-affected-list">{preview.affectedNamespaces.join('\n')}</pre>
                  )}
                </div>
              )}
              {(dryRun.isError || realApply.isError) && (
                <div className="text-xs text-rose-600 dark:text-rose-400">{(realApply.error ?? dryRun.error)?.message ?? 'Request failed'}</div>
              )}
              <div>
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Type <code className="font-mono text-amber-600 dark:text-amber-400">APPLY</code> to confirm</label>
                <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} className="w-full rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-1.5 text-sm font-mono text-gray-900 dark:text-gray-100" data-testid="netpol-confirm-input" />
              </div>
            </>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded-md border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700">{result ? 'Close' : 'Cancel'}</button>
            {!result && (
              <button
                type="button"
                onClick={() => realApply.mutate({ templateId: template.id, apply: true, excludeNamespaces: [] })}
                disabled={typed.trim() !== 'APPLY' || busy || !preview || preview.affectedNamespaces.length === 0}
                className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                data-testid="netpol-apply-confirm"
              >
                {realApply.isPending && <RefreshCw size={14} className="animate-spin" />} Apply to {preview?.affectedNamespaces.length ?? 0} namespaces
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function NetpolRemoveModal({ onClose }: { onClose: () => void }) {
  const dryRun = useRemoveNetworkPolicyHardening();
  const realRemove = useRemoveNetworkPolicyHardening();
  const [typed, setTyped] = useState('');
  // Run the dry-run preview once when the modal opens.
  useEffect(() => {
    dryRun.mutate({ apply: false, excludeNamespaces: [] });
  }, []);
  const preview = dryRun.data;
  const result = realRemove.data;

  return (
    <div className="fixed inset-0 z-60 flex items-center justify-center bg-black/50 p-4" onClick={onClose} data-testid="netpol-remove-modal">
      <div className="w-full max-w-lg rounded-xl bg-white dark:bg-gray-800 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 px-6 py-4">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-gray-900 dark:text-gray-100"><ShieldOff size={18} className="text-red-500" /> Remove NetworkPolicy hardening</h2>
          <button onClick={onClose} className="rounded-md p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"><XCircle size={18} /></button>
        </div>
        <div className="px-6 py-5 space-y-4 text-sm">
          {result ? (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20 px-3 py-2.5 text-emerald-800 dark:text-emerald-200">
              Removed from <strong>{result.affectedNamespaces.length}</strong> namespace(s). Tenant egress is unrestricted again.
            </div>
          ) : (
            <>
              <p className="text-gray-700 dark:text-gray-200">
                Removes the platform-managed hardening policy from {preview ? <strong>{preview.affectedNamespaces.length}</strong> : '…'} tenant namespace(s). Custom operator policies are left untouched.
              </p>
              {(dryRun.isError || realRemove.isError) && (
                <div className="text-xs text-rose-600 dark:text-rose-400">{(realRemove.error ?? dryRun.error)?.message ?? 'Request failed'}</div>
              )}
              <div>
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Type <code className="font-mono text-red-600 dark:text-red-400">REMOVE</code> to confirm</label>
                <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} className="w-full rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-1.5 text-sm font-mono text-gray-900 dark:text-gray-100" data-testid="netpol-remove-confirm-input" />
              </div>
            </>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded-md border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700">{result ? 'Close' : 'Cancel'}</button>
            {!result && (
              <button
                type="button"
                onClick={() => realRemove.mutate({ apply: true, excludeNamespaces: [] })}
                disabled={typed.trim() !== 'REMOVE' || realRemove.isPending || !preview || preview.affectedNamespaces.length === 0}
                className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                data-testid="netpol-remove-confirm"
              >
                {realRemove.isPending && <RefreshCw size={14} className="animate-spin" />} Remove from {preview?.affectedNamespaces.length ?? 0} namespaces
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Events tab ─────────────────────────────────────────────────────────

function EventsTab({ snapshot }: { snapshot: SecurityHardeningSnapshot }) {
  // Newest first, as the snapshot lists them.
  const sort = useSortable(snapshot.recentEvents, 'occurredAt', 'desc', EVENT_SORT);
  return (
    <section className="space-y-3">
      <div className="flex justify-end">
        <Link
          to="/monitoring/audit-logs"
          className="text-xs text-brand-600 dark:text-brand-400 hover:underline inline-flex items-center gap-1"
          data-testid="events-tab-audit-logs-link"
        >
          View all in Audit Logs →
        </Link>
      </div>
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <table className="min-w-full text-sm" data-testid="events-table">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400 text-xs uppercase">
            <tr>
              <SortTh label={`When (${utcOffsetLabel()})`} sortKey="occurredAt" title={localZoneTitle()} sort={sort} />
              <SortTh label="Resource" sortKey="resource" sort={sort} />
              <SortTh label="Action" sortKey="action" sort={sort} />
              <SortTh label="Outcome" sortKey="outcome" sort={sort} />
              <SortTh label="Actor" sortKey="userId" sort={sort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {sort.sortedData.map((e) => (
              <tr key={`${e.occurredAt}-${e.resourceType}-${e.action}-${e.resourceName ?? ''}`}>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200 font-mono text-xs"><LocalTime iso={e.occurredAt} seconds /></td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{e.resourceType}{e.resourceName ? ` · ${e.resourceName}` : ''}</td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200">{e.action}</td>
                <td className="px-4 py-2"><OutcomeBadge outcome={e.outcome} /></td>
                <td className="px-4 py-2 text-gray-700 dark:text-gray-200 font-mono text-xs">{e.userId ?? '—'}</td>
              </tr>
            ))}
            {snapshot.recentEvents.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-gray-500 dark:text-gray-400">No recent security events.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ─── Sub-components ─────────────────────────────────────────────────────

function SshBadge({ mode }: { mode: NodeSecuritySnapshot['ssh']['restrictionMode'] }) {
  switch (mode) {
    case 'public':
      return <Badge tone="bad" icon={XCircle}>public</Badge>;
    case 'mesh-only':
      return <Badge tone="good" icon={Lock}>mesh only</Badge>;
    case 'trusted-only':
      return <Badge tone="good" icon={Lock}>trusted only</Badge>;
    case 'mesh-and-trusted':
      return <Badge tone="good" icon={Lock}>mesh + trusted</Badge>;
  }
}

function SshdFlagCell({ value, good }: { value: string | null; good: string }) {
  if (value === null) return <span className="text-gray-500 dark:text-gray-400">unset</span>;
  const ok = value.toLowerCase() === good.toLowerCase();
  return (
    <span className={ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
      {value}
    </span>
  );
}

function StaleBadge() {
  return <Badge tone="warn" icon={Clock}>stale &gt; 5min</Badge>;
}

function FreshBadge({ ts }: { ts: string | null }) {
  if (!ts) return <span className="text-gray-500 dark:text-gray-400">—</span>;
  const ageSec = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
  return <span className="text-xs text-gray-600 dark:text-gray-400">{ageSec}s ago</span>;
}

function OutcomeBadge({ outcome }: { outcome: 'success' | 'failure' | 'unknown' }) {
  if (outcome === 'success') return <Badge tone="good" icon={CheckCircle2}>success</Badge>;
  if (outcome === 'failure') return <Badge tone="bad" icon={XCircle}>failure</Badge>;
  return <Badge tone="warn" icon={Info}>unknown</Badge>;
}

function Badge({ tone, icon: Icon, children }: { tone: 'good' | 'bad' | 'warn'; icon: React.ComponentType<{ size?: number }>; children: React.ReactNode }) {
  const cls =
    tone === 'good'
      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-200'
      : tone === 'bad'
        ? 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-200'
        : 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-200';
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>
      <Icon size={12} />
      {children}
    </span>
  );
}

function SummaryCard({
  icon: Icon,
  label,
  value,
  subtle,
  variant,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  value: string;
  subtle: string;
  variant: 'good' | 'bad' | 'warn';
}) {
  const tone =
    variant === 'good'
      ? 'border-emerald-200 dark:border-emerald-700'
      : variant === 'bad'
        ? 'border-red-300 dark:border-red-700'
        : 'border-amber-300 dark:border-amber-700';
  return (
    <div className={`rounded-lg border ${tone} bg-white dark:bg-gray-800 p-4`}>
      <div className="flex items-center gap-2 text-gray-600 dark:text-gray-400 text-xs uppercase">
        <Icon size={14} />
        {label}
      </div>
      <div className="text-2xl font-semibold text-gray-900 dark:text-gray-100 mt-2">{value}</div>
      <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">{subtle}</div>
    </div>
  );
}

function Phase2Card({
  icon: Icon,
  title,
  ok,
  metric,
  note,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
  ok: boolean;
  metric: string;
  note: string;
}) {
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
          <Icon size={16} />
          {title}
        </div>
        {ok ? <CheckCircle2 size={16} className="text-emerald-500" /> : <AlertTriangle size={16} className="text-amber-500" />}
      </div>
      <div className="text-lg font-semibold text-gray-900 dark:text-gray-100 mt-2">{metric}</div>
      <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">{note}</div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
      <div className="text-xs uppercase text-gray-600 dark:text-gray-400">{label}</div>
      <div className="text-base font-semibold text-gray-900 dark:text-gray-100 mt-1">{value}</div>
    </div>
  );
}

function FindingRow({ finding }: { finding: CisFinding }) {
  const tone = severityTone(finding.severity);
  const Icon = finding.passing ? CheckCircle2 : XCircle;
  return (
    <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 last:border-0 py-2">
      <div className="flex items-center gap-2">
        <Icon size={14} className={finding.passing ? 'text-emerald-500' : tone.text} />
        <code className="text-xs text-gray-500 dark:text-gray-400">{finding.id}</code>
        <span className="text-sm text-gray-900 dark:text-gray-100">{finding.title}</span>
      </div>
      <div className="text-xs text-gray-500 dark:text-gray-400">
        observed: <code>{finding.observed}</code> · expected: <code>{finding.expected}</code>
      </div>
    </div>
  );
}

function severityTone(s: CisSeverity): { text: string } {
  switch (s) {
    case 'critical':
      return { text: 'text-red-600 dark:text-red-400' };
    case 'high':
      return { text: 'text-red-500 dark:text-red-300' };
    case 'medium':
      return { text: 'text-amber-500 dark:text-amber-300' };
    case 'low':
      return { text: 'text-blue-500 dark:text-blue-300' };
    default:
      return { text: 'text-gray-500 dark:text-gray-400' };
  }
}

// SkeletonLoader extracted to components/ui/SkeletonLoader.tsx.

// ─── Lockdown runbook modal ─────────────────────────────────────────────

function SshLockdownModal({ node, onClose }: { node: NodeSecuritySnapshot; onClose: () => void }) {
  const [typedHostname, setTypedHostname] = useState('');
  const [ackConsole, setAckConsole] = useState(false);
  // Require a concrete interface name — provider name alone is not
  // valid input for `insula bootstrap --ssh-via-mesh <iface>`. Without
  // an interfaceName the runbook can't generate a working command.
  const mesh = node.mesh.provider !== 'none' && node.mesh.interfaceName !== null ? node.mesh : null;
  const canReveal = mesh !== null && typedHostname === node.name && ackConsole;
  const command = mesh
    ? `sudo insula bootstrap \\\n  --rejoin \\\n  --ssh-via-mesh ${mesh.interfaceName}`
    : '';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-2xl rounded-lg bg-white dark:bg-gray-900 shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-700 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Restrict SSH to mesh on <NodeName name={node.name} /></h2>
          <button type="button" onClick={onClose} className="text-gray-500 dark:text-gray-400 hover:text-gray-700">✕</button>
        </div>
        <div className="px-5 py-4 space-y-4 text-sm">
          {mesh === null ? (
            <div className="rounded-md border border-red-300 bg-red-50 dark:bg-red-900/20 dark:border-red-700 p-3 text-red-700 dark:text-red-300">
              <strong>No mesh interface detected on this node.</strong> Enabling SSH-via-mesh would lock you out.
              Install one of NetBird / Tailscale / WireGuard on this node and let the probe re-detect (60s) before
              continuing.
            </div>
          ) : (
            <>
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700 p-3 text-amber-800 dark:text-amber-200">
                <strong>This command changes the host firewall.</strong> If your mesh isn't actually reachable from your
                workstation, you'll be locked out of SSH on this node. Confirm console / KVM / cloud-rescue access
                BEFORE running.
              </div>

              <ol className="list-decimal pl-5 space-y-2 text-gray-800 dark:text-gray-200">
                <li>Detected mesh interface: <code className="text-xs">{mesh.interfaceName ?? mesh.provider}</code> ({mesh.provider}) with IP <code className="text-xs">{mesh.interfaceIp ?? 'unknown'}</code>.</li>
                <li>Confirm your workstation can reach <code className="text-xs">{node.name}</code> via the mesh.</li>
                <li>Run the command below on the node. SSH service is NOT restarted — only the firewall rule is rewritten.</li>
                <li>Probe will re-publish within 60s. Refresh this page to confirm <code className="text-xs">SSH</code> badge flipped to <em>mesh + trusted</em>.</li>
              </ol>

              <div>
                <label className="block text-xs uppercase text-gray-600 dark:text-gray-400 mb-1">Type the node hostname to confirm</label>
                <input
                  type="text"
                  value={typedHostname}
                  onChange={(e) => setTypedHostname(e.target.value)}
                  placeholder={node.name}
                  className="w-full rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm"
                  data-testid="lockdown-confirm-input"
                />
              </div>
              <label className="flex items-start gap-2 text-sm text-gray-800 dark:text-gray-200">
                <input
                  type="checkbox"
                  checked={ackConsole}
                  onChange={(e) => setAckConsole(e.target.checked)}
                  className="mt-1"
                  data-testid="lockdown-ack-console"
                />
                I have verified I can access this node via console / KVM / cloud rescue if SSH-via-mesh fails.
              </label>

              {canReveal && (
                <div className="rounded-md border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-800 p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs uppercase text-gray-600 dark:text-gray-400">Run on <NodeName name={node.name} /></span>
                    <button
                      type="button"
                      onClick={() => void navigator.clipboard.writeText(command)}
                      className="inline-flex items-center gap-1 text-xs text-brand-600 hover:underline dark:text-brand-400"
                      data-testid="lockdown-copy-command"
                    >
                      <Copy size={12} /> Copy
                    </button>
                  </div>
                  <pre className="text-xs font-mono text-gray-900 dark:text-gray-100 whitespace-pre-wrap">{command}</pre>
                </div>
              )}
            </>
          )}
        </div>
        <div className="border-t border-gray-200 dark:border-gray-700 px-5 py-3 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800">
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function InstallSnippets() {
  return (
    <div className="space-y-3" data-testid="install-snippets">
      <details className="rounded-md border border-gray-200 dark:border-gray-700 p-3">
        <summary className="cursor-pointer text-sm font-medium text-gray-900 dark:text-gray-100">NetBird</summary>
        <pre className="mt-2 text-xs font-mono text-gray-700 dark:text-gray-200 whitespace-pre-wrap">{`curl -fsSL https://pkgs.netbird.io/install.sh | sh
netbird up --management-url https://<your-mgmt-url> --setup-key <KEY>`}</pre>
      </details>
      <details className="rounded-md border border-gray-200 dark:border-gray-700 p-3">
        <summary className="cursor-pointer text-sm font-medium text-gray-900 dark:text-gray-100">Tailscale</summary>
        <pre className="mt-2 text-xs font-mono text-gray-700 dark:text-gray-200 whitespace-pre-wrap">{`curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --auth-key=<KEY>`}</pre>
      </details>
      <details className="rounded-md border border-gray-200 dark:border-gray-700 p-3">
        <summary className="cursor-pointer text-sm font-medium text-gray-900 dark:text-gray-100">WireGuard (self-hosted)</summary>
        <pre className="mt-2 text-xs font-mono text-gray-700 dark:text-gray-200 whitespace-pre-wrap">{`# Debian/Ubuntu
apt-get install -y wireguard
# Put your config at /etc/wireguard/wg0.conf, then:
systemctl enable --now wg-quick@wg0`}</pre>
      </details>
    </div>
  );
}

// ─── WAF Events tab ─────────────────────────────────────────────────────
//
// Cluster-wide view of ModSec/CRS events from the waf_logs table. Includes
// admin/api/client-host events that have no per-tenant ingress_route — those
// are invisible in the per-route /tenants/.../waf-logs endpoint and were the
// motivation for this tab (e.g. the 930120 LFI FP on POST
// /admin/system-backup/dr-drill/runs).

// SEVERITY_OPTIONS / SCOPE_OPTIONS / SINCE_OPTIONS — moved with the
// WAF tab extraction to components/security/web-defense-tabs.tsx.

// useDebouncedValue extracted to hooks/use-debounced-value.ts.


// ─── fail2ban (SSH brute-force bans) ────────────────────────────────────

/** Compact cell: "N now · M/24h" linking to the banned-IP modal. */
function Fail2banCell({ node, onOpen }: { node: NodeSecuritySnapshot; onOpen: () => void }) {
  const f = node.fail2ban;
  if (!f.dbPresent) {
    return (
      <span
        className="text-xs text-gray-500 dark:text-gray-400"
        title={f.readError ?? 'fail2ban data unavailable'}
        data-testid={`fail2ban-na-${node.name}`}
      >
        n/a
      </span>
    );
  }
  if (f.bannedNowCount === 0) {
    return <span className="text-xs text-gray-500 dark:text-gray-400" data-testid={`fail2ban-zero-${node.name}`}>0 now · {f.bansLast24h}/24h</span>;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex items-center gap-1 rounded-full bg-red-50 dark:bg-red-900/20 px-2 py-0.5 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40"
      data-testid={`fail2ban-open-${node.name}`}
    >
      <Ban size={12} /> {f.bannedNowCount} now · {f.bansLast24h}/24h
    </button>
  );
}

/** Banned-IP list modal. The "Ban permanently (firewall)" action is wired
 *  to the Network Trust blacklist endpoint in a follow-up PR; until then
 *  the list is read-only. */
function Fail2banModal({ node, onClose }: { node: NodeSecuritySnapshot; onClose: () => void }) {
  const f = node.fail2ban;
  // The probe lists the newest ban first.
  const sort = useSortable<Fail2banBannedIp>(f.currentlyBanned, 'bannedAt', 'desc');
  const head = { currentKey: sort.sortKey, direction: sort.sortDirection, onSort: sort.onSort, padding: 'py-1' } as const;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-2xl rounded-lg bg-white dark:bg-gray-900 shadow-xl" data-testid="fail2ban-modal">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-700 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
            fail2ban bans on <NodeName name={node.name} />
            <span className="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">
              {f.bannedNowCount} active · {f.bansLast24h} in 24h · {f.bansTotal} all-time
            </span>
          </h2>
          <button type="button" onClick={onClose} className="text-gray-500 dark:text-gray-400 hover:text-gray-700">✕</button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto px-5 py-4">
          {f.currentlyBanned.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">No IPs are currently banned.</p>
          ) : (
            <table className="min-w-full text-sm" data-testid="fail2ban-banned-table">
              <thead className="text-gray-500 dark:text-gray-400 text-xs uppercase">
                <tr>
                  <SortableHeader label="IP" sortKey="ip" className="text-left" {...head} />
                  <SortableHeader label="Jail" sortKey="jail" className="text-left" {...head} />
                  <SortableHeader label="Banned" sortKey="bannedAt" className="text-left" {...head} />
                  <SortableHeader label="Expires" sortKey="expiresAt" className="text-left" {...head} />
                  <SortableHeader label="Bans" sortKey="banCount" className="text-right" {...head} />
                  <th className="py-1 text-right" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {sort.sortedData.map((b) => (
                  <tr key={`${b.jail}:${b.ip}`}>
                    <td className="py-1.5 font-mono text-gray-900 dark:text-gray-100">{b.ip}</td>
                    <td className="py-1.5 text-gray-600 dark:text-gray-300">{b.jail}</td>
                    <td className="py-1.5 text-gray-600 dark:text-gray-300">{b.bannedAt ? new Date(b.bannedAt).toLocaleString() : '—'}</td>
                    <td className="py-1.5 text-gray-600 dark:text-gray-300">{b.expiresAt ? new Date(b.expiresAt).toLocaleString() : <span className="text-red-600 dark:text-red-400">permanent</span>}</td>
                    <td className="py-1.5 text-right text-gray-600 dark:text-gray-300">{b.banCount}</td>
                    <td className="py-1.5 text-right">
                      <Link
                        to={`/security/network-trust/blacklist?prefill=${encodeURIComponent(b.ip)}`}
                        className="text-xs text-red-600 hover:underline dark:text-red-400"
                        data-testid={`ban-permanently-${b.ip}`}
                      >
                        Ban permanently
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="border-t border-gray-200 dark:border-gray-700 px-5 py-3 text-xs text-gray-500 dark:text-gray-400">
          fail2ban auto-expires these bans (default 1h). To block an IP or range permanently at the host
          firewall, use <strong>Network Trust → Blacklist</strong>.
        </div>
      </div>
    </div>
  );
}

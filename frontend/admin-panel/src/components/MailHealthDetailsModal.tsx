/**
 * Full mail-server health drill-down modal.
 *
 * Opened from MailHealthBanner via "View full details". Shows every
 * probe (cluster-internal: pod / jmap / rocksdb / cert / tcp +
 * external deliverability: forward DNS / reverse DNS / DNSBL / cert
 * SAN match / SMTP banner) with severity icons and — critically —
 * remediation text on failures.
 *
 * Layout:
 *   - Cluster section (5 existing probes, terse rows reusing the
 *     same shape as the banner for visual continuity)
 * - Deliverability section: grouped by
 *     sub-probe with expected/actual/remediation cards
 *   - Mail endpoints section: the node/address set every per-node check
 *     ran against (placement + port exposure), incl. untested standbys
 *
 * The deliverability section degrades gracefully: if the backend
 * doesn't emit `components.deliverability` (older build), the section
 * is omitted entirely instead of showing empty rows.
 */

import { useEffect, useMemo } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Globe,
  HardDrive,
  Info,
  Loader2,
  Mail,
  Network,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useMailHealth, useRefreshMailHealth } from '@/hooks/use-mail-health';
import { timeAgo } from './MailHealthBanner';
import MailEndpointsSection from './MailEndpointsSection';
import NodeName from '@/components/nodes/NodeName';
import { standbyFailureText } from './email/standby-failure-text';
import { useNodeLabel, useNodeText } from '@/hooks/use-node-labels';
import { formatVolumeBytes } from '@/lib/format-bytes';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import OutboundMailPorts from '@/components/nodes/OutboundMailPorts';
import { useSortable, type SortAccessors } from '@insula/ui-shared/hooks/use-sortable';
import type {
  DeliverabilityProbeSeverity,
  MailHealthBlocklistProbe,
  MailHealthCertComponent,
  MailHealthDeliverabilityComponent,
  MailHealthExposureComponent,
  MailHealthOutboundComponent,
  MailHealthStandbyComponent,
  MailHealthStorageComponent,
  MailHealthJmapComponent,
  MailHealthPodComponent,
  MailHealthResponse,
  MailHealthReverseDnsProbe,
  MailHealthRocksdbComponent,
  MailHealthTcpComponent,
} from '@insula/api-contracts';

interface MailHealthDetailsModalProps {
  readonly onClose: () => void;
}

export default function MailHealthDetailsModal({ onClose }: MailHealthDetailsModalProps) {
  const { data, isLoading, isError, error } = useMailHealth();
  const refresh = useRefreshMailHealth();
  const r = data?.data;

  // Escape closes the modal. Window-level listener so keyboard users
  // get an immediate exit even when focus is not yet inside the modal
  // (e.g. opened via mouse click on the banner). Cleanup on unmount.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-60 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mail-health-details-modal-title"
      data-testid="mail-health-details-modal"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-5xl rounded-xl bg-white dark:bg-gray-800 shadow-xl max-h-[92vh] flex flex-col">
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-3">
          <h2
            id="mail-health-details-modal-title"
            className="flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-gray-100"
          >
            <Shield size={16} /> Mail-server health — full probe details
          </h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => refresh.mutate()}
              disabled={refresh.isPending}
              data-testid="mail-health-details-refresh"
              className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 dark:border-gray-600 px-2.5 py-1 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            >
              {refresh.isPending ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              Re-check
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
              data-testid="mail-health-details-close"
              aria-label="Close"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {isLoading ? (
            <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
              <Loader2 size={14} className="animate-spin" /> Probing mail-server health…
            </div>
          ) : isError || !r ? (
            <div className="rounded-md border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-4 text-sm text-red-700 dark:text-red-300">
              <div className="font-medium">Health probe failed</div>
              <div className="text-xs mt-1 opacity-80">
                {error instanceof Error ? error.message : 'Could not reach /admin/mail/health.'}
              </div>
            </div>
          ) : (
            <DetailsContent r={r} />
          )}
        </div>
      </div>
    </div>
  );
}

function DetailsContent({ r }: { readonly r: MailHealthResponse }) {
  // Plain function call: counts is a small object built from 5 integer
  // adds. useMemo overhead would dwarf the computation, and would also
  // mislead future readers into thinking this is expensive.
  const counts = rollupDeliverabilityCounts(r.components.deliverability);
  return (
    <>
      <Headline r={r} counts={counts} />

      <Section title="Cluster" icon={<Server size={14} />}>
        <PodCard data={r.components.pod} />
        <JmapCard data={r.components.jmap} />
        <RocksdbCard data={r.components.rocksdb} />
        <CertCard data={r.components.cert} />
        <TcpCard data={r.components.tcp} />
        {r.components.exposure && r.components.exposure.status !== 'not_implemented' && (
          <ExposureCard data={r.components.exposure} />
        )}
      </Section>

      <Section title="Capacity" icon={<HardDrive size={14} />}>
        <StandbyCard data={r.components.standby} />
        <StorageCard data={r.components.storage} />
      </Section>

      <Section title="Outbound delivery" icon={<Network size={14} />}>
        <OutboundCard data={r.components.outbound} />
      </Section>

      {r.endpoints && (
        <Section title="Mail endpoints (what is tested)" icon={<Network size={14} />}>
          <MailEndpointsSection endpoints={r.endpoints} exposure={r.components.exposure} />
        </Section>
      )}

      {r.components.deliverability && (
        <Section title="Deliverability (external)" icon={<Globe size={14} />}>
          <DeliverabilitySection d={r.components.deliverability} />
        </Section>
      )}

      <div className="text-xs text-gray-500 dark:text-gray-400 pt-2 border-t border-gray-100 dark:border-gray-700">
        Checked {timeAgo(r.checkedAt)} • Backend cache window {r.cachedFor}s • Re-check bypasses cache.
      </div>
    </>
  );
}

function Headline({ r, counts }: { readonly r: MailHealthResponse; readonly counts: ReturnType<typeof rollupDeliverabilityCounts> }) {
  const tone = r.healthy ? 'ok' : 'fail';
  const Icon = r.healthy ? CheckCircle2 : AlertTriangle;
  const bg = r.healthy
    ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20'
    : 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20';
  const fg = r.healthy ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300';
  return (
    <div className={`rounded-md border ${bg} px-4 py-3 flex items-start gap-3`}>
      <Icon size={18} className={`mt-0.5 shrink-0 ${tone === 'ok' ? 'text-emerald-500' : 'text-red-500'}`} />
      <div className="flex-1 min-w-0">
        <div className={`text-sm font-semibold ${fg}`}>
          {r.healthy ? 'Mail server: OK' : 'Mail server: DEGRADED'}
        </div>
        {counts.total > 0 && (
          <div className="text-xs text-gray-600 dark:text-gray-400 mt-1">
            Deliverability:{' '}
            <span className="text-emerald-600 dark:text-emerald-400">{counts.ok} ok</span>
            {counts.warning > 0 && <> • <span className="text-amber-600 dark:text-amber-400">{counts.warning} warning</span></>}
            {counts.fail > 0 && <> • <span className="text-red-600 dark:text-red-400">{counts.fail} fail</span></>}
            {counts.advisory > 0 && <> • <span className="text-gray-500 dark:text-gray-400">{counts.advisory} advisory</span></>}
            {counts.skipped > 0 && <> • <span className="text-gray-500 dark:text-gray-400">{counts.skipped} skipped</span></>}
          </div>
        )}
      </div>
    </div>
  );
}

function Section({ title, icon, children }: { readonly title: string; readonly icon: React.ReactNode; readonly children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
        {icon} {title}
      </h3>
      <div className="space-y-2">
        {children}
      </div>
    </section>
  );
}

// ── Cluster probe cards ────────────────────────────────────────────────

function PodCard({ data }: { readonly data: MailHealthPodComponent }) {
  return (
    <ProbeCard
      title="Pod readiness"
      severity={severityFromHealthy(data.healthy)}
      assertion="Stalwart pod exists + container is ready"
      actual={
        data.podName
          ? `${data.podName} on ${data.node ?? '?'} • ${data.phase ?? '?'} • ${data.containerReady ? 'ready' : 'not ready'}` +
            (typeof data.restartCount === 'number' && data.restartCount > 0 ? ` • ${data.restartCount} restarts` : '') +
            (data.initContainerStatus ? ` • ${data.initContainerStatus}` : '')
          : 'No Stalwart pod found'
      }
      expected="podName set, phase=Running, containerReady=true"
      error={data.error}
      remediation={
        data.healthy
          ? null
          : `kubectl describe pod -n mail -l app=stalwart-mail to inspect events. ` +
            'If init-container is stuck, check restore-state job and PVC binding. ' +
            'If CrashLoopBackOff, check Stalwart logs for RocksDB lock errors.'
      }
    />
  );
}

function JmapCard({ data }: { readonly data: MailHealthJmapComponent }) {
  return (
    <ProbeCard
      title="JMAP responsiveness"
      severity={severityFromHealthy(data.healthy)}
      assertion="Stalwart JMAP endpoint answers within 5s"
      actual={
        data.durationMs !== null
          ? `${data.durationMs}ms${data.serverName ? ` (${data.serverName}${data.serverVersion ? ` ${data.serverVersion}` : ''})` : ''}`
          : 'no response'
      }
      expected="HTTP 200 with valid JMAP session payload"
      error={data.error}
      remediation={
        data.healthy
          ? null
          : 'Pod may be up but Stalwart is not serving JMAP. Check the JMAP listener config (jmap.k8s-platform.test ' +
            'or per-cluster) and the stalwart-mgmt Service. If JMAP 401s, the platform-api stalwart-admin-creds Secret ' +
            'is out of sync with the principal stored in RocksDB.'
      }
    />
  );
}

function RocksdbCard({ data }: { readonly data: MailHealthRocksdbComponent }) {
  if (data.status === 'not_implemented') {
    return <ProbeCard title="RocksDB datastore" severity="skipped" assertion="RocksDB CURRENT + LOCK files exist in /var/lib/stalwart/data" actual="probe not implemented" expected={null} error={null} remediation={null} />;
  }
  return (
    <ProbeCard
      title="RocksDB datastore"
      severity={severityFromHealthy(data.healthy)}
      assertion="CURRENT + LOCK present in /var/lib/stalwart/data"
      actual={
        `CURRENT ${data.currentFile === true ? '✓' : data.currentFile === false ? '✗' : '?'} • ` +
        `LOCK ${data.lockFile === true ? '✓' : data.lockFile === false ? '✗' : '?'}`
      }
      expected="both present"
      error={data.error}
      remediation={
        data.healthy
          ? null
          : data.currentFile === false
            ? 'CURRENT missing — RocksDB has not been initialised. Check restore-state job logs and the Stalwart ' +
              'container init sequence. If this is a fresh install, the data PVC may have been replaced.'
            : data.lockFile === false
              ? 'LOCK missing — RocksDB is not open. Stalwart may have crashed mid-boot. Check pod logs.'
              : 'Run `kubectl exec -n mail <pod> -c stalwart -- ls -la /var/lib/stalwart/data` and compare with a healthy install.'
      }
    />
  );
}

function CertCard({ data }: { readonly data: MailHealthCertComponent }) {
  if (data.status === 'not_implemented') {
    return <ProbeCard title="TLS certs" severity="skipped" assertion="Each implicit-TLS port serves a valid cert" actual="no mail hostname configured" expected={null} error={null} remediation="Set Webmail Settings → Mail server hostname to enable cert probes." />;
  }
  const minDays = data.ports.reduce<number | null>((acc, p) => {
    if (p.daysUntilExpiry === null) return acc;
    return acc === null ? p.daysUntilExpiry : Math.min(acc, p.daysUntilExpiry);
  }, null);
  return (
    <ProbeCard
      title="TLS certs"
      severity={severityFromHealthy(data.healthy)}
      assertion="Each implicit-TLS mail port serves a valid cert (smtps/imaps)"
      actual={
        data.ports.length > 0
          ? `ports ${data.ports.map((p) => p.port).join(', ')}` +
            (minDays !== null ? ` • min ${minDays}d to expiry` : '') +
            (data.ports[0]?.issuer ? ` • issued by ${data.ports[0].issuer}` : '')
          : 'no ports probed'
      }
      expected=">= 14d until expiry, issuer trusted by major browsers"
      error={data.error}
      remediation={
        data.healthy
          ? null
          : (minDays !== null && minDays < 14
              ? `Cert expires in ${minDays} days. Check cert-manager Certificate resource in namespace mail; ` +
                'verify ClusterIssuer is reachable and not rate-limited.'
              : 'TLS handshake failed on one or more ports. Check Stalwart\'s listener config in JMAP ' +
                'and cert-manager pod logs.')
      }
    />
  );
}

function TcpCard({ data }: { readonly data: MailHealthTcpComponent }) {
  if (data.status === 'not_implemented') {
    return <ProbeCard title="TCP reachability" severity="skipped" assertion="Mail ports accept TCP from inside the cluster" actual="probe not implemented" expected={null} error={null} remediation={null} />;
  }
  const reachable = data.ports.filter((p) => p.reachable);
  const unreachable = data.ports.filter((p) => !p.reachable);
  return (
    <ProbeCard
      title="TCP reachability"
      severity={severityFromHealthy(data.healthy)}
      assertion="Every mail port (25/465/587/143/993/4190) accepts TCP from inside the cluster"
      actual={
        `${reachable.length}/${data.ports.length} reachable` +
        (unreachable.length > 0 ? ` • blocked: ${unreachable.map((p) => p.port).join(', ')}` : '')
      }
      expected="all ports reachable"
      error={data.error}
      remediation={
        data.healthy
          ? null
          : `Ports ${unreachable.map((p) => p.port).join(', ')} not reachable. Most common cause: NetworkPolicy ` +
            'on namespace mail denies ingress from platform; check `kubectl get netpol -n mail`. Second most ' +
            'common: haproxy DaemonSet not running on this node — check `kubectl get ds -n mail haproxy-mail`.'
      }
    />
  );
}

function ExposureCard({ data }: { readonly data: MailHealthExposureComponent }) {
  const ok = data.nodes.filter((n) => n.error === null);
  return (
    <ProbeCard
      title="Mail port exposure"
      severity={severityFromHealthy(data.healthy)}
      assertion="Every mail endpoint node runs a Ready publisher (Stalwart hostPort / haproxy) for every mail port"
      actual={
        data.nodes.length > 0
          ? `${ok.length}/${data.nodes.length} endpoint node(s) publishing: ` +
            data.nodes.map((n) => `${n.node} (${n.exposure}) ${n.error === null ? 'ok' : 'FAIL'}`).join(', ')
          : 'no endpoint nodes'
      }
      expected="all endpoint nodes publish all mail ports"
      error={data.error}
      remediation={
        data.healthy
          ? null
          : 'See the Mail endpoints table below for the failing node. hostPort: check the Stalwart pod and ' +
            'the port-exposure task. haproxy: `kubectl get pods -n mail -l app.kubernetes.io/component=stalwart-haproxy -o wide` ' +
            'and the insula.host/mail-haproxy node label.'
      }
    />
  );
}

function ageText(seconds: number): string {
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)} min`;
}

function firstCopyText(state: 'preparing' | 'not_running' | 'overdue', standbyFor: number): string {
  if (state === 'not_running') return `first copy not started: its copier is not running (a standby for ${ageText(standbyFor)})`;
  if (state === 'overdue') return `first copy not finished after ${ageText(standbyFor)}`;
  return `first copy in progress (a standby for ${ageText(standbyFor)})`;
}

function StandbyCard({ data }: { readonly data: MailHealthStandbyComponent | undefined }) {
  const nodeLabel = useNodeLabel();
  const nodeText = useNodeText();
  if (!data || data.status === 'not_implemented') {
    return (
      <ProbeCard
        title="Standby copies"
        severity="skipped"
        assertion="Each standby node holds a recent complete copy of the mail data"
        actual={data ? 'no node is labelled for mail standby' : 'not reported by this backend'}
        expected={null}
        error={null}
        remediation={null}
      />
    );
  }
  const limit = Math.round(data.maxAgeSeconds / 60);
  return (
    <ProbeCard
      title="Standby copies"
      severity={severityFromHealthy(data.healthy)}
      assertion="Each standby node holds a recent complete copy of the mail data"
      actual={data.nodes.length > 0
        ? data.nodes.map((n) => `${nodeLabel(n.node)}: `
          + (n.firstCopySince
            // A node that just became a standby (a standby move) makes its first copy.
            ? firstCopyText(n.firstCopy ?? 'preparing', Math.max(0, Math.round((Date.now() - Date.parse(n.firstCopySince)) / 1000)))
            : n.ageSeconds === null ? 'no complete copy yet' : `copy ${ageText(n.ageSeconds)} old`)
          + (n.durationSeconds !== null ? ` (last sync took ${ageText(Math.round(n.durationSeconds))})` : '')
          // Why it is not refreshed, as the copier reported it.
          + (n.lastFailure ? ` — ${standbyFailureText(n.lastFailure)}` : '')).join(' • ')
        : 'no standby nodes'}
      expected={`a copy younger than ${limit} min on every standby node`}
      error={data.error === null ? null : nodeText(data.error)}
      remediation={data.healthy
        ? null
        : data.nodes.some((n) => !n.fresh && n.lastFailure)
          ? 'The copier\'s passes fail, so the copy is not refreshed: the reason is under Actual. Fix that cause and '
            + 'the next pass (within 5 minutes) catches up. The usual ones: a file the rsync sidecar of the mail pod cannot '
            + 'open, a sidecar that refuses the connection, too little disk on the standby. The standby keeps its previous '
            + 'complete copy meanwhile, and a failover would restore that. More in the standby pod logs '
            + '(`kubectl -n mail logs ds/mail-stack-standby-replicate`).'
          : 'A sync is probably still running: a large import, or the mail store rewriting its files, makes one '
            + 'long. The standby keeps its previous complete copy meanwhile, and a failover would restore that. '
            + 'If the copy keeps ageing, read the standby pod logs (`kubectl -n mail logs ds/mail-stack-standby-replicate`) '
            + 'and check that the active mail pod answers on its rsync sidecar; a slow link may need the sync speed limit '
            + 'raised or removed (ConfigMap mail-standby-settings).'}
    />
  );
}

function StorageCard({ data }: { readonly data: MailHealthStorageComponent | undefined }) {
  const nodeLabel = useNodeLabel();
  const nodeText = useNodeText();
  if (!data || data.status === 'not_implemented') {
    return (
      <ProbeCard
        title="Disk headroom"
        severity="skipped"
        assertion="Every mail node has free space at least the size of its mail data"
        actual={data ? 'free space or mail size not known yet' : 'not reported by this backend'}
        expected={null}
        error={null}
        remediation={null}
      />
    );
  }
  const size = (b: number | null) => (b === null ? '?' : formatVolumeBytes(b));
  return (
    <ProbeCard
      title="Disk headroom"
      severity={severityFromHealthy(data.healthy)}
      assertion="Every mail node has free space at least the size of its mail data"
      actual={data.nodes.map((n) => `${nodeLabel(n.node)} (${n.role}): ${size(n.freeBytes)} free, ${size(n.mailBytes)} mail`).join(' • ')}
      expected="free space ≥ mail data on the active and every standby node"
      error={data.error === null ? null : nodeText(data.error)}
      remediation={data.healthy
        ? null
        : 'Free disk space on that node or grow its disk. The mail store periodically rewrites its message files '
          + 'and holds the old and new files until it finishes, so for a while it needs about twice its size.'}
    />
  );
}

const OUTBOUND_ROLE: Record<MailHealthOutboundComponent['nodes'][number]['role'], string> = {
  primary: 'primary',
  secondary: 'secondary',
  tertiary: 'tertiary',
  active: 'active',
};

/**
 * Outbound port 25 from every mail placement node, with all three mail ports
 * per node as pills (hover = what each target answered). A provider can block
 * the port on a node where nothing on the node shows it.
 */
function OutboundCard({ data }: { readonly data: MailHealthOutboundComponent | undefined }) {
  const nodeLabel = useNodeLabel();
  const nodeText = useNodeText();
  const assertion = 'Every mail node — primary, secondary, tertiary — can open outbound TCP 25 to other mail servers';
  if (!data || data.status === 'not_implemented') {
    return (
      <div data-testid="mail-health-outbound">
        <ProbeCard
          title="Outbound mail ports"
          severity="skipped"
          assertion={assertion}
          actual={data ? 'no mail node has reported an outbound check yet (the security-probe checks every 15 min)' : 'not reported by this backend'}
          expected={null}
          error={null}
          remediation={null}
        />
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid="mail-health-outbound">
      <ProbeCard
        title="Outbound mail ports"
        severity={severityFromHealthy(data.healthy)}
        assertion={assertion}
        actual={data.nodes.map((n) => `${nodeLabel(n.node)} (${OUTBOUND_ROLE[n.role]}${n.active ? ', mail server here' : ''}): `
          + `${data.deliveryPort} ${n.delivery === 'unknown' ? (n.checkedAt === null ? 'not checked' : n.stale ? 'stale' : 'unknown') : n.delivery}`).join(' • ')}
        expected={`port ${data.deliveryPort} open on every mail node`}
        error={data.error === null ? null : nodeText(data.error)}
        remediation={data.healthy
          ? null
          : 'Nothing on the node blocks the port — its hosting provider drops it (some do on a new server until asked). '
            + 'Ask the provider to unblock outbound TCP 25, 465 and 587 for that server; the check reruns every 15 minutes.'}
      />
      <ul className="space-y-1 pl-1 text-xs">
        {data.nodes.map((n) => (
          <li key={n.node} className="flex flex-wrap items-center gap-2" data-testid={`mail-outbound-node-${n.node}`}>
            <span className="font-mono text-gray-700 dark:text-gray-300"><NodeName name={n.node} /></span>
            <span className="text-gray-500 dark:text-gray-400">{OUTBOUND_ROLE[n.role]}{n.active ? ' · mail server here' : ''}</span>
            {n.ports.length > 0 ? (
              <OutboundMailPorts ports={n.ports} stale={n.stale} testId={`mail-outbound-${n.node}`} />
            ) : (
              <span className="text-gray-500 dark:text-gray-400">not checked yet</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── Deliverability section ─────────────────────────────────────────────

function DeliverabilitySection({ d }: { readonly d: MailHealthDeliverabilityComponent }) {
  if (d.status === 'not_implemented') {
    return (
      <div className="rounded-md border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-sm text-amber-700 dark:text-amber-300 flex items-start gap-2">
        <Info size={14} className="mt-0.5 shrink-0" />
        <div className="flex-1">
          <div className="font-medium">Deliverability probes skipped</div>
          <div className="text-xs mt-1">
            {d.forwardDns?.remediation ?? 'Configure the mail hostname under Email Management → Webmail Settings and make sure a mail node publishes the mail ports (Email Operations → Placement / Port exposure).'}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-2">
        <Mail size={12} />
        Probing <span className="font-mono">{d.hostname}</span>
        {d.expectedMailIps.length > 0 && (
          <> against {d.expectedMailIps.length} mail endpoint IPv4 address{d.expectedMailIps.length === 1 ? '' : 'es'}: <span className="font-mono">{d.expectedMailIps.join(', ')}</span></>
        )}
      </div>

      {d.forwardDns && (
        <ProbeCard
          title="Forward DNS"
          severity={d.forwardDns.severity}
          assertion={d.forwardDns.assertion}
          actual={d.forwardDns.actual}
          expected={d.forwardDns.expected}
          error={null}
          remediation={d.forwardDns.remediation}
        />
      )}

      {/* AAAA coverage. Rendered only when the cluster actually serves IPv6 —
          on a single-stack cluster the probe is `skipped` and a card saying
          "no IPv6 to publish" would be noise on every install. */}
      {d.ipv6Dns && d.ipv6Dns.clusterIsDualStack && (
        <ProbeCard
          title="IPv6 DNS (AAAA)"
          severity={d.ipv6Dns.severity}
          assertion={d.ipv6Dns.assertion}
          actual={d.ipv6Dns.actual}
          expected={d.ipv6Dns.expected}
          error={null}
          remediation={d.ipv6Dns.remediation}
        />
      )}

      {d.reverseDns.map((p) => (
        <ProbeCard
          key={`rdns-${p.ip}`}
          title={reverseDnsTitle(p)}
          severity={p.severity}
          assertion={p.assertion}
          actual={p.actual}
          expected={p.expected}
          error={null}
          remediation={p.remediation}
        />
      ))}

      {d.smtpBanner && (
        <ProbeCard
          title="SMTP banner / EHLO"
          severity={d.smtpBanner.severity}
          assertion={d.smtpBanner.assertion}
          actual={d.smtpBanner.actual}
          expected={d.smtpBanner.expected}
          error={null}
          remediation={d.smtpBanner.remediation}
        />
      )}

      {d.certSanMatch && (
        <ProbeCard
          title="Certificate SAN match"
          severity={d.certSanMatch.severity}
          assertion={d.certSanMatch.assertion}
          actual={d.certSanMatch.actual}
          expected={d.certSanMatch.expected}
          error={null}
          remediation={d.certSanMatch.remediation}
        />
      )}

      {d.blocklists.length > 0 && (
        <div className="rounded-md border border-gray-200 dark:border-gray-700 overflow-hidden">
          <div className="bg-gray-50 dark:bg-gray-900/50 px-3 py-2 text-xs font-semibold text-gray-700 dark:text-gray-300 flex items-center gap-2">
            <ShieldAlert size={12} />
            Blocklists ({d.blocklists.length} checks across {new Set(d.blocklists.map((b) => b.list)).size} providers × {new Set(d.blocklists.map((b) => b.ip)).size} IPs)
          </div>
          <BlocklistTable probes={d.blocklists} />
        </div>
      )}
    </div>
  );
}

/** `Reverse DNS — node-1 · IPv6 (2001:db8::1)`; older backends send no node/family. */
function reverseDnsTitle(p: MailHealthReverseDnsProbe): string {
  const family = p.family === 'ipv6' ? 'IPv6' : p.family === 'ipv4' ? 'IPv4' : null;
  const label = [p.node, family].filter(Boolean).join(' · ');
  return label ? `Reverse DNS — ${label} (${p.ip})` : `Reverse DNS (${p.ip})`;
}

/** The Status column sorts worst first — not the chip's words alphabetically. */
const SEVERITY_RANK: Record<DeliverabilityProbeSeverity, number> = { fail: 0, warning: 1, advisory: 2, ok: 3, skipped: 4 };

function BlocklistTable({ probes }: { readonly probes: readonly MailHealthBlocklistProbe[] }) {
  const nodeLabel = useNodeLabel();
  const accessors = useMemo<SortAccessors<MailHealthBlocklistProbe>>(() => ({
    node: (b) => (b.node ? nodeLabel(b.node) : null),
    severity: (b) => SEVERITY_RANK[b.severity],
  }), [nodeLabel]);
  // The server lists each address's checks together, the lists in their
  // configured order; by node keeps that grouping (the sort is stable).
  const { sortedData, sortKey, sortDirection, onSort } = useSortable(probes, 'node', 'asc', accessors);
  const header = (label: string, key: string) => (
    <SortableHeader label={label} sortKey={key} currentKey={sortKey} direction={sortDirection} onSort={onSort} padding="px-3 py-1.5" className="text-left font-medium" />
  );
  return (
    <table className="w-full text-xs">
      <thead className="bg-gray-50 dark:bg-gray-900/30 text-gray-500 dark:text-gray-400">
        <tr>
          {header('Node', 'node')}
          {header('IP', 'ip')}
          {header('List', 'list')}
          {header('Status', 'severity')}
          <th className="text-left px-3 py-1.5 font-medium">Action</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
        {sortedData.map((b) => <BlocklistRow key={`${b.ip}-${b.zone}`} probe={b} />)}
      </tbody>
    </table>
  );
}

function BlocklistRow({ probe }: { readonly probe: MailHealthBlocklistProbe }) {
  return (
    <tr className={probe.listed ? 'bg-red-50/50 dark:bg-red-900/10' : undefined}>
      <td className="px-3 py-1.5 font-mono text-gray-700 dark:text-gray-300">{probe.node ? <NodeName name={probe.node} /> : '—'}</td>
      <td className="px-3 py-1.5 font-mono text-gray-700 dark:text-gray-300">{probe.ip}</td>
      <td className="px-3 py-1.5 text-gray-700 dark:text-gray-300">
        {probe.list}
        <div className="font-mono text-[10px] text-gray-500 dark:text-gray-400">{probe.zone}</div>
      </td>
      <td className="px-3 py-1.5">
        <SeverityChip severity={probe.severity} compact />
        {probe.reasonTxt && (
          <div className="text-[10px] text-gray-500 dark:text-gray-400 mt-0.5 italic">{probe.reasonTxt}</div>
        )}
      </td>
      <td className="px-3 py-1.5">
        {probe.lookupUrl && (
          <a
            href={probe.lookupUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 hover:underline"
          >
            Lookup <ExternalLink size={10} />
          </a>
        )}
      </td>
    </tr>
  );
}

// ── Generic probe card ─────────────────────────────────────────────────

function ProbeCard({
  title,
  severity,
  assertion,
  actual,
  expected,
  error,
  remediation,
}: {
  readonly title: string;
  readonly severity: DeliverabilityProbeSeverity;
  readonly assertion: string;
  readonly actual: string | null;
  readonly expected: string | null;
  readonly error: string | null;
  readonly remediation: string | null;
}) {
  const showAdvice = severity !== 'ok' && (remediation || error);
  // Probe text names nodes by their Kubernetes name — show the aliases.
  const nodeText = useNodeText();
  return (
    <div className={`rounded-md border ${cardBorder(severity)} px-3 py-2.5`}>
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 shrink-0">
          <SeverityIcon severity={severity} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2 flex-wrap">
            <div className="text-sm font-medium text-gray-900 dark:text-gray-100">{nodeText(title)}</div>
            <SeverityChip severity={severity} compact />
          </div>
          <div className="text-xs text-gray-600 dark:text-gray-400 mt-0.5">{assertion}</div>
          {(actual || expected) && (
            <div className="grid grid-cols-[5rem_1fr] gap-x-2 gap-y-0.5 mt-1.5 text-xs">
              {expected && (
                <>
                  <div className="text-gray-500 dark:text-gray-400">Expected:</div>
                  <div className="text-gray-700 dark:text-gray-300 break-words">{nodeText(expected)}</div>
                </>
              )}
              {actual && (
                <>
                  <div className="text-gray-500 dark:text-gray-400">Actual:</div>
                  <div className="text-gray-700 dark:text-gray-300 break-words">{nodeText(actual)}</div>
                </>
              )}
            </div>
          )}
          {showAdvice && (
            <div className={`mt-2 rounded ${adviceBg(severity)} px-2.5 py-1.5 text-xs flex items-start gap-2`}>
              <ChevronRight size={12} className="mt-0.5 shrink-0" />
              <div className="flex-1">
                {error && <div className="font-medium mb-0.5">{nodeText(error)}</div>}
                {nodeText(remediation)}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Severity helpers ───────────────────────────────────────────────────

function SeverityIcon({ severity }: { readonly severity: DeliverabilityProbeSeverity }) {
  switch (severity) {
    case 'ok':       return <CheckCircle2 size={14} className="text-emerald-500" />;
    case 'warning':  return <AlertTriangle size={14} className="text-amber-500" />;
    case 'fail':     return <AlertTriangle size={14} className="text-red-500" />;
    case 'advisory': return <Info size={14} className="text-gray-400" />;
    case 'skipped':  return <ShieldCheck size={14} className="text-gray-300" />;
  }
}

function SeverityChip({ severity, compact = false }: { readonly severity: DeliverabilityProbeSeverity; readonly compact?: boolean }) {
  const styles: Record<DeliverabilityProbeSeverity, string> = {
    ok: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400',
    warning: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
    fail: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400',
    advisory: 'bg-gray-100 text-gray-600 dark:bg-gray-900/30 dark:text-gray-400',
    skipped: 'bg-gray-50 text-gray-500 dark:bg-gray-900/20 dark:text-gray-400',
  };
  return (
    <span className={`inline-block rounded ${styles[severity]} ${compact ? 'px-1.5 py-0 text-[10px]' : 'px-2 py-0.5 text-xs'} font-medium uppercase tracking-wider`}>
      {severity}
    </span>
  );
}

/**
 * Cluster probes are binary (healthy: boolean) — there is no warning /
 * advisory / skipped on the existing 5 component shapes. Deliverability
 * sub-probes carry their own severity directly and DO NOT go through
 * this helper.
 */
function severityFromHealthy(h: boolean): DeliverabilityProbeSeverity {
  return h ? 'ok' : 'fail';
}

// Record-style lookup tables enforce exhaustive coverage at compile
// time. Adding a new severity to the api-contracts enum triggers a TS
// error here until the table is extended — preferable to a `default`
// arm that silently styles new severities as gray.
const CARD_BORDERS: Record<DeliverabilityProbeSeverity, string> = {
  fail:     'border-red-200 dark:border-red-800 bg-red-50/30 dark:bg-red-900/10',
  warning:  'border-amber-200 dark:border-amber-800 bg-amber-50/30 dark:bg-amber-900/10',
  ok:       'border-gray-200 dark:border-gray-700',
  advisory: 'border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/20',
  skipped:  'border-dashed border-gray-200 dark:border-gray-700',
};

const ADVICE_BG: Record<DeliverabilityProbeSeverity, string> = {
  fail:     'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-200',
  warning:  'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-200',
  ok:       'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
  advisory: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
  skipped:  'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
};

function cardBorder(s: DeliverabilityProbeSeverity): string {
  return CARD_BORDERS[s];
}

function adviceBg(s: DeliverabilityProbeSeverity): string {
  return ADVICE_BG[s];
}

function rollupDeliverabilityCounts(d: MailHealthDeliverabilityComponent | undefined) {
  if (!d) return { ok: 0, warning: 0, fail: 0, advisory: 0, skipped: 0, total: 0 };
  return { ...d.summary, total: d.summary.ok + d.summary.warning + d.summary.fail + d.summary.advisory + d.summary.skipped };
}


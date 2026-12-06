/**
 * Operator console.
 *
 * Answers two questions in the order an operator asks them: is anything
 * wrong, and where is my capacity going.
 *
 * Two principles shape the layout:
 *
 *   Warnings are CONDITIONAL. The attention band does not exist when there is
 *   nothing in it — not greyed, not empty, absent. A region that is usually
 *   blank is a region people learn to skip, and that is the one region that
 *   must never be skipped.
 *
 *   Capacity is a triad, not a percentage. Production runs at 12% CPU usage
 *   and 92% CPU commitment: the second number is what refuses the next
 *   deployment while the first says there is plenty of room.
 *
 * Fed by exactly two endpoints — see use-operator-console.ts for why.
 */
import TrafficTile from '@/components/traffic/TrafficTile';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { AdminNode, DashboardAlert, DashboardAlertAction } from '@insula/api-contracts';
import OrphanedVolumesModal from '@/components/OrphanedVolumesModal';
import DnsDriftFlow from '@/components/DnsDriftFlow';
import LegacyCpuNotice from '@/components/LegacyCpuNotice';
import { useConsoleSummary, useConsoleLive } from '@/hooks/use-operator-console';
import {
  AlertBand, HoverCard, MatrixTile, RefreshButton, SectionFallback, Tile, TileSkeleton, TriadBar,
  type MatrixCell,
} from '@/components/console/ConsoleTiles';
import FailoverLine from '@/components/console/FailoverLine';
import { useNodeLabel } from '@/hooks/use-node-labels';
import { CACHE_BAND, RESERVED_BAND, RESERVED_TITLE, triadFigures } from '@/lib/resource-triad';
import { subjectRows } from '@/lib/dashboard-subjects';
import { formatBytes } from '@/lib/format-bytes';

/**
 * Where the disk went, for the Storage tile's hover card.
 *
 * "Images & other" is a REMAINDER — container images, logs, and anything on
 * the node that is neither a Longhorn volume nor mail. Labelling it as the
 * remainder is the honest framing: on production it is ~25 GB of which ~18 GB
 * is containerd, and pretending to measure the rest precisely would be a
 * bigger claim than the data supports.
 *
 * Mail comes from the platform's mailbox accounting rather than Longhorn,
 * because the mail stack lives on a node-pinned local-path PVC that Longhorn
 * cannot see — a Longhorn-fed line would read 0 on a cluster holding 38 GB.
 */
function storageRows(
  b: { tenants: number; mail: number; system: number; imagesAndOther: number } | null,
): ReadonlyArray<readonly [string, string]> {
  if (!b) return [];
  const gb = (n: number): string => `${n.toFixed(1)} GB`;
  return [
    ['Tenant volumes', gb(b.tenants)],
    ['Mail', gb(b.mail)],
    ['Platform volumes', gb(b.system)],
    ['Images & other', gb(b.imagesAndOther)],
  ];
}

/**
 * A section label and nothing else.
 *
 * Both the trailing rule and the count beside the title were removed on
 * operator feedback: the rules drew the eye along every heading on a page read
 * during incidents, and the counts repeated a number the section itself
 * already shows — "3 open" above three visible chips, "2 nodes" above two
 * visible nodes. A heading is a name.
 */
function SectionHead({ title }: { title: string }) {
  return (
    <h2 className="mt-6 mb-2.5 text-[11px] font-bold uppercase tracking-widest text-gray-500 dark:text-gray-400">
      {title}
    </h2>
  );
}

const ago = (iso: string | null): string => {
  if (!iso) return 'never';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(mins)) return 'never';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.round(mins / 60);
  return hrs < 48 ? `${hrs}h` : `${Math.round(hrs / 24)}d`;
};

export default function Dashboard() {
  const summary = useConsoleSummary();
  const live = useConsoleLive();

  const s = summary.data?.data;
  const l = live.data?.data;

  // The band fills in two stages: database alerts arrive on the fast poll,
  // cluster alerts (volumes, orphaned pods) on the slow one.
  const alerts: DashboardAlert[] = [
    ...(s?.alerts.data ?? []),
    ...(l?.clusterAlerts.data ?? []),
  ];

  const loadingFirst = summary.isLoading && !s;

  /**
   * Alerts that open something here rather than navigating. The orphaned-volume
   * chip is one: the management modal already lists each volume with snapshot
   * and delete beside it, so sending the operator to the storage page to find
   * the button that opens it is a step with nothing in it.
   */
  const [openAction, setOpenAction] = useState<DashboardAlertAction | null>(null);

  return (
    <div className="w-full px-1 pb-16">
      <header className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Operator Console</h1>
        <span className="font-mono text-xs text-gray-500 dark:text-gray-400">
          {s ? `updated ${ago(s.generatedAt)} ago` : 'loading…'}
        </span>
        <RefreshButton
          busy={summary.isFetching || live.isFetching}
          onClick={() => { void summary.refetch(); void live.refetch(); }}
        />
      </header>

      {/* Standing, not dismissible, and gone the moment the last tenant is
          migrated — see LegacyCpuNotice. */}
      <LegacyCpuNotice />

      {/* ── attention: conditional, and absent when empty ──────────── */}
      {loadingFirst ? (
        <>
          <SectionHead title="Needs attention" />
          <p className="rounded-xl border border-dashed border-gray-300 bg-gray-50 p-3 text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-800/50 dark:text-gray-400">
            Checking alerts, nodes, backups and mail…
          </p>
        </>
      ) : alerts.length > 0 ? (
        <>
          <SectionHead title="Needs attention" />
          <AlertBand alerts={alerts} onAction={(action) => setOpenAction(action)} />
        </>
      ) : (
        <>
          <SectionHead title="Needs attention" />
          <p className="rounded-xl border border-dashed border-gray-300 bg-gray-50 p-3 text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-800/50 dark:text-gray-400">
            Nothing needs attention — no alerts firing and every node ready.
          </p>
        </>
      )}

      {/* ── cluster capacity ───────────────────────────────────────── */}
      <SectionHead title="Cluster capacity" />
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {live.isLoading && !l ? (
          <><TileSkeleton /><TileSkeleton /><TileSkeleton /></>
        ) : l?.cluster.data ? (
          <>
            <TriadBar triad={l.cluster.data.cpu} label="CPU" to="/cluster/nodes" />
            <TriadBar triad={l.cluster.data.memory} label="Memory" to="/cluster/nodes" />
            <TriadBar
              triad={l.cluster.data.storage}
              label="Storage"
              to="/cluster/storage"
              extraRows={storageRows(l.cluster.data.storageBreakdown)}
            />
          </>
        ) : (
          <SectionFallback title="Cluster capacity" to="/cluster/nodes" section={l?.cluster ?? { state: 'stale', reason: null, observedAt: null }} />
        )}
      </div>

      {l?.cluster.data ? <FailoverLine cluster={l.cluster.data} /> : null}

      {/* ── nodes ──────────────────────────────────────────────────── */}
      <SectionHead title="Nodes" />
      <NodeStrip nodes={l?.nodes.data ?? []} loading={live.isLoading && !l} />

      {/* ── platform ───────────────────────────────────────────────── */}
      <SectionHead title="Platform" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {loadingFirst ? (
          <><TileSkeleton /><TileSkeleton /><TileSkeleton /><TileSkeleton /><TileSkeleton /></>
        ) : (
          <>
            <TrafficTile />
            <MailTile live={l} />
            <WebDefenceTile live={l} />
            <TenantsTile summary={s} />
            <BackupsTile summary={s} />
          </>
        )}
      </div>

      {/* ── operations ─────────────────────────────────────────────── */}
      <SectionHead title="Operations" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {loadingFirst ? (
          <><TileSkeleton /><TileSkeleton /><TileSkeleton /><TileSkeleton /></>
        ) : (
          <>
            <CertificatesTile summary={s} />
            <ScheduledTasksTile summary={s} />
            <UpdatesTile summary={s} />
            <ChangesTile summary={s} />
          </>
        )}
      </div>

      {openAction === 'dns-drift' && <DnsDriftFlow onClose={() => setOpenAction(null)} />}
      {openAction === 'orphaned-volumes' && (
        <OrphanedVolumesModal onClose={() => setOpenAction(null)} />
      )}
    </div>
  );
}

/* ── node strip ──────────────────────────────────────────────────── */

function MiniTriad({ label, inUse: measured, committed, total, unit, decimals = 2, cache = null, reserved = null }: {
  label: string; inUse: number | null; committed: number; total: number; unit: string; decimals?: number;
  /** Memory only: the cache kept out of in use, drawn inside free. */
  cache?: number | null;
  /** Disk only: what Longhorn never commits, drawn at the end; committed % is of total less it. */
  reserved?: number | null;
}) {
  const f = triadFigures(measured, committed, total, cache, reserved);
  // null = the node had no sample. An em-dash says so; 0.00 would claim the
  // node is idle, which is the opposite of "we do not know".
  const inUse = measured ?? 0;
  return (
    <div className="min-w-0" title={`${label}: ${measured === null ? 'in use not reported' : `${inUse.toFixed(decimals)} ${unit} in use`}, `
      + `${committed.toFixed(decimals)} committed, ${f.free.toFixed(decimals)} free`
      + `${f.cacheInFree === null ? '' : ` (${f.cacheInFree.toFixed(decimals)} cache)`}`
      + `${f.reserved > 0 ? `, ${f.reserved.toFixed(decimals)} held back` : ''} of ${total.toFixed(decimals)} ${unit}`}>
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2 font-mono text-[11px] tabular-nums text-gray-600 dark:text-gray-400">
        <span className="whitespace-nowrap">
          <span className="text-gray-900 dark:text-gray-100">{measured === null ? '—' : inUse.toFixed(decimals)}</span> / {committed.toFixed(decimals)}
        </span>
        <span className="min-w-0 truncate opacity-60">of {total.toFixed(decimals)} {unit}</span>
        {/* The percentage is committed/total — a promise, not utilisation.
            Unlabelled it reads as "the node is 96% busy", which is the single
            misreading this strip can produce: a node can sit at 96% committed
            and 12% in use, refuse new work, and look identical to one that is
            genuinely saturated. The word is the whole fix. On a disk it is
            of the disk less what Longhorn holds back — the storage warning's
            figure, so the two never disagree. */}
        <span className="ml-auto whitespace-nowrap" data-testid={`mini-${label.toLowerCase()}-committed`}>
          {Math.round(f.committedShare)}%<span className="ml-1 opacity-60">committed</span>
        </span>
      </div>
      <div className="flex h-1.5 overflow-hidden rounded bg-gray-200 dark:bg-gray-700">
        <div className={f.committedShare >= 90 ? 'bg-amber-500' : 'bg-teal-600 dark:bg-teal-400'}
             style={{ width: `${f.inUsePct.toFixed(1)}%` }} />
        <div className={`opacity-60 ${f.committedShare >= 90 ? 'bg-amber-300 dark:bg-amber-700' : 'bg-teal-300 dark:bg-teal-700'}`}
             style={{ width: `${Math.max(0, f.committedPct - f.inUsePct).toFixed(1)}%` }} />
        {f.cache !== null && (
          <div data-band="cache" className={CACHE_BAND} style={{ width: `${f.cachePct.toFixed(1)}%` }} />
        )}
        {f.reservedPct > 0 && (
          <div data-band="reserved" title={RESERVED_TITLE} className={`ml-auto ${RESERVED_BAND}`} style={{ width: `${f.reservedPct.toFixed(1)}%` }} />
        )}
      </div>
      <span className="sr-only">{label}</span>
    </div>
  );
}

/**
 * The Disk column: Longhorn's in use / committed / total when it has the node,
 * else the kubelet's root-disk fill — a percentage only, but a measurement.
 */
function DiskCell({ node }: { node: AdminNode }) {
  if (node.disk) {
    return (
      <MiniTriad label="Disk" inUse={node.disk.inUse} committed={node.disk.committed} total={node.disk.total}
        unit={node.disk.unit} decimals={0} reserved={node.disk.reserved ?? null} />
    );
  }
  return (
    <span className="font-mono text-xs tabular-nums text-gray-600 dark:text-gray-400"
      title="Longhorn has no figures for this node; this is its root disk's fill, from the kubelet">
      {node.diskUsedPct == null ? '—' : `${Math.round(node.diskUsedPct)}% in use`}
    </span>
  );
}

function NodeStrip({ nodes, loading }: { nodes: readonly AdminNode[]; loading: boolean }) {
  const nodeLabel = useNodeLabel();
  if (loading) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
        {[0, 1].map((i) => <div key={i} className="mb-3 h-6 animate-pulse rounded bg-gray-200 dark:bg-gray-700" />)}
      </div>
    );
  }
  if (nodes.length === 0) {
    return (
      <p className="rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400">
        No nodes could be read.
      </p>
    );
  }
  return (
    // NOT overflow-hidden: that clips the last row's hover card. Corners are
    // kept by rounding the first and last rows instead.
    <div className="rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
      {/* NODE COLUMN TEMPLATE — must stay byte-identical to the row template
          below (minus the lg: prefix). The header and each row are separate
          grid containers, so `auto` tracks sized to their own content — the
          word "Role" up here, a bordered badge down there — and the columns
          drifted apart. Fixed widths resolve the same everywhere. Spelled
          out twice on purpose: Tailwind only emits CSS for class names it
          can see literally in the source. dashboard-node-grid.test.ts pins
          the two copies together. */}
      <div className="hidden grid-cols-[minmax(0,1.3fr)_5rem_minmax(0,2fr)_minmax(0,2fr)_minmax(0,2fr)_3.5rem] items-center gap-3 rounded-t-xl bg-gray-50 px-4 py-2 text-[10px] font-semibold uppercase tracking-wider text-gray-500 lg:grid dark:bg-gray-900/40 dark:text-gray-400">
        <span>Node</span><span>Role</span><span>CPU — in use / committed</span>
        <span>Memory — in use / committed</span>
        <span>Disk — in use / committed</span><span className="text-right">Pods</span>
      </div>
      {nodes.map((n, i) => {
        const sev = !n.ready ? 'crit' : (n.pressures.length > 0 || n.evictionsLastHour > 0 || (n.diskUsedPct ?? 0) >= 70) ? 'warn' : 'ok';
        return (
          <Link
            key={n.name}
            to="/cluster/nodes"
            className={`group relative grid grid-cols-1 items-center gap-y-2 gap-x-3 border-t border-gray-200 px-4 py-3 transition-colors hover:bg-gray-50 lg:grid-cols-[minmax(0,1.3fr)_5rem_minmax(0,2fr)_minmax(0,2fr)_minmax(0,2fr)_3.5rem] dark:border-gray-700 dark:hover:bg-gray-700/40 ${
              i === nodes.length - 1 ? 'rounded-b-xl' : ''
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className={`h-2 w-2 shrink-0 rounded-full ${
                sev === 'crit' ? 'bg-red-500' : sev === 'warn' ? 'bg-amber-500' : 'bg-green-500'
              }`} />
              <b title={n.name} className="min-w-0 truncate font-mono text-[13px] font-semibold text-gray-900 dark:text-gray-100">{nodeLabel(n.name)}</b>
            </span>
            <span className="inline-flex w-fit items-center rounded-md border border-gray-300 px-1.5 py-0.5 font-mono text-[10px] text-gray-600 dark:border-gray-600 dark:text-gray-400">
              {n.role}
            </span>
            <MiniTriad label="CPU" inUse={n.cpu.inUse} committed={n.cpu.committed} total={n.cpu.total} unit="cores" />
            <MiniTriad label="Memory" inUse={n.memory.inUse} committed={n.memory.committed} total={n.memory.total} unit="GiB" cache={n.memory.cache ?? null} />
            <DiskCell node={n} />
            <span className="text-right font-mono text-xs tabular-nums text-gray-600 dark:text-gray-400">{n.pods}</span>
            <HoverCard
              title={`${n.name} — node detail`}
              rows={[
                ['CPU in use / committed', `${n.cpu.inUse === null ? 'not reported' : n.cpu.inUse.toFixed(2)} / ${n.cpu.committed.toFixed(2)} of ${n.cpu.total.toFixed(2)}`],
                ['CPU free', `${triadFigures(n.cpu.inUse, n.cpu.committed, n.cpu.total).free.toFixed(2)} cores`],
                ['Memory in use / committed', `${n.memory.inUse === null ? 'not reported' : n.memory.inUse.toFixed(2)} / ${n.memory.committed.toFixed(2)} of ${n.memory.total.toFixed(2)} GiB`],
                ...(n.memory.cache == null ? [] : [
                  ['Memory cache', `${n.memory.cache.toFixed(2)} GiB, mostly file cache the kernel hands back`] as const,
                ]),
                ['Memory free', ((f) => `${f.free.toFixed(2)} GiB`
                  + (f.cacheInFree === null ? '' : ` (${f.cacheInFree.toFixed(2)} cache)`))(
                  triadFigures(n.memory.inUse, n.memory.committed, n.memory.total, n.memory.cache ?? null))],
                ['Disk in use / committed', n.disk
                  ? `${n.disk.inUse === null ? 'not reported' : n.disk.inUse.toFixed(0)} / ${n.disk.committed.toFixed(0)} of ${n.disk.total.toFixed(0)} GB`
                  : 'not reported'],
                ...(n.disk?.reserved ? [
                  ['Disk held back', `${n.disk.reserved.toFixed(0)} GB, never committed to volumes`] as const,
                ] : []),
                ['Disk free', n.disk ? `${triadFigures(n.disk.inUse, n.disk.committed, n.disk.total, null, n.disk.reserved ?? null).free.toFixed(0)} GB` : '—'],
                ['Root disk in use', n.diskUsedPct == null ? '—' : `${Math.round(n.diskUsedPct)}%`],
                ['Pods', String(n.pods)],
                ['Evictions, last hour', String(n.evictionsLastHour)],
                ['Pressures', n.pressures.length ? n.pressures.join(', ') : 'none'],
                ['Kubelet', n.kubeletVersion ?? '—'],
                ['Ready', n.ready ? 'yes' : 'no'],
              ]}
              note={sev === 'ok'
                ? `Healthy. Draining moves ${n.pods} pods to the remaining nodes.`
                : `Draining this node would need somewhere for ${n.pods} pods to go.`}
            />
          </Link>
        );
      })}
    </div>
  );
}

/* ── platform tiles ──────────────────────────────────────────────── */

type Summary = ReturnType<typeof useConsoleSummary>['data'] extends { data: infer T } | undefined ? T : never;
type Live = ReturnType<typeof useConsoleLive>['data'] extends { data: infer T } | undefined ? T : never;

/**
 * The tile's figures — sent, queue, rate-limited — are the ones Monitoring →
 * Mail breaks down per domain, so that is where a click lands. Email →
 * Operations is mail-server placement and storage, none of which is on the tile.
 */
const MAIL_TILE_TARGET = '/monitoring/mail';

function MailTile({ live }: { live: Live | undefined }) {
  const m = live?.mail.data;
  if (!m) return <SectionFallback title="Mail" to={MAIL_TILE_TARGET} section={live?.mail ?? { state: 'stale', reason: null, observedAt: null }} />;
  const cells: MatrixCell[] = [
    { k: 'Sent · 7d', v: m.sent7d.toLocaleString() },
    { k: 'Queue', v: m.queueReachable ? String(m.queueDepth) : 'unreachable', tone: m.queueReachable ? 'ok' : 'crit' },
    { k: 'Mailboxes', v: String(m.mailboxes), sub: `${m.emailDomains} domains` },
    { k: 'Over quota', v: String(m.overQuotaMailboxes), tone: m.overQuotaMailboxes > 0 ? 'crit' : 'ok' },
  ];
  return (
    <MatrixTile title="Mail" to={MAIL_TILE_TARGET} cells={cells} card={(
      <HoverCard title="Mail — last 7 days" rows={[
        ['Delivered', m.sent7d.toLocaleString()],
        ['Rate-limited', m.rateLimited7d.toLocaleString()],
        ['Outbound queue', m.queueReachable ? String(m.queueDepth) : 'mail server did not answer'],
        ['Mailboxes', String(m.mailboxes)],
        ['Email domains', String(m.emailDomains)],
        ['Mailboxes over quota', String(m.overQuotaMailboxes)],
        ...subjectRows(m.overQuota ?? [], m.overQuotaMailboxes),
      ]} note="At 100% of its quota a mailbox refuses inbound mail at RCPT TO." />
    )} />
  );
}

function WebDefenceTile({ live }: { live: Live | undefined }) {
  const w = live?.webDefence.data;
  if (!w) return <SectionFallback title="Web defence" to="/security/web-defense" section={live?.webDefence ?? { state: 'stale', reason: null, observedAt: null }} />;
  const offenders = w.topOffenders ?? [];
  // null = the CrowdSec LAPI did not answer. Rendering 0 would claim nothing
  // is banned on the strength of a failed read.
  const bans = w.activeBans;
  const cells: MatrixCell[] = [
    { k: 'Blocked · 24h', v: w.blocked24h.toLocaleString(), tone: w.blocked24h > 0 ? 'warn' : 'ok' },
    // Operator request: a ban count and the addresses behind it, in place of
    // a severity tally and a rule number. Both of those describe the traffic;
    // these two describe what has been done about it and to whom.
    // The same count as the Banned IPs list this tile links to — every
    // platform engine, one per address; the community feed is not in either.
    bans === null
      ? { k: 'Banned IPs', v: '—', sub: 'unavailable' }
      : { k: 'Banned IPs', v: String(bans), tone: bans > 0 ? 'warn' : 'ok' },
    { k: 'Sources', v: String(w.distinctSources) },
    {
      k: 'Top offenders',
      v: offenders[0]?.ip ?? '—',
      sub: offenders.length > 1 ? `+${offenders.length - 1}` : undefined,
    },
  ];
  return (
    <MatrixTile title="Web defence" to="/security/web-defense" cells={cells} card={(
      <HoverCard title="Web defence — last 24 hours" rows={[
        ['Requests blocked', w.blocked24h.toLocaleString()],
        ['Critical', w.critical24h.toLocaleString()],
        ['Distinct sources', String(w.distinctSources)],
        ['Banned addresses (active)', bans === null ? 'unavailable — CrowdSec did not answer' : String(bans)],
        ...offenders.map((o) => [
          `Offender · ${o.ip}`, `${o.hits.toLocaleString()} blocked`,
        ] as [string, string]),
        ['Most hit rule', w.topRuleId ?? '—'],
      ]} note="Banned addresses match the Banned IPs list: WAF and traffic auto-bans, operator and permanent bans. The community blocklist is not counted. Your own address may be allowlisted — a probe from here can read as a pass." />
    )} />
  );
}

function TenantsTile({ summary }: { summary: Summary | undefined }) {
  const t = summary?.tenants.data;
  if (!t) return <SectionFallback title="Tenants & workloads" to="/tenants" section={summary?.tenants ?? { state: 'stale', reason: null, observedAt: null }} />;
  const cells: MatrixCell[] = [
    { k: 'Active', v: String(t.active), sub: `of ${t.total}` },
    { k: 'Routes', v: String(t.routes) },
    { k: 'Domains', v: String(t.domains) },
    { k: 'Provisioning', v: String(t.provisioningInFlight), tone: t.provisioningInFlight > 0 ? 'warn' : undefined, sub: t.provisioningInFlight > 0 ? 'in flight' : undefined },
  ];
  return (
    <MatrixTile title="Tenants & workloads" to="/tenants" cells={cells} card={(
      <HoverCard title="Tenancy" rows={[
        ['Active tenants', String(t.active)],
        ['Total', String(t.total)],
        ['Ingress routes', String(t.routes)],
        ['Domains', String(t.domains)],
        ['Provisioning in flight', String(t.provisioningInFlight)],
        ...subjectRows(t.provisioning ?? [], t.provisioningInFlight),
      ]} note="A tenant above 90% of any limit opens one alert episode, not one per hour." />
    )} />
  );
}

/**
 * Backups, one ROW per shim class rather than a 2×2 of mixed facts.
 *
 * Each class routes to its own target and can go stale alone, so the three
 * questions an operator has — is it working, when did it last work, how much
 * is stored — have to be answered per class. The old grid answered the second
 * one for `tenant` only and put "Bundles" in the fourth square.
 */
function BackupsTile({ summary }: { summary: Summary | undefined }) {
  const b = summary?.backups.data;
  if (!b) return <SectionFallback title="Backups & DR" to="/backups" section={summary?.backups ?? { state: 'stale', reason: null, observedAt: null }} />;

  const size = (c: (typeof b.classes)[number]): string =>
    c.repoBytes == null ? 'not measured yet' : `${c.repoBytesPartial ? '≥ ' : ''}${formatBytes(c.repoBytes)}`
      + (c.repoMeasuredAt ? ` (measured ${ago(c.repoMeasuredAt)} ago)` : '');

  return (
    <Tile title="Backups & DR" to="/backups" card={(
      <HoverCard title="Backup classes" rows={[
        ...b.classes.flatMap((c) => ([
          [`${c.backupClass} — last success`, c.lastSuccessAt ? `${ago(c.lastSuccessAt)} ago` : 'never recorded'],
          [`${c.backupClass} — stored`, size(c)],
          [`${c.backupClass} — target`, c.targetName ? `${c.targetName} · ${c.targetKind ?? '?'}` : 'unassigned'],
          ...(c.healthDetail ? [[`${c.backupClass} — status`, c.healthDetail]] : []),
        ] as Array<[string, string]>)),
        ['Bundles', b.bundles.toLocaleString()],
        ['Tenants never backed up', String(b.tenantsNeverBackedUp)],
        ...subjectRows(b.neverBackedUp ?? [], b.tenantsNeverBackedUp),
      ]} note="System: the platform database's base backups and WAL, etcd snapshots and DR bundles. Tenant: the repositories of current tenants. Mail: the whole mail store's snapshot repository — separate from the mailboxes inside tenant bundles." />
    )}>
      <div className="flex flex-col divide-y divide-gray-100 dark:divide-gray-700">
        {b.classes.map((c) => (
          <div key={c.backupClass} className="flex items-baseline gap-2 py-1.5 first:pt-0 last:pb-0" data-testid={`backups-class-${c.backupClass}`}>
            <span
              className={`inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-full ${
                c.healthy ? 'bg-green-500' : c.targetName ? 'bg-amber-500' : 'bg-gray-300 dark:bg-gray-600'
              }`}
              title={c.healthDetail ?? (c.healthy ? 'on schedule' : c.targetName ? 'no recent successful run' : 'no target assigned')}
            />
            <span className="w-12 shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-400">
              {c.backupClass}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs tabular-nums text-gray-900 dark:text-gray-100">
              {c.lastSuccessAt ? `${ago(c.lastSuccessAt)} ago` : 'never'}
            </span>
            <span
              className="shrink-0 whitespace-nowrap font-mono text-xs tabular-nums text-gray-500 dark:text-gray-400"
              title={size(c)}
            >
              {c.repoBytes == null ? '—' : `${c.repoBytesPartial ? '≥' : ''}${formatBytes(c.repoBytes)}`}
            </span>
          </div>
        ))}
      </div>
      <p className="mt-2 border-t border-dashed border-gray-200 pt-2 font-mono text-[11px] tabular-nums text-gray-500 dark:border-gray-700 dark:text-gray-400">
        {b.bundles.toLocaleString()} bundles
        {b.tenantsNeverBackedUp > 0 ? ` · ${b.tenantsNeverBackedUp} tenant(s) never backed up` : ''}
      </p>
    </Tile>
  );
}

/* ── operations tiles ────────────────────────────────────────────── */

function CertificatesTile({ summary }: { summary: Summary | undefined }) {
  const c = summary?.certificates.data;
  if (!c) return <SectionFallback title="Certificates" to="/tenants/domains" section={summary?.certificates ?? { state: 'stale', reason: null, observedAt: null }} />;
  return (
    <MatrixTile title="Certificates" to="/tenants/domains" cells={[
      { k: 'Issued', v: String(c.issued) },
      { k: 'Wildcards', v: String(c.wildcards), tone: 'ok' },
      // Red only when a renewal is overdue: a healthy certificate passes
      // every fixed day count on each cycle, and lifetimes keep shrinking.
      { k: 'Nearest expiry', v: c.nearestExpiryDays == null ? '—' : `${c.nearestExpiryDays}d`,
        tone: c.overdue > 0 ? 'crit' : undefined },
      { k: 'Failing', v: String(c.failing), tone: c.failing > 0 ? 'crit' : 'ok' },
    ]} card={(
      <HoverCard title="TLS" rows={[
        ['Certificates', String(c.issued)],
        ['With a wildcard SAN', String(c.wildcards)],
        ['Nearest expiry', c.nearestExpiryDays == null ? '—' : `${c.nearestExpiryDays} days`],
        ['Overdue for renewal', String(c.overdue)],
        ['Renewal failures', String(c.failing)],
        ...subjectRows(c.attention ?? [], c.needsAttention ?? (c.attention ?? []).length),
      ]} note="Wildcards cover webmail and autodiscover on tenant domains at no extra cost." />
    )} />
  );
}

function ScheduledTasksTile({ summary }: { summary: Summary | undefined }) {
  const t = summary?.scheduledTasks.data;
  if (!t) return <SectionFallback title="Scheduled" to="/tenants/cron-jobs" section={summary?.scheduledTasks ?? { state: 'stale', reason: null, observedAt: null }} />;
  return (
    <MatrixTile title="Scheduled tasks" to="/tenants/cron-jobs" cells={[
      { k: 'Jobs', v: String(t.total), sub: `${t.enabled} enabled` },
      { k: 'Failed · 24h', v: String(t.failed24h), tone: t.failed24h > 0 ? 'warn' : 'ok' },
      { k: 'Enabled', v: String(t.enabled) },
      // "Overdue" was a constant 0 — nothing computed it. Never-run jobs are
      // counted; whether one is late depends on its schedule, so no tone.
      { k: 'Never run', v: String(t.neverRun ?? 0) },
    ]} card={(
      <HoverCard title="Cron & platform jobs" rows={[
        ['Jobs', String(t.total)],
        ['Enabled', String(t.enabled)],
        ['Failures, 24h', String(t.failed24h)],
        ...subjectRows(t.failed ?? [], t.failed24h),
        ['Enabled, never run', String(t.neverRun ?? 0)],
        ...subjectRows(t.neverRunJobs ?? [], t.neverRun ?? 0),
      ]} note="A job that has never succeeded shows an empty last-success, not a zero." />
    )} />
  );
}

function UpdatesTile({ summary }: { summary: Summary | undefined }) {
  const u = summary?.updates.data;
  if (!u) return <SectionFallback title="Updates" to="/platform/updates" section={summary?.updates ?? { state: 'stale', reason: null, observedAt: null }} />;
  return (
    <MatrixTile title="Updates" to="/platform/updates" cells={[
      { k: 'Platform', v: u.platformCurrent ? 'Current' : 'Behind', tone: u.platformCurrent ? 'ok' : 'warn' },
      { k: 'Apps behind', v: String(u.deploymentsBehind), tone: u.deploymentsBehind > 0 ? 'warn' : 'ok' },
      { k: 'Auto-upgrade', v: String(u.autoUpgradeEnabled) },
      { k: 'EOL runtimes', v: String(u.eolRuntimes), tone: u.eolRuntimes > 0 ? 'warn' : 'ok' },
    ]} card={(
      <HoverCard title="Available upgrades" rows={[
        ['Platform release', u.platformCurrent
          ? `current${u.platformInstalled ? ` · ${u.platformInstalled}` : ''}`
          : `${u.platformInstalled ?? '?'} → ${u.platformAvailable ?? '?'} available`],
        ['Deployments behind', String(u.deploymentsBehind)],
        ...subjectRows(u.behind ?? [], u.deploymentsBehind),
        ['Auto-upgrade enabled', String(u.autoUpgradeEnabled)],
        ['Runtimes past end-of-life', String(u.eolRuntimes)],
        ...subjectRows(u.eol ?? [], u.eolRuntimes),
      ]} note="Advisory locks let a tenant pin a version; blocking locks would refuse the upgrade." />
    )} />
  );
}

function ChangesTile({ summary }: { summary: Summary | undefined }) {
  const rows = summary?.recentChanges.data ?? [];
  return (
    <Tile title="Changes" to="/monitoring/audit-logs">
      <div className="flex flex-1 flex-col gap-px overflow-hidden rounded-lg bg-gray-200 dark:bg-gray-700">
        {rows.length === 0 ? (
          <p className="bg-white p-2.5 text-xs text-gray-500 dark:bg-gray-800 dark:text-gray-400">Nothing recorded.</p>
        ) : rows.slice(0, 5).map((r, i) => (
          <div key={`${r.label}-${i}`} className={`flex min-w-0 items-center gap-2 border-l-2 bg-white px-2.5 py-1.5 dark:bg-gray-800 ${
            r.severity === 'critical' ? 'border-red-500' : r.severity === 'warning' ? 'border-amber-500' : 'border-green-500'
          }`}>
            <span className="min-w-0 flex-1 truncate text-xs text-gray-800 dark:text-gray-200">{r.label}</span>
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-gray-500 dark:text-gray-400">{ago(r.at)}</span>
          </div>
        ))}
      </div>
    </Tile>
  );
}

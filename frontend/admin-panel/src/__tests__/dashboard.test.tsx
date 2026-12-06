import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AdminDashboardSummary, AdminDashboardLive } from '@insula/api-contracts';
import Dashboard from '../pages/Dashboard';

/**
 * The console's two load-bearing behaviours:
 *
 *   The attention band is CONDITIONAL. When nothing is wrong it must not
 *   render an empty warnings region — a region that is usually blank is a
 *   region people stop reading.
 *
 *   A section whose source failed must SAY so. Rendering nothing makes a
 *   broken tile look identical to a tile with nothing to report.
 */

const { summaryFn, liveFn } = vi.hoisted(() => ({
  summaryFn: vi.fn(), liveFn: vi.fn(),
}));
vi.mock('@/hooks/use-operator-console', () => ({
  useConsoleSummary: () => summaryFn(),
  useConsoleLive: () => liveFn(),
}));

const okSection = <T,>(data: T) => ({ state: 'ok' as const, reason: null, observedAt: null, data });

function summary(over: Partial<AdminDashboardSummary> = {}): AdminDashboardSummary {
  return {
    generatedAt: new Date().toISOString(),
    alerts: okSection([]),
    tenants: okSection({ active: 26, total: 27, routes: 45, domains: 32, provisioningInFlight: 0 }),
    backups: okSection({
      classes: [
        { backupClass: 'system' as const, lastSuccessAt: null, targetName: 'StorageBox', targetKind: 'cifs', healthy: false, healthDetail: 'No successful backup recorded yet.', repoBytes: null, repoMeasuredAt: null, repoBytesPartial: false },
        { backupClass: 'tenant' as const, lastSuccessAt: new Date().toISOString(), targetName: 'StorageBox', targetKind: 'cifs', healthy: true, healthDetail: null, repoBytes: 64e9, repoMeasuredAt: null, repoBytesPartial: false },
        { backupClass: 'mail' as const, lastSuccessAt: new Date().toISOString(), targetName: 'StorageBox', targetKind: 'cifs', healthy: true, healthDetail: null, repoBytes: 38.8e9, repoMeasuredAt: new Date().toISOString(), repoBytesPartial: false },
      ],
      bundles: 222, repoBytes: 184e9, tenantsNeverBackedUp: 0,
    }),
    certificates: okSection({ issued: 38, wildcards: 28, nearestExpiryDays: 47, failing: 0 }),
    database: okSection({ archivingHealthy: true, walBytes: null, volumeBytes: null, pressurePct: null, breakerTripped: false }),
    updates: okSection({ platformCurrent: true, deploymentsBehind: 0, autoUpgradeEnabled: 2, eolRuntimes: 0 }),
    scheduledTasks: okSection({ total: 16, enabled: 14, failed24h: 0, overdue: 0 }),
    recentChanges: okSection([]),
    ...over,
  } as AdminDashboardSummary;
}

function live(over: Partial<AdminDashboardLive> = {}): AdminDashboardLive {
  return {
    generatedAt: new Date().toISOString(),
    cluster: okSection({
      cpu: { inUse: 0.9, committed: 6.87, total: 7.5, unit: 'cores', kind: 'reserve' as const },
      memory: { inUse: 9.69, committed: 9.79, total: 14.36, unit: 'GiB', kind: 'reserve' as const },
      storage: { inUse: 178, committed: 160, total: 540, unit: 'GB', kind: 'consume' as const },
      storageBreakdown: { tenants: 33, mail: 38, system: 2.7, imagesAndOther: 25 },
      nodeCount: 1, survivesSingleNodeLoss: false, worstNode: 'sv1', worstNodeLoss: null,
    }),
    nodes: okSection([]),
    mail: okSection({ sent7d: 332, queueDepth: 0, queueReachable: true, mailboxes: 72, emailDomains: 19, rateLimited7d: 0, overQuotaMailboxes: 0 }),
    clusterAlerts: okSection([]),
    webDefence: okSection({ blocked24h: 48, critical24h: 41, distinctSources: 12, activeBans: 6, topOffenders: [{ ip: '203.0.113.7', hits: 500 }, { ip: '203.0.113.9', hits: 48 }], topRuleId: '930130', wafEnabled: true, recent: [] }),
    ...over,
  } as AdminDashboardLive;
}

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><Dashboard /></MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  summaryFn.mockReturnValue({ data: { data: summary() }, isLoading: false });
  liveFn.mockReturnValue({ data: { data: live() }, isLoading: false });
});

describe('Operator console — conditional alerts', () => {
  it('renders NO alert chips when nothing is wrong', () => {
    show();
    expect(screen.queryAllByTestId('alert-chip')).toHaveLength(0);
    expect(screen.getByText(/nothing needs attention/i)).toBeInTheDocument();
  });

  it('renders a chip per alert when something is wrong', () => {
    summaryFn.mockReturnValue({
      data: { data: summary({ alerts: okSection([{
        categoryId: 'admin.cert_expiring', severity: 'critical' as const, value: '2',
        title: 'Certificates expiring', subtitle: 'soonest in 3 days', href: '/domains',
        detail: [['Expiring within 14 days', '2']], note: null,
      }]) }) },
      isLoading: false,
    });
    show();
    expect(screen.getAllByTestId('alert-chip')).toHaveLength(1);
    expect(screen.getAllByText('Certificates expiring').length).toBeGreaterThan(0);
    expect(screen.queryByText(/nothing needs attention/i)).not.toBeInTheDocument();
  });

  it('merges cluster alerts from the slow poll into the same band', () => {
    // Orphaned pods and volume fullness arrive on the live endpoint; the band
    // must fill in two stages rather than showing two separate regions.
    summaryFn.mockReturnValue({
      data: { data: summary({ alerts: okSection([{
        categoryId: 'admin.cert_expiring', severity: 'critical' as const, value: '2',
        title: 'Certificates expiring', subtitle: '', href: '/domains', detail: [], note: null,
      }]) }) }, isLoading: false,
    });
    liveFn.mockReturnValue({
      data: { data: live({ clusterAlerts: okSection([{
        categoryId: 'admin.node_event', severity: 'warning' as const, value: '12',
        title: 'Orphaned pods', subtitle: 'across 2 nodes', href: '/cluster/nodes',
        detail: [['sv1', '12 pods']], note: null,
      }]) }) }, isLoading: false,
    });
    show();
    expect(screen.getAllByTestId('alert-chip')).toHaveLength(2);
    expect(screen.getAllByText('Orphaned pods').length).toBeGreaterThan(0);
  });
});

describe('Operator console — capacity', () => {
  it('shows in-use and committed as different numbers', () => {
    show();
    // The gap is the point: 0.90 in use against 6.87 committed of 7.50.
    // The headline now reads "0.90/7.50 cores in use", so the in-use figure is
    // matched inside its element rather than as the element's whole text.
    expect(screen.getByText((_t, el) => el?.textContent === '0.90/7.50')).toBeInTheDocument();
    expect(screen.getByText(/committed 92%/)).toBeInTheDocument();
  });

  it('puts free capacity on the headline row, not in a trailing sentence', () => {
    show();
    // Operator feedback: the "6.60 cores still free" paragraph under the bar
    // was noise, and the number belonged beside the usage it qualifies.
    expect(screen.getByText('0.63 free')).toBeInTheDocument();
    expect(screen.queryByText(/still free/)).toBeNull();
  });

  it('reports storage against the DISK, and says where it went', () => {
    // `total` used to be the sum of volume REQUESTS, which made total and
    // committed the same number and "free" the gap between requested and
    // written — never free disk. And the hover card could not answer the
    // question the headline provokes: 178 of 540 GB of WHAT?
    show();
    expect(screen.getByText('Tenant volumes')).toBeInTheDocument();
    expect(screen.getByText('Platform volumes')).toBeInTheDocument();
    expect(screen.getByText('Images & other')).toBeInTheDocument();
    // Mail is read from the platform's mailbox accounting, not Longhorn — the
    // mail stack is on a local-path PVC Longhorn cannot see, so a
    // Longhorn-fed line would read 0 on a cluster holding 38 GB of it.
    expect(screen.getByText('38.0 GB')).toBeInTheDocument();
  });

  it('draws committed capacity as a HATCH, not a second flat tint', () => {
    // The triad only works if "in use now" and "claimed but idle" look like
    // different things. Built from the written spec as two tints of one hue,
    // they read as a single gradient and the distinction vanished. The mockup
    // hatches the committed band; the legend swatch reuses the same class so
    // it cannot describe a fill the bar stopped drawing.
    const { container } = show();
    const seg = container.querySelector('[class*="seg-committed"]');
    expect(seg).not.toBeNull();

    const swatches = Array.from(container.querySelectorAll('[class*="swatch-committed"]'));
    expect(swatches.length).toBeGreaterThan(0);

    // Same tone suffix on both, so bar and legend move together.
    const suffix = (c: string): string => (/(seg|swatch)-committed(-\w+)?/.exec(c)?.[2] ?? '');
    expect(suffix(seg!.className)).toBe(suffix(swatches[0].className));

    // And free is the bare track, so its swatch needs an outline to exist.
    expect(container.querySelector('[class*="ring-gray-300"]')).not.toBeNull();
  });

  it('names banned addresses and the worst offender, not a rule id', () => {
    // Operator feedback: CRITICAL and TOP RULE described the traffic; neither
    // told you who to block. A rule number is not an actor.
    //
    // Scoped to the tile's own cells: both still appear in the hover card,
    // deliberately — nothing was removed from the panel, it was demoted out
    // of the four figures you see without hovering.
    const { container } = show();
    const cellLabels = Array.from(
      container.querySelectorAll('div.text-\\[10px\\].uppercase'),
    ).map((el) => el.textContent?.trim());

    expect(cellLabels).toContain('Banned IPs');
    expect(cellLabels).toContain('Top offenders');
    expect(cellLabels).not.toContain('Top rule');
    expect(cellLabels).not.toContain('Critical');
    expect(screen.getByText('203.0.113.7')).toBeInTheDocument();
  });

  it('shows an unknown ban count as unknown, never as zero', () => {
    // activeBans is null when the CrowdSec LAPI could not be read. "0" would
    // tell the operator nothing is banned on the strength of a failed read.
    liveFn.mockReturnValue({
      data: { data: live({
        webDefence: okSection({ blocked24h: 48, critical24h: 41, distinctSources: 12, activeBans: null, topOffenders: [], topRuleId: null, wafEnabled: true, recent: [] }),
      }) }, isLoading: false,
    });
    const { container } = show();
    const cell = Array.from(container.querySelectorAll('div.text-\\[10px\\].uppercase'))
      .find((el) => el.textContent?.trim() === 'Banned IPs')?.parentElement;
    expect(cell).toBeTruthy();
    expect(cell!.textContent).not.toMatch(/Banned IPs\s*0/);
    expect(cell!.textContent).toContain('—');
  });

  it('lines the NODES header up with its rows', () => {
    // Header and rows are SEPARATE grid containers, so `auto` tracks sized to
    // their own content — "Role" up top, a bordered badge in the row — and the
    // columns drifted visibly apart. Same template, fixed widths, no `auto`.
    liveFn.mockReturnValue({
      data: { data: live({
        nodes: okSection([{
          name: 'sv1', role: 'server', ready: true, pressures: [], evictionsLastHour: 0,
          diskUsedPct: 21, pods: 48, kubeletVersion: 'v1.36.2+k3s1',
          calico: 'ok' as const, csi: 'ok' as const, ingressMode: 'default', tenantWorkloads: true,
          cpu: { inUse: 0.9, committed: 6.87, total: 7.5, unit: 'cores', kind: 'reserve' as const },
          memory: { inUse: 9.69, committed: 9.79, total: 14.36, unit: 'GiB', kind: 'reserve' as const },
          disk: { inUse: 101, committed: 160, total: 540, unit: 'GB', kind: 'reserve' as const },
        }]) as AdminDashboardLive['nodes'],
      }) }, isLoading: false,
    });
    const { container } = show();

    const tpl = (el: Element | null): string =>
      (el?.className ?? '').split(/\s+/).find((c) => c.includes('grid-cols-[minmax(0,1.3fr)'))?.replace(/^lg:/, '') ?? '';

    const header = container.querySelector('[class*="rounded-t-xl"][class*="grid-cols-"]');
    const row = container.querySelector('a[href="/cluster/nodes"][class*="grid-cols-"]');
    expect(tpl(header)).not.toBe('');
    expect(tpl(row)).not.toBe('');
    expect(tpl(header)).toBe(tpl(row));
    expect(tpl(header)).not.toMatch(/_auto[_\]]/);
  });

  it('shows the disk of each node as in use / committed of total, in the words CPU and memory use', () => {
    liveFn.mockReturnValue({
      data: { data: live({
        nodes: okSection([{
          name: 'sv1', role: 'server', ready: true, pressures: [], evictionsLastHour: 0,
          diskUsedPct: 21, pods: 48, kubeletVersion: 'v1.36.2+k3s1',
          calico: 'ok' as const, csi: 'ok' as const, ingressMode: 'default', tenantWorkloads: true,
          cpu: { inUse: 0.9, committed: 6.87, total: 7.5, unit: 'cores', kind: 'reserve' as const },
          memory: { inUse: 9.69, committed: 9.79, total: 14.36, unit: 'GiB', kind: 'reserve' as const },
          disk: { inUse: 101, committed: 160, total: 540, unit: 'GB', kind: 'reserve' as const },
        }]) as AdminDashboardLive['nodes'],
      }) }, isLoading: false,
    });
    const { container } = show();
    const header = container.querySelector('[class*="rounded-t-xl"][class*="grid-cols-"]');
    expect(header?.textContent).toContain('CPU — in use / committed');
    expect(header?.textContent).toContain('Disk — in use / committed');
    expect(header?.textContent).not.toMatch(/reserved/);
    const row = container.querySelector('a[href="/cluster/nodes"][class*="grid-cols-"]');
    // 160 of 540 GB committed is 30%; the disk reads like the bars beside it.
    expect(row?.textContent).toContain('101 / 160of 540 GB30%committed');
    // Free is neither in use nor committed: 540 less the larger of the two.
    expect(row?.textContent).toContain('Disk free380 GB');
  });

  it('★ tells disk committed against the disk less what Longhorn holds back — the storage warning\'s 80%, not 67%', () => {
    liveFn.mockReturnValue({
      data: { data: live({
        nodes: okSection([{
          name: 'sv2', role: 'server', ready: true, pressures: [], evictionsLastHour: 0,
          diskUsedPct: 21, pods: 12, kubeletVersion: 'v1.36.2+k3s1',
          calico: 'ok' as const, csi: 'ok' as const, ingressMode: 'default', tenantWorkloads: true,
          cpu: { inUse: 0.9, committed: 2, total: 7.5, unit: 'cores', kind: 'reserve' as const },
          memory: { inUse: 4, committed: 5, total: 14.36, unit: 'GiB', kind: 'reserve' as const },
          // Production sv2, in GB: 337 disk, 55 held back, 227 committed, 58 written.
          disk: { inUse: 58, committed: 227, total: 337, reserved: 55, unit: 'GB', kind: 'reserve' as const },
        }]) as AdminDashboardLive['nodes'],
      }) }, isLoading: false,
    });
    const { container } = show();
    expect(screen.getByTestId('mini-disk-committed').textContent).toBe('80%committed');
    const band = container.querySelector('[data-band="reserved"]') as HTMLElement;
    expect(band.style.width).toBe('16.3%');
    expect(band.className).toMatch(/dark:/);
    const row = container.querySelector('a[href="/cluster/nodes"][class*="grid-cols-"]');
    // Free is what can still be committed: 337 less 55 held back less 227.
    expect(row?.textContent).toContain('Disk free55 GB');
    expect(row?.textContent).toContain('Disk held back55 GB, never committed to volumes');
  });

  it('splits each node\'s memory into process memory and the cache inside free', () => {
    liveFn.mockReturnValue({
      data: { data: live({
        nodes: okSection([{
          name: 'sv1', role: 'server', ready: true, pressures: [], evictionsLastHour: 0,
          diskUsedPct: 21, pods: 48, kubeletVersion: 'v1.36.2+k3s1',
          calico: 'ok' as const, csi: 'ok' as const, ingressMode: 'default', tenantWorkloads: true,
          cpu: { inUse: 0.7, committed: 2, total: 7.5, unit: 'cores', kind: 'reserve' as const },
          memory: { inUse: 4.85, cache: 3.19, committed: 3.45, total: 14.36, unit: 'GiB', kind: 'reserve' as const },
          disk: null,
        }]) as AdminDashboardLive['nodes'],
      }) }, isLoading: false,
    });
    const { container } = show();
    const row = container.querySelector('a[href="/cluster/nodes"][class*="grid-cols-"]');
    expect(row?.textContent).toContain('4.85 / 3.45');
    expect(row?.textContent).toContain('Memory cache3.19 GiB');
    expect(row?.textContent).toContain('Memory free9.51 GiB');
    expect(row?.querySelectorAll('[data-band="cache"]').length).toBe(1);
  });

  it('shows the cluster\'s memory cache as a band and in the legend, counted in free', () => {
    liveFn.mockReturnValue({
      data: { data: live({
        cluster: okSection({
          cpu: { inUse: 0.9, committed: 6.87, total: 7.5, unit: 'cores', kind: 'reserve' as const },
          memory: { inUse: 15.2, cache: 5.8, committed: 15.84, total: 43.08, unit: 'GiB', kind: 'reserve' as const },
          storage: { inUse: 178, committed: 160, total: 540, unit: 'GB', kind: 'consume' as const },
          storageBreakdown: { tenants: 33, mail: 38, system: 2.7, imagesAndOther: 25 },
          nodeCount: 3, survivesSingleNodeLoss: true, worstNode: 'sv1', worstNodeLoss: null,
        }),
      }) }, isLoading: false,
    });
    const { container } = show();
    expect(container.querySelectorAll('[data-band="cache"]').length).toBe(1);
    expect(screen.getByText(/^cache 5\.8/)).toBeInTheDocument();
    // Free stays total less the larger claim — 43.08 − 15.84 — and the hover
    // card says the cache is inside it.
    expect(screen.getByText('27.2 free')).toBeInTheDocument();
    expect(screen.getByText(/counted in free/)).toBeInTheDocument();
  });

  it('names only the cache that fits in free beside the band, and the rest in the hover card', () => {
    // Committed 40 of 43.08 leaves 3.08 free; 5.8 of cache cannot all be in it.
    liveFn.mockReturnValue({
      data: { data: live({
        cluster: okSection({
          cpu: { inUse: 0.9, committed: 6.87, total: 7.5, unit: 'cores', kind: 'reserve' as const },
          memory: { inUse: 15.2, cache: 5.8, committed: 40, total: 43.08, unit: 'GiB', kind: 'reserve' as const },
          storage: { inUse: 178, committed: 160, total: 540, unit: 'GB', kind: 'consume' as const },
          storageBreakdown: { tenants: 33, mail: 38, system: 2.7, imagesAndOther: 25 },
          nodeCount: 3, survivesSingleNodeLoss: true, worstNode: 'sv1', worstNodeLoss: null,
        }),
      }) }, isLoading: false,
    });
    show();
    expect(screen.getByText(/^cache 3\.1/)).toBeInTheDocument();
    expect(screen.queryByText(/^cache 5\.8/)).toBeNull();
    expect(screen.getByText(/5\.8 GiB · 3\.1 GiB of it in free/)).toBeInTheDocument();
  });

  it('answers status, last backup and size for EVERY backup class', () => {
    // The old grid answered "last backup" for `tenant` only — system and mail
    // were permanently blank — and spent its fourth square on a bundle count.
    show();
    for (const cls of ['system', 'tenant', 'mail']) {
      expect(screen.getByText(cls)).toBeInTheDocument();
    }
    // A class with a target but no successful run is NOT healthy, and an
    // unmeasured size is a dash, not 0.
    expect(screen.getByText('never')).toBeInTheDocument();
    expect(screen.getByTestId('backups-class-system')).toHaveTextContent('—');
    expect(screen.getByTestId('backups-class-tenant')).toHaveTextContent('64.0 GB');
    // Mail has its own repository — the mail store's snapshots — and its own size.
    expect(screen.getByTestId('backups-class-mail')).toHaveTextContent('38.8 GB');
  });

  it('marks a size that is only a floor', () => {
    const data = summary().backups.data!;
    summaryFn.mockReturnValue({ data: { data: summary({
      backups: okSection({ ...data, classes: data.classes.map((c) => c.backupClass === 'tenant' ? { ...c, repoBytesPartial: true } : c) }),
    }) }, isLoading: false });
    show();
    expect(screen.getByTestId('backups-class-tenant')).toHaveTextContent('≥64.0 GB');
  });

  it('a small repository shows its size in a unit that is not "0.0 GB"', () => {
    const data = summary().backups.data!;
    summaryFn.mockReturnValue({ data: { data: summary({
      backups: okSection({ ...data, classes: data.classes.map((c) => c.backupClass === 'mail' ? { ...c, repoBytes: 991_634 } : c) }),
    }) }, isLoading: false });
    show();
    expect(screen.getByTestId('backups-class-mail')).toHaveTextContent('991.6 kB');
  });

  it('states plainly that one node has no redundancy', () => {
    show();
    expect(screen.getByText(/no redundancy/i)).toBeInTheDocument();
  });
});

describe('Operator console — degraded sections', () => {
  it('a failed section says so instead of rendering blank', () => {
    liveFn.mockReturnValue({
      data: { data: live({
        mail: { state: 'failed', reason: 'stalwart did not answer within 2500ms', observedAt: null, data: null },
      }) }, isLoading: false,
    });
    show();
    expect(screen.getByText(/could not be read/i)).toBeInTheDocument();
    expect(screen.getByText(/stalwart did not answer/i)).toBeInTheDocument();
  });

  it('one failed section does not take the others down', () => {
    liveFn.mockReturnValue({
      data: { data: live({
        mail: { state: 'failed', reason: 'boom', observedAt: null, data: null },
      }) }, isLoading: false,
    });
    show();
    // Web defence still renders its figures (the value appears in the tile
    // and again in its hover card, so count rather than expect exactly one).
    expect(screen.getAllByText('930130').length).toBeGreaterThan(0);
  });
});

describe('Operator console — backups by class', () => {
  it('shows the three shim classes rather than one blended number', () => {
    show();
    for (const cls of ['system', 'tenant', 'mail']) {
      expect(screen.getByText(cls)).toBeInTheDocument();
    }
  });
});

/**
 * Operator report: the orphaned-volumes card navigated to the storage page,
 * where they then had to find the button that opens the management modal. The
 * modal is the thing that answers the question — it lists each volume with
 * snapshot and delete beside it — so the card opens it directly.
 *
 * `categoryId` cannot carry that intent: the volume-fullness and
 * orphaned-volume alerts share `admin.cluster_storage_capacity`, and so does
 * `href`. The alert names its own action.
 */
describe('Operator console — alerts that open something in place', () => {
  const ORPHAN = {
    categoryId: 'admin.cluster_storage_capacity', severity: 'warning' as const, value: '4 GiB',
    title: 'Orphaned volume', subtitle: 'Acme Trading · PVC gone 20d ago',
    href: '/cluster/storage', action: 'orphaned-volumes' as const,
    detail: [['Acme Trading', '4 GiB on disk']] as Array<[string, string]>, note: null,
  };

  beforeEach(() => {
    summaryFn.mockReturnValue({ data: { data: summary() }, isLoading: false });
  });

  it('renders the orphaned-volume alert as a button, not a link', () => {
    liveFn.mockReturnValue({
      data: { data: live({ clusterAlerts: okSection([ORPHAN]) }) }, isLoading: false,
    });
    show();
    const chip = screen.getByTestId('alert-chip');
    expect(chip.tagName).toBe('BUTTON');
    // A link would still be here if the action were ignored.
    expect(chip.getAttribute('href')).toBeNull();
  });

  it('opens the management modal when clicked', async () => {
    liveFn.mockReturnValue({
      data: { data: live({ clusterAlerts: okSection([ORPHAN]) }) }, isLoading: false,
    });
    show();
    expect(screen.queryByText(/Manage Orphaned Volumes/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alert-chip'));
    await waitFor(() => expect(screen.getByText(/Manage Orphaned Volumes/i)).toBeInTheDocument());
  });

  it('leaves an alert with no action as a link', () => {
    // The fullness alert shares the same categoryId and href, so this is the
    // case that would break if the discriminator were either of those.
    liveFn.mockReturnValue({
      data: { data: live({ clusterAlerts: okSection([{ ...ORPHAN, action: null, title: 'Volume nearly full' }]) }) },
      isLoading: false,
    });
    show();
    const chip = screen.getByTestId('alert-chip');
    expect(chip.tagName).toBe('A');
    expect(chip.getAttribute('href')).toBe('/cluster/storage');
  });
});


/**
 * Operator feedback on the console chrome: the rules beside and under every
 * heading drew the eye along the page during exactly the reads that matter,
 * the counts beside a heading repeated what the section already showed, and
 * there was no way to re-read the page without waiting out a poll interval you
 * cannot see.
 */
describe('Operator console — chrome', () => {
  it('gives headings a name and nothing else', () => {
    show();
    expect(screen.getByText('Cluster capacity')).toBeInTheDocument();
    // The legend that used to sit beside it, and the open-count beside
    // "Needs attention".
    expect(screen.queryByText(/in use · committed · schedulable/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ open/)).not.toBeInTheDocument();
  });

  it('draws no rule beside or under a heading', () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><Dashboard /></MemoryRouter>
      </QueryClientProvider>,
    );
    // The trailing rule was a flex-filling 1px span; the one under the title
    // was a border on <header>.
    expect(container.querySelector('.h-px.flex-1')).toBeNull();
    expect(container.querySelector('header')!.className).not.toMatch(/border-b/);
  });

  it('refreshes both polls on demand, in line with the title', () => {
    const summaryRefetch = vi.fn();
    const liveRefetch = vi.fn();
    summaryFn.mockReturnValue({ data: { data: summary() }, isLoading: false, isFetching: false, refetch: summaryRefetch });
    liveFn.mockReturnValue({ data: { data: live() }, isLoading: false, isFetching: false, refetch: liveRefetch });
    show();
    const btn = screen.getByTestId('dashboard-refresh');
    // Beside the h1, not stranded in a section below it.
    expect(btn.closest('header')).not.toBeNull();
    fireEvent.click(btn);
    // BOTH: the console is fed by two endpoints and a half-refresh would leave
    // the capacity tiles stale beside fresh alerts.
    expect(summaryRefetch).toHaveBeenCalledTimes(1);
    expect(liveRefetch).toHaveBeenCalledTimes(1);
  });

  it('disables the refresh while a fetch is already in flight', () => {
    summaryFn.mockReturnValue({ data: { data: summary() }, isLoading: false, isFetching: true, refetch: vi.fn() });
    liveFn.mockReturnValue({ data: { data: live() }, isLoading: false, isFetching: false, refetch: vi.fn() });
    show();
    expect(screen.getByTestId('dashboard-refresh')).toBeDisabled();
  });
});

/**
 * Every figure that turns amber or red names what it counts. The hover cards
 * repeated the figures ("Overdue for renewal 2"), and the Updates tile and the
 * Scheduled tasks "Overdue" cell were constants that could never warn.
 */
describe('Operator console — status tiles name their subjects', () => {
  const named = (o: Partial<AdminDashboardSummary>) =>
    summaryFn.mockReturnValue({ data: { data: summary(o) }, isLoading: false });

  it('Certificates: the overdue and failing ones, and how many are left out', () => {
    named({ certificates: okSection({
      issued: 38, wildcards: 28, nearestExpiryDays: 3, failing: 1, overdue: 6, needsAttention: 7,
      attention: [{ name: '*.example.test', detail: 'renewal overdue · 3 days left · Example Tenant' }],
    }) });
    show();
    expect(screen.getByText('*.example.test')).toBeInTheDocument();
    expect(screen.getByText('renewal overdue · 3 days left · Example Tenant')).toBeInTheDocument();
    expect(screen.getByText('6 not shown')).toBeInTheDocument();
  });

  it('Scheduled tasks: a real "Never run" instead of the constant "Overdue", and the failed jobs named', () => {
    named({ scheduledTasks: okSection({
      total: 16, enabled: 14, failed24h: 1, neverRun: 2, overdue: 0,
      failed: [{ name: 'Example Tenant · nightly-import', detail: 'failed 1 h ago · HTTP 500' }],
      neverRunJobs: [{ name: 'weekly-report', detail: 'schedule 0 6 * * 1' }],
    }) });
    show();
    expect(screen.queryByText('Overdue')).not.toBeInTheDocument();
    expect(screen.getByText('Never run')).toBeInTheDocument();
    expect(screen.getByText('Example Tenant · nightly-import')).toBeInTheDocument();
    expect(screen.getByText('weekly-report')).toBeInTheDocument();
  });

  it('Updates: which release is available, and which apps are behind or past end-of-life', () => {
    named({ updates: okSection({
      platformCurrent: false, platformInstalled: '2026.11.3', platformAvailable: '2026.11.4',
      deploymentsBehind: 1, behind: [{ name: 'Example Tenant · blog', detail: 'WordPress 6.4 → 6.5' }],
      autoUpgradeEnabled: 2,
      eolRuntimes: 1, eol: [{ name: 'Example Tenant · db', detail: 'MariaDB 10.5 · end of life 2025-06-24' }],
    }) });
    show();
    expect(screen.getByText('Behind')).toBeInTheDocument();
    expect(screen.getByText('2026.11.3 → 2026.11.4 available')).toBeInTheDocument();
    expect(screen.getByText('WordPress 6.4 → 6.5')).toBeInTheDocument();
    expect(screen.getByText('MariaDB 10.5 · end of life 2025-06-24')).toBeInTheDocument();
  });

  it('Tenancy and Backups: the tenants being provisioned and the ones never backed up', () => {
    named({
      tenants: okSection({ active: 26, total: 27, routes: 45, domains: 32, provisioningInFlight: 1,
        provisioning: [{ name: 'New Tenant', detail: 'create · namespace · 4 min' }] }),
      backups: okSection({ ...summary().backups.data!, tenantsNeverBackedUp: 1,
        neverBackedUp: [{ name: 'Quiet Tenant', detail: 'active 30 days, no completed backup' }] }),
    });
    show();
    expect(screen.getByText('New Tenant')).toBeInTheDocument();
    expect(screen.getByText('create · namespace · 4 min')).toBeInTheDocument();
    expect(screen.getByText('Quiet Tenant')).toBeInTheDocument();
  });

  it('Mail: the outbound queue and the mailboxes over quota', () => {
    liveFn.mockReturnValue({ data: { data: live({
      mail: okSection({ sent7d: 332, queueDepth: 0, queueReachable: false, mailboxes: 72, emailDomains: 19,
        rateLimited7d: 0, overQuotaMailboxes: 1, overQuota: [{ name: 'full@example.test', detail: '1024 / 1024 MB' }] }),
    }) }, isLoading: false });
    show();
    expect(screen.getByText('mail server did not answer')).toBeInTheDocument();
    expect(screen.getByText('full@example.test')).toBeInTheDocument();
  });

  it('a hover card keeps two rows that share a label, without a key clash', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    summaryFn.mockReturnValue({
      data: { data: summary({ alerts: okSection([{
        categoryId: 'admin.slo_alert_warning', severity: 'warning' as const, value: '2',
        title: 'Monitoring warnings', subtitle: 'Node OOM · node=n1 · 1 more', href: '/monitoring/slos',
        detail: [['Node OOM', 'node=n1 · firing 12 min'], ['Node OOM', 'node=n2 · firing 3 min']], note: null,
      }]) }) },
      isLoading: false,
    });
    show();
    expect(screen.getByText('node=n1 · firing 12 min')).toBeInTheDocument();
    expect(screen.getByText('node=n2 · firing 3 min')).toBeInTheDocument();
    expect(error.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false);
    error.mockRestore();
  });
});

import { useState, useEffect } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import {
  LayoutDashboard,
  Bot,
  Users,
  Globe,
  AppWindow,
  Database,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Network,
  UserCog,
  Activity,
  ScrollText,
  Server,
  ServerCog,
  Settings,
  KeyRound,
  Package,
  Mail,
  Cloud,
  LifeBuoy,
  HardDrive,
  SlidersHorizontal,
  Cable,
  Cpu,
  Download,
  Building2,
  CreditCard,
  Workflow,
  Link2,
  Gauge,
  Upload,
  ChevronDown,
  ChevronRight,
  X,
  AlertTriangle,
  Bell,
} from 'lucide-react';
import clsx from 'clsx';
import { useSystemInfo } from '@insula/ui-shared/hooks/use-system-info';
import { useRuntimeInfo } from '@insula/ui-shared/hooks/use-runtime-info';
import NodeName from '@/components/nodes/NodeName';

/** Compact identity block under the sidebar title — installed version, the
 *  node serving us, and the build branch. Hidden until the fetch completes.
 *
 *  Labelled rather than bare: two unlabelled strings stacked under the product
 *  name read as decoration, and operators could not tell the version from the
 *  hostname at a glance. The version also carries an explicit `v` prefix —
 *  normalised, because the API may or may not already include one depending on
 *  whether the value came from a tag or from the platform-version ConfigMap,
 *  and "vv2026.9.24" is worse than either. */
function RuntimeInfoBlock() {
  const info = useRuntimeInfo();
  if (!info) return null;
  const version = `v${info.version.replace(/^v/, '')}`;
  return (
    <div className="px-5 pb-3 text-[10px] uppercase tracking-wide text-white/60" data-testid="sidebar-runtime-info">
      <div className="normal-case text-[11px] tracking-normal text-white/80" title="Installed platform version">
        Installed Version: <span className="font-mono">{version}</span>
      </div>
      {info.node && (
        <div className="normal-case text-[11px] tracking-normal text-white/70" title="The node serving this request">
          Current Server: <span className="font-mono"><NodeName name={info.node} /></span>
        </div>
      )}
      {info.branch && (
        <div className="normal-case tracking-normal text-white/60" title="Build branch">
          {info.branch}
        </div>
      )}
    </div>
  );
}

interface SimpleNavItem {
  readonly kind: 'item';
  readonly to: string;
  readonly icon: typeof LayoutDashboard;
  readonly label: string;
  /** When true, the link is "active" only on exact pathname match. Use
   *  for prefix-of-other-children paths like `/backups` when siblings
   *  live at `/backups/system`, otherwise NavLink's default prefix
   *  match lights up both rows simultaneously. */
  readonly exact?: boolean;
}
interface GroupNavItem {
  readonly kind: 'group';
  readonly id: string;
  readonly icon: typeof LayoutDashboard;
  readonly label: string;
  readonly children: ReadonlyArray<SimpleNavItem>;
}
type NavItem = SimpleNavItem | GroupNavItem;

/** A child is "active" for the purpose of group expansion when either
 *  the pathname matches exactly (for entries marked `exact`) or is a
 *  prefix-match (default React Router behaviour). Mirrors the rule
 *  used by NavLink's `end` prop so the active CSS state and the group
 *  expansion stay in lockstep. */
function isChildMatch(child: SimpleNavItem, pathname: string): boolean {
  return child.exact === true ? pathname === child.to : pathname.startsWith(child.to);
}

const navItems: ReadonlyArray<NavItem> = [
  { kind: 'item',  to: '/',                       icon: LayoutDashboard, label: 'Dashboard' },
  { kind: 'item',  to: '/tenants',                icon: Users,           label: 'Tenants' },
  { kind: 'item',  to: '/applications',           icon: AppWindow,       label: 'Applications' },
  {
    kind: 'group',
    id: 'backups',
    icon: Database,
    label: 'Backups',
    children: [
      { kind: 'item', to: '/backups',                      icon: LayoutDashboard, label: 'Dashboard', exact: true },
      { kind: 'item', to: '/backups/system',               icon: KeyRound,        label: 'System' },
      { kind: 'item', to: '/backups/tenants',              icon: Package,         label: 'Tenants' },
      { kind: 'item', to: '/backups/mail',                 icon: Mail,            label: 'Mail' },
      { kind: 'item', to: '/backups/targets',              icon: Cloud,           label: 'Remote Storage Targets' },
      { kind: 'item', to: '/backups/disaster-recovery',    icon: LifeBuoy,        label: 'Disaster Recovery' },
    ],
  },
  {
    kind: 'group',
    id: 'email',
    icon: Mail,
    label: 'Email',
    children: [
      { kind: 'item', to: '/email/domains',    icon: Globe,         label: 'Domains & Relays' },
      { kind: 'item', to: '/email/settings',   icon: Settings,      label: 'Settings' },
      { kind: 'item', to: '/email/operations', icon: Server,        label: 'Operations' },
      { kind: 'item', to: '/email/drift',      icon: AlertTriangle, label: 'Data Drift' },
    ],
  },
  {
    kind: 'group',
    id: 'security',
    icon: Shield,
    label: 'Security',
    children: [
      { kind: 'item', to: '/security/posture',        icon: ShieldCheck, label: 'Posture' },
      { kind: 'item', to: '/security/network-trust',  icon: Network,     label: 'Network Trust' },
      { kind: 'item', to: '/security/identity',       icon: UserCog,     label: 'Identity & Sessions' },
      { kind: 'item', to: '/security/web-defense',    icon: ShieldAlert, label: 'Web Defense' },
      { kind: 'item', to: '/security/oidc',           icon: KeyRound,    label: 'OIDC / SSO' },
      { kind: 'item', to: '/security/ai-agents',      icon: Bot,         label: 'AI Agents' },
    ],
  },
  { kind: 'item',  to: '/monitoring',             icon: Activity,        label: 'Monitoring' },
  { kind: 'item',  to: '/monitoring/audit-logs',  icon: ScrollText,      label: 'Audit Logs' },
  {
    kind: 'group',
    id: 'cluster',
    icon: Server,
    label: 'Cluster',
    children: [
      { kind: 'item', to: '/cluster/nodes',             icon: Server,             label: 'Nodes' },
      { kind: 'item', to: '/cluster/storage',           icon: HardDrive,          label: 'Storage' },
      { kind: 'item', to: '/cluster/cpu-scheduling',    icon: Cpu,                label: 'CPU Scheduling' },
      { kind: 'item', to: '/cluster/cluster-policies',  icon: SlidersHorizontal,  label: 'Cluster Policies' },
      { kind: 'item', to: '/cluster/networking',        icon: Network,            label: 'Networking' },
      { kind: 'item', to: '/cluster/ingress-tls',       icon: Globe,              label: 'Ingress & TLS' },
      { kind: 'item', to: '/cluster/load-balancer',     icon: Cable,              label: 'Load Balancer' },
      { kind: 'item', to: '/cluster/tunnels',           icon: Link2,              label: 'Private Worker Tunnels' },
    ],
  },
  {
    kind: 'group',
    id: 'platform',
    icon: Settings,
    label: 'Platform Settings',
    children: [
      { kind: 'item', to: '/platform/updates',          icon: Download,           label: 'Updates' },
      { kind: 'item', to: '/platform/identity',         icon: Building2,          label: 'Identity' },
      { kind: 'item', to: '/platform/plans',            icon: CreditCard,         label: 'Hosting Plans' },
      { kind: 'item', to: '/platform/plesk-migration',  icon: ServerCog,          label: 'Plesk Migration' },
      { kind: 'item', to: '/platform/limits',           icon: Gauge,              label: 'Limits & Regional' },
      { kind: 'item', to: '/platform/dns',              icon: Globe,              label: 'DNS Providers' },
      { kind: 'item', to: '/platform/integrations',     icon: Link2,              label: 'Integrations' },
      { kind: 'item', to: '/platform/lifecycle-hooks',  icon: Workflow,           label: 'Tenant Lifecycle Hooks' },
      { kind: 'item', to: '/platform/notifications',    icon: Bell,               label: 'Notifications' },
      { kind: 'item', to: '/platform/export-import',    icon: Upload,             label: 'Export / Import' },
    ],
  },
];

interface SidebarProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

export default function Sidebar({ open, onClose }: SidebarProps) {
  // Brand name comes from identity settings, never a literal — an
  // operator who renames the platform must see it here too. Falls back
  // to the same 'Hosting Platform' useDocumentTitle uses, so the tab and
  // the sidebar never disagree while /system-info is still in flight.
  const { data: systemInfo } = useSystemInfo();
  const platformName = systemInfo?.platformName ?? 'Hosting Platform';

  const location = useLocation();

  // Auto-expand any group whose child route is currently active so
  // the user lands on a visible nav item after a deep-link. Using a
  // function initializer so the Set is built once on mount, not on
  // every re-render.
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>();
    for (const item of navItems) {
      if (item.kind === 'group' && item.children.some((c) => isChildMatch(c, location.pathname))) {
        init.add(item.id);
      }
    }
    return init;
  });

  // Auto-expand on client-side navigation (NavLink keeps Sidebar
  // mounted, so initialExpanded only fires once on first render).
  // Merges into existing state so operator-collapsed groups don't
  // pop back open unless their child route is the new pathname.
  useEffect(() => {
    setExpanded((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const item of navItems) {
        if (item.kind !== 'group') continue;
        if (item.children.some((c) => isChildMatch(c, location.pathname)) && !next.has(item.id)) {
          next.add(item.id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [location.pathname]);

  const toggleGroup = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
          onClick={onClose}
          data-testid="sidebar-overlay"
        />
      )}

      <aside
        className={clsx(
          'fixed inset-y-0 left-0 z-50 flex w-64 flex-col bg-linear-to-b from-brand-500 to-accent-500 transition-transform duration-200 lg:static lg:translate-x-0 dark:from-brand-900 dark:to-accent-700',
          open ? 'translate-x-0' : '-translate-x-full',
        )}
        data-testid="sidebar"
      >
        <div className="flex h-16 items-center justify-between px-5">
          <span className="flex items-center gap-2"><img src="/insula-mark.svg" alt="" aria-hidden="true" className="h-7 w-7" /><span className="text-lg font-bold text-white">{platformName}</span></span>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-white/80 hover:text-white lg:hidden"
            aria-label="Close sidebar"
          >
            <X size={20} />
          </button>
        </div>

        <RuntimeInfoBlock />

        {/* min-h-0 is doing as much work here as overflow-y-auto: a flex item
            defaults to min-height:auto and so refuses to shrink below its
            content height, which means the scroll container never becomes
            smaller than what it holds and never scrolls. With both, the nav
            takes the space left by the header and runtime block and scrolls
            inside it. overscroll-contain stops a scroll that reaches the end
            of the nav from chaining to the page behind it. */}
        <nav
          className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-3 py-4"
          role="navigation"
          aria-label="Main"
        >
          {navItems.map((item) => {
            if (item.kind === 'item') {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/' || item.exact === true}
                  onClick={onClose}
                  className={({ isActive }) =>
                    clsx(
                      'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                      isActive
                        ? 'bg-white/20 text-white'
                        : 'text-white/70 hover:bg-white/10 hover:text-white',
                    )
                  }
                >
                  <Icon size={18} />
                  {item.label}
                </NavLink>
              );
            }
            // Group
            const GroupIcon = item.icon;
            const isExpanded = expanded.has(item.id);
            const childActive = item.children.some((c) => isChildMatch(c, location.pathname));
            return (
              <div key={item.id} data-testid={`sidebar-group-${item.id}`}>
                <button
                  type="button"
                  onClick={() => toggleGroup(item.id)}
                  className={clsx(
                    'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                    childActive
                      ? 'bg-white/15 text-white'
                      : 'text-white/70 hover:bg-white/10 hover:text-white',
                  )}
                  aria-expanded={isExpanded}
                >
                  <GroupIcon size={18} />
                  <span className="flex-1 text-left">{item.label}</span>
                  {isExpanded
                    ? <ChevronDown size={14} className="text-white/50" />
                    : <ChevronRight size={14} className="text-white/50" />}
                </button>
                {isExpanded && (
                  <div className="ml-3 mt-1 space-y-1 border-l border-white/20 pl-2">
                    {item.children.map((c) => {
                      const ChildIcon = c.icon;
                      return (
                        <NavLink
                          key={c.to}
                          to={c.to}
                          end={c.exact === true}
                          onClick={onClose}
                          className={({ isActive }) =>
                            clsx(
                              'flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                              isActive
                                ? 'bg-white/20 text-white'
                                : 'text-white/60 hover:bg-white/10 hover:text-white',
                            )
                          }
                        >
                          <ChildIcon size={14} />
                          {c.label}
                        </NavLink>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
      </aside>
    </>
  );
}

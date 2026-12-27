import { useMemo, useState, type FormEvent } from 'react';
import { ServerCog, Plus, Loader2, AlertCircle, Trash2, RefreshCw, X, ShieldCheck, ShieldAlert, ArrowRightCircle, CheckCircle2, CircleDashed, CircleAlert, MinusCircle } from 'lucide-react';
import {
  usePleskSources,
  useCreatePleskSource,
  useDeletePleskSource,
  useStartDiscovery,
  useLatestDiscovery,
  useMigrations,
  useCreateMigration,
  useRetryMigration,
} from '@/hooks/use-plesk-migration';
import { useTenants } from '@/hooks/use-tenants';
import type { PleskSourceResponse, PleskSubscription, PleskMigrationResponse, PleskMigrationLeg } from '@insula/api-contracts';
import { formatBytes } from '@/lib/format-bytes';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { useSortable, type SortAccessors } from '@insula/ui-shared/hooks/use-sortable';

const INPUT = 'mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

function fmtBytes(n: number | null | undefined): string {
  return n && n > 0 ? formatBytes(n) : '—';
}

export default function PleskMigrationPage() {
  const { data, isLoading } = usePleskSources();
  const sources = data?.data ?? [];
  const [showAdd, setShowAdd] = useState(false);

  if (isLoading) {
    return <div className="flex items-center justify-center py-20"><Loader2 size={24} className="animate-spin text-brand-500" /></div>;
  }

  return (
    <div className="space-y-6" data-testid="plesk-migration-page">
      <div className="flex items-center gap-3">
        <ServerCog size={28} className="text-brand-500" />
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Plesk Migration</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Register a Plesk source server and discover its subscriptions before migrating them onto the platform.
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        <div className="flex flex-wrap items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-4 gap-2">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Source servers</h2>
          <button type="button" onClick={() => setShowAdd((p) => !p)} className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-3 py-2 text-sm font-medium text-white hover:bg-brand-600" data-testid="add-source-button">
            {showAdd ? <X size={14} /> : <Plus size={14} />} {showAdd ? 'Cancel' : 'Add Source'}
          </button>
        </div>

        {showAdd && <AddSourceForm onClose={() => setShowAdd(false)} />}

        {sources.length === 0 ? (
          <div className="px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400">No Plesk sources registered.</div>
        ) : (
          <div className="divide-y divide-gray-100 dark:divide-gray-700">
            {sources.map((s) => <SourceRow key={s.id} source={s} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function AddSourceForm({ onClose }: { readonly onClose: () => void }) {
  const create = useCreatePleskSource();
  const [form, setForm] = useState({ name: '', hostname: '', ssh_port: '22', ssh_user: 'root', ssh_private_key: '', ssh_password: '', auth_method: 'key' as 'key' | 'password' });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      // Send EITHER the key or the password — the API requires exactly one.
      const credential = form.auth_method === 'password'
        ? { ssh_password: form.ssh_password }
        : { ssh_private_key: form.ssh_private_key };
      await create.mutateAsync({
        name: form.name, hostname: form.hostname,
        ssh_port: Number(form.ssh_port) || 22, ssh_user: form.ssh_user || 'root',
        ...credential,
      });
      onClose();
    } catch { /* error rendered below */ }
  };

  return (
    <form onSubmit={submit} className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4 space-y-3" data-testid="add-source-form">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div className="sm:col-span-2"><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Name</label><input className={INPUT} placeholder="Customer Plesk box" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required data-testid="source-name-input" /></div>
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Hostname / IP</label><input className={INPUT} placeholder="plesk.example.com" value={form.hostname} onChange={(e) => setForm({ ...form, hostname: e.target.value })} required data-testid="source-host-input" /></div>
        <div className="grid grid-cols-2 gap-2">
          <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">SSH port</label><input type="number" className={INPUT} value={form.ssh_port} onChange={(e) => setForm({ ...form, ssh_port: e.target.value })} /></div>
          <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">SSH user</label><input className={INPUT} value={form.ssh_user} onChange={(e) => setForm({ ...form, ssh_user: e.target.value })} /></div>
        </div>
      </div>
      <div>
        <span className="block text-xs font-medium text-gray-700 dark:text-gray-300">Authentication</span>
        <div className="mt-1 flex gap-4 text-sm text-gray-700 dark:text-gray-300">
          <label className="inline-flex items-center gap-1.5">
            <input type="radio" name="auth_method" checked={form.auth_method === 'key'} onChange={() => setForm({ ...form, auth_method: 'key' })} data-testid="auth-method-key" /> SSH key
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input type="radio" name="auth_method" checked={form.auth_method === 'password'} onChange={() => setForm({ ...form, auth_method: 'password' })} data-testid="auth-method-password" /> Password
          </label>
        </div>
      </div>
      {form.auth_method === 'key' ? (
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">SSH private key (PEM)</label>
          <textarea className={`${INPUT} font-mono text-xs`} rows={5} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" value={form.ssh_private_key} onChange={(e) => setForm({ ...form, ssh_private_key: e.target.value })} required data-testid="source-key-input" />
          <p className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400">Stored encrypted at rest; never displayed again.</p>
        </div>
      ) : (
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">SSH password</label>
          <input type="password" className={INPUT} autoComplete="new-password" value={form.ssh_password} onChange={(e) => setForm({ ...form, ssh_password: e.target.value })} required data-testid="source-password-input" />
          <p className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400">Stored encrypted at rest; never displayed again.</p>
        </div>
      )}
      {create.error && (
        <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400"><AlertCircle size={14} />{create.error instanceof Error ? create.error.message : 'Failed to add source'}</div>
      )}
      <div className="flex justify-end">
        <button type="submit" disabled={create.isPending} className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50" data-testid="submit-source">{create.isPending && <Loader2 size={14} className="animate-spin" />} Add Source</button>
      </div>
    </form>
  );
}

function SourceRow({ source }: { readonly source: PleskSourceResponse }) {
  const del = useDeletePleskSource();
  const discover = useStartDiscovery();
  const { data: discData } = useLatestDiscovery(source.id);
  const { data: migData } = useMigrations(source.id);
  const migrations = migData?.data ?? [];
  const [confirmDel, setConfirmDel] = useState(false);
  const latest = discData?.data?.[0];
  const running = latest?.status === 'pending' || latest?.status === 'running';
  const inventory = latest?.status === 'completed' ? latest.inventory : null;

  const pwBadge = source.passwordStorage === 'sym'
    ? { icon: ShieldCheck, text: 'reversible passwords', cls: 'text-emerald-600 dark:text-emerald-400' }
    : source.passwordStorage
      ? { icon: ShieldAlert, text: `${source.passwordStorage} passwords`, cls: 'text-amber-600 dark:text-amber-400' }
      : null;

  return (
    <div className="px-5 py-4" data-testid={`source-${source.id}`}>
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{source.name}</span>
            <span className="rounded bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs font-mono text-gray-600 dark:text-gray-300">{source.sshUser}@{source.hostname}:{source.sshPort}</span>
            {source.pleskVersion && <span className="text-xs text-gray-500 dark:text-gray-400">Plesk {source.pleskVersion}</span>}
            {pwBadge && <span className={`inline-flex items-center gap-1 text-xs ${pwBadge.cls}`}><pwBadge.icon size={12} />{pwBadge.text}</span>}
          </div>
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
            {source.lastDiscoveredAt ? `Last discovered ${new Date(source.lastDiscoveredAt).toLocaleString()}` : 'Not yet discovered'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => discover.mutate(source.id)} disabled={running || discover.isPending} className="inline-flex items-center gap-1.5 rounded-md border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50" data-testid={`discover-${source.id}`}>
            <RefreshCw size={12} className={running ? 'animate-spin' : ''} /> {running ? 'Discovering…' : 'Discover'}
          </button>
          {confirmDel ? (
            <>
              <button type="button" onClick={async () => { await del.mutateAsync(source.id); setConfirmDel(false); }} className="rounded-md bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700">Confirm</button>
              <button type="button" onClick={() => setConfirmDel(false)} className="rounded-md border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 text-xs text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50">Cancel</button>
            </>
          ) : (
            <button type="button" onClick={() => setConfirmDel(true)} className="rounded-md border border-red-200 dark:border-red-800 px-2 py-1.5 text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20" data-testid={`delete-${source.id}`}><Trash2 size={12} /></button>
          )}
        </div>
      </div>

      {latest?.status === 'failed' && (
        <div className="mt-2 flex items-center gap-2 rounded-md bg-red-50 dark:bg-red-900/20 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          <AlertCircle size={12} /> Discovery failed: {latest.error ?? 'unknown error'}
        </div>
      )}

      {inventory && (
        <InventoryTable
          subscriptions={inventory.subscriptions}
          sourceId={source.id}
          migrations={migrations}
        />
      )}
    </div>
  );
}

function InventoryTable({ subscriptions, sourceId, migrations }: {
  readonly subscriptions: readonly PleskSubscription[];
  readonly sourceId: string;
  readonly migrations: readonly PleskMigrationResponse[];
}) {
  // Latest migration per subscription (rows arrive newest-first).
  const latestFor = (name: string) => migrations.find((m) => m.subscriptionName === name) ?? null;
  const accessors = useMemo<SortAccessors<PleskSubscription>>(() => ({
    domains: (s) => s.domains.length,
    mailboxes: (s) => s.mailboxes.length,
    databases: (s) => s.databases.length,
    // No migration yet shows a Migrate button: nothing to order by.
    migration: (s) => migrations.find((m) => m.subscriptionName === s.name)?.status ?? null,
  }), [migrations]);
  const { sortedData, sortKey, sortDirection, onSort } = useSortable(subscriptions, 'name', 'asc', accessors);
  const sort = { currentKey: sortKey, direction: sortDirection, onSort } as const;
  if (subscriptions.length === 0) {
    return <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">No subscriptions found.</p>;
  }
  const th = 'text-left text-xs font-medium text-gray-500 dark:text-gray-400';
  const td = 'py-1.5 pr-4 text-sm text-gray-700 dark:text-gray-300';
  return (
    <div className="mt-3 rounded-lg border border-gray-100 dark:border-gray-700 overflow-x-auto">
      <table className="w-full" data-testid="inventory-table">
        <thead className="bg-gray-50 dark:bg-gray-900/40">
          <tr>
            <SortableHeader label="Subscription" sortKey="name" padding="py-1.5 pr-4" className={`${th} pl-3`} {...sort} />
            <SortableHeader label="Domains" sortKey="domains" padding="py-1.5 pr-4" className={th} {...sort} />
            <SortableHeader label="Mailboxes" sortKey="mailboxes" padding="py-1.5 pr-4" className={th} {...sort} />
            <SortableHeader label="Databases" sortKey="databases" padding="py-1.5 pr-4" className={th} {...sort} />
            <SortableHeader label="Mail size" sortKey="mailBytes" padding="py-1.5 pr-4" className={th} {...sort} />
            <SortableHeader label="Cron" sortKey="cronCount" padding="py-1.5 pr-4" className={th} {...sort} />
            <SortableHeader label="Migration" sortKey="migration" padding="py-1.5 pr-4" className={`${th} pr-3 text-right`} {...sort} />
          </tr>
        </thead>
        <tbody>
          {sortedData.map((s) => (
            <SubscriptionRow
              key={s.name}
              sub={s}
              sourceId={sourceId}
              migration={latestFor(s.name)}
              td={td}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SubscriptionRow({ sub, sourceId, migration, td }: {
  readonly sub: PleskSubscription;
  readonly sourceId: string;
  readonly migration: PleskMigrationResponse | null;
  readonly td: string;
}) {
  const [showDialog, setShowDialog] = useState(false);
  const [showLegs, setShowLegs] = useState(false);
  const retry = useRetryMigration(sourceId);
  const inFlight = migration?.status === 'pending' || migration?.status === 'running';

  return (
    <>
      <tr className="border-t border-gray-50 dark:border-gray-700/50" data-testid={`sub-row-${sub.name}`}>
        <td className={`${td} pl-3 font-medium text-gray-900 dark:text-gray-100`}>{sub.name}</td>
        <td className={td}>{sub.domains.length}</td>
        <td className={td}>{sub.mailboxes.length}</td>
        <td className={td}>{sub.databases.length}</td>
        <td className={td}>{fmtBytes(sub.mailBytes)}</td>
        <td className={td}>{sub.cronCount}</td>
        <td className={`${td} pr-3 text-right`}>
          {migration ? (
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => setShowLegs((p) => !p)} className="inline-flex items-center gap-1.5" data-testid={`mig-status-${sub.name}`}>
                <StatusBadge status={migration.status} spin={inFlight} />
              </button>
              {(migration.status === 'failed' || migration.status === 'partial') && (
                <button type="button" onClick={() => retry.mutate(migration.id)} disabled={retry.isPending} className="rounded-md border border-gray-200 dark:border-gray-700 px-2 py-1 text-[11px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50" data-testid={`mig-retry-${sub.name}`}>
                  {retry.isPending ? <Loader2 size={11} className="animate-spin" /> : 'Retry'}
                </button>
              )}
            </div>
          ) : (
            <button type="button" onClick={() => setShowDialog(true)} className="inline-flex items-center gap-1.5 rounded-md bg-brand-500 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-brand-600" data-testid={`migrate-${sub.name}`}>
              <ArrowRightCircle size={13} /> Migrate
            </button>
          )}
        </td>
      </tr>
      {migration && showLegs && (
        <tr className="bg-gray-50/60 dark:bg-gray-900/30">
          <td colSpan={7} className="px-3 py-2"><MigrationLegs migration={migration} /></td>
        </tr>
      )}
      {showDialog && (
        <tr>
          <td colSpan={7} className="px-0 py-0">
            <MigrateDialog sub={sub} sourceId={sourceId} onClose={() => setShowDialog(false)} />
          </td>
        </tr>
      )}
    </>
  );
}

const STATUS_META: Record<string, { icon: typeof CheckCircle2; cls: string }> = {
  completed: { icon: CheckCircle2, cls: 'text-emerald-600 dark:text-emerald-400' },
  running: { icon: Loader2, cls: 'text-brand-500' },
  pending: { icon: CircleDashed, cls: 'text-gray-500 dark:text-gray-400' },
  partial: { icon: CircleAlert, cls: 'text-amber-600 dark:text-amber-400' },
  failed: { icon: CircleAlert, cls: 'text-red-600 dark:text-red-400' },
  skipped: { icon: MinusCircle, cls: 'text-gray-500 dark:text-gray-400' },
};

function StatusBadge({ status, spin }: { readonly status: string; readonly spin?: boolean }) {
  const m = STATUS_META[status] ?? STATUS_META.pending;
  const Icon = m.icon;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium capitalize ${m.cls}`}>
      <Icon size={13} className={spin || status === 'running' ? 'animate-spin' : ''} /> {status}
    </span>
  );
}

function MigrationLegs({ migration }: { readonly migration: PleskMigrationResponse }) {
  const legs = migration.legs ?? {};
  const order = ['preflight', 'domains', 'email', 'databases', 'content', 'mail', 'cron'];
  const keys = [...order.filter((k) => k in legs), ...Object.keys(legs).filter((k) => !order.includes(k))];
  if (keys.length === 0) {
    return <p className="text-xs text-gray-500 dark:text-gray-400">Provisioning queued…</p>;
  }
  return (
    <div className="space-y-1.5" data-testid={`mig-legs-${migration.subscriptionName}`}>
      {migration.targetTenantId && (
        <p className="text-[11px] text-gray-500 dark:text-gray-400">Tenant <span className="font-mono">{migration.targetTenantId}</span></p>
      )}
      {keys.map((k) => {
        const leg = legs[k] as PleskMigrationLeg | undefined;
        if (!leg) return null;
        return (
          <div key={k} className="flex items-start gap-2 text-xs">
            <StatusBadge status={leg.status} />
            <span className="font-medium text-gray-700 dark:text-gray-300 capitalize w-20">{k}</span>
            <span className="text-gray-500 dark:text-gray-400">
              {leg.detail ?? ''}
              {leg.error && <span className="text-red-600 dark:text-red-400"> — {leg.error}</span>}
              {leg.items && leg.items.length > 0 && (
                <span className="ml-1">
                  {leg.items.map((it) => (
                    <span key={it.name} className={`ml-1 ${it.status === 'failed' ? 'text-red-600 dark:text-red-400' : it.status === 'skipped' ? 'text-gray-500 dark:text-gray-400' : 'text-emerald-600 dark:text-emerald-400'}`} title={it.message ?? ''}>
                      {it.name}{it.status === 'failed' ? ' ✗' : it.status === 'skipped' ? ' ⃝' : ' ✓'}
                    </span>
                  ))}
                </span>
              )}
            </span>
          </div>
        );
      })}
      {migration.error && <p className="text-xs text-red-600 dark:text-red-400">{migration.error}</p>}
    </div>
  );
}

function MigrateDialog({ sub, sourceId, onClose }: {
  readonly sub: PleskSubscription;
  readonly sourceId: string;
  readonly onClose: () => void;
}) {
  const { data: tenantsData } = useTenants({ limit: 100 });
  // A valid target is provisioned (has a namespace) and not withdrawn — matches
  // the backend preflight. A freshly-created tenant sits at lifecycle status
  // 'pending' until activated but is usable once provisioned, so we gate on
  // provisioningStatus, not status === 'active'.
  const tenants = (tenantsData?.data ?? []).filter(
    (t) => t.provisioningStatus === 'provisioned' && t.status !== 'suspended' && t.status !== 'archived' && !t.isSystem,
  );
  const truncated = (tenantsData?.pagination?.total_count ?? tenants.length) > 100;
  const create = useCreateMigration();
  const [tenantId, setTenantId] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!tenantId) return;
    try {
      await create.mutateAsync({
        source_id: sourceId,
        subscription_name: sub.name,
        target_tenant_id: tenantId,
      });
      onClose();
    } catch { /* error rendered below */ }
  };

  return (
    <form onSubmit={submit} className="border-y border-brand-200 dark:border-brand-800 bg-brand-50/40 dark:bg-brand-900/10 p-4 space-y-3" data-testid={`migrate-form-${sub.name}`}>
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Migrate <span className="font-mono">{sub.name}</span></h4>
        <button type="button" onClick={onClose} className="text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"><X size={14} /></button>
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        Maps this subscription onto an <strong>existing tenant</strong> you create and size first (plan, storage, mailbox limits). The migration validates capacity, then provisions {sub.domains.length} domain{sub.domains.length === 1 ? '' : 's'} and email for the domains hosting its {sub.mailboxes.length} mailbox{sub.mailboxes.length === 1 ? '' : 'es'} ({fmtBytes(sub.mailBytes)} mail), imports its {sub.databases.length} database{sub.databases.length === 1 ? '' : 's'} into a MariaDB deployment, and syncs each website's files into an Apache/PHP deployment. Mailbox data and any custom vhost config are handled separately.
      </p>
      <div>
        <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Target tenant</label>
        <select className={INPUT} value={tenantId} onChange={(e) => setTenantId(e.target.value)} required data-testid="migrate-tenant-select">
          <option value="" disabled>Select an existing tenant…</option>
          {tenants.map((t) => (
            <option key={t.id} value={t.id}>{t.name} ({t.status})</option>
          ))}
        </select>
        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
          Need a new tenant? Create and size it under <span className="font-medium">Tenants</span> first, then return here. The migration's preflight fails clearly if the tenant's plan can't fit {sub.mailboxes.length} mailboxes or the data.
        </p>
        {truncated && (
          <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">Showing the first 100 active tenants — if yours isn't listed, narrow it down in Tenants first.</p>
        )}
      </div>
      {create.error && (
        <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400"><AlertCircle size={14} />{create.error instanceof Error ? create.error.message : 'Failed to start migration'}</div>
      )}
      <div className="flex justify-end">
        <button type="submit" disabled={create.isPending || !tenantId} className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50" data-testid="migrate-submit">
          {create.isPending && <Loader2 size={14} className="animate-spin" />} Start Migration
        </button>
      </div>
    </form>
  );
}

import { useEffect, useState, type FormEvent } from 'react';
import { CreditCard, Plus, Loader2, AlertCircle, Trash2, Edit, X, Save } from 'lucide-react';
import clsx from 'clsx';
import { usePlans } from '@/hooks/use-plans';
import { useCreatePlan, useUpdatePlan, useDeletePlan } from '@/hooks/use-plan-management';
import { useSystemSettings } from '@/hooks/use-system-settings';
import { formatCurrency } from '@/lib/format-currency';
import type { CpuTier, PlanTenantStorage } from '@insula/api-contracts';
import { PlanStorageResult, PlanStorageShrinkConfirm, type PlanStorageShrink } from '@/components/plans/PlanStorageNotice';

/**
 * Narrow the select's string to the tier union. A cast would let any value
 * through to the API; anything unrecognised is treated as "inherit", which is
 * the safe reading — a plan that does not express a tier falls through to the
 * derived default.
 */
/** Distinguishes "not a number" from a legitimate null (inherit). */
const INVALID_BURST = Symbol('invalid-burst');

/**
 * A positive number of cores, or the sentinel so the caller can SAY so. The
 * ceiling is required — a plan's CPU is its share and its ceiling, and there
 * is no cores figure left to derive one from. Number('2 cores') is NaN, and
 * JSON.stringify turns NaN into null, which would send a typo as nothing.
 */
function parseBurst(raw: string): number | typeof INVALID_BURST {
  const n = Number(raw.trim());
  return raw.trim() !== '' && Number.isFinite(n) && n >= 0.1 ? n : INVALID_BURST;
}

function asCpuTier(v: string): CpuTier | null {
  return v === 'normal' || v === 'high' || v === 'highest' ? v : null;
}

const INPUT_CLASS = 'mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-700 placeholder:text-gray-500 dark:placeholder:text-gray-400 dark:text-gray-300 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

interface PlanRow {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly cpuTier: 'normal' | 'high' | 'highest' | null;
  readonly cpuBurstCores: string;
  readonly memoryLimit: string;
  readonly storageLimit: string;
  readonly bandwidthGbLimit: number;
  readonly monthlyPriceUsd: string;
  readonly maxSubUsers: number;
  readonly maxMailboxes: number;
  readonly maxApplications: number;
  readonly maxMailboxSizeMb: number;
  readonly emailHourlySendLimit: number;
  readonly emailDailySendLimit: number;
  readonly allowCustomContainers: boolean;
  readonly status: string;
}

export default function PlanManagement() {
  const { data: plansData, isLoading } = usePlans();
  const plans = (plansData?.data ?? []) as readonly PlanRow[];
  const [showAdd, setShowAdd] = useState(false);

  if (isLoading) return <div className="flex items-center justify-center py-20"><Loader2 size={24} className="animate-spin text-brand-500" /></div>;

  return (
    <div className="space-y-6" data-testid="plan-management-page">
      <div className="flex items-center gap-3">
        <CreditCard size={28} className="text-brand-500" />
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Hosting Plans</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">Manage hosting plans and resource limits.</p>
        </div>
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        <div className="flex flex-wrap items-center justify-between border-b border-gray-100 dark:border-gray-700 px-5 py-4 gap-2">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Plans</h2>
          <button type="button" onClick={() => setShowAdd((p) => !p)} className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-3 py-2 text-sm font-medium text-white hover:bg-brand-600" data-testid="add-plan-button">
            {showAdd ? <X size={14} /> : <Plus size={14} />} {showAdd ? 'Cancel' : 'Add Plan'}
          </button>
        </div>

        {showAdd && <PlanForm onClose={() => setShowAdd(false)} />}

        {plans.length === 0 ? (
          <div className="px-5 py-8 text-center text-sm text-gray-500 dark:text-gray-400">No hosting plans configured.</div>
        ) : (
          <div className="divide-y divide-gray-100 dark:divide-gray-700">{plans.map((p) => <PlanRowComp key={p.id} plan={p} />)}</div>
        )}
      </div>
    </div>
  );
}

function PlanForm({ onClose, initial }: { readonly onClose: () => void; readonly initial?: PlanRow }) {
  const create = useCreatePlan();
  const update = useUpdatePlan();
  const { data: sysResp } = useSystemSettings();
  const currency = sysResp?.data?.currency ?? 'USD';
  const isEdit = Boolean(initial);
  const [validationError, setValidationError] = useState<Error | null>(null);

  const [form, setForm] = useState({
    code: initial?.code ?? '', name: initial?.name ?? '', description: initial?.description ?? '',
    memory_limit: initial?.memoryLimit ?? '1.00',
    // '' = the default share; it must survive the round trip as null.
    cpu_tier: initial?.cpuTier ?? '',
    cpu_burst_cores: initial?.cpuBurstCores ?? '1',
    storage_limit: initial?.storageLimit ?? '10.00', monthly_price_usd: initial?.monthlyPriceUsd ?? '5.00',
    bandwidth_gb_limit: String(initial?.bandwidthGbLimit ?? 100),
    max_sub_users: String(initial?.maxSubUsers ?? 3),
    max_mailboxes: String(initial?.maxMailboxes ?? 50),
    max_applications: String(initial?.maxApplications ?? 5),
    max_mailbox_size_mb: String(initial?.maxMailboxSizeMb ?? 1024),
    email_hourly_send_limit: String(initial?.emailHourlySendLimit ?? 50),
    email_daily_send_limit: String(initial?.emailDailySendLimit ?? 100),
    allow_custom_containers: initial?.allowCustomContainers ?? false,
  });

  // A smaller storage size the tenants on the plan would be left over (409),
  // and, once saved, what the storage change did to them.
  const [shrink, setShrink] = useState<PlanStorageShrink | null>(null);
  const [storageResult, setStorageResult] = useState<PlanTenantStorage | null>(null);
  // An edit after the refusal makes its sizes stale: back to the plain form.
  useEffect(() => { setShrink(null); }, [form]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await save(false);
  };

  const save = async (keepTenantStorage: boolean) => {
    const payload = {
      ...form,
      bandwidth_gb_limit: Number(form.bandwidth_gb_limit),
      max_sub_users: Number(form.max_sub_users),
      max_mailboxes: Number(form.max_mailboxes),
      max_applications: Number(form.max_applications),
      max_mailbox_size_mb: Number(form.max_mailbox_size_mb),
      email_hourly_send_limit: Number(form.email_hourly_send_limit),
      email_daily_send_limit: Number(form.email_daily_send_limit),
      // ★ Blank -> null (the default share), never Number('') === 0.
      cpu_tier: asCpuTier(form.cpu_tier),
      cpu_burst_cores: 0, // replaced below; see the guard
      allow_custom_containers: form.allow_custom_containers,
    };
    const burst = parseBurst(form.cpu_burst_cores);
    if (burst === INVALID_BURST) {
      // Tell the admin. Throwing here would escape the handler entirely and
      // show nothing at all, which is worse than the silent inherit it
      // replaces.
      setValidationError(new Error(`Burst ceiling must be a number of cores (at least 0.1), not "${form.cpu_burst_cores}"`));
      return;
    }
    payload.cpu_burst_cores = burst;
    setValidationError(null);
    try {
      if (isEdit && initial) {
        const res = await update.mutateAsync({ id: initial.id, ...payload, ...(keepTenantStorage ? { keep_tenant_storage: true } : {}) });
        setShrink(null);
        const ts = res?.data?.tenantStorage;
        if (ts && (ts.grown > 0 || ts.kept > 0 || ts.failed.length > 0)) {
          setStorageResult(ts);
          return;
        }
      } else { await create.mutateAsync(payload); }
      onClose();
    } catch (err) {
      const apiErr = err as { code?: string; details?: Partial<PlanStorageShrink> };
      const d = apiErr?.details;
      if (isEdit && apiErr?.code === 'PLAN_STORAGE_SHRINK_AFFECTS_TENANTS' && d?.tenantCount != null) {
        update.reset();
        setShrink({ tenantCount: d.tenantCount, tenants: d.tenants ?? [], currentGi: d.currentGi ?? 0, targetGi: d.targetGi ?? 0 });
      }
      // Anything else is shown under the form.
    }
  };

  // A validation failure is not a mutation failure, so it needs its own
  // channel — the payload is assembled before the mutation is ever called.
  const error = validationError ?? (isEdit ? update.error : create.error);
  const isPending = isEdit ? update.isPending : create.isPending;

  return (
    <form onSubmit={handleSubmit} className="border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4 space-y-3" data-testid={isEdit ? 'edit-plan-form' : 'add-plan-form'}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Code</label><input type="text" className={INPUT_CLASS} placeholder="starter" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} required disabled={isEdit} data-testid="plan-code-input" /></div>
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Name</label><input type="text" className={INPUT_CLASS} placeholder="Starter" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required data-testid="plan-name-input" /></div>
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Price ({currency}/mo)</label><input type="text" className={INPUT_CLASS} placeholder="5.00" value={form.monthly_price_usd} onChange={(e) => setForm({ ...form, monthly_price_usd: e.target.value })} required data-testid="plan-price-input" /></div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">CPU tier</label>
          <select
            className={INPUT_CLASS}
            value={form.cpu_tier}
            onChange={(e) => setForm({ ...form, cpu_tier: e.target.value })}
            data-testid="plan-cpu-tier"
          >
            {/* First option is "inherit", so a plan that has never set a tier
                does not silently acquire one the moment the form is saved. */}
            <option value="">Default (High)</option>
            <option value="normal">Normal — 1x share</option>
            <option value="high">High — 2x share</option>
            <option value="highest">Highest — 4x share</option>
          </select>
          <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">Share under contention. Idle workloads burst freely regardless.</p>
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Burst ceiling (cores)</label>
          <input
            type="text"
            className={INPUT_CLASS}
            value={form.cpu_burst_cores}
            onChange={(e) => setForm({ ...form, cpu_burst_cores: e.target.value })}
            required
            data-testid="plan-cpu-burst"
          />
          <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">Most one container may use. Throttles when reached — never killed.</p>
        </div>
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Memory Limit (GB)</label><input type="text" className={INPUT_CLASS} value={form.memory_limit} onChange={(e) => setForm({ ...form, memory_limit: e.target.value })} required /></div>
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Storage Limit (GB)</label><input type="text" className={INPUT_CLASS} value={form.storage_limit} onChange={(e) => setForm({ ...form, storage_limit: e.target.value })} required data-testid="plan-storage-input" /></div>
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Bandwidth (GB/mo)</label>
          <input type="number" min="1" step="1" className={INPUT_CLASS} value={form.bandwidth_gb_limit} onChange={(e) => setForm({ ...form, bandwidth_gb_limit: e.target.value })} required />
          {/* The meter subtracts platform-scheduled backup egress, so this
              number is what the tenant serves — not what the namespace moves. */}
          <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">Egress the tenant serves. Backups the platform schedules are not counted.</p>
        </div>
        <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Max Sub-Users</label><input type="number" className={INPUT_CLASS} min={0} max={100} required value={form.max_sub_users} onChange={(e) => setForm({ ...form, max_sub_users: e.target.value })} data-testid="plan-max-sub-users-input" /></div>
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Max Applications</label>
          {/* `required`: an empty box would submit Number('') === 0 and stop
              every tenant on the plan from deploying anything. */}
          <input
            type="number"
            className={INPUT_CLASS}
            min={0}
            max={1000}
            required
            value={form.max_applications}
            onChange={(e) => setForm({ ...form, max_applications: e.target.value })}
            data-testid="plan-max-applications-input"
          />
          <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
            Catalog apps, custom containers, stacks and private workers; stopped ones count. A tenant already above it keeps what it has.
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Max Mailboxes</label>
          {/* min 0, not 1: a plan with no mail is a real product, and the
              contract has always allowed it. `required` matters because an
              empty box submits Number('') === 0 — which would silently take
              mail away from EVERY tenant on the plan. */}
          <input
            type="number"
            className={INPUT_CLASS}
            min={0}
            max={10000}
            required
            value={form.max_mailboxes}
            onChange={(e) => setForm({ ...form, max_mailboxes: e.target.value })}
            data-testid="plan-max-mailboxes-input"
          />
          {form.max_mailboxes.trim() === '0' && (
            <p className="mt-1 text-xs text-amber-600 dark:text-amber-400" data-testid="plan-zero-mailboxes-hint">
              0 disables email for every tenant on this plan. Existing mailboxes keep
              working; no new ones can be created.
            </p>
          )}
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Max Mailbox Size (MB)</label>
          <input
            type="number"
            className={INPUT_CLASS}
            min={50}
            max={102400}
            value={form.max_mailbox_size_mb}
            onChange={(e) => setForm({ ...form, max_mailbox_size_mb: e.target.value })}
            data-testid="plan-max-mailbox-size-input"
          />
          <p className="text-[10px] text-gray-500 dark:text-gray-400 mt-0.5">Per-mailbox cap; defaults new mailboxes</p>
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Email Sends / Hour</label>
          <input
            type="number"
            className={INPUT_CLASS}
            min={0}
            max={1000000}
            value={form.email_hourly_send_limit}
            onChange={(e) => setForm({ ...form, email_hourly_send_limit: e.target.value })}
            data-testid="plan-email-hourly-input"
          />
          <p className="text-[10px] text-gray-500 dark:text-gray-400 mt-0.5">0 blocks sending; per-tenant overrides win</p>
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Email Sends / Day</label>
          <input
            type="number"
            className={INPUT_CLASS}
            min={0}
            max={10000000}
            value={form.email_daily_send_limit}
            onChange={(e) => setForm({ ...form, email_daily_send_limit: e.target.value })}
            data-testid="plan-email-daily-input"
          />
        </div>
      </div>
      <label className="flex items-start gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 cursor-pointer" data-testid="plan-allow-custom-containers">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 rounded border-gray-300 dark:border-gray-600 text-brand-600 focus:ring-brand-500"
          checked={form.allow_custom_containers}
          onChange={(e) => setForm({ ...form, allow_custom_containers: e.target.checked })}
        />
        <span>
          <span className="block text-xs font-medium text-gray-700 dark:text-gray-300">Allow Custom Containers</span>
          <span className="block text-[10px] text-gray-500 dark:text-gray-400">Lets tenants on this plan deploy bring-your-own container images (ADR-036) and create private workers. Off by default; can be overridden per tenant.</span>
        </span>
      </label>
      <div><label className="block text-xs font-medium text-gray-700 dark:text-gray-300">Description</label><input type="text" className={INPUT_CLASS} placeholder="Optional description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
      {error && <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400"><AlertCircle size={14} />{error instanceof Error ? error.message : 'Failed'}</div>}
      {shrink && <PlanStorageShrinkConfirm shrink={shrink} pending={update.isPending} onKeep={() => { void save(true); }} onCancel={() => setShrink(null)} />}
      {storageResult && <PlanStorageResult result={storageResult} sizeGi={Number(form.storage_limit)} onClose={onClose} />}
      {!shrink && !storageResult && <div className="flex gap-2 justify-end">
        {isEdit && <button type="button" onClick={onClose} className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50">Cancel</button>}
        <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50" data-testid="submit-plan">{isPending && <Loader2 size={14} className="animate-spin" />} {isEdit ? 'Save' : 'Add Plan'}</button>
      </div>}
    </form>
  );
}

function PlanRowComp({ plan }: { readonly plan: PlanRow }) {
  const update = useUpdatePlan();
  const del = useDeletePlan();
  const { data: sysResp } = useSystemSettings();
  const currency = sysResp?.data?.currency ?? 'USD';
  const [editing, setEditing] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);

  if (editing) return <PlanForm initial={plan} onClose={() => setEditing(false)} />;

  const isDeprecated = plan.status === 'deprecated';

  return (
    <div className={clsx('px-5 py-4', isDeprecated && 'opacity-50')} data-testid={`plan-${plan.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex items-center gap-3">
          <div>
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{plan.name}</span>
            <span className="ml-2 rounded bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs font-mono text-gray-600 dark:text-gray-300">{plan.code}</span>
            {isDeprecated && <span className="ml-2 rounded bg-red-100 dark:bg-red-900/20 px-2 py-0.5 text-xs text-red-600 dark:text-red-400">deprecated</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
          <span>{formatCurrency(plan.monthlyPriceUsd, currency)}/mo</span>
          <span data-testid={`plan-tier-${plan.code}`}>{plan.cpuTier ?? 'high'} CPU share</span>
          <span>bursts to {plan.cpuBurstCores} cores</span>
          <span>{plan.memoryLimit}GB RAM</span>
          <span>{plan.storageLimit}GB disk</span>
          <span>{plan.bandwidthGbLimit}GB/mo transfer</span>
          <span>{plan.maxSubUsers} users</span>
          <span data-testid={`plan-apps-${plan.code}`}>{plan.maxApplications} applications</span>
          <span>{plan.maxMailboxes} mailboxes · {plan.maxMailboxSizeMb} MB each</span>
          <span>{plan.emailHourlySendLimit}/h · {plan.emailDailySendLimit}/d mail</span>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setEditing(true)} className="rounded-md border border-gray-200 dark:border-gray-700 px-2 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50" data-testid={`edit-plan-${plan.id}`}><Edit size={12} /></button>
            {confirmDel ? (
              <><button type="button" onClick={async () => { await del.mutateAsync(plan.id); setConfirmDel(false); }} className="rounded-md bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700">Confirm</button><button type="button" onClick={() => setConfirmDel(false)} className="rounded-md border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 text-xs text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50">Cancel</button></>
            ) : (
              <button type="button" onClick={() => setConfirmDel(true)} className="rounded-md border border-red-200 dark:border-red-800 px-2 py-1.5 text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20" data-testid={`delete-plan-${plan.id}`}><Trash2 size={12} /></button>
            )}
          </div>
        </div>
      </div>
      {plan.description && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{plan.description}</p>}
    </div>
  );
}

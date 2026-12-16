/**
 * Batch DR recover-all (S3): after a cluster rebuild, restore every LOST tenant
 * (has a completed off-site bundle + namespace absent) in one operation.
 *
 * Two-step, deliberately: PREVIEW (dry-run) resolves the target set — tenant +
 * newest bundle + namespace presence — so the operator confirms exactly which
 * tenants will be recovered; only then does RECOVER execute (per-tenant,
 * sequentially). `scope: 'missing'` never touches a live tenant; `'all'` is an
 * explicit disruptive opt-in that also restores over live tenants.
 *
 * The run itself is a `dr.recover-all` task-center task: confirming opens
 * `DrRecoverAllProgressModal` (one row per tenant, the outcome, what was
 * passed over), and the chip re-opens it. The page keeps only the preview.
 */

import LocalTime from '@insula/ui-shared/components/ui/LocalTime';
import { useState } from 'react';
import {
  LifeBuoy, RefreshCw, Play, Loader2, AlertTriangle,
  KeyRound, ShieldAlert, HelpCircle,
} from 'lucide-react';
import { useDrRecoverAllPreview, useStartRecoverAll } from '@/hooks/use-dr-recover';
import ErrorPanel from '@insula/ui-shared/components/ErrorPanel';
import DrRecoverAllProgressModal from '@/components/DrRecoverAllProgressModal';
import { extractOperatorError } from '@insula/ui-shared/lib/extract-operator-error';
import type {
  DrRecoverAllTarget, DrRecoverAllSkipped, DrEncryptionKeyPreflight,
} from '@insula/api-contracts';
import { Link } from 'react-router-dom';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { useSortable, type SortAccessors } from '@insula/ui-shared/hooks/use-sortable';

type Scope = 'missing' | 'all';

/** A tenant row's name as shown — the short id when the name is gone. */
const tenantLabel = (r: { tenantName: string | null; tenantId: string }): string => r.tenantName ?? r.tenantId;

const TARGET_SORT: SortAccessors<DrRecoverAllTarget> = {
  tenant: tenantLabel,
  components: (t) => (t.components.length > 0 ? t.components.join(', ') : null),
  namespace: (t) => (t.namespacePresent ? 'present (live)' : 'absent (lost)'),
};

const SKIPPED_SORT: SortAccessors<DrRecoverAllSkipped> = {
  tenant: tenantLabel,
  bundleStatus: (r) => r.latestBundleStatus ?? 'never backed up',
};

const HEAD = { padding: 'px-3 py-2' } as const;

export default function RecoverAllTab() {
  const [scope, setScope] = useState<Scope>('missing');
  const [confirming, setConfirming] = useState(false);
  // R25 §4. Opting past the encryption-key refusal is a separate, deliberate
  // act from confirming the recover — so it is a separate control, and it
  // resets with every new preview rather than persisting across runs.
  const [overrideKeyMismatch, setOverrideKeyMismatch] = useState(false);
  const preview = useDrRecoverAllPreview();
  const recover = useStartRecoverAll();
  // The running batch's task — its progress modal is open while set.
  const [progressTaskId, setProgressTaskId] = useState<string | null>(null);

  const targets: readonly DrRecoverAllTarget[] = preview.data?.data.targets ?? [];
  // R25 §3. The preview answers "what would happen"; the run's modal answers
  // "what did" from the same list. A tenant that was passed over matters
  // equally in each, so both show it.
  const skipped: readonly DrRecoverAllSkipped[] = preview.data?.data.skipped ?? [];
  // `namespace_present` under scope=missing is the feature working as asked;
  // only a missing/unusable bundle is something an operator must act on.
  const unrecoverable = skipped.filter((s) => s.reason === 'no_completed_bundle');
  // Deleted on purpose: kept recoverable, but never swept back in by a fleet run.
  const deletedSkips = skipped.filter((s) => s.reason === 'deleted');
  const keyCheck: DrEncryptionKeyPreflight | undefined = preview.data?.data.encryptionKey;
  const keyBlocked = keyCheck?.verdict === 'mismatch' && !overrideKeyMismatch;

  const runPreview = () => {
    setConfirming(false);
    setOverrideKeyMismatch(false);
    recover.reset();
    preview.mutate({ scope });
  };
  const runRecover = () => {
    setConfirming(false);
    recover.mutate({ scope, allowEncryptionKeyMismatch: overrideKeyMismatch }, {
      onSuccess: (resp) => {
        setProgressTaskId(resp.data.taskId);
        // The preview is spent: the run is in the modal / task center now, and
        // a stale target list would only invite starting the same batch again.
        preview.reset();
      },
    });
  };

  return (
    <div className="space-y-5">
      <header className="flex items-start gap-3">
        <LifeBuoy size={22} className="mt-0.5 flex-shrink-0 text-gray-700 dark:text-gray-300" />
        <div>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Recover all lost tenants</h2>
          <p className="mt-1 max-w-2xl text-sm text-gray-600 dark:text-gray-400">
            After a cluster rebuild, restore every tenant whose namespace is gone but which still has a
            completed off-site bundle — in one operation. Each tenant is re-provisioned and restored from its
            newest bundle. Always <span className="font-medium">preview</span> first to confirm the set.
          </p>
        </div>
      </header>

      {/* scope */}
      <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
        <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
          <input
            type="radio"
            name="recover-all-scope"
            checked={scope === 'missing'}
            onChange={() => setScope('missing')}
            className="accent-blue-600"
          />
          <span><span className="font-medium">Lost tenants only</span> (recommended) — namespace absent; never touches a live tenant.</span>
        </label>
        <label className="mt-2 flex items-center gap-2 text-sm text-amber-700 dark:text-amber-300">
          <input
            type="radio"
            name="recover-all-scope"
            checked={scope === 'all'}
            onChange={() => setScope('all')}
            className="accent-amber-600"
          />
          <span><AlertTriangle size={13} className="mr-1 inline" /><span className="font-medium">All tenants with a bundle</span> — DISRUPTIVE: also restores over live tenants.</span>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={runPreview}
          disabled={preview.isPending || recover.isPending}
          className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
        >
          {preview.isPending ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
          Preview lost tenants
        </button>
        {preview.data && targets.length > 0 && !keyBlocked && (
          confirming ? (
            <span className="inline-flex items-center gap-2 text-sm">
              <span className="text-gray-700 dark:text-gray-300">Recover {targets.length} tenant(s){scope === 'all' ? ' (incl. live)' : ''}?</span>
              <button
                type="button"
                onClick={runRecover}
                disabled={recover.isPending}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 ${scope === 'all' ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700'}`}
              >
                {recover.isPending ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />} Confirm recover
              </button>
              <button type="button" onClick={() => setConfirming(false)} className="text-sm text-gray-500 hover:underline dark:text-gray-400">Cancel</button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              disabled={recover.isPending}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <Play size={15} /> Recover {targets.length} tenant(s)
            </button>
          )
        )}
      </div>

      {preview.isError && <ErrorPanel error={extractOperatorError(preview.error)} severity="error" onRetry={runPreview} />}
      {recover.isError && <ErrorPanel error={extractOperatorError(recover.error)} severity="error" />}

      {/* R25 §4: can this cluster read its own encrypted credentials? Shown on
          every preview — an operator cannot tell a check that passed from one
          that never ran unless both say so. (A run started past a mismatch
          says so in its progress modal.) */}
      {keyCheck && (
        <EncryptionKeyPanel
          check={keyCheck}
          overridden={overrideKeyMismatch}
          onOverride={setOverrideKeyMismatch}
          canOverride
        />
      )}

      {/* preview target set */}
      {preview.data && (
        targets.length === 0 ? (
          // Only an all-clear when there is genuinely nothing to act on. With
          // unrecoverable tenants present this used to render green and say
          // "every tenant with a bundle is accounted for" — the tenants without
          // a usable bundle were exactly the ones it was not counting.
          unrecoverable.length > 0 ? (
            <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
              Nothing can be recovered: {unrecoverable.length} tenant(s) have no completed bundle. See below.
            </p>
          ) : deletedSkips.length > 0 ? (
            <p className="rounded-md border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-300">
              No lost tenants to recover. {deletedSkips.length} tenant(s) deleted on purpose are not recovered here — see below.
            </p>
          ) : (
            <p className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-200">
              No lost tenants to recover — every tenant with a bundle {scope === 'missing' ? 'has a live namespace.' : 'is accounted for.'}
            </p>
          )
        ) : (
          <TargetTable rows={targets} />
        )
      )}

      {/* R25 §3: tenants that will NOT be recovered, and why. Rendered whenever
          the list is non-empty; the run's modal repeats it, since "recovered
          9/9" is true and still not the whole answer. */}
      {unrecoverable.length > 0 && <UnrecoverableTable rows={unrecoverable} />}
      {deletedSkips.length > 0 && <DeletedSkipsTable rows={deletedSkips} />}

      {progressTaskId && (
        <DrRecoverAllProgressModal taskId={progressTaskId} onClose={() => setProgressTaskId(null)} />
      )}
    </div>
  );
}

/**
 * The encryption-key preflight (R25 §4).
 *
 * Three states, three different jobs:
 *  - `mismatch` blocks, because every tenant recover provisions a namespace,
 *    PVC and quota BEFORE it needs a secret — running anyway leaves a fleet of
 *    empty tenants behind a failure that was knowable now.
 *  - `unverified` is NOT a pass and does not read like one. Nothing was
 *    testable, so nothing is claimed.
 *  - `ok` is stated rather than left silent, and says what it does not cover.
 */
function EncryptionKeyPanel({ check, overridden, onOverride, canOverride }: {
  check: DrEncryptionKeyPreflight;
  overridden: boolean;
  onOverride: (v: boolean) => void;
  canOverride: boolean;
}) {
  if (check.verdict === 'ok') {
    return (
      <p className="flex items-start gap-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-200">
        <KeyRound size={15} className="mt-0.5 flex-shrink-0" />
        <span>
          <span className="font-medium">Encryption key verified</span> — {check.summary}
        </span>
      </p>
    );
  }

  if (check.verdict === 'unverified') {
    return (
      <p className="flex items-start gap-2 rounded-md border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800/50 dark:text-gray-300">
        <HelpCircle size={15} className="mt-0.5 flex-shrink-0" />
        <span>
          <span className="font-medium">Encryption key not verified</span> — {check.summary}
        </span>
      </p>
    );
  }

  const failing = check.probes.filter((p) => p.verdict === 'wrong_key');
  return (
    <div className="rounded-md border border-red-300 bg-red-50 p-3 dark:border-red-800 dark:bg-red-900/30">
      <div className="flex items-start gap-2">
        <ShieldAlert size={16} className="mt-0.5 flex-shrink-0 text-red-600 dark:text-red-400" />
        <div className="space-y-2 text-sm">
          <p className="font-medium text-red-900 dark:text-red-200">
            This cluster cannot decrypt {check.failed} of {check.probed} stored credentials
          </p>
          <p className="text-red-800 dark:text-red-300">{check.summary}</p>
          {check.remedy && <p className="text-red-800 dark:text-red-300">{check.remedy}</p>}
          {failing.length > 0 && (
            <ul className="list-inside list-disc text-xs text-red-700 dark:text-red-400">
              {failing.map((p) => (
                <li key={`${p.source}:${p.ref}`}>
                  {p.label ?? p.ref} <span className="opacity-70">({p.source.replace(/_/g, ' ')})</span>
                </li>
              ))}
            </ul>
          )}
          {canOverride && (
            <label className="flex items-start gap-2 pt-1 text-xs text-red-900 dark:text-red-200">
              <input
                type="checkbox"
                checked={overridden}
                onChange={(e) => onOverride(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Recover anyway. Every credential listed above must then be re-entered by hand,
                and private-image workloads will not pull until it is done.
              </span>
            </label>
          )}
        </div>
      </div>
    </div>
  );
}

function TargetTable({ rows }: { rows: readonly DrRecoverAllTarget[] }) {
  const { sortedData, sortKey, sortDirection, onSort } = useSortable(rows, 'tenant', 'asc', TARGET_SORT);
  const head = { ...HEAD, currentKey: sortKey, direction: sortDirection, onSort };
  return (
    <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-200 text-left text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <SortableHeader label="Tenant" sortKey="tenant" {...head} />
            <SortableHeader label="Bundle" sortKey="bundleId" {...head} />
            <SortableHeader label="Age" sortKey="bundleAgeDays" {...head} />
            <SortableHeader label="Components" sortKey="components" {...head} />
            <SortableHeader label="Namespace" sortKey="namespace" {...head} />
          </tr>
        </thead>
        <tbody>
          {sortedData.map((t) => (
            <tr key={t.tenantId} className="border-b border-gray-100 dark:border-gray-700/50">
              <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{t.tenantName ?? <span className="font-mono text-xs">{t.tenantId.slice(0, 8)}…</span>}</td>
              <td className="px-3 py-2 font-mono text-xs text-gray-500 dark:text-gray-400">{t.bundleId.slice(0, 16)}…</td>
              <td className="px-3 py-2">
                {t.bundleAgeDays === null
                  ? <span className="text-gray-400 dark:text-gray-500">unknown</span>
                  : (
                    <span className={t.bundleAgeDays > 7 ? 'text-amber-700 dark:text-amber-300' : 'text-gray-600 dark:text-gray-300'}>
                      {t.bundleAgeDays === 0 ? 'today' : `${t.bundleAgeDays}d old`}
                    </span>
                  )}
              </td>
              <td className="px-3 py-2 text-xs text-gray-600 dark:text-gray-300">
                {t.components.length > 0
                  ? t.components.join(', ')
                  : <span className="text-amber-700 dark:text-amber-300">none</span>}
              </td>
              <td className="px-3 py-2">
                {t.namespacePresent
                  ? <span className="text-amber-700 dark:text-amber-300">present (live)</span>
                  : <span className="text-gray-500 dark:text-gray-400">absent (lost)</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Tenants a batch recover will not touch because there is nothing to restore.
 *
 * Deliberately its own table rather than a row style in the target list: these
 * are not degraded targets, they are tenants the operation cannot help, and
 * mixing them in is how a "12 of 15" gets read as "12 of 12".
 */
/**
 * Tenants deleted on purpose. Their bundles are kept so each CAN come back —
 * one at a time, from Recover Tenant — but a fleet recover never re-creates
 * them, and saying nothing would read as "they do not exist".
 */
function DeletedSkipsTable({ rows }: { rows: readonly DrRecoverAllSkipped[] }) {
  const { sortedData, sortKey, sortDirection, onSort } = useSortable(rows, 'tenant', 'asc', SKIPPED_SORT);
  const head = { ...HEAD, currentKey: sortKey, direction: sortDirection, onSort };
  return (
    <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700" data-testid="dr-deleted-skips">
      <div className="bg-gray-50 px-3 py-2 text-sm font-medium text-gray-800 dark:bg-gray-900/50 dark:text-gray-200">
        {rows.length} tenant(s) deleted on purpose — not recovered by Recover All
      </div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
          <tr>
            <SortableHeader label="Tenant" sortKey="tenant" {...head} />
            <SortableHeader label="Newest bundle" sortKey="latestBundleAt" {...head} />
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
          {sortedData.map((r) => (
            <tr key={r.tenantId}>
              <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{r.tenantName ?? <span className="font-mono text-xs">{r.tenantId.slice(0, 8)}…</span>}</td>
              <td className="px-3 py-2 text-gray-600 dark:text-gray-300">{r.latestBundleAt ? <LocalTime iso={r.latestBundleAt} withOffset /> : '—'}</td>
              <td className="px-3 py-2 text-right">
                <Link
                  to={`/backups/disaster-recovery?section=recover&tenant=${encodeURIComponent(r.tenantId)}`}
                  className="text-xs font-medium text-brand-600 underline hover:text-brand-700 dark:text-brand-400"
                >
                  Recover this tenant…
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UnrecoverableTable({ rows }: { rows: readonly DrRecoverAllSkipped[] }) {
  const { sortedData, sortKey, sortDirection, onSort } = useSortable(rows, 'tenant', 'asc', SKIPPED_SORT);
  const head = { ...HEAD, currentKey: sortKey, direction: sortDirection, onSort };
  return (
    <div className="overflow-x-auto rounded-lg border border-amber-300 dark:border-amber-700" data-testid="dr-unrecoverable">
      <div className="flex items-center gap-2 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900 dark:bg-amber-900/30 dark:text-amber-200">
        <AlertTriangle size={15} />
        {rows.length} tenant(s) cannot be recovered — no completed bundle
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-amber-200 text-left text-xs uppercase tracking-wide text-amber-800 dark:border-amber-800 dark:text-amber-300">
            <SortableHeader label="Tenant" sortKey="tenant" {...head} />
            <SortableHeader label="Newest bundle" sortKey="bundleStatus" {...head} />
            <SortableHeader label="When" sortKey="latestBundleAt" {...head} />
          </tr>
        </thead>
        <tbody>
          {sortedData.map((r) => (
            <tr key={r.tenantId} className="border-b border-amber-100 dark:border-amber-800/50">
              <td className="px-3 py-2 text-gray-900 dark:text-gray-100">
                {r.tenantName ?? <span className="font-mono text-xs">{r.tenantId.slice(0, 8)}…</span>}
              </td>
              <td className="px-3 py-2">
                {r.latestBundleStatus
                  ? <span className="text-amber-700 dark:text-amber-300">{r.latestBundleStatus}</span>
                  : <span className="text-red-600 dark:text-red-400">never backed up</span>}
              </td>
              <td className="px-3 py-2 text-xs text-gray-600 dark:text-gray-300">
                {r.latestBundleAt ? <LocalTime iso={r.latestBundleAt} withOffset /> : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

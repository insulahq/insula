/**
 * Per-subsystem schedule card — surfaces the new
 * /admin/backups/schedules/:subsystem endpoint with an Enable/Disable
 * toggle, cron expression input, and retention controls.
 *
 * Strict-gate UX: when the API says `gateSatisfied=false`, the Enable
 * toggle is disabled and an info banner explains the next step.
 *
 * Used on /backups/system (Object Backups tab) for mail + pitr +
 * longhorn_recurring; on /backups/tenants (Schedule tab) for
 * tenant_bundle.
 */

import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, AlertTriangle, Save, Power, PowerOff, Info } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { validateCronExpression, type BackupScheduleRow } from '@insula/api-contracts';
import { useSystemSettings } from '@/hooks/use-system-settings';

// Mirror the backend bounds so the operator sees the constraint inline
// rather than after PATCH. Keep in sync with backup-schedules.ts.
const RETENTION_DAYS_MAX = 3650;
const RETENTION_COUNT_MAX = 10000;

function validateRetentionDays(s: string): string | null {
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isInteger(n)) return 'must be an integer';
  if (n < 0) return 'must be ≥ 0';
  if (n > RETENTION_DAYS_MAX) return `must be ≤ ${RETENTION_DAYS_MAX} (10 years)`;
  return null;
}

function validateRetentionCount(s: string): string | null {
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isInteger(n)) return 'must be an integer';
  if (n < 0) return 'must be ≥ 0';
  if (n > RETENTION_COUNT_MAX) return `must be ≤ ${RETENTION_COUNT_MAX}`;
  return null;
}

function positiveInt(s: string): number | null {
  const n = Number(s);
  return s !== '' && Number.isInteger(n) && n > 0 ? n : null;
}

/** Mirrors describeRetention() in backup-schedules/retention-policy.ts. */
function describeLimits(days: number | null, count: number | null): string {
  const age = days !== null ? `copies from the last ${days} day${days === 1 ? '' : 's'}` : null;
  const newest = count !== null ? `at most the newest ${count}` : null;
  if (age && newest) return `${age}, and at most the newest ${count}`;
  return age ?? newest ?? '';
}

interface Props {
  readonly subsystem: 'mail' | 'tenant_bundle' | 'system_pitr' | 'longhorn_recurring'
    | 'etcd_snapshot' | 'secrets_bundle' | 'cluster_state';
  /**
   * Renders the cadence but no edit control. Used for schedules whose timing
   * is compiled into a Flux-managed manifest the platform does not own —
   * offering an edit there would look like it worked and be reverted within
   * the minute.
   */
  readonly readOnly?: boolean;
  /** Shown under the title when `readOnly` — why it cannot be changed here. */
  readonly readOnlyReason?: string;
  /**
   * Hide the retention inputs. Retention for the DR artefacts is enforced
   * inside the job scripts, not from `backup_schedules`, so rendering the
   * fields would accept a value, persist it, and change nothing — the exact
   * "saved but inert" trap these cards exist to remove.
   */
  /** No operator-settable retention at all — hides both fields. */
  readonly hideRetention?: boolean;
  readonly title: string;
  readonly description: string;
}

export default function ScheduleCard({
  subsystem, title, description, readOnly, readOnlyReason, hideRetention,
}: Props) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ['admin', 'backups', 'schedules', subsystem],
    queryFn: () => apiFetch<{ data: BackupScheduleRow }>(`/api/v1/admin/backups/schedules/${subsystem}`),
    staleTime: 10_000,
  });
  const row = data?.data;

  const mutation = useMutation({
    mutationFn: (patch: Partial<Pick<BackupScheduleRow, 'enabled' | 'cronExpression' | 'retentionDays' | 'retentionCount'>>) =>
      apiFetch<{ data: BackupScheduleRow }>(`/api/v1/admin/backups/schedules/${subsystem}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'backups', 'schedules'] });
      qc.invalidateQueries({ queryKey: ['admin', 'backups', 'system', 'overview'] });
    },
  });

  // The schedule is a WALL-CLOCK time in the platform's configured zone —
  // the same zone the platform stamps into every CronJob's spec.timeZone.
  // Showing it is not decoration: an unlabelled `30 3 * * *` reads as UTC
  // to some operators and as local to others, and they are hours apart.
  const { data: systemSettings } = useSystemSettings();
  const scheduleZone = systemSettings?.data?.timezone?.trim() || '';

  const [cronDraft, setCronDraft] = useState('');
  const [retentionDaysDraft, setRetentionDaysDraft] = useState('');
  const [retentionCountDraft, setRetentionCountDraft] = useState('');

  useEffect(() => {
    if (row) {
      setCronDraft(row.cronExpression ?? '');
      setRetentionDaysDraft(row.retentionDays?.toString() ?? '');
      setRetentionCountDraft(row.retentionCount?.toString() ?? '');
    }
  }, [row]);

  const cronDirty = !!row && cronDraft !== (row.cronExpression ?? '');
  const retentionDaysDirty = !!row && retentionDaysDraft !== (row.retentionDays?.toString() ?? '');
  const retentionCountDirty = !!row && retentionCountDraft !== (row.retentionCount?.toString() ?? '');
  const dirty = cronDirty || retentionDaysDirty || retentionCountDirty;

  // Per-field validation surfaces inline below each input. Empty is
  // allowed (treated as "clear this field" → null on PATCH).
  const cronError = cronDraft === '' ? null : validateCronExpression(cronDraft);
  const retentionDaysError = validateRetentionDays(retentionDaysDraft);
  const retentionCountError = validateRetentionCount(retentionCountDraft);

  // Cross-field: a retention change must leave at least one limit — with
  // neither, nothing would ever be removed. The API refuses it too
  // (RETENTION_UNLIMITED); say so before the save.
  const retentionDirty = retentionDaysDirty || retentionCountDirty;
  const daysLimit = positiveInt(retentionDaysDraft);
  const countLimit = positiveInt(retentionCountDraft);
  const combinedError = !hideRetention && retentionDirty && daysLimit === null && countLimit === null
    ? 'Set a number of days, a number of copies to keep, or both — with neither, nothing would ever be removed.'
    : null;

  const hasError = !!(cronError || retentionDaysError || retentionCountError || combinedError);

  if (isLoading) {
    return (
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
        <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"><Loader2 size={14} className="animate-spin" /> Loading schedule…</div>
      </div>
    );
  }
  if (error || !row) {
    return (
      <div className="rounded-xl border border-rose-200 dark:border-rose-700 bg-rose-50 dark:bg-rose-900/20 p-4 text-sm text-rose-700 dark:text-rose-300">
        Failed to load schedule: {error instanceof Error ? error.message : 'unknown error'}
      </div>
    );
  }

  const blockedReason = !row.gateSatisfied
    ? `Configure a backup target and assign it to the '${row.gatedByClass}' class before enabling.`
    : null;

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm space-y-3" data-testid={`schedule-card-${subsystem}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{description}</p>
        </div>
        <button
          type="button"
          onClick={() => mutation.mutate({ enabled: !row.enabled })}
          disabled={readOnly || mutation.isPending || (!row.enabled && !row.gateSatisfied)}
          title={readOnly ? readOnlyReason : undefined}
          data-testid={`schedule-toggle-${subsystem}`}
          className={[
            'inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors',
            row.enabled
              ? 'border-green-300 dark:border-green-700 bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300 hover:bg-green-100'
              : 'border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-50',
            mutation.isPending ? 'opacity-50' : '',
          ].join(' ')}
        >
          {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : row.enabled ? <Power size={14} /> : <PowerOff size={14} />}
          {row.enabled ? 'Enabled' : 'Disabled'}
        </button>
      </div>

      {blockedReason && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-sm text-amber-800 dark:text-amber-200" data-testid={`schedule-gate-${subsystem}`}>
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <div>
              <div>Cannot enable yet: {blockedReason}</div>
              <Link to="/backups/mail" className="mt-1 inline-block font-medium underline">
                Configure in Backup Infrastructure → Classes →
              </Link>
            </div>
          </div>
        </div>
      )}

      {readOnly && (
        <div
          className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40 px-3 py-2 text-sm text-gray-600 dark:text-gray-300"
          data-testid={`schedule-readonly-${subsystem}`}
        >
          <div className="flex items-start gap-2">
            <Info size={14} className="mt-0.5 shrink-0" />
            <div>
              <span className="font-medium">Shown for reference — not editable here.</span>{' '}
              {readOnlyReason}
            </div>
          </div>
        </div>
      )}

      {mutation.isError && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-700 bg-rose-50 dark:bg-rose-900/20 px-3 py-2 text-sm text-rose-700 dark:text-rose-300">
          {mutation.error instanceof Error ? mutation.error.message : 'Schedule update failed'}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div>
          <label className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400" htmlFor={`cron-${subsystem}`}>
            Cron expression{scheduleZone ? ` (${scheduleZone})` : ''}
          </label>
          <input
            id={`cron-${subsystem}`}
            type="text"
            value={cronDraft}
            onChange={(e) => setCronDraft(e.target.value)}
            placeholder="0 2 * * *"
            data-testid={`schedule-cron-${subsystem}`}
            aria-invalid={!!cronError}
            readOnly={readOnly}
            disabled={readOnly}
            className={`mt-1 w-full rounded-md border bg-white dark:bg-gray-800 px-2 py-1.5 font-mono text-sm text-gray-900 dark:text-gray-100 ${
              cronError
                ? 'border-rose-400 dark:border-rose-600 focus:ring-rose-300'
                : 'border-gray-300 dark:border-gray-600'
            }`}
          />
          {cronError ? (
            <p className="mt-1 text-xs text-rose-600 dark:text-rose-400" data-testid={`schedule-cron-error-${subsystem}`}>
              {cronError}
            </p>
          ) : (
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              5 fields: min hour day-of-month month day-of-week
              {scheduleZone ? ` — wall-clock time in ${scheduleZone}` : ''}
            </p>
          )}
        </div>
      {!hideRetention && (
        <>
        <div>
          <label className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400" htmlFor={`retdays-${subsystem}`}>Retention (days)</label>
          <input
            id={`retdays-${subsystem}`}
            type="number"
            min={0}
            max={RETENTION_DAYS_MAX}
            value={retentionDaysDraft}
            onChange={(e) => setRetentionDaysDraft(e.target.value)}
            data-testid={`schedule-retention-days-${subsystem}`}
            disabled={readOnly}
            aria-invalid={!!retentionDaysError}
            className={`mt-1 w-full rounded-md border bg-white dark:bg-gray-800 px-2 py-1.5 text-sm text-gray-900 dark:text-gray-100 ${
              retentionDaysError
                ? 'border-rose-400 dark:border-rose-600'
                : 'border-gray-300 dark:border-gray-600'
            }`}
          />
          {retentionDaysError && (
            <p className="mt-1 text-xs text-rose-600 dark:text-rose-400" data-testid={`schedule-retention-days-error-${subsystem}`}>
              {retentionDaysError}
            </p>
          )}
        </div>
        <div>
          <label className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400" htmlFor={`retcount-${subsystem}`}>Retention (keep last N)</label>
          <input
            id={`retcount-${subsystem}`}
            type="number"
            min={0}
            max={RETENTION_COUNT_MAX}
            value={retentionCountDraft}
            onChange={(e) => setRetentionCountDraft(e.target.value)}
            data-testid={`schedule-retention-count-${subsystem}`}
            disabled={readOnly}
            aria-invalid={!!retentionCountError}
            className={`mt-1 w-full rounded-md border bg-white dark:bg-gray-800 px-2 py-1.5 text-sm text-gray-900 dark:text-gray-100 ${
              retentionCountError
                ? 'border-rose-400 dark:border-rose-600'
                : 'border-gray-300 dark:border-gray-600'
            }`}
          />
          {retentionCountError && (
            <p className="mt-1 text-xs text-rose-600 dark:text-rose-400" data-testid={`schedule-retention-count-error-${subsystem}`}>
              {retentionCountError}
            </p>
          )}
        </div>
        </>
      )}
      </div>

      {!hideRetention && (
        <p className="flex items-start gap-1.5 text-xs text-gray-600 dark:text-gray-400" data-testid={`schedule-retention-rule-${subsystem}`}>
          <Info size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            A copy is removed when it is older than the days or not among the newest N — whichever comes first. Leave a
            field empty for no limit on it. A change applies within minutes: lowering removes what no longer fits,
            raising keeps more from then on. The newest copy is always kept.
            {(daysLimit !== null || countLimit !== null) && (
              <span className="mt-0.5 block font-medium text-gray-700 dark:text-gray-300" data-testid={`schedule-retention-summary-${subsystem}`}>
                {retentionDirty ? 'After saving, keeps' : 'Keeps'} {describeLimits(daysLimit, countLimit)}.
              </span>
            )}
          </span>
        </p>
      )}

      {combinedError && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-700 bg-rose-50 dark:bg-rose-900/20 px-3 py-2 text-xs text-rose-700 dark:text-rose-300" data-testid={`schedule-combined-error-${subsystem}`}>
          {combinedError}
        </div>
      )}

      {dirty && !readOnly && (
        <div className="flex justify-end">
          <button
            type="button"
            disabled={mutation.isPending || hasError}
            onClick={() => mutation.mutate({
              cronExpression: cronDirty ? (cronDraft || null) : undefined,
              retentionDays: retentionDaysDirty ? (retentionDaysDraft ? parseInt(retentionDaysDraft, 10) : null) : undefined,
              retentionCount: retentionCountDirty ? (retentionCountDraft ? parseInt(retentionCountDraft, 10) : null) : undefined,
            })}
            data-testid={`schedule-save-${subsystem}`}
            className="inline-flex items-center gap-2 rounded-lg border border-brand-500 bg-brand-500 px-3 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-brand-600 disabled:opacity-50 disabled:cursor-not-allowed"
            title={hasError ? 'Fix validation errors before saving' : undefined}
          >
            <Save size={14} />
            Save schedule
          </button>
        </div>
      )}
    </div>
  );
}

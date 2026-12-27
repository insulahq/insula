import { Fragment, useRef, useState, type FormEvent } from 'react';
import { Clock, Plus, Loader2, AlertCircle, Trash2, X, Play, Square, Zap, Globe, Terminal, Pencil, Mail } from 'lucide-react';
import clsx from 'clsx';
import { useTenantContext } from '@/hooks/use-tenant-context';
import { useCanManage } from '@/hooks/use-can-manage';
import ReadOnlyNotice from '@/components/ReadOnlyNotice';
import { useCronJobs, useCreateCronJob, useUpdateCronJob, useRunCronJob, useDeleteCronJob, useCronFailureEmailInfo } from '@/hooks/use-cron-jobs';
import CronFailureEmailFields, {
  DEFAULT_FAILURE_EMAIL,
  failureEmailBody,
  failureEmailIncomplete,
  type CronFailureEmailValue,
} from '@/components/CronFailureEmailFields';
import { useDeployments } from '@/hooks/use-deployments';
import { useSystemInfo } from '@insula/ui-shared/hooks/use-system-info';
import TimezoneSelect from '@insula/ui-shared/components/TimezoneSelect';
import { useSortable } from '@insula/ui-shared/hooks/use-sortable';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { CronOutputRow, CronOutputToggle } from '@/components/CronRunOutput';

/** The table's column count, for the output row that spans it. */
const TABLE_COLUMNS = 7;

function StatusBadge({ status }: { readonly status: string }) {
  const colorMap: Record<string, string> = {
    success: 'bg-green-50 text-green-700 border-green-200 dark:bg-green-900/40 dark:text-green-300 dark:border-green-700',
    failed: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-900/40 dark:text-red-300 dark:border-red-700',
    running: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700',
  };
  const colors = colorMap[status] ?? 'bg-gray-50 text-gray-600 border-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:border-gray-600';
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${colors}`}>
      {status}
    </span>
  );
}

function TypeBadge({ type }: { readonly type: 'webcron' | 'deployment' }) {
  if (type === 'webcron') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:border-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
        <Globe size={10} />
        Webcron
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-purple-200 bg-purple-50 px-2.5 py-0.5 text-xs font-medium text-purple-700 dark:border-purple-700 dark:bg-purple-900/40 dark:text-purple-300">
      <Terminal size={10} />
      Deployment
    </span>
  );
}

const INPUT_CLASS = 'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500';
const SELECT_CLASS = 'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500';

interface CronFormState {
  readonly name: string;
  readonly type: 'webcron' | 'deployment';
  readonly schedule: string;
  readonly url: string;
  readonly httpMethod: 'GET' | 'POST' | 'PUT';
  readonly command: string;
  readonly deploymentId: string;
  /** Blank keeps the per-type default (30s webcron, 300s deployment). */
  readonly timeoutSeconds: string;
  /** Blank follows the platform timezone. */
  readonly timezone: string;
  /** Opt-in email on a failed scheduled run. */
  readonly failureEmail: CronFailureEmailValue;
}

const INITIAL_FORM: CronFormState = {
  name: '',
  type: 'webcron',
  schedule: '',
  url: '',
  httpMethod: 'GET',
  command: '',
  deploymentId: '',
  timeoutSeconds: '',
  timezone: '',
  failureEmail: DEFAULT_FAILURE_EMAIL,
};

/** Who a job emails on failure, for the row's hover text. */
function failureRecipientsLabel(
  job: { readonly notifyTenantEmail: boolean; readonly notifyEmail: string | null },
  tenantEmail: string | null | undefined,
): string {
  const who = [
    job.notifyTenantEmail ? (tenantEmail ?? 'the tenant email') : null,
    job.notifyEmail,
  ].filter((x): x is string => Boolean(x));
  return who.length > 0 ? who.join(', ') : 'nobody';
}

export default function CronJobs() {
  const { tenantId } = useTenantContext();
  const canManage = useCanManage();
  const { data: response, isLoading, isError, error } = useCronJobs(tenantId ?? undefined);
  const createJob = useCreateCronJob(tenantId ?? undefined);
  const updateJob = useUpdateCronJob(tenantId ?? undefined);
  const runJob = useRunCronJob(tenantId ?? undefined);
  const deleteJob = useDeleteCronJob(tenantId ?? undefined);
  const { data: deploymentsResponse } = useDeployments(tenantId ?? undefined);
  // The zone a task with none of its own is read on — shown so "03:00" is never ambiguous.
  const { data: systemInfo } = useSystemInfo();
  const platformTimezone = systemInfo?.timezone;
  // Who "tenant email" is, as the API will resolve it when a run fails.
  const { data: failureEmailInfo } = useCronFailureEmailInfo(tenantId ?? undefined);
  const tenantEmail = failureEmailInfo?.data?.tenantEmail;

  const deployments = (deploymentsResponse?.data ?? []).filter((d) => d.status === 'running');

  const jobsRaw = response?.data ?? [];
  const { sortedData: jobs, sortKey, sortDirection, onSort } = useSortable(jobsRaw, 'name');

  const [showForm, setShowForm] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [form, setForm] = useState<CronFormState>(INITIAL_FORM);
  /** Job being edited, or null when the form is creating a new one. */
  const [editingId, setEditingId] = useState<string | null>(null);
  /** Jobs whose last-run output is unfolded under their row. */
  const [outputOpen, setOutputOpen] = useState<ReadonlySet<string>>(new Set());
  const formRef = useRef<HTMLFormElement | null>(null);

  const toggleOutput = (id: string) => setOutputOpen((open) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const editingJob = editingId ? jobsRaw.find((j) => j.id === editingId) ?? null : null;
  const pending = createJob.isPending || updateJob.isPending;
  const submitError = editingId ? updateJob.error : createJob.error;

  const closeForm = () => {
    setForm(INITIAL_FORM);
    setEditingId(null);
    setShowForm(false);
    createJob.reset();
    updateJob.reset();
  };

  /**
   * Load a saved job back into the same form that created it.
   *
   * Deliberately the same form rather than a second one: a separate edit dialog
   * is where the two drift — a field added to create and forgotten on edit is
   * invisible until someone cannot change it.
   */
  const startEdit = (job: (typeof jobsRaw)[number]) => {
    createJob.reset();
    updateJob.reset();
    setEditingId(job.id);
    setForm({
      name: job.name,
      type: job.type,
      schedule: job.schedule,
      url: job.url ?? '',
      httpMethod: (job.httpMethod as 'GET' | 'POST' | 'PUT' | null) ?? 'GET',
      command: job.command ?? '',
      deploymentId: job.deploymentId ?? '',
      // Blank is meaningful on the way back out: it clears the pin.
      timeoutSeconds: job.timeoutSeconds != null ? String(job.timeoutSeconds) : '',
      timezone: job.timezone ?? '',
      failureEmail: {
        notifyOnFailure: job.notifyOnFailure ?? false,
        notifyTenantEmail: job.notifyTenantEmail ?? true,
        notifyEmail: job.notifyEmail ?? '',
      },
    });
    setShowForm(true);
    // jsdom has no scrollIntoView; the optional call keeps tests honest rather
    // than forcing a stub that hides a real missing element.
    formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.schedule.trim()) return;

    if (form.type === 'webcron' && !form.url.trim()) return;
    if (form.type === 'deployment' && (!form.command.trim() || !form.deploymentId)) return;
    if (failureEmailIncomplete(form.failureEmail)) return;

    if (editingId) {
      try {
        await updateJob.mutateAsync({
          cronJobId: editingId,
          name: form.name.trim(),
          schedule: form.schedule.trim(),
          // Only the fields this job's type actually uses. A webcron carrying a
          // command, or a deployment cron carrying a url, is a row the
          // scheduler would have to guess about.
          ...(form.type === 'webcron'
            ? { url: form.url.trim(), http_method: form.httpMethod }
            : { command: form.command.trim(), deployment_id: form.deploymentId }),
          // null, not omitted: omitting means "leave it", so a cleared field
          // has to say so explicitly to get back to the default.
          timeout_seconds: form.timeoutSeconds.trim() ? Number(form.timeoutSeconds) : null,
          timezone: form.timezone.trim() ? form.timezone.trim() : null,
          // Always sent: the form shows all three, so a save reflects them.
          ...failureEmailBody(form.failureEmail),
        });
        closeForm();
      } catch { /* error via updateJob.error */ }
      return;
    }

    try {
      await createJob.mutateAsync({
        name: form.name.trim(),
        type: form.type,
        schedule: form.schedule.trim(),
        ...(form.type === 'webcron'
          ? { url: form.url.trim(), http_method: form.httpMethod }
          : { command: form.command.trim(), deployment_id: form.deploymentId }),
        // Blank means "use the default for this type" — send nothing, rather
        // than a 0 the contract would reject.
        ...(form.timeoutSeconds.trim() ? { timeout_seconds: Number(form.timeoutSeconds) } : {}),
        // Blank means "follow the platform timezone" — send nothing rather
        // than pinning today's platform value onto the job for ever.
        ...(form.timezone.trim() ? { timezone: form.timezone.trim() } : {}),
        enabled: true,
        ...failureEmailBody(form.failureEmail),
      });
      closeForm();
    } catch { /* error via createJob.error */ }
  };

  const handleDelete = async (id: string) => {
    try { await deleteJob.mutateAsync(id); setDeleteConfirmId(null); }
    catch { /* error via deleteJob.error */ }
  };

  const formatTarget = (job: (typeof jobsRaw)[number]) => {
    if (job.type === 'webcron') {
      return `${job.httpMethod ?? 'GET'} ${job.url ?? ''}`;
    }
    return job.command ?? '';
  };

  const formatDuration = (ms: number | null | undefined) => {
    if (ms == null) return null;
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-orange-50 text-orange-600 dark:bg-orange-900/40 dark:text-orange-400">
            <Clock size={20} />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100" data-testid="cron-jobs-heading">Cron Jobs</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">Schedule recurring tasks.</p>
          </div>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => (showForm ? closeForm() : setShowForm(true))}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700"
            data-testid="add-cron-job-button"
          >
            {showForm ? <X size={14} /> : <Plus size={14} />}
            {showForm ? 'Cancel' : 'Add Cron Job'}
          </button>
        )}
      </div>

      {!canManage && <ReadOnlyNotice message="You have read-only access to scheduled tasks. Creating, editing, and running cron jobs require administrator access." />}

      {showForm && (
        <form ref={formRef} onSubmit={handleSubmit} className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4 space-y-4" data-testid="cron-job-form">
          {editingJob && (
            <div
              className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
              data-testid="cron-edit-banner"
            >
              <Pencil size={12} className="shrink-0" />
              <span>
                Editing <span className="font-semibold">{editingJob.name}</span>. Changes apply
                from the next run — a run already in flight is not interrupted.
              </span>
            </div>
          )}

          {/* Type selector */}
          <div>
            <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-2">Type</label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setForm({ ...form, type: 'webcron' })}
                // A saved job's type is fixed: it decides which field set the
                // scheduler reads, and flipping it would leave the row holding
                // both a url and a command. Delete and recreate to change it.
                disabled={Boolean(editingId)}
                title={editingId ? 'A task\u2019s type cannot be changed \u2014 delete it and create a new one' : undefined}
                className={clsx(
                  editingId && 'cursor-not-allowed opacity-60',
                  'flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors',
                  form.type === 'webcron'
                    ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300 dark:border-blue-500'
                    : 'border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-700',
                )}
                data-testid="cron-type-webcron"
              >
                <Globe size={16} />
                Webcron
              </button>
              <button
                type="button"
                onClick={() => setForm({ ...form, type: 'deployment' })}
                // A saved job's type is fixed: it decides which field set the
                // scheduler reads, and flipping it would leave the row holding
                // both a url and a command. Delete and recreate to change it.
                disabled={Boolean(editingId)}
                title={editingId ? 'A task\u2019s type cannot be changed \u2014 delete it and create a new one' : undefined}
                className={clsx(
                  editingId && 'cursor-not-allowed opacity-60',
                  'flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors',
                  form.type === 'deployment'
                    ? 'border-purple-500 bg-purple-50 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300 dark:border-purple-500'
                    : 'border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-700',
                )}
                data-testid="cron-type-deployment"
              >
                <Terminal size={16} />
                Deployment
              </button>
            </div>
          </div>

          {/* Type-specific fields */}
          {form.type === 'webcron' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="cj-url" className="block text-xs font-medium text-gray-700 dark:text-gray-300">URL *</label>
                <input id="cj-url" type="url" className={INPUT_CLASS + ' mt-1'} placeholder="https://example.com/cron.php" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} required data-testid="cron-url-input" />
              </div>
              <div>
                <label htmlFor="cj-method" className="block text-xs font-medium text-gray-700 dark:text-gray-300">HTTP Method</label>
                <select id="cj-method" className={SELECT_CLASS + ' mt-1'} value={form.httpMethod} onChange={(e) => setForm({ ...form, httpMethod: e.target.value as 'GET' | 'POST' | 'PUT' })} data-testid="cron-method-select">
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                </select>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="cj-deployment" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Deployment *</label>
                <select id="cj-deployment" className={SELECT_CLASS + ' mt-1'} value={form.deploymentId} onChange={(e) => setForm({ ...form, deploymentId: e.target.value })} required data-testid="cron-deployment-select">
                  <option value="">Select a deployment...</option>
                  {deployments.map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="cj-cmd" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Command *</label>
                <input id="cj-cmd" type="text" className={INPUT_CLASS + ' mt-1'} placeholder="php artisan schedule:run" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} required data-testid="cron-command-input" />
              </div>
            </div>
          )}

          {/* Common fields */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="cj-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Name *</label>
              <input id="cj-name" type="text" className={INPUT_CLASS + ' mt-1'} placeholder="daily-backup" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required data-testid="cron-name-input" />
            </div>
            <div>
              <label htmlFor="cj-schedule" className="block text-xs font-medium text-gray-700 dark:text-gray-300">Schedule (cron) *</label>
              <input id="cj-schedule" type="text" className={INPUT_CLASS + ' mt-1'} placeholder="*/15 * * * *" value={form.schedule} onChange={(e) => setForm({ ...form, schedule: e.target.value })} required data-testid="cron-schedule-input" />
            </div>
            <div>
              <label htmlFor="cj-timeout" className="block text-xs font-medium text-gray-700 dark:text-gray-300">
                Timeout (seconds)
              </label>
              <input
                id="cj-timeout"
                type="number"
                min={5}
                max={3600}
                className={INPUT_CLASS + ' mt-1'}
                placeholder={form.type === 'webcron' ? '30 (default)' : '300 (default)'}
                value={form.timeoutSeconds}
                onChange={(e) => setForm({ ...form, timeoutSeconds: e.target.value })}
                data-testid="cron-timeout-input"
              />
              <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                How long one run may take before it is given up on. Raise it for
                jobs like a Moodle or Nextcloud cron that legitimately run for
                minutes.
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
                Timezone
              </label>
              <div className="mt-1">
                <TimezoneSelect
                  value={form.timezone}
                  onChange={(tz) => setForm({ ...form, timezone: tz })}
                  placeholder={platformTimezone ? `Platform default (${platformTimezone})` : 'Platform default'}
                />
              </div>
              <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                The clock the schedule is read on. Leave it as the platform
                default unless this task belongs to a different region.
                {form.timezone ? '' : ' Changing the platform timezone moves this task with it.'}
              </p>
            </div>
          </div>

          <CronFailureEmailFields
            value={form.failureEmail}
            onChange={(failureEmail) => setForm({ ...form, failureEmail })}
            tenantEmail={tenantEmail}
            maxPerDay={failureEmailInfo?.data?.maxEmailsPerTenantPerDay}
          />

          <div className="flex items-end gap-2">
            <button
              type="submit"
              disabled={pending || failureEmailIncomplete(form.failureEmail)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              data-testid="submit-cron-job"
            >
              {pending && <Loader2 size={14} className="animate-spin" />}
              {editingId ? 'Save Changes' : 'Add'}
            </button>
            {editingId && (
              <button
                type="button"
                onClick={closeForm}
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                data-testid="cancel-cron-edit"
              >
                Cancel
              </button>
            )}
          </div>

          {submitError && (
            <div className="flex items-center gap-2 text-sm text-red-600" data-testid="cron-create-error">
              <AlertCircle size={14} />
              {submitError instanceof Error
                ? submitError.message
                : editingId ? 'Failed to save changes' : 'Failed to create cron job'}
            </div>
          )}
        </form>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm">
        {isLoading && (
          <div className="flex items-center justify-center py-16" data-testid="cron-jobs-loading">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-gray-200 border-t-blue-600" />
            <span className="ml-3 text-sm text-gray-500 dark:text-gray-400">Loading cron jobs...</span>
          </div>
        )}

        {isError && (
          <div className="px-6 py-16 text-center" data-testid="cron-jobs-error">
            <p className="text-sm text-red-600">Failed to load: {error instanceof Error ? error.message : 'Unknown error'}</p>
          </div>
        )}

        {!isLoading && !isError && jobsRaw.length === 0 && (
          <div className="px-6 py-16 text-center" data-testid="cron-jobs-empty">
            <Clock size={40} className="mx-auto text-gray-300 dark:text-gray-600" />
            <p className="mt-3 text-sm font-medium text-gray-900 dark:text-gray-100">No cron jobs yet</p>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">Click &quot;Add Cron Job&quot; to schedule one.</p>
          </div>
        )}

        {!isLoading && !isError && jobsRaw.length > 0 && (
          <div className="overflow-x-auto" data-testid="cron-jobs-table">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/50">
                  <SortableHeader label="Name" sortKey="name" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-6 font-medium text-gray-500 dark:text-gray-400" />
                  <SortableHeader label="Type" sortKey="type" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-6 font-medium text-gray-500 dark:text-gray-400" />
                  <SortableHeader label="Schedule" sortKey="schedule" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-6 font-medium text-gray-500 dark:text-gray-400" />
                  <th className="hidden px-6 py-3 font-medium text-gray-500 dark:text-gray-400 md:table-cell">Target</th>
                  <SortableHeader label="Enabled" sortKey="enabled" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="px-6 font-medium text-gray-500 dark:text-gray-400" />
                  <SortableHeader label="Last Run" sortKey="lastRunStatus" currentKey={sortKey} direction={sortDirection} onSort={onSort} className="hidden px-6 font-medium text-gray-500 dark:text-gray-400 sm:table-cell" />
                  <th className="px-6 py-3 font-medium text-gray-500 dark:text-gray-400">Actions</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => {
                  const showOutput = Boolean(job.lastRunOutput) && outputOpen.has(job.id);
                  return (
                  <Fragment key={job.id}>
                  <tr className={clsx(!showOutput && 'border-b border-gray-100 dark:border-gray-700 last:border-0')}>
                    <td className="px-6 py-4 font-medium text-gray-900 dark:text-gray-100">
                      {job.name}
                      {job.notifyOnFailure && (
                        <span
                          className="ml-2 inline-flex align-middle text-blue-600 dark:text-blue-400"
                          title={`Emails on failure: ${failureRecipientsLabel(job, tenantEmail)}`}
                          data-testid={`cron-notify-badge-${job.id}`}
                        >
                          <Mail size={12} />
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      <TypeBadge type={job.type} />
                    </td>
                    <td className="px-6 py-4 font-mono text-gray-600 dark:text-gray-400">
                      {job.schedule}
                      {job.timeoutSeconds != null && (
                        <span className="ml-2 font-sans text-xs text-gray-500 dark:text-gray-400">
                          timeout {job.timeoutSeconds}s
                        </span>
                      )}
                      <span className="ml-2 font-sans text-xs text-gray-500 dark:text-gray-400">
                        {job.timezone ?? platformTimezone ?? 'UTC'}
                      </span>
                    </td>
                    <td className="hidden px-6 py-4 text-gray-600 dark:text-gray-400 md:table-cell max-w-xs truncate">
                      <code className="text-xs">{formatTarget(job)}</code>
                    </td>
                    <td className="px-6 py-4">
                      <span className={job.enabled ? 'text-green-600' : 'text-gray-500 dark:text-gray-400'}>{job.enabled ? 'Yes' : 'No'}</span>
                    </td>
                    <td className="hidden px-6 py-4 sm:table-cell">
                      <div className="flex flex-col gap-1">
                        {job.lastRunStatus ? (
                          <>
                            <StatusBadge status={job.lastRunStatus} />
                            <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                              {formatDuration(job.lastRunDurationMs) && (
                                <span>{formatDuration(job.lastRunDurationMs)}</span>
                              )}
                              {job.lastRunResponseCode != null && (
                                <span className="font-mono">
                                  {job.type === 'webcron' ? job.lastRunResponseCode : `exit ${job.lastRunResponseCode}`}
                                </span>
                              )}
                            </div>
                            {job.lastRunOutput ? (
                              <CronOutputToggle jobId={job.id} open={showOutput} onToggle={() => toggleOutput(job.id)} />
                            ) : null}
                          </>
                        ) : (
                          <span className="text-gray-500 dark:text-gray-400">Never</span>
                        )}
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => updateJob.mutate({ cronJobId: job.id, enabled: !job.enabled })}
                          className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                          title={job.enabled ? 'Stop (disable)' : 'Start (enable)'}
                          data-testid={`toggle-cron-${job.id}`}
                        >
                          {/* Solid square = stop, outline triangle = resume. `fill` is
                              explicit because lucide ships outline-only glyphs, and an
                              unfilled square reads as a checkbox rather than a stop. */}
                          {job.enabled
                            ? <Square size={12} fill="currentColor" />
                            : <Play size={12} />}
                        </button>
                        <button
                          type="button"
                          onClick={() => startEdit(job)}
                          className={clsx(
                            'rounded-md border px-2 py-1.5 text-xs',
                            editingId === job.id
                              ? 'border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-900/30 dark:text-blue-300'
                              : 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700/50',
                          )}
                          title="Edit"
                          data-testid={`edit-cron-${job.id}`}
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => runJob.mutate(job.id)}
                          className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                          title="Run Now"
                          data-testid={`run-cron-${job.id}`}
                        >
                          {/* Lightning bolt = fire it once, now. lucide's `Bolt`
                              is a hardware bolt, not lightning — `Zap` is the
                              glyph this means. */}
                          <Zap size={12} />
                        </button>
                        {deleteConfirmId === job.id ? (
                          <>
                            <button type="button" onClick={() => handleDelete(job.id)} disabled={deleteJob.isPending} className="rounded-md bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50" data-testid={`confirm-delete-cj-${job.id}`}>Confirm</button>
                            <button type="button" onClick={() => setDeleteConfirmId(null)} className="rounded-md border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 text-xs text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700/50">Cancel</button>
                          </>
                        ) : (
                          <button type="button" onClick={() => setDeleteConfirmId(job.id)} className="rounded-md border border-red-200 dark:border-red-700 bg-white dark:bg-gray-800 px-2 py-1.5 text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30" data-testid={`delete-cron-${job.id}`}>
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {showOutput && (
                    <CronOutputRow
                      jobId={job.id}
                      output={job.lastRunOutput ?? ''}
                      running={job.lastRunStatus === 'running'}
                      colSpan={TABLE_COLUMNS}
                    />
                  )}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

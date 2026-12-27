import { useState, useEffect } from 'react';
import { Loader2, Save, CheckCircle, AlertCircle } from 'lucide-react';
import { useSystemSettings, useUpdateSystemSettings } from '@/hooks/use-system-settings';
import { formatCurrency } from '@/lib/format-currency';
import CurrencySelect from '@/components/CurrencySelect';
import TimezoneSelect from '@insula/ui-shared/components/TimezoneSelect';
import {
  MIN_TRASH_RETENTION_DAYS,
  MAX_TRASH_RETENTION_DAYS,
  DEFAULT_TRASH_RETENTION_DAYS,
  DEFAULT_TENANT_APP_DISK_LIMIT_MB,
  DEFAULT_TENANT_DATABASE_DISK_LIMIT_MB,
  MIN_TENANT_DISK_LIMIT_MB,
  MAX_TENANT_DISK_LIMIT_MB,
  DEFAULT_SNAPSHOT_EXPIRY_HOURS,
  MIN_SNAPSHOT_EXPIRY_HOURS,
  MAX_SNAPSHOT_EXPIRY_HOURS,
  formatSnapshotExpiry,
} from '@insula/api-contracts';

type ExpiryUnit = 'days' | 'hours';

function isWholeDays(hours: number): boolean {
  return hours >= 24 && hours % 24 === 0;
}

/** A stored value that is a whole number of days opens in days. */
function expiryUnitFor(hours: number): ExpiryUnit {
  return isWholeDays(hours) ? 'days' : 'hours';
}

const INPUT_CLASS =
  'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

/**
 * Platform → Limits & Regional — API rate limit, default timezone, currency.
 * Sends a partial PATCH on save.
 */
export default function LimitsPage() {
  const { data: response, isLoading, isError, error } = useSystemSettings();
  const updateSettings = useUpdateSystemSettings();
  const settings = response?.data;

  const [apiRateLimit, setApiRateLimit] = useState(100);
  const [snapshotExpiryHours, setSnapshotExpiryHours] = useState(DEFAULT_SNAPSHOT_EXPIRY_HOURS);
  const [snapshotExpiryUnit, setSnapshotExpiryUnit] = useState<ExpiryUnit>(expiryUnitFor(DEFAULT_SNAPSHOT_EXPIRY_HOURS));
  const [deletedTenantBundleRetentionDays, setDeletedTenantBundleRetentionDays] = useState(30);
  const [fileTrashRetentionDays, setFileTrashRetentionDays] = useState(DEFAULT_TRASH_RETENTION_DAYS);
  const [tenantAppDiskLimitMb, setTenantAppDiskLimitMb] = useState(DEFAULT_TENANT_APP_DISK_LIMIT_MB);
  const [tenantDatabaseDiskLimitMb, setTenantDatabaseDiskLimitMb] = useState(DEFAULT_TENANT_DATABASE_DISK_LIMIT_MB);
  const [timezone, setTimezone] = useState('UTC');
  const [currency, setCurrency] = useState('USD');
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setApiRateLimit(settings.apiRateLimit);
      setSnapshotExpiryHours(settings.snapshotExpiryHours);
      setSnapshotExpiryUnit(expiryUnitFor(settings.snapshotExpiryHours));
      setDeletedTenantBundleRetentionDays(settings.deletedTenantBundleRetentionDays ?? 30);
      setFileTrashRetentionDays(settings.fileTrashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS);
      setTenantAppDiskLimitMb(settings.tenantAppDiskLimitMb ?? DEFAULT_TENANT_APP_DISK_LIMIT_MB);
      setTenantDatabaseDiskLimitMb(settings.tenantDatabaseDiskLimitMb ?? DEFAULT_TENANT_DATABASE_DISK_LIMIT_MB);
      setTimezone(settings.timezone ?? 'UTC');
      setCurrency(settings.currency ?? 'USD');
    }
  }, [settings]);

  const handleSave = () => {
    setSaved(false);
    setSaveError(null);
    updateSettings.mutate(
      {
        apiRateLimit,
        snapshotExpiryHours,
        deletedTenantBundleRetentionDays,
        fileTrashRetentionDays,
        tenantAppDiskLimitMb,
        tenantDatabaseDiskLimitMb,
        timezone,
        currency,
      },
      {
        onSuccess: () => {
          setSaved(true);
          setTimeout(() => setSaved(false), 3000);
        },
        onError: (err) => {
          setSaveError(err instanceof Error ? err.message : 'Failed to save settings');
        },
      },
    );
  };

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 py-8">
        <Loader2 size={20} className="animate-spin text-brand-500" />
        <span className="text-sm text-gray-500 dark:text-gray-400">Loading…</span>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-700 dark:text-red-400">
        <AlertCircle size={16} />
        <span>Failed to load limits: {error?.message ?? 'Unknown error'}</span>
      </div>
    );
  }

  if (!settings) return null;

  return (
    <div className="space-y-6" data-testid="limits-page">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Limits &amp; Regional</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400">API rate limit, retention, tenant disk limits, default timezone, currency</p>
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5">
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">API Rate Limit</label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                value={apiRateLimit}
                onChange={(e) => setApiRateLimit(Math.max(1, Math.min(10000, Number(e.target.value) || 1)))}
                className={INPUT_CLASS}
                min={1}
                max={10000}
                data-testid="api-rate-limit-input"
              />
              <span className="shrink-0 text-sm text-gray-500 dark:text-gray-400">req/min</span>
            </div>
          </div>
          <SnapshotExpiryInput
            hours={snapshotExpiryHours}
            unit={snapshotExpiryUnit}
            onHoursChange={setSnapshotExpiryHours}
            onUnitChange={setSnapshotExpiryUnit}
          />
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Deleted-Tenant Backup Retention</label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                value={deletedTenantBundleRetentionDays}
                onChange={(e) => setDeletedTenantBundleRetentionDays(Math.max(1, Math.min(3650, Number(e.target.value) || 1)))}
                className={INPUT_CLASS}
                min={1}
                max={3650}
                data-testid="deleted-tenant-bundle-retention-input"
              />
              <span className="shrink-0 text-sm text-gray-500 dark:text-gray-400">days</span>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              When a tenant is deleted its off-site backup bundles are retained (not purged) for at least this many days — they are the deleted tenant&apos;s only DR / migration recovery path — then auto-reaped. Existing bundles already scheduled to live longer keep their later expiry (1–3650 days).
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">File Manager Recycle Bin</label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                value={fileTrashRetentionDays}
                onChange={(e) => setFileTrashRetentionDays(Math.max(MIN_TRASH_RETENTION_DAYS, Math.min(MAX_TRASH_RETENTION_DAYS, Number(e.target.value) || MIN_TRASH_RETENTION_DAYS)))}
                className={INPUT_CLASS}
                min={MIN_TRASH_RETENTION_DAYS}
                max={MAX_TRASH_RETENTION_DAYS}
                data-testid="file-trash-retention-input"
              />
              <span className="shrink-0 text-sm text-gray-500 dark:text-gray-400">days</span>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              Files deleted in the tenant file manager move to a recycle bin on the tenant&apos;s own volume and are permanently removed after this many days. The bin is <strong>not</strong> free space — it keeps counting against the tenant&apos;s storage quota until it expires or they empty it ({MIN_TRASH_RETENTION_DAYS}–{MAX_TRASH_RETENTION_DAYS} days).
            </p>
          </div>
          <DiskLimitInput
            label="Tenant App Disk Limit"
            testId="tenant-app-disk-limit-input"
            value={tenantAppDiskLimitMb}
            onChange={setTenantAppDiskLimitMb}
            help="Most a tenant application may write to its own container filesystem on the server — temporary files, caches and logs written outside the tenant's storage. Past it the application is restarted on a clean filesystem and the tenant is told; their storage is untouched. Without it one tenant could fill a server's disk for everyone on it. Applies to each application when it is next deployed."
          />
          <DiskLimitInput
            label="Tenant Database Disk Limit"
            testId="tenant-database-disk-limit-input"
            value={tenantDatabaseDiskLimitMb}
            onChange={setTenantDatabaseDiskLimitMb}
            help="The same limit for database components (MariaDB, PostgreSQL, …), which write sorts and temporary tables that do not fit in memory to disk — so it is larger."
          />
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">System Timezone</label>
            <TimezoneSelect value={timezone} onChange={setTimezone} />
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Default timezone for new tenants. Tenants can override in their settings.</p>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Currency
            </label>
            <CurrencySelect value={currency} onChange={setCurrency} />
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              ISO 4217 code used for every monetary amount shown in both panels. Example: {formatCurrency(1234.5, currency)} per month.
            </p>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-3">
        {saved && (
          <span className="flex items-center gap-1 text-sm text-green-600 dark:text-green-400">
            <CheckCircle size={14} /> Settings saved
          </span>
        )}
        {saveError && (
          <span className="flex items-center gap-1 text-sm text-red-600 dark:text-red-400">
            <AlertCircle size={14} /> {saveError}
          </span>
        )}
        <button
          type="button"
          onClick={handleSave}
          disabled={updateSettings.isPending}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 disabled:cursor-not-allowed"
          data-testid="save-limits"
        >
          {updateSettings.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          Save
        </button>
      </div>
    </div>
  );
}

const MAX_SNAPSHOT_EXPIRY_DAYS = MAX_SNAPSHOT_EXPIRY_HOURS / 24;

function clampExpiryHours(hours: number): number {
  return Math.max(MIN_SNAPSHOT_EXPIRY_HOURS, Math.min(MAX_SNAPSHOT_EXPIRY_HOURS, hours));
}

interface SnapshotExpiryInputProps {
  readonly hours: number;
  readonly unit: ExpiryUnit;
  readonly onHoursChange: (hours: number) => void;
  readonly onUnitChange: (unit: ExpiryUnit) => void;
}

/** Stored in hours; edited in days or hours. */
function SnapshotExpiryInput({ hours, unit, onHoursChange, onUnitChange }: SnapshotExpiryInputProps) {
  const inDays = unit === 'days';
  // Clamped in the field's own unit: -3 days is 1 day, not 1 hour.
  const handleValue = (raw: string) => {
    const n = Math.max(1, Math.floor(Number(raw)) || 1);
    onHoursChange(clampExpiryHours(inDays ? n * 24 : n));
  };
  // Days are offered only for a whole number of them: switching units never
  // changes the value.
  const wholeDays = isWholeDays(hours);
  return (
    <div>
      <label htmlFor="snapshot-expiry-input" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Snapshot Retention</label>
      <div className="flex items-center gap-2">
        <input
          id="snapshot-expiry-input"
          type="number"
          value={inDays ? hours / 24 : hours}
          onChange={(e) => handleValue(e.target.value)}
          className={INPUT_CLASS}
          min={1}
          max={inDays ? MAX_SNAPSHOT_EXPIRY_DAYS : MAX_SNAPSHOT_EXPIRY_HOURS}
          step={1}
          data-testid="snapshot-expiry-input"
        />
        <select
          value={unit}
          onChange={(e) => onUnitChange(e.target.value as ExpiryUnit)}
          aria-label="Snapshot retention unit"
          className="shrink-0 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
          data-testid="snapshot-expiry-unit"
        >
          <option value="days" disabled={!wholeDays}>days</option>
          <option value="hours">hours</option>
        </select>
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
        How long a tenant volume snapshot is kept before it is deleted. Snapshots are short-term recovery points on the
        tenant&apos;s own server, not backups. A snapshot keeps every block the tenant changes after it was taken, outside
        their disk limit, so a longer window uses more server disk. A change applies to new snapshots; existing ones keep
        their expiry ({formatSnapshotExpiry(MIN_SNAPSHOT_EXPIRY_HOURS)} to {formatSnapshotExpiry(MAX_SNAPSHOT_EXPIRY_HOURS)},
        default {formatSnapshotExpiry(DEFAULT_SNAPSHOT_EXPIRY_HOURS)}).
      </p>
    </div>
  );
}

function DiskLimitInput({ label, testId, value, onChange, help }: {
  label: string;
  testId: string;
  value: number;
  onChange: (mb: number) => void;
  help: string;
}) {
  const gib = value / 1024;
  return (
    <div>
      <label htmlFor={testId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{label}</label>
      <div className="flex items-center gap-2">
        <input
          id={testId}
          type="number"
          value={value}
          onChange={(e) => onChange(Math.max(MIN_TENANT_DISK_LIMIT_MB, Math.min(MAX_TENANT_DISK_LIMIT_MB, Math.floor(Number(e.target.value)) || MIN_TENANT_DISK_LIMIT_MB)))}
          className={INPUT_CLASS}
          min={MIN_TENANT_DISK_LIMIT_MB}
          max={MAX_TENANT_DISK_LIMIT_MB}
          step={256}
          data-testid={testId}
        />
        <span className="shrink-0 text-sm text-gray-500 dark:text-gray-400" data-testid={`${testId}-gib`}>
          MiB ({Number.isInteger(gib) ? gib : gib.toFixed(2)} GiB)
        </span>
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
        {help} ({MIN_TENANT_DISK_LIMIT_MB}–{MAX_TENANT_DISK_LIMIT_MB} MiB)
      </p>
    </div>
  );
}

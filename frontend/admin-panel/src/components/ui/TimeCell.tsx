/**
 * Relative timestamp with the exact wall-clock datetime on hover.
 *
 * Every backup/snapshot table shows "TIME CREATED" as a relative age;
 * operators need the absolute instant without leaving the page
 * . Uses the native `title` tooltip — the
 * established pattern (MailBackupsPage, SystemBackupListSection); no
 * tooltip library exists in this panel.
 */

export function formatRelativeAge(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms <= 0) return 'just now';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.floor(hr / 24);
  return `${d}d ago`;
}

/** "in 3h" / "in 2d" for future instants (snapshot expiry columns). */
export function formatRelativeUntil(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'expired';
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `in ${min}m`;
  // Hours and days round to the nearest, from the time left itself. Rounding
  // up at every step turned a 30-day expiry, read by a browser a second behind
  // the server, into "in 31d".
  const hr = Math.round(ms / 3_600_000);
  if (hr < 24) return `in ${hr}h`;
  return `in ${Math.round(ms / 86_400_000)}d`;
}

interface TimeCellProps {
  readonly iso: string | null | undefined;
  /** 'age' = "5h ago" (default); 'until' = "in 5h" for expiry columns. */
  readonly mode?: 'age' | 'until';
  readonly className?: string;
}

export default function TimeCell({ iso, mode = 'age', className }: TimeCellProps) {
  if (!iso) return <span className={className}>{mode === 'age' ? 'never' : '—'}</span>;
  const abs = new Date(iso).toLocaleString();
  return (
    <time dateTime={iso} title={abs} className={className}>
      {mode === 'age' ? formatRelativeAge(iso) : formatRelativeUntil(iso)}
    </time>
  );
}

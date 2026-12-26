/**
 * Shared types for the bundle-progress UI surface.
 *
 * These mirror the response shape of:
 *   GET /api/v1/tenants/:tenantId/bundles/:id/status
 *
 * Re-used by the tenant panel's BundleProgressModal and (eventually)
 * the admin panel's progress view, so both consume the same contract
 * and a backend shape change can't drift between panels.
 */

import type { ApiEnvelope, BackupJobStatus, BundleProgressComponent, BundleProgressResponse } from '@insula/api-contracts';

export type BundleComponent = BundleProgressComponent;

export type BundleStatus = BackupJobStatus;

export type BundleStatusResponse = ApiEnvelope<BundleProgressResponse>;

/**
 * Bundle states past which the orchestrator no longer mutates the
 * record. Pollers stop refetching once one of these is seen.
 */
export const TERMINAL_BUNDLE_STATES: ReadonlySet<BundleStatus> = new Set([
  'completed',
  'partial',
  'failed',
  'expired',
]);

/**
 * Byte formatter used by the progress modal: decimal units (1 GB = 10^9
 * bytes), as the admin panel counts backups (`lib/format-bytes.ts`) — it used
 * to divide by 1024 and print "GB". Returns '-' for zero / nullish to keep the
 * UI readable while a component is still initializing.
 */
export function formatBundleBytes(b: number | null | undefined): string {
  // !b covers null, undefined, 0, NaN — keeps the UI clean while a
  // component is still initialising (size_bytes default is 0).
  if (!b || b < 0 || !Number.isFinite(b)) return '-';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  const whole = Math.round(b);
  if (whole < 1000) return `${whole} B`;
  let i = Math.min(Math.floor(Math.log10(whole) / 3), units.length - 1);
  // 999.96 kB would print as "1000.0 kB"; it is 1.0 MB.
  if (i < units.length - 1 && Number((whole / 1000 ** i).toFixed(1)) >= 1000) i += 1;
  return `${(whole / 1000 ** i).toFixed(1)} ${units[i]}`;
}

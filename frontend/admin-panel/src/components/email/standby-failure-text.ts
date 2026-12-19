import type { StandbyCopierFailure } from '@insula/api-contracts';

/**
 * Why a standby copy is not being refreshed, from the copier's own report:
 * "last pass failed: rsync exit 23: …", or with a run of them, how many and
 * since when. The copier used to report successes only, so a copy just aged
 * and the reason sat in a pod log.
 */
export function standbyFailureText(failure: StandbyCopierFailure, now: number = Date.now()): string {
  if (failure.passes <= 1) return `last pass failed: ${failure.reason}`;
  const seconds = Math.max(0, Math.round((now - Date.parse(failure.since)) / 1000));
  const span = seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)} min`;
  return `${failure.passes} passes failed in a row (the first ${span} ago), the last: ${failure.reason}`;
}

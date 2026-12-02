/**
 * Why a CNPG plugin backup failed, in the words of the tool that failed.
 *
 * When barman-cloud-backup fails, the plugin hands CNPG only its exit status,
 * so the Backup CR says `rpc error: code = Unknown desc = exit status 1`.
 * The reason is in the barman-cloud sidecar's log on the instance that took
 * the backup, as barman's own stderr line, e.g.
 *
 *   ERROR: Backup failed uploading data (pg_backup_start command: canceling
 *   statement due to conflict with recovery)
 *
 * This reads that log for the Backup's time window and returns those lines.
 * Best effort: a Backup or pod that is gone, or a log without such a line,
 * gives null and the caller keeps the CR's own error. Other API errors throw
 * and are not cached, so the next call tries again.
 */

import type * as k8s from '@kubernetes/client-node';

const CNPG_GROUP = 'postgresql.cnpg.io';
const CNPG_VERSION = 'v1';

/** The sidecar the barman-cloud plugin injects into every instance pod. */
export const BARMAN_PLUGIN_CONTAINER = 'plugin-barman-cloud';

/** Slack around the Backup's reconciliation window, for clock and flush skew. */
const WINDOW_SLACK_MS = 10_000;
/** The sidecar logs little; the window sits at the start of what is read. */
const MAX_LOG_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 300;
const MAX_REASON_CHARS = 600;

export interface BackupFailureReason {
  /** barman's error line(s), or the plugin's own error when barman wrote none. */
  readonly text: string;
  /** The instance pod whose sidecar log it came from. */
  readonly pod: string;
}

interface BackupCr {
  readonly metadata?: { readonly creationTimestamp?: string };
  readonly status?: {
    readonly instanceID?: { readonly podName?: string };
    readonly reconciliationStartedAt?: string;
    readonly reconciliationTerminatedAt?: string;
    readonly startedAt?: string;
    readonly stoppedAt?: string;
  };
}

interface SidecarLogLine {
  readonly ts?: string;
  readonly level?: string;
  readonly logger?: string;
  readonly msg?: string;
  readonly error?: string;
}

/** One reading per failed Backup, found or not: a finished Backup's log does not change. */
const cache = new Map<string, BackupFailureReason | null>();
const CACHE_ENTRIES = 32;

export async function readBackupFailureReason(
  clients: { readonly custom: k8s.CustomObjectsApi; readonly core: k8s.CoreV1Api },
  namespace: string,
  backupName: string,
  nowMs: number = Date.now(),
): Promise<BackupFailureReason | null> {
  const key = `${namespace}/${backupName}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  const reason = await read(clients, namespace, backupName, nowMs);
  if (cache.size >= CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, reason);
  return reason;
}

async function read(
  clients: { readonly custom: k8s.CustomObjectsApi; readonly core: k8s.CoreV1Api },
  namespace: string,
  backupName: string,
  nowMs: number,
): Promise<BackupFailureReason | null> {
  let cr: BackupCr;
  try {
    cr = await clients.custom.getNamespacedCustomObject({
      group: CNPG_GROUP,
      version: CNPG_VERSION,
      namespace,
      plural: 'backups',
      name: backupName,
    } as Parameters<typeof clients.custom.getNamespacedCustomObject>[0]) as BackupCr;
  } catch (err) {
    if (isGone(err)) return null;
    throw err;
  }

  const pod = cr.status?.instanceID?.podName;
  const startIso = cr.status?.reconciliationStartedAt ?? cr.status?.startedAt ?? cr.metadata?.creationTimestamp;
  const startMs = startIso ? Date.parse(startIso) : NaN;
  if (!pod || Number.isNaN(startMs)) return null;
  const endIso = cr.status?.reconciliationTerminatedAt ?? cr.status?.stoppedAt;
  const endMs = endIso ? Date.parse(endIso) : NaN;
  const fromMs = startMs - WINDOW_SLACK_MS;
  const toMs = (Number.isNaN(endMs) ? nowMs : endMs) + WINDOW_SLACK_MS;

  // The current sidecar first. A sidecar restarted since the backup — the
  // OOM kill mid-upload that postgres-objectstore.ts sizes its memory
  // against — left the run in the previous container's log.
  for (const previous of [false, true]) {
    let log: string;
    try {
      log = String(await clients.core.readNamespacedPodLog({
        name: pod,
        namespace,
        container: BARMAN_PLUGIN_CONTAINER,
        sinceSeconds: Math.max(1, Math.ceil((nowMs - fromMs) / 1000)),
        limitBytes: MAX_LOG_BYTES,
        ...(previous ? { previous: true } : {}),
      }));
    } catch (err) {
      // 404: the pod is gone. 400: no such container, or no previous one.
      if (isGone(err)) continue;
      throw err;
    }
    const text = reasonFromLog(log, fromMs, toMs);
    if (text !== null) return { text, pod };
  }
  return null;
}

function isGone(err: unknown): boolean {
  const code = (err as { statusCode?: number; code?: number } | null)?.statusCode
    ?? (err as { code?: number } | null)?.code;
  return code === 404 || code === 400;
}

/**
 * barman-cloud-backup's `ERROR:`/`CRITICAL:` stderr lines inside the window,
 * oldest first — not the sidecar's other barman commands, such as the WAL
 * restores a standby runs alongside the backup;
 * failing those, the plugin's own error lines unless they only repeat an exit
 * status. Distinct lines, joined with "; ".
 */
export function reasonFromLog(log: string, fromMs: number, toMs: number): string | null {
  const barman: string[] = [];
  const plugin: string[] = [];
  for (const raw of log.split('\n')) {
    if (!raw.startsWith('{')) continue;
    let line: SidecarLogLine;
    try {
      line = JSON.parse(raw) as SidecarLogLine;
    } catch {
      continue;
    }
    const at = line.ts ? Date.parse(line.ts) : NaN;
    if (Number.isNaN(at) || at < fromMs || at > toMs) continue;

    const barmanError = line.logger === 'barman-cloud-backup' && line.msg
      ? /\b(?:ERROR|CRITICAL): (.+)$/s.exec(line.msg)?.[1]
      : undefined;
    if (barmanError) {
      barman.push(clean(barmanError));
    } else if (line.level === 'error' && line.error && !/^exit status \d+$/.test(line.error.trim())) {
      plugin.push(clean(line.msg ? `${line.msg}: ${line.error}` : line.error));
    }
  }
  const found = [...new Set(barman.length > 0 ? barman : plugin)].filter((t) => t !== '');
  if (found.length === 0) return null;
  const joined = found.join('; ');
  return joined.length > MAX_REASON_CHARS ? `${joined.slice(0, MAX_REASON_CHARS - 1)}…` : joined;
}

/** One line of plain text: no control characters, bounded length. */
function clean(s: string): string {
  const flat = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_LINE_CHARS ? `${flat.slice(0, MAX_LINE_CHARS - 1)}…` : flat;
}

export const __test = {
  clearCache: (): void => cache.clear(),
};

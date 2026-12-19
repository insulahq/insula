import { eq, sql } from 'drizzle-orm';
import {
  standbyReplicateFailureBodySchema,
  type StandbyCopierFailure,
  type StandbyReplicateFailureBody,
} from '@insula/api-contracts';
import { systemSettings } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import { ApiError } from '../../shared/errors.js';
import {
  copierRunningByNode, firstCopyState, onFirstCopy, standbySinceFrom, type FirstCopyState,
} from './standby-since.js';

export interface StandbyReport {
  readonly sizeBytes: number;
  readonly fileCount: number;
  readonly durationSeconds: number;
  readonly reportedAt: string;
}

export interface StandbyReportInput {
  readonly node: string;
  readonly sizeBytes: number;
  readonly fileCount: number;
  readonly durationSeconds: number;
}

export interface NodeStandbyReport extends StandbyReport {
  readonly node: string;
  readonly ageSeconds: number;
}

/** A failure reason is one line in the alert and the panels, never a log dump. */
const MAX_REASON_CHARS = 500;

// system_settings.id is a varchar in this schema; the singleton row
// is keyed by the literal 'system' (matches snapshot-settings.ts).
const SETTINGS_ID = 'system';

/**
 * Merge one node's freshness report into the JSONB blob.
 *
 * Uses a server-side jsonb_set so we don't read-modify-write under a
 * race: two DaemonSet pods can POST at the same instant and both
 * land cleanly. COALESCE handles the first-ever report (column is
 * NULL on a fresh install).
 *
 * The shape is `{[nodeName]: StandbyReport}` — overwrites the prior
 * entry for that node (only the latest report per node is kept).
 */
export async function recordStandbyReport(
  db: Database,
  input: StandbyReportInput,
): Promise<StandbyReport> {
  const entry: StandbyReport = {
    sizeBytes: input.sizeBytes,
    fileCount: input.fileCount,
    durationSeconds: input.durationSeconds,
    reportedAt: new Date().toISOString(),
  };
  await db
    .update(systemSettings)
    .set({
      mailStandbyReports: sql`
        jsonb_set(
          COALESCE(${systemSettings.mailStandbyReports}, '{}'::jsonb),
          ARRAY[${input.node}::text],
          ${JSON.stringify(entry)}::jsonb,
          true
        )
      `,
      // A complete copy ends the node's run of failed passes.
      mailStandbyFailures: sql`COALESCE(${systemSettings.mailStandbyFailures}, '{}'::jsonb) - ${input.node}::text`,
    })
    .where(eq(systemSettings.id, SETTINGS_ID));
  return entry;
}

/**
 * Characters a one-line reason must not carry into an alert: control
 * characters (a terminal escape in a push or in-app item), line and paragraph
 * separators (a spoofed second line), and bidi overrides (text that reads
 * other than it is).
 */
const UNSHOWABLE = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

/**
 * The body of POST /internal/mail/standby-replicate-failure, or a 400. The
 * reason is cut to its first line, without unshowable characters, at most
 * MAX_REASON_CHARS: it is shown as is, in the panels and in every alert channel.
 */
export function parseStandbyFailureBody(body: unknown): StandbyReplicateFailureBody {
  const parsed = standbyReplicateFailureBodySchema.safeParse(body ?? {});
  const line = parsed.success
    ? parsed.data.reason.split(/[\r\n\u2028\u2029]/)[0].replace(UNSHOWABLE, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (!parsed.success || !line) {
    throw new ApiError(
      'VALIDATION_ERROR',
      'node must be a non-empty hostname (≤253 chars), reason a non-empty string (≤2000 chars), passes a positive integer and since an ISO-8601 time',
      400,
    );
  }
  const reason = line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS - 1)}…` : line;
  return { ...parsed.data, reason };
}

/**
 * A failed pass of the copier on a node, as the copier counts its run: the
 * latest reason, how many passes in a row, since when. `since` comes from the
 * node's clock, so it is held no later than now. One server-side update, like
 * the report's clear, so neither overwrites the other's node.
 */
export async function recordStandbyFailure(db: Database, input: StandbyReplicateFailureBody): Promise<void> {
  const now = new Date().toISOString();
  const since = Date.parse(input.since) < Date.parse(now) ? new Date(input.since).toISOString() : now;
  const entry: StandbyCopierFailure = { reason: input.reason, at: now, since, passes: input.passes };
  await db
    .update(systemSettings)
    .set({
      mailStandbyFailures: sql`
        jsonb_set(
          COALESCE(${systemSettings.mailStandbyFailures}, '{}'::jsonb),
          ARRAY[${input.node}::text],
          ${JSON.stringify(entry)}::jsonb,
          true
        )
      `,
    })
    .where(eq(systemSettings.id, SETTINGS_ID));
}

/** Every node's run of failed passes, by the name it reported under. */
export async function getStandbyFailures(db: Database): Promise<ReadonlyMap<string, StandbyCopierFailure>> {
  const row = await db
    .select({ failures: systemSettings.mailStandbyFailures })
    .from(systemSettings)
    .where(eq(systemSettings.id, SETTINGS_ID))
    .limit(1);
  const raw = (row[0]?.failures ?? {}) as Record<string, Partial<StandbyCopierFailure>>;
  const out = new Map<string, StandbyCopierFailure>();
  for (const [node, f] of Object.entries(raw)) {
    if (typeof f?.reason !== 'string' || typeof f.at !== 'string' || typeof f.since !== 'string') continue;
    out.set(node, { reason: f.reason, at: f.at, since: f.since, passes: Number.isInteger(f.passes) && (f.passes as number) > 0 ? f.passes as number : 1 });
  }
  return out;
}

/**
 * The failure that explains the copy a reader is judging: only one reported
 * after that copy's report (a successful report removes the entry; this also
 * covers an entry filed under the other name of the node), and, on a first
 * copy, after the node became a standby — not one from an earlier stint. Pure.
 */
export function failureSince(
  failure: StandbyCopierFailure | undefined,
  after: { readonly reportedAt?: string | null; readonly standbySince?: string | null },
): StandbyCopierFailure | null {
  if (!failure) return null;
  const at = Date.parse(failure.at);
  if (!Number.isFinite(at)) return null;
  for (const t of [after.reportedAt, after.standbySince]) {
    if (!t) continue;
    const bound = Date.parse(t);
    if (Number.isFinite(bound) && at <= bound) return null;
  }
  return failure;
}

/**
 * Read all per-node reports, sorted by node hostname for stable UI
 * rendering. Adds a derived `ageSeconds` field so the frontend
 * doesn't reimplement the Date math.
 */
export async function getStandbyReports(db: Database): Promise<readonly NodeStandbyReport[]> {
  const row = await db
    .select({ reports: systemSettings.mailStandbyReports })
    .from(systemSettings)
    .where(eq(systemSettings.id, SETTINGS_ID))
    .limit(1);
  // The schema's $type annotation gives us the JSONB shape, but
  // Drizzle exposes the column as `unknown | null` at the inferred
  // select-shape level. Coerce through Record<string, StandbyReport>
  // — the column is only written by recordStandbyReport above, so
  // the runtime shape is guaranteed.
  const reports = (row[0]?.reports ?? {}) as Record<string, StandbyReport>;
  const now = Date.now();
  return Object.entries(reports)
    .map(([node, r]): NodeStandbyReport => ({
      node,
      sizeBytes: r.sizeBytes,
      fileCount: r.fileCount,
      durationSeconds: r.durationSeconds,
      reportedAt: r.reportedAt,
      ageSeconds: Math.max(0, Math.floor((now - new Date(r.reportedAt).getTime()) / 1000)),
    }))
    .sort((a, b) => a.node.localeCompare(b.node));
}

const STANDBY_LABEL = 'insula.host/mail-standby';

export interface StandbyNodeReports {
  /** The latest report of each node that is a standby now, with the passes failed since. */
  readonly reports: ReadonlyArray<NodeStandbyReport & { readonly lastFailure: StandbyCopierFailure | null }>;
  /** Standby nodes still making their first copy, since when, how it stands (standby-since.ts), and its failed passes. */
  readonly preparing: ReadonlyArray<{
    readonly node: string;
    readonly since: string;
    readonly state: FirstCopyState;
    readonly lastFailure: StandbyCopierFailure | null;
  }>;
}

type ListedNode = { metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string> } };

/**
 * The reports of the nodes that are standbys NOW, plus the standbys still on
 * their first copy.
 *
 * Every node that ever reported keeps its entry, so after the standby moved the
 * old node stayed in the list with a report that only aged — red, for a node
 * that no longer holds a copy (its data was set aside when it was de-elected).
 * A report from before a node became a standby again is from that earlier
 * stint, so it is left out too, and the node shows as preparing instead.
 *
 * When the nodes cannot be listed, every report is returned as before: an
 * extra row is better than an empty tile that reads as "no standby".
 */
export async function getCurrentStandbyReports(
  db: Database,
  cluster: {
    readonly listNodes: () => Promise<ReadonlyArray<ListedNode>>;
    /** The standby replicator's pods (STANDBY_REPLICATOR_SELECTOR in namespace mail). */
    readonly listCopierPods: () => Promise<ReadonlyArray<Parameters<typeof copierRunningByNode>[0][number]>>;
  },
  now: number = Date.now(),
): Promise<StandbyNodeReports> {
  const [all, failures] = await Promise.all([getStandbyReports(db), getStandbyFailures(db)]);
  let nodes: ReadonlyArray<ListedNode>;
  try {
    nodes = await cluster.listNodes();
  } catch {
    return {
      reports: all.map((r) => ({ ...r, lastFailure: failureSince(failures.get(r.node), { reportedAt: r.reportedAt }) })),
      preparing: [],
    };
  }
  // Unreadable pods: no claim either way (firstCopyState treats null as running).
  const copiers = await cluster.listCopierPods().then(copierRunningByNode, () => null);
  const byName = new Map(all.map((r) => [r.node, r]));
  const reports: Array<NodeStandbyReport & { lastFailure: StandbyCopierFailure | null }> = [];
  const preparing: Array<{ node: string; since: string; state: FirstCopyState; lastFailure: StandbyCopierFailure | null }> = [];
  for (const n of nodes) {
    if (n.metadata?.labels?.[STANDBY_LABEL] !== 'true') continue;
    const name = n.metadata?.name ?? '';
    const hostname = n.metadata?.labels?.['kubernetes.io/hostname'];
    // The replicator reports under the Node name; some sources use the hostname.
    const report = byName.get(name) ?? (hostname ? byName.get(hostname) : undefined);
    const failure = failures.get(name) ?? (hostname ? failures.get(hostname) : undefined);
    const since = standbySinceFrom(n.metadata?.annotations);
    if (onFirstCopy(since, report?.reportedAt)) {
      const copierRunning = copiers ? (copiers.get(name) ?? false) : null;
      preparing.push({
        node: name,
        since: since as string,
        state: firstCopyState({ since: since as string, now, copierRunning }),
        lastFailure: failureSince(failure, { standbySince: since }),
      });
    } else if (report) {
      reports.push({ ...report, lastFailure: failureSince(failure, { reportedAt: report.reportedAt, standbySince: since }) });
    }
  }
  return {
    reports: reports.sort((a, b) => a.node.localeCompare(b.node)),
    preparing: preparing.sort((a, b) => a.node.localeCompare(b.node)),
  };
}

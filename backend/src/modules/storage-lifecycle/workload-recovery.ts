/**
 * "Running again" notices, in the shape the outage was reported.
 *
 * The down alert groups episodes (workload-alerts.ts): one notice per tenant,
 * or one per server when the server is the cause. The recovery used to be sent
 * from each tick's CURRENT state instead, and production showed both ways
 * that goes wrong in one server outage:
 *
 *  - When the server came back, its episodes changed reason (node_down → the
 *    volume re-attaching) and restarted their clock — deliberately, for the
 *    heal grace window (recordDownEpisode). The recovery was then grouped per
 *    tenant instead of per server and said "after 1-2 min" for two hours down.
 *  - Workloads that came back a tick apart got one notice each: four tenants,
 *    five notices.
 *
 * So the down alert stamps each episode with the group it went out under and
 * the outage start it reported (announced_group / announced_since, set once),
 * and recoveries are read back from the table: a group is announced once none
 * of its announced episodes is still down, or once its first recovery has
 * waited RECOVERY_BATCH_WAIT_MS (a workload that stays down keeps its own
 * down ladder). recovery_notified_at is the claim, so two replicas cannot both
 * send it.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { cappedList } from '../notifications/list-items.js';
import { formatUtcMinute } from '../../shared/format-utc.js';

/** How long the first recovery of a group waits for the rest of it. */
export const RECOVERY_BATCH_WAIT_MS = 10 * 60_000;

/** A cleared episode whose down alert went out and whose recovery has not. */
export interface PendingRecovery {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly workload: string;
  /** announced_group, or `tenant:<id>` for an episode announced before the column existed. */
  readonly group: string;
  /** ISO: the outage start its down alert reported. */
  readonly since: string;
  /** ISO: when it was available again. */
  readonly clearedAt: string;
  /** Seconds it ran between the breaks of its episode (up_between_seconds); absent = 0. */
  readonly upSeconds?: number;
}

/**
 * The groups to announce now: every group with no announced episode still
 * down, and any group whose earliest recovery has waited `waitMs`. Pure.
 */
export function dueRecoveryGroups(
  pending: readonly PendingRecovery[],
  stillDown: ReadonlySet<string>,
  nowMs: number,
  waitMs: number = RECOVERY_BATCH_WAIT_MS,
): Map<string, PendingRecovery[]> {
  const byGroup = new Map<string, PendingRecovery[]>();
  for (const p of pending) byGroup.set(p.group, [...(byGroup.get(p.group) ?? []), p]);
  const due = new Map<string, PendingRecovery[]>();
  for (const [group, rows] of byGroup) {
    const firstBack = Math.min(...rows.map((r) => Date.parse(r.clearedAt)));
    if (!stillDown.has(group) || nowMs - firstBack >= waitMs) due.set(group, rows);
  }
  return due;
}

const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];
const earliest = (isos: readonly string[]): string => [...isos].sort()[0]!;

/** Same set of episodes → same key, so a retried dispatch deduplicates and a later batch does not. */
function batchKey(rows: readonly PendingRecovery[]): string {
  const ids = rows.map((r) => `${r.tenantId}/${r.workload}@${r.since}`).sort();
  return createHash('sha256').update(ids.join('|')).digest('hex').slice(0, 16);
}

export interface RecoveryNotice {
  /** Who it is about: the tenant, or "Tenants pinned to <node>" as the outage said. */
  readonly subject: string;
  /** One line per tenant (server group) or per workload (tenant group). */
  readonly lines: string[];
  /** ISO start of the outage. */
  readonly downSince: string;
  /**
   * From the outage start to the last workload of the batch coming back, less
   * the time every one of them was running in between (a relapse within the
   * hour continues its episode; the down alerts count downtime only too).
   */
  readonly downMinutes: number;
  readonly dedupeKey: string;
  /** The tenant's own copies: one per tenant. */
  readonly tenants: Array<{ tenantId: string; workloads: string[]; downSince: string; dedupeKey: string }>;
}

/** The notice for one group's batch. Pure. */
export function recoveryNotice(group: string, rows: readonly PendingRecovery[]): RecoveryNotice {
  const isNode = group.startsWith('node:');
  const tenantIds = uniq(rows.map((r) => r.tenantId));
  const downSince = earliest(rows.map((r) => r.since));
  const lastBack = Math.max(...rows.map((r) => Date.parse(r.clearedAt)));
  // Only what ALL of them ran: one workload that relapsed in a group that was
  // otherwise down throughout must not shorten the group's outage.
  const upMs = Math.min(...rows.map((r) => r.upSeconds ?? 0)) * 1000;
  return {
    subject: isNode ? `Tenants pinned to ${group.slice('node:'.length)}` : rows[0]!.tenantName,
    lines: isNode
      ? tenantIds.map((id) => {
        const of = rows.filter((r) => r.tenantId === id);
        return `${of[0]!.tenantName}: ${of.map((r) => r.workload).join(', ')}`;
      })
      : rows.map((r) => r.workload),
    downSince,
    downMinutes: Math.max(0, Math.floor((lastBack - Date.parse(downSince) - upMs) / 60_000)),
    dedupeKey: `workloads-recovered:${group}:${batchKey(rows)}`,
    tenants: tenantIds.map((id) => {
      const of = rows.filter((r) => r.tenantId === id);
      return {
        tenantId: id,
        workloads: of.map((r) => r.workload),
        downSince: earliest(of.map((r) => r.since)),
        dedupeKey: `workloads-recovered:tenant:${id}:${batchKey(of)}`,
      };
    }),
  };
}

const iso = (v: string | Date): string => new Date(v).toISOString();

/**
 * Announce the recoveries that are due. Never throws: the recovery notice is
 * information, and the sweep that calls it must finish. Returns how many admin
 * notices went out.
 */
export async function dispatchPendingRecoveries(db: Database, now: Date = new Date()): Promise<number> {
  try {
    const pending = await db.execute<{
      tenant_id: string; tenant_name: string; workload: string; grp: string;
      since: string | Date; cleared_at: string | Date; up_between_seconds: number;
    }>(sql`
      SELECT e.tenant_id, t.name AS tenant_name, e.workload,
             COALESCE(e.announced_group, 'tenant:' || e.tenant_id) AS grp,
             COALESCE(e.announced_since, e.first_seen_at) AS since, e.cleared_at, e.up_between_seconds
        FROM tenant_workload_health_events e
        JOIN tenants t ON t.id = e.tenant_id
       WHERE e.cleared_at IS NOT NULL AND e.notify_count > 0 AND e.recovery_notified_at IS NULL
       ORDER BY t.name, e.workload
    `);
    if ((pending.rows ?? []).length === 0) return 0;
    const open = await db.execute<{ grp: string }>(sql`
      SELECT DISTINCT COALESCE(announced_group, 'tenant:' || tenant_id) AS grp
        FROM tenant_workload_health_events
       WHERE cleared_at IS NULL AND notify_count > 0
    `);
    const due = dueRecoveryGroups(
      (pending.rows ?? []).map((r) => ({
        tenantId: r.tenant_id, tenantName: r.tenant_name, workload: r.workload,
        group: r.grp, since: iso(r.since), clearedAt: iso(r.cleared_at), upSeconds: Number(r.up_between_seconds ?? 0),
      })),
      new Set((open.rows ?? []).map((r) => r.grp)),
      now.getTime(),
    );
    let sent = 0;
    for (const [group, rows] of due) {
      if (await announceGroup(db, group, rows)) sent += 1;
    }
    return sent;
  } catch (err) {
    console.warn(`[workload-health] recovery notices failed: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/** Claim, send, and give the claim back when the admin notice did not go out. */
async function announceGroup(db: Database, group: string, rows: readonly PendingRecovery[]): Promise<boolean> {
  const claimed: PendingRecovery[] = [];
  for (const r of rows) {
    const res = await db.execute(sql`
      UPDATE tenant_workload_health_events
         SET recovery_notified_at = now()
       WHERE tenant_id = ${r.tenantId} AND workload = ${r.workload}
         AND cleared_at IS NOT NULL AND recovery_notified_at IS NULL
    `);
    if ((res.rowCount ?? 0) > 0) claimed.push(r);
  }
  if (claimed.length === 0) return false; // another replica has it

  const notice = recoveryNotice(group, claimed);
  const { notifyAdminTenantWorkloadsRecovered, notifyTenantWorkloadsRecovered } = await import('../notifications/events.js');
  const admin = await notifyAdminTenantWorkloadsRecovered(db, {
    tenantName: notice.subject,
    workloads: cappedList(notice.lines),
    downSince: formatUtcMinute(new Date(notice.downSince)),
    downMinutes: String(notice.downMinutes),
  }, notice.dedupeKey).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
  if (!admin.ok) {
    // Give the claim back, or the notice is lost: the dedupe key makes the
    // retry safe if the send did in fact go out.
    for (const r of claimed) {
      await db.execute(sql`
        UPDATE tenant_workload_health_events SET recovery_notified_at = NULL
         WHERE tenant_id = ${r.tenantId} AND workload = ${r.workload}
      `);
    }
    console.error(`[workload-health] recovery notice for ${notice.subject} did NOT dispatch (${admin.error ?? 'unknown'}) — retrying next tick`);
    return false;
  }
  for (const t of notice.tenants) {
    const res = await notifyTenantWorkloadsRecovered(db, t.tenantId, {
      workloads: cappedList(t.workloads),
      downSince: formatUtcMinute(new Date(t.downSince)),
    }, t.dedupeKey);
    // Informational, and its address may be undeliverable; never retried.
    if (!res.ok) console.warn(`[workload-health] tenant recovery copy for ${t.tenantId} did not dispatch: ${res.error ?? 'unknown'}`);
  }
  return true;
}

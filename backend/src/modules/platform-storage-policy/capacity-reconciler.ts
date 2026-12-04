/**
 * Cluster-storage capacity reconciler.
 *
 * Every 5 min reads each Longhorn node's storageScheduled vs effective
 * capacity (storageMaximum − operator-set storageReserved). Computes a
 * per-node commit% AND a cluster-wide commit%. Emits admin
 * notifications on transitions:
 *
 *   normal → warning      (any node ≥ 80%)
 *   warning → critical    (any node ≥ 95%)
 *   critical → critical   (suppressed; throttled to 1× per 24 h)
 *   any → normal          (recovery)
 *
 * The node decides, never the cluster: the cluster figure is the
 * capacity-weighted average of the node figures, so it cannot pass a
 * threshold before the fullest node has. That is also why the alert names the
 * node first — Longhorn places replicas disk by disk, so a node near 100%
 * refuses new replicas and volume growth there while the cluster average still
 * reads half full.
 *
 * The state-transition memory lives in `platform_settings` so a
 * platform-api restart doesn't re-spam admins on the next tick. Single
 * row, key=`platform_capacity_state`.
 *
 * This sits next to the storage-policy advisor (which patches
 * Longhorn / CNPG / Deployments to match policy). The advisor
 * REACTS to drift; this reconciler WARNS the operator before drift
 * becomes "scaling silently fails because precheck couldn't fit a
 * 10 GiB replica"(the postgres-2 case observed).
 */

import { withSchedulerLease } from '../../shared/scheduler-lease.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { platformSettings } from '../../db/schema.js';
import type { AdminClusterCapacityPayload } from '../notifications/events.js';

const TICK_MS = 5 * 60 * 1000;
const INITIAL_DELAY_MS = 90_000;
const STATE_KEY = 'platform_capacity_state';

const WARNING_PCT = 80;
const CRITICAL_PCT = 95;

export type Severity = 'normal' | 'warning' | 'critical';

interface PersistedState {
  readonly severity: Severity;
  readonly clusterCommitPct: number;
  readonly worstNode: string | null;
  readonly worstNodePct: number;
  readonly lastNotifiedAt: string;
}

interface LonghornNode {
  metadata?: { name?: string };
  spec?: {
    allowScheduling?: boolean;
    disks?: Record<string, { allowScheduling?: boolean; storageReserved?: number }>;
    tags?: string[];
  };
  status?: {
    diskStatus?: Record<string, { storageMaximum?: number; storageScheduled?: number }>;
  };
}

function severityFor(pct: number): Severity {
  if (pct >= CRITICAL_PCT) return 'critical';
  if (pct >= WARNING_PCT) return 'warning';
  return 'normal';
}

async function readState(db: Database): Promise<PersistedState | null> {
  const rows = await db.select().from(platformSettings).where(eq(platformSettings.key, STATE_KEY)).limit(1);
  if (rows.length === 0) return null;
  try { return JSON.parse(rows[0].value) as PersistedState; } catch { return null; }
}

async function writeState(db: Database, state: PersistedState): Promise<void> {
  await db
    .insert(platformSettings)
    .values({ key: STATE_KEY, value: JSON.stringify(state) })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value: JSON.stringify(state) } });
}

interface NodeFact {
  readonly name: string;
  readonly commitPct: number;
  readonly capacityBytes: number;
  readonly scheduledBytes: number;
  readonly freeBytes: number;
}

export interface ClusterCapacitySnapshot {
  readonly nodes: ReadonlyArray<NodeFact>;
  readonly clusterCommitPct: number;
  readonly clusterCapacityBytes: number;
  readonly clusterScheduledBytes: number;
  readonly clusterFreeBytes: number;
}

/** Public — also used by the storage-policy advisor's drift check. */
export async function readClusterCapacity(k8s: K8sClients): Promise<ClusterCapacitySnapshot> {
  const lhResp = await k8s.custom.listNamespacedCustomObject({
    group: 'longhorn.io', version: 'v1beta2',
    namespace: 'longhorn-system', plural: 'nodes',
  } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0]) as { items?: LonghornNode[] };

  const nodes: NodeFact[] = [];
  let clusterCapacityBytes = 0;
  let clusterScheduledBytes = 0;
  for (const n of lhResp.items ?? []) {
    const name = n.metadata?.name;
    if (!name) continue;
    if (n.spec?.allowScheduling === false) continue;
    let capacityBytes = 0;
    let scheduledBytes = 0;
    for (const [diskKey, diskSpec] of Object.entries(n.spec?.disks ?? {})) {
      if (diskSpec.allowScheduling === false) continue;
      const stat = n.status?.diskStatus?.[diskKey] ?? {};
      const max = stat.storageMaximum ?? 0;
      const sched = stat.storageScheduled ?? 0;
      const reserved = diskSpec.storageReserved ?? 0;
      capacityBytes += Math.max(0, max - reserved);
      scheduledBytes += sched;
    }
    if (capacityBytes === 0) continue;
    const commitPct = Math.round((scheduledBytes / capacityBytes) * 1000) / 10;
    nodes.push({ name, commitPct, capacityBytes, scheduledBytes, freeBytes: Math.max(0, capacityBytes - scheduledBytes) });
    clusterCapacityBytes += capacityBytes;
    clusterScheduledBytes += scheduledBytes;
  }
  const clusterCommitPct = clusterCapacityBytes > 0
    ? Math.round((clusterScheduledBytes / clusterCapacityBytes) * 1000) / 10
    : 0;
  return {
    nodes,
    clusterCommitPct,
    clusterCapacityBytes,
    clusterScheduledBytes,
    clusterFreeBytes: Math.max(0, clusterCapacityBytes - clusterScheduledBytes),
  };
}

function fullestNode(snap: ClusterCapacitySnapshot): NodeFact | null {
  return snap.nodes.reduce<NodeFact | null>(
    (a, b) => (a === null || b.commitPct > a.commitPct ? b : a),
    null,
  );
}

/** Severity of a snapshot: the fullest node's, see the header. */
export function capacitySeverity(snap: ClusterCapacitySnapshot): Severity {
  return severityFor(fullestNode(snap)?.commitPct ?? 0);
}

/** Start the 5-min capacity reconciler. Caller passes the platform-api
 * `app.db` and a `K8sClients`. Returns a `stop()` for graceful shutdown. */
export function startCapacityReconciler(db: Database, k8s: K8sClients): { stop: () => void } {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  console.log('[capacity-reconciler] starting (5min cadence)');

  const tick = async () => {
    if (stopped) return;
    try {
      // One replica watches: the last severity is read, the alert sent, then
      // the state written — replicas ticking together both see the old
      // severity and both alert.
      await withSchedulerLease(db, 'storage-capacity-watch', TICK_MS * 1.5, async () => {
        const snap = await readClusterCapacity(k8s);
        const worst = fullestNode(snap);
        const newSeverity = capacitySeverity(snap);
        const prev = await readState(db);
        const prevSeverity: Severity = prev?.severity ?? 'normal';
        const now = new Date();
        const lastNotifiedAt = prev?.lastNotifiedAt ? new Date(prev.lastNotifiedAt) : null;
        const sinceLastMs = lastNotifiedAt ? now.getTime() - lastNotifiedAt.getTime() : Infinity;
        const dailyThrottleMs = 24 * 60 * 60 * 1000;

        const shouldNotify =
          // Severity transition (up OR down) always emits.
          newSeverity !== prevSeverity
          // Same critical level — emit at most once per 24 h.
          || (newSeverity === 'critical' && sinceLastMs >= dailyThrottleMs)
          || (newSeverity === 'warning' && sinceLastMs >= dailyThrottleMs);

        if (shouldNotify) {
          await fanoutNotification(db, snap, newSeverity);
        }

        await writeState(db, {
          severity: newSeverity,
          clusterCommitPct: snap.clusterCommitPct,
          worstNode: worst?.name ?? null,
          worstNodePct: worst?.commitPct ?? 0,
          lastNotifiedAt: shouldNotify ? now.toISOString() : (prev?.lastNotifiedAt ?? now.toISOString()),
        });
      });
    } catch (err) {
      console.error('[capacity-reconciler] tick failed:', (err as Error).message);
    }
    if (!stopped) timer = setTimeout(tick, TICK_MS);
  };

  timer = setTimeout(tick, INITIAL_DELAY_MS);
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}

const RECOMMENDED_ACTION: Record<Severity, string> = {
  critical: 'Longhorn is about to refuse new replicas and volume growth on that node. Free space there '
    + '(unused tenants, orphaned volumes, old snapshots), move a tenant’s storage to a node with room, '
    + 'or add a server node.',
  warning: 'At 100% Longhorn refuses new replicas and volume growth on that node, so storage resizes and '
    + 'Apply HA scale-up there start failing. Plan to free space, move a tenant’s storage to a node with '
    + 'room, or add capacity.',
  normal: 'No action required.',
};

function gib(bytes: number): string {
  return (bytes / 2 ** 30).toFixed(1);
}

/**
 * The notification variables for one snapshot. `nodeName`/`nodePct` lead the
 * subject because the fullest node is what set the severity; `clusterPct`
 * follows as context. `worstNode` is no longer used by the stock templates and
 * stays for operator-edited copies that still reference it.
 */
export function buildCapacityPayload(
  snap: ClusterCapacitySnapshot,
  severity: Severity,
  occurredAt: string,
): AdminClusterCapacityPayload {
  const node = fullestNode(snap);
  const lines: string[] = [];
  if (node) {
    lines.push(`${node.name} is ${node.commitPct}% committed (${gib(node.scheduledBytes)} of ${gib(node.capacityBytes)} GiB), the fullest node.`);
  }
  lines.push(`Cluster ${snap.clusterCommitPct}% committed (${gib(snap.clusterScheduledBytes)} of ${gib(snap.clusterCapacityBytes)} GiB).`);
  return {
    level: severity,
    nodeName: node?.name ?? 'no schedulable node',
    nodePct: String(node?.commitPct ?? 0),
    clusterPct: String(snap.clusterCommitPct),
    clusterDetail: lines.join(' '),
    worstNode: node ? `${node.name} at ${node.commitPct}%` : 'none',
    recommendedAction: RECOMMENDED_ACTION[severity],
    occurredAt,
  };
}

async function fanoutNotification(
  db: Database,
  snap: ClusterCapacitySnapshot,
  severity: Severity,
): Promise<void> {
  const now = new Date().toISOString();
  const payload = buildCapacityPayload(snap, severity, now);
  // Dispatched, not inserted. This used to write straight into the
  // `notifications` table, which reaches no template, no email, no push, no
  // preference gate and no delivery audit — and `category_id` is nullable, so
  // the row could not even be listed in the admin Sources screen. The 80%
  // warning and the 95% critical were in-app only, forever: an operator found
  // out the cluster was nearly full by happening to open a browser tab.
  const { notifyAdminClusterCapacity } = await import('../notifications/events.js');
  await notifyAdminClusterCapacity(db, payload, `cluster-capacity:${severity}:${now.slice(0, 13)}`);
  console.log(`[capacity-reconciler] ${severity}: cluster=${payload.clusterPct}% fullest=${payload.worstNode} — dispatched to admins`);
}

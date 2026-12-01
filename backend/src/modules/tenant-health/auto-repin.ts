/**
 * Automatic re-pin for HA-tier tenants stranded on a downed node.
 *
 * An HA-tier tenant's Longhorn volume has a replica on a second node, so its
 * data survives the loss. But if an operator explicitly pinned that tenant
 * (`tenants.node_name`), the pin outlives the node: workloads stay
 * unschedulable and the tenant is down even though a complete copy of its
 * data is sitting on a healthy node. Clearing the pin lets the scheduler and
 * Longhorn place it, and the tenant comes back without anyone waking up.
 *
 * LOCAL-TIER TENANTS ARE NEVER TOUCHED. Their volume has exactly one replica
 * and it is on the dead node — clearing the pin would not recover anything
 * and would discard the locality guarantee the tier exists to provide. Those
 * stay a deliberate operator decision (wait for the node, or restore from a
 * bundle), surfaced through the degraded-tenant modal.
 *
 * "Downed" means NotReady for AUTO_REPIN_MIN_DOWN_MS, not merely NotReady. The
 * move restarts every workload of the tenant, force-deletes its pods on the
 * node and gives up the placement the operator chose; on a node that is in
 * fact alive all of it is for nothing, and the force-delete is only safe
 * because the node is taken to be gone (NODE_OUTAGE_RESILIENCE.md §8.5).
 * Production: a 57 s provider network cut left a node NotReady for about 20 s.
 * The tick that landed inside it moved an HA tenant off the node five seconds
 * before it was Ready again, and the tenant's eight apps were down for up to
 * 88 s over a cut that would otherwise have cost them nothing.
 *
 * Kill switch: `AUTO_REPIN_HA_TENANTS=disable`, following the lifecycle-hook
 * precedent — for an outage where the operator wants nothing moving. The wait:
 * `AUTO_REPIN_MIN_DOWN_SECONDS` (whole seconds, 0-3600; default 300).
 */
import crypto from 'node:crypto';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { auditLogs } from '../../db/schema.js';
import { notifyAdminTenantAutoRepinned } from '../notifications/events.js';
import {
  makeLonghornHostTagEnsurer,
  repinTenantPlacement,
  buildDrainImpact,
} from '../nodes/service.js';
import type { NodeFact, ReplicaFact, TenantFact, VolumeFact } from './service.js';

export interface RepinCandidate {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly namespace: string;
  /** The dead node the pin points at. */
  readonly strandedOn: string;
  /** When that node went NotReady: its Ready condition's lastTransitionTime, ISO. */
  readonly downSince: string;
  /** How long it had been NotReady when the candidate was selected. */
  readonly downForMs: number;
  /** Live nodes that hold a complete copy of this tenant's data. */
  readonly liveReplicaNodes: readonly string[];
}

/** An HA tenant on a down node that cannot move: a volume has no complete copy on a live node. */
export interface BlockedRepin {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly strandedOn: string;
  /** The volumes without one. */
  readonly volumes: readonly string[];
}

/**
 * What the tick acts on now, what passes every gate but the wait, and what
 * the copy gate refuses — so a stranded HA tenant is never silent.
 */
export interface AutoRepinSelection {
  readonly due: RepinCandidate[];
  readonly waiting: RepinCandidate[];
  readonly blocked: BlockedRepin[];
}

/** Lifecycle states where moving a tenant's placement would be wrong. */
const NON_SERVING: ReadonlySet<string> = new Set([
  'suspended', 'archived', 'deleted', 'deleting', 'pending',
]);

/**
 * How long a node must have been NotReady before its HA tenants are moved:
 * the mail failover's default threshold (mailFailoverThresholdSeconds), and
 * the time Kubernetes itself gives an unreachable node before it evicts the
 * node's pods. The production network cuts it is sized against left a node
 * NotReady for 4 s to 2 min 43 s; a reboot takes about as long.
 */
export const AUTO_REPIN_MIN_DOWN_MS = 5 * 60_000;

const MAX_MIN_DOWN_SECONDS = 3600;

/** `AUTO_REPIN_MIN_DOWN_SECONDS` as milliseconds, or null when absent or not whole seconds in 0-3600. Pure. */
export function parseMinDownSeconds(raw: string | undefined): number | null {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const seconds = Number(value);
  return seconds <= MAX_MIN_DOWN_SECONDS ? seconds * 1000 : null;
}

/** The wait in force: the env override when valid, else AUTO_REPIN_MIN_DOWN_MS. Pure. */
export function autoRepinMinDownMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseMinDownSeconds(env.AUTO_REPIN_MIN_DOWN_SECONDS) ?? AUTO_REPIN_MIN_DOWN_MS;
}

/**
 * Whether a replica is a complete copy the tenant can run from. Pure.
 *
 * Existing is not enough. A copy Longhorn is still building (`WO`), one its
 * engine dropped (`ERR`, or `spec.failedAt`) and one created but not yet filled
 * all sit on a live node without the data, and moving the tenant onto one of
 * them strands it like a local-tier tenant.
 *
 * The test is the replica's own record: `healthyAt` (it has been complete) and
 * no `failedAt` since. The engine's mode map only narrows it. That map is
 * written by the engine, whose node is the one that is down, so it cannot be
 * required: when the map is gone or unread a copy reads `none` or nothing,
 * and that is no evidence against it. Neither is a stopped process — every
 * replica of a detached volume is stopped (VolumeFact.attached).
 */
export function holdsCompleteCopy(replica: ReplicaFact): boolean {
  if (replica.failed || replica.rebuilding) return false;
  if (replica.engineMode === 'ERR' || replica.engineMode === 'WO') return false;
  return !!replica.healthyAt;
}

/**
 * Which tenants may be auto-re-pinned right now. Pure — unit tested.
 *
 * Every condition here is a safety gate, not a filter for tidiness:
 *
 *  1. tier must be `ha`            — local tier's only replica is on the dead node
 *  2. pin must point at a DOWN node — otherwise there is nothing to fix
 *  3. tenant must be serving        — don't resurrect a suspended tenant
 *  4. a COMPLETE copy must exist on a LIVE node (holdsCompleteCopy) — proven
 *     per-tenant, not inferred from the tier. A tenant whose tier was flipped
 *     to `ha` moments ago may not have finished building its second replica;
 *     moving it then would strand it exactly like a local-tier tenant.
 *  5. somewhere Ready must exist to move to
 *  6. the node must have been down for `minDownMs` — a tenant that passes
 *     1-5 sooner is returned as `waiting`, so the tick can say why it holds.
 *     A NotReady node with no readable transition time never comes due: how
 *     long it has been down cannot be shown.
 *
 * A tenant that passes 1-3 and 5 but fails 4 is returned as `blocked`.
 */
export function selectAutoRepinCandidates(
  input: {
    readonly tenants: ReadonlyArray<TenantFact>;
    readonly nodes: ReadonlyArray<NodeFact>;
    readonly volumes: ReadonlyArray<VolumeFact>;
    readonly replicas: ReadonlyArray<ReplicaFact>;
  },
  opts: { readonly now: Date; readonly minDownMs: number },
): AutoRepinSelection {
  const selection: AutoRepinSelection = { due: [], waiting: [], blocked: [] };
  const downSince = new Map(input.nodes.filter((n) => !n.ready).map((n) => [n.name, n.notReadySince]));
  const liveNodes = input.nodes.filter((n) => n.ready).map((n) => n.name);
  if (downSince.size === 0 || liveNodes.length === 0) return selection;

  const completeCopiesByVolume = new Map<string, string[]>();
  for (const r of input.replicas) {
    if (!r.nodeId || downSince.has(r.nodeId) || !holdsCompleteCopy(r)) continue;
    const list = completeCopiesByVolume.get(r.volumeName) ?? [];
    list.push(r.nodeId);
    completeCopiesByVolume.set(r.volumeName, list);
  }

  for (const t of input.tenants) {
    if (t.storageTier !== 'ha') continue;                    // (1)
    if (!t.pinnedNode || !downSince.has(t.pinnedNode)) continue; // (2)
    if (NON_SERVING.has(t.status)) continue;                 // (3)

    const nsVolumes = input.volumes.filter((v) => v.namespace === t.namespace);
    // (4) Prove a complete live copy per volume. A tenant with NO volumes is
    // still a valid candidate — it is pure compute and can move freely.
    const liveReplicaNodes = new Set<string>();
    const withoutCopy: string[] = [];
    for (const v of nsVolumes) {
      const live = completeCopiesByVolume.get(v.volumeName) ?? [];
      if (live.length === 0) withoutCopy.push(v.pvcName ?? v.volumeName);
      live.forEach((n) => liveReplicaNodes.add(n));
    }
    if (withoutCopy.length > 0) {
      selection.blocked.push({ tenantId: t.id, tenantName: t.name, strandedOn: t.pinnedNode, volumes: withoutCopy });
      continue;
    }

    // (6) The time gate is last, so `waiting` holds only tenants that move
    // when the wait is over.
    const since = downSince.get(t.pinnedNode) ?? null;
    const sinceMs = since ? Date.parse(since) : Number.NaN;
    const downForMs = Number.isFinite(sinceMs) ? Math.max(0, opts.now.getTime() - sinceMs) : 0;
    const candidate: RepinCandidate = {
      tenantId: t.id,
      tenantName: t.name,
      namespace: t.namespace,
      strandedOn: t.pinnedNode,
      downSince: since ?? '',
      downForMs,
      liveReplicaNodes: [...liveReplicaNodes].sort(),
    };
    const due = Number.isFinite(sinceMs) && downForMs >= opts.minDownMs;
    (due ? selection.due : selection.waiting).push(candidate);
  }
  return selection;
}

/**
 * The notice's dedupe key: one notice per outage. Pure.
 *
 * It was tenant + node, and the dispatcher dedupes a key for 30 days, so a
 * tenant moved off the same node twice in a month was reported once:
 * production moved one off a node 22 days after the first time, and nobody
 * was told. A failed re-pin retried on the next tick keeps the key, since the
 * node's NotReady time does not change.
 */
export function autoRepinDedupeKey(c: Pick<RepinCandidate, 'tenantId' | 'strandedOn' | 'downSince'>): string {
  const since = Date.parse(c.downSince);
  return `auto-repin:${c.tenantId}:${c.strandedOn}:${Number.isFinite(since) ? since : 'unknown'}`;
}

export interface HeldRepinLine {
  readonly level: 'info' | 'warn';
  readonly line: string;
}

/** The tick's log lines for the tenants it holds: one per waiting or blocked tenant. Pure. */
export function describeHeldRepins(selection: AutoRepinSelection, minDownMs: number): HeldRepinLine[] {
  const waiting = selection.waiting.map((w): HeldRepinLine => ({
    level: 'info',
    line: w.downSince
      ? `[auto-repin] tenant=${w.tenantId} (${w.tenantName}) pinned to ${w.strandedOn}, NotReady `
        + `${Math.round(w.downForMs / 1000)} s — re-pinned once it has been down ${Math.round(minDownMs / 1000)} s`
      : `[auto-repin] tenant=${w.tenantId} (${w.tenantName}) pinned to ${w.strandedOn}, NotReady since an `
        + 'unknown time — not re-pinned automatically',
  }));
  const blocked = selection.blocked.map((b): HeldRepinLine => ({
    level: 'warn',
    line: `[auto-repin] tenant=${b.tenantId} (${b.tenantName}) pinned to offline ${b.strandedOn} is not `
      + `re-pinned: no complete copy of ${b.volumes.join(', ')} on a live node`,
  }));
  return [...waiting, ...blocked];
}

export function autoRepinDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTO_REPIN_HA_TENANTS === 'disable';
}

/**
 * Clear the pins for every candidate, one at a time.
 *
 * Sequential on purpose: each re-pin issues several cluster patches, and a
 * fan-out during an outage is exactly when the API server is least able to
 * absorb it. Partial failure is tolerated — the next tick retries, because
 * the candidate set is recomputed from live state rather than remembered.
 */
export async function applyAutoRepin(
  db: Database,
  k8s: K8sClients,
  candidates: ReadonlyArray<RepinCandidate>,
  log: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void } = console,
): Promise<{ repinned: string[]; failed: Array<{ tenantId: string; error: string }> }> {
  const repinned: string[] = [];
  const failed: Array<{ tenantId: string; error: string }> = [];
  if (candidates.length === 0) return { repinned, failed };

  const ensureHostTag = makeLonghornHostTagEnsurer(k8s);

  for (const c of candidates) {
    try {
      // Re-derive the tenant's live workloads + volumes from the cluster
      // rather than trusting the health snapshot: the snapshot exists to
      // decide WHETHER to act, not to describe what to patch.
      const impact = await buildDrainImpact(k8s, db, c.strandedOn);
      const pinned = impact.pinnedTenants.find((p) => p.tenantId === c.tenantId);
      if (!pinned) {
        log.info(`[auto-repin] tenant=${c.tenantId} no longer pinned to ${c.strandedOn} — skipping`);
        continue;
      }

      // target '' = clear the pin, letting the scheduler and Longhorn place
      // freely. We deliberately do NOT pick a specific node: dataLocality
      // best-effort will drift the volume toward wherever the pod lands. The
      // tier goes along so the re-pin knows this is an HA tenant — "Auto" holds
      // a Local-tier tenant's pods to one node, never an HA one's.
      const counts = await repinTenantPlacement(
        k8s, db,
        {
          tenantId: c.tenantId,
          namespace: pinned.namespace,
          workloads: pinned.workloads,
          pvcs: pinned.pvcs,
          storageTier: pinned.storageTier,
        },
        '',
        c.strandedOn,
        ensureHostTag,
      );

      if (counts.tenants === 0) {
        failed.push({ tenantId: c.tenantId, error: 'repin reported no tenant updated' });
        continue;
      }

      repinned.push(c.tenantId);
      log.info(
        `[auto-repin] tenant=${c.tenantId} (${c.tenantName}) unpinned from offline ${c.strandedOn} `
        + `(NotReady ${Math.round(c.downForMs / 1000)} s) — `
        + `${counts.workloads} workload(s), ${counts.pvcs} volume(s), `
        + `${counts.evictedPods} stranded pod(s) evicted; `
        + `live replicas on ${c.liveReplicaNodes.join(', ') || 'n/a'}`,
      );

      await db.insert(auditLogs).values({
        id: crypto.randomUUID(),
        actorId: 'system',
        actorType: 'system',
        actionType: 'tenant.auto_repin',
        resourceType: 'tenant',
        resourceId: c.tenantId,
        changes: {
          reason: 'HA-tier tenant was pinned to a NotReady node',
          strandedOn: c.strandedOn,
          downSince: c.downSince,
          downForSeconds: Math.round(c.downForMs / 1000),
          liveReplicaNodes: c.liveReplicaNodes,
          workloadsPatched: counts.workloads,
          volumesPatched: counts.pvcs,
          strandedPodsEvicted: counts.evictedPods,
        } as unknown as Record<string, unknown>,
      }).catch((err) => log.warn('[auto-repin] audit insert failed:', (err as Error).message));

      await notifyAdminTenantAutoRepinned(db, {
        tenantName: c.tenantName,
        strandedOn: c.strandedOn,
      }, autoRepinDedupeKey(c))
        .catch(() => { /* best-effort; never fail the recovery on a notification */ });
    } catch (err) {
      failed.push({ tenantId: c.tenantId, error: (err as Error).message ?? 'repin failed' });
      log.warn(`[auto-repin] tenant=${c.tenantId} failed:`, (err as Error).message);
    }
  }

  return { repinned, failed };
}

export const AUTO_REPIN_AUDIT_ACTION = 'tenant.auto_repin';

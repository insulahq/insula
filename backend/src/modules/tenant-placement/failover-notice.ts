/**
 * Which recorded storage failovers are worth a notification. Pure.
 *
 * Every salvage is recorded (the tenant's Placement card lists them); this
 * decides only what is ANNOUNCED. Two kinds are not:
 *
 *  1. A salvage that touches a server in its outage window — down, or back for
 *     less than NODE_RECOVERY_SETTLE_MS. It is the outage's own consequence:
 *     the HA move off a dead server salvages the volume it takes along, and a
 *     server that comes back salvages its single-copy volumes on the way up.
 *     The operator has already been told the server is down, which tenants it
 *     took down, and (separately) when they are running again. Production, a
 *     server outage: one salvage notice for the tenant the auto-repin moved,
 *     then two more listing the same four volumes a minute apart as the server
 *     returned ("was on <node>, now on <node>").
 *
 *  2. A volume whose salvage was ANNOUNCED within FAILOVER_REPEAT_QUIET_MS
 *     before. Longhorn can salvage a volume twice in a row (the same four
 *     volumes, a minute apart, above); the second notice repeats the first.
 *     Only an announced salvage counts: one held for an outage, or held as a
 *     repeat itself, was never news, so it can neither hide the next real one
 *     nor start a chain that hides a volume salvaging every 50 minutes.
 *
 * Unknown readiness (no live node read) holds nothing: a monitor that cannot
 * see errs towards telling.
 */
import { NODE_RECOVERY_SETTLE_MS } from '../node-health/outage-hold.js';
import type { NodeFact } from '../tenant-health/service.js';
import type { StoredFailover } from './store.js';

/** A volume salvaged again within this long of its previous salvage is not announced again. */
export const FAILOVER_REPEAT_QUIET_MS = 60 * 60_000;

/** The servers in their outage window at `now`: not Ready, or Ready for less than the settle time. */
export function nodesInOutage(
  nodes: readonly Pick<NodeFact, 'name' | 'ready' | 'readySince'>[],
  now: Date,
  recoverySettleMs: number = NODE_RECOVERY_SETTLE_MS,
): ReadonlySet<string> {
  const held = new Set<string>();
  for (const n of nodes) {
    if (!n.ready) {
      held.add(n.name);
      continue;
    }
    const since = n.readySince ? new Date(n.readySince).getTime() : Number.NaN;
    if (Number.isFinite(since) && now.getTime() - since < recoverySettleMs) held.add(n.name);
  }
  return held;
}

/** An earlier ANNOUNCED salvage of a volume, as the store has it. */
export interface EarlierSalvage {
  readonly volumeName: string;
  readonly remountRequestedAt: Date;
}

export interface FailoverVerdict<F> {
  readonly announce: F[];
  /** Held: the salvage touched a server in its outage window (named). */
  readonly duringOutage: Array<{ readonly failover: F; readonly node: string }>;
  /** Held: the same volume was salvaged shortly before. */
  readonly repeats: F[];
}

/** The servers a salvage involves: where the tenant ran before and after it, and its primary node. */
function involvedNodes(f: Pick<StoredFailover, 'nodesBefore' | 'nodesAfter'> & { readonly primaryNode?: string | null }): string[] {
  return [...f.nodesBefore, ...f.nodesAfter, ...(f.primaryNode ? [f.primaryNode] : [])];
}

export function selectFailoversToAnnounce<F extends Pick<StoredFailover, 'id' | 'volumeName' | 'remountRequestedAt' | 'nodesBefore' | 'nodesAfter'> & { readonly primaryNode?: string | null }>(
  fresh: readonly F[],
  opts: {
    readonly outageNodes: ReadonlySet<string>;
    /** Announced salvages recorded before this tick's, for the same volumes. */
    readonly earlier: readonly EarlierSalvage[];
    readonly quietMs?: number;
  },
): FailoverVerdict<F> {
  const quietMs = opts.quietMs ?? FAILOVER_REPEAT_QUIET_MS;
  const announce: F[] = [];
  const duringOutage: Array<{ failover: F; node: string }> = [];
  const repeats: F[] = [];
  // Oldest first, so a salvage is judged against the ones this same tick
  // announces before it.
  const announced: EarlierSalvage[] = [...opts.earlier];
  const byTime = [...fresh].sort((a, b) => a.remountRequestedAt.getTime() - b.remountRequestedAt.getTime());
  for (const f of byTime) {
    const node = involvedNodes(f).find((n) => opts.outageNodes.has(n));
    if (node) {
      duringOutage.push({ failover: f, node });
      continue;
    }
    const at = f.remountRequestedAt.getTime();
    const repeated = announced.some((e) => e.volumeName === f.volumeName
      && e.remountRequestedAt.getTime() < at
      && at - e.remountRequestedAt.getTime() <= quietMs);
    if (repeated) {
      repeats.push(f);
    } else {
      announce.push(f);
      announced.push(f);
    }
  }
  return { announce, duringOutage, repeats };
}

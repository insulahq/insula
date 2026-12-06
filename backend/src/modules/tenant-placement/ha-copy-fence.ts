/**
 * HA-tier copies stay on servers that take all tenants.
 *
 * "Pinned tenants only" kept PODS off a server (a PreferNoSchedule taint,
 * nodes/tenant-hosting.ts) and told Longhorn nothing, so Longhorn placed an
 * HA-tier volume's copies on any node. Production: an HA tenant's 200 GiB
 * volume kept a copy on a server set to pinned tenants only, which put that
 * server at 80% committed for a tenant that did not run there.
 *
 * So, every placement tick:
 *  1. every Longhorn node carries the tag HA_COPIES_TAG unless its server
 *     takes pinned tenants only (the `tenant-placement=pinned` label: a
 *     drained pinned-only server stays without it);
 *  2. every live HA-tier tenant volume selects that tag, and no host tag (one
 *     host tag would fence all its copies onto one node, volume-pin.ts), so
 *     Longhorn builds its copies only there; any other volume loses the tag;
 *  3. a copy already on a pinned-only server is moved, one volume at a time
 *     in the cluster (each move is a full copy between servers): the volume
 *     is asked for one copy more, Longhorn builds it on a tagged node, and
 *     once the volume is healthy at that count the copy on the pinned-only
 *     server is deleted and the count put back. The tenant keeps its full
 *     number of complete copies throughout.
 *
 * Longhorn never moves a copy for a changed selector (it evicts only on a
 * node or disk eviction or a cordon: node_controller.go shouldEvictReplica),
 * and lowering the count deletes a copy of its own choosing, so the copy to
 * go is deleted by name.
 *
 * The rule needs servers to hold the copies: with fewer than HA_COPY_COUNT
 * tagged nodes ready in Longhorn, HA volumes do not select the tag (a copy on
 * a pinned-only server beats a volume left with one copy), and get it back
 * once enough are ready.
 *
 * Every write of the copy count is conditional on the volume being unchanged
 * since it was read (its resourceVersion): a tier change, restore or resize
 * that sets the count meanwhile wins, and the move is dropped next tick.
 *
 * A move's state lives on the Longhorn volume (MOVE_ANNOTATION), so an API
 * restart or another replica taking over the placement lease carries on.
 * Only an attached volume of a tenant with no storage operation running is
 * moved: Longhorn rebuilds a detached volume's copies only with
 * offline-replica-rebuilding on (off by default), and a resize, restore or
 * archive must find the volume at its own count. A move that loses either
 * condition, or runs past MOVE_MAX_MS, gives up: the count goes back and the
 * volume is tried again after MOVE_RETRY_AFTER_MS.
 */
import { eq, isNotNull } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { tenants } from '../../db/schema.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';
import { TENANT_PLACEMENT_LABEL, TENANT_PLACEMENT_PINNED } from '../nodes/tenant-hosting.js';
import { ApiError } from '../../shared/errors.js';
import { LH, lhList } from './relocate.js';
import { HOST_TAG_PREFIX } from './volume-pin.js';
import {
  diskRefusal, nodeDisks, readSetting, type DiskCapacity, type LhNodeRaw, type SchedulingSettings, type VolumeNeed,
} from './target-capacity.js';

/** The Longhorn node tag of a server that may hold HA-tier copies. */
export const HA_COPIES_TAG = 'tenant-ha';
/** Copies of an HA-tier volume (storage-placement-service HA_REPLICAS), each on its own server. */
export const HA_COPY_COUNT = 2;
/** On a Longhorn volume while one of its copies is being moved: a JSON MoveState. */
export const MOVE_ANNOTATION = 'insula.host/ha-copy-move';
/** When the last move of the volume gave up (ISO). */
export const MOVE_GAVE_UP_ANNOTATION = 'insula.host/ha-copy-move-gave-up-at';
/** A copy not complete by then is given up on; the volume keeps its copies where they were. */
export const MOVE_MAX_MS = 6 * 60 * 60_000;
export const MOVE_RETRY_AFTER_MS = 24 * 60 * 60_000;

export interface MoveState {
  /** The pinned-only server the copy is leaving. */
  readonly from: string;
  /** The Longhorn replica to delete once the new copy is complete. */
  readonly replica: string;
  /** The copy count to put back. */
  readonly base: number;
  readonly startedAt: string;
}

export interface FenceNode {
  readonly name: string;
  /** The server takes pinned tenants only. */
  readonly pinnedOnly: boolean;
}

export interface FenceVolume {
  readonly name: string;
  readonly namespace: string | null;
  /** Still referenced by a live PVC: not a leftover. */
  readonly live: boolean;
  readonly replicas: number;
  readonly nodeSelector: readonly string[];
  readonly diskSelector: readonly string[];
  readonly attached: boolean;
  readonly robustness: string | null;
  readonly size: number;
  readonly actualSize: number;
  readonly move: MoveState | null;
  readonly gaveUpAt: Date | null;
  /** For conditional writes; null when the read carried none. */
  readonly resourceVersion: string | null;
}

export interface FenceReplica {
  readonly name: string;
  readonly volumeName: string;
  readonly nodeId: string | null;
  readonly running: boolean;
  readonly failed: boolean;
  /** Rebuilt and in sync (Longhorn's spec.healthyAt): a copy that is still rebuilding also runs. */
  readonly healthy: boolean;
}

export interface FenceTenant {
  readonly name: string;
  readonly tier: 'local' | 'ha';
  /** No storage operation (resize, restore, archive, …) in progress. */
  readonly idle: boolean;
}

export interface TagChange { readonly name: string; readonly tags: readonly string[] }
export interface SelectorChange { readonly volumeName: string; readonly nodeSelector: readonly string[] }

export type SkipReason = 'detached' | 'busy' | 'not-healthy' | 'backoff' | 'no-room' | 'capacity-unknown';

export type MoveAction =
  | { readonly kind: 'start'; readonly volume: string; readonly tenant: string; readonly state: MoveState; readonly targets: readonly string[] }
  /** The new copy is complete: delete the old one, put the count back. */
  | { readonly kind: 'finish'; readonly volume: string; readonly tenant: string; readonly state: MoveState }
  /** The old copy is gone already: put the count back. */
  | { readonly kind: 'settle'; readonly volume: string; readonly tenant: string; readonly state: MoveState }
  /** Something else set the count: forget the move, touch nothing else. */
  | { readonly kind: 'abandon'; readonly volume: string; readonly tenant: string; readonly reason: string }
  | { readonly kind: 'give-up'; readonly volume: string; readonly tenant: string; readonly state: MoveState; readonly reason: string }
  | { readonly kind: 'wait'; readonly volume: string; readonly tenant: string; readonly state: MoveState };

export interface MovePlan {
  readonly actions: readonly MoveAction[];
  /** HA volumes with a copy on a pinned-only server that were not started, and why. */
  readonly skipped: ReadonlyArray<{ readonly volume: string; readonly tenant: string; readonly reason: SkipReason }>;
}

/** The tag each Longhorn node should carry, where it differs from what it carries. Pure. */
export function nodeTagChanges(
  kubeNodes: readonly FenceNode[],
  lhNodes: ReadonlyArray<{ readonly name: string; readonly tags: readonly string[] }>,
): TagChange[] {
  const pinned = new Map(kubeNodes.map((n) => [n.name, n.pinnedOnly]));
  const out: TagChange[] = [];
  for (const n of lhNodes) {
    const pinnedOnly = pinned.get(n.name);
    // A Longhorn node without its Kubernetes node is left as it is.
    if (pinnedOnly === undefined) continue;
    const has = n.tags.includes(HA_COPIES_TAG);
    if (has === !pinnedOnly) continue;
    out.push({ name: n.name, tags: pinnedOnly ? n.tags.filter((t) => t !== HA_COPIES_TAG) : [...n.tags, HA_COPIES_TAG] });
  }
  return out;
}

/**
 * An HA volume's selector: the tag, and no `node-*` host tag — the platform's
 * pins, and any tag of that shape set by hand, as volumesToRelease reads them:
 * one host tag would fence every copy onto one node. Pure.
 */
export function fencedSelector(current: readonly string[]): string[] {
  return [...unfencedSelector(current), HA_COPIES_TAG];
}

/** An HA volume's selector while too few servers can hold the copies: no host tag, no HA tag. Pure. */
export function unfencedSelector(current: readonly string[]): string[] {
  return current.filter((t) => t !== HA_COPIES_TAG && !t.startsWith(HOST_TAG_PREFIX));
}

/**
 * Longhorn nodes that can hold an HA-tier copy now: tagged, and ready to take
 * a replica (node and a disk ready and schedulable). Pure.
 */
export function haCopyNodes(lhNodes: readonly LhNodeRaw[]): string[] {
  return lhNodes
    .filter((n) => n.metadata?.name && (n.spec?.tags ?? []).includes(HA_COPIES_TAG) && nodeDisks(n).state === 'ready')
    .map((n) => n.metadata!.name as string)
    .sort();
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((t) => b.includes(t));
}

/** A live volume of an HA-tier tenant holding more than one copy. Pure. */
export function isHaCopyVolume(v: FenceVolume, byNamespace: ReadonlyMap<string, FenceTenant>): boolean {
  const t = v.namespace ? byNamespace.get(v.namespace) : undefined;
  return v.live && t?.tier === 'ha' && v.replicas >= 2;
}

/**
 * Tenant volumes whose selector is not what their tier calls for. Pure.
 * `fence` false: too few servers to hold HA copies — the HA tag comes off.
 */
export function selectorChanges(
  volumes: readonly FenceVolume[],
  byNamespace: ReadonlyMap<string, FenceTenant>,
  fence = true,
): SelectorChange[] {
  const out: SelectorChange[] = [];
  for (const v of volumes) {
    if (!v.namespace || !byNamespace.has(v.namespace)) continue;
    const want = !isHaCopyVolume(v, byNamespace) ? v.nodeSelector.filter((t) => t !== HA_COPIES_TAG)
      : fence ? fencedSelector(v.nodeSelector) : unfencedSelector(v.nodeSelector);
    if (!sameTags(want, v.nodeSelector)) out.push({ volumeName: v.name, nodeSelector: want });
  }
  return out;
}

/** Tagged servers with no copy of `v` on which Longhorn would schedule one. Null when that cannot be judged. Pure. */
function nodesWithRoom(
  v: FenceVolume,
  replicas: readonly FenceReplica[],
  tagged: ReadonlySet<string>,
  capacity: CapacityFacts | null,
): string[] | null {
  if (!capacity) return null;
  const holding = new Set(replicas.filter((r) => r.volumeName === v.name && !r.failed && r.nodeId).map((r) => r.nodeId as string));
  const need: VolumeNeed = { volumeName: v.name, size: v.size, actualSize: v.actualSize };
  const out: string[] = [];
  for (const node of [...tagged].sort()) {
    if (holding.has(node)) continue;
    const disks = capacity.disks.get(node);
    if (!disks) continue;
    const usable = disks.filter((d) => v.diskSelector.every((t) => (d.tags ?? []).includes(t)));
    if (usable.some((d) => diskRefusal(need, d, capacity.settings) === null)) out.push(node);
  }
  return out;
}

export interface CapacityFacts {
  readonly settings: SchedulingSettings;
  /** Ready, schedulable disks per Longhorn node. */
  readonly disks: ReadonlyMap<string, readonly DiskCapacity[]>;
}

function readyDisks(node: LhNodeRaw): readonly DiskCapacity[] {
  const d = nodeDisks(node);
  return d.state === 'ready' ? d.disks : [];
}

/**
 * The old copy can go: the volume is healthy and what stays — every other
 * copy, complete and running — is at least `base` copies, each on its own
 * server that takes all tenants. 'beside' when the count is met but two
 * copies share a server (Longhorn's soft anti-affinity). Pure.
 */
export function oldCopyMayGo(
  v: FenceVolume,
  m: MoveState,
  replicas: readonly FenceReplica[],
  pinnedOnly: ReadonlySet<string>,
): 'yes' | 'not-yet' | 'beside' {
  const staying = replicas.filter((r) => r.volumeName === v.name && r.name !== m.replica && r.running && r.healthy && !r.failed && r.nodeId);
  if (v.robustness !== 'healthy' || staying.length < m.base) return 'not-yet';
  const servers = new Set(staying.map((r) => r.nodeId as string));
  return servers.size >= m.base && [...servers].every((n) => !pinnedOnly.has(n)) ? 'yes' : 'beside';
}

function evaluateMove(
  v: FenceVolume,
  m: MoveState,
  replicas: readonly FenceReplica[],
  tenant: FenceTenant | undefined,
  pinnedOnly: ReadonlySet<string>,
  now: Date,
): MoveAction {
  const name = tenant?.name ?? v.namespace ?? v.name;
  const abandon = (reason: string): MoveAction => ({ kind: 'abandon', volume: v.name, tenant: name, reason });
  if (v.replicas !== m.base + 1) return abandon(`its copy count was set to ${v.replicas} meanwhile`);
  // Whatever set the tier or removed the claim owns the count now.
  if (!tenant || tenant.tier !== 'ha' || !v.live) return abandon('it is no longer an HA-tier tenant volume');
  if (!replicas.some((r) => r.name === m.replica)) return { kind: 'settle', volume: v.name, tenant: name, state: m };
  const giveUp = (reason: string): MoveAction => ({ kind: 'give-up', volume: v.name, tenant: name, state: m, reason });
  if (!pinnedOnly.has(m.from)) return giveUp(`${m.from} takes all tenants again, so the copy may stay`);
  if (!v.attached) return giveUp('the volume was detached, and Longhorn builds no copy of a detached volume');
  if (!tenant.idle) return giveUp('a storage operation started on the tenant');
  // Longhorn's soft anti-affinity can put the new copy beside another;
  // deleting then would leave one server with two.
  const verdict = oldCopyMayGo(v, m, replicas, pinnedOnly);
  if (verdict === 'yes') return { kind: 'finish', volume: v.name, tenant: name, state: m };
  if (verdict === 'beside') return giveUp('Longhorn built the new copy on a server that already holds one');
  const started = Date.parse(m.startedAt);
  if (!Number.isFinite(started) || now.getTime() - started > MOVE_MAX_MS) return giveUp('the new copy was not complete in time');
  return { kind: 'wait', volume: v.name, tenant: name, state: m };
}

/**
 * What to do about copies on pinned-only servers this tick. Pure.
 * A move in progress is carried on; otherwise at most one is started.
 */
export function planMoves(input: {
  readonly volumes: readonly FenceVolume[];
  readonly replicas: readonly FenceReplica[];
  readonly byNamespace: ReadonlyMap<string, FenceTenant>;
  readonly kubeNodes: readonly FenceNode[];
  readonly capacity: CapacityFacts | null;
  readonly now: Date;
}): MovePlan {
  const { volumes, replicas, byNamespace, now } = input;
  const tenantOf = (v: FenceVolume) => (v.namespace ? byNamespace.get(v.namespace) : undefined);
  const pinnedOnly = new Set(input.kubeNodes.filter((n) => n.pinnedOnly).map((n) => n.name));
  const inProgress = volumes.filter((v) => v.move !== null);
  if (inProgress.length > 0) {
    return { actions: inProgress.map((v) => evaluateMove(v, v.move as MoveState, replicas, tenantOf(v), pinnedOnly, now)), skipped: [] };
  }

  const tagged = new Set(input.kubeNodes.filter((n) => !n.pinnedOnly).map((n) => n.name));
  const skipped: Array<{ volume: string; tenant: string; reason: SkipReason }> = [];
  for (const v of [...volumes].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!isHaCopyVolume(v, byNamespace) || !v.nodeSelector.includes(HA_COPIES_TAG)) continue;
    const misplaced = replicas.find((r) => r.volumeName === v.name && !r.failed && r.nodeId && pinnedOnly.has(r.nodeId));
    if (!misplaced) continue;
    const tenant = tenantOf(v) as FenceTenant;
    const skip = (reason: SkipReason) => skipped.push({ volume: v.name, tenant: tenant.name, reason });
    if (v.gaveUpAt && now.getTime() - v.gaveUpAt.getTime() < MOVE_RETRY_AFTER_MS) { skip('backoff'); continue; }
    if (!v.attached) { skip('detached'); continue; }
    if (!tenant.idle) { skip('busy'); continue; }
    if (v.robustness !== 'healthy') { skip('not-healthy'); continue; }
    const targets = nodesWithRoom(v, replicas, tagged, input.capacity);
    if (targets === null) { skip('capacity-unknown'); continue; }
    if (targets.length === 0) { skip('no-room'); continue; }
    const state: MoveState = { from: misplaced.nodeId as string, replica: misplaced.name, base: v.replicas, startedAt: now.toISOString() };
    return { actions: [{ kind: 'start', volume: v.name, tenant: tenant.name, state, targets }], skipped };
  }
  return { actions: [], skipped };
}

// ── cluster I/O ──────────────────────────────────────────────────────────────

interface LhVolumeRaw {
  readonly metadata?: { readonly name?: string; readonly annotations?: Record<string, string>; readonly resourceVersion?: string };
  readonly spec?: {
    readonly numberOfReplicas?: number;
    readonly nodeSelector?: readonly string[] | null;
    readonly diskSelector?: readonly string[] | null;
    readonly size?: string | number;
  };
  readonly status?: {
    readonly state?: string;
    readonly robustness?: string;
    readonly actualSize?: string | number;
    readonly kubernetesStatus?: { readonly namespace?: string; readonly lastPVCRefAt?: string };
  };
}
interface LhReplicaRaw {
  readonly metadata?: { readonly name?: string };
  readonly spec?: { readonly volumeName?: string; readonly nodeID?: string; readonly failedAt?: string; readonly healthyAt?: string };
  readonly status?: { readonly currentState?: string };
}

function parseMove(raw: string | undefined): MoveState | null {
  if (!raw) return null;
  try {
    const m = JSON.parse(raw) as Partial<MoveState>;
    if (typeof m.from === 'string' && typeof m.replica === 'string' && typeof m.base === 'number' && typeof m.startedAt === 'string') {
      return { from: m.from, replica: m.replica, base: m.base, startedAt: m.startedAt };
    }
  } catch { /* an unreadable state is no state */ }
  return null;
}

function toFenceReplicas(raw: readonly LhReplicaRaw[]): FenceReplica[] {
  return raw.filter((r) => r.metadata?.name && r.spec?.volumeName).map((r) => ({
    name: r.metadata!.name as string,
    volumeName: r.spec!.volumeName as string,
    nodeId: r.spec?.nodeID || null,
    running: r.status?.currentState === 'running',
    failed: Boolean(r.spec?.failedAt) || r.status?.currentState === 'error',
    healthy: Boolean(r.spec?.healthyAt) && !r.spec?.failedAt,
  }));
}

/** A move state written by hand or cut short still has to be finished: read what can be read. Exported for tests. */
export function toFenceVolume(raw: LhVolumeRaw): FenceVolume | null {
  const name = raw.metadata?.name;
  if (!name) return null;
  const ann = raw.metadata?.annotations ?? {};
  const gaveUp = ann[MOVE_GAVE_UP_ANNOTATION] ? new Date(ann[MOVE_GAVE_UP_ANNOTATION]) : null;
  return {
    name,
    namespace: raw.status?.kubernetesStatus?.namespace || null,
    live: !raw.status?.kubernetesStatus?.lastPVCRefAt,
    replicas: raw.spec?.numberOfReplicas ?? 0,
    nodeSelector: raw.spec?.nodeSelector ?? [],
    diskSelector: raw.spec?.diskSelector ?? [],
    attached: raw.status?.state === 'attached',
    robustness: raw.status?.robustness ?? null,
    size: Number(raw.spec?.size ?? 0) || 0,
    actualSize: Number(raw.status?.actualSize ?? 0) || 0,
    move: parseMove(ann[MOVE_ANNOTATION]),
    gaveUpAt: gaveUp && Number.isFinite(gaveUp.getTime()) ? gaveUp : null,
    resourceVersion: raw.metadata?.resourceVersion ?? null,
  };
}

function lhPatch(k8s: K8sClients, plural: string, name: string, body: unknown): Promise<unknown> {
  return (k8s.custom as unknown as {
    patchNamespacedCustomObject: (a: Record<string, unknown>, mw: typeof MERGE_PATCH) => Promise<unknown>;
  }).patchNamespacedCustomObject({ ...LH, plural, name, body }, MERGE_PATCH);
}

/** Put the HA tag on or off one Longhorn node, as its server's hosting says. Exported for the node edit. */
export async function syncNodeHaTag(k8s: K8sClients, nodeName: string, pinnedOnly: boolean): Promise<boolean> {
  const node = await k8s.custom.getNamespacedCustomObject(
    { ...LH, plural: 'nodes', name: nodeName } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0],
  ) as { spec?: { tags?: string[] } };
  const [change] = nodeTagChanges([{ name: nodeName, pinnedOnly }], [{ name: nodeName, tags: node.spec?.tags ?? [] }]);
  if (!change) return false;
  await lhPatch(k8s, 'nodes', nodeName, { spec: { tags: change.tags } });
  return true;
}

function isNotFound(err: unknown): boolean {
  const e = err as { code?: number; statusCode?: number; response?: { statusCode?: number } };
  return (e?.code ?? e?.statusCode ?? e?.response?.statusCode) === 404;
}

function isConflict(err: unknown): boolean {
  const e = err as { code?: number; statusCode?: number; response?: { statusCode?: number } };
  return (e?.code ?? e?.statusCode ?? e?.response?.statusCode) === 409;
}

const END_MOVE_TRIES = 3;

/**
 * The move is over: count back to `state.base`, state gone, from a fresh read
 * and only if nothing changed in between. Read fresh because Longhorn updates
 * the volume the moment a copy is deleted, and a count left one high for a
 * tick would have it build another full copy. Someone else's count (a tier
 * change meanwhile) is left alone: only the state is cleared.
 */
async function endMove(k8s: K8sClients, volume: string, state: MoveState, gaveUpAt: Date | null): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const raw = await k8s.custom.getNamespacedCustomObject(
      { ...LH, plural: 'volumes', name: volume } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0],
    ) as LhVolumeRaw;
    const v = toFenceVolume(raw);
    if (!v || v.move?.replica !== state.replica) return;
    const annotations = { [MOVE_ANNOTATION]: null, ...(gaveUpAt ? { [MOVE_GAVE_UP_ANNOTATION]: gaveUpAt.toISOString() } : {}) };
    const metadata = { annotations, resourceVersion: v.resourceVersion };
    try {
      await lhPatch(k8s, 'volumes', volume, v.replicas === state.base + 1
        ? { metadata, spec: { numberOfReplicas: state.base } }
        : { metadata });
      return;
    } catch (err) {
      if (!isConflict(err) || attempt >= END_MOVE_TRIES) throw err;
    }
  }
}

/**
 * The finish judged the copies from the read at the top of the pass, seconds
 * ago; a copy that failed since must not leave the volume one short. Read
 * them again right before the delete.
 */
async function stillMayGo(k8s: K8sClients, volume: string, state: MoveState, pinnedOnly: ReadonlySet<string>): Promise<boolean> {
  const [raw, reps] = await Promise.all([
    k8s.custom.getNamespacedCustomObject(
      { ...LH, plural: 'volumes', name: volume } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0],
    ) as Promise<LhVolumeRaw>,
    lhList<LhReplicaRaw>(k8s, 'replicas'),
  ]);
  const v = toFenceVolume(raw);
  return v !== null && v.move?.replica === state.replica && oldCopyMayGo(v, state, toFenceReplicas(reps.items ?? []), pinnedOnly) === 'yes';
}

async function applyMove(
  k8s: K8sClients, a: MoveAction, resourceVersion: string | null, pinnedOnly: ReadonlySet<string>, now: Date,
): Promise<'done' | 'deferred'> {
  switch (a.kind) {
    case 'start':
      // Conditional on the volume as read: a count set since (a tier change)
      // wins, and this start is retried next tick from a fresh read.
      await lhPatch(k8s, 'volumes', a.volume, {
        metadata: {
          annotations: { [MOVE_ANNOTATION]: JSON.stringify(a.state), [MOVE_GAVE_UP_ANNOTATION]: null },
          ...(resourceVersion ? { resourceVersion } : {}),
        },
        spec: { numberOfReplicas: a.state.base + 1 },
      });
      return 'done';
    case 'finish':
      if (!await stillMayGo(k8s, a.volume, a.state, pinnedOnly)) return 'deferred';
      // The named copy first: lowering the count first would let Longhorn
      // delete a copy of its own choosing, perhaps the new one.
      try {
        await k8s.custom.deleteNamespacedCustomObject(
          { ...LH, plural: 'replicas', name: a.state.replica } as unknown as Parameters<typeof k8s.custom.deleteNamespacedCustomObject>[0],
        );
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      await endMove(k8s, a.volume, a.state, null);
      return 'done';
    case 'settle':
      await endMove(k8s, a.volume, a.state, null);
      return 'done';
    case 'abandon':
      await lhPatch(k8s, 'volumes', a.volume, { metadata: { annotations: { [MOVE_ANNOTATION]: null } } });
      return 'done';
    case 'give-up':
      await endMove(k8s, a.volume, a.state, now);
      return 'done';
    case 'wait':
      return 'done';
  }
}

export interface FenceLog { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void }

/** The last skip reason logged per volume, so a skip is logged when it changes, not every minute. */
const lastSkip = new Map<string, SkipReason>();

const SKIP_TEXT: Record<SkipReason, string> = {
  detached: 'the volume is detached; it moves once the tenant runs again',
  busy: 'a storage operation is running on the tenant',
  'not-healthy': 'the volume is not healthy; it moves once it is',
  backoff: 'the last move gave up; it is tried again a day later',
  'no-room': 'no server that takes all tenants has room for another copy',
  'capacity-unknown': 'Longhorn\'s disks or scheduling settings could not be read',
};

function logAction(a: MoveAction, log: FenceLog): void {
  const who = `${a.volume} (${a.tenant})`;
  if (a.kind === 'start') {
    log.info(`[ha-copy-fence] moving the copy of ${who} off ${a.state.from}, which takes pinned tenants only; Longhorn builds `
      + `the new one on ${a.targets.join(' or ')}`);
  } else if (a.kind === 'finish') {
    log.info(`[ha-copy-fence] the new copy of ${who} is complete; deleted the one on ${a.state.from}`);
  } else if (a.kind === 'settle') {
    log.info(`[ha-copy-fence] the copy of ${who} on ${a.state.from} is gone; copy count back to ${a.state.base}`);
  } else if (a.kind === 'abandon') {
    log.warn(`[ha-copy-fence] stopped moving a copy of ${who}: ${a.reason}`);
  } else if (a.kind === 'give-up') {
    log.warn(`[ha-copy-fence] gave up moving the copy of ${who} off ${a.state.from}: ${a.reason}. Its copies stay where they `
      + 'were; it is tried again a day later');
  }
}

/** Each skip once per change of reason, not every minute. */
function logSkips(skipped: MovePlan['skipped'], log: FenceLog): void {
  const seen = new Set<string>();
  for (const s of skipped) {
    seen.add(s.volume);
    if (lastSkip.get(s.volume) === s.reason) continue;
    lastSkip.set(s.volume, s.reason);
    const line = `[ha-copy-fence] ${s.volume} (${s.tenant}) keeps a copy on a server that takes pinned tenants only: ${SKIP_TEXT[s.reason]}`;
    if (s.reason === 'no-room' || s.reason === 'capacity-unknown') log.warn(line); else log.info(line);
  }
  for (const v of [...lastSkip.keys()]) if (!seen.has(v)) lastSkip.delete(v);
}

/** What the last pass decided (for the grace period) and what was last logged. */
let lastFence: boolean | null = null;
let lastLoggedFence: boolean | null = null;
let shortSince: number | null = null;

/** A tagged server rebooting is NotReady for a minute or two: the rule holds that long before it is lifted. */
export const FENCE_GRACE_MS = 5 * 60_000;

/**
 * Whether HA volumes select the tag. Enough ready tagged nodes: yes. Too few:
 * no — but only once that has lasted FENCE_GRACE_MS since the rule last
 * held, so one server's reboot does not rewrite every HA volume twice.
 */
function decideFence(readyCount: number, wasFenced: boolean | null, now: Date): boolean {
  if (readyCount >= HA_COPY_COUNT) { shortSince = null; return true; }
  if (wasFenced !== true) return false;
  shortSince ??= now.getTime();
  return now.getTime() - shortSince < FENCE_GRACE_MS;
}

/** Test seam: forget what earlier passes decided. */
export function resetFenceMemory(): void {
  lastFence = null;
  lastLoggedFence = null;
  shortSince = null;
  lastSkip.clear();
}

function logFenceState(fence: boolean, ready: readonly string[], log: FenceLog): void {
  if (fence === lastLoggedFence) return;
  lastLoggedFence = fence;
  if (fence) log.info(`[ha-copy-fence] HA-tier copies are kept on ${ready.join(', ')}: the servers that take all tenants`);
  else {
    log.warn(`[ha-copy-fence] only ${ready.length === 0 ? 'no' : ready.join(', ')} server(s) that take all tenants are ready in Longhorn; `
      + `HA-tier copies need ${HA_COPY_COUNT}, so they may be built on any server until enough are`);
  }
}

/**
 * The servers besides `nodeName` that would still hold HA-tier copies if it
 * took pinned tenants only: ready in Longhorn and taking all tenants, by the
 * nodes' live labels. Null when no tenant is on the HA tier. Throws
 * LONGHORN_UNREADABLE when it cannot tell. For the node edit's guard.
 */
export async function haCopyServersBesides(db: Database, k8s: K8sClients, nodeName: string): Promise<string[] | null> {
  const [anyHa] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.storageTier, 'ha')).limit(1);
  if (!anyHa) return null;
  try {
    const [kube, lh] = await Promise.all([
      k8s.core.listNode() as Promise<{ items?: Array<{ metadata?: { name?: string; labels?: Record<string, string> } }> }>,
      lhList<LhNodeRaw>(k8s, 'nodes'),
    ]);
    const allTenants = new Set((kube.items ?? [])
      .filter((n) => n.metadata?.name && n.metadata.name !== nodeName && n.metadata.labels?.[TENANT_PLACEMENT_LABEL] !== TENANT_PLACEMENT_PINNED)
      .map((n) => n.metadata!.name as string));
    return (lh.items ?? [])
      .filter((n) => allTenants.has(n.metadata?.name ?? '') && nodeDisks(n).state === 'ready')
      .map((n) => n.metadata!.name as string)
      .sort();
  } catch (err) {
    throw new ApiError('LONGHORN_UNREADABLE',
      `Could not tell whether enough servers would be left for HA-tier data copies: Longhorn's nodes could not be read (${(err as Error).message}). Nothing was changed.`,
      503, { node_name: nodeName });
  }
}

export interface FenceResult {
  readonly nodesTagged: number;
  readonly selectorsSet: number;
  readonly moves: readonly MoveAction['kind'][];
}

async function readCapacity(k8s: K8sClients, lhNodes: readonly LhNodeRaw[]): Promise<CapacityFacts | null> {
  try {
    const [overProvisioningPct, minimalAvailablePct] = await Promise.all([
      readSetting(k8s, 'storage-over-provisioning-percentage'),
      readSetting(k8s, 'storage-minimal-available-percentage'),
    ]);
    const disks = new Map(lhNodes.filter((n) => n.metadata?.name).map((n) => [n.metadata!.name as string, readyDisks(n)]));
    return { settings: { overProvisioningPct, minimalAvailablePct }, disks };
  } catch {
    return null;
  }
}

/**
 * One pass: tags, selectors, then at most one move step. Throws on a failed
 * read (the caller logs it and the next tick tries again); a failed write is
 * logged and the rest of the pass goes on.
 */
export async function runHaCopyFence(deps: {
  readonly db: Database;
  readonly k8s: K8sClients;
  readonly now: Date;
  readonly log: FenceLog;
}): Promise<FenceResult> {
  const { db, k8s, now, log } = deps;
  const [kubeList, lhNodeList, volumeList, replicaList, tenantRows] = await Promise.all([
    k8s.core.listNode() as Promise<{ items?: Array<{ metadata?: { name?: string; labels?: Record<string, string> } }> }>,
    lhList<LhNodeRaw>(k8s, 'nodes'),
    lhList<LhVolumeRaw>(k8s, 'volumes'),
    lhList<LhReplicaRaw>(k8s, 'replicas'),
    db.select({
      name: tenants.name, namespace: tenants.kubernetesNamespace, tier: tenants.storageTier, storage: tenants.storageLifecycleState,
    }).from(tenants).where(isNotNull(tenants.kubernetesNamespace)),
  ]);

  const kubeNodes: FenceNode[] = (kubeList.items ?? []).filter((n) => n.metadata?.name).map((n) => ({
    name: n.metadata!.name as string,
    pinnedOnly: n.metadata?.labels?.[TENANT_PLACEMENT_LABEL] === TENANT_PLACEMENT_PINNED,
  }));
  const lhNodes = lhNodeList.items ?? [];
  const byNamespace = new Map<string, FenceTenant>(tenantRows.map((t) => [t.namespace as string, {
    name: t.name, tier: t.tier === 'ha' ? 'ha' : 'local', idle: t.storage === 'idle',
  }]));
  const volumes = (volumeList.items ?? []).map(toFenceVolume).filter((v): v is FenceVolume => v !== null);
  const replicas = toFenceReplicas(replicaList.items ?? []);

  let nodesTagged = 0;
  const tagsNow = new Map(lhNodes.map((n) => [n.metadata?.name ?? '', n.spec?.tags ?? []]));
  for (const c of nodeTagChanges(kubeNodes, lhNodes.map((n) => ({ name: n.metadata?.name ?? '', tags: n.spec?.tags ?? [] })))) {
    try {
      await lhPatch(k8s, 'nodes', c.name, { spec: { tags: c.tags } });
      tagsNow.set(c.name, c.tags);
      nodesTagged += 1;
      log.info(`[ha-copy-fence] Longhorn node ${c.name} ${c.tags.includes(HA_COPIES_TAG) ? 'may hold' : 'no longer takes'} HA-tier copies`);
    } catch (err) {
      log.warn(`[ha-copy-fence] could not set the tags of Longhorn node ${c.name}:`, err);
    }
  }

  // The tag only where it can be honoured: enough tagged nodes ready, by the
  // tags as they stand after this pass's writes.
  const ready = haCopyNodes(lhNodes.map((n) => ({ ...n, spec: { ...n.spec, tags: tagsNow.get(n.metadata?.name ?? '') ?? [] } })));
  const fence = decideFence(ready.length, lastFence, now);
  lastFence = fence;
  // Nothing to say on a cluster with no HA-tier tenant (every single-node install).
  if ([...byNamespace.values()].some((t) => t.tier === 'ha')) logFenceState(fence, ready, log);

  let selectorsSet = 0;
  const setSelector = new Map<string, readonly string[]>();
  for (const c of selectorChanges(volumes, byNamespace, fence)) {
    try {
      await lhPatch(k8s, 'volumes', c.volumeName, { spec: { nodeSelector: c.nodeSelector } });
      setSelector.set(c.volumeName, c.nodeSelector);
      selectorsSet += 1;
    } catch (err) {
      log.warn(`[ha-copy-fence] could not set the node selector of ${c.volumeName}:`, err);
    }
  }
  if (selectorsSet > 0) log.info(`[ha-copy-fence] node selector set on ${selectorsSet} tenant volume(s)`);

  const current = volumes.map((v) => (setSelector.has(v.name) ? { ...v, nodeSelector: setSelector.get(v.name) as string[] } : v));
  const pinned = new Set(kubeNodes.filter((n) => n.pinnedOnly).map((n) => n.name));
  const anyMisplaced = replicas.some((r) => r.nodeId && pinned.has(r.nodeId) && !r.failed);
  const capacity = anyMisplaced ? await readCapacity(k8s, lhNodes) : null;
  const planned = planMoves({ volumes: current, replicas, byNamespace, kubeNodes, capacity, now });
  // A selector written this pass moved the volume's version on: its start waits a tick.
  const plan = { ...planned, actions: planned.actions.filter((a) => !(a.kind === 'start' && setSelector.has(a.volume))) };
  const moves: MoveAction['kind'][] = [];
  const versionOf = new Map(volumes.map((v) => [v.name, v.resourceVersion]));
  for (const a of plan.actions) {
    try {
      if (await applyMove(k8s, a, versionOf.get(a.volume) ?? null, pinned, now) === 'deferred') {
        log.info(`[ha-copy-fence] ${a.volume}: a copy changed since the pass began; the old copy is deleted on a later tick`);
        moves.push('wait');
        continue;
      }
      logAction(a, log);
      moves.push(a.kind);
    } catch (err) {
      if (isConflict(err)) log.info(`[ha-copy-fence] the volume ${a.volume} changed while being read; its ${a.kind} is retried next tick`);
      else log.warn(`[ha-copy-fence] ${a.kind} of the move of ${a.volume} failed; tried again next tick:`, err);
    }
  }
  logSkips(plan.skipped, log);
  return { nodesTagged, selectorsSet, moves };
}

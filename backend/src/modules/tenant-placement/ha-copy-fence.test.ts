/**
 * HA-tier copies off pinned-only servers. Production: an HA tenant's 200 GiB
 * volume kept a copy on a server set to pinned tenants only (80% committed
 * there), and nothing would ever have moved it: the setting kept pods off and
 * told Longhorn nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FENCE_GRACE_MS, fencedSelector, HA_COPIES_TAG, haCopyNodes, haCopyServersBesides, resetFenceMemory, MOVE_ANNOTATION, MOVE_GAVE_UP_ANNOTATION, MOVE_MAX_MS, MOVE_RETRY_AFTER_MS, nodeTagChanges,
  planMoves, runHaCopyFence, selectorChanges, toFenceVolume,
  type CapacityFacts, type FenceReplica, type FenceTenant, type FenceVolume, type MoveState,
} from './ha-copy-fence.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { Database } from '../../db/index.js';

const NOW = new Date('2026-12-06T12:00:00Z');
const GiB = 2 ** 30;
const NS = 'tenant-acme';
const ha: FenceTenant = { name: 'Acme', tier: 'ha', idle: true };
const byNs = (t: FenceTenant = ha) => new Map([[NS, t]]);
const nodes = [
  { name: 'sv1', pinnedOnly: false }, { name: 'sv2', pinnedOnly: true },
  { name: 'sv3', pinnedOnly: false }, { name: 'sv4', pinnedOnly: false },
];

const vol = (over: Partial<FenceVolume> = {}): FenceVolume => ({
  name: 'pvc-1', namespace: NS, live: true, replicas: 2, nodeSelector: [HA_COPIES_TAG], diskSelector: [],
  attached: true, robustness: 'healthy', size: 200 * GiB, actualSize: 36 * GiB, move: null, gaveUpAt: null, resourceVersion: '41', ...over,
});
const rep = (name: string, nodeId: string, over: Partial<FenceReplica> = {}): FenceReplica => ({
  name, volumeName: 'pvc-1', nodeId, running: true, failed: false, healthy: true, ...over,
});
const disk = (scheduledGiB: number, maxGiB = 600, reservedGiB = 100) => ({
  name: 'd', maximum: maxGiB * GiB, available: (maxGiB - 100) * GiB, scheduled: scheduledGiB * GiB, reserved: reservedGiB * GiB,
});
// sv3 too small for 200 GiB, sv4 roomy: as on production.
const capacity: CapacityFacts = {
  settings: { overProvisioningPct: 100, minimalAvailablePct: 15 },
  disks: new Map([
    ['sv1', [disk(203)]], ['sv2', [disk(211, 314, 51)]], ['sv3', [disk(29, 150, 45)]], ['sv4', [disk(161)]],
  ]),
};
const plan = (volumes: FenceVolume[], replicas: FenceReplica[], over: { tenants?: Map<string, FenceTenant>; capacity?: CapacityFacts | null; now?: Date } = {}) =>
  planMoves({
    volumes, replicas, byNamespace: over.tenants ?? byNs(), kubeNodes: nodes,
    capacity: over.capacity === undefined ? capacity : over.capacity, now: over.now ?? NOW,
  });
const moving = (over: Partial<MoveState> = {}): MoveState => ({ from: 'sv2', replica: 'r-sv2', base: 2, startedAt: NOW.toISOString(), ...over });

describe('nodeTagChanges', () => {
  it('tags every node that takes all tenants and untags a pinned-only one, keeping its other tags', () => {
    expect(nodeTagChanges(nodes, [
      { name: 'sv1', tags: ['node-sv1', 'system'] },
      { name: 'sv2', tags: ['node-sv2', 'system', HA_COPIES_TAG] },
      { name: 'sv3', tags: [HA_COPIES_TAG] },
    ])).toEqual([
      { name: 'sv1', tags: ['node-sv1', 'system', HA_COPIES_TAG] },
      { name: 'sv2', tags: ['node-sv2', 'system'] },
    ]);
  });

  it('leaves a Longhorn node without its Kubernetes node alone', () => {
    expect(nodeTagChanges(nodes, [{ name: 'gone', tags: [] }])).toEqual([]);
  });
});

describe('selectorChanges', () => {
  it('gives an HA volume the tag and drops a host tag, which would fence every copy onto one node', () => {
    expect(fencedSelector(['node-sv1', 'custom'])).toEqual(['custom', HA_COPIES_TAG]);
    expect(selectorChanges([vol({ nodeSelector: [] })], byNs())).toEqual([{ volumeName: 'pvc-1', nodeSelector: [HA_COPIES_TAG] }]);
    expect(selectorChanges([vol()], byNs())).toEqual([]);
  });

  it('★ takes the HA tag off while fewer than two servers can hold copies: a copy on a pinned-only server beats one copy', () => {
    expect(selectorChanges([vol({ nodeSelector: [HA_COPIES_TAG, 'node-sv1'] })], byNs(), false))
      .toEqual([{ volumeName: 'pvc-1', nodeSelector: [] }]);
  });

  it('counts a tagged node as able to hold a copy only when Longhorn has it ready', () => {
    const lh = (name: string, tags: string[], ready = true) => ({
      metadata: { name }, spec: { tags, disks: { d: {} } },
      status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }], diskStatus: { d: {} } },
    });
    expect(haCopyNodes([lh('sv1', [HA_COPIES_TAG]), lh('sv2', []), lh('sv3', [HA_COPIES_TAG], false), lh('sv4', [HA_COPIES_TAG])]))
      .toEqual(['sv1', 'sv4']);
  });

  it('takes the tag off a Local volume and a single-copy one, and leaves other namespaces alone', () => {
    const local = new Map([[NS, { ...ha, tier: 'local' as const }]]);
    expect(selectorChanges([vol({ replicas: 1, nodeSelector: ['node-sv1', HA_COPIES_TAG] })], local))
      .toEqual([{ volumeName: 'pvc-1', nodeSelector: ['node-sv1'] }]);
    expect(selectorChanges([vol({ replicas: 1, nodeSelector: [HA_COPIES_TAG] })], byNs()))
      .toEqual([{ volumeName: 'pvc-1', nodeSelector: [] }]);
    expect(selectorChanges([vol({ namespace: 'platform', nodeSelector: ['system'] })], byNs())).toEqual([]);
  });
});

describe('planMoves — starting', () => {
  it('★ moves the copy on the pinned-only server: one copy more, built where there is room (production)', () => {
    const p = plan([vol()], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')]);
    expect(p.actions).toEqual([{
      kind: 'start', volume: 'pvc-1', tenant: 'Acme', state: moving(), targets: ['sv4'],
    }]);
  });

  it('leaves volumes with every copy on servers that take all tenants', () => {
    expect(plan([vol()], [rep('r-sv1', 'sv1'), rep('r-sv4', 'sv4')])).toEqual({ actions: [], skipped: [] });
  });

  it('waits for the selector first: a copy built before it could land on the pinned-only server again', () => {
    expect(plan([vol({ nodeSelector: [] })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')]).actions).toEqual([]);
  });

  it.each([
    ['detached', { attached: false }, undefined],
    ['not-healthy', { robustness: 'degraded' }, undefined],
    ['busy', {}, new Map([[NS, { ...ha, idle: false }]])],
    ['backoff', { gaveUpAt: new Date(NOW.getTime() - MOVE_RETRY_AFTER_MS + 60_000) }, undefined],
  ] as const)('does not start when %s', (reason, over, tenants) => {
    const p = plan([vol(over as Partial<FenceVolume>)], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')], { tenants });
    expect(p.actions).toEqual([]);
    expect(p.skipped).toEqual([{ volume: 'pvc-1', tenant: 'Acme', reason }]);
  });

  it('retries a day after a move gave up', () => {
    const p = plan([vol({ gaveUpAt: new Date(NOW.getTime() - MOVE_RETRY_AFTER_MS - 1) })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')]);
    expect(p.actions.map((a) => a.kind)).toEqual(['start']);
  });

  it('does not ask for a copy Longhorn would refuse: no room, or room that cannot be judged', () => {
    const full: CapacityFacts = { ...capacity, disks: new Map([['sv1', [disk(203)]], ['sv3', [disk(29, 150, 45)]], ['sv4', [disk(400)]]]) };
    expect(plan([vol()], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')], { capacity: full }).skipped.map((s) => s.reason)).toEqual(['no-room']);
    expect(plan([vol()], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')], { capacity: null }).skipped.map((s) => s.reason)).toEqual(['capacity-unknown']);
  });

  it('starts one move at a time', () => {
    const v2 = vol({ name: 'pvc-2' });
    const p = plan([vol(), v2], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), { ...rep('q-sv1', 'sv1'), volumeName: 'pvc-2' }, { ...rep('q-sv2', 'sv2'), volumeName: 'pvc-2' }]);
    expect(p.actions).toHaveLength(1);
  });

  it('ignores a failed copy on the pinned-only server: Longhorn replaces those itself', () => {
    expect(plan([vol()], [rep('r-sv1', 'sv1'), rep('r-sv4', 'sv4'), rep('r-sv2', 'sv2', { failed: true })]).actions).toEqual([]);
  });
});

describe('planMoves — a move in progress', () => {
  const inMove = (over: Partial<FenceVolume> = {}) => vol({ replicas: 3, move: moving(), robustness: 'degraded', ...over });

  it('waits while the new copy is built, and starts nothing else', () => {
    const p = plan([inMove(), vol({ name: 'pvc-2' })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), rep('r-sv4', 'sv4')]);
    expect(p.actions).toEqual([{ kind: 'wait', volume: 'pvc-1', tenant: 'Acme', state: moving() }]);
  });

  it('★ finishes once the volume is healthy at the raised count', () => {
    const p = plan([inMove({ robustness: 'healthy' })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), rep('r-sv4', 'sv4')]);
    expect(p.actions.map((a) => a.kind)).toEqual(['finish']);
  });

  it('does not trust a "healthy" status that predates the raise (no third copy yet)', () => {
    const p = plan([inMove({ robustness: 'healthy' })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')]);
    expect(p.actions.map((a) => a.kind)).toEqual(['wait']);
  });

  it('waits while the new copy runs but is still rebuilding', () => {
    const p = plan([inMove({ robustness: 'healthy' })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), rep('r-sv4', 'sv4', { healthy: false })]);
    expect(p.actions.map((a) => a.kind)).toEqual(['wait']);
  });

  it('gives up rather than leave one server with two copies (Longhorn put the new one beside another)', () => {
    const p = plan([inMove({ robustness: 'healthy' })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), rep('r-sv1b', 'sv1')]);
    expect(p.actions[0]).toMatchObject({ kind: 'give-up', reason: expect.stringMatching(/already holds one/) });
  });

  it('gives up without deleting when the server takes all tenants again: the copy may stay', () => {
    const p = planMoves({
      volumes: [inMove({ robustness: 'healthy' })], replicas: [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), rep('r-sv4', 'sv4')],
      byNamespace: byNs(), kubeNodes: nodes.map((n) => ({ ...n, pinnedOnly: false })), capacity, now: NOW,
    });
    expect(p.actions[0]).toMatchObject({ kind: 'give-up', reason: expect.stringMatching(/takes all tenants again/) });
  });

  it('★ leaves the count to whatever moved the tenant off the HA tier: drops the move, writes no count', () => {
    const p = plan([inMove()], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')], { tenants: new Map([[NS, { ...ha, tier: 'local' as const }]]) });
    expect(p.actions[0]).toMatchObject({ kind: 'abandon' });
  });

  it('settles when the old copy is gone already (a delete whose count patch failed)', () => {
    expect(plan([inMove()], [rep('r-sv1', 'sv1'), rep('r-sv4', 'sv4')]).actions.map((a) => a.kind)).toEqual(['settle']);
  });

  it('abandons, touching nothing, when something else set the count (a tier change)', () => {
    const p = plan([inMove({ replicas: 1 })], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2')]);
    expect(p.actions[0]).toMatchObject({ kind: 'abandon' });
  });

  it.each([
    ['the volume detaches', { attached: false }, undefined, NOW],
    ['a storage operation starts', {}, new Map([[NS, { ...ha, idle: false }]]), NOW],
    ['it runs out of time', {}, undefined, new Date(NOW.getTime() + MOVE_MAX_MS + 1)],
  ])('gives up when %s', (_label, over, tenants, now) => {
    const p = plan([inMove(over as Partial<FenceVolume>)], [rep('r-sv1', 'sv1'), rep('r-sv2', 'sv2'), rep('r-sv4', 'sv4', { running: false })], { tenants, now });
    expect(p.actions.map((a) => a.kind)).toEqual(['give-up']);
  });
});

describe('toFenceVolume', () => {
  it('reads the move state, the give-up time and a leftover', () => {
    const v = toFenceVolume({
      metadata: { name: 'pvc-1', annotations: { [MOVE_ANNOTATION]: JSON.stringify(moving()), [MOVE_GAVE_UP_ANNOTATION]: 'nonsense' } },
      spec: { numberOfReplicas: 3, size: String(200 * GiB) },
      status: { state: 'attached', robustness: 'degraded', kubernetesStatus: { namespace: NS, lastPVCRefAt: '2026-12-01T00:00:00Z' } },
    });
    expect(v).toMatchObject({ move: moving(), gaveUpAt: null, live: false, replicas: 3, size: 200 * GiB, nodeSelector: [], resourceVersion: null });
    expect(toFenceVolume({ metadata: { name: 'x', annotations: { [MOVE_ANNOTATION]: '{"from":1}' } } })?.move).toBeNull();
  });
});

describe('runHaCopyFence', () => {
  type Rep = { name: string; node: string; failed?: boolean };
  const replicaRaw = (r: Rep) => ({
    metadata: { name: r.name },
    spec: { volumeName: 'pvc-1', nodeID: r.node, healthyAt: '2026-12-06T11:00:00Z', ...(r.failed ? { failedAt: '2026-12-06T12:00:01Z' } : {}) },
    status: { currentState: r.failed ? 'error' : 'running' },
  });
  const lhNodeRaw = (n: string, notReady: ReadonlySet<string> = new Set()) => ({
    metadata: { name: n }, spec: { tags: n === 'sv2' ? [] : [HA_COPIES_TAG], disks: { d: {} } },
    status: {
      conditions: [{ type: 'Ready', status: notReady.has(n) ? 'False' : 'True' }],
      diskStatus: { d: { storageMaximum: 600 * GiB, storageAvailable: 500 * GiB, storageScheduled: n === 'sv4' ? 161 * GiB : 205 * GiB } },
    },
  });
  /** `later`: the replicas a second read finds (a copy failed in between). */
  function cluster(volume: Record<string, unknown>, replicas: Rep[], opts: { later?: Rep[]; notReady?: Set<string> } = {}) {
    const calls: Array<{ op: string; plural: string; name: string; body?: unknown }> = [];
    let replicaReads = 0;
    const lists: Record<string, () => unknown[]> = {
      nodes: () => ['sv1', 'sv2', 'sv4'].map((n) => lhNodeRaw(n, opts.notReady)),
      volumes: () => [volume],
      replicas: () => ((replicaReads += 1) > 1 && opts.later ? opts.later : replicas).map(replicaRaw),
    };
    // The volume as a fresh read finds it: what the list said, one version on (Longhorn updated it).
    const fresh = { ...volume, metadata: { ...(volume.metadata as object), resourceVersion: '42' } };
    const k8s = {
      core: { listNode: async () => ({ items: nodes.filter((n) => n.name !== 'sv3').map((n) => ({ metadata: { name: n.name, labels: n.pinnedOnly ? { 'insula.host/tenant-placement': 'pinned' } : {} } })) }) },
      custom: {
        listNamespacedCustomObject: async (a: { plural: string }) => ({ items: lists[a.plural]?.() ?? [] }),
        getNamespacedCustomObject: async (a: { plural: string; name: string }) => (a.plural === 'volumes'
          ? fresh
          : { value: a.name.includes('over-provisioning') ? '100' : '15' }),
        patchNamespacedCustomObject: vi.fn(async (a: { plural: string; name: string; body: unknown }) => { calls.push({ op: 'patch', ...a }); }),
        deleteNamespacedCustomObject: vi.fn(async (a: { plural: string; name: string }) => { calls.push({ op: 'delete', ...a }); }),
      },
    } as unknown as K8sClients;
    const db = { select: () => ({ from: () => ({ where: async () => [{ name: 'Acme', namespace: NS, tier: 'ha', storage: 'idle' }] }) }) } as unknown as Database;
    return { k8s, db, calls };
  }
  const log = { info: vi.fn(), warn: vi.fn() };
  beforeEach(() => resetFenceMemory());

  it('starts a move with one patch: count and state together, conditional on the volume as read', async () => {
    const { k8s, db, calls } = cluster({
      metadata: { name: 'pvc-1', resourceVersion: '41' }, spec: { numberOfReplicas: 2, nodeSelector: [HA_COPIES_TAG], size: String(200 * GiB) },
      status: { state: 'attached', robustness: 'healthy', actualSize: String(36 * GiB), kubernetesStatus: { namespace: NS } },
    }, [{ name: 'r-sv1', node: 'sv1' }, { name: 'r-sv2', node: 'sv2' }]);
    const r = await runHaCopyFence({ db, k8s, now: NOW, log });
    expect(r.moves).toEqual(['start']);
    expect(calls).toEqual([{
      op: 'patch', plural: 'volumes', name: 'pvc-1', group: 'longhorn.io', version: 'v1beta2', namespace: 'longhorn-system',
      body: {
        metadata: { annotations: { [MOVE_ANNOTATION]: JSON.stringify(moving()), [MOVE_GAVE_UP_ANNOTATION]: null }, resourceVersion: '41' },
        spec: { numberOfReplicas: 3 },
      },
    }]);
  });

  it('★ finishes by deleting the named copy BEFORE putting the count back', async () => {
    const { k8s, db, calls } = cluster({
      metadata: { name: 'pvc-1', annotations: { [MOVE_ANNOTATION]: JSON.stringify(moving()) } },
      spec: { numberOfReplicas: 3, nodeSelector: [HA_COPIES_TAG], size: String(200 * GiB) },
      status: { state: 'attached', robustness: 'healthy', kubernetesStatus: { namespace: NS } },
    }, [{ name: 'r-sv1', node: 'sv1' }, { name: 'r-sv2', node: 'sv2' }, { name: 'r-sv4', node: 'sv4' }]);
    await runHaCopyFence({ db, k8s, now: NOW, log });
    expect(calls.map((c) => `${c.op} ${c.plural}/${c.name}`)).toEqual(['delete replicas/r-sv2', 'patch volumes/pvc-1']);
    // From a fresh read: Longhorn moved the version on when the copy went.
    expect(calls[1]!.body).toEqual({ metadata: { annotations: { [MOVE_ANNOTATION]: null }, resourceVersion: '42' }, spec: { numberOfReplicas: 2 } });
  });

  it('★ deletes nothing when a staying copy failed after the pass began: re-read right before the delete', async () => {
    const { k8s, db, calls } = cluster({
      metadata: { name: 'pvc-1', annotations: { [MOVE_ANNOTATION]: JSON.stringify(moving()) } },
      spec: { numberOfReplicas: 3, nodeSelector: [HA_COPIES_TAG], size: String(200 * GiB) },
      status: { state: 'attached', robustness: 'healthy', kubernetesStatus: { namespace: NS } },
    }, [{ name: 'r-sv1', node: 'sv1' }, { name: 'r-sv2', node: 'sv2' }, { name: 'r-sv4', node: 'sv4' }],
    { later: [{ name: 'r-sv1', node: 'sv1', failed: true }, { name: 'r-sv2', node: 'sv2' }, { name: 'r-sv4', node: 'sv4' }] });
    const r = await runHaCopyFence({ db, k8s, now: NOW, log });
    expect(calls).toEqual([]);
    expect(r.moves).toEqual(['wait']);
  });

  it('keeps the rule through a short reboot of one of two servers, and lifts it once that has lasted', async () => {
    const volume = {
      metadata: { name: 'pvc-1' }, spec: { numberOfReplicas: 2, nodeSelector: [HA_COPIES_TAG], size: String(200 * GiB) },
      status: { state: 'attached', robustness: 'degraded', kubernetesStatus: { namespace: NS } },
    };
    const copies = [{ name: 'r-sv1', node: 'sv1' }, { name: 'r-sv4', node: 'sv4' }];
    // Both tagged servers ready: the rule holds, nothing to write.
    expect((await runHaCopyFence({ db: cluster(volume, copies).db, k8s: cluster(volume, copies).k8s, now: NOW, log })).selectorsSet).toBe(0);
    const down = new Set(['sv4']);
    const minute = cluster(volume, copies, { notReady: down });
    await runHaCopyFence({ db: minute.db, k8s: minute.k8s, now: new Date(NOW.getTime() + 60_000), log });
    expect(minute.calls).toEqual([]);
    const later = cluster(volume, copies, { notReady: down });
    await runHaCopyFence({ db: later.db, k8s: later.k8s, now: new Date(NOW.getTime() + 60_000 + FENCE_GRACE_MS), log });
    expect(later.calls).toEqual([expect.objectContaining({ plural: 'volumes', body: { spec: { nodeSelector: [] } } })]);
  });

  it('does not start a move on a volume whose selector it set in the same pass (the version moved on)', async () => {
    const { k8s, db, calls } = cluster({
      metadata: { name: 'pvc-1', resourceVersion: '41' }, spec: { numberOfReplicas: 2, nodeSelector: [], size: String(200 * GiB) },
      status: { state: 'attached', robustness: 'healthy', actualSize: String(36 * GiB), kubernetesStatus: { namespace: NS } },
    }, [{ name: 'r-sv1', node: 'sv1' }, { name: 'r-sv2', node: 'sv2' }]);
    await runHaCopyFence({ db, k8s, now: NOW, log });
    expect(calls).toEqual([expect.objectContaining({ plural: 'volumes', body: { spec: { nodeSelector: [HA_COPIES_TAG] } } })]);
  });
});

describe('haCopyServersBesides', () => {
  const dbWith = (ha: boolean) => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (ha ? [{ id: 't1' }] : []) }) }) }),
  }) as unknown as Database;
  const k8sWith = (lh: () => Promise<unknown>) => ({
    core: { listNode: async () => ({ items: [
      { metadata: { name: 'sv1', labels: {} } },
      { metadata: { name: 'sv2', labels: { 'insula.host/tenant-placement': 'pinned' } } },
      { metadata: { name: 'sv3', labels: {} } },
      { metadata: { name: 'sv4', labels: {} } },
    ] }) },
    custom: { listNamespacedCustomObject: lh },
  }) as unknown as K8sClients;
  const lhNode = (name: string, ready = true) => ({
    metadata: { name }, spec: { disks: { d: {} } },
    status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }], diskStatus: { d: {} } },
  });

  it('names the other servers that take all tenants by their live labels, and only those Longhorn has ready', async () => {
    const k8s = k8sWith(async () => ({ items: [lhNode('sv1'), lhNode('sv2'), lhNode('sv3', false), lhNode('sv4')] }));
    expect(await haCopyServersBesides(dbWith(true), k8s, 'sv4')).toEqual(['sv1']);
  });

  it('is null without an HA-tier tenant: nothing to keep room for', async () => {
    expect(await haCopyServersBesides(dbWith(false), k8sWith(async () => { throw new Error('unused'); }), 'sv4')).toBeNull();
  });

  it('refuses to guess when Longhorn cannot be read', async () => {
    await expect(haCopyServersBesides(dbWith(true), k8sWith(async () => { throw new Error('connection refused'); }), 'sv4'))
      .rejects.toMatchObject({ code: 'LONGHORN_UNREADABLE', status: 503 });
  });
});


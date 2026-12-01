/**
 * Auto re-pin safety gates.
 *
 * Every `continue` in selectAutoRepinCandidates prevents a specific way of
 * making an outage worse. These tests exist so a future refactor cannot
 * quietly drop one — the dangerous failure here is a FALSE POSITIVE
 * (unpinning a tenant whose data really is only on the dead node, or one on a
 * node that is only briefly unreachable), so most cases assert that we do NOT
 * act.
 */
import { describe, it, expect } from 'vitest';
import {
  AUTO_REPIN_MIN_DOWN_MS,
  autoRepinDedupeKey,
  autoRepinDisabled,
  autoRepinMinDownMs,
  describeHeldRepins,
  holdsCompleteCopy,
  parseMinDownSeconds,
  selectAutoRepinCandidates,
} from './auto-repin.js';
import type { NodeFact, ReplicaFact, TenantFact, VolumeFact } from './service.js';

const DOWN_SINCE = '2026-09-11T15:00:00Z';
/** Comfortably past the wait. */
const LONG_AFTER = new Date(Date.parse(DOWN_SINCE) + AUTO_REPIN_MIN_DOWN_MS + 60_000);

const node = (name: string, notReadySince: string | null = null): NodeFact => ({
  name, ready: notReadySince === null, role: 'server', notReadySince, ingressMode: null, ingressAddresses: [],
});

const nodes: NodeFact[] = [node('live-a'), node('live-b'), node('dead-c', DOWN_SINCE)];

const tenant = (over: Partial<TenantFact> = {}): TenantFact => ({
  id: 't1', name: 'Acme', namespace: 'tenant-acme',
  storageTier: 'ha', pinnedNode: 'dead-c', status: 'active', hasMailboxes: false,
  ...over,
});

const vol = (name: string, ns = 'tenant-acme', attached = true): VolumeFact => ({
  volumeName: name, namespace: ns, pvcName: 'data', robustness: 'degraded', attached,
  pvcRefLostAt: null, attachedNode: attached ? 'dead-c' : null, remountRequestedAt: null,
} as VolumeFact);

/** A complete copy of an attached volume: running and RW in its engine. */
const rep = (volumeName: string, nodeId: string, over: Partial<ReplicaFact> = {}): ReplicaFact => ({
  volumeName, nodeId, running: true, failed: false, rebuilding: false, engineMode: 'RW',
  healthyAt: '2026-09-01T00:00:00Z', ...over,
});

const run = (over: {
  tenants?: TenantFact[]; volumes?: VolumeFact[]; replicas?: ReplicaFact[]; nodes?: NodeFact[];
  now?: Date; minDownMs?: number;
} = {}) => selectAutoRepinCandidates({
  nodes: over.nodes ?? nodes,
  tenants: over.tenants ?? [tenant()],
  volumes: over.volumes ?? [vol('pvc-1')],
  replicas: over.replicas ?? [rep('pvc-1', 'live-a'), rep('pvc-1', 'dead-c')],
}, { now: over.now ?? LONG_AFTER, minDownMs: over.minDownMs ?? AUTO_REPIN_MIN_DOWN_MS });

const due = (over: Parameters<typeof run>[0] = {}) => run(over).due;

describe('selectAutoRepinCandidates', () => {
  it('re-pins an HA-tier tenant stranded on a dead node', () => {
    const out = due();
    expect(out).toHaveLength(1);
    expect(out[0].tenantId).toBe('t1');
    expect(out[0].strandedOn).toBe('dead-c');
    expect(out[0].downSince).toBe(DOWN_SINCE);
    expect(out[0].downForMs).toBe(AUTO_REPIN_MIN_DOWN_MS + 60_000);
    expect(out[0].liveReplicaNodes).toEqual(['live-a']);
  });

  it('NEVER touches a local-tier tenant — its only replica is on the dead node', () => {
    const out = due({
      tenants: [tenant({ storageTier: 'local' })],
      replicas: [rep('pvc-1', 'dead-c')],
    });
    expect(out).toEqual([]);
  });

  it('refuses when EVERY replica is on a downed node, even on the HA tier', () => {
    // Tier says "ha" but the second replica has not been built yet — moving
    // this tenant would strand it exactly like a local-tier one.
    expect(due({ replicas: [rep('pvc-1', 'dead-c')] })).toEqual([]);
  });

  it('refuses when one of several volumes has no live replica', () => {
    const out = due({
      volumes: [vol('pvc-1'), vol('pvc-2')],
      replicas: [rep('pvc-1', 'live-a'), rep('pvc-2', 'dead-c')],
    });
    expect(out).toEqual([]);
  });

  it('ignores a tenant pinned to a node that is still Ready', () => {
    expect(run({ tenants: [tenant({ pinnedNode: 'live-a' })] })).toEqual({ due: [], waiting: [], blocked: [] });
  });

  it('ignores an unpinned tenant — there is nothing to clear', () => {
    expect(run({ tenants: [tenant({ pinnedNode: null })] })).toEqual({ due: [], waiting: [], blocked: [] });
  });

  it.each(['suspended', 'archived', 'deleted', 'deleting', 'pending'])(
    'does not resurrect a %s tenant',
    (status) => {
      expect(run({ tenants: [tenant({ status })] })).toEqual({ due: [], waiting: [], blocked: [] });
    },
  );

  it('does nothing when no node is down', () => {
    const allReady = nodes.map((n) => ({ ...n, ready: true, notReadySince: null }));
    expect(run({ nodes: allReady })).toEqual({ due: [], waiting: [], blocked: [] });
  });

  it('does nothing when there is nowhere Ready to move to', () => {
    const allDead = nodes.map((n) => ({ ...n, ready: false, notReadySince: DOWN_SINCE }));
    expect(run({ nodes: allDead })).toEqual({ due: [], waiting: [], blocked: [] });
  });

  it('allows a volume-less tenant — pure compute can move freely', () => {
    const out = due({ volumes: [], replicas: [] });
    expect(out).toHaveLength(1);
    expect(out[0].liveReplicaNodes).toEqual([]);
  });

  it('only considers volumes in the tenant own namespace', () => {
    // A stranded volume belonging to SOMEONE ELSE must not block this tenant.
    const out = due({
      volumes: [vol('pvc-1'), vol('pvc-other', 'tenant-other')],
      replicas: [rep('pvc-1', 'live-a'), rep('pvc-other', 'dead-c')],
    });
    expect(out).toHaveLength(1);
  });

  describe('the wait (gate 6)', () => {
    it('holds a tenant whose node has been NotReady for 20 s — the production blip', () => {
      const out = run({ now: new Date(Date.parse(DOWN_SINCE) + 20_000) });
      expect(out.due).toEqual([]);
      expect(out.waiting).toHaveLength(1);
      expect(out.waiting[0].downForMs).toBe(20_000);
      expect(out.waiting[0].tenantId).toBe('t1');
    });

    it('acts at exactly the wait, not a millisecond before', () => {
      const at = (ms: number) => run({ now: new Date(Date.parse(DOWN_SINCE) + ms) });
      expect(at(AUTO_REPIN_MIN_DOWN_MS - 1).due).toEqual([]);
      expect(at(AUTO_REPIN_MIN_DOWN_MS).due).toHaveLength(1);
    });

    it('takes the wait it is given — 0 restores the immediate move', () => {
      expect(run({ now: new Date(Date.parse(DOWN_SINCE)), minDownMs: 0 }).due).toHaveLength(1);
    });

    it('never comes due when the node gives no transition time', () => {
      const out = run({ nodes: [node('live-a'), { ...node('dead-c'), ready: false, notReadySince: null }] });
      expect(out.due).toEqual([]);
      expect(out.waiting).toHaveLength(1);
      expect(out.waiting[0].downSince).toBe('');
    });

    it('never comes due on an unparseable transition time', () => {
      const out = run({ nodes: [node('live-a'), node('dead-c', 'not-a-date')] });
      expect(out.due).toEqual([]);
      expect(out.waiting).toHaveLength(1);
    });

    it('lists as waiting only tenants that pass every other gate', () => {
      const out = run({
        now: new Date(Date.parse(DOWN_SINCE) + 20_000),
        tenants: [tenant(), tenant({ id: 't2', storageTier: 'local' }), tenant({ id: 't3', status: 'suspended' })],
      });
      expect(out.waiting.map((c) => c.tenantId)).toEqual(['t1']);
    });
  });

  describe('a complete copy (gate 4)', () => {
    it.each([
      ['dropped by its engine during the cut (ERR)', { engineMode: 'ERR' as const }],
      ['still being rebuilt (WO)', { engineMode: 'WO' as const, rebuilding: true }],
      ['created and not yet filled (no healthyAt)', { engineMode: 'none' as const, healthyAt: null }],
      ['marked failed', { failed: true }],
    ])('refuses, and reports the tenant blocked, when the only live copy is %s', (_label, over) => {
      const out = run({ replicas: [rep('pvc-1', 'live-a', over), rep('pvc-1', 'dead-c')] });
      expect(out.due).toEqual([]);
      expect(out.waiting).toEqual([]);
      expect(out.blocked).toEqual([{ tenantId: 't1', tenantName: 'Acme', strandedOn: 'dead-c', volumes: ['data'] }]);
    });

    it.each([
      // The engine ran on the node that is down, so its map may be gone.
      ['missing from a lost engine map (none)', { engineMode: 'none' as const }],
      ['of unknown mode — the engines were not read', { engineMode: undefined }],
      ['stopped — a detached volume, or one whose engine died', { running: false, engineMode: 'none' as const }],
    ])('accepts a complete copy %s', (_label, over) => {
      expect(due({ replicas: [rep('pvc-1', 'live-a', over), rep('pvc-1', 'dead-c')] })).toHaveLength(1);
    });

    it('lists only the complete copies', () => {
      const out = due({
        replicas: [rep('pvc-1', 'live-a'), rep('pvc-1', 'live-b', { engineMode: 'WO', rebuilding: true }), rep('pvc-1', 'dead-c')],
      });
      expect(out[0].liveReplicaNodes).toEqual(['live-a']);
    });

    it('names every volume without a copy, not only the first', () => {
      const out = run({
        volumes: [vol('pvc-1'), { ...vol('pvc-2'), pvcName: 'db' } as VolumeFact],
        replicas: [rep('pvc-1', 'dead-c'), rep('pvc-2', 'dead-c')],
      });
      expect(out.blocked[0].volumes).toEqual(['data', 'db']);
    });

    it('a complete copy on the DOWN node does not count', () => {
      expect(run({ replicas: [rep('pvc-1', 'dead-c')] }).blocked).toHaveLength(1);
    });
  });

  it('a waiting tenant comes due on a later tick of the same outage, under the same key', () => {
    const early = run({ now: new Date(Date.parse(DOWN_SINCE) + 60_000) });
    const later = run({ now: new Date(Date.parse(DOWN_SINCE) + AUTO_REPIN_MIN_DOWN_MS) });
    expect(early.waiting).toHaveLength(1);
    expect(later.due).toHaveLength(1);
    expect(autoRepinDedupeKey(later.due[0])).toBe(autoRepinDedupeKey(early.waiting[0]));
  });
});

describe('holdsCompleteCopy', () => {
  it('is complete once and not failed since, whatever the process state', () => {
    expect(holdsCompleteCopy(rep('v', 'n'))).toBe(true);
    expect(holdsCompleteCopy(rep('v', 'n', { running: false, engineMode: 'none' }))).toBe(true);
  });

  it.each([
    ['WO', { engineMode: 'WO' as const }],
    ['ERR', { engineMode: 'ERR' as const }],
    ['failed', { failed: true }],
    ['rebuilding', { rebuilding: true }],
    ['healthyAt empty', { healthyAt: null }],
    ['healthyAt not read', { healthyAt: undefined }],
  ])('is not complete when %s', (_label, over) => {
    expect(holdsCompleteCopy(rep('v', 'n', over))).toBe(false);
  });
});

describe('describeHeldRepins', () => {
  const waitingAt = (ms: number) => run({ now: new Date(Date.parse(DOWN_SINCE) + ms) });

  it('says how long the node has been down and how long the wait is', () => {
    expect(describeHeldRepins(waitingAt(42_000), AUTO_REPIN_MIN_DOWN_MS)).toEqual([{
      level: 'info',
      line: '[auto-repin] tenant=t1 (Acme) pinned to dead-c, NotReady 42 s — re-pinned once it has been down 300 s',
    }]);
  });

  it('says when the outage cannot be timed', () => {
    const out = run({ nodes: [node('live-a'), { ...node('dead-c'), ready: false, notReadySince: null }] });
    expect(describeHeldRepins(out, AUTO_REPIN_MIN_DOWN_MS)[0].line).toContain('unknown time — not re-pinned automatically');
  });

  it('warns about a blocked tenant, naming its volumes', () => {
    const out = run({ replicas: [rep('pvc-1', 'dead-c')] });
    expect(describeHeldRepins(out, AUTO_REPIN_MIN_DOWN_MS)).toEqual([{
      level: 'warn',
      line: '[auto-repin] tenant=t1 (Acme) pinned to offline dead-c is not re-pinned: no complete copy of data on a live node',
    }]);
  });

  it('says nothing about a tenant that is due — the re-pin logs that itself', () => {
    expect(describeHeldRepins(run(), AUTO_REPIN_MIN_DOWN_MS)).toEqual([]);
  });
});

describe('autoRepinDedupeKey', () => {
  const c = { tenantId: 't1', strandedOn: 'dead-c', downSince: DOWN_SINCE };

  it('is the same for every tick of one outage', () => {
    expect(autoRepinDedupeKey(c)).toBe(autoRepinDedupeKey({ ...c }));
  });

  it('differs for a later outage of the same node — each move is reported', () => {
    expect(autoRepinDedupeKey(c)).not.toBe(autoRepinDedupeKey({ ...c, downSince: '2026-10-03T02:07:50Z' }));
  });

  it('fits the 128-character column with a full-length tenant id and node name', () => {
    const long = { tenantId: '11111111-2222-4333-8444-555555555555', strandedOn: 'worker-node-04.cluster.example.test', downSince: DOWN_SINCE };
    expect(autoRepinDedupeKey(long).length).toBeLessThanOrEqual(128);
  });
});

describe('the wait setting', () => {
  it('defaults to five minutes', () => {
    expect(AUTO_REPIN_MIN_DOWN_MS).toBe(300_000);
    expect(autoRepinMinDownMs({} as NodeJS.ProcessEnv)).toBe(300_000);
  });

  it.each([['60', 60_000], ['0', 0], [' 120 ', 120_000], ['3600', 3_600_000]])(
    'takes AUTO_REPIN_MIN_DOWN_SECONDS=%j',
    (raw, ms) => {
      expect(parseMinDownSeconds(raw)).toBe(ms);
      expect(autoRepinMinDownMs({ AUTO_REPIN_MIN_DOWN_SECONDS: raw } as unknown as NodeJS.ProcessEnv)).toBe(ms);
    },
  );

  it.each(['', 'abc', '-5', '1.5', '3601', '5m'])('ignores AUTO_REPIN_MIN_DOWN_SECONDS=%j', (raw) => {
    expect(parseMinDownSeconds(raw)).toBeNull();
    expect(autoRepinMinDownMs({ AUTO_REPIN_MIN_DOWN_SECONDS: raw } as unknown as NodeJS.ProcessEnv)).toBe(300_000);
  });
});

describe('kill switch', () => {
  it('is off by default', () => {
    expect(autoRepinDisabled({} as NodeJS.ProcessEnv)).toBe(false);
  });
  it('disables on the documented value only', () => {
    expect(autoRepinDisabled({ AUTO_REPIN_HA_TENANTS: 'disable' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(autoRepinDisabled({ AUTO_REPIN_HA_TENANTS: 'true' } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
});

/**
 * Which salvages are announced. Production, a server outage: the HA move off
 * the dead server announced its volume's salvage, then the server's return
 * announced the same four single-copy volumes twice, a minute apart ("was on
 * <node>, now on <node>"), on top of "down", "back" and the workload notices.
 */
import { describe, expect, it } from 'vitest';
import { FAILOVER_REPEAT_QUIET_MS, nodesInOutage, selectFailoversToAnnounce } from './failover-notice.js';

const NOW = new Date('2026-01-05T18:42:00Z');
const min = (m: number) => new Date(NOW.getTime() + m * 60_000);
const failover = (id: string, volumeName: string, at: Date, before: string[], after: string[]) => ({
  id, volumeName, remountRequestedAt: at, nodesBefore: before, nodesAfter: after,
});

describe('nodesInOutage', () => {
  it('holds a server that is down, or back for less than the settle time', () => {
    const held = nodesInOutage([
      { name: 'down', ready: false, readySince: null },
      { name: 'just-back', ready: true, readySince: min(-2).toISOString() },
      { name: 'settled', ready: true, readySince: min(-11).toISOString() },
      { name: 'unknown-since', ready: true, readySince: null },
      { name: 'not-read', ready: true },
    ], NOW);
    expect([...held].sort()).toEqual(['down', 'just-back']);
  });
});

describe('selectFailoversToAnnounce', () => {
  it('★ holds the salvages of a server outage, naming the server', () => {
    const moved = failover('a', 'pvc-phx', min(-1), ['node-d'], ['node-a']);
    const back = failover('b', 'pvc-kay', min(-1), ['node-d'], ['node-d']);
    const v = selectFailoversToAnnounce([moved, back], { outageNodes: new Set(['node-d']), earlier: [] });
    expect(v.announce).toEqual([]);
    expect(v.duringOutage.map((d) => [d.failover.id, d.node])).toEqual([['a', 'node-d'], ['b', 'node-d']]);
  });

  it('counts the tenant\'s primary node: the first tick has no "before"', () => {
    const f = { ...failover('a', 'pvc-phx', min(-1), [], ['node-a']), primaryNode: 'node-d' };
    const v = selectFailoversToAnnounce([f], { outageNodes: new Set(['node-d']), earlier: [] });
    expect(v.duringOutage.map((d) => d.node)).toEqual(['node-d']);
  });

  it('★ announces a volume salvaged a minute after its last salvage only once', () => {
    const second = failover('2', 'pvc-kay', min(0), ['node-b'], ['node-b']);
    const v = selectFailoversToAnnounce([second], {
      outageNodes: new Set(),
      earlier: [{ volumeName: 'pvc-kay', remountRequestedAt: min(-1) }],
    });
    expect(v.announce).toEqual([]);
    expect(v.repeats).toEqual([second]);
  });

  it('two salvages of one volume in the same tick: the first is announced', () => {
    const first = failover('1', 'pvc-kay', min(-1), ['node-b'], ['node-b']);
    const second = failover('2', 'pvc-kay', min(0), ['node-b'], ['node-b']);
    const v = selectFailoversToAnnounce([second, first], { outageNodes: new Set(), earlier: [] });
    expect(v.announce).toEqual([first]);
    expect(v.repeats).toEqual([second]);
  });

  it('announces a salvage on healthy servers, and one past the quiet window again', () => {
    const f = failover('1', 'pvc-kay', min(0), ['node-a'], ['node-b']);
    const v = selectFailoversToAnnounce([f], {
      outageNodes: new Set(['node-d']),
      earlier: [
        { volumeName: 'pvc-kay', remountRequestedAt: new Date(min(0).getTime() - FAILOVER_REPEAT_QUIET_MS - 1) },
        { volumeName: 'pvc-other', remountRequestedAt: min(-1) },
      ],
    });
    expect(v.announce).toEqual([f]);
  });
});

describe('selectFailoversToAnnounce — a repeat is judged against announced salvages only', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 0, 5, 12, min));
  const f = (id: string, min: number, volume = 'pvc-a') => ({
    id, volumeName: volume, remountRequestedAt: at(min), nodesBefore: ['node-a'], nodesAfter: ['node-b'],
  });

  it('a volume salvaging every 50 minutes is announced every other time, never silenced for good', () => {
    const v = selectFailoversToAnnounce([f('a', 0), f('b', 50), f('c', 100), f('d', 150)], { outageNodes: new Set(), earlier: [] });
    expect(v.announce.map((x) => x.id)).toEqual(['a', 'c']);
    expect(v.repeats.map((x) => x.id)).toEqual(['b', 'd']);
  });

  it('judges a batch oldest first, whatever order it arrives in', () => {
    const v = selectFailoversToAnnounce([f('late', 30), f('early', 0)], { outageNodes: new Set(), earlier: [] });
    expect(v.announce.map((x) => x.id)).toEqual(['early']);
    expect(v.repeats.map((x) => x.id)).toEqual(['late']);
  });

  it('a salvage held for an outage does not make a later one in the batch a repeat', () => {
    const held = { ...f('held', 0), nodesBefore: ['node-down'], nodesAfter: ['node-down'] };
    const v = selectFailoversToAnnounce([held, f('real', 20)], { outageNodes: new Set(['node-down']), earlier: [] });
    expect(v.duringOutage.map((x) => x.failover.id)).toEqual(['held']);
    expect(v.announce.map((x) => x.id)).toEqual(['real']);
  });

  it('an announced salvage from an earlier tick makes one within the hour a repeat, and not one after it', () => {
    const earlier = [{ volumeName: 'pvc-a', remountRequestedAt: at(0) }];
    expect(selectFailoversToAnnounce([f('x', 59)], { outageNodes: new Set(), earlier }).repeats).toHaveLength(1);
    expect(selectFailoversToAnnounce([f('y', 61)], { outageNodes: new Set(), earlier }).announce).toHaveLength(1);
    expect(selectFailoversToAnnounce([f('z', 10, 'pvc-other')], { outageNodes: new Set(), earlier }).announce).toHaveLength(1);
  });
});

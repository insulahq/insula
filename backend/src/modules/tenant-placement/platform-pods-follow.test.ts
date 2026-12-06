import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./pod-placement.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./pod-placement.js')>();
  return { ...real, resolveAutoPlacement: vi.fn(async (_k8s: unknown, _ns: string, p: unknown) => p) };
});

import {
  canonical, mayApplyResolved, placementToCheck, resetFollowMemory, runPlatformPodsFollow, sameScheduling, schedulingOf,
  schedulingPatch, type PodScheduling,
} from './platform-pods-follow.js';
import { HA_SHARED_VOLUME_AFFINITY, platformPodPlacement, resolveAutoPlacement } from './pod-placement.js';

const HOST = 'kubernetes.io/hostname';
const OVERHEAD = 'platform-tenant-overhead';
const pinPreference = (node: string) => ({
  preferredDuringSchedulingIgnoredDuringExecution: [{
    weight: 100, preference: { matchExpressions: [{ key: HOST, operator: 'In', values: [node] }] },
  }],
});
const whole = (term: object) => ({ requiredDuringSchedulingIgnoredDuringExecution: null, preferredDuringSchedulingIgnoredDuringExecution: null, ...term });

/** RFC 7386, as the API server applies a merge patch. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const base = target !== null && typeof target === 'object' && !Array.isArray(target) ? target as Record<string, unknown> : {};
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(base[k], v);
  }
  return out;
}

/** The pod spec after the patch, read back as the next pass reads it. */
function applied(spec: Record<string, unknown>, want: PodScheduling): PodScheduling {
  const live = schedulingOf(spec as never);
  const body = schedulingPatch(live, want) as { spec: { template: { spec: unknown } } };
  return schedulingOf(mergePatch(spec, body.spec.template.spec) as never);
}

describe('canonical / sameScheduling', () => {
  it('compares what schedules, not key order or empty fields the API hands back', () => {
    const want = platformPodPlacement({ nodeName: null, storageTier: 'ha' });
    // As the client returns it: other key order, undefined members, an empty selector.
    const live = schedulingOf({
      containers: [],
      priorityClassName: OVERHEAD,
      nodeSelector: {},
      affinity: {
        podAntiAffinity: undefined,
        podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: undefined, ...HA_SHARED_VOLUME_AFFINITY },
      },
    } as never);
    expect(sameScheduling(live, want)).toBe(true);
    expect(canonical({ b: 1, a: { c: undefined, d: null } })).toEqual({ b: 1 });
  });

  it('tells a stale pin apart', () => {
    const live = schedulingOf({ containers: [], priorityClassName: OVERHEAD, nodeSelector: { [HOST]: 'sv4' } } as never);
    expect(sameScheduling(live, platformPodPlacement({ nodeName: 'sv1', storageTier: 'local' }))).toBe(false);
  });
});

describe('placementToCheck', () => {
  const none = schedulingOf(undefined);
  it('checks HA tenants, pinned or Auto, and pinned Local tenants', () => {
    expect(placementToCheck({ namespace: 'n', nodeName: null, storageTier: 'ha' }, none)).toEqual({ nodeName: null, storageTier: 'ha' });
    expect(placementToCheck({ namespace: 'n', nodeName: 'sv1', storageTier: 'local' }, none)).toEqual({ nodeName: 'sv1', storageTier: 'local' });
  });

  it('looks up an Auto Local tenant\'s data node only for a pod that carries a pin or HA preferences', () => {
    expect(placementToCheck({ namespace: 'n', nodeName: null, storageTier: 'local' }, none)).toBeNull();
    const leftover = schedulingOf({ containers: [], affinity: { podAffinity: HA_SHARED_VOLUME_AFFINITY } } as never);
    expect(placementToCheck({ namespace: 'n', nodeName: null, storageTier: 'local' }, leftover)).toBe('resolve');
    const pinned = schedulingOf({ containers: [], nodeSelector: { [HOST]: 'sv4' } } as never);
    expect(placementToCheck({ namespace: 'n', nodeName: null, storageTier: 'local' }, pinned)).toBe('resolve');
  });

  it('checks nothing for a tenant with no tier', () => {
    const leftover = schedulingOf({ containers: [], affinity: { podAffinity: HA_SHARED_VOLUME_AFFINITY } } as never);
    expect(placementToCheck({ namespace: 'n', nodeName: 'sv1', storageTier: null }, leftover)).toBeNull();
  });

  it('applies an ambiguous data node (a copy in flight) only to remove HA leftovers', () => {
    const pinned = schedulingOf({ containers: [], nodeSelector: { [HOST]: 'sv4' } } as never);
    const leftover = schedulingOf({ containers: [], affinity: { podAffinity: HA_SHARED_VOLUME_AFFINITY } } as never);
    expect(mayApplyResolved({ nodeName: null, storageTier: 'local' }, pinned)).toBe(false);
    expect(mayApplyResolved({ nodeName: null, storageTier: 'local' }, leftover)).toBe(true);
    expect(mayApplyResolved({ nodeName: 'sv1', storageTier: 'local' }, pinned)).toBe(true);
  });
});

describe('schedulingPatch', () => {
  it('sets every field it owns, nulls what is not wanted, and clears a pin key the wanted selector lacks', () => {
    const live = schedulingOf({ containers: [], nodeSelector: { [HOST]: 'sv4', 'e2e/other': 'x' } } as never);
    expect(schedulingPatch(live, platformPodPlacement({ nodeName: 'sv1', storageTier: 'local' }))).toEqual({
      spec: { template: { spec: {
        affinity: { nodeAffinity: null, podAffinity: null },
        nodeSelector: { 'e2e/other': null, [HOST]: 'sv1' }, priorityClassName: OVERHEAD,
      } } },
    });
    expect(schedulingPatch(live, platformPodPlacement({ nodeName: 'sv1', storageTier: 'ha' }))).toEqual({
      spec: { template: { spec: {
        affinity: { nodeAffinity: whole(pinPreference('sv1')), podAffinity: whole(HA_SHARED_VOLUME_AFFINITY) },
        nodeSelector: null, priorityClassName: OVERHEAD,
      } } },
    });
  });

  // The guard against a restart loop: once patched, the next pass finds nothing to do.
  it.each([
    ['HA Auto, from an old HA pin', { affinity: { nodeAffinity: pinPreference('sv4') } }, { nodeName: null, storageTier: 'ha' as const }],
    ['HA pinned, from Local', { nodeSelector: { [HOST]: 'sv4' } }, { nodeName: 'sv1', storageTier: 'ha' as const }],
    ['Local pinned, from HA', { affinity: { nodeAffinity: pinPreference('sv1'), podAffinity: HA_SHARED_VOLUME_AFFINITY } }, { nodeName: 'sv2', storageTier: 'local' as const }],
    ['Local Auto unconstrained, from HA', { affinity: { podAffinity: HA_SHARED_VOLUME_AFFINITY } }, { nodeName: null, storageTier: 'local' as const }],
    ['a foreign required rule and an extra selector key', {
      affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [] }, ...pinPreference('sv4') } },
      nodeSelector: { [HOST]: 'sv4', 'e2e/other': 'x' },
    }, { nodeName: 'sv1', storageTier: 'ha' as const }],
  ])('converges in one patch: %s', (_name, spec, placement) => {
    const want = platformPodPlacement(placement);
    expect(sameScheduling(applied({ containers: [], priorityClassName: OVERHEAD, ...spec }, want), want)).toBe(true);
  });

  it('leaves an affinity kind it does not place alone', () => {
    const anti = { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: {}, topologyKey: HOST }] };
    const spec = { containers: [], affinity: { podAntiAffinity: anti, nodeAffinity: pinPreference('sv4') } };
    const body = schedulingPatch(schedulingOf(spec as never), platformPodPlacement({ nodeName: 'sv1', storageTier: 'local' })) as { spec: { template: { spec: unknown } } };
    expect((mergePatch(spec, body.spec.template.spec) as { affinity: unknown }).affinity).toEqual({ podAntiAffinity: anti });
  });
});

describe('runPlatformPodsFollow', () => {
  type Dep = { ns: string; name: string; spec: Record<string, unknown> };
  function cluster(rows: Array<{ namespace: string | null; nodeName: string | null; storageTier: string | null }>, deps: Dep[], failOnce = false) {
    const patches: Array<{ namespace: string; name: string; body: unknown }> = [];
    let failed = false;
    const k8s = {
      apps: {
        listDeploymentForAllNamespaces: async (a: { fieldSelector: string }) => ({
          items: deps.filter((d) => a.fieldSelector === `metadata.name=${d.name}`)
            .map((d) => ({ metadata: { name: d.name, namespace: d.ns }, spec: { template: { spec: { containers: [], ...d.spec } } } })),
        }),
        patchNamespacedDeployment: async (a: { namespace: string; name: string; body: unknown }) => {
          if (failOnce && !failed) { failed = true; throw new Error('admission refused'); }
          patches.push(a);
          return {};
        },
      },
    };
    const db = { select: () => ({ from: () => ({ where: async () => rows }) }) };
    return { k8s: k8s as never, db: db as never, patches };
  }
  const log = { info: vi.fn(), warn: vi.fn() };
  beforeEach(() => { resetFollowMemory(); log.info.mockClear(); log.warn.mockClear(); });

  it('★ gives an HA tenant\'s tunnel server the tenant\'s preferences, and drops the old server\'s pin', async () => {
    // Production: the tenant moved off sv4 and went Auto; its tunnel server kept preferring sv4.
    const { k8s, db, patches } = cluster(
      [{ namespace: 'tenant-acme', nodeName: null, storageTier: 'ha' }],
      [{ ns: 'tenant-acme', name: 'private-worker-server', spec: { priorityClassName: OVERHEAD, affinity: { nodeAffinity: pinPreference('sv4') } } }],
    );
    const r = await runPlatformPodsFollow({ db, k8s, log });
    expect(r).toEqual({ checked: 1, patched: ['tenant-acme/private-worker-server'] });
    expect(patches[0]!.body).toEqual({ spec: { template: { spec: {
      affinity: { nodeAffinity: null, podAffinity: whole(HA_SHARED_VOLUME_AFFINITY) }, nodeSelector: null, priorityClassName: OVERHEAD,
    } } } });
  });

  it('moves a pinned Local tenant\'s proxies to its new server, and leaves matching ones alone', async () => {
    const { k8s, db, patches } = cluster(
      [{ namespace: 'tenant-a', nodeName: 'sv1', storageTier: 'local' }, { namespace: 'tenant-b', nodeName: 'sv2', storageTier: 'local' }],
      [
        { ns: 'tenant-a', name: 'ziti-tunneler', spec: { priorityClassName: OVERHEAD, nodeSelector: { [HOST]: 'sv4' } } },
        { ns: 'tenant-b', name: 'zrok-frontdoor', spec: { priorityClassName: OVERHEAD, nodeSelector: { [HOST]: 'sv2' } } },
      ],
    );
    const r = await runPlatformPodsFollow({ db, k8s, log });
    expect(r).toEqual({ checked: 2, patched: ['tenant-a/ziti-tunneler'] });
    expect(patches).toHaveLength(1);
  });

  it('ignores Deployments of those names outside tenant namespaces, and unconstrained Auto Local pods', async () => {
    const { k8s, db, patches } = cluster(
      [{ namespace: 'tenant-auto', nodeName: null, storageTier: 'local' }],
      [
        { ns: 'platform', name: 'private-worker-server', spec: { nodeSelector: { [HOST]: 'sv1' } } },
        { ns: 'tenant-auto', name: 'private-worker-server', spec: {} },
      ],
    );
    expect(await runPlatformPodsFollow({ db, k8s, log })).toEqual({ checked: 0, patched: [] });
    expect(patches).toEqual([]);
  });

  it('★ re-pins an unpinned Local tenant\'s proxy to its data node, and leaves it during a copy', async () => {
    // A drain or unpin: tenants.node_name cleared, the pod still names the server left.
    const rows = [{ namespace: 'tenant-a', nodeName: null, storageTier: 'local' }];
    const deps = [{ ns: 'tenant-a', name: 'ziti-tunneler', spec: { priorityClassName: OVERHEAD, nodeSelector: { [HOST]: 'sv4' } } }];
    vi.mocked(resolveAutoPlacement).mockResolvedValueOnce({ nodeName: null, storageTier: 'local' });
    const copying = cluster(rows, deps);
    expect(await runPlatformPodsFollow({ db: copying.db, k8s: copying.k8s, log })).toEqual({ checked: 1, patched: [] });
    vi.mocked(resolveAutoPlacement).mockResolvedValueOnce({ nodeName: 'sv1', storageTier: 'local' });
    const settled = cluster(rows, deps);
    expect((await runPlatformPodsFollow({ db: settled.db, k8s: settled.k8s, log })).patched).toEqual(['tenant-a/ziti-tunneler']);
    expect(settled.patches[0]!.body).toEqual({ spec: { template: { spec: {
      affinity: { nodeAffinity: null, podAffinity: null }, nodeSelector: { [HOST]: 'sv1' }, priorityClassName: OVERHEAD,
    } } } });
  });

  it('strips HA leftovers from an Auto Local tenant even during a copy', async () => {
    vi.mocked(resolveAutoPlacement).mockResolvedValueOnce({ nodeName: null, storageTier: 'local' });
    const { k8s, db, patches } = cluster(
      [{ namespace: 'tenant-was-ha', nodeName: null, storageTier: 'local' }],
      [{ ns: 'tenant-was-ha', name: 'zrok-frontdoor', spec: { priorityClassName: OVERHEAD, affinity: { podAffinity: HA_SHARED_VOLUME_AFFINITY } } }],
    );
    await runPlatformPodsFollow({ db, k8s, log });
    expect(patches[0]!.body).toEqual({ spec: { template: { spec: {
      affinity: { nodeAffinity: null, podAffinity: null }, nodeSelector: null, priorityClassName: OVERHEAD,
    } } } });
  });

  it('places an HA leftover on an Auto Local tenant where its data is', async () => {
    vi.mocked(resolveAutoPlacement).mockResolvedValueOnce({ nodeName: 'sv3', storageTier: 'local' });
    const { k8s, db, patches } = cluster(
      [{ namespace: 'tenant-was-ha', nodeName: null, storageTier: 'local' }],
      [{ ns: 'tenant-was-ha', name: 'private-worker-server', spec: { priorityClassName: OVERHEAD, affinity: { podAffinity: HA_SHARED_VOLUME_AFFINITY } } }],
    );
    await runPlatformPodsFollow({ db, k8s, log });
    expect(patches[0]!.body).toEqual({ spec: { template: { spec: {
      affinity: { nodeAffinity: null, podAffinity: null }, nodeSelector: { [HOST]: 'sv3' }, priorityClassName: OVERHEAD,
    } } } });
  });

  it('places the other Deployments when one patch is refused', async () => {
    const { k8s, db, patches } = cluster(
      [{ namespace: 'tenant-a', nodeName: 'sv1', storageTier: 'local' }, { namespace: 'tenant-b', nodeName: 'sv1', storageTier: 'local' }],
      [
        { ns: 'tenant-a', name: 'private-worker-server', spec: { nodeSelector: { [HOST]: 'sv4' } } },
        { ns: 'tenant-b', name: 'private-worker-server', spec: { nodeSelector: { [HOST]: 'sv4' } } },
      ],
      true,
    );
    expect((await runPlatformPodsFollow({ db, k8s, log })).patched).toEqual(['tenant-b/private-worker-server']);
    expect(patches).toHaveLength(1);
  });

  it('warns once about a refused patch and tries again next pass', async () => {
    const rows = [{ namespace: 'tenant-acme', nodeName: 'sv1', storageTier: 'local' }];
    const deps = [{ ns: 'tenant-acme', name: 'private-worker-server', spec: { nodeSelector: { [HOST]: 'sv4' } } }];
    const first = cluster(rows, deps, true);
    expect((await runPlatformPodsFollow({ db: first.db, k8s: first.k8s, log })).patched).toEqual([]);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const second = cluster(rows, deps);
    expect((await runPlatformPodsFollow({ db: second.db, k8s: second.k8s, log })).patched).toEqual(['tenant-acme/private-worker-server']);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

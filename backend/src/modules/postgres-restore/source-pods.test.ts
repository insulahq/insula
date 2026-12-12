import { describe, it, expect, vi, afterEach } from 'vitest';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { stopSourcePods, describeStoppedPods, SOURCE_POD_GRACE_SECONDS } from './source-pods.js';

const pod = (name: string, cluster: string) => ({ metadata: { name, labels: { 'cnpg.io/cluster': cluster } } });

/**
 * A pod API where a deleted pod stays listed for `listsBeforeGone` more lists
 * (the kubelet stopping it), then disappears.
 */
function fakeCluster(initial: ReturnType<typeof pod>[], listsBeforeGone = 1) {
  const live = new Map(initial.map((p) => [p.metadata.name, p]));
  const countdown = new Map<string, number>();
  const listNamespacedPod = vi.fn(async (_a: { namespace: string; labelSelector?: string }) => {
    for (const [name, left] of countdown) {
      if (left <= 0) { live.delete(name); countdown.delete(name); } else countdown.set(name, left - 1);
    }
    return { items: [...live.values()] };
  });
  const deleteNamespacedPod = vi.fn(async (a: { name: string; namespace: string; gracePeriodSeconds?: number }) => {
    if (!live.has(a.name)) throw Object.assign(new Error('not found'), { code: 404 });
    if (a.gracePeriodSeconds === 0) { live.delete(a.name); countdown.delete(a.name); return {}; }
    if (!countdown.has(a.name)) countdown.set(a.name, listsBeforeGone);
    return {};
  });
  const k8s = { core: { listNamespacedPod, deleteNamespacedPod } } as unknown as K8sClients;
  return { k8s, listNamespacedPod, deleteNamespacedPod };
}

const instant = { sleep: async () => undefined };

describe('stopSourcePods', () => {
  afterEach(() => vi.restoreAllMocks());

  it('never deletes with a zero grace period: the pod network must outlive the containers', async () => {
    const { k8s, deleteNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db'), pod('system-db-2', 'system-db')]);
    await stopSourcePods(k8s, 'platform', 'system-db', instant);
    expect(SOURCE_POD_GRACE_SECONDS).toBeGreaterThan(0);
    expect(deleteNamespacedPod).toHaveBeenCalledTimes(2);
    for (const [arg] of deleteNamespacedPod.mock.calls) {
      expect(arg.gracePeriodSeconds).toBe(SOURCE_POD_GRACE_SECONDS);
      expect(arg.namespace).toBe('platform');
    }
  });

  it('selects the cluster by label and leaves other pods alone', async () => {
    const { k8s, listNamespacedPod, deleteNamespacedPod } = fakeCluster([
      pod('system-db-1', 'system-db'),
      pod('crowdsec-db-1', 'crowdsec-db'),
    ]);
    const res = await stopSourcePods(k8s, 'platform', 'system-db', instant);
    expect(listNamespacedPod.mock.calls[0]?.[0]).toEqual({ namespace: 'platform', labelSelector: 'cnpg.io/cluster=system-db' });
    expect(deleteNamespacedPod.mock.calls.map(([a]) => a.name)).toEqual(['system-db-1']);
    expect(res).toEqual({ deleted: ['system-db-1'], forced: [], remaining: [] });
  });

  it('waits until the deleted pods are gone', async () => {
    const { k8s, listNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')], 3);
    const res = await stopSourcePods(k8s, 'platform', 'system-db', instant);
    expect(res.remaining).toEqual([]);
    // one list to find the pods, then a poll per tick until the countdown ran out
    expect(listNamespacedPod).toHaveBeenCalledTimes(5);
  });

  it('force-deletes a pod still there at the deadline (a dead node never confirms the stop)', async () => {
    const { k8s, deleteNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')], 1_000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let t = 0;
    const res = await stopSourcePods(k8s, 'platform', 'system-db', {
      timeoutMs: 10_000,
      now: () => t,
      sleep: async (ms) => { t += ms; },
    });
    expect(t).toBe(10_000);
    expect(deleteNamespacedPod.mock.calls.map(([a]) => a.gracePeriodSeconds)).toEqual([SOURCE_POD_GRACE_SECONDS, 0]);
    expect(res).toEqual({ deleted: ['system-db-1'], forced: ['system-db-1'], remaining: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('force-deleting: system-db-1'));
  });

  it('names a pod not even a force delete removed', async () => {
    const { k8s, deleteNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')], 1_000);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const real = deleteNamespacedPod.getMockImplementation()!;
    deleteNamespacedPod.mockImplementation(async (a) => {
      if (a.gracePeriodSeconds === 0) throw Object.assign(new Error('forbidden'), { code: 403 });
      return real(a);
    });
    let t = 0;
    const res = await stopSourcePods(k8s, 'platform', 'system-db', { timeoutMs: 3_000, now: () => t, sleep: async (ms) => { t += ms; } });
    expect(res).toEqual({ deleted: ['system-db-1'], forced: [], remaining: ['system-db-1'] });
  });

  it('treats a pod already gone as stopped and does not wait for it', async () => {
    const { k8s, deleteNamespacedPod, listNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')]);
    deleteNamespacedPod.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 404 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await stopSourcePods(k8s, 'platform', 'system-db', instant);
    expect(res).toEqual({ deleted: [], forced: [], remaining: [] });
    expect(listNamespacedPod).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('waits for a pod whose delete failed and then force-deletes it: a failed delete is not a stop', async () => {
    const { k8s, deleteNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')]);
    deleteNamespacedPod.mockRejectedValueOnce(Object.assign(new Error('etcd timeout'), { code: 500 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let t = 0;
    const res = await stopSourcePods(k8s, 'platform', 'system-db', { timeoutMs: 5_000, now: () => t, sleep: async (ms) => { t += ms; } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not delete pod platform/system-db-1 (grace 5s): etcd timeout'));
    expect(res).toEqual({ deleted: [], forced: ['system-db-1'], remaining: [] });
  });

  it('a mix: one pod already gone, one stopped', async () => {
    const { k8s, deleteNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db'), pod('system-db-2', 'system-db')]);
    deleteNamespacedPod.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 404 }));
    const res = await stopSourcePods(k8s, 'platform', 'system-db', instant);
    expect(res).toEqual({ deleted: ['system-db-2'], forced: [], remaining: [] });
  });

  it('never throws on a rejection that is not an Error', async () => {
    const { k8s, deleteNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')]);
    deleteNamespacedPod.mockRejectedValueOnce(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let t = 0;
    await expect(stopSourcePods(k8s, 'platform', 'system-db', { timeoutMs: 3_000, now: () => t, sleep: async (ms) => { t += ms; } }))
      .resolves.toEqual({ deleted: [], forced: ['system-db-1'], remaining: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(grace 5s): undefined'));
  });

  it('says so when the pods cannot be listed, and never throws', async () => {
    const { k8s, listNamespacedPod, deleteNamespacedPod } = fakeCluster([]);
    listNamespacedPod.mockRejectedValueOnce(new Error('connection refused'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(stopSourcePods(k8s, 'platform', 'system-db', instant)).resolves.toEqual({ deleted: [], forced: [], remaining: [] });
    expect(deleteNamespacedPod).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not list the pods of platform/system-db'));
  });

  it('keeps waiting through a failed poll', async () => {
    const { k8s, listNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')], 1);
    const real = listNamespacedPod.getMockImplementation()!;
    listNamespacedPod
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockImplementation(real);
    const res = await stopSourcePods(k8s, 'platform', 'system-db', instant);
    expect(res.remaining).toEqual([]);
  });

  it('does not count a pod as gone when listing keeps failing', async () => {
    const { k8s, listNamespacedPod } = fakeCluster([pod('system-db-1', 'system-db')], 0);
    const real = listNamespacedPod.getMockImplementation()!;
    listNamespacedPod.mockImplementationOnce(real).mockRejectedValue(new Error('apiserver down'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let t = 0;
    const res = await stopSourcePods(k8s, 'platform', 'system-db', { timeoutMs: 3_000, now: () => t, sleep: async (ms) => { t += ms; } });
    expect(res.remaining).toEqual(['system-db-1']);
  });

  it('describes the result for the step log', () => {
    expect(describeStoppedPods({ deleted: ['a', 'b'], forced: [], remaining: [] })).toBe('pods stopped: 2');
    expect(describeStoppedPods({ deleted: ['a'], forced: ['b'], remaining: ['b'] }))
      .toBe('pods stopped: 1; force-deleted: b; not confirmed gone: b');
  });
});

describe('the PITR orchestrator', () => {
  it('stops the source pods through stopSourcePods, never with a zero grace period of its own', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('./service.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/gracePeriodSeconds:\s*0/);
    const deleteCluster = src.indexOf("plural: 'clusters', name: inputs.clusterName });\n    sourceDeleted = true;");
    const stop = src.indexOf('await stopSourcePods(deps.k8s, inputs.clusterNamespace, inputs.clusterName)');
    expect(deleteCluster).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(deleteCluster);
  });
});

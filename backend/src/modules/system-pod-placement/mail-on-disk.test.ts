import { describe, it, expect, afterEach, vi } from 'vitest';
import type * as k8s from '@kubernetes/client-node';
import { LIVE_SIZE_TTL_MS, mailOnDisk, readNodeFsCapacity, resetMailOnDiskMemory, type MailOnDiskDeps } from './mail-on-disk.js';
import type { NodeStandbyReport } from '../mail-admin/standby-reports.js';

const GIB = 1024 ** 3;

const report = (node: string, sizeBytes: number, reportedAt = '2026-12-07T16:00:00Z'): NodeStandbyReport =>
  ({ node, sizeBytes, fileCount: 900, durationSeconds: 2, reportedAt, ageSeconds: 60 });

const node = (name: string, opts: { hostname?: string; standby?: boolean; since?: string } = {}) => ({
  metadata: {
    name,
    labels: {
      'kubernetes.io/hostname': opts.hostname ?? name,
      ...(opts.standby ? { 'insula.host/mail-standby': 'true' } : {}),
    },
    annotations: opts.since ? { 'insula.host/mail-standby-since': opts.since } : {},
  },
});

function deps(over: Partial<MailOnDiskDeps> = {}): MailOnDiskDeps & { measured: () => number } {
  let calls = 0;
  return {
    measureLive: async () => { calls++; return 60 * GIB; },
    reports: async () => [],
    activeNode: async () => 'a',
    fsCapacity: async () => 500 * GIB,
    ...over,
    measured: () => calls,
  };
}

describe('mailOnDisk', () => {
  afterEach(() => resetMailOnDiskMemory());

  it('is empty when there is no mail store and no standby', async () => {
    expect((await mailOnDisk([node('a')], deps({ activeNode: async () => null }))).size).toBe(0);
  });

  it('puts the live size on the active node and the full size on each standby', async () => {
    const d = deps({ reports: async () => [report('s', 20 * GIB)] });
    const map = await mailOnDisk([node('a'), node('s', { standby: true }), node('x')], d);
    expect([...map.entries()]).toEqual([
      ['a', { bytes: 60 * GIB, estimate: false, fsCapacity: 500 * GIB }],
      // Still copying: reserved for all of it.
      ['s', { bytes: 60 * GIB, estimate: false, fsCapacity: 500 * GIB }],
    ]);
  });

  it("takes a standby's own copy when it is larger than the live data", async () => {
    const map = await mailOnDisk([node('a'), node('s', { standby: true })], deps({ reports: async () => [report('s', 64 * GIB)] }));
    expect(map.get('s')?.bytes).toBe(64 * GIB);
  });

  it('maps the PVC hostname to the node name', async () => {
    const map = await mailOnDisk([node('sv1.example.test', { hostname: 'sv1' })], deps({ activeNode: async () => 'sv1' }));
    expect([...map.keys()]).toEqual(['sv1.example.test']);
  });

  it('measures the live data at most once an hour', async () => {
    let now = 1_000_000;
    const d = deps({ now: () => now });
    await mailOnDisk([node('a')], d);
    now += LIVE_SIZE_TTL_MS - 1;
    await mailOnDisk([node('a')], d);
    expect(d.measured()).toBe(1);
    now += 2;
    await mailOnDisk([node('a')], d);
    expect(d.measured()).toBe(2);
  });

  it("falls back to a standby's copy as an estimate when du fails", async () => {
    const failing = deps({ measureLive: async () => null, reports: async () => [report('s', 59 * GIB)] });
    const map = await mailOnDisk([node('a'), node('s', { standby: true })], failing);
    expect(map.get('a')).toEqual({ bytes: 59 * GIB, estimate: true, fsCapacity: 500 * GIB });
    expect(map.get('s')).toEqual({ bytes: 59 * GIB, estimate: true, fsCapacity: 500 * GIB });
  });

  it('takes the larger of the last measurement and the copies once the measurement is old', async () => {
    let now = 0;
    let ok = true;
    let copy = 50 * GIB;
    const flaky = deps({
      now: () => now,
      measureLive: async () => (ok ? 60 * GIB : null),
      reports: async () => [report('s', copy)],
    });
    const nodes = [node('a'), node('s', { standby: true })];
    expect((await mailOnDisk(nodes, flaky)).get('a')).toMatchObject({ bytes: 60 * GIB, estimate: false });
    ok = false;
    now += LIVE_SIZE_TTL_MS + 1;
    expect((await mailOnDisk(nodes, flaky)).get('a')).toMatchObject({ bytes: 60 * GIB, estimate: true });
    copy = 63 * GIB;
    expect((await mailOnDisk(nodes, flaky)).get('a')).toMatchObject({ bytes: 63 * GIB, estimate: true });
  });

  it('marks the size unknown when nothing measures it', async () => {
    const map = await mailOnDisk([node('a'), node('s', { standby: true })], deps({ measureLive: async () => { throw new Error('exec refused'); } }));
    expect(map.get('a')?.bytes).toBeNull();
    expect(map.get('s')?.bytes).toBeNull();
  });

  it('ignores a copy reported before the node became a standby again', async () => {
    const d = deps({
      activeNode: async () => null,
      reports: async () => [report('s', 40 * GIB, '2026-10-22T09:03:10Z')],
    });
    const map = await mailOnDisk([node('s', { standby: true, since: '2026-12-01T00:00:00Z' })], d);
    expect(map.get('s')?.bytes).toBeNull();
  });

  it('reads a report filed under the hostname', async () => {
    const d = deps({ activeNode: async () => null, reports: async () => [report('sv3', 60 * GIB)] });
    const map = await mailOnDisk([node('sv3.example.test', { hostname: 'sv3', standby: true })], d);
    expect(map.get('sv3.example.test')?.bytes).toBe(60 * GIB);
  });

  it('keeps going without a filesystem size', async () => {
    const map = await mailOnDisk([node('a')], deps({ fsCapacity: async () => { throw new Error('proxy refused'); } }));
    expect(map.get('a')).toEqual({ bytes: 60 * GIB, estimate: false, fsCapacity: null });
  });

  it('fails when the mail PVC names a node the cluster does not have', async () => {
    await expect(mailOnDisk([node('a')], deps({ activeNode: async () => 'gone' }))).rejects.toThrow('gone');
  });

  it('fails when the active mail node cannot be read', async () => {
    await expect(mailOnDisk([node('a')], deps({ activeNode: async () => { throw new Error('timeout'); } }))).rejects.toThrow('timeout');
  });
});

describe('readNodeFsCapacity', () => {
  const core = (res: unknown) => ({ connectGetNodeProxyWithPath: vi.fn(async () => res) }) as unknown as k8s.CoreV1Api;

  it("reads kubelet's nodefs capacity, as an object or as text", async () => {
    expect(await readNodeFsCapacity(core({ node: { fs: { capacityBytes: 160_980_459_520 } } }), 'n')).toBe(160_980_459_520);
    expect(await readNodeFsCapacity(core(JSON.stringify({ node: { fs: { capacityBytes: 42 } } })), 'n')).toBe(42);
  });

  it('is null when the summary has no size', async () => {
    expect(await readNodeFsCapacity(core({ node: {} }), 'n')).toBeNull();
    expect(await readNodeFsCapacity({} as k8s.CoreV1Api, 'n')).toBeNull();
  });
});

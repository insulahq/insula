import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  diskChanges, reconcileDiskReserve, reserveChange, resetDiskReserveMemory, serverReserveBytes, workerReserveBytes,
} from './disk-reserve.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';

const GIB = 1024 ** 3;
const GB = 1000 ** 3;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('serverReserveBytes', () => {
  it('is 10 % of the disk plus 20 GiB on a real server disk', () => {
    // Two production server disks, byte for byte as Longhorn reported them.
    expect(serverReserveBytes(160_980_459_520)).toBe(37_572_882_432);
    expect(serverReserveBytes(675_092_836_352)).toBe(88_984_120_115);
  });

  it("never exceeds Longhorn's own 30 % on a small disk", () => {
    expect(serverReserveBytes(40 * GB)).toBe(Math.floor((40 * GB * 30) / 100));
  });

  it('is 0 for a disk Longhorn has not measured', () => {
    expect(serverReserveBytes(0)).toBe(0);
    expect(serverReserveBytes(Number.NaN)).toBe(0);
  });

  it("matches bootstrap.sh's longhorn_reservation_bytes byte for byte", () => {
    const sizes = [20, 40, 80, 100, 200, 500, 512, 1000, 2000, 4000].map((g) => g * GB)
      .concat([160_980_459_520, 675_092_836_352, 539_029_299_200]);
    const script = `source scripts/bootstrap.sh >/dev/null 2>&1; for b in ${sizes.join(' ')}; do longhorn_reservation_bytes "$b"; echo; done`;
    const run = spawnSync('bash', ['-c', script], { cwd: repoRoot, encoding: 'utf8' });
    expect(run.status).toBe(0);
    const fromBash = run.stdout.trim().split('\n').map(Number);
    expect(fromBash).toEqual(sizes.map(serverReserveBytes));
  });
});

describe('reserveChange', () => {
  const max = 675_092_836_352;
  const thirty = Math.floor((max * 30) / 100);

  it("lowers a server disk still on Longhorn's 30 % default", () => {
    expect(reserveChange('server', max, thirty)).toBe(serverReserveBytes(max));
  });

  it('leaves a server disk within 1 GiB of the rule', () => {
    expect(reserveChange('server', max, serverReserveBytes(max) + GIB)).toBeNull();
    expect(reserveChange('server', max, serverReserveBytes(max))).toBeNull();
  });

  it('never raises a server reserve an operator set lower', () => {
    expect(reserveChange('server', max, 10 * GIB)).toBeNull();
  });

  it('keeps a server reserve an operator raised above the rule', () => {
    expect(reserveChange('server', max, 150 * GIB)).toBeNull();
  });

  it("follows Longhorn's configured default percentage", () => {
    const forty = Math.floor((max * 40) / 100);
    expect(reserveChange('server', max, forty, 40)).toBe(serverReserveBytes(max));
    expect(reserveChange('server', max, thirty, 40)).toBeNull();
  });

  it('never raises a default that is already below the rule', () => {
    expect(reserveChange('server', max, Math.floor((max * 10) / 100), 10)).toBeNull();
  });

  it('keeps the worker rule, 10 % in either direction', () => {
    expect(reserveChange('worker', max, thirty)).toBe(workerReserveBytes(max));
    expect(reserveChange('worker', max, 0)).toBe(workerReserveBytes(max));
    expect(reserveChange('worker', max, workerReserveBytes(max))).toBeNull();
  });

  it('leaves a disk with no size alone', () => {
    expect(reserveChange('server', 0, thirty)).toBeNull();
  });
});

describe('diskChanges', () => {
  it('lists only the disks that need a new reserve', () => {
    const max = 200 * GB;
    const changes = diskChanges('server', {
      spec: { disks: { a: { storageReserved: Math.floor((max * 30) / 100) }, b: { storageReserved: serverReserveBytes(max) }, c: { storageReserved: 99 } } },
      status: { diskStatus: { a: { storageMaximum: max }, b: { storageMaximum: max } } },
    });
    expect(changes).toEqual([{ diskId: 'a', max, from: Math.floor((max * 30) / 100), to: serverReserveBytes(max) }]);
  });
});

interface FakeNode { readonly name: string; readonly role?: 'server' | 'worker'; readonly max: number; readonly reserved: number }

function fakeK8s(nodes: readonly FakeNode[], opts: { listError?: { code: number }; patchError?: string; defaultPct?: string | null | 403; extraDisk?: boolean } = {}) {
  const patches: Array<{ name: string; body: unknown }> = [];
  const k8s = {
    core: {
      listNode: async () => ({
        items: nodes.map((n) => ({ metadata: { name: n.name, labels: n.role ? { 'insula.host/node-role': n.role } : {} } })),
      }),
    },
    custom: {
      listNamespacedCustomObject: async () => {
        if (opts.listError) throw Object.assign(new Error('list failed'), opts.listError);
        return {
          items: nodes.map((n) => ({
            metadata: { name: n.name },
            spec: {
              disks: {
                [`disk-${n.name}`]: { storageReserved: n.reserved },
                ...(opts.extraDisk ? { [`extra-${n.name}`]: { storageReserved: serverReserveBytes(n.max) } } : {}),
              },
            },
            status: {
              diskStatus: {
                [`disk-${n.name}`]: { storageMaximum: n.max },
                ...(opts.extraDisk ? { [`extra-${n.name}`]: { storageMaximum: n.max } } : {}),
              },
            },
          })),
        };
      },
      getNamespacedCustomObject: async () => {
        if (opts.defaultPct === null) throw Object.assign(new Error('not found'), { code: 404 });
        if (opts.defaultPct === 403) throw Object.assign(new Error('forbidden'), { code: 403 });
        return { value: opts.defaultPct ?? '30' };
      },
      patchNamespacedCustomObject: async (a: { name: string; body: unknown }) => {
        if (opts.patchError && a.name === opts.patchError) throw new Error('forbidden');
        patches.push({ name: a.name, body: a.body });
        return {};
      },
    },
  } as unknown as K8sClients;
  return { k8s, patches };
}

describe('reconcileDiskReserve', () => {
  afterEach(() => { vi.restoreAllMocks(); resetDiskReserveMemory(); });
  const max = 675_092_836_352;
  const thirty = Math.floor((max * 30) / 100);

  it('brings a later-joined server off the 30 % default and keeps the worker rule', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { k8s, patches } = fakeK8s([
      { name: 's1', role: 'server', max, reserved: serverReserveBytes(max) },
      { name: 's4', role: 'server', max, reserved: thirty },
      { name: 'w1', role: 'worker', max, reserved: thirty },
      { name: 'unlabelled', max, reserved: workerReserveBytes(max) },
    ]);
    const res = await reconcileDiskReserve(k8s);
    expect(res).toEqual({ patched: 2, errors: [] });
    expect(patches).toEqual([
      { name: 's4', body: { spec: { disks: { 'disk-s4': { storageReserved: serverReserveBytes(max) } } } } },
      { name: 'w1', body: { spec: { disks: { 'disk-w1': { storageReserved: workerReserveBytes(max) } } } } },
    ]);
  });

  it('is quiet when Longhorn is not installed', async () => {
    const { k8s, patches } = fakeK8s([{ name: 's1', role: 'server', max, reserved: thirty }], { listError: { code: 404 } });
    expect(await reconcileDiskReserve(k8s)).toEqual({ patched: 0, errors: [] });
    expect(patches).toEqual([]);
  });

  it('patches only the disk that needs it on a node with several', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { k8s, patches } = fakeK8s([{ name: 's4', role: 'server', max, reserved: thirty }], { extraDisk: true });
    await reconcileDiskReserve(k8s);
    expect(patches).toEqual([{ name: 's4', body: { spec: { disks: { 'disk-s4': { storageReserved: serverReserveBytes(max) } } } } }]);
  });

  it('leaves a server disk with no reserve set, and one an operator raised', async () => {
    const { k8s, patches } = fakeK8s([
      { name: 's1', role: 'server', max, reserved: 0 },
      { name: 's2', role: 'server', max, reserved: 150 * GIB },
    ]);
    expect(await reconcileDiskReserve(k8s)).toEqual({ patched: 0, errors: [] });
    expect(patches).toEqual([]);
  });

  it("reads Longhorn's default percentage, and assumes 30 % when it cannot", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const forty = Math.floor((max * 40) / 100);
    const set40 = fakeK8s([{ name: 's1', role: 'server', max, reserved: forty }], { defaultPct: '40' });
    expect((await reconcileDiskReserve(set40.k8s)).patched).toBe(1);
    const unreadable = fakeK8s([{ name: 's1', role: 'server', max, reserved: thirty }], { defaultPct: null });
    expect((await reconcileDiskReserve(unreadable.k8s)).patched).toBe(1);
  });

  it('says once when the setting cannot be read, and leaves a disk off the assumed 30 %', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forty = Math.floor((max * 40) / 100);
    const { k8s, patches } = fakeK8s([{ name: 's1', role: 'server', max, reserved: forty }], { defaultPct: 403 });
    await reconcileDiskReserve(k8s);
    await reconcileDiskReserve(k8s);
    expect(patches).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('forbidden');
  });

  it('reports a list error other than 404', async () => {
    const { k8s } = fakeK8s([{ name: 's1', role: 'server', max, reserved: thirty }], { listError: { code: 403 } });
    expect(await reconcileDiskReserve(k8s)).toEqual({ patched: 0, errors: ['list longhorn nodes: list failed'] });
  });

  it('reports a refused patch and goes on with the other nodes', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { k8s, patches } = fakeK8s([
      { name: 's3', role: 'server', max, reserved: thirty },
      { name: 's4', role: 'server', max, reserved: thirty },
    ], { patchError: 's3' });
    const res = await reconcileDiskReserve(k8s);
    expect(res.patched).toBe(1);
    expect(res.errors).toEqual(['patch disk reserve on s3: forbidden']);
    expect(patches.map((p) => p.name)).toEqual(['s4']);
  });
});

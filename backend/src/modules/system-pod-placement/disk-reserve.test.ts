import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  DISK_RESERVE_ANNOTATION, appliedReserves, diskChanges, mailNotCounted, mailReserveBytes, reconcileDiskReserve,
  reserveChange, resetDiskReserveMemory, serverReserveBytes, workerReserveBytes,
} from './disk-reserve.js';
import { resetMailOnDiskMemory, type MailOnDiskDeps } from './mail-on-disk.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';

const GIB = 1024 ** 3;
const GB = 1000 ** 3;
/** The merge patch the reconciler sends for one disk. */
const patchBody = (diskId: string, reserved: number, mail = 0, others: Record<string, unknown> = {}) => ({
  metadata: { annotations: { [DISK_RESERVE_ANNOTATION]: JSON.stringify({ ...others, [diskId]: { reserved, mail } }) } },
  spec: { disks: { [diskId]: { storageReserved: reserved } } },
});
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

  describe('with mail data on the disk', () => {
    // A production mail standby: a 150 GiB disk holding a 60 GiB copy.
    const small = 160_980_459_520;
    const rule = serverReserveBytes(small);
    const mail = mailReserveBytes(64_488_944_422);

    it('reserves the rule plus the mail data, from the rule or from the default', () => {
      expect(reserveChange('server', small, rule, 30, mail)).toBe(rule + mail);
      expect(reserveChange('server', small, Math.floor((small * 30) / 100), 30, mail)).toBe(rule + mail);
    });

    it('follows the mail data from the value it last wrote, but not over 5 % of it', () => {
      expect(reserveChange('server', small, rule + mail, 30, mail + 2 * GIB, rule + mail)).toBeNull();
      expect(reserveChange('server', small, rule + mail, 30, mail + 4 * GIB, rule + mail)).toBe(rule + mail + 4 * GIB);
    });

    it('goes back to the rule when the mail data leaves the node', () => {
      expect(reserveChange('server', small, rule + mail, 30, 0, rule + mail)).toBe(rule);
    });

    it('leaves a reserve an operator set, mail data or not', () => {
      expect(reserveChange('server', small, 50 * GIB, 30, mail, rule + mail)).toBeNull();
      expect(reserveChange('server', small, 50 * GIB, 30, mail)).toBeNull();
    });

    it('never reserves more than the disk', () => {
      expect(reserveChange('server', small, rule, 30, 200 * GIB)).toBe(small);
    });

    it('adds the mail data to the worker rule', () => {
      expect(reserveChange('worker', max, workerReserveBytes(max), 30, mail)).toBe(workerReserveBytes(max) + mail);
    });
  });
});

describe('mailNotCounted', () => {
  const lh = { status: { diskStatus: { root: { storageMaximum: 100 } } } };
  it('says why the mail data on a node is not counted', () => {
    expect(mailNotCounted(lh, { bytes: 5, estimate: false, fsCapacity: null })).toContain('cannot be read');
    expect(mailNotCounted(lh, { bytes: 5, estimate: false, fsCapacity: 99 })).toContain('no Longhorn disk');
    expect(mailNotCounted(lh, { bytes: 5, estimate: false, fsCapacity: 100 })).toBeNull();
    expect(mailNotCounted(lh, undefined)).toBeNull();
  });
});

describe('mailReserveBytes', () => {
  it('rounds up to a whole GiB', () => {
    expect(mailReserveBytes(64_488_944_422)).toBe(61 * GIB);
    expect(mailReserveBytes(1)).toBe(GIB);
    expect(mailReserveBytes(0)).toBe(0);
    expect(mailReserveBytes(Number.NaN)).toBe(0);
  });
});

describe('appliedReserves', () => {
  it('reads what the reconciler wrote and drops anything else', () => {
    expect(appliedReserves({ [DISK_RESERVE_ANNOTATION]: JSON.stringify({ a: { reserved: 5, mail: 2 }, b: { reserved: 'x' } }) }))
      .toEqual({ a: { reserved: 5, mail: 2 } });
    expect(appliedReserves({ [DISK_RESERVE_ANNOTATION]: 'not json' })).toEqual({});
    expect(appliedReserves({ [DISK_RESERVE_ANNOTATION]: '[1]' })).toEqual({});
    expect(appliedReserves(undefined)).toEqual({});
  });
});

describe('diskChanges', () => {
  it('lists only the disks that need a new reserve', () => {
    const max = 200 * GB;
    const changes = diskChanges('server', {
      spec: { disks: { a: { storageReserved: Math.floor((max * 30) / 100) }, b: { storageReserved: serverReserveBytes(max) }, c: { storageReserved: 99 } } },
      status: { diskStatus: { a: { storageMaximum: max }, b: { storageMaximum: max } } },
    });
    expect(changes).toEqual([{ diskId: 'a', max, from: Math.floor((max * 30) / 100), to: serverReserveBytes(max), mail: 0 }]);
  });

  describe('with mail data', () => {
    const rootMax = 160_980_459_520;
    const otherMax = 500 * GB;
    const node = (annotations?: Record<string, string>) => ({
      metadata: { annotations },
      spec: { disks: { root: { storageReserved: serverReserveBytes(rootMax) }, extra: { storageReserved: Math.floor((otherMax * 30) / 100) } } },
      status: { diskStatus: { root: { storageMaximum: rootMax }, extra: { storageMaximum: otherMax } } },
    });

    it('adds it to the disk on the filesystem that holds it, not to the others', () => {
      const changes = diskChanges('server', node(), 30, { bytes: 60 * GIB, estimate: false, fsCapacity: rootMax });
      expect(changes).toEqual([
        { diskId: 'root', max: rootMax, from: serverReserveBytes(rootMax), to: serverReserveBytes(rootMax) + 60 * GIB, mail: 60 * GIB },
        { diskId: 'extra', max: otherMax, from: Math.floor((otherMax * 30) / 100), to: serverReserveBytes(otherMax), mail: 0 },
      ]);
    });

    it('leaves the disk alone when the mail size is unknown', () => {
      expect(diskChanges('server', node(), 30, { bytes: null, estimate: false, fsCapacity: rootMax }).map((c) => c.diskId)).toEqual(['extra']);
    });

    it('leaves every disk alone when it cannot tell which one holds the mail data', () => {
      expect(diskChanges('server', node(), 30, { bytes: 60 * GIB, estimate: false, fsCapacity: null })).toEqual([]);
    });

    const at = (reserved: number, annotations?: Record<string, string>) => {
      const n = node(annotations);
      return { ...n, spec: { disks: { ...n.spec.disks, root: { storageReserved: reserved } } } };
    };
    const record = (reserved: number, mail: number) => ({ [DISK_RESERVE_ANNOTATION]: JSON.stringify({ root: { reserved, mail } }) });
    const withMail = serverReserveBytes(rootMax) + 60 * GIB;

    it('raises a reserve to an estimate, never lowers one to it', () => {
      const est = (bytes: number) => ({ bytes, estimate: true, fsCapacity: rootMax });
      expect(diskChanges('server', at(withMail, record(withMail, 60 * GIB)), 30, est(50 * GIB)).map((c) => c.diskId)).toEqual(['extra']);
      expect(diskChanges('server', at(withMail, record(withMail, 60 * GIB)), 30, est(70 * GIB))[0])
        .toMatchObject({ diskId: 'root', to: serverReserveBytes(rootMax) + 70 * GIB });
    });

    it('writes the record back when it was lost and the reserve is already right', () => {
      const exact = { bytes: 60 * GIB, estimate: false, fsCapacity: rootMax };
      expect(diskChanges('server', at(withMail), 30, exact)[0]).toEqual({ diskId: 'root', max: rootMax, from: withMail, to: withMail, mail: 60 * GIB });
      // With the record in place there is nothing to write.
      expect(diskChanges('server', at(withMail, record(withMail, 60 * GIB)), 30, exact).map((c) => c.diskId)).toEqual(['extra']);
    });

    it('keeps a mail part when the mail placement could not be read', () => {
      const withMail = node({ [DISK_RESERVE_ANNOTATION]: JSON.stringify({ root: { reserved: serverReserveBytes(rootMax) + 60 * GIB, mail: 60 * GIB } }) });
      const kept = { ...withMail, spec: { disks: { ...withMail.spec.disks, root: { storageReserved: serverReserveBytes(rootMax) + 60 * GIB } } } };
      expect(diskChanges('server', kept, 30, null).map((c) => c.diskId)).toEqual(['extra']);
      // Without a mail part on record the rule applies as usual.
      expect(diskChanges('server', node(), 30, null).map((c) => c.diskId)).toEqual(['extra']);
    });
  });
});

interface FakeNode {
  readonly name: string;
  readonly role?: 'server' | 'worker';
  readonly max: number;
  readonly reserved: number;
  /** On the Kubernetes node. */
  readonly labels?: Record<string, string>;
  /** On the Longhorn node. */
  readonly annotations?: Record<string, string>;
}

function fakeK8s(nodes: readonly FakeNode[], opts: { listError?: { code: number }; patchError?: string; defaultPct?: string | null | 403; extraDisk?: boolean } = {}) {
  const patches: Array<{ name: string; body: unknown }> = [];
  const k8s = {
    core: {
      listNode: async () => ({
        items: nodes.map((n) => ({
          metadata: { name: n.name, labels: { ...(n.role ? { 'insula.host/node-role': n.role } : {}), ...n.labels } },
        })),
      }),
    },
    custom: {
      listNamespacedCustomObject: async () => {
        if (opts.listError) throw Object.assign(new Error('list failed'), opts.listError);
        return {
          items: nodes.map((n) => ({
            metadata: { name: n.name, annotations: n.annotations },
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
    const res = await reconcileDiskReserve(k8s, null);
    expect(res).toEqual({ patched: 2, errors: [] });
    expect(patches).toEqual([
      { name: 's4', body: patchBody('disk-s4', serverReserveBytes(max)) },
      { name: 'w1', body: patchBody('disk-w1', workerReserveBytes(max)) },
    ]);
  });

  it('is quiet when Longhorn is not installed', async () => {
    const { k8s, patches } = fakeK8s([{ name: 's1', role: 'server', max, reserved: thirty }], { listError: { code: 404 } });
    expect(await reconcileDiskReserve(k8s, null)).toEqual({ patched: 0, errors: [] });
    expect(patches).toEqual([]);
  });

  it('patches only the disk that needs it on a node with several', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { k8s, patches } = fakeK8s([{ name: 's4', role: 'server', max, reserved: thirty }], { extraDisk: true });
    await reconcileDiskReserve(k8s, null);
    expect(patches).toEqual([{ name: 's4', body: patchBody('disk-s4', serverReserveBytes(max)) }]);
  });

  it('leaves a server disk with no reserve set, and one an operator raised', async () => {
    const { k8s, patches } = fakeK8s([
      { name: 's1', role: 'server', max, reserved: 0 },
      { name: 's2', role: 'server', max, reserved: 150 * GIB },
    ]);
    expect(await reconcileDiskReserve(k8s, null)).toEqual({ patched: 0, errors: [] });
    expect(patches).toEqual([]);
  });

  it("reads Longhorn's default percentage, and assumes 30 % when it cannot", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const forty = Math.floor((max * 40) / 100);
    const set40 = fakeK8s([{ name: 's1', role: 'server', max, reserved: forty }], { defaultPct: '40' });
    expect((await reconcileDiskReserve(set40.k8s, null)).patched).toBe(1);
    const unreadable = fakeK8s([{ name: 's1', role: 'server', max, reserved: thirty }], { defaultPct: null });
    expect((await reconcileDiskReserve(unreadable.k8s, null)).patched).toBe(1);
  });

  it('says once when the setting cannot be read, and leaves a disk off the assumed 30 %', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forty = Math.floor((max * 40) / 100);
    const { k8s, patches } = fakeK8s([{ name: 's1', role: 'server', max, reserved: forty }], { defaultPct: 403 });
    await reconcileDiskReserve(k8s, null);
    await reconcileDiskReserve(k8s, null);
    expect(patches).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('forbidden');
  });

  it('reports a list error other than 404', async () => {
    const { k8s } = fakeK8s([{ name: 's1', role: 'server', max, reserved: thirty }], { listError: { code: 403 } });
    expect(await reconcileDiskReserve(k8s, null)).toEqual({ patched: 0, errors: ['list longhorn nodes: list failed'] });
  });

  describe('with mail data', () => {
    afterEach(() => resetMailOnDiskMemory());
    // Production: a 500 GiB active mail node and a 150 GiB standby.
    const activeMax = 539_778_334_720;
    const standbyMax = 160_980_459_520;
    const deps = (over: Partial<MailOnDiskDeps> = {}): MailOnDiskDeps => ({
      measureLive: async () => 60 * GIB + 123,
      reports: async () => [{ node: 'sv3', sizeBytes: 64_488_944_422, fileCount: 927, durationSeconds: 2, reportedAt: '2026-12-07T16:23:40Z', ageSeconds: 60 }],
      activeNode: async () => 'sv1',
      fsCapacity: async (n) => (n === 'sv1' ? activeMax : standbyMax),
      ...over,
    });
    const cluster = () => fakeK8s([
      { name: 'sv1', role: 'server', max: activeMax, reserved: serverReserveBytes(activeMax) },
      { name: 'sv2', role: 'server', max: 335_000_000_000, reserved: serverReserveBytes(335_000_000_000) },
      { name: 'sv3', role: 'server', max: standbyMax, reserved: serverReserveBytes(standbyMax), labels: { 'insula.host/mail-standby': 'true' } },
    ]);

    it('adds the live data on the active node and the full copy on the standby', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { k8s, patches } = cluster();
      expect(await reconcileDiskReserve(k8s, deps())).toEqual({ patched: 2, errors: [] });
      expect(patches).toEqual([
        { name: 'sv1', body: patchBody('disk-sv1', serverReserveBytes(activeMax) + 61 * GIB, 61 * GIB) },
        { name: 'sv3', body: patchBody('disk-sv3', serverReserveBytes(standbyMax) + 61 * GIB, 61 * GIB) },
      ]);
      expect(log.mock.calls.map((c) => String(c[0]))).toContain(
        '[system-pod-placement] Longhorn disk reserve on server sv3: 35 GiB → 96 GiB of a 150 GiB disk (61 GiB of it mail data)',
      );
    });

    it("keeps the other disks' records when it writes one", async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const other = { 'disk-old': { reserved: 7, mail: 0 } };
      const { k8s, patches } = fakeK8s([
        { name: 'sv3', role: 'server', max: standbyMax, reserved: serverReserveBytes(standbyMax), labels: { 'insula.host/mail-standby': 'true' },
          annotations: { [DISK_RESERVE_ANNOTATION]: JSON.stringify(other) } },
      ]);
      await reconcileDiskReserve(k8s, deps({ activeNode: async () => null }));
      expect(patches).toEqual([{ name: 'sv3', body: patchBody('disk-sv3', serverReserveBytes(standbyMax) + 61 * GIB, 61 * GIB, other) }]);
    });

    it('says once per node when the mail data cannot be placed on a disk', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { k8s, patches } = cluster();
      const noFs = deps({ fsCapacity: async () => null });
      await reconcileDiskReserve(k8s, noFs);
      await reconcileDiskReserve(k8s, noFs);
      expect(patches).toEqual([]);
      expect(warn.mock.calls.map((c) => String(c[0])).sort()).toEqual([
        '[system-pod-placement] mail data on sv1: its filesystem size cannot be read, so its disk reserves are left as they are',
        '[system-pod-placement] mail data on sv3: its filesystem size cannot be read, so its disk reserves are left as they are',
      ]);
    });

    it('says once when it cannot tell where the mail data is, and leaves the mail parts', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const annotated = (name: string, reserved: number) => ({
        [DISK_RESERVE_ANNOTATION]: JSON.stringify({ [`disk-${name}`]: { reserved, mail: 61 * GIB } }),
      });
      const { k8s, patches } = fakeK8s([
        { name: 'sv1', role: 'server', max: activeMax, reserved: serverReserveBytes(activeMax) + 61 * GIB, annotations: annotated('sv1', serverReserveBytes(activeMax) + 61 * GIB) },
        { name: 'sv4', role: 'server', max: activeMax, reserved: Math.floor((activeMax * 30) / 100) },
      ]);
      const broken = deps({ activeNode: async () => { throw new Error('etcdserver: request timed out'); } });
      await reconcileDiskReserve(k8s, broken);
      await reconcileDiskReserve(k8s, broken);
      expect(patches.map((p) => p.name)).toEqual(['sv4', 'sv4']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('request timed out');
    });
  });

  it('reports a refused patch and goes on with the other nodes', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { k8s, patches } = fakeK8s([
      { name: 's3', role: 'server', max, reserved: thirty },
      { name: 's4', role: 'server', max, reserved: thirty },
    ], { patchError: 's3' });
    const res = await reconcileDiskReserve(k8s, null);
    expect(res.patched).toBe(1);
    expect(res.errors).toEqual(['patch disk reserve on s3: forbidden']);
    expect(patches.map((p) => p.name)).toEqual(['s4']);
  });
});

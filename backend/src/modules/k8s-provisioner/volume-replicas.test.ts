/**
 * The copy count and the HA node rule change in one patch: a second copy
 * Longhorn starts building at once must not land on a server that takes
 * pinned tenants only (tenant-placement/ha-copy-fence.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { patchTenantVolumeReplicas } from './service.js';
import { HA_COPIES_TAG } from '../tenant-placement/ha-copy-fence.js';
import type { K8sClients } from './k8s-client.js';

const lhNode = (name: string, tagged = true) => ({
  metadata: { name }, spec: { tags: tagged ? [HA_COPIES_TAG] : [], disks: { d: {} } }, status: { diskStatus: { d: {} } },
});

function cluster(nodeSelector: string[] | undefined, lhNodes = [lhNode('sv1'), lhNode('sv3'), lhNode('sv2', false)]) {
  const patch = vi.fn().mockResolvedValue({});
  const k8s = {
    core: { readNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({ spec: { volumeName: 'pvc-1' } }) },
    custom: {
      getNamespacedCustomObject: vi.fn().mockResolvedValue({ spec: nodeSelector === undefined ? {} : { nodeSelector } }),
      listNamespacedCustomObject: vi.fn().mockResolvedValue({ items: lhNodes }),
      patchNamespacedCustomObject: patch,
    },
  } as unknown as K8sClients;
  return { k8s, body: () => (patch.mock.calls[0]![0] as { body: unknown }).body };
}

describe('patchTenantVolumeReplicas', () => {
  it('★ two copies: the HA node rule comes with the count, and a host tag goes', async () => {
    const c = cluster(['node-sv1']);
    await patchTenantVolumeReplicas(c.k8s, 'tenant-a', 2);
    expect(c.body()).toEqual([
      { op: 'add', path: '/spec/nodeSelector', value: [HA_COPIES_TAG] },
      { op: 'replace', path: '/spec/numberOfReplicas', value: 2 },
    ]);
  });

  it('two copies with fewer than two servers ready to hold them: no HA rule (the placement tick adds it later), host tag still goes', async () => {
    const c = cluster(['node-sv1', 'custom'], [lhNode('sv1'), lhNode('sv2', false)]);
    await patchTenantVolumeReplicas(c.k8s, 'tenant-a', 2);
    expect(c.body()).toEqual([
      { op: 'add', path: '/spec/nodeSelector', value: ['custom'] },
      { op: 'replace', path: '/spec/numberOfReplicas', value: 2 },
    ]);
  });

  it('one copy: the HA rule goes, anything else stays', async () => {
    const c = cluster([HA_COPIES_TAG, 'custom']);
    await patchTenantVolumeReplicas(c.k8s, 'tenant-a', 1);
    expect(c.body()).toEqual([
      { op: 'add', path: '/spec/nodeSelector', value: ['custom'] },
      { op: 'replace', path: '/spec/numberOfReplicas', value: 1 },
    ]);
  });

  it('touches only the count when the selector is already right (or absent on one copy)', async () => {
    const ha = cluster([HA_COPIES_TAG]);
    await patchTenantVolumeReplicas(ha.k8s, 'tenant-a', 2);
    expect(ha.body()).toEqual([{ op: 'replace', path: '/spec/numberOfReplicas', value: 2 }]);
    const local = cluster(undefined);
    await patchTenantVolumeReplicas(local.k8s, 'tenant-a', 1);
    expect(local.body()).toEqual([{ op: 'replace', path: '/spec/numberOfReplicas', value: 1 }]);
  });
});

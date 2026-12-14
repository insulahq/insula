import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';

// The protected database folder (R48): an up-to-date template carries it.
const MASK_VOLUME = { name: 'database-mask', emptyDir: {} };
const MASK_MOUNT = { name: 'database-mask', mountPath: '/data/database', readOnly: true };
/** The scale-up from 0 stamps its own time (epoch ms) for the idle loop. */
const STARTED_NOW = { annotations: { 'insula.host/file-manager-started-at': expect.stringMatching(/^\d{13}$/) } };

function createMockK8sTenants(): K8sClients {
  const notFound = () => Object.assign(new Error('HTTP-Code: 404'), { statusCode: 404 });
  return {
    core: {
      readNamespacedService: vi.fn().mockRejectedValue(notFound()),
      createNamespacedService: vi.fn().mockResolvedValue({}),
      readNamespacedSecret: vi.fn().mockRejectedValue(notFound()),
      createNamespacedSecret: vi.fn().mockResolvedValue({}),
      listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
      deleteNamespacedService: vi.fn().mockResolvedValue({}),
    } as unknown as K8sClients['core'],
    apps: {
      readNamespacedDeployment: vi.fn().mockRejectedValue(notFound()),
      createNamespacedDeployment: vi.fn().mockResolvedValue({}),
      replaceNamespacedDeployment: vi.fn().mockResolvedValue({}),
      deleteNamespacedDeployment: vi.fn().mockResolvedValue({}),
      patchNamespacedDeployment: vi.fn().mockResolvedValue({}),
    } as unknown as K8sClients['apps'],
    rbac: {
      readNamespacedRole: vi.fn().mockRejectedValue(notFound()),
      createNamespacedRole: vi.fn().mockResolvedValue({}),
      createNamespacedRoleBinding: vi.fn().mockResolvedValue({}),
    } as unknown as K8sClients['rbac'],
    networking: {} as K8sClients['networking'],
  } as K8sClients;
}

describe('File Manager K8s Lifecycle', () => {
  let mockK8s: K8sClients;

  beforeEach(() => {
    mockK8s = createMockK8sTenants();
  });

  describe('ensureFileManagerRunning', () => {
    it('should create deployment and service if not exists', async () => {
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.core.createNamespacedService).toHaveBeenCalled();
      // M9: the sidecar never calls the k8s API — no SA token is mounted.
      const body = (mockK8s.apps.createNamespacedDeployment as unknown as { mock: { calls: Array<[{ body: { spec: { template: { spec: { automountServiceAccountToken?: boolean } } } } }]> } }).mock.calls[0][0].body;
      expect(body.spec.template.spec.automountServiceAccountToken).toBe(false);
    });

    it('creates the file manager with the database folder masked and the platform container beside it (R48)', async () => {
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      type Spec = { shareProcessNamespace?: boolean; initContainers: Array<{ name: string }>; containers: Array<{ name: string; volumeMounts: unknown[] }>; volumes: Array<{ name: string }> };
      const spec = (mockK8s.apps.createNamespacedDeployment as unknown as { mock: { calls: Array<[{ body: { spec: { template: { spec: Spec } } } }]> } }).mock.calls[0][0].body.spec.template.spec;
      expect(spec.containers.map((c) => c.name)).toEqual(['file-manager', 'platform-files']);
      expect(spec.containers[0].volumeMounts).toContainEqual(MASK_MOUNT);
      expect(spec.containers[1].volumeMounts).toEqual([{ name: 'tenant-storage', mountPath: '/data' }]);
      expect(spec.initContainers.map((c) => c.name)).toEqual(['protected-folder']);
      expect(spec.volumes.map((v) => v.name)).toContain('database-mask');
      expect(spec.shareProcessNamespace).toBeUndefined();
    });

    it('recreates a file manager created before the protected folder (R48)', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }],
          containers: [{ image: 'file-manager:latest', securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
    });


    describe('placement on the tenant data node', () => {
      // A file manager started for a stopped tenant used to go wherever the
      // scheduler liked; Longhorn data locality then copied the tenant's whole
      // volume to that node. It now starts where the data is.
      const withLonghorn = (replicaNodes: string[]) => {
        (mockK8s.core as unknown as Record<string, unknown>).readNamespacedPersistentVolumeClaim =
          vi.fn().mockResolvedValue({ spec: { volumeName: 'pvc-x' } });
        (mockK8s as unknown as Record<string, unknown>).custom = {
          listNamespacedCustomObject: vi.fn().mockResolvedValue({
            items: replicaNodes.map((n) => ({ spec: { nodeID: n }, status: { currentState: 'stopped' } })),
          }),
        };
      };
      const createdNodeSelector = () => (mockK8s.apps.createNamespacedDeployment as unknown as {
        mock: { calls: Array<[{ body: { spec: { template: { spec: { nodeSelector?: Record<string, string> } } } } }]> };
      }).mock.calls[0][0].body.spec.template.spec.nodeSelector;
      const fullSpec = (replicas: number, nodeSelector?: Record<string, string>) => ({
        spec: { replicas, template: { spec: {
          ...(nodeSelector ? { nodeSelector } : {}),
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });

      it('creates a new file manager on the node holding the single replica', async () => {
        withLonghorn(['node-a']);
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
        expect(createdNodeSelector()).toEqual({ 'kubernetes.io/hostname': 'node-a' });
      });

      it('an explicit target node still wins', async () => {
        withLonghorn(['node-a']);
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 0, 'node-c');
        expect(createdNodeSelector()).toEqual({ 'kubernetes.io/hostname': 'node-c' });
      });

      it('stays unpinned for an HA volume with replicas on several nodes', async () => {
        withLonghorn(['node-a', 'node-b']);
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
        expect(createdNodeSelector()).toBeUndefined();
      });

      it('re-points a scaled-to-zero file manager at the data node in the scale-up patch', async () => {
        withLonghorn(['node-b']);
        (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(fullSpec(0, { 'kubernetes.io/hostname': 'node-a' }));
        (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 1);
        expect(mockK8s.apps.deleteNamespacedDeployment).not.toHaveBeenCalled();
        const patch = (mockK8s.apps.patchNamespacedDeployment as unknown as { mock: { calls: Array<[{ body: unknown }]> } }).mock.calls[0][0].body;
        expect(patch).toEqual({ metadata: STARTED_NOW, spec: { replicas: 1, template: { spec: { nodeSelector: { 'kubernetes.io/hostname': 'node-b' } } } } });
      });

      it('moves it to a node holding a copy when its old pin holds none and the data node cannot be told', async () => {
        // Lab staging: two copies mid-move, no workload pin, and the file manager
        // still pinned to a node the data had left — it started there.
        withLonghorn(['node-c', 'node-b']);
        (mockK8s as unknown as { custom: Record<string, unknown> }).custom.getNamespacedCustomObject =
          vi.fn().mockResolvedValue({ status: { state: 'detached' } });
        (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(fullSpec(0, { 'kubernetes.io/hostname': 'node-a' }));
        (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 1);
        const calls = (mockK8s.apps.patchNamespacedDeployment as unknown as { mock: { calls: Array<[{ body: unknown }]> } }).mock.calls;
        // The first replica node by name.
        expect(calls.map((c) => c[0].body)).toEqual([
          { metadata: STARTED_NOW, spec: { replicas: 1, template: { spec: { nodeSelector: { 'kubernetes.io/hostname': 'node-b' } } } } },
        ]);
      });

      it('keeps the old pin when no replica can be listed — that read says nothing', async () => {
        withLonghorn([]);
        (mockK8s as unknown as { custom: Record<string, unknown> }).custom.getNamespacedCustomObject =
          vi.fn().mockResolvedValue({ status: { state: 'detached' } });
        (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(fullSpec(0, { 'kubernetes.io/hostname': 'node-a' }));
        (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 1);
        const calls = (mockK8s.apps.patchNamespacedDeployment as unknown as { mock: { calls: Array<[{ body: unknown }]> } }).mock.calls;
        expect(calls.map((c) => c[0].body)).toEqual([{ metadata: STARTED_NOW, spec: { replicas: 1 } }]);
      });

      it('keeps the old pin while that node still holds a copy', async () => {
        withLonghorn(['node-a', 'node-b']);
        (mockK8s as unknown as { custom: Record<string, unknown> }).custom.getNamespacedCustomObject =
          vi.fn().mockResolvedValue({ status: { state: 'detached' } });
        (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(fullSpec(0, { 'kubernetes.io/hostname': 'node-a' }));
        (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 1);
        const calls = (mockK8s.apps.patchNamespacedDeployment as unknown as { mock: { calls: Array<[{ body: unknown }]> } }).mock.calls;
        expect(calls.map((c) => c[0].body)).toEqual([{ metadata: STARTED_NOW, spec: { replicas: 1 } }]);
      });

      it('pins a RECREATED file manager to the data node too — the recreate replaces the pod anyway', async () => {
        // Lab staging: an image drift recreated it unpinned, it landed on the other
        // server and sat in ContainerCreating, unable to attach the volume.
        withLonghorn(['node-a']);
        const drifted = fullSpec(1);
        drifted.spec.template.spec.containers[0]!.image = 'file-manager:old';
        (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(drifted);
        (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 1);
        expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
        expect(createdNodeSelector()).toEqual({ 'kubernetes.io/hostname': 'node-a' });
      });

      it('while a move copies the volume (two replicas), starts where the tenant\'s workloads are pinned', async () => {
        withLonghorn(['node-a', 'node-b']);
        (mockK8s.apps as unknown as Record<string, unknown>).listNamespacedDeployment = vi.fn().mockResolvedValue({ items: [
          { metadata: { name: 'file-manager' }, spec: { template: { spec: { nodeSelector: { 'kubernetes.io/hostname': 'node-a' } } } } },
          { metadata: { name: 'web' }, spec: { template: { spec: { nodeSelector: { 'kubernetes.io/hostname': 'node-b' } } } } },
        ] });
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
        expect(createdNodeSelector()).toEqual({ 'kubernetes.io/hostname': 'node-b' });
      });

      it('never touches the placement of a RUNNING file manager', async () => {
        // Some callers (SFTP) reach this while the file manager serves a user;
        // a pin change there would mean delete + recreate under them.
        withLonghorn(['node-b']);
        (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(fullSpec(1));
        (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
        const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
        await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 1);
        expect(mockK8s.apps.deleteNamespacedDeployment).not.toHaveBeenCalled();
        expect(mockK8s.apps.createNamespacedDeployment).not.toHaveBeenCalled();
        expect(mockK8s.apps.patchNamespacedDeployment).not.toHaveBeenCalled();
      });
    });

    // Shared fixture: a deployment that exists with a matching spec except for
    // the image, at `replicas`. An image bump is the common trigger for the
    // recreate path.
    const existingWithImage = (image: string, replicas: number) => ({
      spec: { replicas, template: { spec: {
        volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
        initContainers: [{ name: 'protected-folder', image: image }],
          containers: [{ image, volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: image }],
      } } },
    });
    const recreatedReplicas = () => (mockK8s.apps.createNamespacedDeployment as unknown as {
      mock: { calls: Array<[{ body: { spec: { replicas: number } } }]> };
    }).mock.calls[0][0].body.spec.replicas;

    it('recreates at 1 when the caller wants it running (image bump on a stopped FM)', async () => {
      // Documents the contract this function offers callers. NOTE: it does not
      // by itself guard the DEV regression — that was /files/start
      // relying on the initialReplicas DEFAULT of 0, so the guard for it lives
      // in routes.test.ts ("asks for the pod to actually RUN"). Both were
      // verified to fail against the pre-fix code.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>)
        .mockResolvedValue(existingWithImage('file-manager:OLD', 0));
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:NEW', 1);
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(recreatedReplicas()).toBe(1);
    });

    it('does not scale down a RUNNING file manager when the image changes', async () => {
      // The other half: callers that do not force a start (the SFTP gateway,
      // the provisioner) pass initialReplicas=0. Recreating at that would kill
      // a file manager the tenant is actively using, mid-session, purely
      // because the image pin moved.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>)
        .mockResolvedValue(existingWithImage('file-manager:OLD', 1));
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:NEW', 0);
      expect(recreatedReplicas()).toBe(1);
    });

    it('leaves a stopped FM stopped when the caller did not ask for it to run', async () => {
      // max(0, 0) — the provisioner creating FM ahead of first use must not
      // start a pod that grabs the RWO PVC lock.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>)
        .mockResolvedValue(existingWithImage('file-manager:OLD', 0));
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:NEW', 0);
      expect(recreatedReplicas()).toBe(0);
    });

    it('should skip recreation if deployment exists with correct spec and >=1 replica', async () => {
      // ADR-037: deployBody has memory limit 256Mi / request 64Mi, NO cpu limit.
      // Match that here so the mismatch check produces resourcesMismatch=false.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).not.toHaveBeenCalled();
      // Should not recreate since PVC is correct
      expect(mockK8s.apps.createNamespacedDeployment).not.toHaveBeenCalled();
      // Replicas already at 1 → no scale patch either.
      expect(mockK8s.apps.patchNamespacedDeployment).not.toHaveBeenCalled();
    });

    // ── memory drift: a RAISE is an override, a SHORTFALL is drift ──────
    //
    // Production: the FM was hand-raised to 1Gi to get a stuck
    // rsync through a 128Mi OOM loop. The old check was `existingMemLim !==
    // '128Mi'`, so the next SFTP session — every FM route calls this
    // reconciler — treated the override as drift, deleted and recreated the
    // Deployment back at 128Mi, and killed the transfer it was meant to save.
    const fmContainer = (resources: unknown) => ({
      spec: { replicas: 1, template: { spec: {
        volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
        initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources }, { name: 'platform-files', image: 'file-manager:latest' }],
      } } },
    });

    it('does NOT revert an operator who RAISED the memory limit above the default', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(
        fmContainer({ limits: { memory: '1Gi' }, requests: { cpu: '25m', memory: '64Mi' } }),
      );
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).not.toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).not.toHaveBeenCalled();
    });

    it('DOES recreate when the memory limit is below the expected value', async () => {
      // The 128Mi → 256Mi migration for every already-provisioned tenant.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(
        fmContainer({ limits: { memory: '128Mi' }, requests: { cpu: '25m', memory: '128Mi' } }),
      );
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
    });

    it('DOES recreate when the memory request still has the old value', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(
        fmContainer({ limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '128Mi' } }),
      );
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
    });

    it('treats a MISSING memory limit as drift, not as an override', async () => {
      // An absent limit is unbounded, not "big enough" — it must be restored.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue(
        fmContainer({ requests: { cpu: '25m', memory: '64Mi' } }),
      );
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
    });

    it('should rescale to 1 if deployment exists with correct spec but cleanup-loop scaled it to 0', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 0, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).not.toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).not.toHaveBeenCalled();
      // Bug fix: must rescale from 0 → 1, otherwise /start is a no-op.
      expect(mockK8s.apps.patchNamespacedDeployment).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'file-manager',
          namespace: 'tenant-test-ns',
          body: { metadata: STARTED_NOW, spec: { replicas: 1 } },
        }),
        expect.anything(),
      );
    });

    it('should recreate if existing deployment carries a stale cpu limit (pre-ADR-037 migration)', async () => {
      // Pre-ADR-037 spec had `cpu: '500m'` limit. ADR-037 removed the
      // cpu limit (asymmetric QoS — cpu request only). Existing
      // deployments with a leftover cpu limit must recreate so they
      // converge to the new spec. (lifecycle-e2e):
      // the old mismatch check was `existingCpuLim !== '500m'`, which
      // wrongly fired on every fresh ADR-037-compliant deployment
      // (cpuLim='') causing infinite recreate-at-replicas-0 loops,
      // i.e. /files/start was permanently a no-op.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { cpu: '500m', memory: '128Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      // Stale cpu limit present → delete + recreate.
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
    });

    it('should recreate FM when an explicit targetNode differs from the existing pin (gap G2 retry)', async () => {
      // A re-provision onto a DIFFERENT node must move the FM pod (else the RWO
      // PVC can't mount from the wrong node). Existing FM pinned to node-a;
      // provision with targetNode=node-b → delete + recreate with the new pin.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          nodeSelector: { 'kubernetes.io/hostname': 'node-a' },
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 0, 'node-b');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
    });

    it('does NOT recreate FM for nodeSelector when no targetNode is provided (unchanged path)', async () => {
      // Existing FM carries a nodeSelector but the caller passes NO targetNode —
      // must not strip/recreate it (the no-targetNode path is unchanged).
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          nodeSelector: { 'kubernetes.io/hostname': 'node-a' },
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).not.toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).not.toHaveBeenCalled();
    });

    it('recreates a pod still carrying MKNOD (the pre-sftp-serve jail cap set)', async () => {
      // MKNOD existed ONLY so the entrypoint could mknod /jail/dev/null for the
      // old chroot-then-exec design. sftp-serve chroots into the PVC and serves
      // in-process, so there is no jail and no /dev/null to create. Pods live on
      // clusters right now still hold it; the exact-match caps check must catch
      // the EXTRA cap and recreate them ONCE onto the narrower set.
      //
      // The mirror of this is guarded by the "skip recreation" test above: once
      // recreated, a 6-cap pod must NOT churn. If allowedCaps ever disagrees
      // with the deployBody caps, one of these two tests fails — which is the
      // point, because a mismatch would recreate the file-manager forever.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID', 'MKNOD'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
    });

    it('should recreate if existing deployment carries the old 3-cap set (pre-/jail/home migration)', async () => {
      // Pods deployed by the prior PR (DAC_OVERRIDE/FOWNER/CHOWN only, no
      // SYS_CHROOT/SETUID/SETGID/MKNOD) must be force-recreated so they pick up
      // the SYS_ADMIN-free chroot caps + the /jail/home PVC mount. These are the
      // pods live on clusters right now.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
    });

    it('should recreate if existing deployment carries unexpected SYS_ADMIN cap (pre-emptyDir migration)', async () => {
      // SYS_ADMIN is no longer added by deployBody and violates the PSS
      // baseline. Existing deployments with SYS_ADMIN must recreate to
      // converge to the new cap set.
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({
        spec: { replicas: 1, template: { spec: {
          volumes: [{ persistentVolumeClaim: { claimName: 'tenant-test-ns-storage' } }, MASK_VOLUME],
          initContainers: [{ name: 'protected-folder', image: 'file-manager:latest' }],
          containers: [{ image: 'file-manager:latest', volumeMounts: [MASK_MOUNT], securityContext: { capabilities: { add: ['SYS_ADMIN', 'DAC_OVERRIDE', 'FOWNER', 'CHOWN'] } }, imagePullPolicy: 'Always', resources: { limits: { memory: '256Mi' }, requests: { cpu: '25m', memory: '64Mi' } } }, { name: 'platform-files', image: 'file-manager:latest' }],
        } } },
      });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
    });

    it('pins the file-manager to targetNode via a hard nodeSelector when provided (gap G2)', async () => {
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest', 0, 'worker-2');
      const call = (mockK8s.apps.createNamespacedDeployment as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        body: { spec: { template: { spec: { nodeSelector?: Record<string, string> } } } };
      };
      expect(call.body.spec.template.spec.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'worker-2' });
    });

    it('leaves the file-manager unpinned (no nodeSelector) when targetNode is omitted', async () => {
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      const call = (mockK8s.apps.createNamespacedDeployment as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        body: { spec: { template: { spec: { nodeSelector?: Record<string, string> } } } };
      };
      expect(call.body.spec.template.spec.nodeSelector).toBeUndefined();
    });

    it('should delete and recreate deployment if PVC claim is wrong', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({}) // first call: exists check
        .mockResolvedValueOnce({   // second call: read spec
          spec: { template: { spec: { volumes: [{ persistentVolumeClaim: { claimName: 'wrong-pvc' } }] } } },
        });
      (mockK8s.core.readNamespacedService as ReturnType<typeof vi.fn>).mockResolvedValue({});
      const { ensureFileManagerRunning } = await import('./k8s-lifecycle.js');
      await ensureFileManagerRunning(mockK8s, 'tenant-test-ns', 'file-manager:latest');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.apps.createNamespacedDeployment).toHaveBeenCalled();
    });
  });

  describe('stopFileManager', () => {
    it('should delete deployment and service', async () => {
      const { stopFileManager } = await import('./k8s-lifecycle.js');
      await stopFileManager(mockK8s, 'tenant-test-ns');
      expect(mockK8s.apps.deleteNamespacedDeployment).toHaveBeenCalled();
      expect(mockK8s.core.deleteNamespacedService).toHaveBeenCalled();
    });
  });

  describe('getFileManagerStatus', () => {
    it('should return not_deployed when deployment does not exist', async () => {
      const { getFileManagerStatus } = await import('./k8s-lifecycle.js');
      const status = await getFileManagerStatus(mockK8s, 'tenant-test-ns');
      expect(status.phase).toBe('not_deployed');
      expect(status.ready).toBe(false);
    });

    it('should return ready when pod is running', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({});
      (mockK8s.core.listNamespacedPod as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] } }],
      });
      const { getFileManagerStatus } = await import('./k8s-lifecycle.js');
      const status = await getFileManagerStatus(mockK8s, 'tenant-test-ns');
      expect(status.phase).toBe('ready');
      expect(status.ready).toBe(true);
    });

    it('should return starting when pod is pending', async () => {
      (mockK8s.apps.readNamespacedDeployment as ReturnType<typeof vi.fn>).mockResolvedValue({});
      (mockK8s.core.listNamespacedPod as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ status: { phase: 'Pending', conditions: [] } }],
      });
      const { getFileManagerStatus } = await import('./k8s-lifecycle.js');
      const status = await getFileManagerStatus(mockK8s, 'tenant-test-ns');
      expect(status.phase).toBe('starting');
      expect(status.ready).toBe(false);
    });
  });

  describe('getReadyFileManagerPodName', () => {
    it('returns the actual Deployment-hashed pod name when Ready', async () => {
      (mockK8s.core.listNamespacedPod as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{
          metadata: { name: 'file-manager-744d8486c6-cnmtj' },
          status: { conditions: [{ type: 'Ready', status: 'True' }] },
        }],
      });
      const { getReadyFileManagerPodName } = await import('./k8s-lifecycle.js');
      expect(await getReadyFileManagerPodName(mockK8s, 'tenant-test-ns'))
        .toBe('file-manager-744d8486c6-cnmtj');
    });

    it('returns "" when no pod is Ready (gateway then falls back)', async () => {
      (mockK8s.core.listNamespacedPod as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ metadata: { name: 'file-manager-x' }, status: { conditions: [{ type: 'Ready', status: 'False' }] } }],
      });
      const { getReadyFileManagerPodName } = await import('./k8s-lifecycle.js');
      expect(await getReadyFileManagerPodName(mockK8s, 'tenant-test-ns')).toBe('');
    });

    it('skips a terminating pod even if still Ready=True', async () => {
      (mockK8s.core.listNamespacedPod as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{
          metadata: { name: 'file-manager-old', deletionTimestamp: '2026-06-08T00:00:00Z' },
          status: { conditions: [{ type: 'Ready', status: 'True' }] },
        }],
      });
      const { getReadyFileManagerPodName } = await import('./k8s-lifecycle.js');
      expect(await getReadyFileManagerPodName(mockK8s, 'tenant-test-ns')).toBe('');
    });

    it('returns "" when there are no pods', async () => {
      const { getReadyFileManagerPodName } = await import('./k8s-lifecycle.js');
      expect(await getReadyFileManagerPodName(mockK8s, 'tenant-test-ns')).toBe('');
    });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mesh = vi.hoisted(() => ({
  deployments: [] as Array<{ deploymentId: string; mode: string; zitiProviderId: string | null; zitiServiceName: string | null; zrokProviderId: null; zrokShareToken: null }>,
  reconciled: [] as Array<{ deploymentId: string; ok: boolean; error: string | null }>,
  leaving: [] as string[],
  cleared: [] as Array<{ deploymentId: string; keep: string[] }>,
  suppression: [] as Array<{ deploymentId: string; suppress: boolean }>,
}));

vi.mock('./service.js', () => ({
  listMeshDeploymentsForTenant: vi.fn(async () => mesh.deployments),
  listPublicModeDeployments: vi.fn(async () => mesh.leaving),
  meshOnlyDomainIds: vi.fn(async () => new Set(['dom-shared'])),
  clearDomainSuppression: vi.fn(async (_db: unknown, deploymentId: string, keep: ReadonlySet<string>) => {
    mesh.cleared.push({ deploymentId, keep: [...keep] });
  }),
  setDomainSuppression: vi.fn(async (_db: unknown, deploymentId: string, suppress: boolean) => {
    mesh.suppression.push({ deploymentId, suppress });
  }),
  markReconciled: vi.fn(async (_db: unknown, deploymentId: string, ok: boolean, error: string | null) => {
    mesh.reconciled.push({ deploymentId, ok, error });
  }),
}));
vi.mock('../oidc/crypto.js', () => ({ decrypt: (v: string) => v.replace(/^enc:/, '') }));
vi.mock('../tenant-placement/pod-placement.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tenant-placement/pod-placement.js')>();
  return { ...real, loadTenantPodPlacementByNamespace: vi.fn(async () => ({ nodeName: null, storageTier: 'local' })) };
});

import { reconcileTenant } from './reconciler.js';
import { tenantMeshProxyState, tenantZitiProviders, tenants } from '../../db/schema.js';
import { ZITI_ENROLLMENT_SECRET, ZITI_TUNNELER_NAME, zitiIdentityBasename } from './ziti-tunneler.js';
import { STORAGE_QUIESCED_ANNOTATION } from '../../shared/scale-deployment.js';

const NOT_FOUND = Object.assign(new Error('HTTP-Code: 404'), { code: 404 });

/** Rows per table for select(); writes are accepted and ignored. */
function fakeDb(rows: Map<unknown, unknown[]>) {
  const chain = (table: unknown) => {
    const result = Promise.resolve(rows.get(table) ?? []);
    return { where: () => result, then: result.then.bind(result) };
  };
  return {
    select: () => ({ from: (table: unknown) => chain(table) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: async () => undefined }),
  };
}

interface FakeCluster {
  configMap?: boolean;
  service?: boolean;
  /** The live tunneler Deployment, when there is one. */
  deployment?: Record<string, unknown>;
  pods?: unknown[];
  log?: string;
}

function fakeK8s(existing: FakeCluster = {}) {
  const calls: string[] = [];
  const created: Record<string, unknown> = {};
  const absent = async () => { throw NOT_FOUND; };
  const core = {
    replaceNamespacedSecret: vi.fn(absent),
    createNamespacedSecret: vi.fn(async ({ body }: { body: unknown }) => { created.secret = body; }),
    deleteNamespacedSecret: vi.fn(async ({ name }: { name: string }) => { calls.push(`delete secret ${name}`); }),
    deleteNamespacedConfigMap: vi.fn(async ({ name }: { name: string }) => {
      if (!existing.configMap) throw NOT_FOUND;
      calls.push(`delete configmap ${name}`);
    }),
    deleteNamespacedService: vi.fn(async ({ name }: { name: string }) => {
      if (!existing.service) throw NOT_FOUND;
      calls.push(`delete service ${name}`);
    }),
    createNamespacedConfigMap: vi.fn(async () => { calls.push('create configmap'); }),
    createNamespacedService: vi.fn(async () => { calls.push('create service'); }),
    listNamespacedPod: vi.fn(async () => ({ items: existing.pods ?? [] })),
    readNamespacedPodLog: vi.fn(async () => existing.log ?? ''),
  };
  const apps = {
    readNamespacedDeployment: vi.fn(async () => {
      if (!existing.deployment) throw NOT_FOUND;
      return existing.deployment;
    }),
    createNamespacedDeployment: vi.fn(async ({ body }: { body: unknown }) => { created.deployment = body; }),
    replaceNamespacedDeployment: vi.fn(async ({ body }: { body: unknown }) => { created.replaced = body; }),
    deleteNamespacedDeployment: vi.fn(),
  };
  return { calls, created, clients: { core, apps, networking: {} } };
}

function deps(db: ReturnType<typeof fakeDb>, k: ReturnType<typeof fakeK8s>) {
  return { db: db as never, k8s: k.clients as never, encryptionKey: 'k' };
}

const TUNNELER = { deploymentId: 'dep-1', mode: 'tunneler', zitiProviderId: 'zp-1', zitiServiceName: 'blog', zrokProviderId: null, zrokShareToken: null } as const;

beforeEach(() => {
  mesh.deployments = [];
  mesh.reconciled = [];
  mesh.leaving = [];
  mesh.cleared = [];
  mesh.suppression = [];
});

describe('reconcileTenant — Ziti tunneler', () => {
  it('provisions run-host with the token in a Secret, and removes what the proxy design left', async () => {
    mesh.deployments = [{ ...TUNNELER }];
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantZitiProviders, [{ controllerUrl: 'https://ctrl.example.test', enrollmentJwtEncrypted: 'enc:the-jwt' }]],
      [tenantMeshProxyState, []],
    ]));
    const k = fakeK8s({ configMap: true, service: true });

    const out = await reconcileTenant(deps(db, k), 't-1');

    expect(out.error).toBeNull();
    expect(out.action).toBe('provisioned');
    const basename = zitiIdentityBasename('the-jwt');
    expect(k.created.secret).toMatchObject({
      metadata: { name: ZITI_ENROLLMENT_SECRET, namespace: 'tenant-a' },
      stringData: { [`${basename}.jwt`]: 'the-jwt' },
    });
    const dep = k.created.deployment as { spec: { template: { spec: { containers: Array<{ args: string[]; env: unknown[] }> } } } };
    expect(dep.spec.template.spec.containers[0]!.args).toEqual(['run-host']);
    expect(dep.spec.template.spec.containers[0]!.env).toContainEqual({ name: 'ZITI_IDENTITY_BASENAME', value: basename });
    expect(k.calls).toEqual(expect.arrayContaining([
      `delete configmap ${ZITI_TUNNELER_NAME}`,
      `delete service ${ZITI_TUNNELER_NAME}`,
    ]));
    expect(k.calls).not.toContain('create configmap');
    expect(k.calls).not.toContain('create service');
    expect(mesh.reconciled).toEqual([{ deploymentId: 'dep-1', ok: true, error: null }]);
  });

  it('a provider with no token is an error the tenant sees, not a pod that cannot enroll', async () => {
    mesh.deployments = [{ ...TUNNELER }];
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantZitiProviders, [{ controllerUrl: 'https://ctrl.example.test', enrollmentJwtEncrypted: null }]],
    ]));
    const k = fakeK8s();

    const out = await reconcileTenant(deps(db, k), 't-1');

    expect(out.error).toMatch(/no enrollment token/);
    expect(k.created.deployment).toBeUndefined();
    expect(mesh.reconciled).toEqual([{ deploymentId: 'dep-1', ok: false, error: expect.stringMatching(/no enrollment token/) }]);
  });

  it('teardown deletes the Deployment and the Secret, and leaves the enrolled identity alone', async () => {
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantMeshProxyState, [{ tenantId: 't-1', kind: 'ziti-tunneler', provisioned: true }]],
    ]));
    const k = fakeK8s();

    const out = await reconcileTenant(deps(db, k), 't-1');

    expect(out.action).toBe('torn_down');
    expect(k.clients.apps.deleteNamespacedDeployment).toHaveBeenCalledWith({ name: ZITI_TUNNELER_NAME, namespace: 'tenant-a' });
    expect(k.calls).toContain(`delete secret ${ZITI_ENROLLMENT_SECRET}`);
  });

  it('replaces the Deployment the proxy design left, keeping a storage quiesce hold', async () => {
    mesh.deployments = [{ ...TUNNELER }];
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantZitiProviders, [{ controllerUrl: 'https://ctrl.example.test', enrollmentJwtEncrypted: 'enc:the-jwt' }]],
      [tenantMeshProxyState, [{ tenantId: 't-1', kind: 'ziti-tunneler', provisioned: true }]],
    ]));
    const legacy = {
      metadata: {
        name: ZITI_TUNNELER_NAME,
        namespace: 'tenant-a',
        resourceVersion: '42',
        annotations: { [STORAGE_QUIESCED_ANNOTATION]: 'true' },
      },
      spec: {
        replicas: 0,
        strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%' } },
        template: { spec: { volumes: [{ name: 'identity', emptyDir: {} }], containers: [{ name: 'tunneler', command: ['/bin/sh', '-c'] }] } },
      },
    };
    const k = fakeK8s({ deployment: legacy, configMap: true, service: true });

    const out = await reconcileTenant(deps(db, k), 't-1');

    expect(out).toMatchObject({ action: 'updated', error: null });
    expect(k.created.deployment).toBeUndefined();
    const body = k.created.replaced as {
      metadata: { resourceVersion: string; annotations: Record<string, string> };
      spec: { replicas: number; strategy: unknown; template: { spec: { containers: Array<{ args: string[]; command?: unknown }> } } };
    };
    expect(body.metadata.resourceVersion).toBe('42');
    // A tenant whose volume is being resized stays stopped: the replace keeps 0 and the mark.
    expect(body.spec.replicas).toBe(0);
    expect(body.metadata.annotations[STORAGE_QUIESCED_ANNOTATION]).toBe('true');
    expect(body.spec.strategy).toEqual({ type: 'Recreate' });
    expect(body.spec.template.spec.containers[0]!.args).toEqual(['run-host']);
    expect(body.spec.template.spec.containers[0]!.command).toBeUndefined();
  });

  it('a save that waits reports a tunneler that stopped, with what it said', async () => {
    mesh.deployments = [{ ...TUNNELER }];
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantZitiProviders, [{ controllerUrl: 'https://ctrl.example.test', enrollmentJwtEncrypted: 'enc:spent-jwt' }]],
      [tenantMeshProxyState, []],
    ]));
    const basename = zitiIdentityBasename('spent-jwt');
    const k = fakeK8s({
      pods: [{
        metadata: { name: 'ziti-tunneler-abc', annotations: { 'insula.host/ziti-identity': basename } },
        status: { containerStatuses: [{ name: 'tunneler', restartCount: 1, state: { waiting: { reason: 'CrashLoopBackOff' } } }] },
      }],
      log: [
        '(10)[        0.099]   ERROR ziti-sdk:ziti_enroll.c:455 enroll_cb() failed to enroll with controller: https://ctrl.example.test INVALID_ENROLLMENT_TOKEN[The supplied token is not valid] reason[]',
        'ERROR: failed to enroll with token from /var/run/secrets/netfoundry.io/enrollment-token/x.jwt (1033B)',
        '',
      ].join('\n'),
    });

    const out = await reconcileTenant(deps(db, k), 't-1', { waitMs: 1_000 });

    expect(out.error).toMatch(/^the Ziti tunneler stopped \(CrashLoopBackOff\): the controller refused the enrollment token/);
    expect(mesh.reconciled).toEqual([{ deploymentId: 'dep-1', ok: false, error: out.error }]);
  });

  it('a reconcile that does not wait never reads the pods', async () => {
    mesh.deployments = [{ ...TUNNELER }];
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantZitiProviders, [{ controllerUrl: 'https://ctrl.example.test', enrollmentJwtEncrypted: 'enc:the-jwt' }]],
      [tenantMeshProxyState, []],
    ]));
    const k = fakeK8s();
    await reconcileTenant(deps(db, k), 't-1');
    expect(k.clients.core.listNamespacedPod).not.toHaveBeenCalled();
  });

  it('a deployment switched back to public gets its public routes back, never those a Ziti-mode one shares', async () => {
    mesh.deployments = [{ ...TUNNELER }];
    mesh.leaving = ['dep-back-to-public'];
    const db = fakeDb(new Map<unknown, unknown[]>([
      [tenants, [{ ns: 'tenant-a', id: 't-1' }]],
      [tenantZitiProviders, [{ controllerUrl: 'https://ctrl.example.test', enrollmentJwtEncrypted: 'enc:the-jwt' }]],
      [tenantMeshProxyState, []],
    ]));
    const out = await reconcileTenant(deps(db, fakeK8s()), 't-1');
    expect(out.error).toBeNull();
    // The shared domain is kept out of the clearing, not cleared and suppressed again.
    expect(mesh.cleared).toEqual([{ deploymentId: 'dep-back-to-public', keep: ['dom-shared'] }]);
    expect(mesh.suppression).toEqual([{ deploymentId: 'dep-1', suppress: true }]);
    expect(mesh.reconciled).toContainEqual({ deploymentId: 'dep-back-to-public', ok: true, error: null });
  });
});

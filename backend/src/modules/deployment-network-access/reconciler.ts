/**
 * Per-tenant mesh-proxy reconciler for the Network Access feature.
 *
 * Materialises ONE pod per (tenant, kind) where kind is
 * 'ziti-tunneler' or 'zrok-frontdoor', shared by every deployment of
 * that tenant in the matching mode. Reference-counted: provisioned on
 * first deployment, torn down when the last deployment leaves the mode.
 *
 * The Ziti tunneler hosts the tenant's apps into their Ziti network
 * (`ziti-edge-tunnel run-host`, userspace): see ziti-tunneler.ts for what it
 * runs and where its enrolled identity lives, and host-target.ts for the
 * address each Ziti service forwards to. Nothing in the cluster dials the
 * tunneler, so it has no Service.
 *
 * For mode='tunneler' we ALSO toggle domains.suppress_public_ingress
 * for every domain whose ingress_routes target the deployment, so the
 * tenant Ingress is never created — true mesh-only.
 */

import * as k8s from '@kubernetes/client-node';
import { eq } from 'drizzle-orm';
import {
  tenants,
  tenantMeshProxyState,
  tenantZitiProviders,
  tenantZrokAccounts,
  deploymentNetworkAccessConfigs,
  deployments,
} from '../../db/schema.js';
import { decrypt } from '../oidc/crypto.js';
import {
  clearDomainSuppression,
  listMeshDeploymentsForTenant,
  listPublicModeDeployments,
  meshOnlyDomainIds,
  setDomainSuppression,
  markReconciled,
} from './service.js';
import type { Database } from '../../db/index.js';
import { loadTenantPodPlacementByNamespace, platformPodPlacement, type TenantPodPlacement } from '../tenant-placement/pod-placement.js';
import { carryQuiesceHold } from '../../shared/scale-deployment.js';
import {
  ZITI_ENROLLMENT_SECRET,
  ZITI_TUNNELER_NAME,
  buildZitiEnrollmentSecret,
  buildZitiTunnelerDeployment,
  explainTunnelerLog,
  isKubeletLogPlaceholder,
  tunnelerStartState,
  zitiIdentityBasename,
} from './ziti-tunneler.js';

export const ZITI_PROXY_NAME = ZITI_TUNNELER_NAME;
export const ZROK_FRONTDOOR_NAME = 'zrok-frontdoor';
// Version-pinned, not `latest`. Both are third-party images we do not build, so
// there is no CI of ours that could produce a digest — a version tag is the
// reproducibility we can actually maintain (same trade-off as fatedier/frps).
// Each value is what `latest` resolved to, verified by comparing
// manifest digests, so pinning changed no behaviour today; it only stops the
// image drifting under us on the next upstream push.
const ZITI_TUNNEL_IMAGE = process.env.ZITI_EDGE_TUNNEL_IMAGE
  ?? 'openziti/ziti-edge-tunnel:1.22.1';
const ZROK_FRONTDOOR_IMAGE = process.env.ZROK_FRONTDOOR_IMAGE
  ?? 'openziti/zrok:1.1.13';

export interface ReconcileDeps {
  readonly db: Database;
  readonly k8s: {
    readonly core: k8s.CoreV1Api;
    readonly apps: k8s.AppsV1Api;
    readonly networking: k8s.NetworkingV1Api;
    /** Longhorn, to keep an Auto tenant's proxy pods with its data; without it they are unpinned. */
    readonly custom?: k8s.CustomObjectsApi;
  };
  readonly encryptionKey: string;
}

export interface ReconcileOutcome {
  readonly tenantId: string;
  readonly namespace: string;
  readonly tunnelerDeployments: number;
  readonly zrokDeployments: number;
  readonly action: 'provisioned' | 'updated' | 'torn_down' | 'noop';
  readonly error: string | null;
}

/** The clients an Auto tenant's placement is read with, when this reconcile has Longhorn's. */
function placementReader(deps: ReconcileDeps): { core: k8s.CoreV1Api; custom: k8s.CustomObjectsApi } | undefined {
  return deps.k8s.custom ? { core: deps.k8s.core, custom: deps.k8s.custom } : undefined;
}

export interface ReconcileOptions {
  /**
   * Wait up to this long for the Ziti tunneler to come up, and fail the
   * reconcile when it stops instead (a spent or refused enrollment token).
   * 0 (the default) does not wait.
   */
  readonly waitMs?: number;
}

export async function reconcileTenant(
  deps: ReconcileDeps,
  tenantId: string,
  opts: ReconcileOptions = {},
): Promise<ReconcileOutcome> {
  const namespace = await getTenantNamespace(deps.db, tenantId);
  if (!namespace) {
    return { tenantId, namespace: '', tunnelerDeployments: 0, zrokDeployments: 0, action: 'noop', error: 'tenant not found' };
  }
  const meshDeps = await listMeshDeploymentsForTenant(deps.db, tenantId);
  const tunnelerDeps = meshDeps.filter((d) => d.mode === 'tunneler');
  const zrokDeps = meshDeps.filter((d) => d.mode === 'zrok');

  let action: ReconcileOutcome['action'] = 'noop';

  try {
    // ─── Ziti tunneler ──────────────────────────────────────────
    if (tunnelerDeps.length > 0) {
      const provider = await loadZitiProvider(deps.db, deps.encryptionKey, tunnelerDeps[0]!.zitiProviderId!);
      const wasNew = await ensureZitiTunneler(deps, namespace, provider, opts.waitMs ?? 0);
      action = wasNew ? 'provisioned' : 'updated';
    } else {
      const torn = await tearDownZitiTunneler(deps, tenantId, namespace);
      if (torn) action = 'torn_down';
    }

    // ─── zrok frontdoor ─────────────────────────────────────────
    if (zrokDeps.length > 0) {
      const account = await loadZrokAccount(deps.db, deps.encryptionKey, zrokDeps[0]!.zrokProviderId!);
      const wasNew = await ensureZrokFrontdoor(deps, namespace, account);
      if (wasNew && action === 'noop') action = 'provisioned';
      else if (action === 'noop') action = 'updated';
    } else {
      const torn = await tearDownZrokFrontdoor(deps, tenantId, namespace);
      if (torn && action === 'noop') action = 'torn_down';
    }

    // ─── Per-deployment Ingress suppression (only tunneler mode) ─
    // Public deployments get their routes back, except on a domain a
    // Ziti-mode deployment shares: that one is never cleared at all.
    const keep = await meshOnlyDomainIds(deps.db, tenantId);
    for (const deploymentId of await listPublicModeDeployments(deps.db, tenantId)) {
      await clearDomainSuppression(deps.db, deploymentId, keep);
      await markReconciled(deps.db, deploymentId, true, null, false, false);
    }
    for (const d of meshDeps) {
      // eslint-disable-next-line no-await-in-loop
      await setDomainSuppression(deps.db, d.deploymentId, d.mode === 'tunneler');
      // eslint-disable-next-line no-await-in-loop
      await markReconciled(deps.db, d.deploymentId, true, null, true, d.mode === 'tunneler');
    }

    return { tenantId, namespace, tunnelerDeployments: tunnelerDeps.length, zrokDeployments: zrokDeps.length, action, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    for (const d of meshDeps) {
      // eslint-disable-next-line no-await-in-loop
      await markReconciled(deps.db, d.deploymentId, false, msg, false, false);
    }
    return { tenantId, namespace, tunnelerDeployments: tunnelerDeps.length, zrokDeployments: zrokDeps.length, action: 'noop', error: msg };
  }
}

async function getTenantNamespace(db: Database, tenantId: string): Promise<string | null> {
  const [row] = await db
    .select({ ns: tenants.kubernetesNamespace })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row?.ns ?? null;
}

async function loadZitiProvider(db: Database, encryptionKey: string, providerId: string): Promise<{
  controllerUrl: string;
  enrollmentJwt: string | null;
}> {
  const [row] = await db.select().from(tenantZitiProviders).where(eq(tenantZitiProviders.id, providerId));
  if (!row) throw new Error(`ziti provider ${providerId} not found`);
  return {
    controllerUrl: row.controllerUrl,
    enrollmentJwt: row.enrollmentJwtEncrypted ? decrypt(row.enrollmentJwtEncrypted, encryptionKey) : null,
  };
}

async function loadZrokAccount(db: Database, encryptionKey: string, providerId: string): Promise<{
  controllerUrl: string;
  accountToken: string;
}> {
  const [row] = await db.select().from(tenantZrokAccounts).where(eq(tenantZrokAccounts.id, providerId));
  if (!row) throw new Error(`zrok account ${providerId} not found`);
  return {
    controllerUrl: row.controllerUrl,
    accountToken: decrypt(row.accountTokenEncrypted, encryptionKey),
  };
}

async function ensureZitiTunneler(
  deps: ReconcileDeps,
  namespace: string,
  provider: { controllerUrl: string; enrollmentJwt: string | null },
  waitMs: number,
): Promise<boolean> {
  // The controller URL is inside the token; the tunneler needs nothing else.
  if (!provider.enrollmentJwt) {
    throw new Error('the Ziti provider has no enrollment token — add one under Settings → OpenZiti providers');
  }
  const basename = zitiIdentityBasename(provider.enrollmentJwt);
  await upsertSecret(deps.k8s.core, buildZitiEnrollmentSecret(namespace, basename, provider.enrollmentJwt));
  await deleteLegacyZitiObjects(deps.k8s.core, namespace);
  const placement = platformPodPlacement(
    await loadTenantPodPlacementByNamespace(deps.db, namespace, placementReader(deps)),
  );
  const wasNew = await upsertDeployment(
    deps.k8s.apps,
    buildZitiTunnelerDeployment({ namespace, basename, image: ZITI_TUNNEL_IMAGE, placement }),
  );
  await markMeshState(deps.db, await tenantIdForNamespace(deps.db, namespace), 'ziti-tunneler', true, null);
  if (waitMs > 0) await waitForTunneler(deps.k8s.core, namespace, basename, waitMs);
  return wasNew;
}

const POLL_MS = 2_000;

/**
 * Throws when the tunneler stops before it has stayed up — what a spent or
 * refused enrollment token looks like. Still starting at the deadline (a slow
 * image pull) is not an error.
 */
async function waitForTunneler(core: k8s.CoreV1Api, namespace: string, basename: string, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const pods = await core.listNamespacedPod({ namespace, labelSelector: `app.kubernetes.io/name=${ZITI_TUNNELER_NAME}` } as never);
    const now = Date.now();
    const s = tunnelerStartState(pods.items, basename, now);
    if (s.state === 'running') return;
    if (s.state === 'failed') {
      const log = await tunnelerLog(core, namespace, s.pod);
      throw new Error(`the Ziti tunneler stopped (${s.reason}): ${explainTunnelerLog(log)}`);
    }
    if (now >= deadline) return;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/**
 * The end of the tunneler's log. The current container first: a stopped one
 * still has its log there, while the kubelet often no longer has the run
 * before it and answers with a placeholder instead.
 */
async function tunnelerLog(core: k8s.CoreV1Api, namespace: string, pod: string): Promise<string> {
  for (const previous of [false, true]) {
    try {
      const log = String(await core.readNamespacedPodLog({ name: pod, namespace, container: 'tunneler', tailLines: 12, previous } as never));
      if (log.trim() !== '' && !isKubeletLogPlaceholder(log)) return log;
    } catch { /* no log from this run: try the other */ }
  }
  return '';
}

/**
 * What the tunneler was given before it ran `run-host`: the token in a
 * ConfigMap, and a Service for a proxy port it never opened.
 */
async function deleteLegacyZitiObjects(core: k8s.CoreV1Api, namespace: string): Promise<void> {
  await deleteIfExists(() => core.deleteNamespacedConfigMap({ name: ZITI_TUNNELER_NAME, namespace } as never));
  await deleteIfExists(() => core.deleteNamespacedService({ name: ZITI_TUNNELER_NAME, namespace } as never));
}

async function ensureZrokFrontdoor(
  deps: ReconcileDeps,
  namespace: string,
  account: { controllerUrl: string; accountToken: string },
): Promise<boolean> {
  await upsertConfigMap(deps.k8s.core, namespace, ZROK_FRONTDOOR_NAME, {
    'zrok-api-endpoint': account.controllerUrl,
    'zrok-token': account.accountToken,
  });
  await upsertService(deps.k8s.core, namespace, ZROK_FRONTDOOR_NAME, [
    { name: 'http', port: 8080, targetPort: 8080 },
  ]);
  const wasNew = await upsertZrokDeployment(deps.k8s.apps, namespace, await loadTenantPodPlacementByNamespace(deps.db, namespace, placementReader(deps)));
  await markMeshState(deps.db, await tenantIdForNamespace(deps.db, namespace), 'zrok-frontdoor', true, null);
  return wasNew;
}

async function tearDownZitiTunneler(
  deps: ReconcileDeps,
  tenantId: string,
  namespace: string,
): Promise<boolean> {
  const [state] = await deps.db
    .select()
    .from(tenantMeshProxyState)
    .where(eq(tenantMeshProxyState.tenantId, tenantId));
  if (!state || state.kind !== 'ziti-tunneler' || !state.provisioned) return false;
  await deleteIfExists(() =>
    deps.k8s.apps.deleteNamespacedDeployment({ name: ZITI_TUNNELER_NAME, namespace } as never),
  );
  await deleteIfExists(() =>
    deps.k8s.core.deleteNamespacedSecret({ name: ZITI_ENROLLMENT_SECRET, namespace } as never),
  );
  await deleteLegacyZitiObjects(deps.k8s.core, namespace);
  // The enrolled identity stays on the tenant's volume: the token that made
  // it is spent, and switching the mode back on must not need a new one.
  await markMeshState(deps.db, tenantId, 'ziti-tunneler', false, null);
  return true;
}

async function tearDownZrokFrontdoor(
  deps: ReconcileDeps,
  tenantId: string,
  namespace: string,
): Promise<boolean> {
  const [state] = await deps.db
    .select()
    .from(tenantMeshProxyState)
    .where(eq(tenantMeshProxyState.tenantId, tenantId));
  if (!state || state.kind !== 'zrok-frontdoor' || !state.provisioned) return false;
  await deleteIfExists(() =>
    deps.k8s.apps.deleteNamespacedDeployment({ name: ZROK_FRONTDOOR_NAME, namespace } as never),
  );
  await deleteIfExists(() =>
    deps.k8s.core.deleteNamespacedService({ name: ZROK_FRONTDOOR_NAME, namespace } as never),
  );
  await deleteIfExists(() =>
    deps.k8s.core.deleteNamespacedConfigMap({ name: ZROK_FRONTDOOR_NAME, namespace } as never),
  );
  await markMeshState(deps.db, tenantId, 'zrok-frontdoor', false, null);
  return true;
}

// ─── K8s helpers ─────────────────────────────────────────────────

async function upsertConfigMap(
  core: k8s.CoreV1Api,
  namespace: string,
  name: string,
  data: Record<string, string>,
): Promise<void> {
  const body: k8s.V1ConfigMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name, namespace, labels: { 'app.kubernetes.io/name': name, 'app.kubernetes.io/managed-by': 'platform-api' } },
    data,
  };
  try {
    await core.replaceNamespacedConfigMap({ name, namespace, body } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await core.createNamespacedConfigMap({ namespace, body } as never);
  }
}

async function upsertService(
  core: k8s.CoreV1Api,
  namespace: string,
  name: string,
  ports: ReadonlyArray<{ name: string; port: number; targetPort: number }>,
): Promise<void> {
  const body: k8s.V1Service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name, namespace, labels: { 'app.kubernetes.io/name': name } },
    spec: {
      selector: { 'app.kubernetes.io/name': name },
      ports: ports.map((p) => ({ name: p.name, port: p.port, targetPort: p.targetPort, protocol: 'TCP' })),
    },
  };
  try {
    const existing = await core.readNamespacedService({ name, namespace } as never);
    body.spec!.clusterIP = existing.spec?.clusterIP;
    body.metadata!.resourceVersion = existing.metadata?.resourceVersion;
    await core.replaceNamespacedService({ name, namespace, body } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await core.createNamespacedService({ namespace, body } as never);
  }
}

async function upsertSecret(core: k8s.CoreV1Api, body: k8s.V1Secret): Promise<void> {
  const name = body.metadata!.name!;
  const namespace = body.metadata!.namespace!;
  try {
    await core.replaceNamespacedSecret({ name, namespace, body } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    // backup-coverage: excluded:reconciler-rebuilds-from-config-tables
    // (the enrollment token comes from tenant_ziti_providers; the identity it
    // enrolled lives on the tenant volume, which the files component carries.)
    await core.createNamespacedSecret({ namespace, body } as never);
  }
}

/** Create or replace; a storage quiesce hold on the live object is kept. True when created. */
async function upsertDeployment(apps: k8s.AppsV1Api, body: k8s.V1Deployment): Promise<boolean> {
  const name = body.metadata!.name!;
  const namespace = body.metadata!.namespace!;
  try {
    const existing = await apps.readNamespacedDeployment({ name, namespace } as never);
    const replacement = carryQuiesceHold(existing, {
      ...body,
      metadata: { ...body.metadata, resourceVersion: existing.metadata?.resourceVersion },
    });
    await apps.replaceNamespacedDeployment({ name, namespace, body: replacement } as never);
    return false;
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await apps.createNamespacedDeployment({ namespace, body } as never);
    return true;
  }
}

async function upsertZrokDeployment(apps: k8s.AppsV1Api, namespace: string, placement: TenantPodPlacement): Promise<boolean> {
  // zrok access private <token> binds the share to localhost:<port>;
  // we expose that port on a Service so the tenant Ingress can dial it.
  const body: k8s.V1Deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: ZROK_FRONTDOOR_NAME, namespace, labels: { 'app.kubernetes.io/name': ZROK_FRONTDOOR_NAME } },
    spec: {
      replicas: 1,
      selector: { matchLabels: { 'app.kubernetes.io/name': ZROK_FRONTDOOR_NAME } },
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': ZROK_FRONTDOOR_NAME } },
        spec: {
          // The tenant's pin, and the overhead class (tenant-placement/pod-placement.ts).
          ...platformPodPlacement(placement),
          volumes: [
            { name: 'config', configMap: { name: ZROK_FRONTDOOR_NAME } },
            { name: 'state', emptyDir: {} },
          ],
          containers: [{
            name: 'frontdoor',
            image: ZROK_FRONTDOOR_IMAGE,
            env: [
              { name: 'ZROK_API_ENDPOINT', valueFrom: { configMapKeyRef: { name: ZROK_FRONTDOOR_NAME, key: 'zrok-api-endpoint' } } },
              { name: 'ZROK_ENABLE_TOKEN', valueFrom: { configMapKeyRef: { name: ZROK_FRONTDOOR_NAME, key: 'zrok-token' } } },
              { name: 'HOME', value: '/state' },
            ],
            command: ['/bin/sh', '-c'],
            args: [
              // Enable on first boot if state dir is empty, then run
              // a private share access loop. Multi-share frontdoor
              // configuration is a v2 enhancement; v1 routes a single
              // share token per (tenant) — UI restricts to one zrok-
              // mode deployment per tenant at a time.
              'set -e; ' +
              'cd /state; ' +
              'if [ ! -d ".zrok" ]; then zrok enable "$ZROK_ENABLE_TOKEN"; fi; ' +
              'echo "frontdoor v1 — zrok identity enabled; share access wiring is pending Milestone C-2"; ' +
              'exec sleep infinity',
            ],
            ports: [{ containerPort: 8080, name: 'http' }],
            volumeMounts: [
              { name: 'state', mountPath: '/state' },
              { name: 'config', mountPath: '/etc/zrok-config', readOnly: true },
            ],
            resources: {
              requests: { cpu: '20m', memory: '64Mi' },
              limits: { cpu: '200m', memory: '256Mi' },
            },
          }],
        },
      },
    },
  };
  try {
    const existing = await apps.readNamespacedDeployment({ name: ZROK_FRONTDOOR_NAME, namespace } as never);
    body.metadata!.resourceVersion = existing.metadata?.resourceVersion;
    await apps.replaceNamespacedDeployment({ name: ZROK_FRONTDOOR_NAME, namespace, body: carryQuiesceHold(existing, body) } as never);
    return false;
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await apps.createNamespacedDeployment({ namespace, body } as never);
    return true;
  }
}

async function deleteIfExists(op: () => Promise<unknown>): Promise<void> {
  try { await op(); } catch (err) { if (!isNotFound(err)) throw err; }
}

function isNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { statusCode?: number; code?: number; message?: string };
  if (e.statusCode === 404 || e.code === 404) return true;
  if (typeof e.message === 'string' && /HTTP-Code:\s*404/.test(e.message)) return true;
  return false;
}

async function tenantIdForNamespace(db: Database, namespace: string): Promise<string> {
  const [row] = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.kubernetesNamespace, namespace));
  return row?.id ?? '';
}

async function markMeshState(
  db: Database,
  tenantId: string,
  kind: 'ziti-tunneler' | 'zrok-frontdoor',
  provisioned: boolean,
  error: string | null,
): Promise<void> {
  if (!tenantId) return;
  const [existing] = await db
    .select()
    .from(tenantMeshProxyState)
    .where(eq(tenantMeshProxyState.tenantId, tenantId));
  if (existing && existing.kind === kind) {
    await db
      .update(tenantMeshProxyState)
      .set({ provisioned, lastProvisionedAt: provisioned ? new Date() : existing.lastProvisionedAt, lastError: error })
      .where(eq(tenantMeshProxyState.tenantId, tenantId));
  } else {
    await db.insert(tenantMeshProxyState).values({
      tenantId,
      kind,
      provisioned,
      lastProvisionedAt: provisioned ? new Date() : null,
      lastError: error,
    });
  }
}
// Used by app.ts to probe the deployment table.
export { deployments, deploymentNetworkAccessConfigs };

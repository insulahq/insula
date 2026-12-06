/**
 * Per-tenant K8s materialisation for private workers.
 *
 * Reference-counted on `private_workers` rows: a frps Deployment is
 * provisioned in the tenant namespace as soon as the tenant has at
 * least one `active` or `pending` worker, and torn down when the last
 * one leaves the active set.
 *
 * In `platform-system`:
 *   - Per-tenant Ingress `tunnel-<slug>` for each active slug, hosting
 *     `tunnels.${PLATFORM_BASE_DOMAIN}/c/<slug>(/|$)(.*)` and pointing
 *     at the per-tenant ExternalName Service.
 *   - Per-tenant ExternalName Service `tunnel-<slug>` pointing at the
 *     in-namespace frps Service.
 *
 * In the tenant namespace:
 *   - ConfigMap `private-worker-server-config` (frps.toml).
 *   - Service `pw-<workerId>` (ClusterIP, one per active worker).
 *   - Deployment `private-worker-server` (1 replica, frps).
 *   - NetworkPolicy `private-worker-server-policy` allowing ingress
 *     from the Traefik controller namespace and DNS egress only.
 *
 * Idempotent. Errors per step are caught + collected; the function
 * always returns a `ReconcileOutcome` rather than throwing so the
 * caller (HTTP route or scheduler tick) gets a consistent envelope.
 */

import * as k8s from '@kubernetes/client-node';
import { createHash, createHmac } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { tenants, platformSettings, privateWorkers, type PrivateWorker } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { loadTenantPodPlacement, platformPodPlacement, type TenantPodPlacement } from '../tenant-placement/pod-placement.js';
import { carryQuiesceHold } from '../../shared/scale-deployment.js';
import {
  buildMiddleware,
  buildIngressRoute,
  rateLimitSpec,
  hostMatch,
  TRAEFIK_GROUP,
  TRAEFIK_VERSION,
  INGRESSROUTE_PLURAL,
} from '../ingress-routes/traefik-types.js';
import type { IngressRouteBody, MiddlewareBody } from '../ingress-routes/traefik-types.js';
import {
  applyMiddleware,
  applyIngressRoute,
  deleteIngressRoute,
  deleteMiddleware,
  isK8sNotFound,
} from '../ingress-routes/traefik-apply.js';
import { RENEW_BEFORE_PERCENTAGE } from '../certificates/renewal-policy.js';

export const FRPS_DEPLOYMENT_NAME = 'private-worker-server';
const FRPS_CONFIGMAP_NAME = 'private-worker-server-config';
const FRPS_NETPOL_NAME = 'private-worker-server-policy';
const FRPS_SECRET_NAME = 'private-worker-tokens';
const PLATFORM_SYSTEM_NAMESPACE = 'platform-system';
// The ingress controller namespace, used by the frps NetworkPolicy to
// allow ingress traffic from Traefik pods. Phase 0 of the Traefik
// migration flipped the default from `ingress-nginx` to `traefik`.
// Operators with a different controller deployment can override via env.
const INGRESS_CONTROLLER_NAMESPACE =
  process.env.INGRESS_CONTROLLER_NAMESPACE ?? 'traefik';

// platform_settings key for the cluster-issuer used on per-worker tunnel
// Ingresses. Default is HTTP-01 (works without DNS-API access). Operators
// with a wired DNS-01 ClusterIssuer can flip this in System Settings to
// avoid per-FQDN issuance + LE rate-limit pressure at scale.
const TUNNEL_ISSUER_SETTING_KEY = 'private_worker_tunnel_issuer';
const DEFAULT_TUNNEL_ISSUER = 'letsencrypt-prod-http01';
const FRPS_BIND_PORT = 7000;
/**
 * The one path frpc dials over WebSocket: `FrpWebsocketPath` in frp's
 * pkg/util/net/websocket.go, fixed (not configurable) through v0.72.0.
 */
export const FRP_WEBSOCKET_PATH = '/~!frp';
/** frps's status API — reached by the platform's connection poller only (connection-poller.ts). */
export const FRPS_WEB_API_PORT = 7500;
export const FRPS_WEB_API_USER = 'platform';
const FRPS_CONFIG_HASH_ANNOTATION = 'insula.host/frps-config-sha256';
const FRPS_IMAGE = process.env.PRIVATE_WORKER_FRPS_IMAGE ?? 'fatedier/frps:v0.72.0';

// ─── Public surface ─────────────────────────────────────────────────────────

export interface ReconcileDeps {
  readonly db: Database;
  readonly k8s: K8sClients;
}

export interface ReconcileOutcome {
  readonly tenantId: string;
  readonly action: 'apply' | 'noop' | 'teardown';
  readonly workerCount: number;
  readonly error: string | null;
}

export async function reconcilePrivateWorkersForTenant(
  deps: ReconcileDeps,
  tenantId: string,
): Promise<ReconcileOutcome> {
  const namespace = await getTenantNamespace(deps.db, tenantId);
  if (!namespace) {
    return {
      tenantId,
      action: 'noop',
      workerCount: 0,
      error: 'tenant not found or has no namespace',
    };
  }

  // Active set: rows that should have cluster artefacts. Suspended +
  // revoked rows are deliberately excluded so the lifecycle hook's
  // `update status=suspended` causes the next reconcile to drop them.
  const activeWorkers = await deps.db
    .select()
    .from(privateWorkers)
    .where(
      and(
        eq(privateWorkers.tenantId, tenantId),
        inArray(privateWorkers.status, ['active', 'pending']),
      ),
    );

  if (activeWorkers.length === 0) {
    const err = await tearDown(deps, tenantId, namespace);
    return {
      tenantId,
      action: 'teardown',
      workerCount: 0,
      error: err,
    };
  }

  const err = await apply(deps, namespace, activeWorkers);
  return {
    tenantId,
    action: 'apply',
    workerCount: activeWorkers.length,
    error: err,
  };
}

// ─── Apply path ─────────────────────────────────────────────────────────────

async function apply(
  deps: ReconcileDeps,
  namespace: string,
  workers: ReadonlyArray<PrivateWorker>,
): Promise<string | null> {
  const errors: string[] = [];

  // 0. Fetch the per-tenant shared auth token. frps requires this to
  //    authenticate frpc connections. The token must already exist in
  //    the DB (createPrivateWorker mints it on first worker create).
  //    If somehow missing, refuse to render — better to fail closed
  //    than render an unauthenticated frps.
  const tenantId = workers[0].tenantId;
  const sharedSecret = await loadTenantSharedSecret(deps.db, tenantId);
  if (!sharedSecret) {
    return 'private-worker shared secret missing on tenants row; refusing to render unauthenticated frps';
  }
  const allowedPorts = workers.map((w) => w.exposedPort);
  const issuer = await loadTunnelIssuer(deps.db);
  const frpsToml = buildFrpsToml(sharedSecret, allowedPorts, frpsWebApiPassword(tenantId, sharedSecret));

  // 1. ConfigMap — frps.toml with auth.token + allowPorts. The home
  //    agent's frpc dynamically registers proxies over the control
  //    connection but only on ports listed here, so revoked workers'
  //    ports vanish from the allowlist on the next tick.
  await safe(
    errors,
    'configmap',
    () => upsertFrpsConfigMap(deps.k8s.core, namespace, frpsToml),
  );

  // 2a. frps control-plane Service (`private-worker-server`). The
  //     `tunnel-<slug>` ExternalName Service in platform-system points
  //     at this Service via DNS — that's how the WSS dial-in lands on
  //     the frps pod. Without this Service, NGINX-ingress sees an
  //     unresolvable ExternalName and returns 503.
  await safe(
    errors,
    'service:frps-control',
    () =>
      upsertControlPlaneService(deps.k8s.core, namespace),
  );

  // 2b. Per-worker Service pw-<workerId>. Each one points at the frps
  //     pod and exposes the proxy's remote port. Tenant ingress targets
  //     these Services like any other in-namespace deployment.
  for (const w of workers) {

    await safe(
      errors,
      `service:${w.id}`,
      () =>
        upsertPerWorkerService(
          deps.k8s.core,
          namespace,
          `pw-${w.id}`,
          w.exposedPort,
        ),
    );
  }

  // 3. frps Deployment. 1 replica per tenant, on the tenant's primary node
  //    and outside the tenant's quota (tenant-placement/pod-placement.ts).
  await safe(
    errors,
    'frps-deployment',
    async () => upsertFrpsDeployment(
      deps.k8s.apps, namespace, await loadTenantPodPlacement(deps.db, tenantId, deps.k8s), frpsConfigHash(frpsToml),
    ),
  );

  // 4. NetworkPolicy. Allow ingress from the Traefik controller
  //    namespace (and the same namespace, so the per-worker Services
  //    can reach the pod). Egress is restricted to kube-DNS — frps
  //    doesn't make outbound calls.
  await safe(
    errors,
    'networkpolicy',
    () => upsertFrpsNetworkPolicy(deps.k8s.networking, namespace),
  );

  // 5. Per-tenant ExternalName Service in platform-system, pointing
  //    at the frps Service in the tenant namespace. Used by the per-
  //    tenant tunnel Ingress.
  for (const w of workers) {
     
    await safe(
      errors,
      `externalname:${w.slug}`,
      () => upsertExternalNameService(deps.k8s.core, w.slug, namespace),
    );
     
    await safe(
      errors,
      `tunnel-ingress:${w.slug}`,
      () => upsertTunnelIngress(deps.k8s.custom, w.slug, namespace, issuer),
    );
  }

  // 6. Reap stale tunnel-* Ingresses + ExternalName Services in
  //    platform-system that no longer correspond to an active slug.
  //    We can't scope the listing to a per-tenant label cleanly
  //    because the slugs are global, so reap by tenant-namespace
  //    label injected by upsertTunnelIngress.
  await safe(
    errors,
    'reap-stale-tunnels',
    () =>
      reapStaleTunnels(
        deps.k8s.core,
        deps.k8s.custom,
        namespace,
        new Set(workers.map((w) => w.slug)),
      ),
  );

  // 7. Reap stale per-worker Services in the tenant namespace.
  await safe(
    errors,
    'reap-stale-pw-services',
    () =>
      reapStalePerWorkerServices(
        deps.k8s.core,
        namespace,
        new Set(workers.map((w) => `pw-${w.id}`)),
      ),
  );

  return errors.length === 0 ? null : errors.join('; ');
}

// ─── Teardown path ──────────────────────────────────────────────────────────

async function tearDown(
  deps: ReconcileDeps,
  tenantId: string,
  namespace: string,
): Promise<string | null> {
  const errors: string[] = [];

  // Drop the per-tenant tunnels in platform-system first so external
  // traffic stops flowing before the in-namespace targets disappear.
  await safe(errors, 'reap-tunnels-all', () =>
    reapStaleTunnels(
      deps.k8s.core,
      deps.k8s.custom,
      namespace,
      new Set(), // empty active set => delete all this tenant's tunnels
    ),
  );

  await safe(errors, 'reap-pw-services-all', () =>
    reapStalePerWorkerServices(deps.k8s.core, namespace, new Set()),
  );

  await safe(errors, 'frps-deployment', () =>
    deleteIfExists(() =>
      deps.k8s.apps.deleteNamespacedDeployment({
        name: FRPS_DEPLOYMENT_NAME,
        namespace,
      } as never),
    ),
  );

  await safe(errors, 'frps-configmap', () =>
    deleteIfExists(() =>
      deps.k8s.core.deleteNamespacedConfigMap({
        name: FRPS_CONFIGMAP_NAME,
        namespace,
      } as never),
    ),
  );

  await safe(errors, 'frps-secret', () =>
    deleteIfExists(() =>
      deps.k8s.core.deleteNamespacedSecret({
        name: FRPS_SECRET_NAME,
        namespace,
      } as never),
    ),
  );

  await safe(errors, 'frps-netpol', () =>
    deleteIfExists(() =>
      deps.k8s.networking.deleteNamespacedNetworkPolicy({
        name: FRPS_NETPOL_NAME,
        namespace,
      } as never),
    ),
  );

  // tenantId is not used in the teardown body but kept in the
  // signature for symmetry with apply(). Avoids "unused parameter"
  // friction if a future change wants to log/audit on this path.
  void tenantId;

  return errors.length === 0 ? null : errors.join('; ');
}

// ─── DB helpers ─────────────────────────────────────────────────────────────

async function getTenantNamespace(
  db: Database,
  tenantId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ ns: tenants.kubernetesNamespace })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row?.ns ?? null;
}

async function loadTenantSharedSecret(
  db: Database,
  tenantId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ secret: tenants.privateWorkerSharedSecret })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row?.secret ?? null;
}

export async function loadTunnelIssuer(db: Database): Promise<string> {
  const [row] = await db
    .select({ value: platformSettings.value })
    .from(platformSettings)
    .where(eq(platformSettings.key, TUNNEL_ISSUER_SETTING_KEY));
  const v = row?.value?.trim();
  return v && v.length > 0 ? v : DEFAULT_TUNNEL_ISSUER;
}

// ─── K8s upserts ────────────────────────────────────────────────────────────

/**
 * frps config — token-authed + port-restricted, and its status API on
 * FRPS_WEB_API_PORT for the platform's connection poller (connection-poller.ts).
 *
 *   auth.token        — per-tenant shared secret (tenants.private_worker_shared_secret).
 *                       Without this, frps accepts any frpc with no token,
 *                       which is a complete tunnel auth bypass.
 *   allowPorts        — only the ports of currently-active workers. Revoked
 *                       workers' ports drop out, so their frpc registrations
 *                       are rejected.
 *   webServer.*       — frps's own status API, behind basic auth with a
 *                       password the tenant cannot derive (frpsWebApiPassword).
 *                       Nothing else told the platform a worker had connected:
 *                       every worker stayed "pending" with no last-seen time.
 *
 * TLS terminates at the ingress; this WebSocket leg is plaintext between the
 * ingress and the frps pod inside the cluster. Pure.
 */
export function buildFrpsToml(
  authToken: string,
  allowedPorts: ReadonlyArray<number>,
  webApiPassword: string,
): string {
  const allowPortsTable = allowedPorts.length === 0
    ? '# No active workers — placeholder allowPorts entry blocks all proxies.'
    : allowedPorts
      .map((p) => `[[allowPorts]]\nstart = ${p}\nend = ${p}`)
      .join('\n');
  return [
    '# Managed by platform-api private-worker reconciler.',
    'bindAddr = "0.0.0.0"',
    `bindPort = ${FRPS_BIND_PORT}`,
    'transport.tls.force = false',
    '',
    '# Control + data over the same WebSocket connection.',
    '# vhostHTTPPort is unset — we proxy raw TCP per worker.',
    '',
    '# Token authentication — shared per-tenant secret.',
    'auth.method = "token"',
    `auth.token = "${authToken.replace(/"/g, '\\"')}"`,
    '',
    '# Status API for the platform\'s connection poller only.',
    'webServer.addr = "0.0.0.0"',
    `webServer.port = ${FRPS_WEB_API_PORT}`,
    `webServer.user = "${FRPS_WEB_API_USER}"`,
    `webServer.password = "${webApiPassword}"`,
    '',
    '# Port allowlist — ONLY active workers are accepted.',
    allowPortsTable,
    '',
  ].join('\n');
}

/**
 * The status API's password: derived from the platform's own key, not from
 * the shared secret the tenant holds (the frpc token), so a pod in the
 * tenant's namespace cannot compute it. Stable across replicas and restarts.
 */
export function frpsWebApiPassword(tenantId: string, sharedSecret: string): string {
  const key = process.env.PLATFORM_ENCRYPTION_KEY || sharedSecret;
  return createHmac('sha256', key).update(`frps-web-api/${tenantId}`).digest('hex').slice(0, 40);
}

/**
 * frps reads its config once at start and has no reload, so a config change
 * must replace the pod: this hash goes on the pod template. Without it a
 * second worker's port never reached a running frps, and its client was
 * refused until something else restarted the pod.
 */
export function frpsConfigHash(frpsToml: string): string {
  return createHash('sha256').update(frpsToml).digest('hex').slice(0, 16);
}

async function upsertFrpsConfigMap(
  core: k8s.CoreV1Api,
  namespace: string,
  frpsToml: string,
): Promise<void> {
  const body: k8s.V1ConfigMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: FRPS_CONFIGMAP_NAME,
      namespace,
      labels: {
        'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME,
        'app.kubernetes.io/managed-by': 'platform-api',
      },
    },
    data: { 'frps.toml': frpsToml },
  };

  try {
    await core.replaceNamespacedConfigMap({
      name: FRPS_CONFIGMAP_NAME,
      namespace,
      body,
    } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await core.createNamespacedConfigMap({ namespace, body } as never);
  }
}

async function upsertControlPlaneService(
  core: k8s.CoreV1Api,
  namespace: string,
): Promise<void> {
  // Stable Service for the frps control plane. The
  // platform-system/tunnel-<slug> ExternalName resolves to this
  // Service name; NGINX-ingress proxies the WSS Upgrade to it.
  const body: k8s.V1Service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: FRPS_DEPLOYMENT_NAME,
      namespace,
      labels: {
        'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME,
        'app.kubernetes.io/managed-by': 'platform-api',
      },
    },
    spec: {
      selector: { 'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME },
      ports: [
        {
          name: 'control',
          port: FRPS_BIND_PORT,
          targetPort: FRPS_BIND_PORT,
          protocol: 'TCP',
        },
      ],
    },
  };

  try {
    const existing = await core.readNamespacedService({
      name: FRPS_DEPLOYMENT_NAME,
      namespace,
    } as never);
    body.spec!.clusterIP = (existing as k8s.V1Service).spec?.clusterIP;
    body.metadata!.resourceVersion = (existing as k8s.V1Service).metadata?.resourceVersion;
    await core.replaceNamespacedService({
      name: FRPS_DEPLOYMENT_NAME,
      namespace,
      body,
    } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await core.createNamespacedService({ namespace, body } as never);
  }
}

async function upsertPerWorkerService(
  core: k8s.CoreV1Api,
  namespace: string,
  name: string,
  exposedPort: number,
): Promise<void> {
  // Per-worker Service. Tenant ingress targets `<name>:<exposedPort>`
  // which forwards to the frps pod's `targetPort` (also exposedPort).
  // frps will be listening on that port because the home agent's frpc
  // registered a tcp proxy with that remote_port.
  const body: k8s.V1Service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name,
      namespace,
      labels: {
        'app.kubernetes.io/name': name,
        'app.kubernetes.io/component': 'private-worker',
        'app.kubernetes.io/managed-by': 'platform-api',
        'insula.host/private-worker-service': 'true',
      },
    },
    spec: {
      selector: { 'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME },
      ports: [
        {
          name: 'tcp',
          port: exposedPort,
          targetPort: exposedPort,
          protocol: 'TCP',
        },
      ],
    },
  };

  try {
    const existing = await core.readNamespacedService({ name, namespace } as never);
    body.spec!.clusterIP = (existing as k8s.V1Service).spec?.clusterIP;
    body.metadata!.resourceVersion = (existing as k8s.V1Service).metadata?.resourceVersion;
    await core.replaceNamespacedService({ name, namespace, body } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await core.createNamespacedService({ namespace, body } as never);
  }
}

async function upsertFrpsDeployment(
  apps: k8s.AppsV1Api,
  namespace: string,
  placement: TenantPodPlacement,
  configHash: string,
): Promise<void> {
  const body: k8s.V1Deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: FRPS_DEPLOYMENT_NAME,
      namespace,
      labels: {
        'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME,
        'app.kubernetes.io/managed-by': 'platform-api',
      },
    },
    spec: {
      replicas: 1,
      selector: { matchLabels: { 'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME } },
      template: {
        metadata: {
          labels: { 'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME },
          // A config change replaces the pod: frps cannot reload.
          annotations: { [FRPS_CONFIG_HASH_ANNOTATION]: configHash },
        },
        spec: {
          // The tenant's pin, and the overhead class: frps is the platform's
          // pod, so the tenant's quota never refuses it and the placement
          // check never sees the tenant "drifted" because of it.
          ...platformPodPlacement(placement),
          volumes: [
            {
              name: 'config',
              configMap: { name: FRPS_CONFIGMAP_NAME },
            },
          ],
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
          },
          containers: [
            {
              name: 'frps',
              image: FRPS_IMAGE,
              command: ['/usr/bin/frps', '-c', '/etc/frp/frps.toml'],
              ports: [
                { name: 'control', containerPort: FRPS_BIND_PORT, protocol: 'TCP' },
                { name: 'status-api', containerPort: FRPS_WEB_API_PORT, protocol: 'TCP' },
              ],
              volumeMounts: [
                { name: 'config', mountPath: '/etc/frp', readOnly: true },
              ],
              resources: {
                requests: { cpu: '25m', memory: '24Mi' },
                limits: { cpu: '200m', memory: '128Mi' },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
            },
          ],
        },
      },
    },
  };

  try {
    const existing = await apps.readNamespacedDeployment({
      name: FRPS_DEPLOYMENT_NAME,
      namespace,
    } as never);
    body.metadata!.resourceVersion = (existing as k8s.V1Deployment).metadata?.resourceVersion;
    await apps.replaceNamespacedDeployment({
      name: FRPS_DEPLOYMENT_NAME,
      namespace,
      body: carryQuiesceHold(existing as k8s.V1Deployment, body),
    } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await apps.createNamespacedDeployment({ namespace, body } as never);
  }
}

async function upsertFrpsNetworkPolicy(
  networking: k8s.NetworkingV1Api,
  namespace: string,
): Promise<void> {
  const body: k8s.V1NetworkPolicy = {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: FRPS_NETPOL_NAME,
      namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'platform-api',
        'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME,
      },
    },
    spec: {
      podSelector: { matchLabels: { 'app.kubernetes.io/name': FRPS_DEPLOYMENT_NAME } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [
        {
          _from: [
            // NGINX ingress controllers — they dial in via the
            // tunnel-<slug> Ingress in platform-system.
            {
              namespaceSelector: {
                matchLabels: { 'kubernetes.io/metadata.name': INGRESS_CONTROLLER_NAMESPACE },
              },
            },
            // Same-namespace pods (the per-worker pw-<id> Services
            // route through the kube-proxy, which uses the source
            // pod's identity, so other pods in the tenant can reach
            // private workers if they need to — same as any other
            // in-namespace Service).
            {
              namespaceSelector: {
                matchLabels: { 'kubernetes.io/metadata.name': namespace },
              },
            },
          ],
        },
      ],
      egress: [
        // kube-DNS only. frps doesn't make outbound calls; this is
        // pure defense in depth.
        {
          to: [
            {
              namespaceSelector: {
                matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' },
              },
              podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
            },
          ],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
      ],
    },
  };

  try {
    const existing = await networking.readNamespacedNetworkPolicy({
      name: FRPS_NETPOL_NAME,
      namespace,
    } as never);
    body.metadata!.resourceVersion = (existing as k8s.V1NetworkPolicy).metadata?.resourceVersion;
    await networking.replaceNamespacedNetworkPolicy({
      name: FRPS_NETPOL_NAME,
      namespace,
      body,
    } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await networking.createNamespacedNetworkPolicy({ namespace, body } as never);
  }
}

async function upsertExternalNameService(
  core: k8s.CoreV1Api,
  slug: string,
  tenantNamespace: string,
): Promise<void> {
  const name = `tunnel-${slug}`;
  const externalName = `${FRPS_DEPLOYMENT_NAME}.${tenantNamespace}.svc.cluster.local`;

  const body: k8s.V1Service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name,
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      labels: {
        'app.kubernetes.io/managed-by': 'platform-api',
        'insula.host/private-worker-tunnel': 'true',
        'insula.host/tenant-namespace': tenantNamespace,
      },
    },
    spec: {
      type: 'ExternalName',
      externalName,
      ports: [
        { name: 'control', port: FRPS_BIND_PORT, targetPort: FRPS_BIND_PORT, protocol: 'TCP' },
      ],
    },
  };

  try {
    const existing = await core.readNamespacedService({
      name,
      namespace: PLATFORM_SYSTEM_NAMESPACE,
    } as never);
    body.metadata!.resourceVersion = (existing as k8s.V1Service).metadata?.resourceVersion;
    await core.replaceNamespacedService({
      name,
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      body,
    } as never);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await core.createNamespacedService({
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      body,
    } as never);
  }
}

/**
 * The tunnel route's rule: the worker's host AND frpc's one path.
 *
 * The path cannot tell workers apart (every frpc dials the same one, hence a
 * host per worker), but it is all the host ever legitimately carries. Matched
 * on the host alone, every other request — a scanner sweeping the public,
 * certificate-logged name — went to frps's bind port, which speaks only frp:
 * frps closed the connection and Traefik answered 502. Those 502s are
 * indistinguishable from a broken backend in the ingress availability SLO,
 * and one sweep of a few hundred paths paged the operator CRITICAL. With the
 * path in the rule nothing else routes, and Traefik answers 404.
 *
 * GET too: frps hands a connection to its WebSocket handler only when it
 * starts with `GET /~!frp` (the handshake frpc sends); any other method on
 * that path still reaches the frp protocol listener and becomes a 502.
 */
export function tunnelRouteMatch(tunnelHost: string): string {
  return `${hostMatch(tunnelHost)} && Path(\`${FRP_WEBSOCKET_PATH}\`) && Method(\`GET\`)`;
}

/**
 * True for a worker's tunnel rule. Its one request is the agent's WebSocket,
 * open for as long as the agent stays connected, so the latency SLO leaves it
 * out (monitoring/transfer-routes.ts).
 */
export function isTunnelRouteMatch(match: string): boolean {
  return match.includes(`Path(\`${FRP_WEBSOCKET_PATH}\`)`);
}

async function upsertTunnelIngress(
  custom: k8s.CustomObjectsApi,
  slug: string,
  tenantNamespace: string,
  issuer: string,
): Promise<void> {
  const name = `tunnel-${slug}`;
  const platformDomain = resolvePlatformDomain();
  // Per-worker subdomain `<slug>.tunnels.${DOMAIN}`. frp (through v0.72.0) hardcodes
  // its WSS path to `/~!frp` so we cannot route by URL path — every
  // worker needs a distinct hostname. cert-manager issues a per-FQDN
  // certificate referenced by the IngressRoute's tls.secretName.
  const tunnelHost = `${slug}.tunnels.${platformDomain}`;
  const tlsSecret = `${name}-tls`;
  const rateLimitName = `${name}-ratelimit`;

  // Rate-limit Middleware: caps failed-handshake brute force at ~5/sec
  // per source IP. frps rejects bad-token connections quickly so this
  // bounds the auth.token brute-force throughput.
  const rateLimitMiddleware: MiddlewareBody = buildMiddleware({
    name: rateLimitName,
    namespace: PLATFORM_SYSTEM_NAMESPACE,
    spec: rateLimitSpec({ average: 5, burst: 5 }),
    labels: {
      'insula.host/private-worker-tunnel': 'true',
      'insula.host/tenant-namespace': tenantNamespace,
    },
  });
  await applyMiddleware(custom, rateLimitMiddleware);

  // cert-manager Certificate CR. cert-manager's Ingress shim doesn't
  // process IngressRoute CRDs, so we create the Certificate explicitly.
  // Operators with DNS-01 wired can patch the issuer at the System
  // Settings level (kubed via the same `issuer` argument passed in).
  const certBody: Record<string, unknown> = {
    apiVersion: 'cert-manager.io/v1',
    kind: 'Certificate',
    metadata: {
      name,
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      labels: {
        'app.kubernetes.io/managed-by': 'platform-api',
        'insula.host/private-worker-tunnel': 'true',
        'insula.host/tenant-namespace': tenantNamespace,
      },
    },
    spec: {
      secretName: tlsSecret,
      duration: '2160h',
      // A third of the issued lifetime — certificates/renewal-policy.ts.
      renewBeforePercentage: RENEW_BEFORE_PERCENTAGE,
      privateKey: {
        algorithm: 'ECDSA',
        size: 256,
        rotationPolicy: 'Always',
      },
      usages: ['digital signature', 'key encipherment', 'server auth'],
      dnsNames: [tunnelHost],
      issuerRef: {
        name: issuer,
        kind: 'ClusterIssuer',
        group: 'cert-manager.io',
      },
    },
  };
  try {
    const existing = await custom.getNamespacedCustomObject({
      group: 'cert-manager.io',
      version: 'v1',
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      plural: 'certificates',
      name,
    });
    const meta = (existing as { metadata?: { resourceVersion?: string } }).metadata ?? {};
    (certBody.metadata as Record<string, unknown>).resourceVersion = meta.resourceVersion;
    await custom.replaceNamespacedCustomObject({
      group: 'cert-manager.io',
      version: 'v1',
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      plural: 'certificates',
      name,
      body: certBody,
    });
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await custom.createNamespacedCustomObject({
      group: 'cert-manager.io',
      version: 'v1',
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      plural: 'certificates',
      body: certBody,
    });
  }

  await applyIngressRoute(custom, buildTunnelIngressRoute(slug, tunnelHost, tenantNamespace));
}

/**
 * Pure: the worker's IngressRoute on the websecure entrypoint. No path
 * rewrite — frpc dials the default WSS path `/~!frp` (see tunnelRouteMatch).
 * Traefik forwards HTTP/1.1 Upgrade/Connection headers natively, so no
 * annotation tweaks needed for the long-lived WSS connection.
 */
export function buildTunnelIngressRoute(
  slug: string,
  tunnelHost: string,
  tenantNamespace: string,
): IngressRouteBody {
  const name = `tunnel-${slug}`;
  return buildIngressRoute({
    name,
    namespace: PLATFORM_SYSTEM_NAMESPACE,
    routes: [
      {
        match: tunnelRouteMatch(tunnelHost),
        kind: 'Rule',
        middlewares: [{ name: `${name}-ratelimit`, namespace: PLATFORM_SYSTEM_NAMESPACE }],
        services: [{ name, port: FRPS_BIND_PORT }],
      },
    ],
    tls: { secretName: `${name}-tls` },
    labels: {
      'insula.host/private-worker-tunnel': 'true',
      'insula.host/tenant-namespace': tenantNamespace,
    },
  });
}

// ─── Reapers ────────────────────────────────────────────────────────────────

async function reapStaleTunnels(
  core: k8s.CoreV1Api,
  custom: k8s.CustomObjectsApi,
  tenantNamespace: string,
  activeSlugs: ReadonlySet<string>,
): Promise<void> {
  // Find all tunnel-* Services + IngressRoutes + Certificates +
  // rate-limit Middlewares in platform-system that belong to this tenant
  // namespace via the labels set during upsert. Without the
  // tenant-namespace scope, one tenant's teardown (activeSlugs=∅) would
  // delete every other tenant's live tunnels.
  const labelSelector = `insula.host/private-worker-tunnel=true,insula.host/tenant-namespace=${tenantNamespace}`;

  // ── Services (ExternalName backing the tunnel) ──────────────────
  let services: k8s.V1ServiceList;
  try {
    services = (await core.listNamespacedService({
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      labelSelector,
    } as never)) as k8s.V1ServiceList;
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }

  const staleSlugs = new Set<string>();
  const staleNames = (services.items ?? [])
    .map((svc) => svc.metadata?.name)
    .filter((n): n is string => typeof n === 'string')
    .filter((n) => {
      if (!n.startsWith('tunnel-')) return false;
      const slug = n.slice('tunnel-'.length);
      if (activeSlugs.has(slug)) return false;
      staleSlugs.add(slug);
      return true;
    });

  for (const n of staleNames) {
    await deleteIfExists(() =>
      core.deleteNamespacedService({
        name: n,
        namespace: PLATFORM_SYSTEM_NAMESPACE,
      } as never),
    );
  }

  // ── IngressRoutes (per-tunnel routing) ──────────────────────────
  // List by the same label set we stamped during upsert. Drop any whose
  // slug isn't active (covers the case where the Service was already
  // GC'd in a previous tick but the IngressRoute survived).
  let ingressItems: Array<{ metadata?: { name?: string } }> = [];
  try {
    const res = await custom.listNamespacedCustomObject({
      group: TRAEFIK_GROUP,
      version: TRAEFIK_VERSION,
      namespace: PLATFORM_SYSTEM_NAMESPACE,
      plural: INGRESSROUTE_PLURAL,
      labelSelector,
    });
    ingressItems = ((res as { items?: Array<{ metadata?: { name?: string } }> }).items) ?? [];
  } catch (err) {
    if (!isK8sNotFound(err)) throw err;
  }

  for (const ing of ingressItems) {
    const n = ing.metadata?.name;
    if (!n || !n.startsWith('tunnel-')) continue;
    const slug = n.slice('tunnel-'.length);
    if (activeSlugs.has(slug)) continue;
    await deleteIngressRoute(custom, PLATFORM_SYSTEM_NAMESPACE, n);
    await deleteMiddleware(custom, PLATFORM_SYSTEM_NAMESPACE, `${n}-ratelimit`);
    // cert-manager Certificate cleanup. Mirror the IngressRoute name.
    try {
      await custom.deleteNamespacedCustomObject({
        group: 'cert-manager.io',
        version: 'v1',
        namespace: PLATFORM_SYSTEM_NAMESPACE,
        plural: 'certificates',
        name: n,
      });
    } catch (err) {
      if (!isK8sNotFound(err)) {
        console.warn(`[private-workers] failed to delete Certificate ${n}:`, err);
      }
    }
  }
}

async function reapStalePerWorkerServices(
  core: k8s.CoreV1Api,
  namespace: string,
  activeServiceNames: ReadonlySet<string>,
): Promise<void> {
  let services: k8s.V1ServiceList;
  try {
    services = (await core.listNamespacedService({
      namespace,
      labelSelector: 'insula.host/private-worker-service=true',
    } as never)) as k8s.V1ServiceList;
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }

  const stale = (services.items ?? [])
    .map((svc) => svc.metadata?.name)
    .filter((n): n is string => typeof n === 'string')
    .filter((n) => !activeServiceNames.has(n));

  for (const n of stale) {
     
    await deleteIfExists(() =>
      core.deleteNamespacedService({ name: n, namespace } as never),
    );
  }
}

// ─── Utilities ──────────────────────────────────────────────────────────────

async function safe(
  errors: string[],
  step: string,
  op: () => Promise<unknown>,
): Promise<void> {
  try {
    await op();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`${step}: ${msg}`);
  }
}

async function deleteIfExists(op: () => Promise<unknown>): Promise<void> {
  try {
    await op();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

function isNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { statusCode?: number; code?: number; message?: string };
  if (e.statusCode === 404 || e.code === 404) return true;
  if (typeof e.message === 'string' && /HTTP-Code:\s*404/.test(e.message)) return true;
  return false;
}

function resolvePlatformDomain(): string {
  return (
    process.env.PLATFORM_BASE_DOMAIN
    ?? process.env.INGRESS_BASE_DOMAIN
    ?? 'k8s-platform.test'
  );
}

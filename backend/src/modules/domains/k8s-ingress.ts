/**
 * Tenant IngressRoute reconciler.
 *
 * Builds Traefik IngressRoute + Middleware resources from
 * ingress_routes table. Each row with an assigned target (deployment
 * OR private_worker) becomes one route inside the per-namespace
 * IngressRoute, plus a small set of companion Middleware CRDs
 * (per-route rate-limit, ip-allowlist, OIDC auth, mTLS forwarding, etc.)
 * built by annotation-sync.buildAllRouteSpecs.
 *
 * TLS secret names are resolved via the central certificates module
 * (ensureRouteCertificate), which:
 *   - Creates/updates a cert-manager Certificate CR per domain (or
 *     per hostname for non-wildcard cases)
 *   - Returns the correct secret name to put in the IngressRoute's
 *     `tls.secretName`
 *   - Handles wildcard cert reuse when dnsMode=primary + PowerDNS
 *
 * Replaces the prior nginx-annotation model. There is no per-Ingress
 * default-annotation block in Traefik — the equivalent (no proxy body
 * cap, streaming uploads, long timeouts) is configured at the Traefik
 * EntryPoint / ServersTransport level in the Helm chart and applies to
 * all IngressRoutes uniformly.
 */

import { createHash } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { longestMatchingDomain } from '@insula/api-contracts';
import { ingressRoutes, deployments, domains, catalogEntries, privateWorkers, tenants } from '../../db/schema.js';
import { isAutoTlsEnabled } from '../tls-settings/service.js';
import { ensureRouteCertificate } from '../certificates/service.js';
import { createRoute } from '../ingress-routes/service.js';
import { syncDomainSuppression } from '../deployment-network-access/suppression.js';
import {
  ensureRedirectSinkService,
  REDIRECT_SINK_SERVICE_NAME,
  REDIRECT_SINK_PORT,
} from './redirect-sink.js';
import { isRoutable, isRedirectOnly, isServed } from '../ingress-routes/route-targets.js';
import type { RouteTargetFields } from '../ingress-routes/route-targets.js';
import { buildAllRouteSpecs, buildMiddlewaresForRoute } from '../ingress-routes/annotation-sync.js';
import { reconcileTenantSites } from '../multihost/reconciler.js';
import {
  buildIngressRoute,
  buildTLSOption,
  clientAuthTypeForVerifyMode,
  routeMatch,
  wwwRedirectHosts,
  routePriorityFields,
  middlewareName,
} from '../ingress-routes/traefik-types.js';
import type { TraefikRoute } from '../ingress-routes/traefik-types.js';
import {
  applyIngressRoute,
  applyMiddleware,
  applyTLSOption,
  deleteIngressRoute,
  deleteMiddleware,
  deleteTLSOption,
  listMiddlewares,
  listIngressRoutes,
  listTLSOptions,
} from '../ingress-routes/traefik-apply.js';
import { loadRouteMtlsPolicy } from '../ingress-mtls/service.js';
import { serviceObjectName } from '../custom-deployments/k8s-deployer.js';
import { resolveCustomRoutePort, type SpecPortsLike } from '../custom-deployments/route-port.js';
import type { RouteMtlsPolicy } from '../ingress-mtls/service.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { Database } from '../../db/index.js';

// ─── Ingress backend resolution ─────────────────────────────────────────────

/**
 * Raised when a catalog entry cannot be exposed via an Ingress.
 *
 * `kind` distinguishes two very different situations that were previously
 * conflated, with the result that a perfectly healthy database deployment
 * permanently displayed "Last error: Catalog type 'database' cannot be
 * exposed via Ingress" in the tenant panel:
 *
 *   'by-design'    — the entry is a `database`/`service` tier. Databases are
 *                    cluster-only BY DEFINITION. This is a classification
 *                    outcome, not a failure, and must never be written to
 *                    `deployments.last_error`.
 *   'misconfigured' — an app-tier entry that SHOULD be routable but declares
 *                    no `ingress: true` port (or has no components at all).
 *                    That is a genuine fault worth surfacing to the operator.
 *
 * Both still block route creation with a 400 — refusing to point a route at a
 * database is correct either way. The distinction only governs whether the
 * condition is recorded as an error against the deployment.
 */
export type NotIngressableKind = 'by-design' | 'misconfigured';

export class NotIngressableError extends Error {
  readonly kind: NotIngressableKind;

  constructor(reason: string, kind: NotIngressableKind = 'misconfigured') {
    super(reason);
    this.name = 'NotIngressableError';
    this.kind = kind;
  }
}

type CatalogEntryLike = {
  readonly type?: string | null;
  readonly components?: ReadonlyArray<{
    readonly name: string;
    readonly type?: string;
    readonly ports?: ReadonlyArray<{ port: number; protocol?: string; ingress?: boolean }>;
  }> | null;
  readonly networking?: {
    readonly ingress_ports?: ReadonlyArray<{ port: number; protocol: string; tls?: boolean }>;
  } | null;
};

/**
 * Pick the backend (K8s service name + port) that the tenant's Ingress rule
 * should route to for a given deployment. Enforces the invariant that
 * database/service entries are never ingressable and that exactly one
 * component per app declares an `ingress: true` port.
 *
 * - Single-component: serviceName = deploymentName (deployer emits service
 *   under that exact name; see k8s-deployer.k8sResourceName).
 * - Multi-component: serviceName = `${deploymentName}-${componentName}` for
 *   the component that owns the ingress port.
 * - Legacy single-image entries (no components array): fall back to the
 *   top-level networking.ingress_ports.
 */
export function resolveIngressBackend(
  entry: CatalogEntryLike,
  deploymentName: string,
): { serviceName: string; port: number } {
  if (entry.type === 'database' || entry.type === 'service') {
    throw new NotIngressableError(
      `Catalog type '${entry.type}' cannot be exposed via Ingress (databases and internal services are cluster-only).`,
      'by-design',
    );
  }

  const components = entry.components ?? [];
  if (components.length > 0) {
    const ingressComponents = components.filter(c =>
      (c.ports ?? []).some(p => p.ingress === true),
    );
    if (ingressComponents.length === 0) {
      throw new NotIngressableError(
        'No component declares an ingress: true port — this deployment cannot be routed.',
      );
    }
    // Validator ensures only one at sync-time; if multiple sneak in at
    // runtime (e.g. an older DB row), pick the first deterministically.
    const comp = ingressComponents[0];
    const ingressPort = (comp.ports ?? []).find(p => p.ingress === true)!;
    const serviceName = components.length <= 1
      ? deploymentName
      : `${deploymentName}-${comp.name}`;
    return { serviceName, port: ingressPort.port };
  }

  // Legacy path: no components array → single-image runtime. Use the
  // networking.ingress_ports declaration if present.
  const topPort = entry.networking?.ingress_ports?.[0]?.port;
  if (typeof topPort === 'number') {
    return { serviceName: deploymentName, port: topPort };
  }

  throw new NotIngressableError(
    'Catalog entry has no components and no networking.ingress_ports — nothing to route to.',
  );
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Reconcile the Ingress resource for a tenant namespace.
 * Builds rules from ingress_routes that have deployments assigned.
 * If no routable routes exist, deletes the Ingress.
 */
/**
 * Group plain (non-mTLS) route builds by the certificate Secret serving
 * each build's host. Key `''` = the stable `<ns>-ingress` object (no cert
 * or the primary secret); every other key becomes its own
 * `<ns>-ingress-tls-<hash>` split so Traefik actually references — and
 * therefore serves — every issued certificate.
 *
 * KNOWN RESIDUAL: mTLS-partitioned routes reference only their CANONICAL
 * host's secret; a www-alternate host on an mTLS route with a DIFFERENT
 * per-hostname cert still ends up unreferenced (rare combination —
 * mTLS + www-redirect + non-wildcard certs; tracked, not fixed here to
 * avoid changing the alternate host's client-cert posture).
 *
 * Exported pure for unit tests.
 */
export function groupRoutesByCertSecret(
  builds: ReadonlyArray<{ host: string; routes: TraefikRoute[] }>,
  hostCertSecret: ReadonlyMap<string, string>,
  primaryTlsSecret: string | null,
): Map<string, TraefikRoute[]> {
  const grouped = new Map<string, TraefikRoute[]>();
  for (const build of builds) {
    const secret = hostCertSecret.get(build.host);
    const key = secret && secret !== primaryTlsSecret ? secret : '';
    const bucket = grouped.get(key);
    if (bucket) bucket.push(...build.routes);
    else grouped.set(key, [...build.routes]);
  }
  return grouped;
}

export async function reconcileIngress(
  db: Database,
  k8s: K8sClients,
  tenantId: string,
  namespace: string,
): Promise<void> {
  // A suspended tenant's IngressRoutes carry the suspend redirect
  // (tenant-lifecycle/ingress-suspend.ts: marker annotation + Middleware
  // reference). Every write below is a full REPLACE built from
  // ingress_routes, which knows nothing about suspension — so any reconcile
  // in the suspend window (a cert issuing, the bandwidth meter, the
  // verification cron, an admin edit) silently put the tenant's sites back
  // online.
  //
  // Keyed on tenants.status — the lifecycle's source of truth — not on the
  // marker: the status stamp (hook order 250) runs BEFORE ingress-suspend /
  // ingress-resume / ingress-reconcile (300/310), so it is already
  // 'suspended' before the marker goes on and already 'active' before resume
  // starts. A resume that cleared only some markers therefore still heals:
  // the ingress-reconcile hook (and any later reconcile) rebuilds the routes
  // and the full replace drops the stale markers. Changes made while
  // suspended apply on resume.
  const [tenantRow] = await db.select({ status: tenants.status }).from(tenants).where(eq(tenants.id, tenantId));
  if (tenantRow?.status === 'suspended') {
    console.warn(`[ingress-reconcile] ${namespace}: tenant is suspended — skipping (changes apply on resume)`);
    return;
  }

  // Get all domains for this tenant
  const tenantDomains = await db.select().from(domains).where(eq(domains.tenantId, tenantId));
  const domainIds = tenantDomains.map(d => d.id);

  const ingressName = `${namespace}-ingress`;

  if (domainIds.length === 0) {
    await removeTenantIngress(db, k8s, tenantId, namespace, ingressName);
    return;
  }

  // Get all routable ingress routes for this tenant's domains. A route is
  // routable when it has an assigned target (deployment OR private_worker —
  // migration 0076 added the private_worker_id polymorphic column) OR when it
  // is redirect-only: a `redirect_url` with no target is a hostname that exists
  // purely to 301 elsewhere. Requiring a target used to drop those rows here,
  // so the operator's redirect was accepted by the API, stored, and then never
  // materialised into an IngressRoute — Traefik had no router for the host and
  // answered with its own 404.
  const allRoutes = await db.select().from(ingressRoutes);
  const tenantRoutes = allRoutes.filter(
    r =>
      domainIds.includes(r.domainId)
      && isRoutable(r)
      && r.status === 'active',
  );

  // Auto-migrate: create ingress_routes for legacy domains with deploymentId
  for (const domain of tenantDomains) {
    if (!domain.deploymentId) continue;
    const alreadyRouted = tenantRoutes.some(r => r.hostname === domain.domainName);
    if (alreadyRouted) continue;

    try {
      await createRoute(db, domain.id, tenantId, domain.domainName, domain.deploymentId);
    } catch {
      // Route already exists or creation failed — continue
    }
  }

  // Re-fetch routes after migration
  const updatedAllRoutes = await db.select().from(ingressRoutes);
  // Exclude routes on a domain that a deployment in Ziti mode (tunneler) uses:
  // its public Ingress is never created — zero-trust on the network layer.
  // Worked out now, from the routes and modes as they are, not read from the
  // flag above: a route added or re-pointed since the last network-access
  // save would otherwise publish a Ziti-mode app.
  const suppressedDomainIds = await syncDomainSuppression(db, tenantId);
  // A switched-off route (enabled=false) is left out here and in
  // buildAllRouteSpecs alike: no router, no Middlewares. Its row, DNS records
  // and certificate stay, so switching it back on rebuilds the same thing.
  // (The auto-migrate check above still counts it — it exists.)
  const updatedRoutes = updatedAllRoutes.filter(
    r =>
      domainIds.includes(r.domainId)
      && isServed(r)
      && !suppressedDomainIds.has(r.domainId),
  );

  // A redirect-only route needs a `services[]` entry it can legally reference
  // from its own namespace. Create the sink once, only when one of these
  // routes actually exists, so tenants with no redirect routes get no extra
  // object. Best-effort: a failure here must not stop the tenant's other
  // routes from reconciling.
  if (updatedRoutes.some(isRedirectOnly)) {
    try {
      await ensureRedirectSinkService(k8s, namespace);
    } catch (err) {
      console.warn(
        `[ingress-reconcile] ${namespace}: redirect-sink Service could not be ensured — `
        + `redirect-only routes will not serve until it exists: `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (updatedRoutes.length === 0) {
    await removeTenantIngress(db, k8s, tenantId, namespace, ingressName);
    return;
  }

  // Build deployment → (service, port) lookup. For multi-component apps
  // (WordPress, Immich, Nextcloud, …) the routable K8s service is the
  // `<deployment>-<component>` one, not the deployment name itself. Also
  // catches the hardcoded 8080 bug — each catalog entry declares its own
  // ingress port via components[*].ports[*].ingress = true.
  const tenantDeployments = await db.select().from(deployments).where(eq(deployments.tenantId, tenantId));
  // Custom deployments (ADR-036) carry no catalog entry; PR-2 wires
  // their ingress backends via a separate path. Drop them here so the
  // catalog inArray lookup is well-typed.
  const entryIds = [...new Set(
    tenantDeployments.map(d => d.catalogEntryId).filter((id): id is string => id !== null),
  )];
  const entryRows = entryIds.length > 0
    ? await db.select().from(catalogEntries).where(inArray(catalogEntries.id, entryIds))
    : [];
  const entryMap = new Map(entryRows.map(e => [e.id, e]));

  const backendMap = new Map<string, { serviceName: string; port: number }>();
  for (const d of tenantDeployments) {
    if (d.catalogEntryId === null) {
      // Custom deployment (ADR-036): no catalog entry. The ingressEligible
      // port is resolved from the customSpec on a per-route basis below,
      // using route.servicePort when set, else the first ingressEligible port.
      // Register a placeholder so the route loop can distinguish "custom" from
      // "missing/broken catalog" — the actual per-route resolution happens when
      // we iterate routes below using the customSpec on the deployment row.
      continue;
    }
    const entry = entryMap.get(d.catalogEntryId);
    if (!entry) continue;
    try {
      backendMap.set(d.id, resolveIngressBackend(entry, d.name));
    } catch (err) {
      // Not ingressable. Skip — the reconciler leaves this deployment off
      // the Ingress either way.
      //
      // Only a MISCONFIGURED entry is worth recording. A `database`/`service`
      // tier is cluster-only by definition, and this loop visits every
      // deployment in the tenant on every reconcile — so stamping it here
      // meant each Ingress rebuild re-branded every healthy database with a
      // permanent "Last error", clobbering any real error already on the row
      // and never clearing.
      if (err instanceof NotIngressableError) {
        if (err.kind === 'misconfigured') {
          try {
            await db.update(deployments)
              .set({ lastError: err.message })
              .where(eq(deployments.id, d.id));
          } catch { /* best-effort logging */ }
        }
      } else {
        throw err;
      }
    }
  }

  // Build custom-deployment lookup by id for fast per-route resolution.
  const customDeploymentMap = new Map(
    tenantDeployments.filter(d => d.catalogEntryId === null).map(d => [d.id, d]),
  );

  // Build private-worker → (service, port) lookup. Each active worker has a
  // per-worker ClusterIP Service `pw-<id>` in the tenant's namespace
  // (created by private-workers/reconciler.ts) backed by the frps pod
  // bound to the worker's exposed_port. The Ingress backend is that
  // Service — same shape as a deployment-targeted route.
  const privateWorkerBackends = new Map<string, { serviceName: string; port: number }>();
  const tenantPrivateWorkers = await db
    .select()
    .from(privateWorkers)
    .where(eq(privateWorkers.tenantId, tenantId));
  for (const pw of tenantPrivateWorkers) {
    if (pw.status !== 'active' && pw.status !== 'pending') continue;
    privateWorkerBackends.set(pw.id, {
      serviceName: `pw-${pw.id}`,
      port: pw.exposedPort,
    });
  }

  // Map every active route to its backend (deployment / custom / private
  // worker). The result is keyed by route id so the route-spec builder
  // can resolve service+port without re-reading the catalog.
  interface RouteRowLike {
    id: string;
    deploymentId: string | null;
    privateWorkerId: string | null;
    redirectUrl: string | null;
    servicePort: number | null;
    hostname: string;
    path: string | null;
    wwwRedirect: string;
    domainId: string;
  }

  const resolveBackend = (route: RouteTargetFields & { servicePort: number | null }): { serviceName: string; port: number } | null => {
    // Redirect-only: nothing of its own to serve. Point at the in-namespace
    // ExternalName sink purely to satisfy the CRD's required services[]; the
    // redirect Middleware short-circuits with a 301 first.
    if (isRedirectOnly(route)) {
      return { serviceName: REDIRECT_SINK_SERVICE_NAME, port: REDIRECT_SINK_PORT };
    }
    if (route.privateWorkerId) {
      return privateWorkerBackends.get(route.privateWorkerId) ?? null;
    }
    if (route.deploymentId) {
      const catalogBackend = backendMap.get(route.deploymentId);
      if (catalogBackend) return catalogBackend;
      // Custom deployment: resolve from customSpec.
      const dep = customDeploymentMap.get(route.deploymentId);
      if (dep?.customSpec) {
        const spec = dep.customSpec as SpecPortsLike;
        const services = Object.entries(spec.services ?? {});
        if (services.length > 0) {
          // Shared with the port-edit path, which refuses an edit that would
          // leave a route resolving to nothing here.
          const resolved = resolveCustomRoutePort(spec, route.servicePort);
          if (resolved) {
            // Derive the name from the SAME function the deployer used to
            // create the object. This used to be re-derived here as
            // `dep.name` / `${dep.name}-${svcName}`, dropping the port
            // suffix the deployer appends — so Traefik was pointed at a
            // Service that does not exist and every hostname routed to a
            // custom deployment answered 404 while the route, the
            // certificate and the pods all looked healthy.
            const k8sSvcName = serviceObjectName(
              dep.name,
              resolved.svcName,
              services.length,
              resolved.portName,
            );
            return { serviceName: k8sSvcName, port: resolved.port };
          }
        }
      }
    }
    return null;
  };

  // Build per-route Middleware + child-route specs. Each RouteSpec
  // carries the Middleware bodies to apply BEFORE the IngressRoute
  // references them and the list of names attached to the route entry
  // in spec.routes[].middlewares.
  const routeSpecs = await buildAllRouteSpecs(db, k8s, tenantId, domainIds, resolveBackend);

  // Apply every Middleware first. Track the names actually applied so we
  // can GC orphans afterwards.
  const expectedMiddlewareNames = new Set<string>();
  for (const spec of routeSpecs.values()) {
    for (const mw of spec.middlewares) {
      await applyMiddleware(k8s.custom, mw);
      expectedMiddlewareNames.add(mw.metadata.name);
    }
  }

  // Build the IngressRoute spec.routes[] from the merged set. Each
  // ingress_routes row produces 1 primary route + 0..N child routes
  // (protected directories) on the same hostname.
  //
  // mTLS PARTITION: Traefik's `tls.options` (which carries the client-cert
  // requirement) is scoped per-IngressRoute, not per-router, and a host
  // present with two different TLSOptions makes Traefik error ("found
  // different TLS options for the same host"). So mTLS-enabled routes go
  // into their OWN IngressRoute (each with a per-route TLSOption); all
  // other routes stay in the shared tenant IngressRoute.
  // Plain routes keep their HOST association so they can later be grouped
  // by TLS-certificate Secret — see the per-secret IngressRoute split below.
  const plainBuilds: Array<{ host: string; routes: TraefikRoute[] }> = [];
  const mtlsBuilds: Array<{ routeId: string; host: string; policy: RouteMtlsPolicy; routes: TraefikRoute[] }> = [];
  const tlsHostnames = new Set<string>();
  for (const route of updatedRoutes as RouteRowLike[]) {
    const spec = routeSpecs.get(route.id);
    if (!spec) continue;
    const backend = resolveBackend(route);
    if (!backend) continue;

    // www redirect rewrite: the original code rewrote `route.hostname`
    // to the canonical form (with or without www); the wwwredir
    // Middleware (created in annotation-sync) handles the actual
    // redirect for the non-canonical form. We keep the same canonical-
    // hostname behaviour here so cert provisioning targets the right
    // SAN.
    const { canonical: canonicalHost, alternate: alternateHost } = wwwRedirectHosts(
      route.hostname,
      route.wwwRedirect as 'none' | 'add-www' | 'remove-www',
    );
    tlsHostnames.add(canonicalHost);
    // The alternate form needs a certificate too: a browser hitting
    // https://<alternate> completes the TLS handshake BEFORE Traefik can
    // issue the redirect, so a cert covering only the canonical name fails
    // with a name mismatch and the redirect is never seen.
    if (alternateHost) tlsHostnames.add(alternateHost);

    // Primary route: matches the canonical hostname (no path prefix
    // unless explicitly set in route.path).
    //
    // Middleware ordering (left-to-right execution): annotation-sync
    // already prepended the platform-wide `crowdsec@traefik` ref to
    // spec.middlewareRefs, so the same list flows into both the
    // primary route AND every protected-dir child route below.
    const primary: TraefikRoute = {
      match: routeMatch(canonicalHost, route.path),
      kind: 'Rule',
      // Wildcards get an explicit low priority; exact hosts keep
      // Traefik's default so their behaviour is unchanged.
      ...routePriorityFields(canonicalHost, route.path),
      ...(spec.middlewareRefs.length > 0 ? { middlewares: spec.middlewareRefs } : {}),
      services: [{ name: backend.serviceName, port: backend.port }],
    };
    // Protected-directory child routes (higher priority — set by
    // buildProtectedDirChildRoutes; they reuse parentMiddlewareRefs
    // which already carries crowdsec at slot 0).
    // Alternate-host router: the ONLY thing that makes the non-canonical form
    // reachable. Without it the bare/www variant matched no router at all and
    // Traefik answered 404 — half of "enabling www-redirect kills the route".
    //
    // It carries the redirect middleware and nothing else, which is what makes
    // a self-redirect structurally impossible: this router never serves a
    // request for the canonical host, so the redirect cannot fire on its own
    // target no matter what the pattern says.
    const alternateRoutes: TraefikRoute[] = [];
    if (alternateHost) {
      const wwwRef = spec.middlewareRefs.filter((m) => m.name.endsWith('-wwwredir'));
      alternateRoutes.push({
        match: routeMatch(alternateHost, route.path),
        kind: 'Rule',
        ...routePriorityFields(alternateHost, route.path),
        ...(wwwRef.length > 0 ? { middlewares: wwwRef } : {}),
        // A service is required by the CRD even though the middleware
        // short-circuits with a 308 before the backend is consulted.
        services: [{ name: backend.serviceName, port: backend.port }],
      });
    }

    const entryRoutes: TraefikRoute[] = [primary, ...alternateRoutes, ...spec.childRoutes];

    // Partition on mTLS. verify_mode `optional_no_ca` needs no CA; `on`
    // and `optional` require the CA Secret (route-mtls-<id>) materialised
    // by annotation-sync. If enabled-but-no-CA, we can't verify — log and
    // fall back to a plain route rather than silently break TLS.
    const mtlsPolicy = await loadRouteMtlsPolicy(db, route.id);
    if (mtlsPolicy && (mtlsPolicy.hasCa || mtlsPolicy.verifyMode === 'optional_no_ca')) {
      mtlsBuilds.push({ routeId: route.id, host: canonicalHost, policy: mtlsPolicy, routes: entryRoutes });
    } else {
      if (mtlsPolicy && !mtlsPolicy.hasCa) {
        console.warn(`[ingress-reconcile] ${canonicalHost}: mTLS enabled (verify_mode=${mtlsPolicy.verifyMode}) but no CA available — enforcement skipped`);
      }
      // The alternate (www/non-www) host may resolve to a DIFFERENT
      // certificate than the canonical one — keep it as its own build so
      // the per-secret grouping can place each router with its cert.
      plainBuilds.push({ host: canonicalHost, routes: [primary, ...spec.childRoutes] });
      if (alternateHost && alternateRoutes.length > 0) {
        plainBuilds.push({ host: alternateHost, routes: alternateRoutes });
      }
    }
  }

  if (plainBuilds.length === 0 && mtlsBuilds.length === 0) {
    await removeTenantIngress(db, k8s, tenantId, namespace, ingressName);
    return;
  }

  // Resolve TLS secret names via the certificates module. cert-manager
  // owns the Certificate CR + Secret lifecycle; we just pick which Secret
  // each IngressRoute references. `primaryTlsSecret` (first host) anchors
  // the shared tenant IngressRoute (Traefik SNI-routes additional hosts
  // from the default store); `hostCertSecret` gives each split mTLS
  // IngressRoute its own hostname's server cert.
  const autoTls = await isAutoTlsEnabled(db);
  const hostCertSecret = new Map<string, string>();
  let primaryTlsSecret: string | null = null;
  if (autoTls) {
    // Sorted iteration pins WHICH cert becomes `primaryTlsSecret` — the
    // primary now decides object membership (stable `<ns>-ingress` vs a
    // `-tls-<hash>` split), and an unordered DB read would let it flap
    // between reconciles, churning objects for no user-visible change.
    for (const hostname of [...tlsHostnames].sort()) {
      // Find the domain row matching this hostname so we can pass its
      // id to ensureRouteCertificate (it looks up dns_provider settings
      // by domainId).
      //
      // MOST SPECIFIC wins: a tenant can hold both `example.test` and
      // `a.example.test` as separate domains with different DNS provider
      // groups. The previous `find()` took whichever row came back first,
      // so `x.a.example.test` could be issued against the parent zone —
      // and a wildcard hostname resolves through its parent name.
      const matchingDomain = longestMatchingDomain(hostname, tenantDomains);
      if (!matchingDomain) continue;
      try {
        const cert = await ensureRouteCertificate(db, k8s, matchingDomain.id, hostname);
        if (cert.skipped) {
          console.warn(`[ingress-reconcile] ${hostname}: cert skipped (${cert.reason ?? 'unknown'})`);
          continue;
        }
        if (!cert.secretName) {
          console.warn(`[ingress-reconcile] ${hostname}: cert ready but no secretName returned`);
          continue;
        }
        hostCertSecret.set(hostname, cert.secretName);
        if (!primaryTlsSecret) primaryTlsSecret = cert.secretName;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[ingress-reconcile] ${hostname}: ensureRouteCertificate threw: ${msg}`);
      }
    }
  }

  // Non-mTLS routes, grouped BY CERTIFICATE SECRET. An IngressRoute's
  // `tls.secretName` is single-valued, and Traefik only loads certificates
  // that some IngressRoute actually references — a Ready cert-manager
  // Secret nobody points at never enters the SNI store, so every domain
  // after the first served TRAEFIK DEFAULT CERT while the UI said
  // "issued". One IngressRoute
  // per secret registers every issued certificate; SNI matching across
  // routers is global, so routing behaviour is unchanged.
  const groupedBySecret = groupRoutesByCertSecret(plainBuilds, hostCertSecret, primaryTlsSecret);

  const expectedTlsSplits = new Set<string>();
  if (plainBuilds.length > 0) {
    const primaryRoutes = groupedBySecret.get('') ?? [];
    if (primaryRoutes.length > 0) {
      await applyIngressRoute(k8s.custom, buildIngressRoute({
        name: ingressName,
        namespace,
        routes: primaryRoutes,
        entryPoints: ['websecure'],
        ...(primaryTlsSecret ? { tls: { secretName: primaryTlsSecret } } : {}),
        labels: {
          'hosting-platform/tenant-id': tenantId,
        },
      }));
    } else {
      // Every plain route carries a non-primary secret — the stable name
      // would be empty; drop it so it doesn't serve a stale route set.
      await deleteIngressRoute(k8s.custom, namespace, ingressName);
    }
    for (const [secret, routes] of groupedBySecret) {
      if (secret === '') continue;
      const short = createHash('sha256').update(secret).digest('hex').slice(0, 8);
      const splitName = `${ingressName}-tls-${short}`;
      await applyIngressRoute(k8s.custom, buildIngressRoute({
        name: splitName,
        namespace,
        routes,
        entryPoints: ['websecure'],
        tls: { secretName: secret },
        labels: {
          'hosting-platform/tenant-id': tenantId,
          'hosting-platform/purpose': 'tls-split',
        },
      }));
      expectedTlsSplits.add(splitName);
    }
  } else {
    // Every route is mTLS — the shared IngressRoute would carry nothing.
    await deleteIngressRoute(k8s.custom, namespace, ingressName);
  }
  await gcOrphanTlsSplits(k8s, namespace, expectedTlsSplits);

  // Per-route mTLS IngressRoutes + TLSOptions. Traefik enforces the CA
  // check at the TLS handshake (per connection); revocation is enforced
  // separately by the forwardAuth serial check that annotation-sync wired
  // into spec.middlewareRefs (Traefik v3.7 OSS TLSOption has no CRL field).
  const expectedTlsOptions = new Set<string>();
  const expectedMtlsIngress = new Set<string>();
  for (const b of mtlsBuilds) {
    const short = b.routeId.slice(0, 8);
    const optionName = `mtls-${short}`;
    const mtlsIngressName = `${ingressName}-mtls-${short}`;
    const caSecretName = `route-mtls-${short}`;
    const needsCa = b.policy.verifyMode !== 'optional_no_ca';

    await applyTLSOption(k8s.custom, buildTLSOption({
      name: optionName,
      namespace,
      clientAuthType: clientAuthTypeForVerifyMode(b.policy.verifyMode),
      ...(needsCa ? { secretNames: [caSecretName] } : {}),
      labels: {
        'hosting-platform/tenant-id': tenantId,
        'hosting-platform/route-id': b.routeId,
        'hosting-platform/purpose': 'mtls-tlsoption',
      },
    }));
    expectedTlsOptions.add(optionName);

    const certSecret = hostCertSecret.get(b.host) ?? primaryTlsSecret;
    await applyIngressRoute(k8s.custom, buildIngressRoute({
      name: mtlsIngressName,
      namespace,
      routes: b.routes,
      entryPoints: ['websecure'],
      tls: {
        ...(certSecret ? { secretName: certSecret } : {}),
        options: { name: optionName, namespace },
      },
      labels: {
        'hosting-platform/tenant-id': tenantId,
        'hosting-platform/route-id': b.routeId,
        'hosting-platform/mtls': 'true',
      },
    }));
    expectedMtlsIngress.add(mtlsIngressName);
  }

  // GC mTLS artefacts (TLSOptions + split IngressRoutes) whose routes no
  // longer have mTLS enabled.
  await gcOrphanMtls(k8s, namespace, expectedTlsOptions, expectedMtlsIngress);

  // Force-HTTPS HTTP entrypoint — parallel IngressRoute on `web` that
  // 301s HTTP → HTTPS for every route with forceHttps=true. Without
  // this the customer-visible "Force HTTPS" toggle was a no-op
  // (annotation-sync.ts:226-231 documented the gap). Apply only when
  // there's at least one forceHttps=true route — keeps the cluster
  // clean of empty IngressRoutes for tenants who don't use the
  // toggle. When the last forceHttps=true route is unset, the next
  // reconcile deletes the HTTP IngressRoute via the empty-routes
  // path below.
  const httpRoutes = buildForceHttpsRoutes(
    updatedRoutes as ForceHttpsRouteRow[],
    (id) => {
      // resolveBackend is closed over above; mirror its shape here so
      // the helper stays pure (no Database / k8s).
      const r = (updatedRoutes as RouteRowLike[]).find((x) => x.id === id);
      return r ? resolveBackend(r) : null;
    },
    namespace,
  );
  const httpIngressName = `${ingressName}-http`;
  if (httpRoutes.length > 0) {
    const httpBody = buildIngressRoute({
      name: httpIngressName,
      namespace,
      routes: httpRoutes,
      entryPoints: ['web'],
      // No tls block — HTTP entrypoint is plaintext by design; the
      // force-https Middleware sends the 301 before any response body.
      labels: {
        'hosting-platform/tenant-id': tenantId,
        'hosting-platform/entrypoint': 'web',
      },
    });
    await applyIngressRoute(k8s.custom, httpBody);
  } else {
    // No forceHttps routes — make sure a previously-applied HTTP
    // IngressRoute is removed. deleteIngressRoute is idempotent (404
    // is swallowed in the implementation).
    await deleteIngressRoute(k8s.custom, namespace, httpIngressName);
  }

  // GC orphan Middlewares that this tenant's reconcile no longer
  // produces. Limited to labels matching hosting-platform/route-id IN
  // (current route ids) — anything else (cluster-shared admin-auth
  // Middlewares, oauth2-proxy break-glass middleware, …) stays put.
  await gcOrphanMiddlewares(db, k8s, tenantId, namespace, expectedMiddlewareNames);

  await reconcileSites(db, k8s, tenantId, namespace);
  await reconcileSignInGate(db, k8s, tenantId);
}

/**
 * Multi-host site config. Run from HERE rather than at each call site because
 * reconcileIngress is the one place every route mutation already funnels
 * through — create, patch, delete, the settings PATCHes, the bandwidth cap
 * and the mTLS paths all reach it. A new caller therefore cannot forget to
 * update site config and leave a hostname served from the wrong folder. That
 * includes the exits where the tenant serves nothing (removeTenantIngress):
 * the last route's site entry has to go as well.
 *
 * Non-blocking: an unreachable pod must not fail the ingress reconcile that
 * just applied the tenant's routers. The reconciler is idempotent and runs
 * again on the next route change, so a miss here is recovered, not lost.
 */
async function reconcileSites(db: Database, k8s: K8sClients, tenantId: string, namespace: string): Promise<void> {
  try {
    await reconcileTenantSites(db, { core: k8s.core, apps: k8s.apps }, tenantId, namespace, process.env.KUBECONFIG_PATH);
  } catch (err) {
    console.warn('[ingress-reconcile] multihost site reconcile failed (non-blocking)', err);
  }
}

/**
 * The tenant's sign-in gate (ingress-auth/reconciler.ts), for the same reason
 * as site config: a protected route deleted, renamed, given a www redirect or
 * pointed elsewhere, and a tenant archived or deleted, all reach this
 * function, and the gate's hosts, policy and existence follow its routes. The
 * gate's own `/oauth2` router is part of the route's IngressRoute already;
 * this keeps the proxy in step (and removes it with the last protected route).
 *
 * Non-blocking, like reconcileSites: the routers above are already applied,
 * and the gate is reconciled again on the next change and every startup.
 */
async function reconcileSignInGate(db: Database, k8s: K8sClients, tenantId: string): Promise<void> {
  const encryptionKey = process.env.PLATFORM_ENCRYPTION_KEY;
  if (!encryptionKey) return;
  try {
    const { reconcileTenant } = await import('../ingress-auth/reconciler.js');
    const out = await reconcileTenant({ db, k8s, encryptionKey }, tenantId);
    if (out.error) console.warn(`[ingress-reconcile] sign-in gate for tenant ${tenantId}: ${out.error}`);
  } catch (err) {
    console.warn('[ingress-reconcile] sign-in gate reconcile failed (non-blocking)', err);
  }
}

/**
 * The tenant serves nothing: remove everything reconcileIngress puts on the
 * cluster for it — the shared IngressRoute, its HTTP→HTTPS companion on the
 * `web` entrypoint, the TLS splits, the mTLS IngressRoutes and their
 * TLSOptions — then the Middlewares they referenced, and bring site config in
 * step.
 *
 * The three exits that reach this used to tear down by hand, each its own
 * subset. "No domains left" and "no routable route left" deleted only the
 * shared IngressRoute, so deleting a tenant's last route or its domain kept the
 * hostname's HTTP router (and any mTLS router) alive: plain-HTTP requests for a
 * site that no longer existed still got a redirect. One function, one list.
 */
async function removeTenantIngress(
  db: Database,
  k8s: K8sClients,
  tenantId: string,
  namespace: string,
  ingressName: string,
): Promise<void> {
  // The routers and their TLS objects, then the Middlewares they referenced.
  await deleteIngressRoute(k8s.custom, namespace, ingressName);
  await deleteIngressRoute(k8s.custom, namespace, `${ingressName}-http`);
  await gcOrphanTlsSplits(k8s, namespace, new Set());
  await gcOrphanMtls(k8s, namespace, new Set(), new Set());
  await gcOrphanMiddlewares(db, k8s, tenantId, namespace, new Set());
  await reconcileSites(db, k8s, tenantId, namespace);
  await reconcileSignInGate(db, k8s, tenantId);
}

// ─── Force-HTTPS HTTP-entrypoint routes ────────────────────────────────────
//
// A parallel IngressRoute on the `web` (HTTP) entrypoint that redirects
// HTTP → HTTPS for every route with forceHttps=true. The `redirectScheme`
// Middleware is already emitted by annotation-sync (`r-<id>-force-https`);
// this builder produces the TraefikRoute entries that attach it.
//
// The route's services[] points at the same backend as the HTTPS route
// because TraefikRoute requires the field — the redirectScheme Middleware
// returns 301 before any traffic reaches the service. Other Middlewares
// (IP allowlist, rate limit, auth) are deliberately NOT attached on the
// HTTP route: every HTTP request gets the redirect, so enforcing those
// gates on HTTP would be redundant + leak rejection signals on a
// channel the operator wants closed anyway.

export interface ForceHttpsRouteRow {
  readonly id: string;
  readonly hostname: string;
  readonly path: string | null | undefined;
  readonly forceHttps: number;
  readonly wwwRedirect: 'none' | 'add-www' | 'remove-www';
}

export function buildForceHttpsRoutes(
  routes: ReadonlyArray<ForceHttpsRouteRow>,
  resolveBackend: (routeId: string) => { serviceName: string; port: number } | null,
  namespace: string,
): TraefikRoute[] {
  const out: TraefikRoute[] = [];
  for (const route of routes) {
    if (!route.forceHttps) continue;
    const backend = resolveBackend(route.id);
    // Without a backend we can't construct services[]; skip the same
    // way the HTTPS reconciler does (k8s-ingress.ts:352). Suspended /
    // orphaned routes silently produce no HTTP redirect entry.
    if (!backend) continue;

    // Use the same canonical-hostname logic the HTTPS path uses so the
    // www redirect Middleware target matches the HTTPS-side advertised
    // host (add-www → www.<host>, remove-www → <host> sans www).
    const { canonical: canonicalHost, alternate: altHost } = wwwRedirectHosts(
      route.hostname,
      route.wwwRedirect as 'none' | 'add-www' | 'remove-www',
    );

    out.push({
      match: routeMatch(canonicalHost, route.path),
      kind: 'Rule',
      ...routePriorityFields(canonicalHost, route.path),
      middlewares: [{ name: middlewareName(route.id, 'force-https'), namespace }],
      services: [{ name: backend.serviceName, port: backend.port }],
    });

    // The ALTERNATE host needs a :80 router too. This helper computed
    // `altHost` from day one and then never used it, so with add-www a
    // visitor typing http://<apex> got Traefik's unrouted 404 while
    // http://www.<apex>, https://<apex> and https://www.<apex> all worked —
    // observed live on production.
    //
    // It carries the route's wwwredir Middleware, not force-https: the
    // wwwredir redirectRegex matches `^https?://<alt>` and targets
    // `https://<canonical>`, so http://<alt> reaches the canonical HTTPS
    // origin in ONE 308 instead of bouncing through https://<alt> first.
    // The Middleware exists exactly when altHost does — annotation-sync
    // creates it for every route whose wwwRedirect is not 'none', which is
    // the same condition wwwRedirectHosts() uses to return a non-null alt.
    if (altHost) {
      out.push({
        match: routeMatch(altHost, route.path),
        kind: 'Rule',
        ...routePriorityFields(altHost, route.path),
        middlewares: [{ name: middlewareName(route.id, 'wwwredir'), namespace }],
        // Required by the CRD; the middleware 308s before the backend is hit.
        services: [{ name: backend.serviceName, port: backend.port }],
      });
    }
  }
  return out;
}

// ─── Middleware orphan cleanup ──────────────────────────────────────────────

/**
 * Delete every hosting-platform-owned Middleware in `namespace` whose
 * name does NOT appear in `keepNames`. Limited by labelSelector so we
 * only touch CRDs we created. Best-effort — failure to clean up an
 * orphan does not abort the reconcile.
 */
/**
 * Which route-owned Middlewares SHOULD exist, read from the database at GC
 * time rather than from the snapshot this pass started with.
 *
 * Two reconciles can overlap — a domain create, a route create, a certificate
 * becoming ready and a settings PATCH all trigger one, and nothing serialises
 * them. The older pass then reaches the GC holding a keep-set from before the
 * newer route existed, and deletes the Middleware the newer pass just applied.
 * The IngressRoute referencing it survives, and Traefik drops the ENTIRE router
 * for a dangling middleware reference — so the tenant's brand-new hostname
 * answers 404 with every other object present and healthy, until any later
 * edit reconciles it again. Observed on DEV (issue #611) on two of three
 * freshly created routes.
 *
 * Re-reading here closes that window: a route created while this pass was
 * running is in the database by the time we decide what to delete.
 */
export async function currentRouteMiddlewareNames(
  db: Database,
  tenantId: string,
  namespace: string,
): Promise<Set<string>> {
  const names = new Set<string>();
  const tenantDomains = await db.select({ id: domains.id }).from(domains).where(eq(domains.tenantId, tenantId));
  const domainIdSet = new Set(tenantDomains.map((d) => d.id));
  if (domainIdSet.size === 0) return names;

  const allRoutes = await db.select().from(ingressRoutes);
  for (const route of allRoutes) {
    if (!domainIdSet.has(route.domainId)) continue;
    // A switched-off route wants no Middlewares — it has no router to use them.
    if (!route.enabled) continue;
    // Settings still decide: a route whose force-HTTPS (or HSTS, or rate
    // limit) was turned OFF produces no name here, so its Middleware is still
    // swept. This only protects Middlewares the current settings still want.
    const built = buildMiddlewaresForRoute(route as never, route.id, namespace);
    for (const mw of built.middlewares) names.add(mw.metadata.name);
  }
  return names;
}

async function gcOrphanMiddlewares(
  db: Database,
  k8s: K8sClients,
  tenantId: string,
  namespace: string,
  keepNames: ReadonlySet<string>,
): Promise<void> {
  try {
    const fresh = await currentRouteMiddlewareNames(db, tenantId, namespace);
    const existing = await listMiddlewares(
      k8s.custom,
      namespace,
      'app.kubernetes.io/managed-by=platform-api',
    );
    for (const mw of existing) {
      if (keepNames.has(mw.name) || fresh.has(mw.name)) continue;
      // Don't sweep Middlewares we DON'T own — only orphans tied to a
      // route-id (the buildMiddlewaresForRoute / mTLS / OIDC builders
      // always stamp hosting-platform/route-id). suspend Middlewares
      // managed by ingress-suspend get their own GC pass.
      const isRouteOwned = 'hosting-platform/route-id' in mw.labels
        || 'hosting-platform/dir-id' in mw.labels;
      if (!isRouteOwned) continue;
      try {
        await deleteMiddleware(k8s.custom, namespace, mw.name);
      } catch (err) {
        console.warn(`[ingress-reconcile] GC of orphan Middleware ${namespace}/${mw.name} failed:`, err);
      }
    }
  } catch (err) {
    console.warn(`[ingress-reconcile] failed to list Middlewares for GC in ${namespace}:`, err);
  }
}

/**
 * GC the split mTLS artefacts — per-route TLSOption CRs and their dedicated
 * IngressRoutes — for routes that no longer have mTLS enabled (config
 * disabled/deleted, or the route removed). Scoped by our own labels so we
 * never touch a resource we didn't create.
 */
/**
 * GC the per-certificate split IngressRoutes (`<ns>-ingress-tls-<hash>`)
 * whose secret no longer serves any route — a removed domain would
 * otherwise leave its split object routing stale hosts forever.
 */
async function gcOrphanTlsSplits(
  k8s: K8sClients,
  namespace: string,
  keep: ReadonlySet<string>,
): Promise<void> {
  try {
    const routes = await listIngressRoutes(k8s.custom, namespace, 'hosting-platform/purpose=tls-split');
    for (const ir of routes) {
      if (keep.has(ir.name)) continue;
      try {
        await deleteIngressRoute(k8s.custom, namespace, ir.name);
      } catch (err) {
        console.warn(`[ingress-reconcile] GC of orphan tls-split IngressRoute ${namespace}/${ir.name} failed:`, err);
      }
    }
  } catch (err) {
    console.warn(`[ingress-reconcile] failed to list tls-split IngressRoutes for GC in ${namespace}:`, err);
  }
}

async function gcOrphanMtls(
  k8s: K8sClients,
  namespace: string,
  keepTlsOptions: ReadonlySet<string>,
  keepIngress: ReadonlySet<string>,
): Promise<void> {
  try {
    const options = await listTLSOptions(k8s.custom, namespace, 'hosting-platform/purpose=mtls-tlsoption');
    for (const opt of options) {
      if (keepTlsOptions.has(opt.name)) continue;
      try {
        await deleteTLSOption(k8s.custom, namespace, opt.name);
      } catch (err) {
        console.warn(`[ingress-reconcile] GC of orphan TLSOption ${namespace}/${opt.name} failed:`, err);
      }
    }
  } catch (err) {
    console.warn(`[ingress-reconcile] failed to list TLSOptions for GC in ${namespace}:`, err);
  }
  try {
    const routes = await listIngressRoutes(k8s.custom, namespace, 'hosting-platform/mtls=true');
    for (const ir of routes) {
      if (keepIngress.has(ir.name)) continue;
      try {
        await deleteIngressRoute(k8s.custom, namespace, ir.name);
      } catch (err) {
        console.warn(`[ingress-reconcile] GC of orphan mTLS IngressRoute ${namespace}/${ir.name} failed:`, err);
      }
    }
  } catch (err) {
    console.warn(`[ingress-reconcile] failed to list mTLS IngressRoutes for GC in ${namespace}:`, err);
  }
}

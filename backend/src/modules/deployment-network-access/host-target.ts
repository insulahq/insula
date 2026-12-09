/**
 * Where a deployment in Ziti tunneler mode is reached from inside the
 * cluster: the address the tenant's Ziti service forwards to.
 *
 * The tunneler pod runs `ziti-edge-tunnel run-host`. It hosts every service
 * its identity may Bind, and forwards each connection to the address in that
 * service's `host.v1` config — a config the tenant writes on their own
 * controller. The tenant cannot see Kubernetes Service names (a custom
 * deployment's carries a port suffix), so the panel shows this address for
 * them to copy.
 *
 * It is the Service and port the public Ingress would route to, resolved by
 * the same functions the Ingress reconciler uses: a mesh-only app lands
 * exactly where its public route would have.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import { catalogEntries, deployments, ingressRoutes, tenants } from '../../db/schema.js';
import { NotIngressableError, resolveIngressBackend } from '../domains/k8s-ingress.js';
import { resolveCustomRoutePort, type SpecPortsLike } from '../custom-deployments/route-port.js';
import { serviceObjectName } from '../custom-deployments/k8s-deployer.js';
import type { Database } from '../../db/index.js';

export interface ZitiHostTarget {
  /** In-cluster DNS name of the deployment's Service. */
  readonly address: string;
  readonly port: number;
}

type CatalogEntryForBackend = Parameters<typeof resolveIngressBackend>[0];

export interface HostTargetInput {
  readonly namespace: string;
  readonly deploymentName: string;
  /** Null for a custom (bring-your-own-image) deployment. */
  readonly catalogEntry: CatalogEntryForBackend | null;
  readonly customSpec: Record<string, unknown> | null;
  /**
   * A custom deployment's route pinned to one of several ports lands on that
   * port; the target follows it. Null: the first ingress-eligible port.
   */
  readonly pinnedPort?: number | null;
}

/** Pure: the Service + port, or null when the deployment has nothing routable. */
export function zitiHostTargetFor(input: HostTargetInput): ZitiHostTarget | null {
  const backend = input.catalogEntry
    ? catalogBackend(input.catalogEntry, input.deploymentName)
    : customBackend(input.customSpec, input.deploymentName, input.pinnedPort ?? null);
  if (!backend) return null;
  return {
    address: `${backend.serviceName}.${input.namespace}.svc.cluster.local`,
    port: backend.port,
  };
}

function catalogBackend(
  entry: CatalogEntryForBackend,
  deploymentName: string,
): { serviceName: string; port: number } | null {
  try {
    return resolveIngressBackend(entry, deploymentName);
  } catch (err) {
    if (err instanceof NotIngressableError) return null;
    throw err;
  }
}

function customBackend(
  customSpec: Record<string, unknown> | null,
  deploymentName: string,
  pinnedPort: number | null,
): { serviceName: string; port: number } | null {
  if (!customSpec) return null;
  const spec = customSpec as SpecPortsLike;
  const services = Object.keys(spec.services ?? {});
  const resolved = resolveCustomRoutePort(spec, pinnedPort);
  if (!resolved) return null;
  return {
    serviceName: serviceObjectName(deploymentName, resolved.svcName, services.length, resolved.portName),
    port: resolved.port,
  };
}

/** The target for one deployment, read from the database. Null when it has none. */
export async function loadZitiHostTarget(db: Database, deploymentId: string): Promise<ZitiHostTarget | null> {
  const [dep] = await db
    .select({
      name: deployments.name,
      catalogEntryId: deployments.catalogEntryId,
      customSpec: deployments.customSpec,
      namespace: tenants.kubernetesNamespace,
    })
    .from(deployments)
    .innerJoin(tenants, eq(tenants.id, deployments.tenantId))
    .where(eq(deployments.id, deploymentId));
  if (!dep?.namespace) return null;

  let catalogEntry: CatalogEntryForBackend | null = null;
  if (dep.catalogEntryId) {
    const [entry] = await db
      .select({
        type: catalogEntries.type,
        components: catalogEntries.components,
        networking: catalogEntries.networking,
      })
      .from(catalogEntries)
      .where(eq(catalogEntries.id, dep.catalogEntryId));
    if (!entry) return null;
    catalogEntry = entry as CatalogEntryForBackend;
  }

  // Catalog backends ignore a route's port, as the Ingress reconciler does.
  const [pinned] = catalogEntry ? [] : await db
    .select({ servicePort: ingressRoutes.servicePort })
    .from(ingressRoutes)
    .where(and(eq(ingressRoutes.deploymentId, deploymentId), isNotNull(ingressRoutes.servicePort)))
    .limit(1);

  return zitiHostTargetFor({
    namespace: dep.namespace,
    deploymentName: dep.name,
    catalogEntry,
    customSpec: dep.customSpec,
    pinnedPort: pinned?.servicePort ?? null,
  });
}

/**
 * Which of a tenant's domains stay off the public internet.
 *
 * A domain is suppressed exactly when a deployment in Ziti mode (tunneler)
 * has an ingress route on it, whatever mode the other deployments on it
 * have, and whether they have a network-access row at all. The Ingress
 * reconciler calls this on every rebuild, so a route added, re-pointed or
 * deleted, a deployment deleted, or a mode saved all reach the flag before
 * the Ingress is built from it.
 *
 * Kept free of other module imports: the Ingress reconciler imports it.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';

/**
 * Write domains.suppress_public_ingress for all of the tenant's domains and
 * return the ids of those that are suppressed.
 *
 * One statement under a per-tenant lock: it reads the modes as committed when
 * it runs, so two saves racing each other end with the later one's answer,
 * and a domain that is already right is not written at all — a domain a
 * Ziti-mode app uses is never cleared, not even for a moment.
 */
export async function syncDomainSuppression(db: Database, tenantId: string): Promise<ReadonlySet<string>> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`network-access/${tenantId}`}, 0))`);
    await tx.execute(sql`
      UPDATE domains AS d
         SET suppress_public_ingress = m.mesh_only
        FROM (
          SELECT dd.id,
                 EXISTS (
                   SELECT 1
                     FROM ingress_routes r
                     JOIN deployment_network_access_configs c ON c.deployment_id = r.deployment_id
                    WHERE r.domain_id = dd.id
                      AND c.mode = 'tunneler'
                 ) AS mesh_only
            FROM domains dd
           WHERE dd.tenant_id = ${tenantId}
        ) AS m
       WHERE d.id = m.id
         AND d.suppress_public_ingress IS DISTINCT FROM m.mesh_only`);
    const result = await tx.execute(sql`
      SELECT id FROM domains WHERE tenant_id = ${tenantId} AND suppress_public_ingress`);
    return new Set((result.rows as Array<{ id: string }>).map((r) => r.id));
  });
}

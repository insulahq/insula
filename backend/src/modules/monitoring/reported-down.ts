/**
 * The routes of tenants the platform has already reported down, which the
 * HTTPS availability rules leave out (rules.ts, `$REPORTED_DOWN_SERVICES`).
 *
 * Production, a server outage: the tenants pinned to the dead server answered
 * every request with 503 (no endpoints), and "API availability — high error
 * rate" paged twice, CRITICAL, by email and push, while the operator already
 * had "server down" and "Tenants pinned to <server>: workloads down". The
 * errors were those tenants' own. The rules now judge the rest of the traffic:
 * a fault elsewhere during an outage still pages.
 *
 * "Reported down" = an episode of workload-health (tenant_workload_health_events)
 * whose down alert went out (notify_count > 0), or whose cause is its server
 * being down (reason node_down: the server's own "down" notice reported it,
 * before the tenant alert's grace window ends). An episode that ended within
 * the rule's window still counts — the window still holds its errors.
 *
 * Exact labels, never a namespace prefix: Traefik names a route's series
 * `<ns>-<IngressRoute>-<hash of its rule>` (traffic/traefik-routes.ts), and
 * the live IngressRoutes say which namespace each label belongs to. HTTPS
 * routes only, as the rules judge the `websecure` entrypoint: a plain-HTTP
 * route's failures were never in the figure they would be subtracted from.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import type { LiveRouteIndex, LiveRouteSource } from '../traffic/live-ingress-routes.js';

/** As transfer-routes.ts: the only shape a Traefik service label has; anything else is dropped, not escaped. */
const SERVICE_LABEL = /^[\p{L}\p{N}-]+@[a-z]+$/u;

/** The namespaces of tenants reported down at any time in the last `withinSeconds`. */
export async function reportedDownNamespaces(db: Database, withinSeconds: number): Promise<string[]> {
  const res = await db.execute<{ namespace: string }>(sql`
    SELECT DISTINCT namespace FROM tenant_workload_health_events
     WHERE (notify_count > 0 OR reason = 'node_down')
       AND (cleared_at IS NULL OR cleared_at > now() - make_interval(secs => ${withinSeconds}))
  `);
  return (res.rows ?? []).map((r) => r.namespace).sort();
}

const HTTPS_ENTRYPOINT = 'websecure';

/** Pure: the service labels of the HTTPS routes in these namespaces, sorted. */
export function serviceLabelsIn(index: LiveRouteIndex, namespaces: ReadonlySet<string>): string[] {
  return [...index]
    .filter(([label, route]) => namespaces.has(route.namespace)
      && route.entryPoints.includes(HTTPS_ENTRYPOINT)
      && SERVICE_LABEL.test(label))
    .map(([label]) => label)
    .sort();
}

/**
 * Per-window source for the evaluator. With no tenant reported down it never
 * reads the routes, so a healthy cluster costs one small query per rule.
 */
export function reportedDownServiceSource(
  db: Database,
  routes: LiveRouteSource,
): (withinSeconds: number) => Promise<readonly string[]> {
  return async (withinSeconds) => {
    const namespaces = await reportedDownNamespaces(db, withinSeconds);
    if (namespaces.length === 0) return [];
    return serviceLabelsIn(await routes(), new Set(namespaces));
  };
}

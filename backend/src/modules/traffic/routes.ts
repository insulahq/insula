/**
 * Traffic endpoints.
 *
 * Two surfaces over one service. The admin surface takes a scope and a subject
 * as given; the tenant surface takes the tenant from the PATH, where
 * `requireTenantAccess` has already authorised it.
 *
 * What the tenant surface does with the client's own `subject` depends on the
 * scope, and the difference is worth stating rather than leaving to be read
 * out of the code:
 *
 *   • `tenant` and `pod` — the subject is DISCARDED and replaced by the path
 *     tenant's namespace. A tenant cannot name another tenant's namespace
 *     because nothing they send is used to choose one.
 *   • `route` — the subject IS used, because a route is addressed by Traefik
 *     service and no service equals the bare namespace. It is checked against
 *     the caller's namespace first (`ownRouteOrNone`), and anything unowned
 *     is dropped, falling back to "all of this tenant's routes".
 *
 * Scopes an operator alone may ask for are refused with 403, not answered
 * with an empty chart.
 */

import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  TENANT_TRAFFIC_SCOPES, trafficSeriesQuerySchema, trafficSubjectsQuerySchema,
  type TrafficScope,
} from '@insula/api-contracts';
import { authenticate, requireRole, requireTenantAccess } from '../../middleware/auth.js';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import { tenants } from '../../db/schema.js';
import {
  belongsToNested, fetchTrafficFrame, fetchTrafficSubjects, nestedNamespaces,
} from './service.js';
import { isValidNamespace, UnsupportedTrafficQuery } from './promql.js';
import { VmUnavailableError } from '../monitoring/vm-client.js';
import { createLiveRouteSource, k8sIngressRouteLister } from './live-ingress-routes.js';

/** Zod issues → one operator-readable 400, rather than a wall of JSON. */
function parseOrThrow<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success || !parsed.data) {
    const detail = (parsed.error?.issues ?? [])
      .map((i) => `${i.path.join('.') || 'query'}: ${i.message}`)
      .join('; ');
    throw new ApiError('INVALID_TRAFFIC_QUERY', detail || 'Invalid traffic query', 400);
  }
  return parsed.data;
}

async function namespaceOfTenant(app: FastifyInstance, tenantId: string): Promise<string> {
  const [row] = await app.db
    .select({ ns: tenants.kubernetesNamespace })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!row?.ns) {
    throw new ApiError('TENANT_NOT_PROVISIONED', 'This tenant has no namespace yet, so no traffic has been recorded.', 404);
  }
  return row.ns;
}

/**
 * `UnsupportedTrafficQuery` is a 400 about the question, not a 500. A metrics
 * store that does not answer is a 503: nothing is wrong with the request, and
 * a retry later can succeed. Only staff are told where to look.
 */
async function guard<T>(fn: () => Promise<T>, audience: 'admin' | 'tenant'): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof UnsupportedTrafficQuery) {
      throw new ApiError('TRAFFIC_QUERY_UNSUPPORTED', err.message, 400);
    }
    if (err instanceof VmUnavailableError) {
      throw new ApiError(
        'TRAFFIC_METRICS_UNAVAILABLE',
        'Traffic history is unavailable right now: the metrics store did not answer.',
        503,
        audience === 'admin' ? { reason: err.message } : undefined,
        audience === 'admin'
          ? 'Check vmsingle in the monitoring namespace, then retry.'
          : 'Try again in a few minutes.',
      );
    }
    throw err;
  }
}

export async function trafficRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', authenticate);

  // One cached reader of the live IngressRoutes for every request, so route
  // series can be named exactly (see route-names.ts). Clients are created on
  // first use: off-cluster there is no config, and naming falls back.
  // `config` is optional-chained because a test app may not decorate it.
  const liveRoutes = createLiveRouteSource(k8sIngressRouteLister(() => app.config?.KUBECONFIG_PATH));

  // ── admin ────────────────────────────────────────────────────────────
  app.get('/admin/monitoring/traffic/series', {
    onRequest: [requireRole('super_admin', 'admin', 'billing', 'support', 'read_only')],
    config: { apiQuery: trafficSeriesQuerySchema },
  }, async (request) => {
    const q = parseOrThrow(trafficSeriesQuerySchema, request.query);
    const subject = q.scope === 'tenant' || q.scope === 'pod'
      ? (q.subject ? await resolveNamespaceArg(app, q.subject) : undefined)
      : q.subject;
    return success(await guard(() => fetchTrafficFrame({
      from: new Date(q.from), to: new Date(q.to), scope: q.scope, subject, pod: q.pod,
      metric: q.metric, direction: q.direction, backups: q.backups,
    }, { db: app.db, liveRoutes, log: request.log }), 'admin'));
  });

  app.get('/admin/monitoring/traffic/subjects', {
    onRequest: [requireRole('super_admin', 'admin', 'billing', 'support', 'read_only')],
  }, async (request) => {
    const q = parseOrThrow(trafficSubjectsQuerySchema, request.query);
    // Normalise for BOTH namespace-addressed scopes. `tenant` used to skip
    // this, so an unchecked string reached the service matcher.
    const subject = (q.scope === 'pod' || q.scope === 'tenant') && q.subject
      ? await resolveNamespaceArg(app, q.subject)
      : q.subject;
    const subjects = await guard(() => fetchTrafficSubjects({
      from: new Date(q.from), to: new Date(q.to), scope: q.scope, subject, metric: q.metric,
    }, { db: app.db, liveRoutes, log: request.log }), 'admin');
    return success({ subjects });
  });

  // ── tenant ───────────────────────────────────────────────────────────
  app.get('/tenants/:id/traffic/series', {
    onRequest: [
      requireRole('super_admin', 'admin', 'billing', 'support', 'tenant_admin', 'tenant_user'),
      requireTenantAccess(),
    ],
  }, async (request) => {
    const { id } = request.params as { id: string };
    const q = parseOrThrow(trafficSeriesQuerySchema, request.query);
    const scope = assertTenantScope(q.scope);
    const namespace = await namespaceOfTenant(app, id);
    // A route is addressed by Traefik SERVICE, which is never equal to the
    // bare namespace — forcing the namespace in here selected nothing and
    // rendered an empty chart that read as "no traffic". Route scope is
    // confined by namespace instead, and a named route must belong to it.
    const routeSubject = scope === 'route' ? await ownRouteOrNone(app, q.subject, namespace) : namespace;
    return success(await guard(() => fetchTrafficFrame({
      from: new Date(q.from),
      to: new Date(q.to),
      scope,
      subject: routeSubject,
      restrictToNamespace: namespace,
      pod: q.pod,
      metric: q.metric,
      direction: q.direction,
      // A platform-scheduled backup is excluded from this tenant's bill, so it
      // is not drawn on their graph either: the two must agree.
      backups: 'included',
    }, { db: app.db, liveRoutes, log: request.log }), 'tenant'));
  });

  app.get('/tenants/:id/traffic/subjects', {
    onRequest: [
      requireRole('super_admin', 'admin', 'billing', 'support', 'tenant_admin', 'tenant_user'),
      requireTenantAccess(),
    ],
  }, async (request) => {
    const { id } = request.params as { id: string };
    const q = parseOrThrow(trafficSubjectsQuerySchema, request.query);
    const scope = assertTenantScope(q.scope);
    const namespace = await namespaceOfTenant(app, id);
    const subjects = await guard(() => fetchTrafficSubjects({
      from: new Date(q.from),
      to: new Date(q.to),
      scope,
      // Leaving `subject` unset for route scope is what makes this a LIST:
      // with it set the frame is a single subject and the picker came back
      // empty, so a tenant could never choose one of their own routes.
      subject: scope === 'route' ? undefined : namespace,
      restrictToNamespace: namespace,
      metric: q.metric,
    }, { db: app.db, liveRoutes, log: request.log }), 'tenant');
    return success({ subjects });
  });
}

/**
 * A route the caller actually owns, or nothing.
 *
 * Traefik service labels begin with the owning namespace, which makes the
 * prefix necessary but NOT sufficient. A namespace is `tenant-<slug>-<8 hex>`
 * and the slug comes from the tenant's name, so one namespace can legally
 * begin with another plus a hyphen — `tenant-acme-<hash>` and
 * `tenant-acme-<hash>-eu-<hash2>` — and a prefix test alone would hand the
 * nested tenant's routes to the outer one. Contrived to arrange, but this is
 * an authorisation check, and "the random suffix makes it unlikely" is not an
 * argument an authorisation check should rest on.
 *
 * Anything unowned is dropped rather than rejected: a stale bookmark pointing
 * at a route that has since been renamed should show the tenant all their
 * routes, not an error.
 */
async function ownRouteOrNone(
  app: FastifyInstance, subject: string | undefined, namespace: string,
): Promise<string | undefined> {
  if (!subject || !subject.startsWith(`${namespace}-`)) return undefined;
  const nested = await nestedNamespaces(app.db, namespace);
  return belongsToNested(subject, nested) ? undefined : subject;
}

function assertTenantScope(scope: TrafficScope): TrafficScope {
  if (!(TENANT_TRAFFIC_SCOPES as readonly TrafficScope[]).includes(scope)) {
    throw new ApiError(
      'TRAFFIC_SCOPE_FORBIDDEN',
      `Scope '${scope}' is not available here. Valid: ${TENANT_TRAFFIC_SCOPES.join(', ')}.`,
      403,
    );
  }
  return scope;
}

/**
 * Admin callers address a tenant by id; the queries address it by namespace.
 * A value that is already a namespace is passed through, so the endpoint is
 * usable with either.
 *
 * `startsWith('tenant-')` is a routing hint, NOT a validator — it says which
 * lookup to skip, and on its own would let any string through as long as it
 * began with those seven characters. The shape check is what actually bounds
 * the value before it reaches a query.
 */
async function resolveNamespaceArg(app: FastifyInstance, subject: string): Promise<string> {
  if (subject.startsWith('tenant-')) {
    if (!isValidNamespace(subject)) {
      throw new ApiError(
        'INVALID_TRAFFIC_QUERY',
        'subject must be a tenant id or a Kubernetes namespace name',
        400,
      );
    }
    return subject;
  }
  const [row] = await app.db
    .select({ ns: tenants.kubernetesNamespace })
    .from(tenants)
    .where(eq(tenants.id, subject));
  return row?.ns ?? subject;
}

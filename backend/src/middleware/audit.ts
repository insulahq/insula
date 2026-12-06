import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { auditLogs } from '../db/schema.js';
import type { Database } from '../db/index.js';

const SKIP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SKIP_PATHS = ['/api/v1/admin/status'];

export function shouldAudit(method: string, path: string): boolean {
  if (SKIP_METHODS.has(method)) return false;
  if (SKIP_PATHS.some((p) => path.startsWith(p))) return false;
  return true;
}

export function extractResourceInfo(path: string): {
  resourceType: string;
  resourceId?: string;
  tenantId?: string;
} {
  // /api/v1/tenants/:tenantId/:subResource/:subId
  // Strip the query string before splitting — without this the third
  // segment becomes e.g. "upload-raw?path=%2Fbench.bin" which then
  // overflows the audit_logs.resource_id varchar(36) column and aborts
  // the audit insert (and, when audits run in onResponse, can mask the
  // outer 200 with a 500 if the surrounding handler awaits the insert).
  const cleanPath = path.split('?')[0];
  const segments = cleanPath.replace(/^\/api\/v1\//, '').split('/').filter(Boolean);

  if (segments.length === 0) return { resourceType: 'unknown' };

  // Special case: tenant-backup-restore cart paths look like
  //   /admin/restores/carts/:cartId(/items|/execute|/rollback)?
  // The default segment-based heuristic mis-attributes "restores" as
  // the tenantId. Map cleanly to resourceType='restore_cart' so the
  // audit log row's resourceId is the cart id.
  if (segments[0] === 'admin' && segments[1] === 'restores' && segments[2] === 'carts') {
    return {
      resourceType: 'restore_cart',
      resourceId: segments[3]?.slice(0, 36),
      // tenantId resolved by the cart row, not derivable from the URL
    };
  }

  // The tenant a row is about: /tenants/:id/… and /admin/tenants/:id/…. Any
  // other second segment is not a tenant id. Taking it as one tagged
  // /admin/tenants/:id/storage/resize with tenant "tenants" (and the tenant id
  // as its type), and left /tenants/:id itself untagged, so the tenant filter
  // missed every change to the tenant record.
  const tenantAt = segments[0] === 'tenants' ? 1
    : segments[0] === 'admin' && segments[1] === 'tenants' ? 2
      : -1;
  const tenantId = tenantAt > 0 ? segments[tenantAt]?.slice(0, 36) : undefined;
  if (tenantId) {
    const rest = segments.slice(tenantAt + 1);
    // /tenants/:id
    if (rest.length === 0) return { resourceType: 'tenant', resourceId: tenantId, tenantId };
    // /tenants/:id/:subResource(/:subId/…)
    return { resourceType: singular(rest[0]), resourceId: rest[1], tenantId };
  }

  // The tenant is the subject but not the resource: a tenant's own activity
  // feed matches on resource_id, and an impersonation is not shown there.
  if (segments[0] === 'admin' && segments[1] === 'impersonate' && segments[2]) {
    return { resourceType: 'impersonation', tenantId: segments[2].slice(0, 36) };
  }

  // Everything else: /:collection(/:id/…), with an /admin prefix skipped.
  const rest = segments[0] === 'admin' && segments.length > 1 ? segments.slice(1) : segments;
  return { resourceType: singular(rest[0]), resourceId: rest[1] };
}

function singular(segment: string): string {
  return segment.replace(/s$/, '');
}

/**
 * Facts a route adds to its own audit row, e.g. the memo an operator wrote
 * about a change. Kept per request and read once, when the row is written.
 */
const routeChanges = new WeakMap<FastifyRequest, Record<string, unknown>>();

export function addAuditChanges(request: FastifyRequest, changes: Record<string, unknown>): void {
  routeChanges.set(request, { ...(routeChanges.get(request) ?? {}), ...changes });
}

function methodToAction(method: string): string {
  switch (method) {
    case 'POST': return 'create';
    case 'PATCH': case 'PUT': return 'update';
    case 'DELETE': return 'delete';
    default: return method.toLowerCase();
  }
}

export function registerAuditHook(app: FastifyInstance, db: Database): void {
  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!shouldAudit(request.method, request.url)) return;

    const { resourceType, resourceId, tenantId } = extractResourceInfo(request.url);
    const user = (request as unknown as {
      user?: { sub: string; role: string; impersonatedBy?: string; apiToken?: { tokenId: string; name: string; via: string } };
    }).user;
    // Who really acted: an API token (a script or an agent) and/or an admin
    // impersonating a tenant user. Without this an agent's action read as
    // the user's own click.
    const attribution: Record<string, unknown> | null = user?.apiToken || user?.impersonatedBy
      ? {
        ...(user.apiToken ? { via: user.apiToken.via, apiTokenId: user.apiToken.tokenId, apiTokenName: user.apiToken.name } : {}),
        ...(user.impersonatedBy ? { impersonatedBy: user.impersonatedBy } : {}),
      }
      : null;
    const added = routeChanges.get(request);
    const changes = attribution || added ? { ...(added ?? {}), ...(attribution ?? {}) } : null;

    // Fire-and-forget — don't block the response
    // Defensive truncation: resource_id column is varchar(36). A path
    // segment that legitimately exceeds 36 chars (e.g. encoded slug)
    // shouldn't crash the audit insert.
    const safeResourceId = resourceId ? resourceId.slice(0, 36) : null;
    db.insert(auditLogs)
      .values({
        id: crypto.randomUUID(),
        tenantId: tenantId ?? null,
        actionType: methodToAction(request.method),
        resourceType: resourceType.slice(0, 50),
        resourceId: safeResourceId,
        actorId: user?.sub ?? 'anonymous',
        // The actor IS the token's owner; how they acted is in `changes`.
        actorType: 'user',
        ...(changes ? { changes } : {}),
        httpMethod: request.method,
        httpPath: request.url,
        httpStatus: reply.statusCode,
        ipAddress: request.ip,
      })
      .catch((err) => {
        request.log.error({ err }, 'Failed to write audit log');
      });
  });
}

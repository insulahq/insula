import type { FastifyInstance } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { authenticate, requireRole, requireTenantRoleByMethod, requireTenantAccess } from '../../middleware/auth.js';
import { paginated, success } from '../../shared/response.js';
import { parseBody } from '../../shared/validate-body.js';
import { ApiError } from '../../shared/errors.js';
import { tenants, domains, ingressRoutes } from '../../db/schema.js';
import {
  createRoute,
  updateRoute,
  deleteRoute,
  listRoutesForDomain,
  getIngressSettings,
  updateIngressSettings,
} from './service.js';
import {
  updateRedirectSettings,
  updateSecuritySettings,
  updateAdvancedSettings,
  mapRouteToResponse,
} from './settings-service.js';
import {
  listProtectedDirs,
  createProtectedDir,
  updateProtectedDir,
  deleteProtectedDir,
  listDirUsers,
  createDirUser,
  deleteDirUser,
  toggleDirUser,
  changeDirUserPassword,
} from './protected-dirs-service.js';
import { deleteProtectedDirIngress } from './annotation-sync.js';
import { routeDnsWarning } from './dns-warning.js';
import { assertDomainOwnedByTenant, assertRouteInTenantDomain, assertRouteOwnedByTenant } from './route-ownership.js';
import { routeWafLogsQuerySchema, type DeleteIngressRouteResult } from '@insula/api-contracts';
import { listRouteWafEvents } from '../waf-logs/route-events.js';
import { reconcileIngress } from '../domains/k8s-ingress.js';
import { ensureDomainCertificate } from '../certificates/service.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import {
  createIngressRouteSchema,
  createTenantWafRuleExclusionRequestSchema,
  updateIngressRouteSchema,
  updateRedirectSettingsSchema,
  updateSecuritySettingsSchema,
  updateAdvancedSettingsSchema,
  createRouteProtectedDirSchema,
  updateRouteProtectedDirSchema,
  createAuthUserSchema,
  toggleAuthUserSchema,
  changeAuthUserPasswordSchema,
  updateIngressSettingsSchema,
} from '@insula/api-contracts';
import {
  createExclusionForTenantRoute,
  deleteExclusionForTenantRoute,
  listExclusionsForTenantRoute,
  WafRuleExclusionError,
} from '../waf-rule-exclusions/service.js';
import { runWafExclusionReconcile } from '../waf-rule-exclusions/scheduler.js';
import { RUN_WAIT_MS } from '../../shared/exclusive-run.js';

// Same minimal shape as security-hardening/routes.ts:userOf — keeps
// the audit `createdBy` field aligned with the rest of the platform
// instead of relying on a `'tenant'` literal that loses context.
interface AuthedRequestForWaf {
  readonly user?: { readonly sub?: string; readonly email?: string };
}
const actorOf = (req: AuthedRequestForWaf): string =>
  req.user?.email ?? req.user?.sub ?? 'unknown';

export async function ingressRouteRoutes(app: FastifyInstance): Promise<void> {
  const getK8s = () => {
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      return createK8sClients(kubeconfigPath);
    } catch {
      return undefined;
    }
  };

  const triggerReconcile = async (tenantId: string) => {
    const k8s = getK8s();
    if (!k8s) return;
    const [tenant] = await app.db.select().from(tenants).where(eq(tenants.id, tenantId));
    if (tenant?.kubernetesNamespace) {
      try {
        await reconcileIngress(app.db, k8s, tenantId, tenant.kubernetesNamespace);
      } catch (err) {
        // Non-blocking — the route is saved and the next reconcile retries —
        // but never silent: a swallowed failure here is a site that 404s
        // with nothing in any log.
        app.log.warn({ err, tenantId }, 'ingress-routes: ingress reconcile failed (non-blocking)');
      }
    }
  };

  // Triggering route reconciliation. In the Traefik model annotation
  // sync no longer mutates a shared Ingress — the per-route Middlewares
  // are owned by reconcileIngress, which calls buildAllRouteSpecs to
  // rebuild every Middleware + IngressRoute from the current DB state.
  // Callers historically passed routeId; we accept it for API
  // compatibility but ignore it because the full tenant namespace
  // reconciles in one pass anyway.
  const triggerAnnotationSync = async (_routeId: string, tenantId: string) => {
    await triggerReconcile(tenantId);
  };

  // ─── Client-scoped routes ─────────────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/domains/:domainId/routes
  app.get('/tenants/:tenantId/domains/:domainId/routes', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Routes'],
      summary: 'List ingress routes for a domain',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, domainId } = request.params as { tenantId: string; domainId: string };
    // requireTenantAccess proves the caller may act for :tenantId only; the
    // domain id is checked here, or any tenant could list another's routes.
    await assertDomainOwnedByTenant(app.db, domainId, tenantId);
    const routes = await listRoutesForDomain(app.db, domainId);
    // Same serialiser as GET /routes/:id and the settings PATCHes. This list
    // used to return raw Drizzle rows, so the identical resource came back
    // with 0/1 integers here and booleans there — and the shared contract
    // could only describe one of them.
    return success(routes.map(mapRouteToResponse));
  });

  // POST /api/v1/tenants/:tenantId/domains/:domainId/routes
  app.post('/tenants/:tenantId/domains/:domainId/routes', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Routes'],
      summary: 'Create an ingress route for a hostname under this domain',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, domainId } = request.params as { tenantId: string; domainId: string };
    const parsed = createIngressRouteSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const body = parsed.data;
    const route = await createRoute(
      app.db,
      domainId,
      tenantId,
      body.hostname,
      body.deployment_id,
      body.path ?? '/',
      body.private_worker_id,
      body.service_port,
      body.site_folder,
      body.app_root,
    );
    await triggerReconcile(tenantId);

    // Phase 2c: delegate cert provisioning to the central certificates
    // module. It picks the right ClusterIssuer based on the domain's
    // dnsMode + DNS provider, issues a wildcard when possible, and
    // writes a single Certificate CR per domain (not per-route).
    // Issue the cert as soon as we have ANY backend (deployment or
    // private_worker) so TLS is ready before the user dials in.
    if (body.deployment_id || body.private_worker_id) {
      const k8s = getK8s();
      if (k8s) {
        try {
          await ensureDomainCertificate(app.db, k8s, domainId, app.log);
        } catch (err) {
          // Non-blocking — cert-manager may still issue via Ingress annotation fallback,
          // and the error is already logged in the certificates service.
          app.log.warn({ err, domainId }, 'ingress-routes: ensureDomainCertificate failed (non-blocking)');
        }
      }
    }

    return reply.status(201).send(success(mapRouteToResponse(route)));
  });

  // PATCH /api/v1/tenants/:tenantId/domains/:domainId/routes/:routeId
  app.patch('/tenants/:tenantId/domains/:domainId/routes/:routeId', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Routes'],
      summary: 'Update an ingress route (assign workload, change TLS mode, switch it on or off)',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, domainId, routeId } = request.params as { tenantId: string; domainId: string; routeId: string };
    const parsed = updateIngressRouteSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }
    await assertRouteInTenantDomain(app.db, routeId, domainId, tenantId);

    const updated = await updateRoute(app.db, routeId, {
      deploymentId: parsed.data.deployment_id,
      privateWorkerId: parsed.data.private_worker_id,
      tlsMode: parsed.data.tls_mode,
      nodeHostname: parsed.data.node_hostname,
      servicePort: parsed.data.service_port,
      siteFolder: parsed.data.site_folder,
      appRoot: parsed.data.app_root,
      enabled: parsed.data.enabled,
    }, tenantId);
    await triggerReconcile(tenantId);
    return success(mapRouteToResponse(updated));
  });

  // DELETE /api/v1/tenants/:tenantId/domains/:domainId/routes/:routeId
  app.delete('/tenants/:tenantId/domains/:domainId/routes/:routeId', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Routes'],
      summary: 'Delete an ingress route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, domainId, routeId } = request.params as { tenantId: string; domainId: string; routeId: string };
    await assertRouteInTenantDomain(app.db, routeId, domainId, tenantId);
    const { dnsLeftovers } = await deleteRoute(app.db, routeId);
    await triggerReconcile(tenantId);
    const result: DeleteIngressRouteResult = {
      dnsWarning: dnsLeftovers ? routeDnsWarning(dnsLeftovers, request.user?.panel === 'admin') : null,
    };
    return success(result);
  });

  // ─── Route-level Settings ─────────────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/routes/:routeId — single route detail
  app.get('/tenants/:tenantId/routes/:routeId', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Routes'],
      summary: 'Get a single ingress route with all settings',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const [route] = await app.db.select().from(ingressRoutes).where(eq(ingressRoutes.id, routeId));
    if (!route) throw new ApiError('ROUTE_NOT_FOUND', 'Ingress route not found', 404);
    // Verify ownership via domain → tenant
    const [domain] = await app.db.select().from(domains).where(and(eq(domains.id, route.domainId), eq(domains.tenantId, tenantId)));
    if (!domain) throw new ApiError('ROUTE_NOT_FOUND', 'Ingress route not found', 404);
    return success(mapRouteToResponse(route));
  });

  // PATCH /api/v1/tenants/:tenantId/routes/:routeId/redirects
  app.patch('/tenants/:tenantId/routes/:routeId/redirects', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Settings'],
      summary: 'Update redirect settings for a route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const parsed = updateRedirectSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const updated = await updateRedirectSettings(app.db, routeId, tenantId, parsed.data);
    await triggerAnnotationSync(routeId, tenantId);
    return success(updated);
  });

  // PATCH /api/v1/tenants/:tenantId/routes/:routeId/security
  app.patch('/tenants/:tenantId/routes/:routeId/security', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Settings'],
      summary: 'Update security settings for a route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const parsed = updateSecuritySettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const updated = await updateSecuritySettings(app.db, routeId, tenantId, parsed.data);
    await triggerAnnotationSync(routeId, tenantId);
    return success(updated);
  });

  // PATCH /api/v1/tenants/:tenantId/routes/:routeId/advanced
  app.patch('/tenants/:tenantId/routes/:routeId/advanced', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Settings'],
      summary: 'Update advanced settings for a route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const parsed = updateAdvancedSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const updated = await updateAdvancedSettings(app.db, routeId, tenantId, parsed.data);
    await triggerAnnotationSync(routeId, tenantId);
    return success(updated);
  });

  // ─── Protected Directories ──────────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs
  app.get('/tenants/:tenantId/routes/:routeId/protected-dirs', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'List protected directories for a route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const dirs = await listProtectedDirs(app.db, routeId, tenantId);
    return success(dirs);
  });

  // POST /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs
  app.post('/tenants/:tenantId/routes/:routeId/protected-dirs', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Create a protected directory for a route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const parsed = createRouteProtectedDirSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const dir = await createProtectedDir(app.db, routeId, tenantId, parsed.data);
    await triggerAnnotationSync(routeId, tenantId);
    return reply.status(201).send(success(dir));
  });

  // PATCH /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId
  app.patch('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Update a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId, dirId } = request.params as { tenantId: string; routeId: string; dirId: string };
    const parsed = updateRouteProtectedDirSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const updated = await updateProtectedDir(app.db, dirId, routeId, tenantId, parsed.data);
    await triggerAnnotationSync(routeId, tenantId);
    return success(updated);
  });

  // DELETE /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId
  app.delete('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Delete a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId, dirId } = request.params as { tenantId: string; routeId: string; dirId: string };
    await deleteProtectedDir(app.db, dirId, routeId, tenantId);

    // Explicitly delete the child Ingress + Secret for this directory
    const k8s = getK8s();
    if (k8s) {
      const [tenant] = await app.db.select().from(tenants).where(eq(tenants.id, tenantId));
      if (tenant?.kubernetesNamespace) {
        try {
          await deleteProtectedDirIngress(k8s, tenant.kubernetesNamespace, dirId);
        } catch { /* Non-blocking */ }
      }
    }

    await triggerAnnotationSync(routeId, tenantId);
    return reply.status(204).send();
  });

  // ─── Directory-Scoped Auth Users ──────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users
  app.get('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'List auth users for a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId, dirId } = request.params as { tenantId: string; routeId: string; dirId: string };
    const users = await listDirUsers(app.db, dirId, routeId, tenantId);
    return success(users);
  });

  // POST /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users
  app.post('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users', {
    config: { issuesCredential: true },
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Create an auth user for a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId, dirId } = request.params as { tenantId: string; routeId: string; dirId: string };
    const parsed = createAuthUserSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    const user = await createDirUser(app.db, dirId, routeId, tenantId, parsed.data.username, parsed.data.password);
    await triggerAnnotationSync(routeId, tenantId);
    return reply.status(201).send(success(user));
  });

  // DELETE /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users/:userId
  app.delete('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users/:userId', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Delete an auth user from a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId, dirId, userId } = request.params as { tenantId: string; routeId: string; dirId: string; userId: string };
    await deleteDirUser(app.db, dirId, routeId, tenantId, userId);
    await triggerAnnotationSync(routeId, tenantId);
    return reply.status(204).send();
  });

  // POST /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users/:userId/toggle
  app.post('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users/:userId/toggle', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Enable/disable an auth user in a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId, dirId, userId } = request.params as { tenantId: string; routeId: string; dirId: string; userId: string };
    const parsed = toggleAuthUserSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    await toggleDirUser(app.db, dirId, routeId, tenantId, userId, parsed.data.enabled);
    await triggerAnnotationSync(routeId, tenantId);
    return success({ message: 'User toggled' });
  });

  // POST /api/v1/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users/:userId/change-password
  app.post('/tenants/:tenantId/routes/:routeId/protected-dirs/:dirId/users/:userId/change-password', {
    config: { issuesCredential: true },
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route Protected Dirs'],
      summary: 'Change password for an auth user in a protected directory',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId, dirId, userId } = request.params as { tenantId: string; routeId: string; dirId: string; userId: string };
    const parsed = changeAuthUserPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0].message, 400);
    }

    await changeDirUserPassword(app.db, dirId, routeId, tenantId, userId, parsed.data.password);
    await triggerAnnotationSync(routeId, tenantId);
    return success({ message: 'Password changed' });
  });

  // ─── WAF Logs ─────────────────────────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/routes/:routeId/waf-logs
  app.get('/tenants/:tenantId/routes/:routeId/waf-logs', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route WAF'],
      summary: 'List WAF logs for a route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    // Filtered (source IP, rule, path, outcome), sorted by the server and
    // cursor-paged — waf-logs/route-events.ts.
    const parsed = routeWafLogsQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new ApiError(
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '),
        400,
      );
    }
    await assertRouteOwnedByTenant(app.db, routeId, tenantId);
    const page = await listRouteWafEvents(app.db, routeId, parsed.data);
    return paginated(page.rows, page.pagination);
  });

  // ─── WAF Exclusions (B2 — tenant-scoped) ──────────────────────────────────
  //
  // Tenants can self-manage CRS rule exclusions for ONE of their routes.
  // The server forces hostnameRegex = `^<route.hostname>$` so a tenant
  // can never whitelist a rule on a domain they don't own. Each mutation
  // triggers an inline reconcile of the shared modsec-crs sidecar's
  // exclusions ConfigMap so the change applies within seconds; the
  // 5-min scheduler covers drift.

  const triggerWafExclusionReconcile = async (): Promise<void> => {
    const k8s = getK8s();
    if (!k8s) return;
    try {
      // After any run under way, so this one renders the exclusion just saved.
      const run = await runWafExclusionReconcile(app.db, { core: k8s.core, apps: k8s.apps }, app.log, { waitMs: RUN_WAIT_MS });
      if (!run.ran) app.log.warn({}, 'tenant-waf-exclusion: a reconcile was still running after the wait; the next tick applies this change');
    } catch (err) {
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'tenant-waf-exclusion: inline reconcile failed (scheduler will retry)',
      );
    }
  };

  const wafExclusionErrorToReply = (err: unknown): {
    status: number;
    body: { error: { code: string; message: string } };
  } => {
    if (err instanceof WafRuleExclusionError) {
      // NOT_TENANT_OWNED collapses to 404 so we don't leak the existence
      // of admin-scoped row UUIDs to tenants who happen to guess one.
      // ROUTE_NOT_FOUND already returns 404; this just keeps the two
      // "the resource doesn't exist for you" paths indistinguishable.
      const status =
        err.code === 'ROUTE_NOT_FOUND' || err.code === 'NOT_FOUND' || err.code === 'NOT_TENANT_OWNED' ? 404
        : err.code === 'DUPLICATE' || err.code === 'OVER_CAPACITY' ? 409
        : 400;
      return { status, body: { error: { code: err.code, message: err.message } } };
    }
    throw err;
  };

  // GET /api/v1/tenants/:tenantId/routes/:routeId/waf-exclusions
  app.get('/tenants/:tenantId/routes/:routeId/waf-exclusions', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route WAF'],
      summary: 'List WAF rule exclusions owned by this tenant for this route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    try {
      const exclusions = await listExclusionsForTenantRoute(app.db, tenantId, routeId);
      return success({ exclusions });
    } catch (err) {
      const { status, body } = wafExclusionErrorToReply(err);
      return reply.status(status).send(body);
    }
  });

  // POST /api/v1/tenants/:tenantId/routes/:routeId/waf-exclusions
  app.post('/tenants/:tenantId/routes/:routeId/waf-exclusions', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route WAF'],
      summary: 'Add a tenant-scoped WAF rule exclusion for this route',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    const parsed = createTenantWafRuleExclusionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'INVALID_BODY',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      });
    }
    const actor = actorOf(request as unknown as AuthedRequestForWaf);
    try {
      const created = await createExclusionForTenantRoute(
        app.db,
        tenantId,
        routeId,
        parsed.data,
        actor,
      );
      app.log.warn(
        { actor, tenantId, routeId, exclusion: created },
        'tenant-waf-exclusion: created',
      );
      // Fire-and-forget reconcile — the rendered ConfigMap picks up the
      // new row + the modsec-crs Deployment rolls. We don't await
      // pod-ready; the 5-min scheduler is the safety net.
      await triggerWafExclusionReconcile();
      return success(created);
    } catch (err) {
      const { status, body } = wafExclusionErrorToReply(err);
      return reply.status(status).send(body);
    }
  });

  // DELETE /api/v1/tenants/:tenantId/routes/:routeId/waf-exclusions/:id
  app.delete('/tenants/:tenantId/routes/:routeId/waf-exclusions/:id', {
    onRequest: [authenticate, requireTenantRoleByMethod(), requireTenantAccess()],
    schema: {
      tags: ['Ingress Route WAF'],
      summary: 'Delete a tenant-owned WAF rule exclusion',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const { tenantId, routeId, id } = request.params as {
      tenantId: string;
      routeId: string;
      id: string;
    };
    try {
      await deleteExclusionForTenantRoute(app.db, tenantId, routeId, id);
      app.log.warn({ tenantId, routeId, id }, 'tenant-waf-exclusion: deleted');
      await triggerWafExclusionReconcile();
      return success({ deleted: true });
    } catch (err) {
      const { status, body } = wafExclusionErrorToReply(err);
      return reply.status(status).send(body);
    }
  });

  // ─── Client-facing: Ingress Base Domain ──────────────────────────────────
  // Exposes only the public ingress base domain so the tenant panel can display
  // the correct CNAME target label without calling the admin-only settings endpoint.

  app.get('/platform/ingress-base-domain', {
    onRequest: [authenticate],
    schema: {
      tags: ['Ingress Settings'],
      summary: 'Get the public ingress base domain (tenant-accessible)',
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const settings = await getIngressSettings(app.db);
    return success({ ingressBaseDomain: settings.ingressBaseDomain });
  });

  // ─── Admin: Ingress Settings ──────────────────────────────────────────────

  app.get('/admin/ingress-settings', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: {
      tags: ['Ingress Settings'],
      summary: 'Get platform ingress routing settings',
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    return success(await getIngressSettings(app.db));
  });

  app.patch('/admin/ingress-settings', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: {
      tags: ['Ingress Settings'],
      summary: 'Update platform ingress routing settings',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const body = parseBody(updateIngressSettingsSchema, request.body);
    return success(await updateIngressSettings(app.db, body));
  });
}

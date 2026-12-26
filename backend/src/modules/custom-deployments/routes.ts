// HTTP routes for the Custom Deployments module.
//
// PR-2 scope: simple-mode CRUD + validation + update-check batch
// + PAT attach/revoke + one-click tag upgrade. The compose-mode
// endpoints are reserved here (POST /tenants/:cid/custom-deployments
// with mode='compose' returns 405) and will be wired up in PR-3.
//
// Auth: every route requires authentication + the tenant-access
// hook (tenants can only touch their own deployments) +
// `requireTenantRoleByMethod` (read for any tenant role, writes only
// for tenant_admin + staff). Admin-only fields (`allowRoot`) are
// gated inside the validator at the service layer — the routes are
// agnostic to that.

import type { FastifyInstance } from 'fastify';
import {
  authenticate,
  requireTenantAccess,
  requireTenantRoleByMethod,
  requireRole,
} from '../../middleware/auth.js';
import { ApiError } from '../../shared/errors.js';
import { registerRawBodyParser } from './raw-body-transport.js';
import { success } from '../../shared/response.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import * as service from './service.js';
import {
  createCustomDeploymentSchema,
  updateCustomDeploymentSchema,
  replaceCustomDeploymentComposeSchema,
  submitPullCredentialSchema,
  checkUpdatesBatchSchema,
  setAllowRootSchema,
  setAutoUpdateSchema,
} from './schema.js';
import { checkForUpdate } from './update-checker.js';
import { getRunningDigest } from './image-audit.js';
import type { CallerRole } from './role-types.js';

export async function customDeploymentRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', authenticate);

  registerRawBodyParser(app);
  app.addHook('onRequest', requireTenantRoleByMethod());
  app.addHook('onRequest', requireTenantAccess());

  const getK8s = () => {
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      return createK8sClients(kubeconfigPath);
    } catch {
      return undefined;
    }
  };

  const requireK8s = (): ReturnType<typeof createK8sClients> => {
    const k8s = getK8s();
    if (!k8s) {
      throw new ApiError(
        'K8S_UNAVAILABLE',
        'Kubernetes cluster is not available; cannot apply deployment.',
        503,
      );
    }
    return k8s;
  };

  // ─── List / Get ──────────────────────────────────────────────────────────

  app.get('/tenants/:tenantId/custom-deployments', async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const rows = await service.listCustomDeployments(app.db, tenantId);
    return success(rows);
  });

  app.get('/tenants/:tenantId/custom-deployments/:id', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const row = await service.getCustomDeployment(app.db, tenantId, id);
    return success(row);
  });

  // ─── Validate (preview) ──────────────────────────────────────────────────

  app.post('/tenants/:tenantId/custom-deployments/validate', async (request) => {
    // tenantId on the path is used by the auth hook (requireTenantAccess),
    // and to scope `?deployment_id=` — validation itself is tenant-agnostic.
    const { tenantId } = request.params as { tenantId: string };
    const parsed = createCustomDeploymentSchema.safeParse(request.body);
    if (!parsed.success) {
      // Zod-level errors surface as a single issue list. The UI
      // editor renders the issues without throwing.
      return success({
        ok: false,
        issues: parsed.error.issues.map((e) => ({
          severity: 'error' as const,
          code: 'ZOD_VALIDATION_ERROR',
          path: e.path.join('.'),
          message: e.message,
        })),
        spec: null,
        rendered: [],
      });
    }
    // Editing a deployment: its stored credential, so an edit of a private
    // image is not validated anonymously (the edit form does not re-ask for
    // the token). A typed one, on create, wins.
    const stored = await storedCredentialForValidate(app, tenantId, request.query);
    const result = parsed.data.mode === 'compose'
      ? await service.validateComposeSpec(
        app.db,
        {
          composeYaml: parsed.data.compose_yaml,
          envFiles: parsed.data.env_files,
          name: parsed.data.name,
        },
        { role: roleOf(request) },
        service.probeCredentialOf(parsed.data) ?? stored,
      )
      : await service.validateSimpleSpec(app.db, parsed.data, {
        role: roleOf(request),
      }, stored);
    return success({
      ok: result.ok,
      issues: result.issues,
      spec: result.ok ? result.spec : null,
      rendered: [],
    });
  });

  // ─── Compose JSON Schema (served to monaco-yaml in the editor) ──────────
  // Public-ish — the schema is the contract of accepted compose
  // fields, not sensitive. We still keep it behind the auth hook
  // because the contract evolves with platform version and we don't
  // want unauthenticated discovery of the parser surface.
  app.get('/custom-deployments/compose-schema', async () => {
    const { getComposeJsonSchema } = await import('./compose-schema-export.js');
    return success(getComposeJsonSchema());
  });

  // ─── Create ──────────────────────────────────────────────────────────────

  app.post('/tenants/:tenantId/custom-deployments', async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = createCustomDeploymentSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const k8s = requireK8s();
    const row = parsed.data.mode === 'compose'
      ? await service.createComposeDeployment(
        app.db,
        k8s,
        tenantId,
        parsed.data,
        { role: roleOf(request) },
      )
      : await service.createSimpleDeployment(
        app.db,
        k8s,
        tenantId,
        parsed.data,
        { role: roleOf(request) },
      );
    return reply.status(201).send(success(row));
  });

  // ─── Update ──────────────────────────────────────────────────────────────

  app.patch('/tenants/:tenantId/custom-deployments/:id', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = updateCustomDeploymentSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const k8s = requireK8s();
    const row = await service.updateCustomDeployment(
      app.db,
      k8s,
      tenantId,
      id,
      parsed.data,
    );
    return success(row);
  });

  // PUT …/:id — edit a compose stack IN PLACE from new YAML
  // (compose-replace.ts). The editor used to delete the stack and create it
  // again, which lost its routes, credential and settings, and lost the
  // stack itself when the new YAML was then refused.
  //
  // ONE segment after custom-deployments, on purpose: the panel sends the
  // YAML as raw transport (application/octet-stream), and WAF rule 9000115
  // allows that only on `custom-deployments(/<one segment>)?` — `/:id/compose`
  // was refused at the edge (waf-raw-transport-scope.test.ts).
  app.put('/tenants/:tenantId/custom-deployments/:id', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = replaceCustomDeploymentComposeSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const row = await service.replaceComposeDeployment(app.db, requireK8s(), tenantId, id, parsed.data);
    return success(row);
  });

  app.put('/tenants/:tenantId/custom-deployments/:id/upgrade-tag', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = request.body as { image?: unknown };
    // Mirror the 500-char cap on `image` enforced by
    // createCustomDeploymentSimpleSchema. Without this the bare
    // PUT bypasses Zod and a multi-megabyte image string lands in
    // customSpec / k8s — the API server rejects it eventually but
    // the resulting `lastError` message is unwieldy.
    if (typeof body?.image !== 'string' || body.image.length === 0 || body.image.length > 500) {
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        'image must be a non-empty string (max 500 chars)',
        400,
        { field: 'image' },
      );
    }
    const k8s = requireK8s();
    const row = await service.upgradeTag(app.db, k8s, tenantId, id, body.image);
    return success(row);
  });

  // ─── Update now (re-pull current tags) ───────────────────────────────────

  /**
   * Re-pull every image at its CURRENT tag and roll the pods.
   *
   * Distinct from /upgrade-tag, which points the deployment at a different
   * tag. This is the "the tag was republished" case — `:latest` moved, or the
   * vendor rebuilt `:1.27` — which is invisible to a tag-list comparison and
   * was previously unreachable from the UI at all: `PATCH {restart:true}`
   * re-applies an identical pod template, which Kubernetes treats as a no-op,
   * so no pod ever restarted and no image was ever re-pulled.
   *
   * POST, not PUT: not idempotent in any useful sense — each call is a
   * deliberate new roll.
   */
  app.post('/tenants/:tenantId/custom-deployments/:id/update-now', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = requireK8s();
    const result = await service.pullAndRedeploy(app.db, k8s, tenantId, id);
    return success(result);
  });

  // ─── Stop / Start (break a CrashLoopBackOff without deleting) ─────────────

  /** Scale the deployment to 0 replicas and mark it 'stopped'. Config/PVC kept. */
  app.post('/tenants/:tenantId/custom-deployments/:id/stop', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = requireK8s();
    return success(await service.stopCustomDeployment(app.db, k8s, tenantId, id));
  });

  /** Scale a stopped deployment back to 1 replica. */
  app.post('/tenants/:tenantId/custom-deployments/:id/start', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = requireK8s();
    return success(await service.startCustomDeployment(app.db, k8s, tenantId, id));
  });

  // ─── Auto-update toggle ──────────────────────────────────────────────────

  /**
   * Enable/disable the hourly same-tag re-pull. Single-service only — the
   * service layer 400s a compose deployment with NOT_SUPPORTED_FOR_COMPOSE.
   * Does NOT redeploy: flipping a checkbox must not restart a workload.
   */
  app.put('/tenants/:tenantId/custom-deployments/:id/auto-update', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = setAutoUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        'enabled must be a boolean',
        400,
        { field: 'enabled' },
      );
    }
    const row = await service.setAutoUpdate(app.db, tenantId, id, parsed.data.enabled);
    return success(row);
  });

  // ─── Delete ──────────────────────────────────────────────────────────────

  app.delete('/tenants/:tenantId/custom-deployments/:id', async (request, reply) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = requireK8s();
    await service.deleteCustomDeploymentRow(app.db, k8s, tenantId, id);
    return reply.status(204).send();
  });

  // ─── Update checker (batch) ──────────────────────────────────────────────

  app.post('/tenants/:tenantId/custom-deployments/check-updates-batch', async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = checkUpdatesBatchSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('INVALID_FIELD_VALUE', 'deployment_ids must be an array of UUIDs', 400);
    }
    // Bounded-concurrency fan-out. Each per-id probe makes up to two
    // registry HTTP calls (tags/list + optional token exchange) with
    // an 8s timeout each. A serial loop over 100 ids would burn up
    // to 1600s — well past Fastify's 30s default. CONCURRENCY=8 caps
    // the worst case to ~200s while keeping outbound load on each
    // registry reasonable (Docker Hub anon throttles at 100/6h per IP).
    const CONCURRENCY = 8;
    const ids = parsed.data.deployment_ids;
    const force = parsed.data.force ?? false;
    const results: Record<string, unknown> = {};
    const probe = async (id: string): Promise<void> => {
      try {
        const dep = await service.getCustomDeployment(app.db, tenantId, id);
        const serviceName = Object.keys(dep.customSpec.services)[0];
        const image = dep.customSpec.services[serviceName]?.image;
        if (!image) {
          results[id] = { status: 'unknown', current: null, latest: null, reason: 'no service image', checkedAt: new Date().toISOString() };
          return;
        }
        const cred = await service.storedCredentialForImage(app.db, id, image, process.env.PLATFORM_ENCRYPTION_KEY);
        const r = await checkForUpdate({
          db: app.db,
          image,
          // Lazily resolve the pod's running digest for THIS image — only the
          // non-semver (digest) path reads it, so a batch of semver tags does
          // no extra DB work. Scoped by image so a compose stack can't compare
          // the checked service against another service's digest.
          resolveRunningImageId: () => getRunningDigest(app.db, id, image),
          force,
          ...(cred ? { authCreds: cred } : {}),
        });
        results[id] = {
          status: r.status,
          current: r.current,
          latest: r.latest,
          reason: r.reason,
          checkedAt: r.checkedAt.toISOString(),
        };
      } catch (err) {
        // A single deployment lookup failure must NOT take down the
        // batch — that's the whole point of the batch endpoint.
        results[id] = {
          status: 'unknown',
          current: null,
          latest: null,
          reason: err instanceof Error ? err.message : 'lookup failed',
          checkedAt: new Date().toISOString(),
        };
      }
    };
    // Worker-pool pattern: spawn CONCURRENCY workers that pull from
    // the id list. Maintains a stable concurrency cap regardless of
    // batch size; awaits all workers before responding.
    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const i = nextIdx++;
        if (i >= ids.length) return;
        await probe(ids[i]);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()),
    );
    return success({ results });
  });

  // ─── Pull credentials (PAT) ──────────────────────────────────────────────

  app.get('/tenants/:tenantId/custom-deployments/:id/pull-credentials', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const rec = await service.readPullCredentialPublic(app.db, tenantId, id);
    if (!rec) return success(null);
    return success({
      id: rec.id,
      deploymentId: rec.deploymentId,
      registryHost: rec.registryHost,
      username: rec.username,
      tokenLastFour: rec.tokenLastFour,
      createdAt: rec.createdAt.toISOString(),
      rotatedAt: rec.rotatedAt ? rec.rotatedAt.toISOString() : null,
    });
  });

  app.put('/tenants/:tenantId/custom-deployments/:id/pull-credentials', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = submitPullCredentialSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const encryptionKey = process.env.PLATFORM_ENCRYPTION_KEY ?? '';
    if (!encryptionKey) {
      throw new ApiError(
        'ENCRYPTION_KEY_MISSING',
        'Platform is not configured for credential storage.',
        500,
      );
    }
    const k8s = requireK8s();
    const rec = await service.attachPullCredential(
      app.db,
      k8s,
      tenantId,
      id,
      {
        registryHost: parsed.data.registry_host,
        username: parsed.data.username,
        token: parsed.data.token,
      },
      encryptionKey,
    );
    return success({
      id: rec.id,
      deploymentId: rec.deploymentId,
      registryHost: rec.registryHost,
      username: rec.username,
      tokenLastFour: rec.tokenLastFour,
      createdAt: rec.createdAt.toISOString(),
      rotatedAt: rec.rotatedAt ? rec.rotatedAt.toISOString() : null,
    });
  });

  app.delete('/tenants/:tenantId/custom-deployments/:id/pull-credentials', async (request, reply) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = requireK8s();
    await service.revokePullCredential(app.db, k8s, tenantId, id);
    return reply.status(204).send();
  });
}

/**
 * Admin-only routes for custom deployments.
 *
 *   PATCH /api/v1/admin/tenants/:tenantId/custom-deployments/:id/allow-root
 *
 * Requires `super_admin` role. Flips the `allowRoot` flag on a custom
 * deployment without triggering a re-deploy (the tenant must restart
 * after the flag is set for it to take effect at the kubelet level).
 */
export async function customDeploymentAdminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireRole('super_admin'));

  app.patch(
    '/admin/tenants/:tenantId/custom-deployments/:id/allow-root',
    async (request) => {
      const { tenantId, id } = request.params as { tenantId: string; id: string };
      const parsed = setAllowRootSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ApiError(
          'INVALID_FIELD_VALUE',
          `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
          400,
          { field: firstError.path.join('.') },
        );
      }
      const row = await service.setAllowRoot(app.db, tenantId, id, parsed.data.allowRoot);
      return success(row);
    },
  );
}

// ─── helpers ────────────────────────────────────────────────────────────────

function roleOf(request: { user: { role?: string } }): CallerRole {
  const raw = request.user?.role;
  if (raw === 'super_admin' || raw === 'admin') return raw;
  if (raw === 'tenant_admin' || raw === 'tenant_user') return raw;
  // Catalog routes are reachable by other roles too (billing, support
  // etc.) — for our purposes treat anything else as the most-restricted
  // tenant role.
  return 'tenant_user';
}

/**
 * The stored credential of the deployment named by `?deployment_id=` on a
 * validate call, or undefined. The deployment must be this tenant's:
 * getCustomDeployment 404s another tenant's id, so the query cannot borrow
 * somebody else's token.
 */
export async function storedCredentialForValidate(
  app: FastifyInstance,
  tenantId: string,
  query: unknown,
): Promise<service.ProbeCredential | undefined> {
  const deploymentId = (query as { deployment_id?: unknown } | undefined)?.deployment_id;
  if (typeof deploymentId !== 'string' || !UUID_RE.test(deploymentId)) return undefined;
  await service.getCustomDeployment(app.db, tenantId, deploymentId);
  return service.storedProbeCredential(app.db, deploymentId, process.env.PLATFORM_ENCRYPTION_KEY);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

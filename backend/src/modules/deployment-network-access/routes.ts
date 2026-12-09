/**
 * HTTP routes for per-deployment Network Access.
 *
 *   GET    /api/v1/tenants/:tenantId/deployments/:did/network-access
 *   PATCH  /api/v1/tenants/:tenantId/deployments/:did/network-access
 *   DELETE /api/v1/tenants/:tenantId/deployments/:did/network-access
 *
 * Auth: tenant_admin / super_admin / admin; a tenant token reaches its own
 * tenant only (requireTenantAccess), and handlers scope rows by that id.
 */

import type { FastifyInstance } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { authenticate, requireRole, requireTenantAccess } from '../../middleware/auth.js';
import { ApiError } from '../../shared/errors.js';
import { success } from '../../shared/response.js';
import { deploymentNetworkAccessInputSchema } from '@insula/api-contracts';
import { deployments } from '../../db/schema.js';
import { getConfig, upsertConfig, deleteConfig } from './service.js';
import { reconcileTenant } from './reconciler.js';
import { createK8sClients, type K8sClients } from '../k8s-provisioner/k8s-client.js';
import { reconcileIngress } from '../domains/k8s-ingress.js';
import type { ZodError } from 'zod';

/** How long a save waits to see the Ziti tunneler enroll and stay up. */
const TUNNELER_START_WAIT_MS = 45_000;

function zodMessage(err: ZodError): string {
  return err.issues
    .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
}

async function assertDeploymentBelongsToTenant(
  app: FastifyInstance,
  tenantId: string,
  deploymentId: string,
): Promise<void> {
  const [d] = await app.db
    .select()
    .from(deployments)
    .where(and(eq(deployments.id, deploymentId), eq(deployments.tenantId, tenantId)));
  if (!d) {
    throw new ApiError('NOT_FOUND', `Deployment ${deploymentId} not found for tenant`, 404);
  }
}

export async function deploymentNetworkAccessRoutes(app: FastifyInstance): Promise<void> {
  const encryptionKey = app.config?.PLATFORM_ENCRYPTION_KEY
    ?? process.env.PLATFORM_ENCRYPTION_KEY
    ?? '0'.repeat(64);

  let k8s: K8sClients | undefined;
  try {
    const kp = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    k8s = createK8sClients(kp);
  } catch (err) {
    app.log.warn({ err }, 'deployment-network-access: k8s tenant unavailable — reconciler disabled');
  }

  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireRole('super_admin', 'admin', 'tenant_admin'));
  // The caller's own tenant only: a tenant token naming another tenant's id
  // in the path is refused before any handler runs.
  app.addHook('onRequest', requireTenantAccess());

  app.get('/tenants/:tenantId/deployments/:did/network-access', async (request) => {
    const { tenantId, did } = request.params as { tenantId: string; did: string };
    await assertDeploymentBelongsToTenant(app, tenantId, did);
    const cfg = await getConfig(app.db, did);
    return success(cfg);
  });

  app.patch('/tenants/:tenantId/deployments/:did/network-access', async (request) => {
    const { tenantId, did } = request.params as { tenantId: string; did: string };
    await assertDeploymentBelongsToTenant(app, tenantId, did);
    const parsed = deploymentNetworkAccessInputSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', zodMessage(parsed.error), 400);
    }
    const cfg = await upsertConfig(app.db, did, parsed.data);
    if (k8s) {
      // Reconcile the per-tenant mesh proxy AND re-sync ingresses
      // so the suppress_public_ingress flag is honoured.
      const outcome = await reconcileTenant(
        { db: app.db, k8s: { core: k8s.core, apps: k8s.apps, networking: k8s.networking, custom: k8s.custom }, encryptionKey },
        tenantId,
        { waitMs: TUNNELER_START_WAIT_MS },
      );
      // Before any 502: the Ingress rebuild is what takes a Ziti-mode app off
      // the public internet (it works out the suppression), and that must
      // happen whether or not the tunneler started.
      let ingressSynced = false;
      if (outcome.namespace) {
        try {
          await reconcileIngress(app.db, k8s, tenantId, outcome.namespace);
          ingressSynced = true;
        } catch (err) {
          request.log.warn({ err, tenantId, did }, 'Network-access saved, but Ingress sync failed');
        }
      }
      if (outcome.error) {
        // Nothing retries on a timer: the reconcile runs when these settings are saved.
        throw new ApiError(
          'RECONCILE_FAILED',
          `Config saved, but the mesh proxy did not start: ${outcome.error}. Fix the cause and save again.`,
          502,
        );
      }
      if (!ingressSynced) {
        // Not a 200: in Ziti mode the app would still be public.
        throw new ApiError(
          'RECONCILE_FAILED',
          'Config saved, but the public routes could not be updated, so they may not match it yet. Save again.',
          502,
        );
      }
      // What the reconcile just recorded (provisioned, suppression), not the row before it.
      return success((await getConfig(app.db, did)) ?? cfg);
    }
    return success(cfg);
  });

  app.delete('/tenants/:tenantId/deployments/:did/network-access', async (request) => {
    const { tenantId, did } = request.params as { tenantId: string; did: string };
    await assertDeploymentBelongsToTenant(app, tenantId, did);
    await deleteConfig(app.db, did);
    if (k8s) {
      const outcome = await reconcileTenant({ db: app.db, k8s: { core: k8s.core, apps: k8s.apps, networking: k8s.networking, custom: k8s.custom }, encryptionKey }, tenantId);
      try {
        await reconcileIngress(app.db, k8s, tenantId, outcome.namespace);
      } catch (err) {
        request.log.warn({ err, tenantId, did }, 'Network-access deleted + proxy torn down, but Ingress sync failed');
      }
    }
    return success({ deleted: true });
  });
}

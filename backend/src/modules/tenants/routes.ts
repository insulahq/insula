import type { FastifyInstance } from 'fastify';
import { eq, and } from 'drizzle-orm';
import {
  createSubUserSchema,
  updateSubUserSchema,
  resetSubUserPasswordSchema,
  bulkTenantActionSchema,
  bulkDeleteTenantsSchema,
  bulkTenantResultSchema,
  createTenantResponseSchema,
  createdSubUserSchema,
  dataResponseSchema,
  deleteTenantResponseDataSchema,
  impersonationStartResponseDataSchema,
  resetSubUserPasswordResponseSchema,
  subUserSchema,
  tenantIssuesByTenantSchema,
  tenantListResponseSchema,
  tenantPlacementDetailResponseSchema,
  tenantResponseSchema,
  tenantStoragePlacementSchema,
} from '@insula/api-contracts';
import { authenticate, requireRole, requireTenantAccess } from '../../middleware/auth.js';
import { users } from '../../db/schema.js';
import { createTenantSchema, updateTenantSchema } from './schema.js';
import * as service from './service.js';
import {
  listSubUsers,
  createSubUser,
  updateSubUser,
  resetSubUserPassword,
  deleteSubUser,
  makeDrizzleSubUsersDb,
  getEffectiveMaxSubUsers,
} from './sub-users-service.js';
import { bulkUpdateTenantStatus, bulkDeleteTenants } from './bulk.js';
import { success, paginated } from '../../shared/response.js';
import { parseBody } from '../../shared/validate-body.js';
import { parsePaginationParams } from '../../shared/pagination.js';
import { ApiError } from '../../shared/errors.js';
import {
  deleteTenantQuerySchema, tenantListFiltersSchema, type ImpersonationStartResponseData, type TenantPlacementDetail,
} from '@insula/api-contracts';
import { getPlacement, listPlacements, listStorageFailovers, type StoredPlacement } from '../tenant-placement/store.js';
import { presentFailover, presentPlacement, presentPlacementSummary } from '../tenant-placement/present.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { bodyField } from '../../shared/api-scope.js';
import { findImpersonationTarget } from './impersonation.js';
import { createHandoffCode } from '../auth/login-handoff.js';
import { IMPERSONATION_TTL_SECONDS } from '../auth/handoff-routes.js';

export async function tenantRoutes(app: FastifyInstance): Promise<void> {
  // Lazy-init K8s tenants (undefined if no kubeconfig available)
  const getK8s = () => {
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      return createK8sClients(kubeconfigPath);
    } catch {
      return undefined;
    }
  };

  // Phase 1: the previous version applied
  // `requireRole('super_admin','admin')` as a plugin-wide hook
  // which short-circuited the permissive per-route hooks on the
  // sub-user routes (GET /tenants/:tenantId/users and friends).
  // That produced the "Failed to load users" 403 in the tenant
  // panel. We now install only `authenticate` plugin-wide, and
  // each route declares its own role list in `onRequest`.
  app.addHook('onRequest', authenticate);

  // POST /api/v1/tenants
  app.post('/tenants', {
    onRequest: [requireRole('super_admin', 'admin')],
    config: { apiBody: createTenantSchema, apiResponse: dataResponseSchema(createTenantResponseSchema) },
    schema: {
      tags: ['Tenants'],
      summary: 'Create a new tenant',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        // contact_name + phone_e164 + billing_address are optional at the
        // API layer — admin-panel CreateTenantModal enforces them via
        // HTML required, service-to-service callers (integration tests)
        // can omit and backfill later. DB columns are nullable.
        required: ['name', 'primary_email', 'plan_id'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 255 },
          contact_name: { type: 'string', minLength: 1, maxLength: 255 },
          primary_email: { type: 'string', format: 'email' },
          secondary_email: { type: 'string', format: 'email' },
          phone_e164: { type: 'string', pattern: '^\\+[1-9]\\d{1,14}$' },
          billing_address: {
            type: 'object',
            required: ['street_address', 'postal_address', 'city', 'country'],
            properties: {
              street_address: { type: 'string', minLength: 1, maxLength: 500 },
              postal_address: { type: 'string', minLength: 1, maxLength: 500 },
              city: { type: 'string', minLength: 1, maxLength: 200 },
              country: { type: 'string', minLength: 2, maxLength: 100 },
            },
          },
          plan_id: { type: 'string', format: 'uuid' },
          region_id: { type: 'string', format: 'uuid' },
          node_name: { type: 'string', minLength: 1, maxLength: 253 },
          storage_tier: { type: 'string', enum: ['local', 'ha'] },
          subscription_expires_at: { type: 'string', format: 'date-time' },
        },
      },
      response: {
        201: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                contactName: { type: ['string', 'null'] },
                primaryEmail: { type: 'string' },
                secondaryEmail: { type: ['string', 'null'] },
                phoneE164: { type: ['string', 'null'] },
                billingAddress: {
                  type: ['object', 'null'],
                  properties: {
                    streetAddress: { type: 'string' },
                    postalAddress: { type: 'string' },
                    city: { type: 'string' },
                    country: { type: 'string' },
                  },
                },
                kubernetesNamespace: { type: 'string' },
                planId: { type: 'string' },
                regionId: { type: 'string' },
                status: { type: 'string' },
                storageTier: { type: 'string' },
                nodeName: { type: ['string', 'null'] },
                isSystem: { type: 'boolean' },
                createdAt: { type: 'string' },
                // The auto-created tenant_admin user surfaces here on
                // create (and only here — never on subsequent reads)
                // so the operator can hand the one-shot password to
                // the tenant. Fastify's response-schema stripping
                // would silently drop these without an explicit decl.
                tenantUser: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    email: { type: 'string' },
                    generatedPassword: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const parsed = createTenantSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'MISSING_REQUIRED_FIELD',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    // Phase G: capacity preflight. Reject the create request UP-FRONT if
    // the cluster physically cannot fit the new tenant's PVCs at their
    // selected storage tier. The original behaviour (accept, fail
    // minutes later with a stuck FM) was operator-hostile — by the time
    // the failure surfaced the operator had already told the new tenant
    // their account was ready. Now they see "no node has 20 GiB free"
    // before they hit Submit.
    try {
      const { checkProvisioningCapacity, assertHaTierFeasible } = await import('./capacity-preflight.js');
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      let preflightK8s: ReturnType<typeof createK8sClients> | undefined;
      try { preflightK8s = createK8sClients(kubeconfigPath); } catch { /* skip preflight */ }
      const tier = (parsed.data.storage_tier ?? 'local') as 'local' | 'ha';
      // HA-tier feasibility comes BEFORE the disk-capacity check: if the
      // cluster fundamentally can't host HA, surface the cluster-shape
      // error directly instead of "fittingNodes=0" which reads as a
      // capacity problem.
      if (tier === 'ha') {
        await assertHaTierFeasible(app.db);
      }
      const preflight = await checkProvisioningCapacity(app.db, preflightK8s, parsed.data.plan_id, tier, {
        autoPlacement: tier === 'local' && !parsed.data.node_name,
      });
      if (!preflight.ok && preflight.reason && preflight.fittingNodes < preflight.required.replicaCount) {
        const planSizeGiB = preflight.required.planSizeBytes / (1024 ** 3);
        const fmtBytes = (n: number): string => `${(n / (1024 ** 3)).toFixed(1)} GiB`;
        const nodeBreakdown = preflight.nodes
          .map((n) => `${n.nodeName}: ${fmtBytes(n.freeToScheduleBytes)} free`)
          .join('; ');
        throw new ApiError(
          'PROVISION_OVER_CAPACITY',
          preflight.reason,
          409,
          {
            operatorError: {
              code: 'PROVISION_OVER_CAPACITY',
              title: 'Cluster cannot fit this tenant',
              detail: `Plan needs ${planSizeGiB.toFixed(1)} GiB of storage on ${preflight.required.replicaCount} ${tier === 'ha' ? 'distinct nodes' : 'node'}, but only ${preflight.fittingNodes} node(s) qualify. ${preflight.reason}`,
              remediation: [
                'Open Nodes & Storage → Cluster Nodes and check Longhorn disk capacity per node.',
                'Lower storageReserved on a node with headroom, OR add more storage / a new worker node.',
                'Switch the tenant to a smaller hosting plan if HA is not required.',
                tier === 'ha' ? 'Apply HA needs ≥3 nodes each with the plan size free; consider Local tier (1 replica).' : '',
              ].filter(Boolean),
              retryable: false,
              diagnostics: { nodeBreakdown, fittingNodes: preflight.fittingNodes, requiredReplicas: preflight.required.replicaCount },
            },
          },
          'Free up disk on a node, add a worker, or pick a smaller plan.',
        );
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // Preflight infra issue (longhorn CRD missing, etc.) — log and
      // proceed; the original failure path still applies if a real
      // provision can't happen.
      console.warn(`[tenants.create] capacity preflight skipped: ${(err as Error).message}`);
    }

    const result = await service.createTenant(app.db, parsed.data, request.user.sub);
    const { _generatedPassword, _clientUserId, ...tenant } = result;

    // NO auto-provision. A freshly-created tenant is `status:'pending'` +
    // `provisioningStatus:'unprovisioned'`: registered but not yet provisioned.
    // Provisioning is an explicit step (POST /admin/tenants/:id/provision, or
    // the "Provision Now" button in the create-success modal / tenant detail
    // page) and, on completion, flips the tenant to `status:'active'` (see
    // k8s-provisioner/service.ts). Until then the tenant cannot deploy
    // workloads, configure domains/ingress, or set up email — those paths are
    // gated by assertTenantActive (tenants/guards.ts). This supports the
    // future self-service sign-up model where a client registers and waits for
    // an admin to provision + activate.
    return reply.status(201).send(success({
      ...tenant,
      tenantUser: {
        id: _clientUserId,
        email: parsed.data.primary_email,
        generatedPassword: _generatedPassword,
      },
    }));
  });

  // GET /api/v1/tenants
  /**
   * Open issues across the fleet, indexed by tenant id.
   *
   * A separate endpoint rather than a field on the tenants list: the list is
   * cursor-paginated and the tenants table wants to show a badge on EVERY row
   * it renders, including after a filter change, without re-fetching tenants.
   * One query per source over the whole fleet, not per tenant.
   */
  app.get('/tenants/issues', {
    config: { apiResponse: dataResponseSchema(tenantIssuesByTenantSchema) },
    onRequest: [requireRole('super_admin', 'admin')],
    schema: {
      tags: ['Clients'],
      summary: 'Open issues per tenant (mailbox quota, expiry, bandwidth cap)',
      security: [{ bearerAuth: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              additionalProperties: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    tenantId: { type: 'string' },
                    kind: { type: 'string' },
                    severity: { type: 'string' },
                    objectLabel: { type: 'string' },
                    detail: { type: 'string' },
                    actionPath: { type: 'string' },
                    since: { type: ['string', 'null'] },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (_req, reply) => {
    const { listTenantIssues } = await import('../tenant-issues/service.js');
    const byTenant = await listTenantIssues(app.db);
    return reply.send({ data: Object.fromEntries(byTenant) });
  });

  app.get('/tenants', {
    config: { apiResponse: tenantListResponseSchema },
    onRequest: [requireRole('super_admin', 'admin')],
    schema: {
      tags: ['Clients'],
      summary: 'List tenants with cursor-based pagination',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          cursor: { type: 'string', description: 'Opaque pagination cursor' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          search: { type: 'string', description: 'Search by name, contact email, plan name, or placement (node name, hostname or alias; "auto" for no node pin; "misplaced")' },
          // Declared, or the query schema strips them (tenantListFiltersSchema).
          status: { type: 'string', description: 'Only tenants in this status' },
          placement: { type: 'string', description: '"auto" (no node pin), "misplaced", or a node name' },
          activePlacement: { type: 'string', description: 'A node name: the tenants actually on it now, Auto ones included' },
          tier: { type: 'string', description: 'Only tenants on this storage tier (local, ha)' },
          plan: { type: 'string', description: 'Only tenants on this hosting plan (its id)' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  primaryEmail: { type: 'string' },
                  secondaryEmail: { type: ['string', 'null'] },
                  kubernetesNamespace: { type: 'string' },
                  planId: { type: 'string' },
                  // The hosting plan's display name, joined by listTenants for
                  // the Plan column. Declared, or the response schema strips it.
                  planName: { type: ['string', 'null'] },
                  regionId: { type: 'string' },
                  status: { type: 'string' },
                  // Whether the namespace exists — the Plesk migration target
                  // picker offers provisioned tenants only (it was always empty
                  // while this was stripped).
                  provisioningStatus: { type: 'string' },
                  storageLifecycleState: { type: 'string' },
                  isSystem: { type: 'boolean' },
                  createdBy: { type: ['string', 'null'] },
                  subscriptionExpiresAt: { type: ['string', 'null'] },
                  // `listTenants` does a bare `.select()`, so these were always
                  // in the row — but a Fastify response schema STRIPS anything
                  // it does not declare, and these two were missing. The admin
                  // tenants table has been rendering the node column as `—` for
                  // every tenant, and the tier column as `local` for every
                  // tenant (the ternary's else branch), including real HA ones.
                  // Verified against the live API: the list returned
                  // 14 keys and neither of these was among them.
                  nodeName: { type: ['string', 'null'] },
                  storageTier: { type: 'string' },
                  // Declared for the same reason as the two above: an
                  // undeclared key is stripped, and the placement column would
                  // silently never turn red.
                  placement: {
                    type: ['object', 'null'],
                    properties: {
                      status: { type: 'string' },
                      primaryNode: { type: ['string', 'null'] },
                      actualNodes: { type: 'array', items: { type: 'string' } },
                      reasons: { type: 'array', items: { type: 'string' } },
                      misplacedSince: { type: ['string', 'null'] },
                      checkedAt: { type: 'string' },
                    },
                  },
                  createdAt: { type: 'string' },
                  updatedAt: { type: 'string' },
                },
              },
            },
            pagination: {
              type: 'object',
              properties: {
                total_count: { type: 'integer' },
                cursor: { type: ['string', 'null'] },
                has_more: { type: 'boolean' },
                page_size: { type: 'integer' },
              },
            },
          },
        },
      },
    },
  }, async (request) => {
    const query = request.query as Record<string, unknown>;
    const paginationParams = parsePaginationParams(query);
    const search = typeof query.search === 'string' ? query.search : undefined;
    const filters = tenantListFiltersSchema.safeParse({
      status: query.status, placement: query.placement, activePlacement: query.activePlacement,
      tier: query.tier, plan: query.plan,
    });
    if (!filters.success) {
      const issue = filters.error.issues[0];
      throw new ApiError('INVALID_FIELD_VALUE', `Invalid filter ${String(issue?.path[0] ?? '')}: ${issue?.message ?? 'not allowed'}`, 400,
        { field: String(issue?.path[0] ?? '') });
    }

    const result = await service.listTenants(app.db, { ...paginationParams, search, filters: filters.data });
    // Best-effort: the placement column is a hint on top of the list, and a
    // failed read must cost the column, never the tenants table.
    const placements = await listPlacements(app.db, result.data.map((t) => t.id)).catch((err) => {
      request.log.warn({ err }, 'tenant list: placement read failed — rendering without it');
      return new Map<string, StoredPlacement>();
    });
    const rows = result.data.map((t) => {
      const p = placements.get(t.id);
      return { ...t, placement: p ? presentPlacementSummary(p) : null };
    });
    return paginated(rows, result.pagination);
  });

  // GET /api/v1/tenants/:id
  app.get('/tenants/:id', {
    config: { apiResponse: dataResponseSchema(tenantResponseSchema) },
    onRequest: [requireRole('super_admin', 'admin')],
  }, async (request) => {
    const { id } = request.params as { id: string };
    // getTenantDetail adds createdByName — the creator as a person, not an id.
    const tenant = await service.getTenantDetail(app.db, id);
    return success(tenant);
  });

  // GET /api/v1/tenants/:id/storage-placement
  //
  // Returns which cluster nodes hold the tenant's PVC(s) and their
  // Longhorn volume state. Read by the Storage Lifecycle card on the
  // tenant detail page so the operator sees physical placement at a
  // glance ("running on staging1, replicated to staging2 + worker"
  // vs. the more abstract "tier=ha"). Best-effort: a Longhorn API
  // hiccup returns an empty replicas list rather than failing the
  // whole call.
  app.get('/tenants/:id/storage-placement', {
    config: { apiResponse: dataResponseSchema(tenantStoragePlacementSchema) },
    onRequest: [requireRole('super_admin', 'admin')],
  }, async (request) => {
    const { id } = request.params as { id: string };
    const k8s = getK8s();
    if (!k8s) {
      // Dev/test environment without kubeconfig — return empty rather
      // than 500 so the UI degrades gracefully.
      return success({ pvcs: [] });
    }
    const placement = await service.getTenantStoragePlacement(app.db, id, k8s);
    return success(placement);
  });

  // GET /api/v1/tenants/:id/placement
  //
  // Where the tenant actually runs and keeps its data against its primary node,
  // as last observed by the placement reconciler, plus its recent storage
  // failovers (Longhorn salvages). Read by the Placement card. Served from the
  // database — no cluster call on the request path.
  app.get('/tenants/:id/placement', {
    config: { apiResponse: tenantPlacementDetailResponseSchema },
    onRequest: [requireRole('super_admin', 'admin')],
  }, async (request) => {
    const { id } = request.params as { id: string };
    await service.getTenantById(app.db, id); // 404 for an unknown tenant
    const [placement, failovers] = await Promise.all([
      getPlacement(app.db, id),
      listStorageFailovers(app.db, id, 10),
    ]);
    const body: TenantPlacementDetail = {
      placement: placement ? presentPlacement(placement) : null,
      failovers: failovers.map(presentFailover),
    };
    return success(body);
  });

  // PATCH /api/v1/tenants/:id
  app.patch('/tenants/:id', {
    onRequest: [requireRole('super_admin', 'admin')],
    // Suspending and reactivating are reversible (write); archiving removes
    // the tenant's workloads and volumes (delete).
    config: {
      apiScope: (request) => (bodyField(request, 'status') === 'archived' ? 'delete' : 'write'),
      apiBody: updateTenantSchema,
      apiResponse: dataResponseSchema(tenantResponseSchema),
    },
  }, async (request) => {
    const { id } = request.params as { id: string };
    const parsed = updateTenantSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const userId = ((request.user as { id?: string; sub?: string } | undefined)?.id)
      ?? ((request.user as { sub?: string } | undefined)?.sub) ?? null;
    const updated = await service.updateTenant(app.db, id, parsed.data, {
      triggeredByUserId: userId,
      // The operator's "Notify tenant" checkbox. Declared in the contract and
      // sent by the panel since the checkbox shipped, but never read here —
      // so unticking it emailed the tenant anyway.
      suppressTenantNotification: parsed.data.suppressTenantNotification === true,
    });
    return success(updated);
  });

  // DELETE /api/v1/tenants/:id
  // Returns 200 with { transitionId } so the UI can open the
  // progress modal immediately by id (no polling-by-since race).
  app.delete('/tenants/:id', {
    onRequest: [requireRole('super_admin', 'admin')],
    config: { apiQuery: deleteTenantQuerySchema, apiResponse: dataResponseSchema(deleteTenantResponseDataSchema) },
  }, async (request) => {
    const { id } = request.params as { id: string };
    // The panel sends the choice as a QUERY parameter here, because DELETE
    // carries no body in this API. It was dropped on the floor: the tenant was
    // emailed "your account is being permanently deleted" even when the
    // operator had unticked the box.
    const query = request.query as Record<string, unknown>;
    const suppress = query.suppressTenantNotification === 'true' || query.suppressTenantNotification === true;
    const result = await service.deleteTenant(app.db, id, getK8s(), {
      suppressTenantNotification: suppress,
    });
    return success({ transitionId: result.transitionId });
  });

  // ─── Impersonation ──────────────────────────────────────────────────────────

  // POST /api/v1/admin/impersonate/:tenantId
  app.post('/admin/impersonate/:tenantId', {
    onRequest: [requireRole('super_admin', 'admin', 'support')],
    // A person in the panel only. The token this returns is a free-standing
    // tenant credential; handed to an API token holder it would outlive that
    // token's revocation. Agents act as a tenant through `asTenant` instead
    // (modules/mcp/executor.ts), which never hands a token out.
    config: {
      apiTokenForbidden: 'Impersonation hands out a tenant credential. Agents act as a tenant with asTenant.',
      apiResponse: dataResponseSchema(impersonationStartResponseDataSchema),
    },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    // An archived tenant has nothing to sign in to: restore it first.
    const { assertTenantOpenForSignIn } = await import('../tenant-archive/sessions.js');
    await assertTenantOpenForSignIn(app.db, tenantId);
    const tenantUser = await findImpersonationTarget(app.db, tenantId);
    // A single-use sign-in code, not the token: the admin panel opens the
    // tenant panel at /login?login_code=… and the tenant panel trades it at
    // POST /auth/impersonation/exchange. A token in that URL lived on in the
    // browser history and the panel's access log for its whole hour.
    const loginCode = await createHandoffCode(app.db, {
      purpose: 'impersonation',
      userId: tenantUser.id,
      impersonatorId: request.user.sub,
      tenantId,
    });

    const started: ImpersonationStartResponseData = {
      loginCode,
      user: {
        id: tenantUser.id,
        email: tenantUser.email,
        fullName: tenantUser.fullName,
        role: 'tenant_admin',
        panel: 'tenant',
        tenantId,
      },
      impersonatedBy: request.user.sub,
      expiresIn: IMPERSONATION_TTL_SECONDS,
    };
    return success(started);
  });

  // ─── Client Sub-Users ───────────────────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/users — readable by the tenant themselves
  // (tenant_admin + tenant_user) plus staff roles. Scoped via
  // requireTenantAccess() so tenant-panel tokens can only see their
  // own team.
  app.get('/tenants/:tenantId/users', {
    config: { apiResponse: dataResponseSchema(subUserSchema.array()) },
    onRequest: [
      requireRole('super_admin', 'admin', 'support', 'tenant_admin', 'tenant_user'),
      requireTenantAccess(),
    ],
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const tenantUsers = await listSubUsers(makeDrizzleSubUsersDb(app.db), tenantId);
    return success(tenantUsers);
  });

  // POST /api/v1/tenants/:tenantId/users — create a sub-user.
  // Only tenant_admin + staff can mutate the team.
  //
  // Phase 2 promotion rule: by design, a `tenant_admin` caller
  // CAN create another `tenant_admin` for their own tenant. This
  // is intentional peer-promotion within a single tenant — cross-
  // tenant escalation is still blocked by `requireTenantAccess()`,
  // and the Zod enum rejects any staff-level role (admin, support,
  // etc.) in the body.
  app.post('/tenants/:tenantId/users', {
    // Answers with the new user's generated password.
    config: { issuesCredential: true, apiResponse: dataResponseSchema(createdSubUserSchema) },
    onRequest: [
      requireRole('super_admin', 'admin', 'tenant_admin'),
      requireTenantAccess(),
    ],
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };

    // Sub-user passwords are always server-generated. Reject an
    // explicit `password` with a message that says why — the generic
    // "Unrecognized key(s) in object" from `.strict()` would leave the
    // caller guessing, and silently ignoring it would hand back a 201
    // for a password that never took effect.
    if (request.body && typeof request.body === 'object' && 'password' in request.body) {
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        'password cannot be set manually; the server generates one and returns it as generatedPassword',
        400,
        { field: 'password' },
      );
    }

    const parsed = createSubUserSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      const isUnknownKey = firstError.code === 'unrecognized_keys';
      throw new ApiError(
        firstError.path.length > 0 || isUnknownKey ? 'INVALID_FIELD_VALUE' : 'MISSING_REQUIRED_FIELD',
        `Validation error: ${firstError.message}${firstError.path.length > 0 ? ` (${firstError.path.join('.')})` : ''}`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    // Verify tenant exists (preserves TENANT_NOT_FOUND behavior)
    await service.getTenantById(app.db, tenantId);

    const maxSubUsers = await getEffectiveMaxSubUsers(app.db, tenantId);
    const created = await createSubUser(
      makeDrizzleSubUsersDb(app.db),
      tenantId,
      parsed.data,
      { maxSubUsers },
    );

    // Tell the tenant that someone gained access to their account.
    //
    // `account.sub_account_added` had templates on both channels and no caller
    // anywhere, so a new user could be added to a tenant and the account
    // holder was never told — the kind of change they most need to see if it
    // was not them. Fire-and-forget: the account exists either way, and a
    // notification failure must not turn a 201 into a 5xx.
    void (async () => {
      try {
        const { notifyTenantSubAccountAdded } = await import('../notifications/events.js');
        await notifyTenantSubAccountAdded(app.db, tenantId, {
          subAccountEmail: parsed.data.email,
        });
      } catch (err) {
        app.log.warn({ err, tenantId }, 'sub-account-added notification failed');
      }
    })();

    return reply.status(201).send(success(created));
  });

  // PATCH /api/v1/tenants/:tenantId/users/:userId — edit a sub-user.
  // Phase 3: allows tenant_admin + staff to update full_name, role,
  // or status. Password changes go through the Phase 4 endpoint.
  app.patch('/tenants/:tenantId/users/:userId', {
    config: { apiResponse: dataResponseSchema(subUserSchema) },
    onRequest: [
      requireRole('super_admin', 'admin', 'tenant_admin'),
      requireTenantAccess(),
    ],
  }, async (request) => {
    const { tenantId, userId } = request.params as { tenantId: string; userId: string };

    const parsed = updateSubUserSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message}${firstError.path.length > 0 ? ` (${firstError.path.join('.')})` : ''}`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const updated = await updateSubUser(
      makeDrizzleSubUsersDb(app.db),
      tenantId,
      userId,
      {
        fullName: parsed.data.full_name,
        roleName: parsed.data.role_name,
        status: parsed.data.status,
      },
    );

    // Phase 3: a disable MUST kill every active refresh token for the
    // sub-user so /auth/refresh stops working immediately. The current
    // access JWT continues to verify until natural expiry (≤30 min).
    if (parsed.data.status === 'disabled') {
      const { revokeAllUserRefreshTokens } = await import('../auth/refresh-token-service.js');
      await revokeAllUserRefreshTokens(app.db, userId, 'admin_revoke');
    }

    return success(updated);
  });

  // POST /api/v1/tenants/:tenantId/users/:userId/reset-password — admin-
  // assisted password reset. tenant_admin + staff can REGENERATE a
  // sub-user's password; the new value is server-generated and returned
  // once in the response body. The caller communicates it to the user
  // out-of-band (no email is sent). Access JWTs issued before the reset
  // are NOT invalidated — that's blocked on the deferred
  // session-management epic; refresh tokens are revoked below.
  app.post('/tenants/:tenantId/users/:userId/reset-password', {
    config: { issuesCredential: true, apiResponse: dataResponseSchema(resetSubUserPasswordResponseSchema) },
    onRequest: [
      requireRole('super_admin', 'admin', 'tenant_admin'),
      requireTenantAccess(),
    ],
  }, async (request, reply) => {
    const { tenantId, userId } = request.params as { tenantId: string; userId: string };

    // A caller still sending `new_password` must fail loudly: the
    // endpoint would otherwise return 200 with a DIFFERENT password
    // than the one they asked for, and they would hand the user a
    // credential that never worked.
    if (request.body && typeof request.body === 'object' && 'new_password' in request.body) {
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        'new_password is no longer accepted; this endpoint generates a new password and returns it',
        400,
        { field: 'new_password' },
      );
    }

    // The endpoint takes no input, so clients legitimately send no
    // body at all — `safeParse(undefined)` against an object schema
    // would reject that. Normalise to `{}` first.
    const parsed = resetSubUserPasswordSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message}${firstError.path.length > 0 ? ` (${firstError.path.join('.')})` : ''}`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const password = await resetSubUserPassword(
      makeDrizzleSubUsersDb(app.db),
      tenantId,
      userId,
    );

    // Phase 3: invalidate every active refresh token so the user
    // can't keep rotating with a token issued before the password
    // changed.
    const { revokeAllUserRefreshTokens } = await import('../auth/refresh-token-service.js');
    await revokeAllUserRefreshTokens(app.db, userId, 'password_change');

    return reply.status(200).send(success({ password }));
  });

  // DELETE /api/v1/tenants/:tenantId/users/:userId
  app.delete('/tenants/:tenantId/users/:userId', {
    onRequest: [
      requireRole('super_admin', 'admin', 'tenant_admin'),
      requireTenantAccess(),
    ],
  }, async (request, reply) => {
    const { tenantId, userId } = request.params as { tenantId: string; userId: string };
    await deleteSubUser(makeDrizzleSubUsersDb(app.db), tenantId, userId);
    return reply.status(204).send();
  });

  // ─── Bulk Operations ────────────────────────────────────────────────────────

  // POST /api/v1/admin/tenants/bulk
  app.post('/admin/tenants/bulk', {
    config: { apiResponse: dataResponseSchema(bulkTenantResultSchema) },
    onRequest: [requireRole('super_admin', 'admin')],
  }, async (request) => {
    const body = parseBody(bulkTenantActionSchema, request.body);

    const userId = (request.user as { sub?: string } | undefined)?.sub ?? null;
    const result = await bulkUpdateTenantStatus(app.db, body.tenant_ids, body.action, getK8s(), userId);
    return success(result);
  });

  // DELETE /api/v1/admin/tenants/bulk
  app.delete('/admin/tenants/bulk', {
    config: { apiResponse: dataResponseSchema(bulkTenantResultSchema) },
    onRequest: [requireRole('super_admin')],
  }, async (request, reply) => {
    const body = parseBody(bulkDeleteTenantsSchema, request.body);

    const userId = (request.user as { sub?: string } | undefined)?.sub ?? null;
    const result = await bulkDeleteTenants(app.db, body.tenant_ids, getK8s(), userId);
    return success(result);
  });
}

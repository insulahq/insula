import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole, requirePanel } from '../../middleware/auth.js';
import { updateClusterNodeSchema, drainNodeRequestSchema, deleteNodeRequestSchema, patchNodeDiskSchema} from '@insula/api-contracts';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import { withDbRetry } from '../../shared/db-retry.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { listNodes, listNodesEnriched, updateNode, buildDrainImpact, drainNode, deleteNode } from './service.js';
import { JSON_PATCH } from '../../shared/k8s-patch.js';
import { tenantHostingOf } from './tenant-hosting.js';
import { appliedReserves } from '../system-pod-placement/disk-reserve.js';

// RFC-1123 DNS subdomain label with dots — matches k8s' own node-name
// validation. We reject anything else at the route boundary so a path
// like "../../etc/passwd" never reaches the k8s tenant or DB.
const NODE_NAME_REGEX = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

function validateNodeName(name: string): void {
  if (!NODE_NAME_REGEX.test(name)) {
    throw new ApiError('INVALID_FIELD_VALUE', 'Invalid node name', 400, { field: 'name' });
  }
}

export async function nodeRoutes(app: FastifyInstance): Promise<void> {
  // Admin-only — node management is infra-level. Defence in depth:
  // authenticate → requirePanel (refuse tenant-panel tokens even if
  // they somehow carry an admin role claim) → requireRole.
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requirePanel('admin'));
  app.addHook('onRequest', requireRole('super_admin', 'admin'));

  // GET /api/v1/admin/nodes
  app.get('/admin/nodes', {
    schema: {
      tags: ['Nodes'],
      summary: 'List cluster nodes (server + worker)',
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    let k8s: ReturnType<typeof createK8sClients> | null = null;
    try { k8s = createK8sClients(kubeconfigPath); } catch { /* live data optional */ }
    const rows = await listNodesEnriched(app.db, k8s);
    return success(rows);
  });

  // GET /api/v1/admin/nodes/worker-usage-summary
  //
  // Worker selector dropdown data: free-vs-total per host-tenant-
  // workloads node, in absolute bytes / millicores so the UI can show
  // "3.25/6 CPUs available · 6.5/8 GB RAM available · 60/80 GB disk
  // available". Driven by the create-tenant / placement-edit modal so
  // the operator can pick the node with the most headroom — or accept
  // Auto and let the platform choose.
  app.get('/admin/nodes/worker-usage-summary', {
    schema: {
      tags: ['Nodes'],
      summary: 'Free vs total CPU/RAM/Disk on tenant-capable nodes',
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    let k8s: ReturnType<typeof createK8sClients> | undefined;
    try { k8s = createK8sClients(kubeconfigPath); } catch { /* fall through */ }
    const { listWorkerCandidatesWithUsage } = await import('../tenants/storage-placement-service.js');
    const summary = await listWorkerCandidatesWithUsage(app.db, k8s);
    return success(summary);
  });

  // GET /api/v1/admin/nodes/:name
  app.get('/admin/nodes/:name', {
    schema: {
      tags: ['Nodes'],
      summary: 'Get a single cluster node',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { name } = request.params as { name: string };
    validateNodeName(name);
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    let k8s: ReturnType<typeof createK8sClients> | null = null;
    try { k8s = createK8sClients(kubeconfigPath); } catch { /* answered without live state, like the list */ }
    const node = (await listNodesEnriched(app.db, k8s)).find((n) => n.name === name);
    if (!node) throw new ApiError('NODE_NOT_FOUND', `Node '${name}' not found`, 404, { node_name: name });
    return success(node);
  });

  // PATCH /api/v1/admin/nodes/:name
  //
  // Body: { role?, tenantHosting?, canHostTenantWorkloads?, notes?, force? }
  //
  // k8s labels are written first (authoritative); DB is refreshed
  // from k8s state. If the target is a server→worker demotion and
  // the node hosts system pods, the request is rejected with
  // NODE_DEMOTION_BLOCKED unless force=true.
  app.patch('/admin/nodes/:name', {
    schema: {
      tags: ['Nodes'],
      summary: 'Update node role / host-tenant-workloads / notes',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { name } = request.params as { name: string };
    validateNodeName(name);
    const parsed = updateClusterNodeSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kubeconfigPath);
    const user = request.user;
    const updated = await updateNode(app.db, k8s, name, parsed.data, user
      ? { userId: user.sub, role: user.role }
      : undefined);
    // Enrich with live cordoned/drained from K8s so the response
    // surfaces the field the operator just toggled. Without this
    // round-trip the response would be missing `cordoned` entirely
    // (only GET /admin/nodes enriches), and an API tenant would have
    // no way to confirm the cordon flip from the PATCH itself.
    const allEnriched = await listNodesEnriched(app.db, k8s);
    const enriched = allEnriched.find((n) => n.name === updated.name) ?? {
      ...updated, cordoned: false, drained: false, existsInKubernetes: true, tenantHosting: tenantHostingOf(updated),
    };
    return success(enriched);
  });

  // GET /api/v1/admin/nodes/:name/drain-impact
  // Preview which pods (by namespace/name + tenantId when tagged) the
  // drain would evict, plus any Longhorn last-replica risks. UI uses
  // this to populate the confirmation modal.
  app.get('/admin/nodes/:name/drain-impact', {
    schema: {
      tags: ['Nodes'],
      summary: 'Preview drain impact for a node',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { name } = request.params as { name: string };
    validateNodeName(name);
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kubeconfigPath);
    const impact = await buildDrainImpact(k8s, app.db, name);
    return success(impact);
  });

  // POST /api/v1/admin/nodes/:name/drain
  // Drain the node's TENANTS: re-pin them, keep new tenants off, evict their
  // pods. System workloads and every non-tenant volume stay; Delete is what
  // asks about those.
  app.post('/admin/nodes/:name/drain', {
    schema: {
      tags: ['Nodes'],
      summary: "Drain a node's tenants",
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { name } = request.params as { name: string };
    validateNodeName(name);
    const parsed = drainNodeRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kubeconfigPath);
    const result = await drainNode(k8s, app.db, name, parsed.data);
    // Audit — include the operator's force-flag decision so
    // last-replica overrides are attributable, mirroring the
    // pattern used by force_demote in updateNode.
    try {
      const { auditLogs } = await import('../../db/schema.js');
      await app.db.insert(auditLogs).values({
        id: crypto.randomUUID(),
        actorId: request.user?.sub ?? 'system',
        actorType: 'user',
        actionType: 'node.drain',
        resourceType: 'cluster_node',
        resourceId: name,
        changes: {
          ...result,
          gracePeriodSeconds: parsed.data.gracePeriodSeconds ?? 60,
        } as unknown as Record<string, unknown>,
      });
    } catch (err) {
      console.warn('[nodes] drain audit insert failed:', (err as Error).message);
    }
    return success({ nodeName: name, ...result });
  });

  // GET /api/v1/admin/nodes/:name/storage
  // Per-node Longhorn disk inventory: capacity, scheduled, reserved,
  // and free-to-schedule. Drives the new storage-allocation card on
  // the Cluster Nodes admin UI so operators see at-a-glance capacity
  // pressure and can act before workloads fail to schedule.
  app.get('/admin/nodes/:name/storage', {
    schema: {
      tags: ['Nodes'],
      summary: 'Per-disk Longhorn capacity for one node',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    },
  }, async (request) => {
    const { name } = request.params as { name: string };
    validateNodeName(name);
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kubeconfigPath);
    interface LhNode {
      metadata?: { name?: string; annotations?: Record<string, string> };
      spec?: { disks?: Record<string, { path?: string; storageReserved?: number; allowScheduling?: boolean; tags?: string[] }> };
      status?: { diskStatus?: Record<string, { storageAvailable?: number; storageMaximum?: number; storageScheduled?: number }> };
    }
    const node = await k8s.custom.getNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'nodes', name,
    } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0]).catch(() => null) as LhNode | null;
    if (!node) {
      return success({ nodeName: name, disks: [] });
    }
    const applied = appliedReserves(node.metadata?.annotations);
    const disks = Object.entries(node.spec?.disks ?? {}).map(([key, d]) => {
      const status = node.status?.diskStatus?.[key] ?? {};
      const max = status.storageMaximum ?? 0;
      const sched = status.storageScheduled ?? 0;
      const reserved = d.storageReserved ?? 0;
      // The mail data the platform counted into this reserve (disk-reserve.ts);
      // 0 once someone changed the reserve by hand.
      const last = applied[key];
      const mailReservedBytes = last && Math.abs(last.reserved - reserved) <= 1024 ** 3 ? last.mail : 0;
      return {
        diskKey: key,
        path: d.path ?? '',
        allowScheduling: d.allowScheduling ?? true,
        tags: d.tags ?? [],
        storageMaximum: max,
        storageScheduled: sched,
        storageReserved: reserved,
        storageAvailable: status.storageAvailable ?? 0,
        freeToSchedule: Math.max(0, max - sched - reserved),
        mailReservedBytes,
      };
    });
    return success({ nodeName: name, disks });
  });

  // PATCH /api/v1/admin/nodes/:name/storage/:diskKey
  // Adjust storageReserved or allowScheduling for one disk on one
  // Longhorn node. Operator action; super_admin only.
  app.patch('/admin/nodes/:name/storage/:diskKey', {
    schema: {
      tags: ['Nodes'],
      summary: 'Patch Longhorn disk storageReserved / allowScheduling',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object', required: ['name', 'diskKey'],
        properties: { name: { type: 'string' }, diskKey: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { name, diskKey } = request.params as { name: string; diskKey: string };
    validateNodeName(name);
    const parsedDisk = patchNodeDiskSchema.safeParse(request.body ?? {});
    if (!parsedDisk.success) {
      throw new ApiError('INVALID_FIELD', parsedDisk.error.issues
        .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '), 400);
    }
    const body = parsedDisk.data;
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kubeconfigPath);
    const ops: Array<{ op: string; path: string; value: unknown }> = [];
    if (typeof body.storageReserved === 'number' && body.storageReserved >= 0) {
      ops.push({ op: 'replace', path: `/spec/disks/${diskKey}/storageReserved`, value: body.storageReserved });
    }
    if (typeof body.allowScheduling === 'boolean') {
      ops.push({ op: 'replace', path: `/spec/disks/${diskKey}/allowScheduling`, value: body.allowScheduling });
    }
    if (ops.length === 0) {
      throw new ApiError('INVALID_FIELD_VALUE', 'No supported fields supplied (storageReserved, allowScheduling)', 400);
    }
    await k8s.custom.patchNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'nodes', name, body: ops,
    } as unknown as Parameters<typeof k8s.custom.patchNamespacedCustomObject>[0],
    JSON_PATCH);
    try {
      const { auditLogs } = await import('../../db/schema.js');
      await app.db.insert(auditLogs).values({
        id: crypto.randomUUID(),
        actorId: request.user?.sub ?? 'system',
        actorType: 'user',
        actionType: 'node.storage_patch',
        resourceType: 'longhorn_node',
        resourceId: `${name}/${diskKey}`,
        changes: body as unknown as Record<string, unknown>,
      });
    } catch { /* non-fatal */ }
    return success({ nodeName: name, diskKey, ...body });
  });

  // POST /api/v1/admin/nodes/:name/delete
  // Remove the node from Kubernetes and inventory. Pre-checks: its tenants
  // were drained and nothing that must survive keeps its only copy there
  // (deleteNode). Moves its database instances and system pods off first —
  // minutes, not seconds, when a database instance has to be re-created
  // elsewhere. The host itself is NOT shut down or modified — operator
  // handles that out-of-band.
  app.post('/admin/nodes/:name/delete', {
    schema: {
      tags: ['Nodes'],
      summary: 'Remove a drained node from the cluster + inventory',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { name } = request.params as { name: string };
    validateNodeName(name);
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kubeconfigPath);
    const body = deleteNodeRequestSchema.safeParse(request.body ?? {});
    if (!body.success) {
      throw new ApiError('INVALID_FIELD_VALUE', body.error.issues[0]?.message ?? 'invalid body', 400);
    }
    const result = await deleteNode(app.db, k8s, name, { forceLastReplica: body.data.forceLastReplica });
    try {
      const { auditLogs } = await import('../../db/schema.js');
      // Retried: moving a database primary off the node switched it over.
      await withDbRetry(() => app.db.insert(auditLogs).values({
        id: crypto.randomUUID(),
        actorId: request.user?.sub ?? 'system',
        actorType: 'user',
        actionType: 'node.delete',
        resourceType: 'cluster_node',
        resourceId: name,
        changes: result as unknown as Record<string, unknown>,
      }), { attempts: 12 });
    } catch (err) {
      console.warn('[nodes] delete audit insert failed:', (err as Error).message);
    }
    return success({ nodeName: name, ...result });
  });
}

import { eq, sql, desc } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { clusterNodes, type ClusterNode } from '../../db/schema.js';
import type { NodeRole, NodeIngressMode, NodeTenantHosting, UpdateClusterNodeInput } from '@insula/api-contracts';
import { ApiError } from '../../shared/errors.js';
import { withDbRetry } from '../../shared/db-retry.js';
import { projectNode } from './k8s-sync.js';
import { STRATEGIC_MERGE_PATCH, MERGE_PATCH } from '../../shared/k8s-patch.js';
import { isSystemNamespace } from '../../lib/namespace-tier.js';
import { invalidateNodeLabels } from './labels.js';
import { loadCnpgFacts, postgresInstanceOnNode, type PostgresInstance } from './postgres-cover.js';
import { isUsableCopy } from './replica-copy.js';
import { defaultPlacement, nodesToAvoid, placeStoppedTenants, strandedBytes } from './stopped-tenant-placement.js';
import { resolveAutoTarget } from './auto-target.js';
import { unpinnedVolumeSharers } from '../tenant-placement/workload-pin.js';
import { ensureHaColocation } from '../tenant-placement/ha-colocation.js';
import { pinHaTenantSoftly } from '../tenant-placement/ha-pin.js';
import { HA_SHARED_VOLUME_AFFINITY } from '../tenant-placement/pod-placement.js';
import { toMergePatch } from '../../shared/merge-patch.js';
import { loadMailRoleOnNode, type MailRoleOnNode } from './mail-role.js';
import { assertTaintSafeForSystem, cordonNode, moveSystemPodsOff } from './system-pods.js';
import { movePostgresInstancesOff, type MoveOptions } from './postgres-move.js';
import { assertNoSharedEtcdMember } from './etcd-identity.js';
import { makeLonghornHostTagEnsurer } from '../tenant-placement/volume-pin.js';
import { HA_COPY_COUNT, haCopyServersBesides, syncNodeHaTag } from '../tenant-placement/ha-copy-fence.js';
import {
  haOnPinnedOnlyError, haTenantsPinnedTo, PINNED_ONLY_TAINT_KEY, takesAutoPlacedTenants, TENANT_PLACEMENT_LABEL, TENANT_PLACEMENT_PINNED, tenantHostingOf,
} from './tenant-hosting.js';

// M1: Platform namespaces whose pods block a server→worker demotion
// unless the caller passes `force: true`. Anything here running on the
// node we're about to demote would be evicted when the scheduler
// re-evaluates the new nodeAffinity rules, so we refuse by default.
// Keep this list in sync with the system-node-affinity Kustomize
// component (see k8s/components/system-node-affinity/).
//
// This is now an ENUMERATION, not a classification. It survives for
// `listSystemPodsOnNode()`, which must name concrete namespaces to list pods
// in — something a prefix rule cannot do.
//
// It no longer decides tenant-vs-system: that is `lib/namespace-tier.ts`.
// The warning this comment used to carry ("Anything missing here gets shown to
// the operator as a tenant pod") was correct and came true elsewhere — the
// node-health alerting path had its own 9-entry copy of this list and paged an
// admin about `tenant "traefik"`. Even this longer list was
// missing crowdsec, redis-system, system-upgrade, hosting and plesk-migration,
// which is why the classification is now a prefix rule that cannot drift.
export const SYSTEM_NAMESPACES = Object.freeze([
  'platform',
  'platform-system',
  'platform-tenant-ops',
  'flux-system',
  'cert-manager',
  'traefik',
  'longhorn-system',
  'mail',
  'dex',
  'oauth2-proxy',
  // Cluster-infrastructure namespaces — these pods are platform-managed
  // by their respective operators (Calico CNI, kube-system control plane,
  // CloudNativePG, kube-prometheus). Treat as system for drain previews.
  'kube-system',
  'kube-public',
  'kube-node-lease',
  'calico-system',
  'calico-apiserver',
  'tigera-operator',
  'cnpg-system',
  'monitoring',
] as const);

export const NODE_ROLE_LABEL = 'insula.host/node-role';
export const HOST_TENANT_WORKLOADS_LABEL = 'insula.host/host-tenant-workloads';
export const SERVER_ONLY_TAINT_KEY = 'insula.host/server-only';
/**
 * Set by "Drain tenants": this node's tenants were moved off, so Delete may
 * run. Cleared when tenants are let back (Can host tenant workloads on, or
 * an uncordon). A drain never cordons a server — see drainNode.
 */
export const TENANTS_DRAINED_ANNOTATION = 'insula.host/tenants-drained';

/** This process's own pod (downward-API POD_NAME), or null outside a cluster. */
function apiPodIdentity(): { namespace: string; name: string } | null {
  const name = process.env.POD_NAME;
  return name ? { namespace: process.env.POD_NAMESPACE ?? 'platform', name } : null;
}
// M-NS-1: ingress-mode label. The ingress-nginx DaemonSet's
// nodeSelector excludes nodes carrying `ingress-mode=none`.
export const INGRESS_MODE_LABEL = 'insula.host/ingress-mode';

export async function listNodes(db: Database): Promise<ClusterNode[]> {
  return db.select().from(clusterNodes).orderBy(desc(clusterNodes.role), clusterNodes.name);
}

/**
 * Enrich the DB row list with live K8s state — `cordoned` and
 * `drained` aren't persisted (they change on operator action /
 * scheduler decisions, not the reconciler tick), so we read them
 * once per LIST and decorate. `drained` = cordoned AND no tenant
 * pods (excluding DaemonSets / system namespaces) AND no Longhorn
 * replicas remain on the node.
 *
 * Best-effort: a K8s API hiccup yields cordoned/drained=false rather
 * than failing the whole call. The page falls back to "not cordoned"
 * which is safe — operators just lose the visual cue temporarily.
 */
export async function listNodesEnriched(
  db: Database,
  k8s: K8sClients | null,
): Promise<Array<ClusterNode & {
  cordoned: boolean; drained: boolean; existsInKubernetes: boolean; tenantHosting: NodeTenantHosting;
}>> {
  const rows = await listNodes(db);
  // No K8s tenant → we can't tell orphan from healthy, so don't lie.
  // `existsInKubernetes: true` preserves the previous UI (no orphan pill,
  // normal Drain/Delete). Orphan detection requires a live cluster read.
  if (!k8s) {
    return rows.map((r) => ({
      ...r, cordoned: false, drained: false, existsInKubernetes: true, tenantHosting: tenantHostingOf(r),
    }));
  }

  // Each call is wrapped in a try/catch — either may be missing in tests
  // (a mock that only stubs a subset) or fail in production. We tolerate
  // both and fall back to empty data; the tags just won't render but the
  // LIST itself succeeds.
  type NodesResp = { items?: Array<{ metadata?: { name?: string; annotations?: Record<string, string> }; spec?: { unschedulable?: boolean } }> };
  type PodsResp = { items?: Array<{ metadata?: { namespace?: string; ownerReferences?: Array<{ kind?: string }> }; spec?: { nodeName?: string }; status?: { phase?: string } }> };
  const safeCall = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await fn(); } catch { return fallback; }
  };
  const [nodesResp, podsResp] = await Promise.all([
    safeCall<NodesResp>(() => k8s.core.listNode() as Promise<NodesResp>, { items: [] }),
    safeCall<PodsResp>(() => k8s.core.listPodForAllNamespaces({}) as Promise<PodsResp>, { items: [] }),
  ]);

  const cordonedByName = new Map<string, boolean>();
  const tenantsDrainedByName = new Map<string, boolean>();
  // Track which DB-known nodes the live cluster confirmed. If the
  // listNode() call itself failed (safeCall fell back to empty items),
  // we treat every DB row as still-in-k8s — otherwise a transient API
  // hiccup would flip the whole fleet to "orphaned" in the UI.
  const k8sListSucceeded = (nodesResp.items?.length ?? 0) > 0;
  const observedNodeNames = new Set<string>();
  for (const n of nodesResp.items ?? []) {
    if (n.metadata?.name) {
      cordonedByName.set(n.metadata.name, n.spec?.unschedulable === true);
      tenantsDrainedByName.set(n.metadata.name, Boolean(n.metadata.annotations?.[TENANTS_DRAINED_ANNOTATION]));
      observedNodeNames.add(n.metadata.name);
    }
  }

  // Count tenant pods per node (skip system NS, DaemonSets, mirror pods,
  // and terminal-phase pods).
  const tenantPodsByNode = new Map<string, number>();
  for (const p of podsResp.items ?? []) {
    const phase = p.status?.phase;
    if (phase === 'Succeeded' || phase === 'Failed') continue;
    const ns = p.metadata?.namespace ?? '';
    if (isSystemNamespace(ns)) continue;
    const ownerKind = p.metadata?.ownerReferences?.[0]?.kind;
    if (ownerKind === 'DaemonSet' || ownerKind === 'Node') continue;
    const node = p.spec?.nodeName;
    if (!node) continue;
    tenantPodsByNode.set(node, (tenantPodsByNode.get(node) ?? 0) + 1);
  }

  return rows.map((r) => {
    const cordoned = cordonedByName.get(r.name) === true;
    // Drained = its TENANTS are gone. A server keeps its system pods (and
    // their volumes) until Delete moves them, so replicas no longer count.
    const drained = (cordoned || tenantsDrainedByName.get(r.name) === true)
      && (tenantPodsByNode.get(r.name) ?? 0) === 0;
    // Orphan = DB row whose name didn't appear in `listNode()`. We
    // only mark orphans when the cluster list actually returned data;
    // a failed/empty listNode() leaves every row as `true` so a
    // transient API blip doesn't trigger a bulk-orphan UI flip.
    const existsInKubernetes = !k8sListSucceeded || observedNodeNames.has(r.name);
    return { ...r, cordoned, drained, existsInKubernetes, tenantHosting: tenantHostingOf(r) };
  });
}

export async function getNode(db: Database, name: string): Promise<ClusterNode | null> {
  const [row] = await db.select().from(clusterNodes).where(eq(clusterNodes.name, name)).limit(1);
  return row ?? null;
}

export interface ObservedNode {
  name: string;
  role: NodeRole;
  canHostTenantWorkloads: boolean;
  ingressMode: NodeIngressMode;
  publicIp: string | null;
  /** Global IPv6 ExternalIP. Null on single-stack and on ULA-only hosts. */
  publicIpv6: string | null;
  kubeletVersion: string | null;
  k3sVersion: string | null;
  cpuMillicores: number | null;
  memoryBytes: number | null;
  storageBytes: number | null;
  statusConditions: Array<{ type: string; status: string; reason?: string; message?: string }>;
  labels: Record<string, string>;
  taints: Array<{ key: string; value?: string; effect: string }>;
  // Live usage — filled by the reconciler after projection.
  scheduledPods: number | null;
  cpuRequestsMillicores: number | null;
  memoryRequestsBytes: number | null;
}

/**
 * Upsert an observation from the k8s-sync reconciler. The k8s label is
 * authoritative for role + canHostTenantWorkloads — if an operator
 * `kubectl label`s a node by hand, the next sync tick reflects that
 * into the DB. The reconciler never writes labels on its own; PATCH
 * /api/v1/admin/nodes/:name does, via service.updateNode below.
 */
export async function upsertNodeFromK8s(db: Database, observed: ObservedNode): Promise<void> {
  // Refuse phantom rows: k8s should always return a name, but the
  // defensive '<unknown>' fallback in projectNode would have inserted
  // a row with that literal primary key on malformed input.
  if (!observed.name || observed.name === '<unknown>') {
    console.warn('[node-sync] refusing to upsert nameless node');
    return;
  }
  // INSERT timestamps come from Drizzle's defaultNow() (DB clock);
  // UPDATE uses NOW() — both are DB-side so there's no process-vs-DB
  // skew between paths.
  await db.insert(clusterNodes).values({
    name: observed.name,
    role: observed.role,
    canHostTenantWorkloads: observed.canHostTenantWorkloads,
    ingressMode: observed.ingressMode,
    publicIp: observed.publicIp,
    publicIpv6: observed.publicIpv6,
    kubeletVersion: observed.kubeletVersion,
    k3sVersion: observed.k3sVersion,
    cpuMillicores: observed.cpuMillicores,
    memoryBytes: observed.memoryBytes,
    storageBytes: observed.storageBytes,
    statusConditions: observed.statusConditions,
    labels: observed.labels,
    taints: observed.taints,
    scheduledPods: observed.scheduledPods,
    cpuRequestsMillicores: observed.cpuRequestsMillicores,
    memoryRequestsBytes: observed.memoryRequestsBytes,
    // lastSeenAt + updatedAt default to NOW() via defaultNow() on the
    // schema; omitting them here keeps every timestamp DB-side.
    // displayName is operator-managed only (not derived from k8s) so
    // it's intentionally absent here — first INSERT leaves it null,
    // and the UPDATE branch below preserves whatever the operator set.
  }).onConflictDoUpdate({
    target: clusterNodes.name,
    set: {
      role: observed.role,
      canHostTenantWorkloads: observed.canHostTenantWorkloads,
      ingressMode: observed.ingressMode,
      publicIp: observed.publicIp,
      publicIpv6: observed.publicIpv6,
      kubeletVersion: observed.kubeletVersion,
      k3sVersion: observed.k3sVersion,
      cpuMillicores: observed.cpuMillicores,
      memoryBytes: observed.memoryBytes,
      storageBytes: observed.storageBytes,
      statusConditions: observed.statusConditions,
      labels: observed.labels,
      taints: observed.taints,
      scheduledPods: observed.scheduledPods,
      cpuRequestsMillicores: observed.cpuRequestsMillicores,
      memoryRequestsBytes: observed.memoryRequestsBytes,
      lastSeenAt: sql`NOW()`,
      updatedAt: sql`NOW()`,
    },
  });
}

/**
 * Return the list of system pods currently scheduled on `nodeName`.
 * Used by updateNode to refuse a server→worker demotion that would
 * evict anything in SYSTEM_NAMESPACES.
 */
export async function listSystemPodsOnNode(k8s: K8sClients, nodeName: string): Promise<string[]> {
  const fieldSelector = `spec.nodeName=${nodeName},status.phase!=Succeeded,status.phase!=Failed`;
  const blockers: string[] = [];
  for (const ns of SYSTEM_NAMESPACES) {
    try {
      const res = await k8s.core.listNamespacedPod({ namespace: ns, fieldSelector });
      for (const pod of res.items) {
        blockers.push(`${ns}/${pod.metadata?.name ?? '<unknown>'}`);
      }
    } catch (err) {
      // Namespace missing in this cluster (e.g. dex in production) is
      // fine — keep scanning. Any other error bubbles so the PATCH
      // fails loud rather than silently allowing a risky demotion.
      const status = (err as { code?: number }).code ?? (err as { statusCode?: number }).statusCode;
      if (status !== 404) throw err;
    }
  }
  return blockers;
}

type NodeTaint = { key: string; value?: string; effect: string };

/** The node's hosting labels and taints, live; the stored row when the read fails. */
async function liveHostingFacts(
  k8s: K8sClients,
  name: string,
  stored: ClusterNode,
): Promise<{ canHostTenantWorkloads: boolean; labels: Record<string, string>; taints: NodeTaint[] }> {
  try {
    const observed = projectNode((await k8s.core.readNode({ name })) as Parameters<typeof projectNode>[0]);
    return { canHostTenantWorkloads: observed.canHostTenantWorkloads, labels: observed.labels, taints: observed.taints };
  } catch {
    return {
      canHostTenantWorkloads: stored.canHostTenantWorkloads,
      labels: (stored.labels ?? {}) as Record<string, string>,
      taints: Array.isArray(stored.taints) ? (stored.taints as NodeTaint[]) : [],
    };
  }
}

/**
 * k8s-first update. The previous version issued two separate
 * `patchNode` calls (labels, then taints), which could leave k8s in
 * a half-applied state if the second failed. This version combines
 * labels + taints into a single strategic-merge patch, so the whole
 * update lands atomically from the k8s API's perspective.
 *
 * After the patch, DB state is refreshed from k8s via the sync
 * projection (instead of trusting the existing DB row, which would
 * still show the pre-patch role until the next 60 s reconciler tick).
 */
export async function updateNode(
  db: Database,
  k8s: K8sClients,
  name: string,
  patch: UpdateClusterNodeInput,
  actor?: { userId: string; role: string },
): Promise<ClusterNode> {
  const existing = await getNode(db, name);
  if (!existing) {
    throw new ApiError('NODE_NOT_FOUND', `Node '${name}' not found`, 404, { node_name: name });
  }

  const targetRole: NodeRole = patch.role ?? existing.role;
  const targetIngressMode: NodeIngressMode = patch.ingressMode ?? existing.ingressMode;
  // Tenant hosting (tenant-hosting.ts): `tenantHosting` sets both labels; the
  // bare boolean (a drain, an older panel) flips only host-tenant-workloads
  // and leaves a pinned-only node's label for when tenants are let back.
  // Labels, taints and hosting from the node itself when it can be read: the
  // row mirrors it up to a sync tick late, and this patch rebuilds all three
  // from what it starts with — a save just after a change would undo it.
  const current = await liveHostingFacts(k8s, name, existing);
  const observedLabels = current.labels;
  const existingHosting = tenantHostingOf(current);
  const targetCanHost = patch.tenantHosting !== undefined
    ? patch.tenantHosting !== 'none'
    : patch.canHostTenantWorkloads ?? current.canHostTenantWorkloads;
  const targetPinnedLabel = patch.tenantHosting !== undefined
    ? patch.tenantHosting === 'pinned'
    : observedLabels[TENANT_PLACEMENT_LABEL] === TENANT_PLACEMENT_PINNED;
  const targetHosting = tenantHostingOf({
    canHostTenantWorkloads: targetCanHost,
    labels: targetPinnedLabel ? { [TENANT_PLACEMENT_LABEL]: TENANT_PLACEMENT_PINNED } : {},
  });
  if (targetHosting === 'pinned' && existingHosting !== 'pinned') {
    const haTenants = await haTenantsPinnedTo(db, name);
    if (haTenants.length > 0) {
      throw new ApiError(
        'NODE_PINNED_TENANTS_ONLY',
        `'${name}' cannot take pinned tenants only while HA-tier tenants are pinned to it: `
          + `${haTenants.slice(0, 10).join(', ')}${haTenants.length > 10 ? ` and ${haTenants.length - 10} more` : ''}. `
          + 'An HA-tier tenant is not held to one node and would leave it. Move them, or switch them to the '
          + 'Local tier, first — nothing was changed.',
        409,
        { node_name: name, tenants: haTenants.slice(0, 50) },
      );
    }
    // HA-tier copies leave a pinned-only server: enough others must be left
    // to hold them, one copy each — ready in Longhorn, by their live labels.
    const left = await haCopyServersBesides(db, k8s, name);
    if (left !== null && left.length < HA_COPY_COUNT) {
      throw new ApiError(
        'NODE_PINNED_TENANTS_ONLY',
        `'${name}' cannot take pinned tenants only: HA-tier tenants keep their ${HA_COPY_COUNT} data copies on servers that `
          + `take all tenants, one copy per server, and ${left.length === 0 ? 'no other such server is' : `only ${left.join(', ')} is`} `
          + 'ready in Longhorn. Add a server that takes all tenants, or bring one back, first — nothing was changed.',
        409,
        { node_name: name, servers_left: left },
      );
    }
  }

  // Safety check: block server→worker demotion if system pods would be
  // evicted. `force: true` bypasses (admin accepts responsibility).
  if (existing.role === 'server' && targetRole === 'worker' && !patch.force) {
    const blockers = await listSystemPodsOnNode(k8s, name);
    if (blockers.length > 0) {
      throw new ApiError(
        'NODE_DEMOTION_BLOCKED',
        `Demoting '${name}' to worker would evict ${blockers.length} system pod(s). ` +
        `Drain the node first, or pass force=true to override.`,
        409,
        { blockers: blockers.slice(0, 20) },
      );
    }
  }

  // force=true bypassed the safety check — record the decision in the
  // audit log before touching k8s, so even a subsequent failure is
  // attributable. Non-fatal if the audit write itself fails (would
  // mask the real action), so wrap and swallow.
  if (patch.force && existing.role === 'server' && targetRole === 'worker') {
    try {
      const { auditLogs } = await import('../../db/schema.js');
      await db.insert(auditLogs).values({
        id: crypto.randomUUID(),
        actorId: actor?.userId ?? 'system',
        actorType: 'user',
        actionType: 'node.force_demote',
        resourceType: 'cluster_node',
        resourceId: name,
        changes: {
          from_role: existing.role,
          to_role: targetRole,
          actor_role: actor?.role ?? 'unknown',
          force: true,
        },
      });
    } catch (err) {
      console.error('[nodes] force-demote audit write failed (continuing):', (err as Error).message);
    }
  }

  // Build the labels object we want on the node. Merge with observed
  // labels so operator-set labels (kubernetes.io/*, custom team tags)
  // aren't wiped. Drizzle returns JSONB as already-parsed objects.
  const nextLabels: Record<string, string | null> = {
    ...observedLabels,
    [NODE_ROLE_LABEL]: targetRole,
    [HOST_TENANT_WORKLOADS_LABEL]: String(targetCanHost),
    // null removes it (strategic merge).
    [TENANT_PLACEMENT_LABEL]: targetPinnedLabel ? TENANT_PLACEMENT_PINNED : null,
    [INGRESS_MODE_LABEL]: targetIngressMode,
  };

  // Compose labels + taints in a single strategic-merge patch to
  // avoid the old "labels succeeded, taints failed" orphan state.
  // We always patch when any k8s-projected field changes (role,
  // tenant hosting, or ingressMode), since each maps to a label.
  const k8sFieldsChanged =
    patch.role !== undefined
    || patch.canHostTenantWorkloads !== undefined
    || patch.tenantHosting !== undefined
    || patch.ingressMode !== undefined;
  // Letting tenants back (tenant hosting on again, or an uncordon) ends
  // a "Drain tenants": the node is no longer ready to delete.
  // Only a real change counts: the edit form re-sends the setting on every save.
  const tenantsLetBack = (
    (patch.canHostTenantWorkloads !== undefined || patch.tenantHosting !== undefined)
    && targetCanHost && !current.canHostTenantWorkloads
  ) || patch.cordoned === false;
  const annotationPatch = tenantsLetBack ? { annotations: { [TENANTS_DRAINED_ANNOTATION]: null } } : {};
  if (k8sFieldsChanged) {
    const existingTaints = current.taints;
    const withoutOurs = existingTaints.filter((t) => t.key !== SERVER_ONLY_TAINT_KEY && t.key !== PINNED_ONLY_TAINT_KEY);
    const shouldTaint = targetRole === 'server' && !targetCanHost;
    // The taint keeps tenants off and must not keep the platform off: refuse
    // while a node-bound system component would not come back here after a
    // reboot (system-pods.ts). Only when it is newly applied.
    if (shouldTaint && !existingTaints.some((t) => t.key === SERVER_ONLY_TAINT_KEY)) {
      await assertTaintSafeForSystem(k8s, name);
    }
    // Pinned-only: PreferNoSchedule only scores, so it never blocks a pod —
    // a tenant hard-pinned here, a DaemonSet, a system pod with nowhere else
    // to go all still schedule. Pods with a choice go elsewhere.
    const nextTaints = [
      ...withoutOurs,
      ...(shouldTaint ? [{ key: SERVER_ONLY_TAINT_KEY, value: 'true', effect: 'NoSchedule' }] : []),
      ...(targetHosting === 'pinned' ? [{ key: PINNED_ONLY_TAINT_KEY, value: 'true', effect: 'PreferNoSchedule' }] : []),
    ];

    // Single atomic patch. The library's auto-generated tenant picks
    // Content-Type = application/json-patch+json by default; pass a
    // STRATEGIC_MERGE_PATCH middleware override so our object-shaped
    // body is interpreted correctly. Merge `cordoned` into the same
    // patch when set so the operator's "cordon + flip canHost" intent
    // lands in one round-trip.
    const specPatch: Record<string, unknown> = { taints: nextTaints };
    if (patch.cordoned !== undefined) specPatch.unschedulable = patch.cordoned;
    await k8s.core.patchNode({
      name,
      body: {
        metadata: { labels: nextLabels, ...annotationPatch },
        spec: specPatch,
      },
    } as unknown as Parameters<typeof k8s.core.patchNode>[0],
      STRATEGIC_MERGE_PATCH);
  } else if (patch.cordoned !== undefined) {
    // No labels/taints touched but cordon flipped — still need to patch.
    await k8s.core.patchNode({
      name,
      body: { metadata: { ...annotationPatch }, spec: { unschedulable: patch.cordoned } },
    } as unknown as Parameters<typeof k8s.core.patchNode>[0],
      STRATEGIC_MERGE_PATCH);
  }

  // HA-tier copies follow the pinned-only label (ha-copy-fence.ts). Set now,
  // so no copy Longhorn builds in the next minute lands here; the placement
  // tick moves the copies already here, and sets the tag if this fails.
  const wasPinnedLabel = observedLabels[TENANT_PLACEMENT_LABEL] === TENANT_PLACEMENT_PINNED;
  if (k8sFieldsChanged && targetPinnedLabel !== wasPinnedLabel) {
    await syncNodeHaTag(k8s, name, targetPinnedLabel).catch((err: unknown) => {
      console.warn(`[nodes] HA copy tag on Longhorn node ${name} not set; the placement tick sets it:`, (err as Error).message);
    });
  }

  // displayName + notes are platform-only (no k8s equivalent) — write
  // directly to the DB. Empty string is treated as null so the UI's
  // "clear alias" UX (a textbox cleared to empty) round-trips correctly.
  if (patch.displayName !== undefined || patch.notes !== undefined) {
    const dbPatch: Record<string, unknown> = { updatedAt: sql`NOW()` };
    if (patch.displayName !== undefined) {
      dbPatch.displayName = patch.displayName === '' ? null : patch.displayName;
    }
    if (patch.notes !== undefined) {
      dbPatch.notes = patch.notes;
    }
    await db.update(clusterNodes)
      .set(dbPatch)
      .where(eq(clusterNodes.name, name));
    // The alias is what every surface shows — make the next read see it.
    if (patch.displayName !== undefined) invalidateNodeLabels();
  }

  // Re-read the node from k8s and upsert the DB so the response
  // reflects the labels we just wrote, not the stale pre-patch row.
  // The reconciler will repeat this work on its next tick — harmless
  // redundancy, much better UX than "saved but still shows old role
  // for 60 s."
  try {
    const liveRes = await k8s.core.readNode({ name });
    const observed = projectNode(liveRes as Parameters<typeof projectNode>[0]);
    await upsertNodeFromK8s(db, observed);
  } catch (err) {
    // Refresh is best-effort; if it fails the reconciler catches up
    // within 60 s. Don't mask a successful patch with a refresh error.
    console.warn('[nodes] post-patch refresh failed:', (err as Error).message);
  }

  const updated = await getNode(db, name);
  if (!updated) {
    throw new ApiError('NODE_NOT_FOUND', `Node '${name}' disappeared after patch`, 500, { node_name: name });
  }
  return updated;
}

// ─── Phase C: drain + delete ─────────────────────────────────────────

interface PodLite {
  readonly namespace: string;
  readonly name: string;
  readonly nodeName: string | undefined;
  readonly ownerKind: string | undefined;
  readonly tenantId: string | null;
  readonly hasNodeAffinityToThisNode: boolean;
}

/** Pod refs we never evict during a drain — same shape kubectl uses. */
function isUnevictable(pod: PodLite, thisNode: string): { skip: boolean; reason: string } {
  if (pod.nodeName !== thisNode) return { skip: true, reason: 'not on this node' };
  // Mirror pods (k8s static pod sentinels): owner kind 'Node' or annotation kubernetes.io/config.mirror
  if (pod.ownerKind === 'Node') return { skip: true, reason: 'mirror pod (static)' };
  // DaemonSet pods: never evicted by `kubectl drain` (recreated immediately)
  if (pod.ownerKind === 'DaemonSet') return { skip: true, reason: 'DaemonSet pod' };
  return { skip: false, reason: '' };
}

interface NodeAffinityTerm {
  matchExpressions?: Array<{ key?: string; operator?: string; values?: string[] }>;
  matchFields?: Array<{ key?: string; operator?: string; values?: string[] }>;
}
interface AffinityLite {
  nodeAffinity?: {
    requiredDuringSchedulingIgnoredDuringExecution?: { nodeSelectorTerms?: NodeAffinityTerm[] };
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

// stripHostnamePin returns the affinity as it should be; sent as a merge
// patch, it goes through this (shared/merge-patch.ts).
export { toMergePatch };

/**
 * Remove ONLY the `kubernetes.io/hostname In [nodeName]` requirement from an
 * affinity block, leaving everything else intact. Returns the new affinity, or
 * null when nothing recognisable was pinned to this node.
 *
 * Why this is surgical rather than `affinity: null`: a drain must un-pin the
 * node, not discard the operator's other scheduling rules. Anti-affinity,
 * preferred terms, topology constraints and unrelated required terms all live
 * under the same key, and nulling it would silently delete them — turning a
 * routine drain into a scheduling change nobody asked for.
 *
 * Exported for testing: the whole point is that it removes exactly one term.
 */
export function stripHostnamePin(
  affinity: AffinityLite | undefined,
  nodeName: string,
): { changed: boolean; affinity: AffinityLite | null } {
  const na = affinity?.nodeAffinity;
  const required = na?.requiredDuringSchedulingIgnoredDuringExecution;
  const terms = required?.nodeSelectorTerms;
  if (!affinity || !na || !required || !Array.isArray(terms) || terms.length === 0) {
    return { changed: false, affinity: affinity ?? null };
  }

  const isHostnamePin = (e: { key?: string; operator?: string; values?: string[] }): boolean =>
    e.key === 'kubernetes.io/hostname'
    && e.operator === 'In'
    && Array.isArray(e.values)
    && e.values.length === 1
    && e.values[0] === nodeName;

  let changed = false;
  const keptTerms: NodeAffinityTerm[] = [];
  for (const term of terms) {
    const exprs = term.matchExpressions ?? [];
    const kept = exprs.filter((e) => !isHostnamePin(e));
    if (kept.length !== exprs.length) changed = true;
    // A term with neither matchExpressions nor matchFields left matches
    // EVERYTHING — keeping it would widen scheduling rather than narrow it, so
    // drop the term entirely once its only requirement was the hostname pin.
    const hasFields = Array.isArray(term.matchFields) && term.matchFields.length > 0;
    if (kept.length === 0 && !hasFields) continue;
    // Rebuild explicitly. A conditional SPREAD cannot delete: `{ ...term }`
    // carries the ORIGINAL matchExpressions, so a term that also has
    // matchFields would keep the very hostname pin we just stripped. Caught by
    // the matchFields test, which is the only case where the term survives with
    // an empty kept list.
    const nextTerm: NodeAffinityTerm = { ...term };
    if (kept.length > 0) nextTerm.matchExpressions = kept;
    else delete nextTerm.matchExpressions;
    keptTerms.push(nextTerm);
  }
  if (!changed) return { changed: false, affinity };

  const nextNodeAffinity: Record<string, unknown> = { ...na };
  if (keptTerms.length === 0) {
    // No required terms left. Drop the key rather than leaving an empty
    // nodeSelectorTerms array, which the apiserver rejects.
    delete nextNodeAffinity.requiredDuringSchedulingIgnoredDuringExecution;
  } else {
    nextNodeAffinity.requiredDuringSchedulingIgnoredDuringExecution = { nodeSelectorTerms: keptTerms };
  }

  const nextAffinity: Record<string, unknown> = { ...affinity };
  if (Object.keys(nextNodeAffinity).length === 0) {
    delete nextAffinity.nodeAffinity;
  } else {
    nextAffinity.nodeAffinity = nextNodeAffinity;
  }
  return {
    changed: true,
    affinity: Object.keys(nextAffinity).length === 0 ? null : (nextAffinity as AffinityLite),
  };
}

/**
 * Check whether a Pod template (or live Pod) is pinned to one specific
 * node via nodeSelector or nodeAffinity. We accept both forms because:
 *   - The platform's k8s-deployer sets `nodeSelector: kubernetes.io/hostname=<name>`
 *     when a tenant deployment has `tenants.nodeName` populated.
 *   - Operators may also use nodeAffinity for more complex pinning.
 * Returns the pin kind so the UI can label rows accurately.
 */
function detectNodePin(
  spec: { nodeSelector?: Record<string, string>; affinity?: unknown } | undefined,
  nodeName: string,
): 'nodeSelector' | 'nodeAffinity' | null {
  if (spec?.nodeSelector?.['kubernetes.io/hostname'] === nodeName) {
    return 'nodeSelector';
  }
  const affinity = (spec as { affinity?: { nodeAffinity?: unknown } } | undefined)?.affinity;
  const nodeAffinity = affinity?.nodeAffinity as
    | { requiredDuringSchedulingIgnoredDuringExecution?: {
        nodeSelectorTerms?: Array<{ matchExpressions?: Array<{ key?: string; operator?: string; values?: string[] }> }>;
      }; }
    | undefined;
  const terms = nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [];
  for (const term of terms) {
    for (const expr of term.matchExpressions ?? []) {
      if (expr.key === 'kubernetes.io/hostname'
        && expr.operator === 'In'
        && Array.isArray(expr.values)
        && expr.values.length === 1
        && expr.values[0] === nodeName) {
        return 'nodeAffinity';
      }
    }
  }
  return null;
}

interface RawPod {
  metadata?: {
    namespace?: string;
    name?: string;
    labels?: Record<string, string>;
    ownerReferences?: Array<{ kind?: string; name?: string }>;
    annotations?: Record<string, string>;
  };
  spec?: {
    nodeName?: string;
    nodeSelector?: Record<string, string>;
    affinity?: unknown;
  };
  status?: {
    phase?: string;
  };
}

/**
 * Build the impact preview the UI shows before the operator confirms a
 * drain. Three primary kinds of resources are surfaced:
 *
 *  1. nonSystemPods   — live Pods on this node that will be evicted
 *  2. pinnedTenants   — tenant tenants with pinned workloads OR PVCs on
 *                       this node, aggregated by tenant (the unit of
 *                       re-pinning per the lifecycle architecture)
 *  3. longhornReplicas — every Longhorn replica record on this node,
 *                       used for platform last-replica risk surfacing
 *
 * `db` is required for the tenant lookup; pass app.db.
 */
export async function buildDrainImpact(
  k8s: K8sClients,
  db: Database,
  name: string,
): Promise<{
  nodeName: string;
  alreadyCordoned: boolean;
  systemPods: Array<{ namespace: string; name: string; reason: string }>;
  nonSystemPods: Array<{
    namespace: string; name: string;
    tenantId: string | null; tenantName: string | null;
    pinnedToThisNode: boolean;
    workloadKind: string | null; workloadName: string | null;
  }>;
  pinnedTenants: Array<{
    tenantId: string;
    tenantName: string;
    namespace: string;
    storageTier: 'local' | 'ha';
    currentNodeName: string | null;
    workloads: Array<{
      kind: 'Deployment' | 'StatefulSet';
      name: string;
      replicas: number;
      pinKind: 'nodeSelector' | 'nodeAffinity';
    }>;
    pvcs: Array<{
      pvcName: string;
      volumeName: string;
      sizeBytes: number;
      replicaCount: number;
      isLastReplica: boolean;
      detached: boolean;
      currentNodeSelector: string[];
    }>;
  }>;
  longhornReplicas: Array<{
    volumeName: string;
    replicaName: string;
    isLastReplica: boolean;
    postgresInstance: PostgresInstance | null;
    movedByRepin: boolean;
    /** Its PV is Bound to the claim it names; false = a leftover nothing uses. */
    inUse: boolean;
    /** Mounted right now; false = nothing mounts it. */
    attached: boolean;
    namespace: string | null;
    pvcName: string | null;
    tenantId: string | null;
    tenantName: string | null;
    ownerLabel: string;
  }>;
  /** False when a Longhorn or CNPG read failed — the storage lists may be incomplete. */
  storageFactsComplete: boolean;
  /** This node's part in mail (runs here / failover target), or null — see mail-role.ts. */
  mailRole: MailRoleOnNode | null;
  /** A drain moved this node's tenants off (or it is cordoned) — Delete may run. */
  tenantsDrained: boolean;
  /** New tenants cannot land here: the server-only taint, or a cordon. */
  blocksNewTenants: boolean;
}> {
  // 1) Cordon state
  let alreadyCordoned = false;
  let tenantsDrainedMark = false;
  let serverOnlyTaint = false;
  try {
    const node = await k8s.core.readNode({ name }) as {
      metadata?: { annotations?: Record<string, string> };
      spec?: { unschedulable?: boolean; taints?: Array<{ key?: string; effect?: string }> };
    };
    alreadyCordoned = node.spec?.unschedulable === true;
    tenantsDrainedMark = Boolean(node.metadata?.annotations?.[TENANTS_DRAINED_ANNOTATION]);
    serverOnlyTaint = (node.spec?.taints ?? []).some((t) => t.key === SERVER_ONLY_TAINT_KEY && t.effect === 'NoSchedule');
  } catch (err) {
    if ((err as { code?: number }).code === 404) {
      throw new ApiError('NODE_NOT_FOUND', `Node '${name}' not found in Kubernetes`, 404, { node_name: name });
    }
    throw err;
  }

  // 2) Cluster-wide tenant lookup table (namespace → {id, name, tier, pin}).
  //    Single SELECT covers every tenant; cheaper than per-namespace queries.
  //    storageTier and nodeName are needed by the pinnedTenants
  //    aggregation to render the per-tenant expand view + show the
  //    operator the current pin (so they know what they're changing).
  const { tenants: tenantsTbl } = await import('../../db/schema.js');
  const tenantRows = await db.select({
    id: tenantsTbl.id,
    name: tenantsTbl.name,
    ns: tenantsTbl.kubernetesNamespace,
    tier: tenantsTbl.storageTier,
    pin: tenantsTbl.nodeName,
  }).from(tenantsTbl);
  type TenantLite = {
    id: string;
    name: string;
    tier: 'local' | 'ha';
    pin: string | null;
  };
  const tenantByNs = new Map<string, TenantLite>();
  for (const c of tenantRows) {
    if (c.ns) {
      tenantByNs.set(c.ns, {
        id: c.id,
        name: c.name,
        tier: (c.tier as 'local' | 'ha') ?? 'local',
        pin: c.pin ?? null,
      });
    }
  }

  // 3) Pods on this node (excluding terminal phase)
  const pods = await k8s.core.listPodForAllNamespaces({
    fieldSelector: `spec.nodeName=${name}`,
  });
  const systemPods: Array<{ namespace: string; name: string; reason: string }> = [];
  const nonSystemPods: Array<{
    namespace: string; name: string;
    tenantId: string | null; tenantName: string | null;
    pinnedToThisNode: boolean;
    workloadKind: string | null; workloadName: string | null;
  }> = [];

  for (const raw of pods.items as RawPod[]) {
    const ns = raw.metadata?.namespace ?? '';
    const podName = raw.metadata?.name ?? '';
    const phase = raw.status?.phase;
    if (phase === 'Succeeded' || phase === 'Failed') continue;

    const ownerKind = raw.metadata?.ownerReferences?.[0]?.kind;
    const isMirror = raw.metadata?.annotations?.['kubernetes.io/config.mirror'] !== undefined;
    const lite: PodLite = {
      namespace: ns,
      name: podName,
      nodeName: raw.spec?.nodeName,
      ownerKind: isMirror ? 'Node' : ownerKind,
      tenantId: raw.metadata?.labels?.['insula.host/tenant-id'] ?? null,
      hasNodeAffinityToThisNode: detectNodePin(raw.spec, name) !== null,
    };
    const verdict = isUnevictable(lite, name);
    if (verdict.skip || isSystemNamespace(ns)) {
      systemPods.push({
        namespace: ns,
        name: podName,
        reason: verdict.reason || 'system namespace',
      });
      continue;
    }
    const tenantLookup = tenantByNs.get(ns);
    const ownerRef = raw.metadata?.ownerReferences?.[0];
    nonSystemPods.push({
      namespace: ns,
      name: podName,
      tenantId: lite.tenantId ?? tenantLookup?.id ?? null,
      tenantName: tenantLookup?.name ?? null,
      pinnedToThisNode: lite.hasNodeAffinityToThisNode,
      workloadKind: ownerRef?.kind ?? null,
      workloadName: ownerRef?.name ?? null,
    });
  }

  // 4) Pinned workloads (Deployments + StatefulSets) — even when they
  //    have replicas=0 or pods stuck Pending, the Deployment's pin is
  //    what the operator wants to re-target. Fetched cluster-wide,
  //    filtered to those with kubernetes.io/hostname=<this node>.
  const pinnedWorkloads: Array<{
    namespace: string; kind: 'Deployment' | 'StatefulSet'; name: string;
    tenantId: string | null; tenantName: string | null;
    replicas: number;
    pinKind: 'nodeSelector' | 'nodeAffinity';
  }> = [];
  interface LiteWorkload {
    metadata?: { name?: string; namespace?: string };
    spec?: {
      replicas?: number;
      template?: { spec?: { nodeSelector?: Record<string, string>; affinity?: unknown } };
    };
  }
  try {
    const [deps, sts] = await Promise.all([
      k8s.apps.listDeploymentForAllNamespaces({}) as Promise<{ items?: LiteWorkload[] }>,
      k8s.apps.listStatefulSetForAllNamespaces({}) as Promise<{ items?: LiteWorkload[] }>,
    ]);
    const enumerate = (items: LiteWorkload[] | undefined, kind: 'Deployment' | 'StatefulSet') => {
      for (const w of items ?? []) {
        const ns = w.metadata?.namespace ?? '';
        if (isSystemNamespace(ns)) continue;
        const pin = detectNodePin(w.spec?.template?.spec, name);
        if (!pin) continue;
        const c = tenantByNs.get(ns);
        pinnedWorkloads.push({
          namespace: ns,
          kind,
          name: w.metadata?.name ?? '',
          tenantId: c?.id ?? null,
          tenantName: c?.name ?? null,
          replicas: w.spec?.replicas ?? 0,
          pinKind: pin,
        });
      }
    };
    enumerate(deps.items, 'Deployment');
    enumerate(sts.items, 'StatefulSet');
  } catch (err) {
    console.warn('[nodes] pinned workload enumeration failed:', (err as Error).message);
  }

  // Storage reads that fail (other than "Longhorn is not installed") leave
  // the lists below incomplete; deleteNode refuses on that.
  let storageFactsComplete = true;

  // 5) Longhorn replicas — refuse to drain when this is the LAST healthy
  //    replica for any volume. The custom resource list is best-effort:
  //    if the CRD is absent (cluster without Longhorn) we just skip it.
  //    Each entry is enriched with PVC namespace + name and resolved
  //    owner (tenant name or "Platform System") so the UI's last-replica
  //    risk panel can label volumes for the operator.
  //
  //    `isLastReplica` stays the Longhorn fact. `postgresInstance` is set on a
  //    last replica that is a Postgres instance's volume, with the instances
  //    that hold its data off this node (postgres-cover.ts). The drain refuses
  //    only on a last replica nothing covers; deleteNode refuses on any
  //    instance volume whose only copy is here.
  const longhornReplicas: Array<{
    volumeName: string;
    replicaName: string;
    isLastReplica: boolean;
    postgresInstance: PostgresInstance | null;
    movedByRepin: boolean;
    /** Its PV is Bound to the claim it names; false = a leftover nothing uses. */
    inUse: boolean;
    /** Mounted right now; false = nothing mounts it. */
    attached: boolean;
    namespace: string | null;
    pvcName: string | null;
    tenantId: string | null;
    tenantName: string | null;
    ownerLabel: string;
  }> = [];
  try {
    interface LhReplica {
      metadata?: { name?: string };
      spec?: { volumeName?: string; nodeID?: string; failedAt?: string };
      status?: { currentState?: string };
    }
    interface LhVolumeMeta {
      metadata?: { name?: string };
      status?: { state?: string; kubernetesStatus?: { pvcName?: string; namespace?: string; pvStatus?: string } };
    }
    // Fan out replicas + volumes lookup in parallel — both are cheap LISTs
    // against longhorn-system, and we need both to attribute owners.
    const [replicaResp, volumeResp] = await Promise.all([
      k8s.custom.listNamespacedCustomObject({
        group: 'longhorn.io', version: 'v1beta2',
        namespace: 'longhorn-system', plural: 'replicas',
      } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0]) as Promise<{ items?: LhReplica[] }>,
      k8s.custom.listNamespacedCustomObject({
        group: 'longhorn.io', version: 'v1beta2',
        namespace: 'longhorn-system', plural: 'volumes',
      } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0]) as Promise<{ items?: LhVolumeMeta[] }>,
    ]);

    // volume name → { namespace, pvcName, state, bound }
    const volumeMeta = new Map<string, { namespace: string; pvcName: string; state: string | undefined; bound: boolean }>();
    for (const v of volumeResp.items ?? []) {
      const volName = v.metadata?.name ?? '';
      if (!volName) continue;
      volumeMeta.set(volName, {
        namespace: v.status?.kubernetesStatus?.namespace ?? '',
        pvcName: v.status?.kubernetesStatus?.pvcName ?? '',
        state: v.status?.state,
        // A Released volume (Retain policy) keeps naming the claim it lost —
        // e.g. the volume of a CNPG instance that was scaled away.
        bound: (v.status?.kubernetesStatus?.pvStatus ?? 'Bound') === 'Bound',
      });
    }

    // Pre-aggregate the usable copies per volume so we can flag last-replica
    // risk — running replicas, or any unfailed one of a detached volume
    // (replica-copy.ts).
    const healthyByVolume = new Map<string, number>();
    const healthyNodesByVolume = new Map<string, Set<string>>();
    for (const r of replicaResp.items ?? []) {
      const vol = r.spec?.volumeName;
      if (!vol) continue;
      if (isUsableCopy(r, volumeMeta.get(vol)?.state)) {
        healthyByVolume.set(vol, (healthyByVolume.get(vol) ?? 0) + 1);
        const nodes = healthyNodesByVolume.get(vol) ?? new Set<string>();
        if (r.spec?.nodeID) nodes.add(r.spec.nodeID);
        healthyNodesByVolume.set(vol, nodes);
      }
    }
    for (const r of replicaResp.items ?? []) {
      if (r.spec?.nodeID !== name) continue;
      const vol = r.spec?.volumeName ?? '';
      const replicaName = r.metadata?.name ?? '';
      // Last = no usable copy anywhere, or the only one is on this node. A
      // failed leftover replica here next to a healthy copy elsewhere is not.
      const usableOn = healthyNodesByVolume.get(vol) ?? new Set<string>();
      const isLastReplica = usableOn.size === 0 || (usableOn.size === 1 && usableOn.has(name));
      const meta = volumeMeta.get(vol);
      const ns = meta?.namespace || null;
      const pvcName = meta?.pvcName || null;
      const tenant = ns ? tenantByNs.get(ns) : undefined;
      // "Platform System" covers everything not owned by a tenant tenant:
      // longhorn-system, platform (postgres), monitoring, mail, etc.
      const ownerLabel = tenant?.name ?? (ns ? `Platform System (${ns})` : 'Platform System');
      longhornReplicas.push({
        volumeName: vol,
        replicaName,
        isLastReplica,
        postgresInstance: null,
        // A tenant's live volume: the drain's re-pin moves it (unless the
        // tenant is kept here). A Released leftover is nobody's to move.
        movedByRepin: tenant !== undefined && meta?.bound !== false,
        inUse: meta?.bound !== false,
        attached: meta?.state === 'attached',
        namespace: ns,
        pvcName,
        tenantId: tenant?.id ?? null,
        tenantName: tenant?.name ?? null,
        ownerLabel,
      });
    }

    // Postgres instances among the last replicas — only read when there is
    // one. A failed read leaves them all unknown: the drain guard then holds.
    if (longhornReplicas.some((r) => r.isLastReplica && r.namespace && r.pvcName)) {
      const volumeByPvc = new Map<string, string>();
      for (const [volName, m] of volumeMeta) {
        if (m.namespace && m.pvcName && m.bound) volumeByPvc.set(`${m.namespace}/${m.pvcName}`, volName);
      }
      const healthyReplicaNodes = (ns: string, pvc: string): ReadonlySet<string> => {
        const volName = volumeByPvc.get(`${ns}/${pvc}`);
        return (volName ? healthyNodesByVolume.get(volName) : undefined) ?? new Set<string>();
      };
      const cnpg = await loadCnpgFacts(k8s, db).catch((err: unknown) => {
        console.warn('[nodes] CNPG instance lookup failed — last replicas stay blocking:', (err as Error).message);
        storageFactsComplete = false;
        return null;
      });
      if (cnpg) {
        for (const r of longhornReplicas) {
          if (!r.isLastReplica || !r.namespace || !r.pvcName) continue;
          // Only the volume still bound to the claim is the instance's.
          if (volumeMeta.get(r.volumeName)?.bound === false) continue;
          r.postgresInstance = postgresInstanceOnNode(
            { namespace: r.namespace, pvcName: r.pvcName }, name, cnpg, healthyReplicaNodes,
          );
        }
      }
    }
  } catch (err) {
    const status = (err as { code?: number }).code ?? (err as { statusCode?: number }).statusCode;
    if (status !== 404) {
      console.warn('[nodes] longhorn replicas list failed:', (err as Error).message);
      storageFactsComplete = false;
    }
  }

  // 6) Tenant PVCs with a replica on this node. We list Longhorn Volumes
  //    cluster-wide once and join with PV → PVC namespace to produce
  //    operator-friendly entries. Tenant = namespace IS in the tenants
  //    table (excluding platform / mail / etc).
  const tenantPvcs: Array<{
    namespace: string; pvcName: string; volumeName: string;
    tenantId: string | null; tenantName: string | null;
    sizeBytes: number; replicaCount: number;
    isLastReplica: boolean;
    detached: boolean;
    currentNodeSelector: string[];
  }> = [];
  try {
    interface LhVolume {
      metadata?: { name?: string };
      spec?: { size?: string; numberOfReplicas?: number; nodeSelector?: string[] };
      status?: { state?: string; kubernetesStatus?: { pvcName?: string; namespace?: string } };
    }
    const vols = await k8s.custom.listNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'volumes',
    } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0]) as { items?: LhVolume[] };

    // Two indexes by volume:
    //   replicaNodes        → every replica record (any state) — used to
    //                         decide whether the volume has ANY presence
    //                         on the draining node (a stopped replica
    //                         still needs the operator's attention; it's
    //                         the case where re-pinning is most urgent).
    //   healthyReplicaNodes → usable copies only (running, or unfailed
    //                         on a detached volume — replica-copy.ts) —
    //                         used for the operator-facing "replicas"
    //                         count and the isLastReplica classification.
    // Symmetric with the platform-replica loop above (which enumerates
    // all replica records on this node, healthy or not). Without this,
    // a tenant volume whose single replica is currently `stopped` on
    // the draining node was filtered out of tenantPvcs entirely — so
    // the modal hid the per-row "Re-pin to" dropdown and the operator
    // could only see the volume in the platform "Last-replica risk"
    // banner where re-pinning isn't offered. Reported on staging.
    const replicaNodes = new Map<string, string[]>();
    const healthyReplicaNodes = new Map<string, string[]>();
    const replicaListResp = await k8s.custom.listNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'replicas',
    } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0]) as {
      items?: Array<{ spec?: { volumeName?: string; nodeID?: string; failedAt?: string }; status?: { currentState?: string } }>;
    };
    const volumeStates = new Map((vols.items ?? []).map((v) => [v.metadata?.name ?? '', v.status?.state]));
    for (const r of replicaListResp.items ?? []) {
      const v = r.spec?.volumeName;
      const n = r.spec?.nodeID;
      if (!v || !n) continue;
      const arr = replicaNodes.get(v) ?? [];
      arr.push(n);
      replicaNodes.set(v, arr);
      if (isUsableCopy(r, volumeStates.get(v))) {
        const ha = healthyReplicaNodes.get(v) ?? [];
        ha.push(n);
        healthyReplicaNodes.set(v, ha);
      }
    }

    for (const v of vols.items ?? []) {
      const volName = v.metadata?.name ?? '';
      const k8sStatus = v.status?.kubernetesStatus;
      const ns = k8sStatus?.namespace ?? '';
      const pvcName = k8sStatus?.pvcName ?? '';
      if (!ns || !tenantByNs.has(ns)) continue; // tenant only
      const allNodes = replicaNodes.get(volName) ?? [];
      if (!allNodes.includes(name)) continue;
      const healthy = healthyReplicaNodes.get(volName) ?? [];
      const c = tenantByNs.get(ns)!;
      const sizeBytes = Number(v.spec?.size ?? '0');
      tenantPvcs.push({
        namespace: ns,
        pvcName,
        volumeName: volName,
        tenantId: c.id,
        tenantName: c.name,
        sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
        replicaCount: healthy.length,
        isLastReplica: healthy.length === 0 || (healthy.length === 1 && healthy[0] === name),
        detached: v.status?.state === 'detached',
        currentNodeSelector: Array.isArray(v.spec?.nodeSelector) ? [...v.spec.nodeSelector] : [],
      });
    }
  } catch (err) {
    const status = (err as { code?: number }).code ?? (err as { statusCode?: number }).statusCode;
    if (status !== 404) {
      console.warn('[nodes] tenant PVC enumeration failed:', (err as Error).message);
      storageFactsComplete = false;
    }
  }

  // 7) Aggregate tenant pinned workloads + PVCs by tenant so the modal
  //    can offer ONE re-pin target per tenant (matching the lifecycle
  //    architecture: pinning is a tenant-level property in
  //    tenants.node_name, propagated to every workload + volume
  //    in the namespace by the orchestrator).
  type TenantAgg = {
    tenantId: string;
    tenantName: string;
    namespace: string;
    storageTier: 'local' | 'ha';
    currentNodeName: string | null;
    workloads: Array<{
      kind: 'Deployment' | 'StatefulSet';
      name: string;
      replicas: number;
      pinKind: 'nodeSelector' | 'nodeAffinity';
    }>;
    pvcs: Array<{
      pvcName: string;
      volumeName: string;
      sizeBytes: number;
      replicaCount: number;
      isLastReplica: boolean;
      detached: boolean;
      currentNodeSelector: string[];
    }>;
  };
  const byTenant = new Map<string, TenantAgg>();
  const ensureTenant = (tenantId: string, ns: string): TenantAgg | null => {
    const existing = byTenant.get(tenantId);
    if (existing) return existing;
    const c = tenantByNs.get(ns);
    if (!c) return null;
    const agg: TenantAgg = {
      tenantId,
      tenantName: c.name,
      namespace: ns,
      storageTier: c.tier,
      currentNodeName: c.pin,
      workloads: [],
      pvcs: [],
    };
    byTenant.set(tenantId, agg);
    return agg;
  };
  for (const w of pinnedWorkloads) {
    if (!w.tenantId) continue;
    const agg = ensureTenant(w.tenantId, w.namespace);
    if (!agg) continue;
    agg.workloads.push({
      kind: w.kind,
      name: w.name,
      replicas: w.replicas,
      pinKind: w.pinKind,
    });
  }
  for (const p of tenantPvcs) {
    if (!p.tenantId) continue;
    const agg = ensureTenant(p.tenantId, p.namespace);
    if (!agg) continue;
    agg.pvcs.push({
      pvcName: p.pvcName,
      volumeName: p.volumeName,
      sizeBytes: p.sizeBytes,
      replicaCount: p.replicaCount,
      isLastReplica: p.isLastReplica,
      detached: p.detached,
      currentNodeSelector: p.currentNodeSelector,
    });
  }
  const pinnedTenants = Array.from(byTenant.values()).sort((a, b) =>
    a.tenantName.localeCompare(b.tenantName));

  // 8) Mail: a cordon keeps the stack running here but takes this node out
  //    of its failover — the modal says what that leaves.
  const mailRole = await loadMailRoleOnNode(k8s, db, name);

  return {
    nodeName: name,
    alreadyCordoned,
    systemPods,
    nonSystemPods,
    pinnedTenants,
    longhornReplicas,
    storageFactsComplete,
    mailRole,
    tenantsDrained: tenantsDrainedMark || alreadyCordoned,
    blocksNewTenants: serverOnlyTaint || alreadyCordoned,
  };
}

/** Minimal shape of a `core.listNode()` item we depend on. */
type LiveNodeLite = {
  metadata?: { name?: string };
  spec?: { unschedulable?: boolean };
  status?: { conditions?: Array<{ type?: string; status?: string }> };
};

/**
 * Count nodes OTHER than `drainTarget` that are positively confirmed able
 * to host tenant workloads right now: present in the live cluster, Ready,
 * uncordoned (`spec.unschedulable !== true`), and flagged tenant-capable
 * in the platform DB.
 *
 * Used by drainNode's last-node guard, which fails CLOSED — a node the DB
 * doesn't know about, or whose `Ready` condition isn't `True`, does NOT
 * count as safe schedulable surface. Callers must treat a Kubernetes API
 * failure as "cannot confirm" and refuse the drain; never pass an empty
 * list synthesised from a failed read.
 */
export function countOtherSchedulableTenantNodes(
  drainTarget: string,
  dbNodes: ReadonlyArray<{ name: string; canHostTenantWorkloads: boolean; labels?: unknown }>,
  liveNodes: ReadonlyArray<LiveNodeLite>,
): number {
  // A node that takes pinned tenants only is no landing place: the tenants a
  // drain unpins would go there only because nothing else is left.
  const tenantCapable = new Map(dbNodes.map((n) => [n.name, takesAutoPlacedTenants(n)]));
  let count = 0;
  for (const kn of liveNodes) {
    const nodeName = kn.metadata?.name;
    if (!nodeName || nodeName === drainTarget) continue;
    if (kn.spec?.unschedulable === true) continue; // cordoned
    if (tenantCapable.get(nodeName) !== true) continue; // not tenant-capable / unknown to DB
    const ready = (kn.status?.conditions ?? []).find((c) => c.type === 'Ready');
    if (ready?.status !== 'True') continue; // NotReady / unknown
    count += 1;
  }
  return count;
}

/**
 * Cordon the node (so the scheduler stops placing new pods) and evict
 * everything in `nonSystemPods`. The Eviction API respects PodDisruption
 * Budgets, so a tightly-budgeted Deployment can refuse — that error is
 * captured per-pod so the UI can show partial progress.
 *
 * Returns a count of successful evictions and an array of failures.
 * The caller (route handler) decides whether to treat partial failure
 * as 200 with details or as 5xx; we return both and let the route choose
 * (currently: 200 always — operator sees the failures and retries).
 */
/** One tenant's placement, as buildDrainImpact already shapes it. */
export interface RepinTenantTarget {
  readonly tenantId: string;
  readonly namespace: string;
  readonly workloads: ReadonlyArray<{
    kind: 'Deployment' | 'StatefulSet';
    name: string;
    pinKind: 'nodeSelector' | 'nodeAffinity';
  }>;
  readonly pvcs: ReadonlyArray<{ volumeName: string }>;
  /** The tenant's storage tier — an HA volume has no single copy to move. */
  readonly storageTier?: string | null;
}

export interface RepinCounts {
  pvcs: number;
  workloads: number;
  tenants: number;
  /** Pods force-deleted because they were stranded on a NotReady node. */
  evictedPods: number;
  /** Detached volumes attached on the target so their data moves there. */
  relocating: number;
  /** What the relocation did, when the re-pin had a target (null for "auto"). */
  relocation: { started: string[]; skipped: Array<{ volumeName: string; reason: string }>; error: string | null } | null;
  /** "Auto" only: the one node the tenant's pods were sent to (auto-target.ts), or null. */
  autoNode: string | null;
}

// The per-host Longhorn tag lives beside the move's volume re-pin
// (tenant-placement/volume-pin.ts), so a drain and a move hold a volume to a
// node the same way.
export { makeLonghornHostTagEnsurer };

/**
 * Move one tenant's placement: Longhorn volumes, workloads, and the DB row.
 *
 * Extracted from drainNode so the node-outage auto-repin path can
 * reuse it instead of growing a second, drifting implementation. Behaviour is
 * unchanged — including the ordering, which matters: the DB row is written
 * LAST so it never advertises a pin the cluster refused.
 *
 * `target` is a node name, or '' for Auto: no primary node and no volume node
 * tag, while a Local-tier tenant's pods still go to ONE node off
 * `releaseFromNode` (auto-target.ts) — the scheduler places them only when no
 * node can be found. `releaseFromNode` is the node being left, whose
 * nodeAffinity pin is stripped from the workloads.
 */
/**
 * Pods of `namespace` sitting on `nodeName`, but ONLY when that node is
 * NotReady. Returns an empty list for a healthy node, so a caller cannot
 * accidentally force-delete pods whose kubelet is alive and able to stop
 * them cleanly.
 */
export async function strandedPodsOnDeadNode(
  k8s: K8sClients,
  namespace: string,
  nodeName: string,
): Promise<string[]> {
  const node = await k8s.core.readNode({ name: nodeName } as unknown as Parameters<typeof k8s.core.readNode>[0]) as {
    status?: { conditions?: Array<{ type?: string; status?: string }> };
  };
  const ready = (node.status?.conditions ?? []).find((c) => c.type === 'Ready');
  // Only `Ready=True` counts as alive. A dead node reports `Unknown`.
  if (ready?.status === 'True') return [];

  const pods = await k8s.core.listNamespacedPod({
    namespace,
    fieldSelector: `spec.nodeName=${nodeName}`,
  } as unknown as Parameters<typeof k8s.core.listNamespacedPod>[0]) as {
    items?: Array<{ metadata?: { name?: string } }>;
  };
  return (pods.items ?? []).map((p) => p.metadata?.name ?? '').filter(Boolean);
}

/**
 * Whether the node is down: not `Ready=True`, or gone. An unreadable node is
 * not taken as down — nothing is changed on a guess.
 */
async function nodeIsDown(k8s: K8sClients, nodeName: string): Promise<boolean> {
  try {
    const node = await k8s.core.readNode({ name: nodeName } as unknown as Parameters<typeof k8s.core.readNode>[0]) as {
      status?: { conditions?: Array<{ type?: string; status?: string }> };
    };
    return (node.status?.conditions ?? []).find((c) => c.type === 'Ready')?.status !== 'True';
  } catch (err) {
    return ((err as { code?: number }).code ?? (err as { statusCode?: number }).statusCode) === 404;
  }
}

/** The tenant's on-demand file manager (file-manager/k8s-lifecycle.ts). */
const FILE_MANAGER_DEPLOYMENT = 'file-manager';

export async function repinTenantPlacement(
  k8s: K8sClients,
  db: Database,
  tenant: RepinTenantTarget,
  target: string,
  releaseFromNode: string,
  ensureHostTag: (target: string) => Promise<string>,
  // A drain re-pinning several tenants passes one map, so the Auto tenants
  // whose data has to follow them are spread over the nodes (auto-target.ts).
  opts: { readonly autoPlanned?: Map<string, number> } = {},
): Promise<RepinCounts> {
  const counts: RepinCounts = {
    pvcs: 0, workloads: 0, tenants: 0, evictedPods: 0, relocating: 0, relocation: null, autoNode: null,
  };
  const ns = tenant.namespace;
  const haToAuto = target === '' && tenant.storageTier === 'ha';

  // "Auto" still keeps a Local-tier tenant's pods on ONE node with its data.
  // Read before anything changes, so the copies are where they were.
  if (target === '' && tenant.storageTier === 'local') {
    const auto = await resolveAutoTarget(k8s, db, {
      namespace: ns,
      volumeNames: tenant.pvcs.map((p) => p.volumeName),
      releaseFrom: releaseFromNode,
      storageTier: tenant.storageTier,
      planned: opts.autoPlanned,
    });
    counts.autoNode = auto.node;
    if (auto.node) {
      console.info(`[nodes] re-pin tenant=${tenant.tenantId} to auto: its pods go together to ${auto.node} (${auto.source})`);
    } else {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} to auto: no node to keep its pods together on; the scheduler places them`);
    }
  }

  // (a) Resolve the Longhorn host-tag for the target. Failure here
  //     skips the entire tenant — none of (b)/(c)/(d) run, so no
  //     partial state.
  //
  //     Not on the HA tier: its volume keeps copies on several nodes, and one
  //     tag fences every copy onto one node (tenant-placement/volume-pin.ts,
  //     which the Storage card's move follows). Tagged, Longhorn could place a
  //     new copy only on the target: not the copy data locality builds where
  //     the pods run after a later move, and not the second copy after the
  //     target is lost. Lab staging: moved off a node this way, then moved
  //     again, the volume never got its copy beside the pods
  //     (LocalReplicaSchedulingFailure). The pods' preference brings them to
  //     the target, and data locality the data.
  let nextSelector: string[] = [];
  if (target !== '' && tenant.storageTier !== 'ha') {
    try {
      nextSelector = [await ensureHostTag(target)];
    } catch (err) {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} target tag step on ${target} failed (skipping tenant):`, (err as Error).message);
      return counts;
    }
  }

  // (b) Patch every Longhorn volume in the namespace.
  for (const p of tenant.pvcs) {
    try {
      await k8s.custom.patchNamespacedCustomObject({
        group: 'longhorn.io', version: 'v1beta2',
        namespace: 'longhorn-system', plural: 'volumes',
        name: p.volumeName, body: { spec: { nodeSelector: nextSelector } },
      } as unknown as Parameters<typeof k8s.custom.patchNamespacedCustomObject>[0],
        MERGE_PATCH);
      counts.pvcs += 1;
    } catch (err) {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} volume=${p.volumeName} → ${target || 'auto'} failed:`, (err as Error).message);
    }
  }

  // (c) Patch every Deployment + StatefulSet in the namespace.
  //     MERGE_PATCH (RFC 7396) so null on a key deletes it — the
  //     only patch type that reliably clears the hostname selector
  //     when "auto" found no node. Strategic-merge silently merges {} into
  //     the existing map.
  const selectorPatch: Record<string, string | null> =
    target === ''
      ? { 'kubernetes.io/hostname': counts.autoNode }
      : { 'kubernetes.io/hostname': target };
  const body = { spec: { template: { spec: { nodeSelector: selectorPatch } } } };

  // An HA tenant to a named node: not the hostname pin, but what a deploy of
  // it there renders — for every workload, those still held to the node by
  // the soft preference too (tenant-placement/ha-pin.ts).
  const haToNode = target !== '' && tenant.storageTier === 'ha';
  if (haToNode) {
    const keepOff = releaseFromNode && releaseFromNode !== target && !(await nodeIsDown(k8s, releaseFromNode))
      ? releaseFromNode
      : null;
    try {
      const pinned = await pinHaTenantSoftly(k8s, ns, target, { keepOff, statefulSets: true });
      counts.workloads += pinned.patched.length;
      for (const f of pinned.failed) {
        console.warn(`[nodes] re-pin tenant=${tenant.tenantId} ${f.workload} in ${ns} → ${target} failed:`, f.error);
      }
    } catch (err) {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} could not list the workloads in ${ns}:`, (err as Error).message);
    }
  }

  for (const w of haToNode ? [] : tenant.workloads) {
    try {
      // A workload pinned by nodeAffinity is NOT released by the nodeSelector
      // patch above — and buildDrainImpact counts BOTH forms (detectNodePin),
      // so the drain would report success while the impact preview kept
      // listing the node as occupied forever. Measured on the multi-node VM
      // run: pods moved, volumes moved, tenants.node_name cleared,
      // nodeSelector cleared — and drain-impact still returned
      // "Σ workloads=4 / pinnedTenants=3" for an empty node, which is exactly
      // the counter the delete gate reads. The node became undeletable.
      //
      // Read-modify-write, because the removal has to be surgical: see
      // stripHostnamePin. Only workloads the preview flagged as
      // pinKind='nodeAffinity' pay the extra GET.
      let affinityPatch: Record<string, unknown> | undefined;
      if (w.pinKind === 'nodeAffinity') {
        const live = w.kind === 'Deployment'
          ? await k8s.apps.readNamespacedDeployment({ namespace: ns, name: w.name })
          : await k8s.apps.readNamespacedStatefulSet({ namespace: ns, name: w.name });
        const cur = (live as { spec?: { template?: { spec?: { affinity?: unknown } } } })
          .spec?.template?.spec?.affinity as Parameters<typeof stripHostnamePin>[0];
        const stripped = stripHostnamePin(cur, releaseFromNode);
        if (stripped.changed) affinityPatch = { affinity: toMergePatch(cur, stripped.affinity) };
      }
      // An HA tenant going to Auto: the keep-together preference rides on the
      // pin change, which restarts the workload anyway (ha-colocation.ts).
      if (haToAuto) {
        const base = affinityPatch ? (affinityPatch.affinity as Record<string, unknown> | null) ?? { nodeAffinity: null } : {};
        affinityPatch = { affinity: { ...base, podAffinity: HA_SHARED_VOLUME_AFFINITY } };
      }
      const wBody = affinityPatch
        ? { spec: { template: { spec: { ...affinityPatch, nodeSelector: selectorPatch } } } }
        : body;
      if (w.kind === 'Deployment') {
        await k8s.apps.patchNamespacedDeployment({
          namespace: ns, name: w.name, body: wBody,
        } as unknown as Parameters<typeof k8s.apps.patchNamespacedDeployment>[0],
          MERGE_PATCH);
      } else {
        await k8s.apps.patchNamespacedStatefulSet({
          namespace: ns, name: w.name, body: wBody,
        } as unknown as Parameters<typeof k8s.apps.patchNamespacedStatefulSet>[0],
          MERGE_PATCH);
      }
      counts.workloads += 1;
    } catch (err) {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} ${w.kind}/${w.name} in ${ns} failed:`, (err as Error).message);
    }
  }

  // (c1) The file manager, which the impact lists only when it carries the old
  //      pin: it is placed where the data is when it starts, so it often has
  //      none. A RUNNING one still holds the RWO volume on the node it runs on,
  //      and the re-pinned pods waited behind it until it idled (lab staging:
  //      8 minutes). Pinned with the tenant, a running one restarts on the
  //      target, and a stopped one starts there; "auto" takes its pin off.
  if (haToNode || !tenant.workloads.some((w) => w.kind === 'Deployment' && w.name === FILE_MANAGER_DEPLOYMENT)) {
    try {
      await k8s.apps.patchNamespacedDeployment({
        namespace: ns, name: FILE_MANAGER_DEPLOYMENT, body,
      } as unknown as Parameters<typeof k8s.apps.patchNamespacedDeployment>[0],
        MERGE_PATCH);
    } catch (err) {
      const status = (err as { code?: number; statusCode?: number }).code ?? (err as { statusCode?: number }).statusCode;
      if (status !== 404) {
        console.warn(`[nodes] re-pin tenant=${tenant.tenantId} file manager in ${ns} → ${target || 'auto'} failed:`, (err as Error).message);
      }
    }
  }

  // (c1b) Deployments that share the tenant's volume but carry no pin. The
  //       impact lists only the ones pinned to the node being left; one left
  //       unpinned (a render that lost its pin, an earlier scatter) is placed
  //       by the scheduler on its own and waits for the ReadWriteOnce volume on
  //       another node. Local tier only, and only when there is a node to send
  //       it to.
  const sendTo = selectorPatch['kubernetes.io/hostname'];
  if (sendTo && tenant.storageTier === 'local') {
    try {
      const list = await k8s.apps.listNamespacedDeployment({ namespace: ns });
      const skip = new Set([...tenant.workloads.map((w) => w.name), FILE_MANAGER_DEPLOYMENT]);
      for (const name of unpinnedVolumeSharers(list.items ?? [], `${ns}-storage`, skip)) {
        await k8s.apps.patchNamespacedDeployment({
          namespace: ns, name, body,
        } as unknown as Parameters<typeof k8s.apps.patchNamespacedDeployment>[0],
          MERGE_PATCH);
        counts.workloads += 1;
      }
    } catch (err) {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} unpinned workloads in ${ns} → ${sendTo} failed:`, (err as Error).message);
    }
  }

  // (c1c) HA tier, to Auto, off a dead node: its pods are placed again in (c2),
  //       and a Deployment last deployed before the keep-together preference
  //       existed has none (tenant-placement/ha-colocation.ts). Before (c2), so
  //       the stranded pods come back from the patched template. A drain does
  //       this itself once the node is blocked (drainNode).
  if (haToAuto && releaseFromNode && await nodeIsDown(k8s, releaseFromNode)) {
    const colocated = await ensureHaColocation(k8s, ns, releaseFromNode, new Set(tenant.workloads.map((w) => w.name)));
    counts.workloads += colocated.length;
    if (colocated.length > 0) {
      console.info(`[nodes] re-pin tenant=${tenant.tenantId} to auto: ${colocated.join(', ')} now prefer the node the tenant's other pods run on`);
    }
  }

  // (c2) Evict pods stranded on the released node, but ONLY if that node is
  //      NotReady.
  //
  //      Tenant workloads use `strategy: Recreate` — correct, because their
  //      volume is RWO and two pods cannot mount it at once. Recreate waits
  //      for every old pod to be FULLY GONE before it creates a new one. A pod
  //      on a dead node never gets there: its kubelet is the only thing that
  //      can confirm the container stopped, so the pod object sits in
  //      `Terminating` forever and the Deployment waits behind it forever.
  //
  // Measured on staging: a re-pin patched the Deployment, the
  //      Longhorn volume and the platform DB — all three succeeded — and the
  //      tenant stayed down with `0/1` and no replacement ReplicaSet. Force-
  //      deleting the stranded pod produced a new ReplicaSet on the target node
  //      within seconds. So the re-pin was never the missing piece; this was.
  //
  //      The NotReady check is the safety boundary, not a nicety. Force-delete
  //      drops the pod object without any confirmation the container stopped,
  //      which on a LIVE node would risk two writers on one RWO volume. On a
  //      drain the kubelet is alive and terminates pods properly, so this step
  //      must not run there — and it does not.
  if (releaseFromNode) {
    try {
      const stranded = await strandedPodsOnDeadNode(k8s, ns, releaseFromNode);
      for (const podName of stranded) {
        try {
          await k8s.core.deleteNamespacedPod({
            namespace: ns,
            name: podName,
            gracePeriodSeconds: 0,
          } as unknown as Parameters<typeof k8s.core.deleteNamespacedPod>[0]);
          counts.evictedPods += 1;
        } catch (err) {
          console.warn(`[nodes] re-pin tenant=${tenant.tenantId} could not evict stranded pod ${ns}/${podName}:`, (err as Error).message);
        }
      }
    } catch (err) {
      // Never fail the re-pin over this: the placement change is still correct
      // and an operator can delete the node to achieve the same thing.
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} stranded-pod scan on ${releaseFromNode} failed:`, (err as Error).message);
    }
  }

  // (d) Persist the new pin in the platform DB. Done LAST so the DB
  //     never advertises a pin the cluster failed to accept; if (b)
  //     or (c) partially failed, the reconciler reads this row on
  //     its next tick and re-applies the patches.
  try {
    const { tenants: tenantsTbl } = await import('../../db/schema.js');
    await db.update(tenantsTbl)
      .set({ nodeName: target === '' ? null : target, updatedAt: sql`NOW()` })
      .where(eq(tenantsTbl.id, tenant.tenantId));
  } catch (err) {
    console.warn(`[nodes] platform pin DB sync failed for tenant=${tenant.tenantId}:`, (err as Error).message);
  }
  counts.tenants += 1;

  // (e) Move the data of a tenant that runs nothing. Longhorn moves a replica
  //     only while its volume is attached: for a running tenant the restarted
  //     pod attaches it on the new node and data locality does the rest, but a
  //     stopped or suspended tenant attaches nothing — the re-pin changed every
  //     label and left the only copy where it was (seen on production: a
  //     suspended tenant pinned to sv1, its one replica still on the drained
  //     sv2, the drain never complete). Same relocation as "Move back"
  //     (tenant-placement/relocate.ts): a Longhorn attachment ticket on the
  //     target, released by the placement reconciler once the copy is local.
  //     Never throws; "auto" (target '') has no node to move to.
  if (target !== '') {
    const { startDataRelocation } = await import('../tenant-placement/relocate.js');
    const relocation = await startDataRelocation(k8s, ns, target, tenant.storageTier ?? null);
    counts.relocating = relocation.started.length;
    counts.relocation = {
      started: [...relocation.started],
      skipped: relocation.skipped.map((k) => ({ volumeName: k.volumeName, reason: String(k.reason) })),
      error: relocation.error,
    };
    if (relocation.error) {
      console.warn(`[nodes] re-pin tenant=${tenant.tenantId} data relocation to ${target}: ${relocation.error}`);
    }
  }
  return counts;
}

export async function drainNode(
  k8s: K8sClients,
  db: Database,
  name: string,
  opts: {
    readonly gracePeriodSeconds?: number;
    /**
     * Per-tenant re-pin instructions. Key = tenantId. Values:
     *   ""        → clear the pin (auto)
     *   "<node>"  → re-pin the entire tenant (workloads + volumes) to <node>
     *   "stay"    → refused (NODE_DRAIN_TENANT_STAYS): a drain moves every
     *               tenant off; one left pinned here would have its pods
     *               evicted and then kept off by the drain's taint
     * Any pinned tenant missing from the map defaults to "" (auto).
     */
    readonly tenantPlacement?: Record<string, string>;
    /**
     * Stop new tenants landing here (default true). A server gets "Can host
     * tenant workloads" off — the server-only NoSchedule taint, which every
     * system workload tolerates; a worker is cordoned. See step 2.
     */
    readonly blockNewTenants?: boolean;
  },
): Promise<{
  cordoned: boolean;
  blockedNewTenants: boolean;
  evicted: number;
  failed: Array<{ namespace: string; name: string; error: string }>;
  rePinnedTenants: number;
  rePinnedWorkloads: number;
  rePinnedPvcs: number;
  relocatingVolumes: number;
  pickedTargets: Record<string, string>;
  relocationProblems: Array<{ tenantId: string; tenantName: string; volumeName: string; reason: string }>;
}> {
  // 0) Refuse draining the LAST schedulable, tenant-capable node.
  // Doing so leaves the cluster unable to host any tenant workload, and
  // on a single-node cluster it bricks everything (cordoning the only
  // node strands CrowdSec/Valkey/Traefik → ingress 403 cascade). Nothing
  // bypasses it. The drain-e2e single-node guard asserts this 4xx rejection.
  //
  // We FAIL CLOSED: read the live node list directly (NOT via
  // listNodesEnriched, whose safeCall fallback would silently report
  // every node present when the API is down) and require positive
  // confirmation of another Ready, uncordoned, tenant-capable node. If
  // the Kubernetes API is unreachable we cannot confirm a safe surface,
  // so we refuse rather than risk a brick.
  const dbNodes = await listNodes(db);
  if (!dbNodes.some((n) => n.name === name)) {
    throw new ApiError('NODE_NOT_FOUND', `Node '${name}' is not known to the platform.`, 404);
  }
  let liveNodes: LiveNodeLite[];
  try {
    const resp = (await k8s.core.listNode()) as { items?: LiveNodeLite[] };
    liveNodes = resp.items ?? [];
  } catch {
    throw new ApiError(
      'NODE_DRAIN_PRECHECK_FAILED',
      `Cannot verify the cluster has another schedulable node — the Kubernetes API is unreachable. ` +
      `Refusing to drain '${name}' to avoid bricking the cluster; retry once the API responds.`,
      503,
    );
  }
  if (countOtherSchedulableTenantNodes(name, dbNodes, liveNodes) === 0) {
    throw new ApiError(
      'NODE_DRAIN_BLOCKED_LAST_NODE',
      `Node '${name}' is the only schedulable node that takes all tenants — draining it would leave the cluster ` +
      `unable to host tenant workloads (on a single-node cluster this bricks it; a node that takes pinned ` +
      `tenants only does not count). Add and Ready another node that takes all tenants, or uncordon an ` +
      `existing one, before draining this node.`,
      409,
    );
  }

  // 1) No volume question here. A drain moves TENANTS and nothing else: a
  //    tenant's data follows its re-pin (a running tenant's with its
  //    restarted pod, a stopped tenant's relocated — step e of
  //    repinTenantPlacement), and everything else on the node — platform
  //    volumes, database instances, leftovers nothing uses — stays exactly
  //    where it is, on a node that keeps running. Whether a volume's only
  //    copy may go is a question for Delete, which asks it
  //    (NODE_DELETE_HOLDS_LAST_COPY). The drain used to refuse over platform
  //    volumes here, unless forced — on production that held a tenant drain
  //    back over an unmounted CrowdSec store and a leftover database copy.
  //
  //    What it does refuse is a tenant kept here ("stay"): the drain evicts
  //    every tenant pod and, on a server, taints the node against tenants —
  //    a tenant pinned here would be evicted and could not come back.
  const impact = await buildDrainImpact(k8s, db, name);
  const keptHere = impact.pinnedTenants.filter((c) => opts.tenantPlacement?.[c.tenantId] === 'stay');
  if (keptHere.length > 0) {
    throw new ApiError(
      'NODE_DRAIN_TENANT_STAYS',
      `A drain moves every tenant off '${name}', but ${keptHere.map((c) => c.tenantName).join(', ')} ` +
      `${keptHere.length === 1 ? 'is' : 'are'} set to stay. Pick Auto or another node for ` +
      `${keptHere.length === 1 ? 'it' : 'them'} — nothing was changed.`,
      409,
      { tenants: keptHere.map((c) => c.tenantId) },
    );
  }

  // Keeping new tenants off a server puts the server-only taint on it. Check
  // BEFORE anything moves that no node-bound system component would be kept
  // off with them (system-pods.ts) — a refusal must leave the tenants where
  // they were, not half re-pinned.
  const thisNode = dbNodes.find((n) => n.name === name);
  const willTaint = opts.blockNewTenants !== false && !impact.blocksNewTenants && thisNode?.role === 'server';
  if (willTaint) await assertTaintSafeForSystem(k8s, name);

  // 1.5) Apply CLIENT-LEVEL re-pin instructions BEFORE the tenant block.
  //
  // Pinning is a tenant-level property — tenants.node_name in
  // the platform DB is the source of truth, and the orchestrator is
  // responsible for ensuring every Deployment, StatefulSet, FM
  // sidecar, and Longhorn volume in the tenant's namespace inherits
  // that pin. The drain endpoint therefore takes one re-pin target
  // per tenant and applies it consistently across the entire
  // namespace, rather than letting the operator pick conflicting
  // targets per-workload (which would violate the lifecycle
  // architecture).
  //
  // Default for a tenant the request does not mention: keep its pin when the
  // pin is a node that stays, else "" (auto = clear pin → scheduler/Longhorn
  // picks). Without a default, an API caller passing an empty map cordons the
  // node and evicts pods but leaves their nodeSelector pointing at the
  // cordoned host — pods come back Pending. Keeping a pin elsewhere means a
  // re-run keeps the node an earlier run picked for a stopped tenant.
  //
  // A tenant that runs nothing gets a concrete node here, with room checked,
  // or the drain is refused before anything changes (stopped-tenant-placement.ts).
  //
  // A node that takes no tenants is no target either. A drain no longer
  // cordons a server, so a tenant-drained server is told apart only by "Can
  // host tenant workloads" off (its taint): a tenant sent or kept there would
  // sit Pending. Explicit targets are checked here, before anything moves.
  const avoid = new Set([
    ...nodesToAvoid(name, liveNodes),
    ...dbNodes.filter((n) => !n.canHostTenantWorkloads).map((n) => n.name),
  ]);
  for (const [tenantId, target] of Object.entries(opts.tenantPlacement ?? {})) {
    if (!target || target === 'stay' || !avoid.has(target)) continue;
    const tenantName = impact.pinnedTenants.find((c) => c.tenantId === tenantId)?.tenantName ?? tenantId;
    throw new ApiError(
      'NODE_REPIN_TARGET_UNAVAILABLE',
      `${tenantName} cannot move to '${target}': it is being drained, cordoned, not Ready, or does not host ` +
      `tenants. Pick another node — nothing was changed.`,
      409,
      { tenant_id: tenantId, target },
    );
  }
  // A pinned-only node takes Local-tier tenants only (tenant-hosting.ts).
  const pinnedOnly = new Set(dbNodes.filter((n) => tenantHostingOf(n) === 'pinned').map((n) => n.name));
  for (const [tenantId, target] of Object.entries(opts.tenantPlacement ?? {})) {
    if (!target || target === 'stay' || !pinnedOnly.has(target)) continue;
    const c = impact.pinnedTenants.find((p) => p.tenantId === tenantId);
    if (c?.storageTier === 'ha') throw haOnPinnedOnlyError(target, c.tenantName);
  }
  const requested: Record<string, string> = { ...(opts.tenantPlacement ?? {}) };
  for (const c of impact.pinnedTenants) {
    if (!(c.tenantId in requested)) requested[c.tenantId] = defaultPlacement(c, avoid);
  }
  const { placement: tenantPlacement, picked: pickedTargets } = await placeStoppedTenants(k8s, db, {
    drainNode: name, liveNodes, tenants: impact.pinnedTenants, placement: requested,
  });

  // Validate target nodes referenced by the operator BEFORE doing any
  // patches — a typo'd node name shouldn't leave the cluster half-
  // converted. We skip 'stay' and '' (auto) since they don't refer
  // to a target node.
  const referencedTargets = new Set<string>();
  for (const t of Object.values(tenantPlacement)) {
    if (t && t !== 'stay') referencedTargets.add(t);
  }
  for (const target of referencedTargets) {
    try {
      await k8s.custom.getNamespacedCustomObject({
        group: 'longhorn.io', version: 'v1beta2',
        namespace: 'longhorn-system', plural: 'nodes', name: target,
      } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0]);
    } catch (err) {
      const status = (err as { code?: number }).code ?? (err as { statusCode?: number }).statusCode;
      if (status === 404) {
        throw new ApiError(
          'NODE_REPIN_TARGET_NOT_FOUND',
          `Target node '${target}' not found in Longhorn — cannot re-pin to a non-existent node.`,
          400,
          { target },
        );
      }
    }
  }

  // Per-host Longhorn tag tracking, shared with the auto-repin path so the
  // two cannot drift. Memoised per batch: several tenants moving to the same
  // node tag it once.
  const ensureLonghornHostTag = makeLonghornHostTagEnsurer(k8s);
  const autoPlanned = new Map<string, number>();

  let rePinnedTenants = 0;
  let rePinnedWorkloads = 0;
  let rePinnedPvcs = 0;
  let relocatingVolumes = 0;
  const relocationProblems: Array<{ tenantId: string; tenantName: string; volumeName: string; reason: string }> = [];

  // Lookup workloads + PVCs by namespace once — buildDrainImpact
  // already has them grouped by tenant.
  const tenantById = new Map(impact.pinnedTenants.map((c) => [c.tenantId, c]));

  // Order of operations per tenant (matters for partial-failure recovery):
  //   (a) Pre-flight: ensure the target Longhorn Node CR carries the
  //       per-host tag. This is the most likely fail-fast step (CRD
  //       not installed, Longhorn API down, target node missing tag-
  //       management permission). Doing it first means a failure
  //       leaves zero state mutated for this tenant.
  //   (b) Patch every Longhorn volume in the namespace.
  //   (c) Patch every Deployment + StatefulSet in the namespace.
  //   (d) Update tenants.node_name in the DB so the next
  //       reconciler tick / next deploy doesn't snap back.
  //
  // If (b) or (c) partially fails, the orchestrator's next reconciler
  // tick re-derives state from tenants.node_name (already
  // updated in (d)) and brings the cluster back into shape. Doing
  // (d) last is therefore important — if it ran first and (b)/(c)
  // fully failed, the DB would advertise a pin the cluster never
  // accepted and the next deploy would inherit the wrong node.
  const haToAuto: Array<{ namespace: string; patched: ReadonlySet<string> }> = [];
  for (const [tenantId, target] of Object.entries(tenantPlacement)) {
    if (target === 'stay') continue;
    const c = tenantById.get(tenantId);
    if (!c) continue; // operator targeted a tenant that has no pins on this node — no-op
    const counts = await repinTenantPlacement(
      k8s, db,
      { tenantId, namespace: c.namespace, workloads: c.workloads, pvcs: c.pvcs, storageTier: c.storageTier },
      target,
      name,
      ensureLonghornHostTag,
      { autoPlanned },
    );
    rePinnedPvcs += counts.pvcs;
    rePinnedWorkloads += counts.workloads;
    rePinnedTenants += counts.tenants;
    relocatingVolumes += counts.relocating;
    if (target === '' && c.storageTier === 'ha' && counts.tenants > 0) {
      haToAuto.push({ namespace: c.namespace, patched: new Set(c.workloads.map((w) => w.name)) });
    }
    // A stopped tenant's volume whose copy did not start moving stays here —
    // say which and why, rather than leave the drain looking merely slow.
    if (strandedBytes(c) > 0) {
      const started = new Set(counts.relocation?.started ?? []);
      for (const p of c.pvcs.filter((v) => v.detached && v.isLastReplica && !started.has(v.volumeName))) {
        const skip = counts.relocation?.skipped.find((k) => k.volumeName === p.volumeName);
        relocationProblems.push({
          tenantId, tenantName: c.tenantName, volumeName: p.volumeName,
          reason: skip?.reason ?? counts.relocation?.error ?? (target === '' ? 'no target node' : 'not started'),
        });
      }
    }
  }

  // 2) Drain TENANTS only — never cordon a server.
  //
  // A cordon stops every new pod, system ones included. A drained server
  // stays in service for the platform: mail fails over to it, a database
  // instance is rebuilt on it, an operator's replacement replica starts on
  // it. Production: a server cordoned by a drain was mail's only failover
  // target when the mail node went down, and mail stayed down for the whole
  // outage. Removing the SYSTEM pods is Delete's job (deleteNode).
  //
  // New tenants are kept off with "Can host tenant workloads" off — the
  // server-only NoSchedule taint, which tenant pods do not tolerate and every
  // system workload does (manifests, bootstrap, host-migration
  // 2026.10.12/0002). A worker runs no system workload but DaemonSets, which a
  // cordon does not stop, so a worker is cordoned.
  let cordoned = impact.alreadyCordoned;
  let blockedNewTenants = impact.blocksNewTenants;
  if (opts.blockNewTenants !== false && !blockedNewTenants) {
    if (thisNode?.role === 'server') {
      try {
        await updateNode(db, k8s, name, { canHostTenantWorkloads: false });
      } catch (err) {
        // The re-pins above already happened: say so, rather than leave a
        // bare error that reads as "nothing was done".
        const e = err instanceof ApiError ? err : null;
        throw new ApiError(
          e?.code ?? 'NODE_DRAIN_BLOCK_FAILED',
          `${rePinnedTenants} tenant(s) were re-pinned, but new tenants could not be kept off '${name}': ` +
          `${(err as Error).message} Run the drain again once that is resolved.`,
          e?.status ?? 500,
          { ...(e?.details ?? {}), node_name: name, re_pinned_tenants: rePinnedTenants },
        );
      }
    } else {
      await k8s.core.patchNode({
        name,
        body: { spec: { unschedulable: true } },
      } as unknown as Parameters<typeof k8s.core.patchNode>[0],
        STRATEGIC_MERGE_PATCH);
      cordoned = true;
    }
    blockedNewTenants = true;
  }
  // Mark the node: its tenants are being moved off, so Delete may run once
  // they are gone (re-running the drain refreshes the mark).
  await k8s.core.patchNode({
    name,
    body: { metadata: { annotations: { [TENANTS_DRAINED_ANNOTATION]: new Date().toISOString() } } },
  } as unknown as Parameters<typeof k8s.core.patchNode>[0],
    STRATEGIC_MERGE_PATCH);

  // 2b) An HA tenant sent to Auto: its Deployments with a pod here get the
  //     keep-together preference now that the node is blocked, so the restart
  //     it causes places them off this node, together — the eviction below
  //     then finds them already going (tenant-placement/ha-colocation.ts). On
  //     a node left open to tenants, the restart could land back here and be
  //     evicted again, so it waits for the next deploy.
  if (blockedNewTenants) {
    for (const t of haToAuto) {
      rePinnedWorkloads += (await ensureHaColocation(k8s, t.namespace, name, t.patched)).length;
    }
  }

  // 3) Evict non-system pods.
  //
  // The TS tenant exposes evictions via createNamespacedPodEviction
  // (kubernetes-tenant v1.x). Validate the method exists before
  // entering the loop — if a future library upgrade renames or
  // removes it, the per-pod try/catch below would otherwise silently
  // count every eviction as a "failure" with `is not a function` and
  // the drain would appear to complete with zero pods evicted.
  const evictionMethod = (k8s.core as unknown as Record<string, unknown>).createNamespacedPodEviction;
  if (typeof evictionMethod !== 'function') {
    throw new ApiError(
      'NODE_DRAIN_API_UNAVAILABLE',
      'Pod eviction API not available on the kubernetes tenant. ' +
      'Library upgrade may have changed the method signature; check service.ts drainNode.',
      500,
    );
  }
  type EvictionRequest = {
    name: string;
    namespace: string;
    body: unknown;
  };
  const evict = evictionMethod.bind(k8s.core) as (req: EvictionRequest) => Promise<unknown>;

  const grace = opts.gracePeriodSeconds ?? 60;
  let evicted = 0;
  const failed: Array<{ namespace: string; name: string; error: string }> = [];

  for (const pod of impact.nonSystemPods) {
    try {
      await evict({
        name: pod.name,
        namespace: pod.namespace,
        body: {
          apiVersion: 'policy/v1',
          kind: 'Eviction',
          metadata: { name: pod.name, namespace: pod.namespace },
          deleteOptions: { gracePeriodSeconds: grace },
        },
      });
      evicted += 1;
    } catch (err) {
      // Already gone: a re-pin above restarted its workload (Recreate deletes
      // the old pod), and the list is from before. Off the node is the goal.
      if (((err as { code?: number }).code ?? (err as { statusCode?: number }).statusCode) === 404) {
        evicted += 1;
        continue;
      }
      failed.push({
        namespace: pod.namespace,
        name: pod.name,
        error: (err as Error).message ?? 'eviction failed',
      });
    }
  }

  return {
    cordoned, blockedNewTenants, evicted, failed, rePinnedTenants, rePinnedWorkloads, rePinnedPvcs,
    relocatingVolumes, pickedTargets, relocationProblems,
  };
}

/**
 * Delete the node from Kubernetes (`kubectl delete node`) and from the
 * platform inventory (`cluster_nodes` row). The API server also
 * cascade-deletes Endpoints owned by the node and frees its name.
 *
 * Pre-conditions enforced:
 *   - Its tenants were drained (the drained mark, or a cordon).
 *   - No non-system pods remaining on the node.
 *   - Nothing of a tenant, of mail, or of a database instance nothing else
 *     holds keeps its only copy here; other single copies only when confirmed.
 *
 * Then it cordons the node, moves its database instances to other servers
 * (postgres-move.ts), evicts the remaining system pods, and deletes it.
 *
 * The actual host (k3s-agent process, OS) is NOT touched. Operator is
 * expected to power down or repurpose the host afterwards.
 */
export async function deleteNode(
  db: Database,
  k8s: K8sClients,
  name: string,
  opts: {
    /**
     * Delete it although volumes not covered by another guard keep their
     * only copy here — platform volumes, leftovers nothing uses. They go with
     * the node. The operator's explicit word (Delete dialog / API body).
     */
    readonly forceLastReplica?: boolean;
    readonly systemPodsGoneWaitMs?: number;
    /** Waits and clock for moving database instances off (tests). */
    readonly databaseMove?: Omit<MoveOptions, 'coverOf'>;
    /** The API pod serving this request (never evicted); defaults to this process's own pod. */
    readonly self?: { readonly namespace: string; readonly name: string } | null;
  } = {},
): Promise<{
  deletedFromKubernetes: boolean;
  deletedFromInventory: boolean;
  systemPodsEvicted: number;
  /** Database instances re-created on other servers first (`namespace/instance`). */
  movedDatabaseInstances: string[];
}> {
  // 1) Pre-check: its tenants were drained (a drain marks the node; a cordon
  //    from before drains stopped cordoning counts too).
  let nodeExistsInK8s = true;
  type NodeRead = {
    metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
    spec?: { unschedulable?: boolean };
  };
  let node: NodeRead | null = null;
  try {
    node = await k8s.core.readNode({ name }) as NodeRead;
  } catch (err) {
    // Only the node READ may conclude "already gone" — never a later check.
    if ((err as { code?: number }).code === 404) {
      // Already gone from k8s — proceed to inventory cleanup.
      nodeExistsInK8s = false;
    } else {
      throw err;
    }
  }
  if (node) {
    // First: one server under two names. Deleting either object removes its
    // live etcd member (etcd-identity.ts) — say that, not "drain it first".
    await assertNoSharedEtcdMember(k8s, { metadata: { ...node.metadata, name } });
    const tenantsDrained = Boolean(node.metadata?.annotations?.[TENANTS_DRAINED_ANNOTATION])
      || node.spec?.unschedulable === true;
    if (!tenantsDrained) {
      throw new ApiError(
        'NODE_DELETE_NOT_DRAINED',
        `Node '${name}' still takes tenants. Drain its tenants first.`,
        409,
        { node_name: name },
      );
    }
  }

  let systemPodsEvicted = 0;
  let movedDatabaseInstances: string[] = [];

  if (nodeExistsInK8s) {
    const impact = await buildDrainImpact(k8s, db, name);
    // The checks below read the storage lists; with a read failed, "nothing
    // listed" is not "nothing here". Deleting a node cannot be undone.
    if (!impact.storageFactsComplete) {
      throw new ApiError(
        'NODE_DELETE_PRECHECK_FAILED',
        `Cannot confirm that '${name}' holds no data the cluster still needs — reading Longhorn or the database ` +
        `instances failed. Nothing was deleted; retry once storage answers.`,
        503,
        { node_name: name },
      );
    }
    if (impact.nonSystemPods.length > 0) {
      throw new ApiError(
        'NODE_DELETE_HAS_PODS',
        `Node '${name}' still hosts ${impact.nonSystemPods.length} non-system pod(s). ` +
        `Wait for the drain to complete (or re-run it).`,
        409,
        { remaining: impact.nonSystemPods.slice(0, 20) },
      );
    }
    // A tenant volume whose only copy is on this node goes with it — a
    // stopped or suspended tenant's above all: nothing attaches its volume,
    // so nothing moves the copy unless a re-pin relocates it (and that copy
    // takes a while). The UI keeps Delete back while a tenant is listed here;
    // this is the same rule for the API.
    const tenantCopies = impact.pinnedTenants.flatMap((c) => c.pvcs
      .filter((p) => p.isLastReplica)
      .map((p) => `${c.tenantName} (${c.namespace}/${p.pvcName})`));
    if (tenantCopies.length > 0) {
      throw new ApiError(
        'NODE_DELETE_HOLDS_TENANT_DATA',
        `Node '${name}' holds the only copy of ${tenantCopies.length} tenant volume(s): ${tenantCopies.slice(0, 5).join(', ')}` +
        `${tenantCopies.length > 5 ? ', …' : ''}. Re-pin those tenants to another node and wait until their data has ` +
        `moved, then delete the node.`,
        409,
        { volumes: tenantCopies.slice(0, 20) },
      );
    }
    // A Postgres instance whose only copy is on this node would go with it,
    // and CNPG cannot start it anywhere else: the pod it re-creates waits
    // forever for a volume that no longer exists, and CNPG holds every later
    // scale change (the HA resize to the remaining servers included) until
    // that instance is active again. So Delete moves it first (postgres-move.ts)
    // — which needs another instance holding its data to re-create it from.
    // One nothing covers (a single-instance database, a primary with no
    // streaming standby right now) is refused here, before anything changes.
    const instanceCopies = impact.longhornReplicas.filter((r) => r.isLastReplica && r.postgresInstance !== null);
    const labelOf = (r: (typeof instanceCopies)[number]): string =>
      `${r.namespace ?? ''}/${r.postgresInstance?.instance ?? r.pvcName ?? r.volumeName}`;
    const uncovered = [...new Set(instanceCopies
      .filter((r) => (r.postgresInstance?.coveredBy.length ?? 0) === 0)
      .map(labelOf))];
    if (uncovered.length > 0) {
      throw new ApiError(
        'NODE_DELETE_HOLDS_DATABASE',
        `Node '${name}' holds the only copy of database instance ${uncovered.join(', ')}, and no other instance ` +
        `holds its data right now (a single-instance database, or a primary not streaming to a standby on another ` +
        `server) — there is nothing to re-create it from elsewhere. Removing the node would leave PostgreSQL with an ` +
        `instance it cannot start anywhere else. Nothing was changed.`,
        409,
        { instances: uncovered },
      );
    }
    const instancesToMove = [...new Map(instanceCopies.map((r) => [labelOf(r), {
      namespace: r.namespace ?? '',
      cluster: r.postgresInstance?.cluster ?? '',
      instance: r.postgresInstance?.instance ?? '',
    }])).values()];
    // Mail runs here: its data lives on this node (local-path), and deleting
    // the node takes mail down until it fails over and restores elsewhere.
    // Move it first, on purpose, with its own migration.
    if (impact.mailRole?.role === 'active') {
      throw new ApiError(
        'NODE_DELETE_RUNS_MAIL',
        `Mail runs on '${name}'. Move it to another node first (Email → Operations → Placement), then delete the node.`,
        409,
        { node_name: name },
      );
    }
    // Every other volume whose only copy is here goes with the node:
    // platform volumes (monitoring, the CrowdSec store, …) and leftovers no
    // claim uses any more. The drain never asks — it only moves tenants — so
    // this is where the operator decides. Postgres instances have their own
    // guard above; tenant data is refused above too, and counted here anyway
    // so the rule is total.
    const lastCopies = impact.longhornReplicas.filter((r) => r.isLastReplica && r.postgresInstance === null);
    if (lastCopies.length > 0 && !opts.forceLastReplica) {
      const label = (r: (typeof lastCopies)[number]): string => {
        const what = r.namespace && r.pvcName ? `${r.namespace}/${r.pvcName}` : r.volumeName;
        const note = !r.inUse ? ' (leftover, not in use)' : !r.attached ? ' (not mounted)' : '';
        return `${what}${note}`;
      };
      throw new ApiError(
        'NODE_DELETE_HOLDS_LAST_COPY',
        `${lastCopies.length} volume(s) keep their only copy on '${name}': ${lastCopies.slice(0, 5).map(label).join(', ')}` +
        `${lastCopies.length > 5 ? ', …' : ''}. Deleting the node deletes them. Delete leftovers on Cluster → Storage → ` +
        `Orphaned volumes, or confirm that they go with the node — nothing was changed.`,
        409,
        { volumes: lastCopies.slice(0, 20).map(label) },
      );
    }

    // Every check passed — from here on Delete changes things. Cordon first:
    // a database instance re-created below must not land here again.
    await cordonNode(k8s, name);
    if (instancesToMove.length > 0) {
      movedDatabaseInstances = await movePostgresInstancesOff(k8s, name, instancesToMove, {
        ...opts.databaseMove,
        coverOf: async (ref) => {
          const now = await buildDrainImpact(k8s, db, name);
          if (!now.storageFactsComplete) return null;
          const hits = now.longhornReplicas.filter((r) => r.isLastReplica && r.namespace === ref.namespace
            && r.postgresInstance?.cluster === ref.cluster && r.postgresInstance.instance === ref.instance);
          const instance = hits[0]?.postgresInstance;
          return instance ? { instance, volumesHere: hits.map((r) => r.volumeName) } : 'moved';
        },
      });
      // Read once more before anything is evicted: no instance may keep its
      // only copy here — its pod would be evicted, re-started elsewhere on the
      // same volume, and the volume would still go with the node. Retried: a
      // primary may have been switched over moments ago.
      const after = await withDbRetry(() => buildDrainImpact(k8s, db, name), { attempts: 12 });
      const left = [...new Set(after.longhornReplicas
        .filter((r) => r.isLastReplica && r.postgresInstance !== null).map(labelOf))];
      if (!after.storageFactsComplete || left.length > 0) {
        const why = left.length > 0
          ? `database instance ${left.join(', ')} still keeps its only copy here`
          : 'its storage could not be re-read after its database instances moved';
        throw new ApiError(
          'NODE_DELETE_HOLDS_DATABASE',
          `Node '${name}' is cordoned, but ${why}. Nothing was deleted — press Delete again.`,
          409,
          { instances: left },
        );
      }
    }

    // System pods leave HERE, not at drain: the drain only moved tenants, so
    // the platform could keep using this server until it is removed. Evict
    // (respecting disruption budgets — a refusal stops the delete with the
    // node cordoned, nothing removed), then wait for them to go.
    systemPodsEvicted = await moveSystemPodsOff(
      k8s, name, opts.systemPodsGoneWaitMs ?? 90_000,
      opts.self !== undefined ? opts.self : apiPodIdentity(),
    );
  }

  // 2) Delete from k8s (idempotent; 404 = already gone).
  let deletedFromKubernetes = false;
  if (nodeExistsInK8s) {
    try {
      await k8s.core.deleteNode({ name });
      deletedFromKubernetes = true;
    } catch (err) {
      if ((err as { code?: number }).code === 404) {
        deletedFromKubernetes = true;
      } else {
        throw err;
      }
    }
  }

  // 3) Delete from inventory — and announce the removal, unless the node-sync
  //    reconciler already did (it marks `removed_at` when it sees the node go
  //    missing from the API first). The DELETE's RETURNING is the claim, so the
  //    two paths can never both announce one removal (nodes/lifecycle.ts).
  //    Retried across a short database outage: moving the primary off this
  //    node switched it over moments ago, and the node is already gone.
  const deletedRows = await withDbRetry(() => db.delete(clusterNodes)
    .where(eq(clusterNodes.name, name))
    .returning({
      name: clusterNodes.name,
      role: clusterNodes.role,
      publicIp: clusterNodes.publicIp,
      publicIpv6: clusterNodes.publicIpv6,
      lastSeenAt: clusterNodes.lastSeenAt,
      removedAt: clusterNodes.removedAt,
    }));
  const unannounced = deletedRows.filter((r) => r.removedAt === null);
  if (unannounced.length > 0) {
    const { announceDepartures } = await import('./lifecycle-announce.js');
    await announceDepartures(db, unannounced, 'admin-panel')
      .catch((err) => console.warn(`[nodes] removal notification for ${name} failed:`, (err as Error).message));
  }

  // 4) Reap the residue a node deletion leaves behind.
  //
  // Both of these were observed on staging after the decommission
  // drill. Neither breaks anything immediately, which is exactly why they sit
  // there unnoticed until they confuse someone mid-incident.
  //
  // Best-effort throughout: the node IS deleted by this point, and failing
  // the request over leftover bookkeeping would be worse than the leftovers.
  const residue: string[] = [];

  // (a) Longhorn keeps its own Node CR, which deleting the Kubernetes node does
  //     not remove. It cannot be removed HERE: the host still runs (the panel
  //     says so), Longhorn still sees a Ready node, and its webhook refuses. The
  //     node-sync reconciler removes it once Longhorn has seen the node go
  //     (longhorn-node-reap.ts) — this request used to try, and always failed.

  // (b) Mail placement can still name the deleted node as primary, secondary
  //     or tertiary. Failover walks the candidate list and skips unreadable
  //     nodes, so this does not break failover — but the placement UI shows a
  //     machine that no longer exists, and an operator reading it during an
  //     incident has no way to tell. Clear the dangling references.
  try {
    const { systemSettings } = await import('../../db/schema.js');
    const [row] = await db
      .select({
        primary: systemSettings.mailPrimaryNode,
        secondary: systemSettings.mailSecondaryNode,
        tertiary: systemSettings.mailTertiaryNode,
      })
      .from(systemSettings)
      .where(eq(systemSettings.id, 'system'));
    if (row) {
      const patch: Record<string, null> = {};
      if (row.primary === name) patch.mailPrimaryNode = null;
      if (row.secondary === name) patch.mailSecondaryNode = null;
      if (row.tertiary === name) patch.mailTertiaryNode = null;
      if (Object.keys(patch).length > 0) {
        await db.update(systemSettings)
          .set(patch as Record<string, never>)
          .where(eq(systemSettings.id, 'system'));
        residue.push(`mail placement (${Object.keys(patch).join(', ')})`);
      }
    }
  } catch (err) {
    console.warn(`[nodes] could not clear mail placement references to ${name}:`, (err as Error).message);
  }

  if (residue.length > 0) {
    console.info(`[nodes] cleaned residue after deleting ${name}: ${residue.join('; ')}`);
  }

  return { deletedFromKubernetes, deletedFromInventory: true, systemPodsEvicted, movedDatabaseInstances };
}

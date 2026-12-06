/**
 * Platform pods follow their tenant's placement (placement tick, step 8).
 *
 * The platform runs a few pods of its own in a tenant's namespace: the
 * private-worker tunnel server and the network-access proxies. Their owners
 * render them with platformPodPlacement() of the tenant's placement, but only
 * when they render: at API startup, and when the feature's own settings
 * change. A tier change or a re-pin (by an operator, a drain or a failover)
 * reached the tenant's pods at once and these pods only at the next release.
 * Production: an HA tenant moved off a failed server kept its tunnel server's
 * preference for that server for a day, until an upgrade re-rendered it.
 *
 * Each pass compares those Deployments' scheduling fields with what their
 * owner would render now and patches only those fields — never the rest of
 * the spec, which stays the owner's. The sign-in gate (ingress-auth) is not
 * here: its own scheduler re-renders it every 10 minutes.
 *
 * An HA tenant and a pinned Local tenant are checked from the database alone.
 * An Auto Local tenant's platform pods are pinned to its data node, which takes
 * a Longhorn read: it is done only for a pod that carries a pin or the HA
 * tier's preferences, and a pod is re-pinned only when the data node is
 * unambiguous (not during a copy). HA leftovers are removed either way.
 */
import { isNotNull } from 'drizzle-orm';
import type * as k8s from '@kubernetes/client-node';
import type { Database } from '../../db/index.js';
import { tenants } from '../../db/schema.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';
import { FRPS_DEPLOYMENT_NAME } from '../private-workers/reconciler.js';
import { ZITI_PROXY_NAME, ZROK_FRONTDOOR_NAME } from '../deployment-network-access/reconciler.js';
import {
  platformPodPlacement, resolveAutoPlacement, tenantPodPlacementOf, type TenantPodPlacement,
} from './pod-placement.js';

/** The platform Deployments placed with platformPodPlacement(), by name. */
export const FOLLOWING_DEPLOYMENTS: readonly string[] = [FRPS_DEPLOYMENT_NAME, ZITI_PROXY_NAME, ZROK_FRONTDOOR_NAME];

/** The pod-spec fields platformPodPlacement() decides. */
export interface PodScheduling {
  readonly affinity?: k8s.V1Affinity | null;
  readonly nodeSelector?: Record<string, string> | null;
  readonly priorityClassName?: string | null;
}

export interface FollowTenant {
  readonly namespace: string;
  readonly nodeName: string | null;
  readonly storageTier: string | null;
}

export interface FollowResult {
  readonly checked: number;
  readonly patched: readonly string[];
}

interface FollowLog {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
}

/** Sorted keys, no null/undefined/empty objects: two specs that schedule alike compare equal. Pure. */
export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v === null || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v).sort()) {
    const c = canonical((v as Record<string, unknown>)[key]);
    if (c === null || c === undefined) continue;
    if (typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length === 0) continue;
    out[key] = c;
  }
  return out;
}

/** The fields of a live pod spec that platformPodPlacement() sets. Pure. */
export function schedulingOf(spec: k8s.V1PodSpec | undefined): PodScheduling {
  const a = spec?.affinity;
  return {
    affinity: a ? { nodeAffinity: a.nodeAffinity, podAffinity: a.podAffinity } : null,
    nodeSelector: spec?.nodeSelector ?? null,
    priorityClassName: spec?.priorityClassName ?? null,
  };
}

export function sameScheduling(a: PodScheduling, b: PodScheduling): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function hasHaLeftovers(live: PodScheduling): boolean {
  return Boolean(live.affinity?.podAffinity || live.affinity?.nodeAffinity);
}

/**
 * The placement to render from, or 'resolve' (an Auto Local tenant whose pod
 * carries a pin or the HA tier's preferences: its data node is needed), or
 * null (nothing to check: an Auto Local pod with no constraint was rendered
 * before the tenant had data, and its owner pins it on its next render). Pure.
 */
export function placementToCheck(t: FollowTenant, live: PodScheduling): TenantPodPlacement | 'resolve' | null {
  const p = tenantPodPlacementOf(t);
  if (p.storageTier === 'ha') return p;
  if (p.storageTier !== 'local') return null;
  if (p.nodeName) return p;
  return hasHaLeftovers(live) || Object.keys(live.nodeSelector ?? {}).length > 0 ? 'resolve' : null;
}

/**
 * Whether a resolved Auto Local placement may be applied: always when it
 * removes HA leftovers; a pin only for an unambiguous data node, so a copy in
 * flight never strips a pin the owner would put back. Pure.
 */
export function mayApplyResolved(resolved: TenantPodPlacement, live: PodScheduling): boolean {
  return resolved.nodeName !== null || hasHaLeftovers(live);
}

/** Both rule kinds of a node or pod affinity, so a merge patch replaces it whole. */
function wholeTerm(want: object | undefined | null): Record<string, unknown> | null {
  return want
    ? { requiredDuringSchedulingIgnoredDuringExecution: null, preferredDuringSchedulingIgnoredDuringExecution: null, ...want }
    : null;
}

/**
 * The merge patch (RFC 7386) that sets exactly the scheduling fields compared
 * here. A merge patch merges objects key by key, so nodeAffinity and
 * podAffinity name both rule kinds (a stale rule never survives beside the
 * new one) and a pin key the wanted selector lacks is set to null. Any other
 * affinity kind is left alone. Pure.
 */
export function schedulingPatch(live: PodScheduling, want: PodScheduling): Record<string, unknown> {
  const stale = Object.keys(live.nodeSelector ?? {}).filter((k) => !(k in (want.nodeSelector ?? {})));
  const nodeSelector = want.nodeSelector
    ? { ...Object.fromEntries(stale.map((k) => [k, null])), ...want.nodeSelector }
    : null;
  return {
    spec: {
      template: {
        spec: {
          affinity: { nodeAffinity: wholeTerm(want.affinity?.nodeAffinity), podAffinity: wholeTerm(want.affinity?.podAffinity) },
          nodeSelector,
          priorityClassName: want.priorityClassName ?? null,
        },
      },
    },
  };
}

/** Logged once per deployment and reason: a patch the API refuses is retried every pass. */
const lastFailure = new Map<string, string>();

export function resetFollowMemory(): void {
  lastFailure.clear();
}

export async function runPlatformPodsFollow(deps: {
  readonly db: Database;
  readonly k8s: K8sClients;
  readonly log: FollowLog;
}): Promise<FollowResult> {
  const { db, k8s: clients, log } = deps;
  const [rows, ...lists] = await Promise.all([
    db.select({ namespace: tenants.kubernetesNamespace, nodeName: tenants.nodeName, storageTier: tenants.storageTier })
      .from(tenants).where(isNotNull(tenants.kubernetesNamespace)),
    ...FOLLOWING_DEPLOYMENTS.map((name) => clients.apps.listDeploymentForAllNamespaces({ fieldSelector: `metadata.name=${name}` })),
  ]);
  const byNamespace = new Map((rows as Array<FollowTenant & { namespace: string | null }>)
    .filter((t): t is FollowTenant => t.namespace !== null)
    .map((t) => [t.namespace, t]));
  const deployments = lists.flatMap((l) => (l as k8s.V1DeploymentList).items ?? []);

  let checked = 0;
  const patched: string[] = [];
  for (const d of deployments) {
    const namespace = d.metadata?.namespace;
    const name = d.metadata?.name;
    const tenant = namespace ? byNamespace.get(namespace) : undefined;
    if (!namespace || !name || !tenant) continue;
    const live = schedulingOf(d.spec?.template?.spec);
    const check = placementToCheck(tenant, live);
    if (!check) continue;
    checked += 1;
    const placement = check === 'resolve'
      ? await resolveAutoPlacement(clients, namespace, tenantPodPlacementOf(tenant))
      : check;
    if (check === 'resolve' && !mayApplyResolved(placement, live)) continue;
    const want = platformPodPlacement(placement);
    if (sameScheduling(live, want)) continue;
    const key = `${namespace}/${name}`;
    try {
      await clients.apps.patchNamespacedDeployment(
        { namespace, name, body: schedulingPatch(live, want) } as unknown as Parameters<typeof clients.apps.patchNamespacedDeployment>[0],
        MERGE_PATCH,
      );
      lastFailure.delete(key);
      patched.push(key);
      log.info(`[platform-pods-follow] ${key} placed as its tenant is (${placement.storageTier ?? 'unset'} tier, ${placement.nodeName ?? 'Auto'})`);
    } catch (err) {
      const reason = (err as Error).message;
      if (lastFailure.get(key) !== reason) log.warn(`[platform-pods-follow] could not place ${key} as its tenant is, tried again next pass:`, reason);
      lastFailure.set(key, reason);
    }
  }
  return { checked, patched };
}

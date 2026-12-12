/**
 * Stopping the source cluster's pods in the PITR cutover (step 7).
 *
 * The restore discards the running primary's data, so there is no reason to
 * wait out Postgres's own shutdown. But a pod must still be stopped by the
 * kubelet, not deleted outright. A zero grace period removes the pod object at
 * once. Calico then drops the pod's network while the containers are still
 * running. When Postgres is killed a moment later, the kernel's FIN/RST to every
 * client is dropped with it. platform-api's pooled connections stay ESTABLISHED,
 * and each query sent on one is retransmitted for about 15 minutes
 * (tcp_retries2) before it fails. The pool fills with them, and the API answers
 * 500 for those 15 minutes. That outage was measured on the VM tier.
 *
 * With a short grace period the pod object stays until its containers have
 * stopped, so the pod's network stays up while they stop. Postgres closes its
 * sessions, or the kernel closes them when SIGKILL comes. Every client sees its
 * connection end within seconds, and pg drops the dead clients from its pool.
 */
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';

/** Long enough for the kubelet to stop the containers before the pod object goes. */
export const SOURCE_POD_GRACE_SECONDS = 5;
const PODS_GONE_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;

interface PodApi {
  listNamespacedPod: (a: { namespace: string; labelSelector?: string }) => Promise<unknown>;
  deleteNamespacedPod: (a: { name: string; namespace: string; gracePeriodSeconds?: number }) => Promise<unknown>;
}

interface PodListItem {
  readonly metadata?: { readonly name?: string; readonly labels?: Readonly<Record<string, string>> };
}

export interface StopSourcePodsOptions {
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface StopSourcePodsResult {
  /** Pods a delete was sent for, with the grace period. */
  readonly deleted: readonly string[];
  /** Pods force-deleted (grace 0) because they outlived the wait: a dead node, a failed delete. */
  readonly forced: readonly string[];
  /** Pods still listed at the end, or not confirmed gone because listing failed. Empty when all are gone. */
  readonly remaining: readonly string[];
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function listClusterPods(api: PodApi, namespace: string, clusterName: string): Promise<string[]> {
  const res = await api.listNamespacedPod({ namespace, labelSelector: `cnpg.io/cluster=${clusterName}` });
  const items = (res as { items?: PodListItem[] }).items ?? [];
  return items
    .filter((p) => p.metadata?.labels?.['cnpg.io/cluster'] === clusterName)
    .map((p) => p.metadata?.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0);
}

function isNotFound(err: unknown): boolean {
  const e = err as { code?: number; statusCode?: number; response?: { statusCode?: number } } | null | undefined;
  return e?.code === 404 || e?.statusCode === 404 || e?.response?.statusCode === 404;
}

/**
 * Send a delete for each pod. Returns the pods to wait for: every pod except
 * the ones already gone (404). A pod whose delete failed for another reason
 * is still waited for, and so reaches the force delete.
 */
async function deleteEach(api: PodApi, namespace: string, names: readonly string[], grace: number): Promise<{ sent: string[]; waitFor: string[] }> {
  const sent: string[] = [];
  const waitFor: string[] = [];
  for (const name of names) {
    try {
      await api.deleteNamespacedPod({ name, namespace, gracePeriodSeconds: grace });
      sent.push(name);
      waitFor.push(name);
    } catch (err) {
      if (isNotFound(err)) continue;
      console.warn(`[pitr] could not delete pod ${namespace}/${name} (grace ${grace}s): ${errText(err)}`);
      waitFor.push(name);
    }
  }
  return { sent, waitFor };
}

/** Names of `names` still listed. When the list fails, all of them, since none is proven gone. */
async function stillPresent(api: PodApi, namespace: string, clusterName: string, names: readonly string[]): Promise<string[]> {
  try {
    const present = new Set(await listClusterPods(api, namespace, clusterName));
    return names.filter((n) => present.has(n));
  } catch {
    return [...names];
  }
}

/**
 * Delete every pod of `clusterName` with {@link SOURCE_POD_GRACE_SECONDS} and wait
 * until they are gone. A pod still there when the wait runs out is force-deleted,
 * as before: on a dead node the kubelet never confirms the stop, and the new
 * same-named primary could not start. Never throws: the cutover goes on either
 * way, and the result names the pods not confirmed gone.
 */
export async function stopSourcePods(
  k8s: K8sClients,
  namespace: string,
  clusterName: string,
  opts: StopSourcePodsOptions = {},
): Promise<StopSourcePodsResult> {
  const api = k8s.core as unknown as PodApi;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? PODS_GONE_TIMEOUT_MS;

  let names: string[];
  try {
    names = await listClusterPods(api, namespace, clusterName);
  } catch (err) {
    console.warn(`[pitr] could not list the pods of ${namespace}/${clusterName}: ${errText(err)}`);
    return { deleted: [], forced: [], remaining: [] };
  }

  const { sent, waitFor } = await deleteEach(api, namespace, names, SOURCE_POD_GRACE_SECONDS);
  if (waitFor.length === 0) return { deleted: sent, forced: [], remaining: [] };

  const deadline = now() + timeoutMs;
  let remaining: string[] = [...waitFor];
  while (remaining.length > 0 && now() < deadline) {
    await sleep(POLL_MS);
    remaining = await stillPresent(api, namespace, clusterName, remaining);
  }
  if (remaining.length === 0) return { deleted: sent, forced: [], remaining: [] };

  console.warn(`[pitr] pods of ${namespace}/${clusterName} not gone ${Math.round(timeoutMs / 1000)}s after their delete, force-deleting: ${remaining.join(', ')}`);
  const forcedRun = await deleteEach(api, namespace, remaining, 0);
  return {
    deleted: sent,
    forced: forcedRun.sent,
    remaining: await stillPresent(api, namespace, clusterName, forcedRun.waitFor),
  };
}

/** One line for the restore's step log. */
export function describeStoppedPods(r: StopSourcePodsResult): string {
  const parts = [`pods stopped: ${r.deleted.length}`];
  if (r.forced.length > 0) parts.push(`force-deleted: ${r.forced.join(', ')}`);
  if (r.remaining.length > 0) parts.push(`not confirmed gone: ${r.remaining.join(', ')}`);
  return parts.join('; ');
}

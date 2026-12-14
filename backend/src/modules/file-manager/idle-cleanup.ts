import { createK8sClients, type K8sClients } from '../k8s-provisioner/k8s-client.js';
import { STRATEGIC_MERGE_PATCH } from '../../shared/k8s-patch.js';
import { STORAGE_QUIESCED_ANNOTATION } from '../../shared/scale-deployment.js';
import { LAST_ACCESS_ANNOTATION, STARTED_AT_ANNOTATION, hasLiveLease } from './lease-annotations.js';
import { withSchedulerLease, type LeaseDb } from '../../shared/scheduler-lease.js';

const IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/**
 * How often one namespace's access annotation is rewritten. Every file route
 * records an access, and each used to PATCH the Deployment — a busy file
 * browser issued one PATCH per request. Against a 10-minute idle timeout a
 * minute of granularity changes nothing.
 */
export const ACCESS_ANNOTATION_MIN_INTERVAL_MS = 60 * 1000;

// Per-process cache (reduces API server load between writes — we still
// reconcile against the Deployment annotation for cross-pod truth).
const lastAccessMap = new Map<string, number>();
/** When this replica last wrote each namespace's access annotation. */
const lastAnnotatedMap = new Map<string, number>();

/** This replica's last recorded access for `namespace` (epoch ms), 0 if none. */
export function cachedFileManagerAccess(namespace: string): number {
  return lastAccessMap.get(namespace) ?? 0;
}

/**
 * Record activity. Updates the in-process cache AND the FM Deployment
 * annotation so other platform-api replicas (each running their own
 * idle-cleanup loop) see the same access time. The annotation write
 * is fire-and-forget — a failure here would just mean another replica
 * might prematurely scale down, so we tolerate transient errors.
 */
export function recordFileManagerAccess(namespace: string, k8s?: K8sClients): void {
  const now = Date.now();
  lastAccessMap.set(namespace, now);
  if (now - (lastAnnotatedMap.get(namespace) ?? 0) < ACCESS_ANNOTATION_MIN_INTERVAL_MS) return;
  // Wrap the k8s tenant call in a try block — a missing or partially
  // mocked tenant (`k8s.apps` undefined) would otherwise throw
  // synchronously, escaping the promise's `.catch`. Real callers
  // pass a fully-shaped tenant; tests pass a mock that may not
  // implement every nested property.
  if (!k8s?.apps?.patchNamespacedDeployment) return;
  lastAnnotatedMap.set(namespace, now);
  try {
    void k8s.apps.patchNamespacedDeployment({
      name: 'file-manager',
      namespace,
      body: { metadata: { annotations: { [LAST_ACCESS_ANNOTATION]: String(now) } } },
    } as unknown as Parameters<typeof k8s.apps.patchNamespacedDeployment>[0],
      STRATEGIC_MERGE_PATCH).catch((err: unknown) => {
      // Deployment may not exist yet (first /start hasn't created
      // it), or pod may be racing the controller — either way, the
      // in-memory cache covers the current pod.
      const status = (err as { code?: number; statusCode?: number }).code
        ?? (err as { statusCode?: number }).statusCode;
      if (status !== 404) {
        console.warn(`[file-manager] last-access annotation write failed for ${namespace}:`, (err as Error).message);
      }
    });
  } catch (err) {
    console.warn(`[file-manager] last-access annotation skipped for ${namespace}:`, (err as Error).message);
  }
}

/** The file-manager Deployment fields the idle decision reads. */
export interface IdleCandidate {
  readonly metadata?: {
    readonly annotations?: Record<string, string>;
    readonly creationTimestamp?: string | Date;
  };
  readonly spec?: { readonly replicas?: number };
}

/**
 * Should the idle loop scale this file-manager to 0 now?
 *
 * ★ Never while a storage operation holds it. The hold
 * (`insula.host/storage-quiesced`) means the operation owns this Deployment's
 * replica count: quiesce scaled it down, and unquiesce scales it back to what it
 * was and then WAITS for it to become available before releasing the hold. A
 * file-manager that was up when the operation started (one look at the Files
 * page, or a disk-usage read, is enough) is idle by this loop's definition, so
 * the loop used to scale it straight back to 0 during that wait. Unquiesce then
 * waited out its full five minutes for a pod that was never coming and failed
 * the operation — a snapshot restore that had in fact succeeded was reported as
 * "A storage operation failed", with the tenant's workloads still held.
 * `ensureFileManagerRunning` already refuses to scale UP a held file-manager;
 * this is the other direction.
 *
 * `cachedLastAccessMs` is this replica's in-memory access time (0 if none).
 * Returns how long it has been idle when it is due for scale-down, else null.
 */
export function idleScaleDownDue(deploy: IdleCandidate, cachedLastAccessMs: number, now: number): number | null {
  const replicas = deploy.spec?.replicas ?? 0;
  if (replicas === 0) return null; // Already scaled down
  const annotations = deploy.metadata?.annotations ?? {};
  if (annotations[STORAGE_QUIESCED_ANNOTATION] === 'true') return null;
  // ★ Nor while platform code holds it (file-manager/lease.ts). A backup's
  // SQLite dump or a database restore execs into a file manager that had been
  // idle for days; by the access clock it is overdue, so this loop scaled it
  // down mid-exec within one tick of the scale-up. The holder hands it back.
  if (hasLiveLease(annotations, now)) return null;

  // Cross-pod truth: annotation set by recordFileManagerAccess() in any
  // platform-api replica. Falls back to the in-memory cache if the annotation
  // is missing (older Deployment, or a race where /start hasn't yet annotated).
  //
  // CRITICAL: a Deployment that was JUST created by /start has neither
  // annotation nor cache entry on replicas other than the one that handled the
  // request. Treating that as "idle since epoch" would scale it to 0
  // immediately — racing /start. Use the Deployment's own creationTimestamp as
  // the floor so a brand-new FM gets a full IDLE_TIMEOUT_MS grace window even
  // before any /status poll lands.
  //
  // A scale-up from 0 is the same moment for an existing Deployment, and gets
  // the same floor (STARTED_AT_ANNOTATION, written by the scale-up itself).
  // Without it a file manager started by platform code that records no access
  // was days idle by this clock and scaled down one tick after it came up.
  const finiteOr0 = (v: number): number => (Number.isFinite(v) ? v : 0);
  const annotated = Number(annotations[LAST_ACCESS_ANNOTATION] ?? '');
  const startedAt = Number(annotations[STARTED_AT_ANNOTATION] ?? '');
  const rawCreated = deploy.metadata?.creationTimestamp;
  const created = rawCreated instanceof Date ? rawCreated.getTime() : Date.parse(rawCreated ?? '');
  const lastAccess = Math.max(finiteOr0(annotated), cachedLastAccessMs, finiteOr0(created), finiteOr0(startedAt));
  const idleMs = now - lastAccess;
  return idleMs > IDLE_TIMEOUT_MS ? idleMs : null;
}

export interface IdleCleanupOptions {
  /**
   * When given, one replica runs the loop (lease `file-manager-idle-cleanup`).
   * The decision reads the Deployment's own access annotation, which every
   * replica writes, so any one of them sees the same truth.
   */
  readonly db?: LeaseDb;
}

/** Scale down every idle file-manager. One LIST for the whole cluster. */
export async function runIdleCleanupOnce(k8s: K8sClients, now: number = Date.now()): Promise<void> {
  // A field selector on the name returns exactly the file-manager Deployments,
  // cluster-wide, in one request — this used to list every namespace and then
  // GET `file-manager` in each tenant namespace, one request per tenant per
  // minute on every replica.
  const list = await k8s.apps.listDeploymentForAllNamespaces({ fieldSelector: 'metadata.name=file-manager' });
  const items = (list as { items?: Array<IdleCandidate & { metadata?: { namespace?: string } }> }).items ?? [];
  for (const deploy of items) {
    const ns = deploy.metadata?.namespace;
    if (!ns || !ns.startsWith('tenant-')) continue;
    try {
      const idleMs = idleScaleDownDue(deploy, lastAccessMap.get(ns) ?? 0, now);
      if (idleMs !== null) {
        console.log(`[file-manager-cleanup] Scaling down idle file-manager in ${ns} (idle for ${Math.round(idleMs / 60_000)}m)`);
        // Raw-body scale — the typed patch drops replicas:0 (serializer),
        // which silently no-op'd this idle scale-down. See
        // shared/scale-deployment.ts.
        const { scaleDeploymentReplicas } = await import('../../shared/scale-deployment.js');
        await scaleDeploymentReplicas(ns, 'file-manager', 0);
        lastAccessMap.delete(ns);
      }
    } catch {
      // Scale raced a delete or a controller — the next tick retries.
    }
  }
}

export function startIdleCleanup(
  kubeconfigPath?: string,
  intervalMs = 60_000,
  opts: IdleCleanupOptions = {},
): NodeJS.Timeout | null {
  let k8s: ReturnType<typeof createK8sClients>;
  try {
    k8s = createK8sClients(kubeconfigPath);
  } catch {
    console.warn('[file-manager-cleanup] K8s not available, skipping idle cleanup');
    return null;
  }

  console.log('[file-manager-cleanup] Starting idle cleanup (10min timeout)');

  return setInterval(async () => {
    try {
      if (opts.db) {
        await withSchedulerLease(opts.db, 'file-manager-idle-cleanup', intervalMs * 1.5, () => runIdleCleanupOnce(k8s));
      } else {
        await runIdleCleanupOnce(k8s);
      }
    } catch (err) {
      console.error('[file-manager-cleanup] Error:', err);
    }
  }, intervalMs);
}

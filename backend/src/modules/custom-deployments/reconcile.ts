// Status reconciler integration for custom deployments.
//
// Called from the existing `deployments/status-reconciler.ts` loop
// for rows with `source='custom'`. The catalog reconciler resolves
// the catalog entry's component list to figure out what Deployment
// names to check; custom deployments have exactly ONE Deployment
// per row in Phase 1 (the `deployment.name` itself), so we can skip
// that resolver entirely.
//
// Side effects per tick:
//   1. Read the k8s Deployment by name + namespace.
//   2. Translate observed readyReplicas / Pod phases to a DB status.
//   3. Capture the first scheduled node (for the "Node" admin column).
//   4. Record image-audit rows from pod.containerStatuses.

import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { deployments, tenants } from '../../db/schema.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { recordImageAudit } from './image-audit.js';
import { isNotFound } from '../../shared/k8s-errors.js';
import { notifyAdminCustomDeploymentFailed, notifyTenantCustomDeploymentFailed } from '../notifications/events.js';
import { isOomTermination, isReplacedPodRecord } from '../../lib/container-termination.js';
import { formatQuotaExceededMessage } from '../deployments/k8s-deployer.js';
import { STORAGE_QUIESCED_ANNOTATION } from '../../shared/scale-deployment.js';
import {
  customFailureDedupeKey, reportedByWorkloadHealth, stackWorkloadNames, tenantFailureDedupeKey, type Told,
} from './failure-notice.js';
import { tenantVisibleText } from '../../shared/operator-only-text.js';

const STALE_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes

/**
 * How long the ReplicaSet must keep being refused before the deployment counts
 * as failed. A refusal that clears on its own inside this window is reported
 * as `pending` with the same message, and never notifies.
 *
 * Production: a server outage moved a tenant's pods to another server, and for
 * a few seconds the pods on the dead server still counted against the tenant's
 * ResourceQuota. Four containers were reported failed (to the operator and to
 * the tenant, by email) and were running again 15 s to 6 min later; nothing
 * said so. A refusal that needs the operator lasts longer than that.
 */
export const CREATE_REFUSAL_CONFIRM_MS = 3 * 60 * 1000;

// Restarts after which a not-ready container is treated as crash-looping,
// independent of whether this snapshot caught it `waiting` or `terminated`.
// k8s enters CrashLoopBackOff around the 3rd restart; matching that avoids
// flagging a container that legitimately restarts once or twice during startup.
const CRASH_RESTART_THRESHOLD = 3;

type DbStatus = 'running' | 'stopped' | 'pending' | 'failed';

interface ReconcileOutcome {
  readonly status: DbStatus;
  readonly statusMessage: string | null;
  readonly node: string | null;
  /** The Deployment carries the storage-operation hold — see status-reconciler.ts. */
  readonly heldByStorageOp?: boolean;
  /** Creation time (epoch ms) of the oldest live pod; null when unknown. */
  readonly oldestPodCreatedAtMs?: number | null;
}

/**
 * Reconcile a single custom-deployment row against the cluster.
 * Returns the desired DB state; the caller persists it. Errors are
 * thrown so the parent reconciler can surface them in its
 * `errors[]` summary.
 */

export { stackWorkloadNames };

/** One observation for the whole stack: the first failure / pending reason, the oldest pod. Pure. */
export function mergePodObservations(observations: readonly PodObservation[]): PodObservation {
  // "Every pod is newer than X" holds for the stack only if it holds for every
  // service, so one unknown (null) makes the whole stack's unknown.
  const times = observations.map((o) => o.oldestCreatedAtMs);
  const oldest = times.some((t) => t === null) ? null : Math.min(...(times as number[]));
  return {
    node: observations.find((o) => o.node)?.node ?? null,
    failureReason: observations.find((o) => o.failureReason)?.failureReason ?? null,
    pendingReason: observations.find((o) => o.pendingReason)?.pendingReason ?? null,
    oldestCreatedAtMs: observations.length === 0 ? null : oldest,
  };
}

export async function reconcileCustomRow(
  db: Database,
  k8s: K8sClients,
  row: typeof deployments.$inferSelect,
  namespace: string,
): Promise<ReconcileOutcome> {
  const names = stackWorkloadNames(row);
  const workloads = await Promise.all(names.map((n) => readDeploymentSafe(k8s, namespace, n)));

  if (workloads.some((w) => w === null)) {
    // A Deployment not found in the cluster — either we've just
    // created the DB row and the k8s apply is in flight, or
    // someone deleted the underlying object out-of-band.
    if (row.status === 'deploying' || row.status === 'pending') {
      const age = Date.now() - row.updatedAt.getTime();
      if (age > STALE_TIMEOUT_MS) {
        return {
          status: 'failed',
          statusMessage: 'k8s Deployment was not created within 60 minutes.',
          node: null,
        };
      }
      return { status: row.status as DbStatus, statusMessage: row.statusMessage, node: null };
    }
    return { status: 'failed', statusMessage: 'k8s Deployment is missing.', node: null };
  }
  const present = workloads as K8sDeploymentLike[];

  const counts = present.map((w) => ({ ready: w.status?.readyReplicas ?? 0, desired: w.spec?.replicas ?? 1 }));
  const allRunning = counts.every((c) => c.desired > 0 && c.ready >= c.desired);
  const allStopped = counts.every((c) => c.desired === 0);

  // Capture host node + run audit in parallel with the status read —
  // both are read-only ops and don't depend on the reconcile outcome.
  //
  // The audit must not break reconciliation, but it must not fail SILENTLY
  // either: this was `.catch(() => 0)`, and it swallowed a unique-constraint
  // violation on every 15-second tick for weeks. The symptom surfaced far away
  // — a `:latest` container permanently showing "unknown" update status — with
  // nothing in the logs connecting the two. Log it; keep going.
  const [podObservation] = await Promise.all([
    Promise.all(names.map((n) => readFirstPodObservation(k8s, namespace, n))).then(mergePodObservations),
    recordImageAudit(db, k8s, row.id, namespace, row.name).catch((err: unknown) => {
      console.warn(
        `[custom-deployments] image audit failed for ${row.id} (${row.name}): `
        + `${err instanceof Error ? err.message : String(err)} — `
        + 'update status for moving tags will read "unknown" until this succeeds',
      );
      return 0;
    }),
  ]);

  // If the Deployment is at-or-above desired replicas, it's running.
  // If there are SOME ready replicas, it's progressing. Zero ready
  // and at least one Pod in CrashLoopBackOff / ImagePullBackOff is a
  // failure.
  let status: DbStatus;
  let statusMessage: string | null = null;
  if (allRunning) {
    status = 'running';
  } else if (podObservation.failureReason) {
    status = 'failed';
    statusMessage = podObservation.failureReason;
  } else if (allStopped) {
    status = 'stopped';
  } else {
    status = 'pending';
    statusMessage = podObservation.pendingReason ?? null;

    // Every reason above is read off a POD. When the ReplicaSet is refused
    // permission to CREATE the pod — exceeded ResourceQuota, a LimitRange
    // floor/ceiling, Pod Security admission — no Pod object ever exists, so
    // both pod-derived reasons are null and this lands on bare `pending`
    // with NO message. The deployment then sits silent until the 60-minute
    // staleness timeout reports the uninformative "no progress".
    //
    // Observed on production: a custom container was started
    // whose spec asked for the tenant's entire CPU allowance while a sibling
    // held part of it. The ReplicaSet logged FailedCreate every few seconds;
    // the panel showed no error, no timeout and no feedback of any kind.
    //
    // The catalog reconciler has always read this (k8s-deployer.ts, the
    // FailedCreate/ReplicaSet event scan) — this gives custom deployments
    // the same eyes, reusing its quota-message formatter verbatim.
    //
    // Reported as `failed`, not `pending`: admission refusals do not clear
    // on their own. Something has to change — the request, the quota, or a
    // neighbour — and the operator is the one who has to do it.
    //
    // Only once the refusal has PERSISTED (CREATE_REFUSAL_CONFIRM_MS): one that
    // clears by itself — the quota still holding a moved pod for a few
    // seconds — stays `pending`, with its reason shown.
    if (!statusMessage) {
      let refusal: CreateRefusal | null = null;
      for (const n of names) {
        refusal = await readReplicaCreateRefusal(k8s, namespace, n);
        if (refusal) break;
      }
      if (refusal) {
        status = refusalConfirmed(refusal, Date.now()) ? 'failed' : 'pending';
        statusMessage = refusal.message;
      }
    }

    // Staleness escalation — same shape as the catalog reconciler.
    if (status === 'pending' && (row.status === 'pending' || row.status === 'deploying')) {
      const age = Date.now() - row.updatedAt.getTime();
      if (age > STALE_TIMEOUT_MS) {
        status = 'failed';
        statusMessage = `Timed out after 60 minutes: ${statusMessage ?? 'no progress'}`;
      }
    }
  }

  return {
    status,
    statusMessage,
    node: podObservation.node,
    heldByStorageOp: present.some((w) => w.metadata?.annotations?.[STORAGE_QUIESCED_ANNOTATION] === 'true'),
    oldestPodCreatedAtMs: podObservation.oldestCreatedAtMs,
  };
}

interface PodObservation {
  readonly node: string | null;
  readonly failureReason: string | null;
  readonly pendingReason: string | null;
  /**
   * Creation time (epoch ms) of the oldest live pod — null when there is none,
   * or when any live pod's is unknown ("every pod is newer than X" cannot be
   * claimed about a pod without a timestamp).
   */
  readonly oldestCreatedAtMs: number | null;
}

/** Why a ReplicaSet could not CREATE a Pod, and since when. */
export interface CreateRefusal {
  readonly message: string;
  /** When the refusal began (epoch ms); null when Kubernetes did not say. */
  readonly sinceMs: number | null;
}

/**
 * True once a refusal has lasted CREATE_REFUSAL_CONFIRM_MS. An unknown start
 * counts as confirmed: without a clock the monitor errs towards alerting. Pure.
 */
export function refusalConfirmed(refusal: CreateRefusal, nowMs: number): boolean {
  return refusal.sinceMs === null || nowMs - refusal.sinceMs >= CREATE_REFUSAL_CONFIRM_MS;
}

/** Epoch ms of a Kubernetes timestamp (a Date from the typed client, a string from a raw read). */
function timeMs(t: string | Date | undefined | null): number | null {
  if (!t) return null;
  const ms = new Date(t).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * An event older than this no longer describes the ReplicaSet: the controller
 * re-emits FailedCreate on every retry (with backoff), so a refusal that is
 * still happening has a recent `lastTimestamp`.
 */
const EVENT_CURRENT_MS = 10 * 60 * 1000;

/**
 * Why a ReplicaSet could not CREATE a Pod, and since when, or null if it could.
 *
 * Pod-derived diagnostics have a blind spot: an admission refusal (exceeded
 * ResourceQuota, a LimitRange bound, Pod Security) means no Pod object is ever
 * created, so there is nothing to inspect. Kubernetes records it on the
 * ReplicaSet instead — as a `ReplicaFailure` condition and a `FailedCreate`
 * event — and that is the only place the reason exists.
 *
 * Reads the condition first (it is the current state, and survives after the
 * event's TTL expires; its lastTransitionTime is when the refusal began),
 * falling back to the event (firstTimestamp) for older API behaviour.
 * Quota messages get the same operator-friendly formatting the catalog
 * reconciler already applies.
 *
 * Best-effort: a diagnostic read must never fail a reconcile tick, so any
 * error yields null and the caller keeps its existing verdict.
 */
export async function readReplicaCreateRefusal(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
  nowMs: number = Date.now(),
): Promise<CreateRefusal | null> {
  const describe = (raw: string): string =>
    raw.includes('exceeded quota') ? formatQuotaExceededMessage(raw) : raw;

  try {
    const rsList = await k8s.apps.listNamespacedReplicaSet({ namespace }) as unknown as {
      items?: Array<{
        metadata?: { name?: string };
        spec?: { replicas?: number };
        status?: {
          conditions?: Array<{ type?: string; status?: string; message?: string; lastTransitionTime?: string | Date }>;
        };
      }>;
    };
    // Only ReplicaSets this Deployment currently wants pods from. Scaled-down
    // historical RSs keep stale conditions forever and would resurrect an old
    // failure long after it stopped applying.
    const active = (rsList.items ?? []).filter(
      rs => (rs.metadata?.name ?? '').startsWith(`${deploymentName}-`) && (rs.spec?.replicas ?? 0) > 0,
    );
    for (const rs of active) {
      const cond = (rs.status?.conditions ?? []).find(
        c => c.type === 'ReplicaFailure' && c.status === 'True' && c.message,
      );
      if (cond?.message) return { message: describe(cond.message), sinceMs: timeMs(cond.lastTransitionTime) };
    }
  } catch (err: unknown) {
    // The event scan below still finds the refusal, but its start time is the
    // first refusal Kubernetes merged into the event: a repeat within the
    // event's hour is confirmed at once. Say so rather than degrade silently.
    console.warn(
      `[custom-deployments] cannot read ReplicaSets in ${namespace} (${err instanceof Error ? err.message : String(err)}) — `
      + 'judging a create refusal by FailedCreate events, whose start time may be an earlier refusal\'s',
    );
  }

  try {
    const events = await k8s.core.listNamespacedEvent({ namespace }) as unknown as {
      items?: Array<{
        reason?: string;
        message?: string;
        involvedObject?: { kind?: string; name?: string };
        firstTimestamp?: string | Date;
        lastTimestamp?: string | Date;
        eventTime?: string | Date;
      }>;
    };
    const failed = (events.items ?? []).find((e) => {
      if (e.reason !== 'FailedCreate' || e.involvedObject?.kind !== 'ReplicaSet') return false;
      if (!(e.involvedObject?.name ?? '').startsWith(`${deploymentName}-`) || !e.message) return false;
      const last = timeMs(e.lastTimestamp ?? e.eventTime);
      return last === null || nowMs - last <= EVENT_CURRENT_MS;
    });
    return failed?.message
      ? { message: describe(failed.message), sinceMs: timeMs(failed.firstTimestamp ?? failed.eventTime) }
      : null;
  } catch {
    return null;
  }
}

export async function readFirstPodObservation(
  k8s: K8sClients,
  namespace: string,
  deploymentName: string,
): Promise<PodObservation> {
  type PodListItem = {
    // metadata.deletionTimestamp + status.reason are the pod-level markers
    // isReplacedPodRecord() reads. Omitting either compiles fine and silently
    // restores the node-reboot false positive — see lib/container-termination.ts.
    // creationTimestamp is a Date from the typed client, a string from a raw read.
    metadata?: { deletionTimestamp?: string; creationTimestamp?: string | Date };
    spec?: { nodeName?: string };
    status?: {
      phase?: string;
      reason?: string;
      containerStatuses?: Array<{
        name?: string;
        state?: {
          waiting?: { reason?: string; message?: string };
          terminated?: { reason?: string; message?: string; exitCode?: number };
        };
        lastState?: {
          terminated?: { reason?: string; message?: string; exitCode?: number };
        };
        ready?: boolean;
        restartCount?: number;
      }>;
      conditions?: Array<{ type?: string; status?: string; message?: string }>;
    };
  };
  let pods: { items?: PodListItem[] };
  try {
    pods = (await k8s.core.listNamespacedPod({
      namespace,
      labelSelector: `app=${deploymentName}`,
    } as Parameters<typeof k8s.core.listNamespacedPod>[0])) as unknown as { items?: PodListItem[] };
  } catch {
    return { node: null, failureReason: null, pendingReason: null, oldestCreatedAtMs: null };
  }

  let node: string | null = null;
  let failureReason: string | null = null;
  let pendingReason: string | null = null;
  let oldestCreatedAtMs: number | null = null;
  let creationKnown = true;
  for (const pod of pods.items ?? []) {
    // Skip dead pod OBJECTS the ReplicaSet has already replaced. A node-reboot
    // corpse keeps its exit-137 container status for as long as terminated-pod
    // GC lets it (default 12500 pods), and reading it reported healthy 1/1
    // production workloads as OOM-killed. The live replica's own
    // state carries a real crash.
    if (isReplacedPodRecord({
      phase: pod.status?.phase,
      reason: pod.status?.reason,
      deletionTimestamp: pod.metadata?.deletionTimestamp,
    })) continue;
    const rawCreated = pod.metadata?.creationTimestamp;
    const createdMs = rawCreated instanceof Date ? rawCreated.getTime()
      : rawCreated !== undefined ? Date.parse(rawCreated) : Number.NaN;
    if (!Number.isFinite(createdMs)) creationKnown = false;
    else if (oldestCreatedAtMs === null || createdMs < oldestCreatedAtMs) oldestCreatedAtMs = createdMs;
    if (!node && pod.spec?.nodeName) node = pod.spec.nodeName;
    for (const cs of pod.status?.containerStatuses ?? []) {
      const name = cs.name ?? 'container';
      const waitingReason = cs.state?.waiting?.reason;
      // A crash-looping container alternates between `terminated` (just exited)
      // and `waiting` (CrashLoopBackOff). The reconcile takes ONE snapshot, so
      // relying on the instantaneous reason misses the crash whenever it samples
      // the `terminated` half — the status then fell through to 'pending' and the
      // UI showed "Starting…" forever. Read the
      // termination from state OR lastState, and treat restartCount as the
      // deterministic crash-loop signal so detection no longer depends on timing.
      const terminated = cs.state?.terminated ?? cs.lastState?.terminated;
      const restarts = cs.restartCount ?? 0;

      if (isOomTermination(terminated)) {
        // Check OOM FIRST: an out-of-memory crash-loop shows waiting=CrashLoopBackOff
        // too, but "OOMKilled" is the actionable diagnosis (raise the memory limit),
        // so it must win over the generic backoff message. Classified via the shared
        // helper because the kubelet reports SOME cgroup OOM kills as
        // {exitCode:137, reason:"Error"} — see lib/container-termination.ts.
        failureReason = `${name}: OOMKilled (restart count ${restarts})`;
      } else if (waitingReason && (waitingReason.includes('Err') || waitingReason.includes('BackOff'))) {
        // Explicit CrashLoopBackOff / ImagePullBackOff / ErrImagePull.
        failureReason = `${name}: ${waitingReason} — ${cs.state?.waiting?.message ?? ''}`.trim();
      } else if (!cs.ready && restarts >= CRASH_RESTART_THRESHOLD) {
        // Sampled mid-crash (terminated) or between backoffs: a container that
        // has restarted this many times and still isn't ready is crash-looping,
        // whatever state this snapshot caught. Name the exit code/reason so the
        // operator has something to act on.
        const detail = terminated?.exitCode != null
          ? `last exit ${terminated.exitCode}${terminated.reason ? ` (${terminated.reason})` : ''}`
          : 'repeatedly restarting';
        failureReason = `${name}: CrashLoopBackOff — ${detail}, ${restarts} restarts`;
      } else if (waitingReason && !cs.ready) {
        // ContainerCreating / PodInitializing — genuinely still starting.
        pendingReason = `${name}: ${waitingReason}`;
      }
    }
  }
  return { node, failureReason, pendingReason, oldestCreatedAtMs: creationKnown ? oldestCreatedAtMs : null };
}

interface K8sDeploymentLike {
  metadata?: { annotations?: Record<string, string> };
  status?: { readyReplicas?: number };
  spec?: { replicas?: number };
}

async function readDeploymentSafe(
  k8s: K8sClients,
  namespace: string,
  name: string,
): Promise<K8sDeploymentLike | null> {
  try {
    return (await k8s.apps.readNamespacedDeployment({ name, namespace })) as unknown as K8sDeploymentLike;
  } catch (err) {
    if (err instanceof Error && err.message.includes('HTTP-Code: 404')) return null;
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Notifications carry the start of a long reason; the tab shows it whole. Pure. */
export function capReason(text: string, max = 400): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** A reason as one sentence: trimmed, ending in exactly one full stop (or ? / !). Pure. */
export function asSentence(text: string): string {
  const t = text.trim().replace(/[.\s]+$/, '');
  if (!t) return t;
  return /[!?…]$/.test(t) ? t : `${t}.`;
}

/** Apply the reconcile outcome to the DB row. Idempotent — no-op
 *  when nothing changed. */
export async function applyReconcileOutcome(
  db: Database,
  rowId: string,
  current: typeof deployments.$inferSelect,
  outcome: ReconcileOutcome,
): Promise<boolean> {
  const nodeChanged = outcome.node !== (current.currentNodeName ?? null);
  const statusChanged = outcome.status !== current.status;
  const messageChanged = outcome.statusMessage !== (current.statusMessage ?? null);
  if (!nodeChanged && !statusChanged && !messageChanged) return false;
  await db.update(deployments)
    .set({
      status: outcome.status,
      statusMessage: outcome.statusMessage,
      currentNodeName: outcome.node,
    })
    .where(eq(deployments.id, rowId));

  // Notify the operator when a deployment ENTERS the failed state. Fires on the
  // transition (was-not-failed -> failed) so a container that keeps restarting
  // for the same reason does not spam; the dedupeKey (id + reason) also re-alerts
  // only when the failure reason itself changes. Best-effort: a notification
  // hiccup must never break the reconcile tick.
  if (outcome.status === 'failed' && current.status !== 'failed') {
    try {
      // One outage, one notice (failure-notice.ts): a copy workload-health's
      // "workloads down" already delivered during this break is not sent again.
      // A failed read sends both: a second notice beats none.
      let told: Told = { admin: false, tenant: false };
      try {
        told = await reportedByWorkloadHealth(db, current);
      } catch (err) {
        console.warn(`[custom-deployments] could not read whether workload-health reported ${current.name} down `
          + `(${err instanceof Error ? err.message : String(err)}); sending its failure notice`);
      }
      if (told.admin || told.tenant) {
        console.info(`[custom-deployments] ${current.name} failed; workload-health already told `
          + `${told.admin && told.tenant ? 'the operator and the tenant' : told.admin ? 'the operator' : 'the tenant'}, not again`);
      }
      const [t] = await db.select({ name: tenants.name })
        .from(tenants)
        .where(eq(tenants.id, current.tenantId))
        .limit(1);
      // One sentence, so the templates can follow it with the next one ("…the
      // plan.. It keeps restarting" was the old admin text).
      const reason = asSentence(outcome.statusMessage ?? 'no diagnostic reason reported');
      // dedupe_key is varchar(128): NEVER inline the full reason (it can exceed
      // that and make the delivery INSERT throw, which dispatchSafe swallows — the
      // notification then vanishes silently). Key on the deployment + a short hash
      // of the reason so identical repeats dedupe while a NEW failure reason (or a
      // recovery→failure) re-alerts.
      const reasonHash = createHash('sha1').update(reason).digest('hex').slice(0, 12);
      if (!told.admin) {
        await notifyAdminCustomDeploymentFailed(
          db,
          current.tenantId,
          { tenantLabel: t?.name ?? current.tenantId, deploymentName: current.name, reason },
          customFailureDedupeKey(rowId, reasonHash),
        );
      }
      // The tenant's own container: they are told too, with the reason the
      // Custom Containers tab shows them (operator-only detail cut).
      if (!told.tenant) {
        await notifyTenantCustomDeploymentFailed(
          db,
          current.tenantId,
          {
            deploymentName: current.name,
            reason: asSentence(capReason(tenantVisibleText(outcome.statusMessage ?? 'no reason was reported'))),
          },
          tenantFailureDedupeKey(rowId, reasonHash),
        );
      }
    } catch (err) {
      // status is already persisted; the notification is advisory.
      console.warn(`[custom-deployments] failure notice for ${current.name} not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return true;
}

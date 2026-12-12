import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { checkLonghornBudgetForRecovery } from './longhorn-budget-preflight.js';
import { stopSourcePods, describeStoppedPods } from './source-pods.js';
import { ApiError } from '../../shared/errors.js';
import type { Database } from '../../db/index.js';
import { MERGE_PATCH, JSON_PATCH } from '../../shared/k8s-patch.js';
import { execInPod, type ExecResult } from '../../shared/k8s-exec.js';
import { notifications, users, platformSettings } from '../../db/schema.js';
import { inArray, eq } from 'drizzle-orm';

/**
 * Snapshot-only Postgres PITR — restore a CNPG cluster from a Longhorn
 * snapshot, optionally with WAL replay forward to a sub-hour target,
 * then auto-promote (replace the source cluster).
 *
 * Architecture: the route handler returns 202 immediately after
 * creating a one-shot Kubernetes Job (createPitrJob below) that runs
 * the orchestration in a dedicated pod. Decouples the orchestration
 * from the platform-api process — critical because during cutover
 * (postgres briefly unreachable), platform-api's pg connection pool
 * retries saturate the Node event loop, /healthz can't respond, and
 * k8s liveness probe SIGKILLs the pod mid-orchestration. The Job pod
 * has no postgres-readiness dependency and survives the window
 * cleanly.
 *
 * Flow (~5–10 min wall-clock, runs inside the Job pod):
 *
 *   1. Pre-flight: membership, snapshot freshness, WAL coverage, lock
 *   2. Wrap the Longhorn snapshot as a Pre-provisioned VolumeSnapshot
 *   3. Bootstrap a TEMP CNPG Cluster from the VolumeSnapshot
 *   4. Wait for temp cluster healthy + run psql sanity probes
 *   5. Quiesce Stalwart (scale to 0); platform-api stays running
 *      (Job runs in its own pod — no self-kill risk)
 *   6. Snapshot the temp cluster's primary PVC
 *   7. Delete source Cluster (PVCs survive: reclaimPolicy=Retain)
 *   8. Re-create source Cluster CR with the same name, bootstrap from
 *      the temp's snapshot (so all downstream connection strings keep
 *      working). Original source PVCs stay around as fallback.
 *   9. Wait healthy; restore consumer scale
 *  10. Cleanup: delete temp cluster, VolumeSnapshot, wrapper content
 *  11. Audit log + admin notification
 *
 * If step 8 fails after step 7 deleted the source, automatic recovery
 * re-creates the original Cluster CR pointing at the source PVCs that
 * Retain kept around — net effect: no data loss, just downtime.
 *
 * The whole flow holds an in-process lock so concurrent PITR operations
 * AND general writes touching postgres are blocked. Released via
 * onFinally.
 */

export const PG_RESTORE_LOCK = Symbol('postgres-restore-lock');

// Two-tier lock:
//   - In-memory `activeRestore` is the fast-path checked by the write-lock
//     middleware (zero DB round-trip on every request).
//   - DB-backed `pg_pitr_in_progress` row is the crash-safe marker. Set
//     just before the destructive cutover (delete-source) and cleared on
//     successful unwind. On platform-api startup, recoverInterruptedRestore
//     reads it and emits a high-severity admin notification — the cluster
//     is in an indeterminate state and needs human inspection.
let activeRestore: { readonly startedAt: Date; readonly snapshot: string } | null = null;

const PITR_LOCK_KEY = 'pg_pitr_in_progress';

/**
 * How long an in-memory lock may outlive an ABSENT DB row before it is treated
 * as stale. Only has to exceed the acquire window — the single writePersistedLock
 * INSERT between setting the in-memory flag and persisting it. Exported for tests.
 */
export const STALE_IN_MEMORY_LOCK_MS = 30_000;

interface PersistedLock {
  readonly startedAt: string;
  readonly snapshot: string;
  readonly clusterNamespace: string;
  readonly clusterName: string;
  readonly tempClusterName: string;
  /** Name of the k8s Job running the orchestration (set by the route
   * handler when it creates the Job). recoverInterruptedRestore uses
   * this to locate + delete an orphan Job at startup. */
  readonly jobName?: string;
  // 'preflight' = orchestration started but source not yet deleted.
  //   Crash here is benign — recoverInterruptedRestore just clears
  //   the lock; no source data was touched.
  // 'cutover'   = source has been deleted (PVCs are reclaimPolicy=
  //   Retain so data survives) but recreate is in flight. Crash here
  //   needs operator attention.
  // 'cleanup'   = recreate succeeded, only temp resources remain.
  readonly phase: 'preflight' | 'cutover' | 'rebuilding' | 'cleanup';
  // Captured at preflight from pre.cluster.spec.bootstrap.initdb.
  // recoverInterruptedRestore uses this to normalize the rebuilt
  // source cluster's spec.bootstrap (set bootstrap=initdb, recovery=
  // null) when the orchestration dies before its own step 8b runs.
  // Without this, the rebuilt cluster CR keeps spec.bootstrap.recovery
  // and Flux's apply of the original git manifest (initdb) is rejected
  // by CNPG's webhook ("Too many bootstrap types specified") forever.
  readonly originalInitdb?: unknown;
  // True when the orchestration suspended Flux's `platform` Kustomization
  // for the cutover window (see suspendFluxKustomization). Persisted so
  // recoverInterruptedRestore can resume Flux on next platform-api boot
  // if the orchestration crashed between suspend and the finally-block
  // resume — otherwise Flux stays suspended forever and no manifest
  // changes (storage, ingress, scaling) propagate.
  readonly fluxSuspended?: boolean;
  // The Kustomization the orchestration suspended. The recovery runs in
  // platform-api, whose PITR_FLUX_KS_* may differ from the Job's (an edit
  // to the Deployment while the restore ran): it resumes this one. Absent
  // in a lock written before it existed — the recovery's own setting then.
  readonly fluxTarget?: FluxTarget;
  /** P4b — append-only list of completed steps with
   *  elapsedMs + detail. Persisted after every steps.push() in the
   *  orchestrator so the wizard's live progress modal can render
   *  the timeline by polling /admin/postgres-restore/status. On
   *  orchestrator crash this is the only forensic record of how
   *  far the restore got. */
  readonly progressSteps?: ReadonlyArray<PitrStep>;
  /** P4b — the currently-running step. Set by markInFlight before
   *  long-running orchestrator phases (temp-healthy, recreate-
   *  source, etc.); cleared by the next progressSteps push. Lets
   *  the wizard show a running-clock for in-flight steps that
   *  don't otherwise emit progress. */
  readonly progressInFlight?: { readonly step: string; readonly startedAt: string };
}

// Flux Kustomization that owns the platform manifests. Always patched in
// flux-system. The default name `platform` matches what bootstrap.sh
// installs; an operator-overridden Kustomization can be flagged via the
// PITR_FLUX_KS_NAME env var (e.g. for a forked deployment).
const FLUX_KS_GROUP = 'kustomize.toolkit.fluxcd.io';
const FLUX_KS_VERSION = 'v1';
const FLUX_KS_PLURAL = 'kustomizations';
const FLUX_KS_NAMESPACE = process.env.PITR_FLUX_KS_NAMESPACE || 'flux-system';
const FLUX_KS_NAME = process.env.PITR_FLUX_KS_NAME || 'platform';

interface FluxTarget {
  readonly namespace: string;
  readonly name: string;
}
const CONFIGURED_FLUX_TARGET: FluxTarget = { namespace: FLUX_KS_NAMESPACE, name: FLUX_KS_NAME };

/**
 * Suspend the platform Flux Kustomization for the duration of the PITR
 * cutover. Without this, Flux's 5-min reconcile races our delete-source
 * step and re-creates the cluster from git's bootstrap.initdb manifest
 * BEFORE step 8 recreate-source runs — recreate then HTTP-409s and the
 * source comes up with an empty DB.
 *
 * Returns true if suspend succeeded, false if the Kustomization is not
 * present (best-effort: PITR proceeds anyway). Throws on any other error
 * so the orchestration aborts before destroying source data.
 */
async function suspendFluxKustomization(k8s: K8sClients): Promise<boolean> {
  try {
    await patchCustomMerge(k8s, {
      group: FLUX_KS_GROUP, version: FLUX_KS_VERSION,
      namespace: FLUX_KS_NAMESPACE, plural: FLUX_KS_PLURAL, name: FLUX_KS_NAME,
      body: { spec: { suspend: true } },
    });
    return true;
  } catch (err) {
    const code = (err as { code?: number; statusCode?: number }).code ?? (err as { statusCode?: number }).statusCode;
    if (code === 404) {
      // No Flux Kustomization installed (dev cluster, hand-applied
      // manifests, etc.) — nothing to suspend, nothing to race.
      return false;
    }
    throw err;
  }
}

/**
 * Resume the platform Flux Kustomization. Best-effort — failure here is
 * logged via step trace but does not throw, so a failed resume cannot
 * mask the orchestration's actual outcome. Operator can resume manually
 * via `flux resume kustomization platform -n flux-system`.
 */
async function resumeFluxKustomization(k8s: K8sClients, target: FluxTarget = CONFIGURED_FLUX_TARGET): Promise<void> {
  await patchCustomMerge(k8s, {
    group: FLUX_KS_GROUP, version: FLUX_KS_VERSION,
    namespace: target.namespace, plural: FLUX_KS_PLURAL, name: target.name,
    body: { spec: { suspend: false } },
  });
}

async function writePersistedLock(db: Database, payload: PersistedLock): Promise<void> {
  await db
    .insert(platformSettings)
    .values({ key: PITR_LOCK_KEY, value: JSON.stringify(payload) })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value: JSON.stringify(payload) } });
}

async function clearPersistedLock(db: Database): Promise<void> {
  await db.delete(platformSettings).where(eq(platformSettings.key, PITR_LOCK_KEY)).catch(() => undefined);
}

async function readPersistedLock(db: Database): Promise<PersistedLock | null> {
  const rows = await db.select().from(platformSettings).where(eq(platformSettings.key, PITR_LOCK_KEY)).limit(1);
  if (rows.length === 0) return null;
  try { return JSON.parse(rows[0].value) as PersistedLock; } catch { return null; }
}

export function isPostgresRestoreInProgress(): { readonly inProgress: boolean; readonly startedAt?: Date; readonly snapshot?: string } {
  if (!activeRestore) return { inProgress: false };
  return { inProgress: true, startedAt: activeRestore.startedAt, snapshot: activeRestore.snapshot };
}

/**
 * Cluster-wide lock check used by the write-lock middleware. Combines
 * the in-memory lock (this replica's) AND the DB-backed lock (any
 * replica's, set during the destructive cutover). With multiple
 * platform-api replicas, only the replica running the orchestration
 * has the in-memory lock — but every replica must reject writes once
 * any replica has reached the cutover. The DB lock is the single
 * source of truth across replicas during the dangerous phase.
 */
export async function isPostgresRestoreInProgressClusterWide(
  db: Database,
): Promise<{
  readonly inProgress: boolean;
  readonly startedAt?: Date;
  readonly snapshot?: string;
  readonly source: 'in-memory' | 'db' | 'none';
  /** P4b: append-only step log persisted by the orchestrator. */
  readonly progressSteps?: ReadonlyArray<PitrStep>;
  /** P4b: the currently-running long step (set before, cleared after). */
  readonly progressInFlight?: { readonly step: string; readonly startedAt: string };
  /** P4b: derived from the persisted lock phase. Useful banner copy. */
  readonly phase?: 'preflight' | 'cutover' | 'rebuilding' | 'cleanup';
}> {
  // Distinguish "the DB says there is no lock" from "the DB could not be read".
  // They mean opposite things here and a bare .catch(() => null) conflates them:
  // during the cutover the source cluster is deleted, so the read FAILS exactly
  // when the in-memory flag is the only guard left. Absence is authoritative
  // only when the read succeeded.
  let persisted: PersistedLock | null = null;
  let persistedReadOk = true;
  try {
    persisted = await readPersistedLock(db);
  } catch {
    persistedReadOk = false;
  }

  // Self-heal a stale in-memory lock.
  //
  // The orchestration runs in a k8s JOB — a separate process. It clears the
  // DB row when it finishes, but platform-api's `activeRestore` was set by the
  // ROUTE HANDLER and can only be cleared by that process, which never happens
  // on the success path. The DB row is the cross-process channel, and this
  // function's own contract says so ("The DB lock is the single source of truth
  // across replicas") — but the in-memory branch below used to be checked first
  // and won unconditionally, so a completed restore left every replica claiming
  // inProgress forever.
  //
  // Observed on DEV: promote finished in ~71s with every step ok, and
  // /status still reported inProgress=true 40+ min later with source=in-memory
  // while pg_pitr_in_progress was ABSENT. Because the write-lock middleware
  // calls this on EVERY non-GET request, that stale flag then 503'd unrelated
  // admin operations cluster-wide (waf-crowdsec failed 4 assertions on
  // RESTORE_IN_PROGRESS). Only restarting platform-api cleared it; there is no
  // operator-facing release endpoint, and the PITR watchdog does not cover this
  // case (it requires FailedCreate events and no Succeeded pods — i.e. the
  // "pod never ran" case, the opposite of this one).
  //
  // The age guard preserves the acquire window: acquirePitrLockOrThrow sets the
  // in-memory flag and then awaits writePersistedLock, so a status check landing
  // between the two legitimately sees in-memory-set + row-absent. That window is
  // a single INSERT; STALE_IN_MEMORY_LOCK_MS is orders of magnitude wider.
  if (
    activeRestore
    && persistedReadOk
    && !persisted
    && Date.now() - activeRestore.startedAt.getTime() > STALE_IN_MEMORY_LOCK_MS
  ) {
    activeRestore = null;
  }

  if (activeRestore) {
    return {
      inProgress: true,
      startedAt: activeRestore.startedAt,
      snapshot: activeRestore.snapshot,
      source: 'in-memory',
      ...(persisted?.progressSteps ? { progressSteps: persisted.progressSteps } : {}),
      ...(persisted?.progressInFlight ? { progressInFlight: persisted.progressInFlight } : {}),
      ...(persisted?.phase ? { phase: persisted.phase } : {}),
    };
  }
  if (persisted) {
    return {
      inProgress: true,
      startedAt: new Date(persisted.startedAt),
      snapshot: persisted.snapshot,
      source: 'db',
      ...(persisted.progressSteps ? { progressSteps: persisted.progressSteps } : {}),
      ...(persisted.progressInFlight ? { progressInFlight: persisted.progressInFlight } : {}),
      ...(persisted.phase ? { phase: persisted.phase } : {}),
    };
  }
  return { inProgress: false, source: 'none' };
}

/**
 * Atomically acquire the PITR lock for the route handler.
 *
 * Race-safe: the cluster-wide check is followed by a SYNCHRONOUS
 * in-memory set with no awaitable operation between them, so two
 * concurrent POSTs in the same Node event-loop tick cannot both
 * succeed. The DB write happens after the in-memory set; if it
 * fails, we release the in-memory lock so we don't leave a stuck
 * state.
 *
 * Throws Error with .code=409 if a restore is already in progress.
 *
 * Used by the route handler so the route can return 202 immediately
 * AFTER the lock is durably set, avoiding the prior race where
 * `void promotePostgresFromSnapshot(...)` returned 202 before its
 * own first await reached the lock-write.
 */
/**
 * Release the PITR lock held by acquirePitrLockOrThrow. Used by the
 * route handler to roll back the lock if Job creation fails (so the
 * lock isn't stuck holding writes blocked forever for a Job that
 * never started). Once the Job is successfully created, the orchestration's
 * own finally block in promotePostgresFromSnapshot owns the release.
 *
 * Always succeeds — best-effort; clears both in-memory and DB lock.
 */
/**
 * Optional taskKind override. PITR routes use 'postgres.pitr' (default),
 * but the barman-restore promote flow registers chips with
 * 'postgres.barman-promote' — releasePitrLock must finalize the right
 * chip when rolling back a promote. Phase 3.1 follow-up.
 */
/**
 * Release the PITR lock.
 *
 * follow-up (sc1b harness regression): when called with
 * `expectedSnapshot` (the snapshot name THIS caller acquired the lock
 * for), the helper FIRST checks the persisted lock's snapshot field
 * matches before clearing. If a different snapshot is held, the lock
 * belongs to a NEWER PITR job + this caller (typically the watchdog
 * cleaning up an OLD stuck Job) must NOT clear it. Without this, the
 * watchdog stale-Job sweep was wiping the active lock of a fresh PITR
 * run, causing pitr-job to fail-fast with "PITR_LOCK_HELD=true but no
 * persisted lock".
 *
 * Callers WITHOUT expectedSnapshot (the orchestrator's own finally
 * block, route-handler error paths) retain the original unconditional
 * clear behavior — those are guaranteed-correct contexts where the
 * lock is known to belong to this caller.
 */
export async function releasePitrLock(
  db: Database,
  opts: {
    failed?: boolean;
    error?: string | null;
    taskKind?: 'postgres.pitr' | 'postgres.barman-promote';
    /** When set, only release the lock if its snapshot field matches.
     *  Use this from the watchdog so we don't clobber an active PITR's
     *  lock when finalizing a stale Job. */
    expectedSnapshot?: string;
  } = {},
): Promise<void> {
  // Snapshot-targeted release: bail if the live lock belongs to a
  // different snapshot (a fresh PITR has taken over).
  if (opts.expectedSnapshot) {
    const persisted = await readPersistedLock(db).catch(() => null);
    if (persisted && persisted.snapshot !== opts.expectedSnapshot) {
      // Active lock belongs to a different (newer) PITR run — leave it.
      // We can still finalize OUR chip (matched by refId in finalizeByRef
      // — called separately by the watchdog before this).
      return;
    }
  }

  activeRestore = null;
  await clearPersistedLock(db).catch(() => undefined);

  // Finalize the running chip — singleton per kind, so safe to look up
  // by kind alone. Best-effort, never throws.
  try {
    const { tasks } = await import('../../db/schema.js');
    const { sql, eq, and } = await import('drizzle-orm');
    const taskStatus: 'succeeded' | 'failed' = opts.failed ? 'failed' : 'succeeded';
    const taskKind = opts.taskKind ?? 'postgres.pitr';
    await db
      .update(tasks)
      .set({
        status: taskStatus,
        finishedAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
        progressPct: opts.failed ? null : 100,
        errorMessage: opts.error ?? null,
      })
      .where(and(eq(tasks.kind, taskKind), eq(tasks.status, 'running')));
  } catch {
    // Helper is best-effort — never block the lock release.
  }
}

export async function acquirePitrLockOrThrow(
  db: Database,
  inputs: { clusterNamespace: string; clusterName: string; snapshotName: string },
): Promise<{ readonly startedAt: Date }> {
  const persisted = await readPersistedLock(db).catch(() => null);
  if (persisted) {
    const e = new Error(`Postgres restore already in progress on another replica (started ${persisted.startedAt}, snapshot ${persisted.snapshot}, phase=${persisted.phase})`);
    (e as Error & { code?: number }).code = 409; throw e;
  }
  // Synchronous critical section — no awaits between check and set.
  if (activeRestore) {
    const e = new Error(`Postgres restore already in progress (started ${activeRestore.startedAt.toISOString()}, snapshot ${activeRestore.snapshot})`);
    (e as Error & { code?: number }).code = 409; throw e;
  }
  const startedAt = new Date();
  activeRestore = { startedAt, snapshot: inputs.snapshotName };
  try {
    await writePersistedLock(db, {
      startedAt: startedAt.toISOString(),
      snapshot: inputs.snapshotName,
      clusterNamespace: inputs.clusterNamespace,
      clusterName: inputs.clusterName,
      tempClusterName: '(not yet created)',
      phase: 'preflight',
    });
  } catch (err) {
    activeRestore = null;
    throw err;
  }
  return { startedAt };
}

/**
 * Called once at platform-api startup. If we find a persisted lock from
 * a previous process that crashed mid-PITR, surface it loudly: the
 * source cluster may be in an indeterminate state.
 *
 * We do NOT auto-resume the orchestration — recovery requires human
 * judgement (the source cluster CR may already be re-created by CNPG
 * from the snapshot, the temp cluster may need cleanup, etc.). We DO:
 *   - Emit a sticky admin notification with full lock context
 *   - Clear the persisted lock so writes are not blocked forever
 *   - Best-effort delete any leftover temp PITR cluster (identified by
 *     the insula.host/pitr-restore=true label) so they
 *     don't pin Longhorn volumes indefinitely. Requires a K8sClients
 *     argument; called with null at startup, the cleanup is skipped.
 */
export async function recoverInterruptedRestore(
  db: Database,
  k8s?: K8sClients,
): Promise<{
  readonly recovered: boolean;
  readonly lock?: PersistedLock;
  readonly cleanedTempClusters?: number;
  readonly cleanedVolumeSnapshots?: number;
  readonly cleanedVolumeSnapshotContents?: number;
  readonly cleanedLonghornSnapshots?: number;
}> {
  const lock = await readPersistedLock(db);
  if (!lock) return { recovered: false };

  // Scope cleanup by labelSelector matching BOTH pitr-restore=true
  // AND pitr-namespace=<this lock's namespace>. PITR runs from other
  // source clusters in other namespaces are not touched. Labels are
  // set on every PITR-created resource via pitrLabels() (see step 6
  // and wrapVolumeSnapshot below).
  const labelSelector = `insula.host/pitr-restore=true,insula.host/pitr-namespace=${lock.clusterNamespace}`;

  // CRITICAL: with the Job-based design, a platform-api restart (rolling
  // deploy, liveness kill) is NOT correlated with the orchestration's
  // health — the Job pod runs independently. Before destroying any
  // resources, check whether a live PITR Job is still running. If yes,
  // skip cleanup + clear-lock entirely; the Job owns those resources
  // and will release the lock itself when done.
  if (k8s) {
    try {
      const jobList = await (k8s.batch as unknown as {
        listNamespacedJob: (a: { namespace: string; labelSelector?: string }) => Promise<{ items?: ReadonlyArray<{ metadata?: { name?: string }; status?: { active?: number; succeeded?: number; failed?: number } }> }>;
      }).listNamespacedJob({ namespace: 'platform', labelSelector });
      const liveJob = (jobList.items ?? []).find((j) => (j.status?.active ?? 0) > 0);
      if (liveJob) {
        // A Job is still running. This is NOT an interrupted restore —
        // it's a normal platform-api restart while the Job pod is
        // healthy. Don't touch any resources, don't clear the lock.
        return { recovered: false };
      }
    } catch { /* best effort — fall through to cleanup */ }
  }

  let cleanedTempClusters = 0;
  let cleanedVolumeSnapshots = 0;
  let cleanedVolumeSnapshotContents = 0;
  let cleanedLonghornSnapshots = 0;
  if (k8s) {
    // Temp CNPG clusters (post-2f876ac fix: only TEMP clusters carry
    // the pitr-restore label; rebuilt source inherits original labels).
    try {
      const list = await (k8s.custom as unknown as {
        listNamespacedCustomObject: (a: { group: string; version: string; namespace: string; plural: string; labelSelector?: string }) => Promise<{ items?: ReadonlyArray<{ metadata?: { name?: string } }> }>;
      }).listNamespacedCustomObject({
        group: CNPG_GROUP, version: CNPG_VERSION, namespace: lock.clusterNamespace, plural: 'clusters',
        labelSelector,
      });
      for (const c of list.items ?? []) {
        const name = c.metadata?.name;
        if (name) {
          await deleteCustom(k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: lock.clusterNamespace, plural: 'clusters', name }).catch(() => undefined);
          cleanedTempClusters++;
        }
      }
    } catch { /* best-effort; admin notification still emits */ }

    // VolumeSnapshots in the source cluster's namespace.
    try {
      const vsList = await (k8s.custom as unknown as {
        listNamespacedCustomObject: (a: { group: string; version: string; namespace: string; plural: string; labelSelector?: string }) => Promise<{ items?: ReadonlyArray<{ metadata?: { name?: string } }> }>;
      }).listNamespacedCustomObject({
        group: SNAPSHOT_API, version: 'v1', namespace: lock.clusterNamespace, plural: 'volumesnapshots',
        labelSelector,
      });
      for (const vs of vsList.items ?? []) {
        const name = vs.metadata?.name;
        if (name) {
          await deleteCustom(k8s, { group: SNAPSHOT_API, version: 'v1', namespace: lock.clusterNamespace, plural: 'volumesnapshots', name }).catch(() => undefined);
          cleanedVolumeSnapshots++;
        }
      }
    } catch { /* best effort */ }

    // VolumeSnapshotContents are cluster-scoped — labelSelector still
    // works (labels are per-resource regardless of scope) and ONLY
    // matches contents whose pitr-namespace label == lock's namespace.
    try {
      const vscList = await (k8s.custom as unknown as {
        listClusterCustomObject: (a: { group: string; version: string; plural: string; labelSelector?: string }) => Promise<{ items?: ReadonlyArray<{ metadata?: { name?: string } }> }>;
      }).listClusterCustomObject({
        group: SNAPSHOT_API, version: 'v1', plural: 'volumesnapshotcontents',
        labelSelector,
      });
      for (const vsc of vscList.items ?? []) {
        const name = vsc.metadata?.name;
        if (name) {
          await deleteCustom(k8s, { group: SNAPSHOT_API, version: 'v1', plural: 'volumesnapshotcontents', name }).catch(() => undefined);
          cleanedVolumeSnapshotContents++;
        }
      }
    } catch { /* best effort */ }

    // Longhorn snapshots live in longhorn-system (shared across all
    // PITR runs). The pitr-namespace label scopes by source cluster.
    try {
      const lhList = await (k8s.custom as unknown as {
        listNamespacedCustomObject: (a: { group: string; version: string; namespace: string; plural: string; labelSelector?: string }) => Promise<{ items?: ReadonlyArray<{ metadata?: { name?: string } }> }>;
      }).listNamespacedCustomObject({
        group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots',
        labelSelector,
      });
      for (const s of lhList.items ?? []) {
        const name = s.metadata?.name;
        if (name) {
          await deleteCustom(k8s, { group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots', name }).catch(() => undefined);
          cleanedLonghornSnapshots++;
        }
      }
    } catch { /* best effort */ }

    // Orphan PITR Jobs (in the platform namespace — that's where the
    // route always creates them). Use the same labelSelector. A
    // completed Job's pod stays around for ttlSecondsAfterFinished;
    // delete the Job CR + its pod entirely so a re-run doesn't see
    // them.
    try {
      const jobList = await (k8s.batch as unknown as {
        listNamespacedJob: (a: { namespace: string; labelSelector?: string }) => Promise<{ items?: ReadonlyArray<{ metadata?: { name?: string } }> }>;
      }).listNamespacedJob({ namespace: 'platform', labelSelector });
      for (const j of jobList.items ?? []) {
        const name = j.metadata?.name;
        if (name) {
          await (k8s.batch as unknown as {
            deleteNamespacedJob: (a: { namespace: string; name: string; propagationPolicy?: string }) => Promise<unknown>;
          }).deleteNamespacedJob({ namespace: 'platform', name, propagationPolicy: 'Background' }).catch(() => undefined);
        }
      }
    } catch { /* best effort */ }

    // Resume Flux if the dying orchestration left it suspended. Without
    // this, the cluster sits in suspended-Flux limbo until an operator
    // notices — the only way out otherwise is `flux resume kustomization
    // platform`. Best-effort, with admin notification on failure.
    if (lock.fluxSuspended) {
      const target = lock.fluxTarget ?? CONFIGURED_FLUX_TARGET;
      try {
        await resumeFluxKustomization(k8s, target);
      } catch (rerr) {
        await emitAdminNotification(
          db,
          `Crashed PITR left Flux Kustomization ${target.namespace}/${target.name} suspended; auto-resume failed (${(rerr as Error).message}). ` +
          `Manifest changes will NOT reconcile until: flux resume kustomization ${target.name} -n ${target.namespace}`,
          'PITR recovery — Flux Kustomization stuck suspended',
        ).catch(() => undefined);
      }
    }

    // Normalize source cluster's spec.bootstrap if it's still in
    // recovery mode (orchestration died before its own step 8b ran).
    // Without this, Flux's apply of git's bootstrap.initdb is rejected
    // by CNPG's webhook ("Too many bootstrap types specified") and
    // platform Kustomization stalls indefinitely. We need the original
    // initdb spec — captured at cutover write into the persisted lock.
    if (lock.originalInitdb) {
      try {
        const srcCluster = await getCustom<CnpgCluster>(k8s, {
          group: CNPG_GROUP, version: CNPG_VERSION, namespace: lock.clusterNamespace, plural: 'clusters', name: lock.clusterName,
        }).catch(() => null);
        if (srcCluster && srcCluster.spec?.bootstrap?.recovery !== undefined) {
          // Task #80: JSON-patch op:remove + op:add is
          // more reliable than merge-patch's null-delete for the
          // bootstrap field. Same shape as the orchestrator's
          // normalize-bootstrap step at line 1496.
          await patchCustomJson(k8s, {
            group: CNPG_GROUP, version: CNPG_VERSION, namespace: lock.clusterNamespace, plural: 'clusters', name: lock.clusterName,
            body: [
              { op: 'remove', path: '/spec/bootstrap/recovery' },
              { op: 'add', path: '/spec/bootstrap/initdb', value: lock.originalInitdb },
            ],
          });
        }
      } catch { /* best effort — operator may need to patch by hand */ }
    }
  }

  const totalCleaned = cleanedTempClusters + cleanedVolumeSnapshots + cleanedVolumeSnapshotContents + cleanedLonghornSnapshots;
  await emitAdminNotification(
    db,
    `Platform-api restarted while a Postgres PITR was in progress (started ${lock.startedAt}, snapshot ${lock.snapshot}, phase=${lock.phase}). ` +
    `The cluster ${lock.clusterNamespace}/${lock.clusterName} may be in an indeterminate state. ` +
    `Inspect: kubectl -n ${lock.clusterNamespace} get cluster ${lock.clusterName} ${lock.tempClusterName}. ` +
    `If the source cluster is missing, the original PVCs are reclaimPolicy=Retain — manually re-create the Cluster CR pointing at them.` +
    (totalCleaned > 0
      ? ` Auto-cleaned ${cleanedTempClusters} temp cluster(s) + ${cleanedVolumeSnapshots} VolumeSnapshot(s) + ${cleanedVolumeSnapshotContents} VolumeSnapshotContent(s) + ${cleanedLonghornSnapshots} Longhorn snapshot(s).`
      : ''),
    'Postgres PITR INTERRUPTED — manual recovery required',
  );
  await clearPersistedLock(db);
  return { recovered: true, lock, cleanedTempClusters, cleanedVolumeSnapshots, cleanedVolumeSnapshotContents, cleanedLonghornSnapshots };
}

const LH_GROUP = 'longhorn.io';
const LH_VERSION = 'v1beta2';
const LH_NS = 'longhorn-system';
const SNAPSHOT_API = 'snapshot.storage.k8s.io';
const CNPG_GROUP = 'postgresql.cnpg.io';
const CNPG_VERSION = 'v1';

interface CnpgCluster {
  readonly metadata?: { readonly name?: string; readonly namespace?: string; readonly labels?: Readonly<Record<string, string>> };
  readonly spec?: {
    readonly instances?: number;
    readonly imageName?: string;
    readonly storage?: { readonly size?: string; readonly storageClass?: string };
    readonly bootstrap?: {
      readonly initdb?: {
        readonly database?: string;
        readonly owner?: string;
        readonly secret?: { readonly name?: string };
        readonly postInitApplicationSQL?: readonly string[];
      };
      /** Present on a cluster bootstrapped from recovery. The PITR
       *  orchestrator's normalize-bootstrap step removes this via
       * JSON-patch op:remove (task #80 — merge-patch's
       *  null-delete was unreliable). */
      readonly recovery?: unknown;
    };
    readonly affinity?: unknown;
    readonly smartShutdownTimeout?: number;
    readonly inheritedMetadata?: unknown;
    readonly resources?: unknown;
    readonly postgresql?: unknown;
    readonly enableSuperuserAccess?: boolean;
    readonly monitoring?: unknown;
    /** CNPG plugin sidecar config (e.g. barman-cloud archive plugin).
     *  Propagated into the rebuilt source so the new pod gets the
     *  sidecar at admission time — see buildRecoveryCluster. */
    readonly plugins?: readonly unknown[];
  };
  readonly status?: {
    readonly currentPrimary?: string;
    readonly phase?: string;
    /** P4: structurally healthy check uses this instead of
     *  string-matching `phase === 'Cluster in healthy state'`. */
    readonly readyInstances?: number;
  };
}

interface RawSnap {
  readonly metadata?: {
    readonly creationTimestamp?: string;
    readonly labels?: Readonly<Record<string, string>>;
  };
  readonly status?: { readonly creationTime?: string; readonly readyToUse?: boolean };
  readonly spec?: { readonly volume?: string };
}

export interface PitrStep {
  readonly step: string;
  readonly ok: boolean;
  readonly elapsedMs?: number;
  readonly detail?: string;
}

export interface PitrResult {
  readonly clusterName: string;
  readonly snapshotName: string;
  readonly recoveryTargetTime: string | null;
  readonly steps: readonly PitrStep[];
  readonly downtimeMs: number;
  readonly tempClusterName: string;
}

interface PitrInputs {
  readonly clusterNamespace: string;
  readonly clusterName: string;
  readonly snapshotName: string;
  readonly recoveryTargetTime: string | null;
  readonly actorUserId: string | null;
}

interface PitrDeps {
  readonly k8s: K8sClients;
  readonly db: Database;
  readonly kubeconfigPath?: string;
}

function nowMs(): number { return Date.now(); }

// ─── Prechecks (read-only) ───────────────────────────────────────────────────
//
// The wizard's "ready to commit?" step needs live cluster + snapshot context,
// not just static warnings. `runPitrPrechecks` is a non-mutating variant of
// `preflight` that returns the same checks as structured fields. It does NOT
// acquire the lock; the actual POST handler still does that synchronously.

export interface PitrPrechecksResult {
  readonly snapshotUsable: boolean;
  readonly snapshotAgeSec: number | null;
  readonly snapshotCreatedAt: string | null;
  /** When recoveryTargetTime is supplied: true means WAL covers the target. */
  readonly walCoverageOk: boolean | null;
  readonly walOldestAt: string | null;
  readonly walCount: number | null;
  readonly lockState: 'free' | 'in-memory' | 'db';
  readonly lockSnapshot: string | null;
  readonly sourceInstances: number | null;
  readonly clusterPrimaryPvc: string | null;
  /** First failing check; if non-null, do not POST. */
  readonly blockingError: string | null;
}

export async function runPitrPrechecks(
  k8s: K8sClients,
  kubeconfigPath: string | undefined,
  db: Database,
  inputs: {
    readonly clusterNamespace: string;
    readonly clusterName: string;
    readonly snapshotName: string;
    readonly recoveryTargetTime: string | null;
  },
): Promise<PitrPrechecksResult> {
  // Lock state: read-only — we want to surface "another PITR is running"
  // before the operator hits POST and gets 409.
  const lock = await isPostgresRestoreInProgressClusterWide(db);
  const lockState: PitrPrechecksResult['lockState'] = lock.inProgress
    ? (lock.source === 'in-memory' ? 'in-memory' : 'db')
    : 'free';

  let snap: RawSnap | null = null;
  try {
    snap = await getCustom<RawSnap>(k8s, {
      group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots', name: inputs.snapshotName,
    });
  } catch (err) {
    const code = (err as { code?: number; statusCode?: number }).code
      ?? (err as { statusCode?: number }).statusCode;
    if (code === 404) {
      return {
        snapshotUsable: false, snapshotAgeSec: null, snapshotCreatedAt: null,
        walCoverageOk: null, walOldestAt: null, walCount: null,
        lockState, lockSnapshot: lock.snapshot ?? null,
        sourceInstances: null, clusterPrimaryPvc: null,
        blockingError: `Snapshot ${inputs.snapshotName} not found in longhorn-system`,
      };
    }
    throw err;
  }

  const snapTimeIso = snap.status?.creationTime ?? snap.metadata?.creationTimestamp ?? null;
  const snapTime = snapTimeIso ? new Date(snapTimeIso) : null;
  const snapshotUsable = snap.status?.readyToUse === true;
  const snapshotAgeSec = snapTime ? Math.max(0, Math.floor((Date.now() - snapTime.getTime()) / 1000)) : null;

  let cluster: CnpgCluster | null = null;
  try {
    cluster = await getCustom<CnpgCluster>(k8s, {
      group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName,
    });
  } catch (err) {
    const code = (err as { code?: number; statusCode?: number }).code
      ?? (err as { statusCode?: number }).statusCode;
    if (code === 404) {
      return {
        snapshotUsable, snapshotAgeSec, snapshotCreatedAt: snapTimeIso,
        walCoverageOk: null, walOldestAt: null, walCount: null,
        lockState, lockSnapshot: lock.snapshot ?? null,
        sourceInstances: null, clusterPrimaryPvc: null,
        blockingError: `Cluster ${inputs.clusterNamespace}/${inputs.clusterName} not found`,
      };
    }
    throw err;
  }
  const sourceInstances = cluster.spec?.instances ?? null;
  const clusterPrimaryPvc = cluster.status?.currentPrimary ?? null;

  let blockingError: string | null = null;
  if (!snapshotUsable) blockingError = `Snapshot ${inputs.snapshotName} is not yet ready (status.readyToUse=false)`;
  else if (!clusterPrimaryPvc) blockingError = `Cluster ${inputs.clusterNamespace}/${inputs.clusterName} has no currentPrimary`;
  else if (lock.inProgress) blockingError = `Another PITR is already in flight (snapshot=${lock.snapshot ?? 'unknown'})`;

  // WAL coverage probe — only meaningful when caller supplied a target time
  // AND when the snapshot + cluster prechecks above pass.
  let walCoverageOk: boolean | null = null;
  let walOldestAt: string | null = null;
  let walCount: number | null = null;
  if (inputs.recoveryTargetTime && clusterPrimaryPvc && snapshotUsable && snapTime) {
    const target = new Date(inputs.recoveryTargetTime);
    // Fastify's AJV does not register ajv-formats by default, so the
    // `format: 'date-time'` in the route schema does NOT enforce a
    // parseable timestamp at the JSON-schema layer. Guard here so an
    // Invalid Date doesn't propagate into inspectWalCoverage (which
    // would compare NaN < something and silently return ok=true).
    if (Number.isNaN(target.getTime())) {
      blockingError ??= `recoveryTargetTime is not a parseable ISO-8601 timestamp: ${inputs.recoveryTargetTime}`;
      walCoverageOk = false;
    } else if (target.getTime() < snapTime.getTime()) {
      blockingError ??= `recoveryTargetTime ${target.toISOString()} is before snapshot time ${snapTime.toISOString()}; PITR can only roll FORWARD`;
      walCoverageOk = false;
    } else {
      try {
        const wal = await inspectWalCoverage(kubeconfigPath, inputs.clusterNamespace, clusterPrimaryPvc, target);
        walCoverageOk = wal.ok;
        walOldestAt = wal.oldestWalAt?.toISOString() ?? null;
        walCount = wal.walCount;
        if (!wal.ok) blockingError ??= `PITR target unreachable from snapshot's WAL: ${wal.reason ?? 'unknown'}`;
      } catch (err) {
        // WAL probe failure surfaces as a soft warning, not a blocking error —
        // the actual POST will re-run preflight with the lock held and will
        // surface a hard error then if needed.
        walCoverageOk = null;
        walOldestAt = null;
        walCount = null;
      }
    }
  }

  return {
    snapshotUsable, snapshotAgeSec, snapshotCreatedAt: snapTimeIso,
    walCoverageOk, walOldestAt, walCount,
    lockState, lockSnapshot: lock.snapshot ?? null,
    sourceInstances, clusterPrimaryPvc,
    blockingError,
  };
}

async function getCustom<T>(
  k8s: K8sClients,
  args: { group: string; version: string; namespace?: string; plural: string; name: string },
): Promise<T> {
  const r = args.namespace
    ? await k8s.custom.getNamespacedCustomObject({
        group: args.group, version: args.version, namespace: args.namespace, plural: args.plural, name: args.name,
      } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0])
    : await k8s.custom.getClusterCustomObject({
        group: args.group, version: args.version, plural: args.plural, name: args.name,
      } as unknown as Parameters<typeof k8s.custom.getClusterCustomObject>[0]);
  return r as T;
}

async function createCustom(
  k8s: K8sClients,
  args: { group: string; version: string; namespace?: string; plural: string; body: unknown },
): Promise<void> {
  if (args.namespace) {
    await k8s.custom.createNamespacedCustomObject({
      group: args.group, version: args.version, namespace: args.namespace, plural: args.plural, body: args.body,
    } as unknown as Parameters<typeof k8s.custom.createNamespacedCustomObject>[0]);
  } else {
    await k8s.custom.createClusterCustomObject({
      group: args.group, version: args.version, plural: args.plural, body: args.body,
    } as unknown as Parameters<typeof k8s.custom.createClusterCustomObject>[0]);
  }
}

async function deleteCustom(
  k8s: K8sClients,
  args: { group: string; version: string; namespace?: string; plural: string; name: string },
): Promise<void> {
  try {
    if (args.namespace) {
      await k8s.custom.deleteNamespacedCustomObject({
        group: args.group, version: args.version, namespace: args.namespace, plural: args.plural, name: args.name,
      } as unknown as Parameters<typeof k8s.custom.deleteNamespacedCustomObject>[0]);
    } else {
      await k8s.custom.deleteClusterCustomObject({
        group: args.group, version: args.version, plural: args.plural, name: args.name,
      } as unknown as Parameters<typeof k8s.custom.deleteClusterCustomObject>[0]);
    }
  } catch (err) {
    const code = (err as { code?: number; statusCode?: number }).code ?? (err as { statusCode?: number }).statusCode;
    if (code !== 404) throw err;
  }
}

async function patchCustomMerge(
  k8s: K8sClients,
  args: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
): Promise<void> {
  await (k8s.custom as unknown as {
    patchNamespacedCustomObject: (
      a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
      mw: typeof MERGE_PATCH,
    ) => Promise<unknown>;
  }).patchNamespacedCustomObject(args, MERGE_PATCH);
}

/**
 * RFC 6902 JSON-patch variant of `patchCustomMerge`. Use this when an
 * atomic op:remove + op:add is needed in a single PATCH call — merge-
 * patch can't unambiguously remove a key the same patch then adds, and
 * for `bootstrap.recovery → bootstrap.initdb` swaps CNPG silently
 * resurrects `recovery` from the merge-patch's null-deletes some of the
 * time.
 */
async function patchCustomJson(
  k8s: K8sClients,
  args: { group: string; version: string; namespace: string; plural: string; name: string; body: ReadonlyArray<{ op: 'add' | 'remove' | 'replace'; path: string; value?: unknown }> },
): Promise<void> {
  await (k8s.custom as unknown as {
    patchNamespacedCustomObject: (
      a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
      mw: typeof JSON_PATCH,
    ) => Promise<unknown>;
  }).patchNamespacedCustomObject(args, JSON_PATCH);
}

async function inspectWalCoverage(
  kubeconfigPath: string | undefined,
  clusterNamespace: string,
  primaryPodName: string,
  targetTime: Date,
): Promise<{ readonly ok: boolean; readonly oldestWalAt: Date | null; readonly walCount: number; readonly reason?: string }> {
  // Exec into the live primary's pg_wal/ to enumerate WAL segments and
  // their mtimes. Postgres rotates WAL on checkpoint; the oldest mtime
  // is the lower bound of replayable history INSIDE this volume.
  // Snapshot-frozen WAL has the same physical layout as live WAL, so
  // listing the live primary's pg_wal gives us the same coverage the
  // snapshot will have once we restore.
  try {
    const exec = await execPodCommand(kubeconfigPath, clusterNamespace, primaryPodName, 'postgres', [
      '/bin/sh', '-c',
      "ls -la --time-style=+%s /var/lib/postgresql/data/pgdata/pg_wal/ 2>/dev/null | awk '{print $6, $7}' | grep -E '^[0-9]+ [0-9A-F]{24}$'",
    ]);
    const lines = exec.stdout.trim().split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) {
      return { ok: false, oldestWalAt: null, walCount: 0, reason: 'no WAL files visible in pg_wal' };
    }
    const epochs = lines.map((l) => parseInt(l.split(' ')[0], 10)).filter((n) => Number.isFinite(n));
    const oldestEpoch = Math.min(...epochs);
    const oldest = new Date(oldestEpoch * 1000);
    const ok = targetTime.getTime() >= oldest.getTime();
    return {
      ok,
      oldestWalAt: oldest,
      walCount: lines.length,
      reason: ok ? undefined : `requested target ${targetTime.toISOString()} is older than the oldest WAL ${oldest.toISOString()}`,
    };
  } catch (err) {
    return { ok: false, oldestWalAt: null, walCount: 0, reason: `pg_wal probe failed: ${(err as Error).message}` };
  }
}

async function execPodCommand(
  kubeconfigPath: string | undefined,
  namespace: string,
  podName: string,
  containerName: string,
  command: readonly string[],
): Promise<ExecResult> {
  return execInPod(kubeconfigPath, namespace, podName, containerName, command);
}

async function probePsql(
  kubeconfigPath: string | undefined,
  namespace: string,
  podName: string,
  database: string,
  query: string,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  // Pass database + query directly as argv to psql (no shell), so
  // metacharacters in either value are inert. CNPG's bootstrap.initdb
  // accepts arbitrary identifiers and the same psql -tAc form is used
  // by other shared helpers — argv quoting is the authoritative
  // injection-safe pattern.
  const cmd = ['psql', '-tA', '-d', database, '-c', query];
  try {
    const r = await execPodCommand(kubeconfigPath, namespace, podName, 'postgres', cmd);
    return { ok: r.exitCode === 0, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  } catch (err) {
    return { ok: false, stdout: '', stderr: (err as Error).message };
  }
}

async function waitClusterHealthy(
  k8s: K8sClients,
  namespace: string,
  clusterName: string,
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly phase?: string; readonly primary?: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastPhase: string | undefined;
  let lastPrimary: string | undefined;
  while (Date.now() < deadline) {
    try {
      const c = await getCustom<CnpgCluster>(k8s, {
        group: CNPG_GROUP, version: CNPG_VERSION, namespace, plural: 'clusters', name: clusterName,
      });
      lastPhase = c.status?.phase; lastPrimary = c.status?.currentPrimary;
      // Structural healthy check: at least one ready instance + a
      // currentPrimary. We deliberately do NOT string-match on
      // `phase === 'Cluster in healthy state'` — CNPG's phase wording
      // has changed across versions (and may change again) which
      // would silently break this loop. Instance count + primary set
      // is the durable truth that aligns with what
      // `getBarmanRestoreStatus` computes for the side-by-side flow.
      const ready = c.status?.readyInstances ?? 0;
      if (ready >= 1 && lastPrimary) {
        return { ok: true, phase: lastPhase, primary: lastPrimary };
      }
    } catch { /* keep polling */ }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return { ok: false, phase: lastPhase, primary: lastPrimary };
}

/**
 * Wait for the cluster to be FULLY stable — all desired replicas
 * ready AND no in-flight pod rolling restart. Used at end of HA
 * orchestration to absorb CNPG's post-scale-up UpgradingInstance
 * cycle into the orchestrator's wall-clock (follow-up
 * to Task #94 — without this, operator sees the chip turn green
 * + then watches the cluster oscillate for 3-5 minutes as CNPG
 * rolls the primary one last time post-replica-bootstrap).
 *
 * Predicate:
 *   - readyInstances >= desiredInstances (HA achieved)
 *   - currentPrimary set (a leader exists)
 *   - phase string does NOT contain "restarted" / "Upgrading"
 *
 * Best-effort: returns ok=false on timeout but does NOT throw.
 * Caller logs the result as a step and continues — the cluster is
 * still functionally up (primary serves), just oscillating, and
 * operator can verify via /cluster status if needed.
 */
async function waitClusterFullyStable(
  k8s: K8sClients,
  namespace: string,
  clusterName: string,
  desiredInstances: number,
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly phase?: string; readonly ready?: number; readonly primary?: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastPhase: string | undefined;
  let lastPrimary: string | undefined;
  let lastReady = 0;
  while (Date.now() < deadline) {
    try {
      const c = await getCustom<CnpgCluster>(k8s, {
        group: CNPG_GROUP, version: CNPG_VERSION, namespace, plural: 'clusters', name: clusterName,
      });
      lastPhase = c.status?.phase;
      lastPrimary = c.status?.currentPrimary;
      lastReady = c.status?.readyInstances ?? 0;
      const phaseSettled = !!lastPhase
        && !/restarted|Upgrading|Creating|Setting up|Waiting for the instances/.test(lastPhase);
      if (lastReady >= desiredInstances && lastPrimary && phaseSettled) {
        return { ok: true, phase: lastPhase, ready: lastReady, primary: lastPrimary };
      }
    } catch { /* keep polling */ }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return { ok: false, phase: lastPhase, ready: lastReady, primary: lastPrimary };
}

/**
 * True if a CNPG cluster spec declares an ENABLED barman-cloud WAL
 * archiver plugin. Mirrors the name-matching in
 * `getBarmanObjectStoreForRecovery` (inside buildRecoveryCluster) so the
 * "wait for sidecar" gate and the WAL-source lookup agree on what
 * "has barman" means. Exported for unit testing.
 */
export function specHasBarmanPlugin(
  // `plugins` is typed `unknown[]` on CnpgCluster.spec — narrow each entry
  // here so both the live spec and unit-test literals type-check.
  spec: { readonly plugins?: ReadonlyArray<unknown> } | undefined,
): boolean {
  for (const raw of spec?.plugins ?? []) {
    const p = (raw ?? {}) as { readonly enabled?: boolean; readonly name?: string };
    if (p.enabled === false) continue;
    const n = (p.name ?? '').toLowerCase();
    if (n === 'barman-cloud.cloudnative-pg.io' || n.endsWith('barman-cloud') || n.startsWith('barman-cloud.')) {
      return true;
    }
  }
  return false;
}

/**
 * True if a pod carries the `plugin-barman-cloud` sidecar. CNPG 1.29+
 * runs plugin sidecars as NATIVE sidecars (restartPolicy:Always
 * initContainers on k8s 1.28+), so check BOTH container lists — the same
 * robustness the integration harness (9b) uses. Exported for unit testing.
 */
export function podHasBarmanSidecar(
  pod: {
    readonly spec?: {
      readonly containers?: ReadonlyArray<{ readonly name?: string }>;
      readonly initContainers?: ReadonlyArray<{ readonly name?: string }>;
    };
  } | undefined,
): boolean {
  const all = [...(pod?.spec?.containers ?? []), ...(pod?.spec?.initContainers ?? [])];
  return all.some((c) => (c.name ?? '').includes('plugin-barman-cloud'));
}

/**
 * True if the plugin-barman-cloud operator Deployment
 * (`cnpg-system/barman-cloud`) has >=1 ready replica — the precondition for
 * CNPG injecting the WAL-archiver sidecar into a (re)created instance pod. When
 * the plugin Deployment is itself mid-rollout (e.g. a component-version bump), a
 * pod recreate would NOT get the sidecar, so `waitForBarmanSidecar` withholds
 * the nudge until this is true. Exported for unit testing. Best-effort: any read
 * error → false (treat as not-ready, keep waiting).
 */
export async function barmanPluginDeploymentReady(k8s: K8sClients): Promise<boolean> {
  try {
    const d = await (k8s.apps as unknown as {
      readNamespacedDeployment: (a: { namespace: string; name: string }) => Promise<{ status?: { readyReplicas?: number } }>;
    }).readNamespacedDeployment({ namespace: 'cnpg-system', name: 'barman-cloud' });
    return (d.status?.readyReplicas ?? 0) >= 1;
  } catch {
    return false;
  }
}

/**
 * Wait until the WAL-archiver plugin sidecar (`plugin-barman-cloud`) is
 * present on the cluster's CURRENT primary pod — nudging CNPG if it stalls.
 *
 * WHY: CNPG 1.29.1 + plugin-barman-cloud v0.12.0+ (bumped
 * c413d033) no longer inject the plugin sidecar at first pod
 * creation via an admission webhook — the operator adds it on a LATER
 * reconcile that RECREATES the primary pod. So a rebuilt cluster reports
 * readyInstances>=1 (waitClusterHealthy) BEFORE WAL archiving is
 * re-established. Declaring a PITR restore "done" in that window leaves the
 * recovered primary briefly without continuous backup.
 *
 * A purely passive wait was insufficient: when the
 * plugin Deployment is ITSELF mid-rollout, CNPG's injecting reconcile can lag
 * ~30 min — far past any sane budget. Fix: after a short passive grace, once the
 * plugin Deployment is Ready, force ONE primary pod recreate. Verified live —
 * with the plugin Deployment Ready, the recreated primary carries the sidecar
 * within ~6s. Safe: this step runs while the cluster is instances=1 (before
 * scale-up-to-source-ha), so the delete is a plain recreate, not a switchover.
 *
 * Only meaningful when the source cluster carries the barman plugin; callers
 * gate on `specHasBarmanPlugin`. Best-effort: returns ok=false on timeout
 * (caller records a loud, operator-actionable step) but never throws — the
 * primary still serves; archiving is merely delayed. Exported for unit testing;
 * `opts` lets tests drive grace/poll without real time.
 */
export async function waitForBarmanSidecar(
  k8s: K8sClients,
  namespace: string,
  clusterName: string,
  timeoutMs: number,
  opts: { readonly nudgeGraceMs?: number; readonly pollMs?: number; readonly stableChecks?: number } = {},
): Promise<{ readonly ok: boolean; readonly primary?: string; readonly nudged: boolean }> {
  const pollMs = opts.pollMs ?? 5_000;
  // Require the sidecar on N CONSECUTIVE polls before declaring ok. Post-restore,
  // CNPG/Flux roll the primary MORE than once (normalize-bootstrap spec patch,
  // then the resume-flux manifest re-apply), each roll briefly dropping the
  // sidecar — a single sighting can be a false pass that the next roll undoes.
  const stableChecks = Math.max(1, opts.stableChecks ?? 1);
  const start = Date.now();
  const deadline = start + timeoutMs;
  const nudgeAfter = start + (opts.nudgeGraceMs ?? 60_000);
  const nudgeCooldownMs = 90_000;   // re-armable: each successive roll can be nudged
  let lastPrimary: string | undefined;
  let nudged = false;
  let lastNudgeAt = 0;
  let seen = 0;
  while (Date.now() < deadline) {
    try {
      const c = await getCustom<CnpgCluster>(k8s, {
        group: CNPG_GROUP, version: CNPG_VERSION, namespace, plural: 'clusters', name: clusterName,
      });
      lastPrimary = c.status?.currentPrimary;
      if (lastPrimary) {
        const pod = await k8s.core.readNamespacedPod({
          name: lastPrimary, namespace,
        } as unknown as Parameters<typeof k8s.core.readNamespacedPod>[0]) as {
          spec?: {
            containers?: ReadonlyArray<{ name?: string }>;
            initContainers?: ReadonlyArray<{ name?: string }>;
          };
        };
        if (podHasBarmanSidecar(pod)) {
          if (++seen >= stableChecks) return { ok: true, primary: lastPrimary, nudged };
        } else {
          // A roll dropped the sidecar (or it was never injected). Restart the
          // stability count and, once past the grace, force a recreate to trigger
          // injection — but only when the plugin Deployment is Ready (else the new
          // pod is still sidecar-less; keep waiting for the plugin instead).
          // Rate-limited so successive post-restore rolls each get nudged.
          seen = 0;
          const now = Date.now();
          if (now >= nudgeAfter && now - lastNudgeAt >= nudgeCooldownMs && await barmanPluginDeploymentReady(k8s)) {
            try {
              await (k8s.core as unknown as {
                deleteNamespacedPod: (a: { name: string; namespace: string }) => Promise<unknown>;
              }).deleteNamespacedPod({ name: lastPrimary, namespace });
              nudged = true;
              lastNudgeAt = now;
            } catch { /* pod may already be terminating — keep polling */ }
          }
        }
      }
    } catch { /* keep polling — pod may be mid-recreation */ }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { ok: false, primary: lastPrimary, nudged };
}

async function emitAdminNotification(
  db: Database,
  message: string,
  title: string,
): Promise<void> {
  // Dispatched, not inserted. One categorised event instead of a row per
  // admin written with no category — which reached no template, no email, no
  // preference gate and no delivery audit, for a stuck or finished PITR.
  const { notifyAdminOperationalEvent } = await import('../notifications/events.js');
  await notifyAdminOperationalEvent(db, 'database', {
    subsystem: 'PITR restore',
    objectLabel: title,
    detail: message,
    severityLabel: 'info',
    recommendedAction: '',
  }, `pitr:${new Date().toISOString().slice(0, 13)}`).catch(() => undefined);
}

/**
 * Validate that a Longhorn snapshot belongs to a CNPG cluster's PVC,
 * the snapshot is ready, and (if recoveryTargetTime is set) the WAL
 * inside the live primary covers the target time. Returns the
 * resolved primary PVC name + cluster snapshot for the caller.
 */
async function preflight(
  k8s: K8sClients,
  kubeconfigPath: string | undefined,
  inputs: PitrInputs,
  steps: PitrStep[],
): Promise<{
  readonly snap: RawSnap;
  readonly cluster: CnpgCluster;
  readonly primaryPvc: string;
}> {
  const t0 = nowMs();
  const cluster = await getCustom<CnpgCluster>(k8s, {
    group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName,
  });
  if (!cluster.spec?.bootstrap?.initdb?.database || !cluster.spec.bootstrap.initdb.owner) {
    const e = new Error(`Cluster ${inputs.clusterNamespace}/${inputs.clusterName} missing bootstrap.initdb.database/owner — cannot reproduce`);
    (e as Error & { code?: number }).code = 422; throw e;
  }
  const primaryPvc = cluster.status?.currentPrimary;
  if (!primaryPvc) {
    const e = new Error(`Cluster ${inputs.clusterNamespace}/${inputs.clusterName} has no currentPrimary`);
    (e as Error & { code?: number }).code = 409; throw e;
  }

  const snap = await getCustom<RawSnap>(k8s, {
    group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots', name: inputs.snapshotName,
  });
  if (snap.status?.readyToUse !== true) {
    const e = new Error(`Snapshot ${inputs.snapshotName} not ready`);
    (e as Error & { code?: number }).code = 409; throw e;
  }

  // Membership: snap.spec.volume must equal a PVC in this cluster
  // (we read CNPG-managed PVCs via the cnpg.io/cluster label).
  //
  // EXCEPTION: snapshots produced by Phase 3.1 barman-promote (labeled
  // `insula.host/barman-promote=true`) are sourced from
  // the RESTORED side-by-side cluster's PVC, NOT the source cluster.
  // That's the whole point of promote — replace source data with the
  // restored cluster's data. The membership check would always fail
  // for these snapshots. Operator hint: don't loosen the check further;
  // the label is server-set on the Longhorn Snapshot CR by
  // barman-restore service when it takes the snapshot, so it can't be
  // spoofed by a UI submission.
  const isBarmanPromoteSnapshot = snap.metadata?.labels?.['insula.host/barman-promote'] === 'true';
  let matchingPvcName: string | undefined;
  if (!isBarmanPromoteSnapshot) {
    const pvcs = await k8s.core.listNamespacedPersistentVolumeClaim({
      namespace: inputs.clusterNamespace,
      labelSelector: `cnpg.io/cluster=${inputs.clusterName}`,
    } as unknown as Parameters<typeof k8s.core.listNamespacedPersistentVolumeClaim>[0]) as { items?: ReadonlyArray<{ metadata?: { name?: string }; spec?: { volumeName?: string } }> };
    matchingPvcName = pvcs.items?.find((p) => p.spec?.volumeName === snap.spec?.volume)?.metadata?.name;
    if (!matchingPvcName) {
      const e = new Error(`Snapshot ${inputs.snapshotName} does not belong to any PVC in cluster ${inputs.clusterNamespace}/${inputs.clusterName}`);
      (e as Error & { code?: number }).code = 409; throw e;
    }
  }

  if (inputs.recoveryTargetTime) {
    const target = new Date(inputs.recoveryTargetTime);
    // Guard against an Invalid Date reaching getTime/toISOString — AJV
    // is not configured with ajv-formats so the route schema does not
    // enforce parseability. Same guard exists in runPitrPrechecks but
    // this POST path is the destructive one.
    if (Number.isNaN(target.getTime())) {
      const e = new Error(`recoveryTargetTime is not a parseable ISO-8601 timestamp: ${inputs.recoveryTargetTime}`);
      (e as Error & { code?: number }).code = 422; throw e;
    }
    const snapTime = new Date(snap.status?.creationTime ?? snap.metadata?.creationTimestamp ?? '');
    if (target.getTime() < snapTime.getTime()) {
      const e = new Error(`recoveryTargetTime ${target.toISOString()} is before snapshot time ${snapTime.toISOString()}; PITR can only roll FORWARD from the snapshot`);
      (e as Error & { code?: number }).code = 422; throw e;
    }
    const wal = await inspectWalCoverage(kubeconfigPath, inputs.clusterNamespace, primaryPvc, target);
    if (!wal.ok) {
      const e = new Error(`PITR target unreachable from snapshot's WAL: ${wal.reason}`);
      (e as Error & { code?: number }).code = 422; throw e;
    }
    steps.push({ step: 'preflight-wal-coverage', ok: true, elapsedMs: nowMs() - t0, detail: `walCount=${wal.walCount} oldest=${wal.oldestWalAt?.toISOString()}` });
  } else {
    steps.push({ step: 'preflight-wal-coverage', ok: true, elapsedMs: nowMs() - t0, detail: 'no PITR target — restoring to snapshot LSN' });
  }

  // For barman-promote snapshots, the snapshot is from a DIFFERENT
  // cluster, so the membership check is skipped + matchingPvcName is
  // undefined. Fall back to the source cluster's currentPrimary —
  // primaryPvc is only used for log step detail ("primary=…"), not for
  // any actual operation downstream. The orchestrator already knows
  // which cluster to recreate (inputs.clusterName).
  return { snap, cluster, primaryPvc: matchingPvcName ?? primaryPvc };
}

/**
 * Wrap an existing Longhorn snapshot as a Pre-provisioned Kubernetes
 * VolumeSnapshot CR so CNPG bootstrap.recovery.volumeSnapshots can
 * consume it without re-snapshotting the data.
 */
// Per-resource label set on every PITR-created VolumeSnapshot,
// VolumeSnapshotContent, Longhorn snapshot, and temp CNPG cluster.
// Two labels — `pitr-restore=true` to identify the resource as
// PITR-owned, and `pitr-namespace=<ns>` so the recovery-time cleanup
// can scope by source cluster namespace (the orphan cleanup at
// startup uses these labels via labelSelector to avoid cross-
// namespace deletion in multi-tenant setups). Labels are the
// authoritative scoping mechanism; the name prefix is a fallback
// for human inspection / kubectl get filtering.
function pitrLabels(clusterNamespace: string): Record<string, string> {
  return {
    'insula.host/pitr-restore': 'true',
    'insula.host/pitr-namespace': clusterNamespace,
  };
}

async function wrapVolumeSnapshot(
  k8s: K8sClients,
  namespace: string,
  longhornSnapshotName: string,
  longhornVolumeName: string,
): Promise<{ readonly volumeSnapshotName: string; readonly contentName: string }> {
  const safeName = longhornSnapshotName.replace(/[^a-z0-9-]/g, '-').slice(0, 50);
  const ts = Date.now();
  // Names embed the namespace too (defense-in-depth alongside labels)
  // so kubectl get/grep on the name scope cleanly across clusters.
  const contentName = `pitr-content-${ts}-${safeName}`;
  const vsName = `pitr-vs-${ts}-${safeName}`;
  const labels = pitrLabels(namespace);

  await createCustom(k8s, {
    group: SNAPSHOT_API, version: 'v1', plural: 'volumesnapshotcontents',
    body: {
      apiVersion: `${SNAPSHOT_API}/v1`, kind: 'VolumeSnapshotContent',
      metadata: { name: contentName, labels },
      spec: {
        deletionPolicy: 'Delete',
        driver: 'driver.longhorn.io',
        source: {
          // Longhorn 1.11 CSI driver snapshotHandle format for in-volume
          // snapshots is `snap://<volume-name>/<snapshot-name>` (the
          // legacy `<volume>/<snapshot>` form is also accepted but the
          // prefixed form is what longhorn-manager emits and what its
          // CreateVolume parser prefers). Backups use `bs://`. Without
          // the volume-name segment, the CSI driver fails to look up
          // the source snapshot and the resulting PVC binds to an
          // empty volume — CNPG then sits at "Setting up primary"
          // forever because pg_data is empty.
          snapshotHandle: `snap://${longhornVolumeName}/${longhornSnapshotName}`,
        },
        volumeSnapshotClassName: 'longhorn',
        volumeSnapshotRef: {
          apiVersion: `${SNAPSHOT_API}/v1`, kind: 'VolumeSnapshot',
          name: vsName, namespace,
        },
        sourceVolumeMode: 'Filesystem',
      },
    },
  });

  await createCustom(k8s, {
    group: SNAPSHOT_API, version: 'v1', namespace, plural: 'volumesnapshots',
    body: {
      apiVersion: `${SNAPSHOT_API}/v1`, kind: 'VolumeSnapshot',
      metadata: { name: vsName, namespace, labels },
      spec: {
        source: { volumeSnapshotContentName: contentName },
        volumeSnapshotClassName: 'longhorn',
      },
    },
  });

  return { volumeSnapshotName: vsName, contentName };
}

async function deleteVolumeSnapshot(
  k8s: K8sClients,
  namespace: string,
  volumeSnapshotName: string,
  contentName: string,
): Promise<void> {
  await deleteCustom(k8s, { group: SNAPSHOT_API, version: 'v1', namespace, plural: 'volumesnapshots', name: volumeSnapshotName });
  await deleteCustom(k8s, { group: SNAPSHOT_API, version: 'v1', plural: 'volumesnapshotcontents', name: contentName });
}

/**
 * Build a CNPG Cluster body that bootstraps from a VolumeSnapshot,
 * carrying over the source cluster's identity (database, owner, secret,
 * imageName, storage size + class, affinity).
 */
// Tight resource overrides for the TEMP PITR cluster — its only job is
// bootstrap-from-snapshot → snapshot itself → get deleted (~5-10 min).
// Sized for 4 GB-RAM cluster servers where the source cluster's
// production resources (1 Gi limit per instance) would unnecessarily
// pin memory during the cutover. 512 Mi covers postgres init + WAL
// replay during snapshot recovery.
const TEMP_CLUSTER_RESOURCES = {
  requests: { cpu: '50m', memory: '256Mi' },
  limits:   { cpu: '500m', memory: '512Mi' },
} as const;

// Exported for unit testing — see service.test.ts plugin-propagation
// + isTemp-omits-plugins tests. Not part of the public service API.
export function buildRecoveryCluster(
  src: CnpgCluster,
  newName: string,
  namespace: string,
  volumeSnapshotName: string,
  recoveryTargetTime: string | null,
  instances: number,
  isTemp: boolean,
): unknown {
  const recoveryTarget = recoveryTargetTime
    ? { targetTime: recoveryTargetTime, targetInclusive: true }
    : undefined;
  // Temp cluster: small fixed resources (transient, runs ~5-10 min).
  // Source rebuild: inherit production-sized resources from the
  // source's spec.resources (1 Gi limit, etc.) so the recreated
  // cluster matches the original sizing.
  const resources = isTemp ? TEMP_CLUSTER_RESOURCES : src.spec?.resources;
  // pitr-restore=true + pitr-namespace=<ns> labels IDENTIFY the temp
  // cluster only — the recoverInterruptedRestore cleanup uses both
  // (labelSelector AND-of-both) to scope deletion per source
  // namespace and avoid cross-namespace cascade in multi-tenant
  // setups. The rebuilt source MUST NOT carry these labels (it's
  // the production cluster). Inherit source labels for the rebuild
  // path so monitoring / PodMonitor / network policies still match.
  const labels = isTemp
    ? pitrLabels(namespace)
    : (src.metadata as { labels?: Record<string, string> } | undefined)?.labels;
  // Plugin propagation(FAST + RELIABLE restore):
  //
  // The TEMP cluster intentionally OMITS spec.plugins so the snapshot
  // restore path doesn't try to register barman archive hooks against
  // a transient cluster that exists only to feed the source rebuild.
  //
  // The REBUILT SOURCE cluster MUST inherit spec.plugins from the
  // source — otherwise the new pod is created WITHOUT the
  // plugin-barman-cloud sidecar. Then Flux resumes and patches the
  // live spec to include plugins (from the git manifest), but CNPG's
  // plugin sidecar is injected by an admission webhook that only fires
  // at POD CREATION. So the pod keeps running without the sidecar +
  // the operator instance-manager logs "Unknown plugin:
  // barman-cloud.cloudnative-pg.io" forever — requiring a manual
  // `kubectl delete pod` to recreate the pod through the admission
  // webhook(caught LIVE on staging1 Phase 3.1 promote).
  //
  // Carrying source.spec.plugins INTO the rebuild cluster CR is still
  // required so the live spec declares the archiver from the start.
  //
  // BEHAVIOR CHANGE (, CNPG 1.29.1 + plugin-barman-cloud
  // v0.12.0, bumped c413d033): the sidecar is NO LONGER
  // injected at first-pod-creation by an admission webhook. The newer
  // operator adds the plugin sidecar on a subsequent reconcile that
  // RECREATES the primary pod — so there is a window after the cluster
  // reports healthy where the primary has no `plugin-barman-cloud`
  // sidecar (no WAL archiving). The orchestration therefore no longer
  // relies on this comment's old at-creation guarantee: it explicitly
  // waits for the sidecar (step 8a.0 `wait-barman-sidecar`, gated on
  // `specHasBarmanPlugin`) before declaring the restore complete.
  const plugins = isTemp ? undefined : src.spec?.plugins;

  // WAL archive source for the temp cluster:
  //
  // Snapshot-based bootstrap.recovery only replays WAL records present
  // in the snapshot's pg_wal/ directory at snapshot time. For PITR
  // targets beyond the snapshot LSN, the temp cluster MUST be able to
  // fetch additional WAL from the source cluster's barman archive.
  //
  // CNPG supports this by setting `bootstrap.recovery.source` (referring
  // to an `externalClusters[]` entry) alongside `volumeSnapshots`:
  //   - volumeSnapshots: bootstraps the base data
  //   - source:          provides the WAL archive for replay-to-target
  //
  // Only attach when:
  //   - isTemp=true              (the rebuilt source uses its own snapshot)
  //   - recoveryTargetTime is set (no target → no WAL fetch needed)
  //   - source has barman plugin  (else there's no archive to fetch from)
  //
  // Without this fix, Phase 1 PITR with recoveryTargetTime silently
  // bootstraps at snapshot LSN + drops markers between snapshot time
  // and target time(harness test verified this gap).
  function getBarmanObjectStoreForRecovery(): string | null {
    const sourcePlugins = (src.spec?.plugins ?? []) as ReadonlyArray<{
      readonly enabled?: boolean;
      readonly name?: string;
      readonly parameters?: Readonly<Record<string, unknown>>;
    }>;
    for (const p of sourcePlugins) {
      if (p.enabled === false) continue;
      const n = (p.name ?? '').toLowerCase();
      if (n !== 'barman-cloud.cloudnative-pg.io'
        && !n.endsWith('barman-cloud')
        && !n.startsWith('barman-cloud.')) continue;
      const v = p.parameters?.['barmanObjectName'];
      if (typeof v === 'string' && v.length > 0) return v;
    }
    return null;
  }
  const tempBarmanObjectStore = isTemp && recoveryTargetTime
    ? getBarmanObjectStoreForRecovery()
    : null;
  const sourceClusterName = src.metadata?.name ?? '';
  const externalSourceName = tempBarmanObjectStore
    ? `${tempBarmanObjectStore}-pitr-wal-source`
    : null;

  return {
    apiVersion: `${CNPG_GROUP}/${CNPG_VERSION}`,
    kind: 'Cluster',
    metadata: { name: newName, namespace, ...(labels ? { labels } : {}) },
    spec: {
      instances,
      imageName: src.spec?.imageName,
      inheritedMetadata: src.spec?.inheritedMetadata,
      storage: src.spec?.storage,
      affinity: src.spec?.affinity,
      // The short smart-shutdown window (k8s/base/database.yaml): a restored
      // database must not go back to refusing new connections for 180 s.
      smartShutdownTimeout: src.spec?.smartShutdownTimeout,
      // Propagate resources so CNPG injects them into all spawned pods
      // (postgres instance + bootstrap-controller + snapshot-recovery
      // Job). The platform namespace has a ResourceQuota that requires
      // limits.cpu/memory + requests.cpu/memory on every pod; without
      // these the snapshot-recovery Job is rejected with "must specify
      // limits.cpu for: bootstrap-controller,snapshot-recovery" and
      // the temp cluster sits at "Setting up primary" forever.
      resources,
      postgresql: src.spec?.postgresql,
      enableSuperuserAccess: src.spec?.enableSuperuserAccess,
      monitoring: src.spec?.monitoring,
      ...(plugins !== undefined ? { plugins } : {}),
      bootstrap: {
        recovery: {
          volumeSnapshots: {
            storage: {
              apiGroup: SNAPSHOT_API,
              kind: 'VolumeSnapshot',
              name: volumeSnapshotName,
            },
          },
          ...(recoveryTarget ? { recoveryTarget } : {}),
          ...(externalSourceName ? { source: externalSourceName } : {}),
        },
      },
      ...(externalSourceName && tempBarmanObjectStore ? {
        externalClusters: [
          {
            name: externalSourceName,
            plugin: {
              name: 'barman-cloud.cloudnative-pg.io',
              parameters: {
                barmanObjectName: tempBarmanObjectStore,
                // serverName MUST point at the SOURCE cluster — barman
                // namespaces archives by `<destPath>/<serverName>/...`.
                // Without this, the plugin would look under the temp
                // cluster's name + find nothing (verified by Phase 3
                // staging, see ci-postgres-barman-restore-check.sh
                // invariant #2).
                serverName: sourceClusterName,
              },
            },
          },
        ],
      } : {}),
    },
  };
}

/**
 * Main orchestrator. Holds the in-process lock for the duration.
 * Throws on unrecoverable error AFTER attempting auto-recovery of the
 * source cluster.
 */
export async function promotePostgresFromSnapshot(
  deps: PitrDeps,
  inputs: PitrInputs,
): Promise<PitrResult> {
  // Lock acquisition. Three call paths:
  //   (a) Route handler sets activeRestore via acquirePitrLockOrThrow
  //       (in-memory + DB), then calls this directly (legacy in-process
  //       path; still used by tests).
  //   (b) Job pod gets PITR_LOCK_HELD=true env var — the route already
  //       acquired the DB lock, but this is a fresh process so
  //       activeRestore is null. Read the persisted lock to populate
  //       activeRestore in this process (so finally can release it
  //       cleanly).
  //   (c) Direct call (e.g. tests, future cron) — no env, no lock.
  //       acquirePitrLockOrThrow handles it.
  if (!activeRestore && process.env.PITR_LOCK_HELD === 'true') {
    const persisted = await readPersistedLock(deps.db);
    if (!persisted) {
      throw new Error('PITR_LOCK_HELD=true but no persisted lock — orchestration cannot proceed');
    }
    activeRestore = { startedAt: new Date(persisted.startedAt), snapshot: persisted.snapshot };
  } else if (!activeRestore) {
    await acquirePitrLockOrThrow(deps.db, inputs);
  }
  const lockStartedAt = activeRestore!.startedAt;
  const startMs = nowMs();
  let downtimeStart: number | null = null;
  let downtimeEnd: number | null = null;
  const steps: PitrStep[] = [];
  const tempName = `${inputs.clusterName}-pitr-${Date.now()}`;
  let wrapped: { volumeSnapshotName: string; contentName: string } | null = null;
  let tempSnap: { volumeSnapshotName: string; contentName: string } | null = null;
  let tempSnapName: string | null = null;
  let sourceDeleted = false;
  let fluxSuspended = false;
  // Outcome flag for the finally's chip finalization. Stays null on
  // the success path; the top-level catch records the failure message.
  let orchestrationError: string | null = null;

  // P4b: append-only step recorder that persists to the DB lock so the
  // wizard's live progress modal can read /admin/postgres-restore/status
  // and see the timeline as it builds. Fire-and-forget DB write to avoid
  // adding await everywhere; the orchestrator is single-threaded, so
  // any later write contains the full prior history.
  //
  // PHANTOM-LOCK BARRIER: the `if (cur)` guard is load-bearing. The
  // finally block calls `clearPersistedLock` AFTER the last recordStep
  // (resume-flux). The async closure scheduled by that recordStep can
  // resolve AFTER clearPersistedLock — at which point `readPersistedLock`
  // returns null and we MUST skip the write. Without the guard, the
  // closure would resurrect a stale lock row that no live Job is
  // managing, and `recoverInterruptedRestore` at next platform-api
  // startup would treat it as a crashed restore and emit a spurious
  // admin notification. Do NOT remove the guard.
  const recordStep = (s: PitrStep): void => {
    steps.push(s);
    void (async () => {
      try {
        const cur = await readPersistedLock(deps.db);
        if (cur) {
          await writePersistedLock(deps.db, { ...cur, progressSteps: [...steps], progressInFlight: undefined });
        }
      } catch { /* best-effort */ }
    })();
  };

  // P4b: mark a long-running step as in-flight so the wizard can show
  // a running clock even when the step has no internal pushes. Cleared
  // automatically by the next recordStep call.
  const markInFlight = (stepName: string): void => {
    void (async () => {
      try {
        const cur = await readPersistedLock(deps.db);
        if (cur) {
          await writePersistedLock(deps.db, {
            ...cur,
            progressInFlight: { step: stepName, startedAt: new Date().toISOString() },
          });
        }
      } catch { /* best-effort */ }
    })();
  };
  // Hoisted so the catch block can reference the original cluster spec
  // (database/owner/secret/imageName/storage size) for auto-recovery.
  let pre: { snap: RawSnap; cluster: CnpgCluster; primaryPvc: string } | null = null;

  try {
    // 1. Pre-flight
    const t0 = nowMs();
    pre = await preflight(deps.k8s, deps.kubeconfigPath, inputs, steps);
    recordStep({ step: 'preflight', ok: true, elapsedMs: nowMs() - t0, detail: `primary=${pre.primaryPvc}` });

    // 1b. Longhorn scheduling-budget preflight (R17 item 3). The
    // recovery clone needs a brand-new replica of the full volume size;
    // prior PITRs' Retained PVs keep pinning budget, and starting the
    // cutover without headroom stalls mid-restore WITH THE DATABASE
    // DOWN (snapshot-recovery Init/FailedAttachVolume — reproduced
    // twice on testing /11). Fail fast HERE, before anything
    // destructive, with the reclaim candidates named. Skips cleanly on
    // non-Longhorn storage (local-path DinD) or unreadable state.
    const tB = nowMs();
    const budget = await checkLonghornBudgetForRecovery(deps.k8s, {
      namespace: inputs.clusterNamespace,
      pvcName: pre.primaryPvc,
    });
    recordStep({
      step: 'preflight-longhorn-budget',
      ok: budget.state !== 'insufficient',
      elapsedMs: nowMs() - tB,
      detail: budget.detail,
    });
    if (budget.state === 'insufficient') {
      throw new ApiError('PITR_INSUFFICIENT_STORAGE_BUDGET', budget.detail, 422);
    }

    // 2. Wrap snapshot. The Longhorn volume name == the PV name backing
    // the source PVC; preflight already resolved this via the snap CR's
    // .spec.volume field (and verified it matches a CNPG-managed PVC).
    const t1 = nowMs();
    const sourceLonghornVolume = pre.snap.spec?.volume;
    if (!sourceLonghornVolume) throw new Error('snapshot has no spec.volume — cannot wrap');
    wrapped = await wrapVolumeSnapshot(deps.k8s, inputs.clusterNamespace, inputs.snapshotName, sourceLonghornVolume);
    recordStep({ step: 'wrap-volume-snapshot', ok: true, elapsedMs: nowMs() - t1, detail: wrapped.volumeSnapshotName });

    // Phase-3 FAST-PATH: when no PITR target time is
    // requested, the temp cluster contributes ZERO value — its only
    // purpose is to apply WAL replay to a target time and then hand
    // off a frozen snapshot. For "restore to snapshot LSN" (the
    // common case for the system snapshot restore wizard), we can
    // skip steps 3-6 entirely and recreate the source directly from
    // the ORIGINAL wrapped VolumeSnapshot. Saves ~3-5 min of wall-
    // clock on small DBs (Longhorn 1-replica + CNPG bootstrap +
    // psql sanity probe + a second snapshot take). The cross-cluster
    // barman-promote snapshots (labeled barman-promote=true) ALSO
    // qualify for fast-path because they're a frozen point already.
    //
    // Operators can force the slow-path (always go through temp) by
    // setting PITR_FORCE_TEMP_CLUSTER=true on the platform-api Deploy
    // env. Default: skip temp when target time is null. Skipping is
    // safe because:
    //   - the original snapshot is already readyToUse (preflight
    //     guarantees that)
    //   - no WAL replay = no fault domain that warrants a dry-run
    //     in a throwaway cluster before touching production
    //   - the recreate-source step in path-B still validates by
    //     waitClusterHealthy + the actual psql connectivity check
    //     happens organically when platform-api reconnects.
    //
    // tempSnap == null marks "fast-path was taken"; the subsequent
    // steps fall through `wrapped` directly into step-8 recreate.
    const skipTempCluster = inputs.recoveryTargetTime === null
      && process.env.PITR_FORCE_TEMP_CLUSTER !== 'true';
    let usedFastPath = false;
    if (!skipTempCluster) {
      // SLOW-PATH: temp cluster (steps 3-6) for WAL replay to target.
      // 3. Bootstrap temp cluster
      const t2 = nowMs();
      const tempBody = buildRecoveryCluster(pre.cluster, tempName, inputs.clusterNamespace, wrapped.volumeSnapshotName, inputs.recoveryTargetTime, 1, true /* isTemp */);
      await createCustom(deps.k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', body: tempBody });
      recordStep({ step: 'create-temp-cluster', ok: true, elapsedMs: nowMs() - t2, detail: tempName });

      // 4. Wait + sanity probe
      const t3 = nowMs();
      markInFlight('temp-healthy');
      const tempHealth = await waitClusterHealthy(deps.k8s, inputs.clusterNamespace, tempName, 8 * 60_000);
      recordStep({ step: 'temp-healthy', ok: tempHealth.ok, elapsedMs: nowMs() - t3, detail: `phase=${tempHealth.phase ?? '?'} primary=${tempHealth.primary ?? '?'}` });
      if (!tempHealth.ok || !tempHealth.primary) throw new Error(`Temp cluster did not become healthy: phase=${tempHealth.phase}`);
      const probeDb = pre.cluster.spec!.bootstrap!.initdb!.database!;
      const probe = await probePsql(deps.kubeconfigPath, inputs.clusterNamespace, tempHealth.primary, probeDb, 'SELECT 1');
      recordStep({ step: 'temp-probe', ok: probe.ok, detail: probe.stdout || probe.stderr });
      if (!probe.ok) throw new Error(`Temp cluster psql probe failed: ${probe.stderr}`);
    } else {
      // FAST-PATH: no temp cluster — record skipped step so the
      // wizard's timeline stays in order and the operator can see
      // the optimization was active.
      usedFastPath = true;
      recordStep({ step: 'create-temp-cluster', ok: true, elapsedMs: 0, detail: 'SKIPPED (recoveryTargetTime=null — fast-path)' });
      recordStep({ step: 'temp-healthy', ok: true, elapsedMs: 0, detail: 'SKIPPED (no temp cluster needed)' });
      recordStep({ step: 'temp-probe', ok: true, elapsedMs: 0, detail: 'SKIPPED (no temp cluster to probe)' });
    }

    // 5. Quiesce consumers (downtime starts here).
    //
    // We DO NOT scale platform-api to 0 — this orchestration runs
    // INSIDE a platform-api pod, so scaling to 0 sends SIGTERM to the
    // orchestrator's own pod. The k8s graceful-shutdown window kills
    // the orchestration mid-flight (typically right before step 8
    // recreate-source completes), leaking the temp CNPG cluster +
    // wrapped VolumeSnapshots + the persisted DB lock. platform-api's
    // /healthz is unauthenticated and doesn't query postgres, so pods
    // stay Ready throughout the cutover; the auth middleware (which
    // does query postgres) returns 503 for the ~30s window where
    // postgres is being recreated, but that's transparent to the
    // orchestrator and recovers automatically.
    //
    // Stalwart IS scaled to 0 — it's a long-lived postgres tenant
    // for DKIM + mailbox metadata, and partial writes during cutover
    // can corrupt mailbox state. Scaling Stalwart down is safe
    // because Stalwart doesn't host the orchestration.
    downtimeStart = nowMs();
    const t5 = nowMs();
    await patchCustomMerge(deps.k8s, {
      group: 'apps', version: 'v1', namespace: 'mail', plural: 'statefulsets', name: 'stalwart-mail',
      body: { spec: { replicas: 0 } },
    }).catch(() => undefined);
    recordStep({ step: 'quiesce-consumers', ok: true, elapsedMs: nowMs() - t5, detail: 'stalwart-mail scaled to 0; platform-api left running (self-host)' });

    // 5b. Suspend the platform Flux Kustomization so its 5-min reconcile
    //     does not race delete-source + recreate-source. Without this,
    //     Flux re-applies the source Cluster CR (with bootstrap.initdb
    //     from git) DURING the gap between delete and recreate, and
    //     step 8 createCustom HTTP-409s — leaving the source up with
    //     an empty DB. fluxSuspended persists into the lock so the
    //     finally-block + recoverInterruptedRestore can guarantee
    //     resume even if the orchestrator crashes.
    const t5b = nowMs();
    fluxSuspended = await suspendFluxKustomization(deps.k8s);
    recordStep({
      step: 'suspend-flux',
      ok: true,
      elapsedMs: nowMs() - t5b,
      detail: fluxSuspended
        ? `${FLUX_KS_NAMESPACE}/${FLUX_KS_NAME} suspended for cutover`
        : `no Flux Kustomization at ${FLUX_KS_NAMESPACE}/${FLUX_KS_NAME} — no race possible`,
    });

    // 6. Snapshot the temp cluster's primary PVC so we can re-bootstrap
    //    the source Cluster name from the same point-in-time data.
    //    Longhorn snapshot CRs reference volumes by their Longhorn name
    //    (== PV name backing the PVC), not the PVC name. Look it up.
    //
    // FAST-PATH: when the temp cluster was skipped, the source rebuild
    // re-uses the ORIGINAL `wrapped` VolumeSnapshot — no handoff
    // snapshot needed. We populate tempSnap with the original wrapped
    // VolumeSnapshot reference so step 8 can read from a single
    // variable without branching the recreate logic.
    if (usedFastPath) {
      tempSnap = wrapped;
      recordStep({
        step: 'snapshot-temp-primary',
        ok: true,
        elapsedMs: 0,
        detail: `SKIPPED (fast-path uses ${wrapped.volumeSnapshotName} directly)`,
      });
    } else {
      const t6 = nowMs();
      // Slow-path lives here. We know tempHealth was set (slow-path branch).
      // Re-read it from the SAME local context — the variable is in the
      // if-block's scope so we re-resolve currentPrimary off the live
      // tempName instead.
      const tempCluster = await getCustom<CnpgCluster>(deps.k8s, {
        group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace,
        plural: 'clusters', name: tempName,
      });
      const tempPrimaryPvc = tempCluster.status?.currentPrimary;
      if (!tempPrimaryPvc) throw new Error('Temp cluster lost currentPrimary between probe and snapshot');
      const tempPvcObj = await deps.k8s.core.readNamespacedPersistentVolumeClaim({
        namespace: inputs.clusterNamespace, name: tempPrimaryPvc,
      } as unknown as Parameters<typeof deps.k8s.core.readNamespacedPersistentVolumeClaim>[0]) as { spec?: { volumeName?: string } };
      const tempLonghornVolume = tempPvcObj.spec?.volumeName;
      if (!tempLonghornVolume) throw new Error(`Temp primary PVC ${tempPrimaryPvc} has no .spec.volumeName — cannot snapshot`);
      tempSnapName = `pitr-handoff-${Date.now()}`;
      await createCustom(deps.k8s, {
        group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots',
        body: {
          apiVersion: `${LH_GROUP}/${LH_VERSION}`, kind: 'Snapshot',
          // Labels: pitr-restore=true + pitr-namespace=<source ns>. The
          // longhorn-system namespace is shared across PITR runs from
          // any source cluster — startup cleanup uses the labelSelector
          // to delete only this orchestration's leftovers.
          metadata: { name: tempSnapName, namespace: LH_NS, labels: pitrLabels(inputs.clusterNamespace) },
          spec: { volume: tempLonghornVolume, createSnapshot: true },
        },
      });
      // Wait for ready
      let tempSnapReady = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2_000));
        try {
          const s = await getCustom<RawSnap>(deps.k8s, { group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots', name: tempSnapName });
          if (s.status?.readyToUse === true) { tempSnapReady = true; break; }
        } catch { /* keep */ }
      }
      if (!tempSnapReady) throw new Error('Temp cluster handoff snapshot did not become ready');
      tempSnap = await wrapVolumeSnapshot(deps.k8s, inputs.clusterNamespace, tempSnapName, tempLonghornVolume);
      recordStep({ step: 'snapshot-temp-primary', ok: true, elapsedMs: nowMs() - t6, detail: tempSnap.volumeSnapshotName });
    }

    // Persist crash-safe marker BEFORE the destructive cutover. If
    // platform-api dies between here and the successful unwind below,
    // the next startup's recoverInterruptedRestore will surface a
    // sticky admin notification with enough context to recover by hand.
    await writePersistedLock(deps.db, {
      startedAt: lockStartedAt.toISOString(),
      snapshot: inputs.snapshotName,
      clusterNamespace: inputs.clusterNamespace,
      clusterName: inputs.clusterName,
      tempClusterName: tempName,
      phase: 'cutover',
      // Persist for recoverInterruptedRestore: if the orchestration
      // dies before step 8b, the next platform-api startup uses this
      // to normalize the rebuilt source cluster's bootstrap.
      originalInitdb: pre.cluster.spec?.bootstrap?.initdb,
      // Persist whether we suspended Flux so recoverInterruptedRestore
      // can resume it (the finally block in this function only runs if
      // the same process survives — Job-pod kill / OOM / node failure
      // all need the next-boot recovery path to handle resume).
      fluxSuspended,
      ...(fluxSuspended ? { fluxTarget: CONFIGURED_FLUX_TARGET } : {}),
    });

    // 7. Delete source (PVCs survive: Retain reclaim)
    const t7 = nowMs();
    markInFlight('delete-source');
    await deleteCustom(deps.k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName });
    sourceDeleted = true;
    // Stop the source cluster's pods with a short grace period instead of waiting
    // out Postgres's own shutdown. The data they hold is discarded (the restore
    // comes from an earlier snapshot), and the new same-named primary in step 8
    // cannot start until they are gone. Not grace 0: see source-pods.ts. That
    // left every platform-api connection hanging for 15 minutes. PVCs survive
    // via Retain reclaim.
    const stopped = await stopSourcePods(deps.k8s, inputs.clusterNamespace, inputs.clusterName);
    if (stopped.remaining.length > 0) {
      console.warn(`[pitr] source pods not confirmed gone, even after a force delete: ${stopped.remaining.join(', ')}`);
    }
    // CNPG finalizer cleanup takes 30-60s (seconds once the pods are gone)
    for (let i = 0; i < 90; i++) {
      try {
        await getCustom<CnpgCluster>(deps.k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName });
        await new Promise((r) => setTimeout(r, 2_000));
      } catch { break; }
    }
    recordStep({ step: 'delete-source', ok: true, elapsedMs: nowMs() - t7, detail: describeStoppedPods(stopped) });

    // 8. Re-create source Cluster from temp's snapshot.
    //
    // Phase 4a perf opt: Recreate with instances=1 first
    // (primary only) and wait for primary healthy. Then immediately
    // PATCH the spec.instances back to the source's original HA count
    // and let the CNPG operator build the replicas in background. This
    // cuts the orchestrator's wall-clock by ~4min per HA replica vs.
    // the previous "create with N + wait for N healthy" approach.
    //
    // Trade-off: when the Job exits success the new cluster has the
    // primary up but replicas pending. CNPG handles the replica build
    // (streaming clone + WAL sync) automatically; the cluster reaches
    // full HA over the next ~4 min/replica. The `recreate-source` step
    // detail carries `pendingReplicas=N` so the wizard's progress modal
    // can surface "primary up + N replicas building" instead of
    // claiming the restore finished an HA cluster.
    //
    // Timeout: 8 min for the primary's snapshot recovery — single
    // instance, no replica wait. Single-instance clusters retain the
    // exact same behavior as before (recreate + wait for 1 healthy).
    const t8 = nowMs();
    const targetInstances = pre.cluster.spec?.instances ?? 1;
    const recreateTimeoutMs = 8 * 60_000;
    const newSrcBody = buildRecoveryCluster(
      pre.cluster, inputs.clusterName, inputs.clusterNamespace,
      tempSnap.volumeSnapshotName, null /* no PITR — temp already replayed */,
      1, // PHASE 4a: bring primary up first; scale to targetInstances in step 8a
      false /* isTemp: rebuilding the production source */,
    );
    await createCustom(deps.k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', body: newSrcBody });
    markInFlight('recreate-source');
    const srcHealth = await waitClusterHealthy(deps.k8s, inputs.clusterNamespace, inputs.clusterName, recreateTimeoutMs);
    const pendingReplicas = Math.max(0, targetInstances - 1);
    recordStep({
      step: 'recreate-source',
      ok: srcHealth.ok,
      elapsedMs: nowMs() - t8,
      detail: `phase=${srcHealth.phase ?? '?'} primary=up pendingReplicas=${pendingReplicas} (CNPG builds replicas in background)`,
    });
    if (!srcHealth.ok) throw new Error(`Recreated source cluster did not become healthy: phase=${srcHealth.phase}`);

    // 8a.0 (barman-sidecar wait) INTENTIONALLY MOVED to step 10d — see there.
    // It used to run HERE, right after recreate-source, and correctly saw the
    // sidecar. But normalize-bootstrap (spec patch) and resume-flux (manifest
    // re-apply) roll the primary AGAIN afterwards, each briefly dropping the
    // sidecar; for single-instance clusters wait-ha-stable is skipped, so the
    // orchestration returned during that re-injection gap (staging rc.17
    // postgres-pitr 9b). The wait must be the FINAL gate, after every step that
    // can roll the pod. Same pattern + reason as wait-ha-stable (Task #105).

    // 8a. Scale back to the source's original HA instance count.
    // PATCH spec.instances; CNPG schedules the replica build async.
    // We do NOT wait — the Job returns success here and the operator
    // sees "primary up, N replicas building" in the progress modal.
    if (targetInstances > 1) {
      const t8a = nowMs();
      try {
        await patchCustomMerge(deps.k8s, {
          group: CNPG_GROUP, version: CNPG_VERSION,
          namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName,
          body: { spec: { instances: targetInstances } },
        });
        recordStep({
          step: 'scale-up-to-source-ha',
          ok: true,
          elapsedMs: nowMs() - t8a,
          detail: `patched instances=1→${targetInstances}; replicas build async in CNPG`,
        });
      } catch (err) {
        recordStep({
          step: 'scale-up-to-source-ha',
          ok: false,
          elapsedMs: nowMs() - t8a,
          detail: `patch failed: ${(err as Error).message}; operator must scale manually: kubectl -n ${inputs.clusterNamespace} patch cluster ${inputs.clusterName} --type=merge -p '{"spec":{"instances":${targetInstances}}}'`,
        });
        // Don't throw — primary is up + data is restored. Scale-up
        // failure is non-fatal, surfaced as an operator-actionable step.
      }
    }

    // 8a.2 Wait for HA to fully stabilize.
    //
    // Without this wait, the orchestrator declares done as soon as the
    // primary is up, but CNPG fires an UpgradingInstance event ~60s
    // after the last replica becomes ready (live-captured on staging:
    // 17:00:40 CreatingInstance system-db-3 → 17:01:38
    // UpgradingInstance system-db-1). The primary then rolls in-place
    // for 3-5 min — the operator sees the task-center chip turn green
    // while the cluster spec.phase oscillates through "Primary instance
    // is being restarted without a switchover" → "Cluster in healthy
    // state". Confusing UX: "chip says done but cluster says no".
    //
    // This wait ABSORBS that rolling cycle into the orchestrator's
    // wall-clock so chip-green == cluster-actually-healthy. Trade-off
    // is +3-5 min on the orchestration timer for HA clusters.
    // Single-instance clusters (targetInstances == 1) skip — no
    // replica scale-up, no upgrade cycle.
    //
    // Operator escape hatch: PITR_SKIP_HA_STABLE_WAIT=true on the
    // platform-api Deploy env restores the original "fast chip-green +
    // oscillate after" behavior for users who'd rather see the chip
    // settle quickly + tolerate the post-orchestration cycle.
    // wait-ha-stable is INTENTIONALLY MOVED below resume-flux (Task #105
    // ). The original location here only caught the
    // CNPG-internal post-scale-up rolling restart; it MISSED the
    // SECOND restart cycle Flux triggers when it re-applies the git
    // manifest (~30-60s of additional oscillation after the chip
    // turned green). Moving the wait below the in-main-path resume-flux
    // (added at end of step 10 cleanup) catches both cycles in a
    // single wait. See the new step 10b in the order:
    //   recreate-source → scale-up-to-source-ha → normalize-bootstrap
    //   → restore-consumers → cleanup → RESUME-FLUX → WAIT-HA-STABLE
    //   → notify

    // 8b. Normalize spec.bootstrap so Flux's apply of the original git
    // manifest (which has bootstrap.initdb) doesn't conflict with our
    // runtime spec.bootstrap.recovery. CNPG's webhook rejects clusters
    // proposing both bootstrap types; the strategic-merge from git
    // submits a body that combines initdb (git) + recovery (live)
    // and the apply fails with "Only one bootstrap method".
    //
    // Task #80 investigation: the previous merge-patch shape
    // `{spec:{bootstrap:{recovery:null,initdb:X}}}` recorded ok=true but
    // the live spec retained recovery + dropped initdb — CNPG appears
    // to silently strip the null-delete in merge-patch when the field
    // is referenced as the recovery source the cluster bootstrapped
    // from. Switching to JSON-patch op:remove + op:add — atomic, no
    // null-delete ambiguity — fixes the drift. The post-patch read-back
    // confirms the spec landed; if not, the step records ok=false +
    // surfaces the manual kubectl command in the admin notification.
    const t8b = nowMs();
    try {
      const originalInitdb = pre.cluster.spec?.bootstrap?.initdb;
      if (!originalInitdb) {
        recordStep({ step: 'normalize-bootstrap', ok: true, elapsedMs: nowMs() - t8b, detail: 'no original initdb — skipped' });
      } else {
        await patchCustomJson(deps.k8s, {
          group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName,
          body: [
            { op: 'remove', path: '/spec/bootstrap/recovery' },
            { op: 'add', path: '/spec/bootstrap/initdb', value: originalInitdb },
          ],
        });
        // Post-patch verification — read the live spec back + assert
        // recovery is gone. CNPG's reconciler can race with our patch
        // (caught live on staging); the read-back catches
        // that case + surfaces a clear operator-actionable step result.
        const live = await getCustom<CnpgCluster>(deps.k8s, {
          group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace,
          plural: 'clusters', name: inputs.clusterName,
        });
        const stillHasRecovery = live.spec?.bootstrap?.recovery !== undefined;
        const hasInitdb = live.spec?.bootstrap?.initdb?.database !== undefined;
        if (!stillHasRecovery && hasInitdb) {
          recordStep({ step: 'normalize-bootstrap', ok: true, elapsedMs: nowMs() - t8b, detail: 'spec.bootstrap=initdb (recovery cleared, verified)' });
        } else {
          // Drift detected — try one more JSON-patch round, then
          // surface as ok=false if STILL drifting.
          try {
            await patchCustomJson(deps.k8s, {
              group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName,
              body: [
                { op: 'remove', path: '/spec/bootstrap/recovery' },
                { op: 'add', path: '/spec/bootstrap/initdb', value: originalInitdb },
              ],
            });
            const retryLive = await getCustom<CnpgCluster>(deps.k8s, {
              group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace,
              plural: 'clusters', name: inputs.clusterName,
            });
            const retryHasRecovery = retryLive.spec?.bootstrap?.recovery !== undefined;
            const retryHasInitdb = retryLive.spec?.bootstrap?.initdb?.database !== undefined;
            if (!retryHasRecovery && retryHasInitdb) {
              recordStep({ step: 'normalize-bootstrap', ok: true, elapsedMs: nowMs() - t8b, detail: 'spec.bootstrap=initdb (cleared after 1 retry)' });
            } else {
              recordStep({
                step: 'normalize-bootstrap', ok: false, elapsedMs: nowMs() - t8b,
                detail: `patch accepted by API but drifted back (stillHasRecovery=${retryHasRecovery} hasInitdb=${retryHasInitdb}). Manual fix: kubectl -n ${inputs.clusterNamespace} patch cluster ${inputs.clusterName} --type=json -p='[{"op":"remove","path":"/spec/bootstrap/recovery"},{"op":"add","path":"/spec/bootstrap/initdb","value":${JSON.stringify(originalInitdb)}}]'`,
              });
            }
          } catch (retryErr) {
            recordStep({
              step: 'normalize-bootstrap', ok: false, elapsedMs: nowMs() - t8b,
              detail: `retry failed: ${(retryErr as Error).message}. Manual fix: kubectl -n ${inputs.clusterNamespace} patch cluster ${inputs.clusterName} --type=json -p='[{"op":"remove","path":"/spec/bootstrap/recovery"},{"op":"add","path":"/spec/bootstrap/initdb","value":${JSON.stringify(originalInitdb)}}]'`,
            });
          }
        }
      }
    } catch (err) {
      recordStep({
        step: 'normalize-bootstrap', ok: false, elapsedMs: nowMs() - t8b,
        detail: `failed: ${(err as Error).message}. Manual fix: kubectl patch cluster -n ${inputs.clusterNamespace} ${inputs.clusterName} --type=json -p='[{"op":"remove","path":"/spec/bootstrap/recovery"},{"op":"add","path":"/spec/bootstrap/initdb","value":<original>}]'`,
      });
    }

    // 9. Restore consumers (only Stalwart — platform-api was never
    // scaled down; see step 5).
    const t9 = nowMs();
    await patchCustomMerge(deps.k8s, {
      group: 'apps', version: 'v1', namespace: 'mail', plural: 'statefulsets', name: 'stalwart-mail',
      body: { spec: { replicas: 1 } },
    }).catch(() => undefined);
    downtimeEnd = nowMs();
    recordStep({ step: 'restore-consumers', ok: true, elapsedMs: nowMs() - t9, detail: 'stalwart-mail scaled to 1' });

    // 10. Cleanup
    //
    // Fast-path (skipTempCluster): no temp Cluster CR + tempSnap ===
    // wrapped, so we skip the temp-cluster delete entirely + only
    // delete `wrapped` once. tempSnapName is null too. The slow-path
    // deletes everything as before.
    const t10 = nowMs();
    if (!usedFastPath) {
      await deleteCustom(deps.k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: tempName }).catch(() => undefined);
    }
    await deleteVolumeSnapshot(deps.k8s, inputs.clusterNamespace, wrapped.volumeSnapshotName, wrapped.contentName).catch(() => undefined);
    if (!usedFastPath) {
      // Slow-path: tempSnap is a SEPARATE handoff VolumeSnapshot from
      // wrapped, so it needs its own delete. Fast-path: tempSnap is
      // the SAME reference as wrapped — already deleted above.
      await deleteVolumeSnapshot(deps.k8s, inputs.clusterNamespace, tempSnap.volumeSnapshotName, tempSnap.contentName).catch(() => undefined);
    }
    if (tempSnapName) {
      await deleteCustom(deps.k8s, { group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots', name: tempSnapName }).catch(() => undefined);
    }
    recordStep({ step: 'cleanup', ok: true, elapsedMs: nowMs() - t10, detail: usedFastPath ? 'fast-path: no temp cluster to clean' : 'slow-path: temp cluster + handoff snapshot removed' });

    // 10b. Resume Flux on the main path.
    //
    // Original placement was finally-block only; that meant the chip
    // could turn green BEFORE Flux re-applied the original git
    // manifest, and the manifest reapply triggers a SECOND CNPG
    // rolling-restart cycle (~30-60s) visible to the operator as
    // "Primary instance is being restarted" oscillation after task
    // completion. By resuming Flux here + waiting for the resulting
    // cycle in step 10c below, the chip only goes green once both
    // the CNPG post-scale-up cycle AND the Flux-triggered cycle have
    // settled. The finally-block resume below remains as a failsafe
    // for failure paths (we toggle fluxSuspended=false on success
    // so the finally branch becomes a no-op).
    if (fluxSuspended) {
      const t10b = nowMs();
      markInFlight('resume-flux');
      try {
        await resumeFluxKustomization(deps.k8s);
        recordStep({ step: 'resume-flux', ok: true, elapsedMs: nowMs() - t10b, detail: `${FLUX_KS_NAMESPACE}/${FLUX_KS_NAME} resumed (main path)` });
        fluxSuspended = false;
      } catch (rerr) {
        recordStep({
          step: 'resume-flux', ok: false, elapsedMs: nowMs() - t10b,
          detail: `failed: ${(rerr as Error).message}. Finally block will retry; if that also fails, run: flux resume kustomization ${FLUX_KS_NAME} -n ${FLUX_KS_NAMESPACE}`,
        });
        // Leave fluxSuspended=true so the finally block retries.
      }
    }

    // 10c. Wait-ha-stable — absorbs both rolling-restart cycles
    // (CNPG-internal post-scale-up + Flux-triggered manifest reapply)
    // into the orchestrator's wall-clock so chip-green == cluster
    // actually healthy. Single-instance clusters skip (no replica
    // scale-up → no rolling cycle to wait for).
    //
    // Operator escape hatch: PITR_SKIP_HA_STABLE_WAIT=true on the
    // platform-api Deploy env restores the original "fast chip-green +
    // oscillate after" behavior.
    if (targetInstances > 1 && process.env.PITR_SKIP_HA_STABLE_WAIT !== 'true') {
      const t10c = nowMs();
      markInFlight('wait-ha-stable');
      const stableTimeoutMs = 8 * 60_000;
      const stable = await waitClusterFullyStable(
        deps.k8s, inputs.clusterNamespace, inputs.clusterName,
        targetInstances, stableTimeoutMs,
      );
      recordStep({
        step: 'wait-ha-stable',
        ok: stable.ok,
        elapsedMs: nowMs() - t10c,
        detail: stable.ok
          ? `cluster fully stable: ready=${stable.ready}/${targetInstances} phase=${stable.phase ?? '?'}`
          : `cluster did not fully stabilize within ${Math.round(stableTimeoutMs / 1000)}s (ready=${stable.ready}/${targetInstances} phase=${stable.phase ?? '?'}). Primary IS up — operator can monitor convergence via /cluster status.`,
      });
      // Non-fatal — primary is up + serving even if CNPG/Flux are
      // still rolling some replicas in background.
    }

    // 10d. Wait for the WAL-archiver plugin sidecar — FINAL gate.
    //
    // Runs LAST, after every step that can roll the primary (recreate-source,
    // scale-up-to-source-ha, normalize-bootstrap, resume-flux, wait-ha-stable),
    // so it validates archiving on the pod the cluster actually SETTLES on.
    // CNPG 1.29.1 + plugin-barman-cloud injects the sidecar only when it
    // (re)creates the instance pod, on a reconcile AFTER "cluster healthy" — so
    // each post-restore roll briefly leaves the primary NOT archiving WAL.
    // Declaring the restore done in that window is a continuous-backup gap.
    // waitForBarmanSidecar: requires the sidecar STABLY present (rides out a
    // roll), and once the plugin Deployment is Ready forces a recreate to trigger
    // injection (re-armable across successive rolls). Gated on the source using
    // barman; bounded (8m) + NON-FATAL (loud, operator-actionable step on
    // timeout — data is restored + the primary serves regardless).
    if (specHasBarmanPlugin(pre.cluster.spec)) {
      const t10d = nowMs();
      const sidecar = await waitForBarmanSidecar(
        deps.k8s, inputs.clusterNamespace, inputs.clusterName, 8 * 60_000,
        { stableChecks: 3 },   // ~15s continuously present → survived the post-restore rolls
      );
      recordStep({
        step: 'wait-barman-sidecar',
        ok: sidecar.ok,
        elapsedMs: nowMs() - t10d,
        detail: sidecar.ok
          ? `plugin-barman-cloud sidecar stable on ${sidecar.primary ?? 'primary'} — WAL archiving re-established${sidecar.nudged ? ' (forced a primary recreate to trigger injection)' : ''}`
          : `plugin-barman-cloud sidecar NOT stable within 8m on ${sidecar.primary ?? 'primary'}${sidecar.nudged ? ' (forced a recreate; still absent — the plugin Deployment cnpg-system/barman-cloud may be unhealthy)' : ' (could not force injection — plugin Deployment cnpg-system/barman-cloud not Ready)'}; WAL archiving may be delayed — verify: kubectl -n ${inputs.clusterNamespace} get pod ${sidecar.primary ?? '<primary>'} -o jsonpath='{.spec.initContainers[*].name}'`,
      });
    }

    // 11. Notify — NON-FATAL.
    //
    // emitAdminNotification queries `users` to find super_admin/admin
    // recipients. After a self-cluster restore (system-db PITR or
    // barman-promote into system-db), the orchestrator's DB connection
    // may transiently fail auth while CNPG is re-syncing the platform
    // user's password against the rebuild — the cluster IS up, data IS
    // correct, but the auth-credential reconciler hasn't caught up yet
    // (caught live on staging). The notification is a UX
    // courtesy, not a correctness requirement; swallow any auth error
    // here so the orchestration succeeds + downstream pitr-job.ts can
    // run the barman-promote cleanup (side-by-side cluster delete).
    const downtimeMs = (downtimeEnd ?? nowMs()) - (downtimeStart ?? startMs);
    try {
      await emitAdminNotification(
        deps.db,
        `PITR restore of ${inputs.clusterNamespace}/${inputs.clusterName} from snapshot ${inputs.snapshotName} ` +
        `(target=${inputs.recoveryTargetTime ?? 'snapshot LSN'}) completed in ${Math.round((nowMs() - startMs) / 1000)}s. ` +
        `Cluster downtime: ${Math.round(downtimeMs / 1000)}s. Initiated by user ${inputs.actorUserId ?? '(unknown)'}.`,
        'Postgres PITR completed',
      );
    } catch (err) {
      // Best-effort — orchestration is functionally complete.
      console.warn(JSON.stringify({
        msg: 'pitr-job: post-success admin notification failed (non-fatal)',
        error: (err as Error).message,
      }));
    }

    return {
      clusterName: inputs.clusterName,
      snapshotName: inputs.snapshotName,
      recoveryTargetTime: inputs.recoveryTargetTime,
      steps,
      downtimeMs,
      tempClusterName: tempName,
    };
  } catch (err) {
    const errMsg = (err as Error).message;
    orchestrationError = errMsg;
    recordStep({ step: 'orchestration-failed', ok: false, detail: errMsg });

    // Auto-recovery: if we already deleted the source, try to recreate
    // it from the ORIGINAL snapshot (which still exists). Source PVCs
    // are Retain-policy so they survived; CNPG bootstraps fresh from
    // the snapshot for cleanliness. Carry over the ORIGINAL cluster's
    // identity (database/owner/secret/imageName/storage size/instances)
    // — without these, CNPG would create a blank cluster that comes up
    // "healthy" but has no application data.
    if (sourceDeleted && pre && wrapped) {
      try {
        const recoveryBody = buildRecoveryCluster(
          pre.cluster,
          inputs.clusterName, inputs.clusterNamespace,
          wrapped.volumeSnapshotName,
          null, pre.cluster.spec?.instances ?? 1,
          false /* isTemp: rebuilding production source */,
        );
        await createCustom(deps.k8s, { group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', body: recoveryBody });
        recordStep({ step: 'auto-recovery', ok: true, detail: 'recreated source cluster from original snapshot' });
      } catch (rerr) {
        recordStep({ step: 'auto-recovery', ok: false, detail: (rerr as Error).message });
      }
    } else if (sourceDeleted) {
      recordStep({ step: 'auto-recovery', ok: false, detail: 'cannot auto-recover: missing pre-flight cluster ref or wrapped snapshot' });
    }

    // Cleanup whatever we can — including the temp cluster (otherwise
    // it pins the snapshot-derived PVC and accumulates orphaned
    // Longhorn volumes across repeated failed restores).
    await deleteCustom(deps.k8s, {
      group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: tempName,
    }).catch(() => undefined);
    if (tempSnap) await deleteVolumeSnapshot(deps.k8s, inputs.clusterNamespace, tempSnap.volumeSnapshotName, tempSnap.contentName).catch(() => undefined);
    if (wrapped) await deleteVolumeSnapshot(deps.k8s, inputs.clusterNamespace, wrapped.volumeSnapshotName, wrapped.contentName).catch(() => undefined);
    if (tempSnapName) {
      await deleteCustom(deps.k8s, {
        group: LH_GROUP, version: LH_VERSION, namespace: LH_NS, plural: 'snapshots', name: tempSnapName,
      }).catch(() => undefined);
    }

    // Best-effort failure notification — wrapped so a DB connection
    // error here (postgres briefly unreachable mid-cutover) doesn't
    // MASK the original cause of failure. Live regression caught
    // in sc2 harness: emitAdminNotification threw
    // "Failed query: select id from users... ECONNREFUSED" because
    // the new primary was still booting; that error replaced the
    // REAL underlying error in the thrown exception, leaving the
    // operator without diagnostic context AND blanking the chip
    // (e.steps was never attached because emitAdminNotification
    // threw before the attach below).
    try {
      await emitAdminNotification(
        deps.db,
        `PITR restore of ${inputs.clusterNamespace}/${inputs.clusterName} FAILED at step "${steps.at(-1)?.step}": ${errMsg}. ` +
        `Inspect platform-api logs and the postgres Cluster CR. Source PVCs were Retain-policy so the underlying data still exists.`,
        'Postgres PITR FAILED',
      );
    } catch (notifyErr) {
      console.warn(JSON.stringify({
        msg: 'pitr-job: failure-path admin notification ALSO failed (non-fatal — original error preserved)',
        notifyError: (notifyErr as Error).message,
      }));
    }

    const e = err instanceof Error ? err : new Error(String(err));
    (e as Error & { steps?: PitrStep[] }).steps = steps;
    throw e;
  } finally {
    // Best-effort bootstrap normalization on the FAILURE path (the
    // success path already ran step 8b). When the orchestration dies
    // between recreate-source and normalize-bootstrap (e.g. the
    // snapshot-recovery volume can't schedule — caught live on testing
    // with Longhorn "insufficient storage"), the rebuilt
    // Cluster CR keeps spec.bootstrap.recovery. This finally also
    // clears the persisted lock below, so recoverInterruptedRestore at
    // the next platform-api start finds NOTHING to recover — and every
    // subsequent Flux apply merges git's bootstrap.initdb into the
    // live recovery stanza and is rejected by CNPG's webhook ("Only
    // one bootstrap method"), wedging the entire platform Kustomization
    // until an operator hand-patches the CR. Normalize here, BEFORE the
    // Flux resume, so the first post-resume apply already validates.
    if (sourceDeleted && pre?.cluster.spec?.bootstrap?.initdb) {
      try {
        const liveSrc = await getCustom<CnpgCluster>(deps.k8s, {
          group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace,
          plural: 'clusters', name: inputs.clusterName,
        }).catch(() => null);
        if (liveSrc && liveSrc.spec?.bootstrap?.recovery !== undefined) {
          await patchCustomJson(deps.k8s, {
            group: CNPG_GROUP, version: CNPG_VERSION, namespace: inputs.clusterNamespace, plural: 'clusters', name: inputs.clusterName,
            body: [
              { op: 'remove', path: '/spec/bootstrap/recovery' },
              { op: 'add', path: '/spec/bootstrap/initdb', value: pre.cluster.spec.bootstrap.initdb },
            ],
          });
          recordStep({ step: 'normalize-bootstrap', ok: true, detail: 'normalized in failure-path finally (recovery → initdb)' });
        }
      } catch (nerr) {
        recordStep({
          step: 'normalize-bootstrap', ok: false,
          detail: `failure-path normalize failed: ${(nerr as Error).message}. ` +
            `Flux applies will be rejected by CNPG ("Only one bootstrap method") until the CR is patched: ` +
            `kubectl patch cluster ${inputs.clusterName} -n ${inputs.clusterNamespace} --type=json -p '[{"op":"remove","path":"/spec/bootstrap/recovery"}]'`,
        });
      }
    }
    // Always resume Flux if we suspended it, even on the failure path.
    // Without this, a thrown error before the success-path `finally`
    // would leave Flux suspended forever — no manifest changes propagate
    // (storage tier flips, ingress, scaling, anything) until an operator
    // notices and runs `flux resume kustomization platform`.
    if (fluxSuspended) {
      try {
        await resumeFluxKustomization(deps.k8s);
        recordStep({ step: 'resume-flux', ok: true, detail: `${FLUX_KS_NAMESPACE}/${FLUX_KS_NAME} resumed` });
      } catch (rerr) {
        recordStep({
          step: 'resume-flux', ok: false,
          detail: `failed: ${(rerr as Error).message}. Run: flux resume kustomization ${FLUX_KS_NAME} -n ${FLUX_KS_NAMESPACE}`,
        });
        // Surface to admins so the cluster doesn't sit in suspended-Flux
        // limbo silently — this is the only place a successful PITR
        // could leave the platform partially broken.
        await emitAdminNotification(
          deps.db,
          `PITR cleanup left Flux Kustomization ${FLUX_KS_NAMESPACE}/${FLUX_KS_NAME} suspended (resume failed: ${(rerr as Error).message}). ` +
          `Manifest changes will NOT reconcile until an operator runs: flux resume kustomization ${FLUX_KS_NAME} -n ${FLUX_KS_NAMESPACE}`,
          'PITR — Flux Kustomization stuck suspended',
        ).catch(() => undefined);
      }
    }
    // Always release both locks AND finalize the task chip, even on
    // the success path. This MUST go through releasePitrLock (not bare
    // clearPersistedLock): the bare clear left the `postgres.pitr`
    // tasks row stuck `running` forever whenever the orchestration
    // failed — the watchdog can't repair it either once
    // ttlSecondsAfterFinished reaps the Failed Job CR (caught live on
    // testing: a stale running chip from a failed PITR
    // blocked every subsequent backup-target drain with
    // inflightSampleKinds=["postgres.pitr"]). releasePitrLock's chip
    // update targets `status='running'` only, so a path that already
    // finalized is a harmless no-op.
    await releasePitrLock(deps.db, {
      failed: orchestrationError !== null,
      error: orchestrationError,
    }).catch(() => undefined);
  }
}

// ─── Job-based orchestration ────────────────────────────────────────────────

export interface CreatePitrJobInputs {
  readonly clusterNamespace: string;
  readonly clusterName: string;
  readonly snapshotName: string;
  readonly recoveryTargetTime: string | null;
  readonly actorUserId: string | null;
  /** Container image of the platform-api build that holds the pitr-job
   * CLI. Read from the platform-version ConfigMap so the Job uses the
   * same code as the API that triggered it. */
  readonly image: string;
  /** Phase 3.1: additional env vars appended to the Job
   *  pod's env array. Used by the barman-restore promote flow to pass
   *  BARMAN_PROMOTE_MODE=true + BARMAN_PROMOTE_RESTORED_CLUSTER=<name>
   *  so pitr-job.ts can delete the side-by-side cluster after success.
   *  Additive only — does NOT replace any existing PITR_* env vars. */
  readonly extraEnv?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

/**
 * Operator overrides read by the restore orchestration, which runs in the
 * Job, not in platform-api. The Job gets only the env createPitrJob lists,
 * so an override set on the platform-api Deployment has to be forwarded —
 * without it, a renamed Flux Kustomization was never suspended for the
 * cutover, and the slow-path / HA-wait switches did nothing.
 */
export const PITR_OPERATOR_OVERRIDES = [
  'PITR_FLUX_KS_NAME',
  'PITR_FLUX_KS_NAMESPACE',
  'PITR_FORCE_TEMP_CLUSTER',
  'PITR_SKIP_HA_STABLE_WAIT',
] as const;

export interface CreatePitrJobResult {
  readonly jobName: string;
  readonly namespace: string;
}

/**
 * Create a one-shot Kubernetes Job that runs the PITR orchestration in
 * a dedicated pod (instead of inside platform-api's process).
 *
 * IMPORTANT: the route handler MUST have called acquirePitrLockOrThrow
 * BEFORE this. The Job pod is a fresh process — its `activeRestore` is
 * null and it would race-acquire the lock against the route's own lock,
 * fail 409, and exit 1 on every invocation. Instead the route owns the
 * lock and the Job pod skips re-acquire by setting PITR_LOCK_HELD=true.
 *
 * The Job:
 *   - Uses the platform-api ServiceAccount (already has all RBAC for
 *     CNPG / Longhorn / VolumeSnapshot / deployments / statefulsets)
 *   - Inherits DATABASE_URL + JWT_SECRET from the same Secret chain
 *   - Runs `node dist/cli/pitr-job.js` (bypasses docker-entrypoint.sh's
 *     migrate + server startup)
 *   - backoffLimit: 0 — no retries; failed Jobs surface as admin
 *     notifications via the orchestrator's catch path
 *   - ttlSecondsAfterFinished: 86400 — auto-clean the Job pod after
 *     24 hours so operators have time to inspect logs
 *   - imagePullPolicy: Always — the image tag is mutable (`:latest` /
 *     `:0.0.0-<sha>` may be re-tagged), so force a pull every time to
 *     match the registry's current state for that tag
 *   - Labels: pitr-restore=true + pitr-namespace=<source ns> so
 *     recoverInterruptedRestore can match orphan Jobs the same way it
 *     matches temp clusters / VolumeSnapshots
 */
export async function createPitrJob(
  k8s: K8sClients,
  inputs: CreatePitrJobInputs,
): Promise<CreatePitrJobResult> {
  const ts = Date.now();
  // Truncate clusterName to keep the Job name under the K8s 63-char
  // DNS label limit. `pitr-` (5) + truncated (≤28) + `-` (1) + ts (13)
  // = ≤47 chars. clusterName validation in routes.ts allows up to 253
  // chars but real clusters are <30; truncating preserves uniqueness
  // for any practical case.
  const safeName = inputs.clusterName.slice(0, 28);
  const jobName = `pitr-${safeName}-${ts}`;
  // Job runs in the platform namespace (same as platform-api) so it
  // shares the ServiceAccount, secrets, and config. Source cluster
  // namespace is passed as a Job env var; not necessarily 'platform'.
  const jobNamespace = 'platform';
  // The Job pod must NOT carry `app: platform-api`: that label would add it
  // to the platform-api Service endpoints, so ~50% of live API traffic
  // round-robins to a pod that doesn't serve :3000 → 502s (and the Job pod
  // lingers past its CLI exit, making the outage permanent). Caught
  // during a full-suite postgres-pitr run, where the resulting
  // 502s also made the suite's own status-poll unreachable → false failure.
  //
  // The pod still needs to reach postgres for its DB-backed lock (SELECT 1).
  // It gets that via the `app.kubernetes.io/component: pitr-job` ingress rule
  // in NetworkPolicy `allow-platform-internal` — the same component-label
  // mechanism the dr-backup CronJob pods use, not the app allow-list. The
  // Job-CR-level labels (used by harness + recoverInterruptedRestore) only
  // need pitr-restore + pitr-namespace.
  const jobLabels = {
    'insula.host/pitr-restore': 'true',
    'insula.host/pitr-namespace': inputs.clusterNamespace,
    'app.kubernetes.io/part-of': 'hosting-platform',
    'app.kubernetes.io/component': 'pitr-job',
  };
  const podLabels = { ...jobLabels };

  const env: Array<Record<string, unknown>> = [
    { name: 'NODE_ENV', value: 'production' },
    { name: 'DATABASE_URL', valueFrom: { secretKeyRef: { name: 'platform-db-credentials', key: 'url' } } },
    { name: 'JWT_SECRET', valueFrom: { secretKeyRef: { name: 'platform-jwt-secret', key: 'secret' } } },
    {
      // Without this the pitr-job runs with a ZERO encryption key and cannot
      // decrypt ANY stored credential. Observed on staging — the
      // job's own first log line was:
      //
      //   [config] PLATFORM_ENCRYPTION_KEY is not set (PLATFORM_ENV=development).
      //            Stored credentials use a zero key — DEV/TEST ONLY, never for real data.
      //
      // …on a staging cluster whose platform-api has the key wired. The Job
      // simply never inherited it: its env carried NODE_ENV, DATABASE_URL,
      // JWT_SECRET and the PITR_* vars, and nothing else.
      //
      // Same secretKeyRef the platform-api Deployment uses (kebab-case key in
      // platform-secrets) and the same shape pg-dump-job-spawner.ts already
      // uses for its Job. `optional` so a dev cluster without the key can still
      // start the pod and fail with a clean error rather than a stuck pod.
      name: 'PLATFORM_ENCRYPTION_KEY',
      valueFrom: { secretKeyRef: { name: 'platform-secrets', key: 'platform-encryption-key', optional: true } },
    },
    { name: 'PITR_CLUSTER_NAMESPACE', value: inputs.clusterNamespace },
    { name: 'PITR_CLUSTER_NAME', value: inputs.clusterName },
    { name: 'PITR_SNAPSHOT_NAME', value: inputs.snapshotName },
    // Tells pitr-job.ts to skip the lock acquire — the route handler
    // already acquired it (race-safe; the Job's process can't acquire
    // because it's a fresh process with activeRestore=null and the
    // DB lock is held by the route's call).
    { name: 'PITR_LOCK_HELD', value: 'true' },
    // Job name = task chip refId; pitr-job.ts uses this to finalize
    // the chip via finishByRef on success/failure.
    { name: 'JOB_NAME', value: jobName },
  ];
  if (inputs.recoveryTargetTime) env.push({ name: 'PITR_RECOVERY_TARGET_TIME', value: inputs.recoveryTargetTime });
  if (inputs.actorUserId) env.push({ name: 'PITR_ACTOR_USER_ID', value: inputs.actorUserId });
  const forwarded = PITR_OPERATOR_OVERRIDES.filter((name) => process.env[name]);
  for (const name of forwarded) env.push({ name, value: process.env[name] });
  if (forwarded.length > 0) {
    console.warn(`[pitr] ${jobName}: operator overrides passed to the restore: ${forwarded.map((n) => `${n}=${process.env[n]}`).join(', ')}`);
  }
  // Phase 3.1 — barman promote forwards extra env vars (e.g.
  // BARMAN_PROMOTE_MODE + BARMAN_PROMOTE_RESTORED_CLUSTER) so the Job's
  // pitr-job CLI can run a post-success side-by-side cluster cleanup.
  if (inputs.extraEnv) {
    for (const e of inputs.extraEnv) env.push({ name: e.name, value: e.value });
  }

  const body = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName, namespace: jobNamespace, labels: jobLabels },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 86400,
      // ActiveDeadlineSeconds: 45 min — kills the Job pod if the
      // orchestration hangs past the worst-case wall-clock for an HA
      // cluster (8 min temp + 16 min recreate-source @ 3 instances +
      // ~5 min snapshot/cleanup + slack). Single-instance clusters
      // typically finish in ~6 min; HA clusters stretch into the
      // 25-30 min range. Without this, a hung Job would hold the lock
      // forever.
      activeDeadlineSeconds: 2700,
      template: {
        metadata: { labels: podLabels },
        spec: {
          serviceAccountName: 'platform-api',
          restartPolicy: 'Never',
          // Tolerate the same scheduling rules as platform-api so the
          // Job lands on a server node (CNPG, Longhorn, etc are there).
          nodeSelector: { 'insula.host/node-role': 'server' },
          tolerations: [
            { key: 'insula.host/server-only', operator: 'Exists', effect: 'NoSchedule' },
          ],
          containers: [{
            name: 'pitr',
            image: inputs.image,
            // Always pull — the image tag is mutable so a stale
            // node-cached image can drift from what platform-api is
            // actually running. Forcing a pull guarantees we get the
            // current registry state for the resolved tag.
            imagePullPolicy: 'Always',
            command: ['node', 'dist/cli/pitr-job.js'],
            env,
            resources: {
              // Phase-1 right-size: 512Mi → 384Mi. The
              // pitr-job pod is a Node.js orchestrator that issues
              // kubectl API calls + holds a postgres connection. It
              // does NOT process data — the snapshot/WAL handling
              // happens inside the temp + new CNPG clusters. Steady-
              // state observation: <100 MiB RSS. 384Mi gives ~4×
              // headroom while reducing namespace-quota pressure
              // during PITR.
              requests: { cpu: '50m', memory: '128Mi' },
              limits:   { cpu: '500m', memory: '384Mi' },
            },
          }],
        },
      },
    },
  };

  await (k8s.batch as unknown as {
    createNamespacedJob: (a: { namespace: string; body: unknown }) => Promise<unknown>;
  }).createNamespacedJob({ namespace: jobNamespace, body });

  return { jobName, namespace: jobNamespace };
}

/** Resolve the platform-api container image (same image holds the
 * pitr-job CLI). Reads it from the live platform-api Deployment so
 * the Job always uses the same build the API just ran. */
export async function getPlatformApiImage(k8s: K8sClients): Promise<string> {
  const deploy = await (k8s.apps as unknown as {
    readNamespacedDeployment: (a: { namespace: string; name: string }) => Promise<{ spec?: { template?: { spec?: { containers?: ReadonlyArray<{ name?: string; image?: string }> } } } }>;
  }).readNamespacedDeployment({ namespace: 'platform', name: 'platform-api' });
  const containers = deploy.spec?.template?.spec?.containers ?? [];
  const apiContainer = containers.find((c) => c.name === 'api') ?? containers[0];
  if (!apiContainer?.image) throw new Error('platform-api Deployment has no api container image');
  return apiContainer.image;
}

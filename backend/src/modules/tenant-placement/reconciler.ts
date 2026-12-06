/**
 * Tenant placement reconciler — every minute, on every replica.
 *
 * One cluster read for the whole fleet (tenant-health/collect.ts, shared with
 * the outage view and HA auto-repin), then:
 *   1. record Longhorn salvages of tenant volumes not seen before, and notify
 *      them — once per pass, listing every tenant (a node-wide storage stall
 *      salvages many volumes at once);
 *   2. persist each tenant's placement (placed / misplaced / unpinned);
 *   3. notify tenants that have stayed off their primary node for
 *      MISPLACED_NOTIFY_AFTER_MS, once per misplacement episode;
 *   4. start the one-shot pin repair, if it has not run on this cluster;
 *   5. release data relocations whose copy is done;
 *   6. keep Longhorn's replica auto-balance off on volumes with one copy
 *      (auto-balance.ts) — every volume, the platform's own too;
 *   7. keep HA-tier copies off servers that take pinned tenants only, moving
 *      one copy at a time (ha-copy-fence.ts);
 *   8. keep the platform's own pods in a tenant namespace (tunnel server,
 *      network-access proxies) placed as the tenant is now
 *      (platform-pods-follow.ts).
 *
 * Read-only towards the cluster except for steps 4 to 8. Never moves a
 * tenant's own pods; step 7 moves a data copy, never the last one; step 8
 * restarts a platform pod whose placement no longer matches its tenant's.
 */
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { finishDataRelocations } from './relocate.js';
import { tenants } from '../../db/schema.js';
import { safeTick } from '../../shared/safe-tick.js';
import { withSchedulerLease } from '../../shared/scheduler-lease.js';
import { collectFacts, type CollectedFacts } from '../tenant-health/collect.js';
import { notifyAdminTenantMisplaced, notifyAdminTenantStorageFailover } from '../notifications/events.js';
import { computePlacements, observeStorageFailovers, type TenantPlacementObservation } from './compute.js';
import { readCopyRefusalContext, type CopyRefusalContext } from './copy-refusal.js';
import { applyAutoBalanceChanges, autoBalanceChanges } from './auto-balance.js';
import { runHaCopyFence, type FenceResult } from './ha-copy-fence.js';
import { runPlatformPodsFollow, type FollowResult } from './platform-pods-follow.js';
import { failoverMessage, misplacedMessage, type NamedFailover, type NamedPlacement } from './messages.js';
import { FAILOVER_REPEAT_QUIET_MS, nodesInOutage, selectFailoversToAnnounce } from './failover-notice.js';
import {
  claimMisplacedNotifications, listEarlierSalvages, loadPlacementStates, markFailoversAnnounced, recordStorageFailovers, savePlacementStates,
} from './store.js';
import {
  claimPinRepair, pinRepairDisabled, runPinRepair, selectRepairCandidates,
} from './pin-repair.js';

export const PLACEMENT_TICK_MS = 60_000;
/** Past startup migrations, matching the other reconcilers. */
const INITIAL_DELAY_MS = 120_000;
/**
 * How long a tenant must stay misplaced before anyone is told. A data-locality
 * rebuild, an operator migration or a pod restarting on its own node all look
 * misplaced for a few minutes and must not page.
 */
export const MISPLACED_NOTIFY_AFTER_MS = 10 * 60_000;
/**
 * A salvage older than this when first seen is recorded but not announced —
 * the first run on a cluster finds every salvage Longhorn still remembers,
 * and an alarm about last month is noise.
 */
export const FAILOVER_NOTIFY_WINDOW_MS = 6 * 60 * 60_000;

export interface PlacementDeps {
  readonly db: Database;
  readonly k8s: K8sClients;
  readonly logger?: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void };
  readonly now?: () => Date;
  /** Test seam; defaults to the shared fleet read. */
  readonly collect?: (db: Database, k8s: K8sClients) => Promise<CollectedFacts>;
  /** Test seam; defaults to reading Longhorn's nodes and scheduling settings. */
  readonly readRefusals?: (k8s: K8sClients) => Promise<CopyRefusalContext | null>;
  /** Test seam: await the pin repair instead of letting it run in the background. */
  readonly awaitRepair?: boolean;
  /** Test seam; defaults to the HA copy fence's own cluster pass. */
  readonly fence?: typeof runHaCopyFence;
  /** Test seam; defaults to the platform pods' placement pass. */
  readonly follow?: typeof runPlatformPodsFollow;
}

export interface PlacementTickResult {
  readonly placements: readonly TenantPlacementObservation[];
  readonly newFailovers: number;
  readonly failoversNotified: number;
  readonly misplacedNotified: number;
  readonly repairStarted: boolean;
  readonly relocationsReleased: number;
  readonly autoBalanceChanged: number;
  /** Null when the pass could not run (a failed read). */
  readonly haCopyFence?: FenceResult | null;
  /** Null when the pass could not run (a failed read). */
  readonly platformPods?: FollowResult | null;
}

let repairRunning = false;

/** The Longhorn volume read succeeded — salvages can be trusted even if another read failed. */
function volumesReadOk(facts: CollectedFacts): boolean {
  return !facts.readError || !facts.readError.includes('longhorn volumes');
}

export async function runPlacementTick(deps: PlacementDeps): Promise<PlacementTickResult> {
  const log = deps.logger ?? console;
  const now = (deps.now ?? (() => new Date()))();
  const facts = await (deps.collect ?? collectFacts)(deps.db, deps.k8s);
  // Longhorn's nodes are read only when some volume has a copy refused, to
  // say why (copy-refusal.ts); every other tick costs nothing extra.
  const refusals = facts.volumes.some((v) => v.scheduleFailure)
    ? await (deps.readRefusals ?? readCopyRefusalContext)(deps.k8s)
    : undefined;
  const placements = computePlacements(facts, refusals);
  const byTenant = new Map(placements.map((p) => [p.tenantId, p]));
  const before = await loadPlacementStates(deps.db);

  // 1. Storage failovers.
  const observed = volumesReadOk(facts) ? observeStorageFailovers(facts) : [];
  const inserted = await recordStorageFailovers(deps.db, observed, before, byTenant);
  const fresh: NamedFailover[] = inserted
    .filter((f) => now.getTime() - f.remountRequestedAt.getTime() <= FAILOVER_NOTIFY_WINDOW_MS)
    .map((f) => ({
      ...f,
      tenantName: byTenant.get(f.tenantId)?.tenantName ?? f.tenantId,
      primaryNode: byTenant.get(f.tenantId)?.primaryNode ?? null,
    }));
  if (inserted.length > 0) {
    log.warn(`[tenant-placement] ${inserted.length} new storage failover(s) recorded`
      + (fresh.length < inserted.length ? ` (${inserted.length - fresh.length} too old to announce)` : ''));
  }
  // Not every salvage is news (failover-notice.ts): one that touches a server
  // in its outage window is the outage's own consequence, and a volume
  // salvaged again within the hour repeats the notice it already had.
  const verdict = fresh.length === 0 ? null : selectFailoversToAnnounce(fresh, {
    outageNodes: nodesInOutage(facts.nodes, now),
    earlier: await listEarlierSalvages(
      deps.db,
      [...new Set(fresh.map((f) => f.volumeName))],
      new Date(Math.min(...fresh.map((f) => f.remountRequestedAt.getTime())) - FAILOVER_REPEAT_QUIET_MS),
      fresh.map((f) => f.id),
    ),
  });
  for (const { failover: f, node } of verdict?.duringOutage ?? []) {
    log.info(`[tenant-placement] salvage of ${f.volumeName} (${f.tenantName}) not announced: ${node} is down or just back — part of its outage`);
  }
  for (const f of verdict?.repeats ?? []) {
    log.info(`[tenant-placement] salvage of ${f.volumeName} (${f.tenantName}) not announced: salvaged within the last hour already`);
  }
  const announce = verdict?.announce ?? [];
  if (announce.length > 0) {
    const tenantIds = [...new Set(announce.map((f) => f.tenantId))];
    await notifyAdminTenantStorageFailover(
      deps.db,
      failoverMessage(announce),
      tenantIds.length === 1 ? tenantIds[0] : undefined,
      `storage-failover:${announce.map((f) => f.id).sort().join(',')}`,
    );
    await markFailoversAnnounced(deps.db, announce.map((f) => f.id), now);
  }

  // 2. Placement state.
  await savePlacementStates(deps.db, placements, now);

  // 3. Misplacement notifications.
  const claimed = await claimMisplacedNotifications(deps.db, now, MISPLACED_NOTIFY_AFTER_MS);
  if (claimed.length > 0) {
    const named: NamedPlacement[] = claimed.map((p) => ({ ...p, tenantName: byTenant.get(p.tenantId)?.tenantName ?? p.tenantId }));
    await notifyAdminTenantMisplaced(
      deps.db,
      misplacedMessage(named),
      claimed.length === 1 ? claimed[0]!.tenantId : undefined,
      `tenant-misplaced:${claimed.map((p) => `${p.tenantId}@${p.misplacedSince?.toISOString() ?? ''}`).sort().join(',')}`,
    );
  }

  // 4. One-shot pin repair, only from a complete read.
  const repairStarted = facts.readError ? false : await maybeStartPinRepair(deps, placements, now);

  // 5. Release data relocations whose copy is done (or out of time). Judged
  //    from this tick's replica read — never from a failed one.
  const relocationsReleased = facts.readError?.includes('longhorn')
    ? 0
    : await finishDataRelocations(deps.k8s, facts.replicas, now)
      .then((released) => {
        for (const r of released) {
          const line = `[tenant-placement] relocation of ${r.volumeName} to ${r.node} released`;
          if (r.verdict === 'done') log.info(`${line}: data now local`);
          else log.warn(`${line}: gave up after the time limit, data left where it is`);
        }
        return released.length;
      })
      .catch((err: unknown) => {
        log.warn('[tenant-placement] could not check data relocations:', err);
        return 0;
      });

  // 6. Auto-balance off on single-copy volumes, judged from this tick's
  //    volume read — never from a failed one, which lists no volumes.
  const autoBalanceChanged = volumesReadOk(facts)
    ? await applyAutoBalanceChanges(deps.k8s, autoBalanceChanges(facts.volumes))
      .then(({ applied, failed }) => {
        for (const c of applied) {
          log.info(`[tenant-placement] replica auto-balance of ${c.volumeName} set to ${c.mode}`
            + (c.mode === 'disabled' ? ' (one copy)' : ' (more than one copy again)'));
        }
        for (const f of failed) log.warn(`[tenant-placement] could not set replica auto-balance of ${f.volumeName}: ${f.error}`);
        return applied.length;
      })
    : 0;

  // 7. HA-tier copies off pinned-only servers. Its own reads: it needs the
  //    nodes' labels, the volumes' selectors and the replicas' names, which the
  //    fleet read does not carry.
  //    Not on a tick whose Longhorn read failed (or a cluster without it).
  const haCopyFence = facts.readError?.includes('longhorn')
    ? null
    : await (deps.fence ?? runHaCopyFence)({ db: deps.db, k8s: deps.k8s, now, log })
      .catch((err: unknown) => {
        log.warn('[ha-copy-fence] pass skipped, tried again next tick:', err);
        return null;
      });

  // 8. The platform's pods in tenant namespaces, placed as their tenant is.
  //    Database and Deployment reads only, so it runs whatever failed above.
  const platformPods = await (deps.follow ?? runPlatformPodsFollow)({ db: deps.db, k8s: deps.k8s, log })
    .catch((err: unknown) => {
      log.warn('[platform-pods-follow] pass skipped, tried again next tick:', err);
      return null;
    });

  return {
    placements,
    newFailovers: inserted.length,
    failoversNotified: announce.length,
    misplacedNotified: claimed.length,
    repairStarted,
    relocationsReleased,
    autoBalanceChanged,
    haCopyFence,
    platformPods,
  };
}

async function maybeStartPinRepair(
  deps: PlacementDeps,
  placements: readonly TenantPlacementObservation[],
  now: Date,
): Promise<boolean> {
  if (pinRepairDisabled() || repairRunning) return false;
  if (!(await claimPinRepair(deps.db, now))) return false;

  const rows = await deps.db
    .select({ id: tenants.id, ns: tenants.kubernetesNamespace, storage: tenants.storageLifecycleState })
    .from(tenants);
  const namespaces = new Map(rows.filter((r) => r.ns).map((r) => [r.id, r.ns as string]));
  const idle = new Set(rows.filter((r) => r.storage === 'idle').map((r) => r.id));
  const { candidates, skipped } = selectRepairCandidates(placements, namespaces, idle);

  const log = deps.logger ?? console;
  log.info(`[pin-repair] starting: ${candidates.length} tenant(s) to check, ${skipped.length} skipped`);
  repairRunning = true;
  const run = runPinRepair({ db: deps.db, k8s: deps.k8s, logger: log }, candidates, skipped)
    .catch((err) => { log.warn('[pin-repair] aborted:', err); })
    .finally(() => { repairRunning = false; });
  if (deps.awaitRepair) await run;
  return true;
}

export function startPlacementReconciler(deps: PlacementDeps): () => void {
  let timer: NodeJS.Timeout | null = null;
  // One replica reconciles placement (lease). The state it keeps — episodes,
  // hysteresis, failovers — lives in the database, so a takeover resumes it.
  const tick = () => void safeTick('tenant-placement', async () => {
    await withSchedulerLease(deps.db, 'tenant-placement', PLACEMENT_TICK_MS * 1.5, () => runPlacementTick(deps));
  });
  const initial = setTimeout(() => {
    tick();
    timer = setInterval(tick, PLACEMENT_TICK_MS);
  }, INITIAL_DELAY_MS);
  return () => {
    clearTimeout(initial);
    if (timer) clearInterval(timer);
  };
}

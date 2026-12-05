/**
 * Tenant health — pure computation.
 *
 * All cluster I/O lives in `collect.ts`; this file turns already-fetched
 * facts into per-tenant findings. Keeping it pure means the degradation
 * matrix can be unit-tested exhaustively without a cluster, which matters
 * because the interesting cases (a node dead, a volume's last replica
 * stranded) are expensive and destructive to reproduce live.
 *
 * See docs/architecture/NODE_OUTAGE_RESILIENCE.md §2 for the model this
 * implements and the drill that produced it.
 */
import type { RefusedVolume } from '../tenant-placement/copy-refusal.js';
import type {
  ClusterOutageImpact,
  NodeDown,
  TenantHealthEntry,
  TenantHealthFinding,
  TenantHealthState,
} from '@insula/api-contracts';

export interface NodeFact {
  readonly name: string;
  readonly ready: boolean;
  readonly role: string | null;
  /** Ready condition's lastTransitionTime — when it went NotReady. */
  readonly notReadySince: string | null;
  /**
   * Ready condition's lastTransitionTime while Ready — when it came back.
   * Absent where the facts were not read live (tests, older callers).
   */
  readonly readySince?: string | null;
  /** `insula.host/ingress-mode`; absent label means 'all'. */
  readonly ingressMode: string | null;
  /** Public addresses, one per family — what DNS still points at. */
  readonly ingressAddresses: readonly string[];
}

export interface PodFact {
  readonly namespace: string;
  readonly name: string;
  readonly nodeName: string | null;
  readonly ready: boolean;
  readonly phase: string;
  /**
   * `metadata.creationTimestamp`, ISO. Null when the API omitted it.
   *
   * Used only for the not-Ready grace window: every tenant Deployment runs
   * `strategy: Recreate` at one replica, so an ordinary restart deletes the
   * only pod before creating its replacement and the namespace legitimately
   * holds nothing Ready for a few seconds.
   */
  readonly createdAt: string | null;
  /**
   * Kind of the pod's controlling owner — `ReplicaSet` for a Deployment's pod,
   * `Job` for a backup/restore pod. Null for a bare pod. Lets placement count
   * the tenant's long-running workloads without guessing from pod names.
   */
  readonly controllerKind: string | null;
}

/** One Longhorn replica: which volume it belongs to and where it lives. */
export interface ReplicaFact {
  readonly volumeName: string;
  readonly nodeId: string | null;
  /**
   * Longhorn `status.currentState === 'running'`.
   *
   * A replica that merely EXISTS is not a copy of the data. When a node dies,
   * Longhorn schedules a fresh replica on a survivor and starts rebuilding into
   * it — that object appears on a live node immediately while holding nothing.
   * Counting it as a surviving copy is how a tenant whose only real replica
   * just died gets reported as "rebuilding, no action required".
   */
  readonly running: boolean;
  /**
   * Longhorn marked this replica failed (`spec.failedAt`) or it is in error.
   * A failed replica is not where the data is any more — it is the copy that
   * gets rebuilt elsewhere. A STOPPED replica (detached volume) still is.
   */
  readonly failed: boolean;
  /**
   * Longhorn is rebuilding this copy: write-only in its engine's mode map. It
   * runs and takes writes, and holds the data only once the rebuild is done.
   */
  readonly rebuilding: boolean;
  /**
   * The replica's mode in its volume's engine: `RW` a full copy, `WO` being
   * rebuilt, `ERR` in error, `none` when the engine does not list it — a
   * replica Longhorn created and has not started rebuilding, or any replica
   * of a detached volume (no engine runs). Absent when the engines were not
   * read, which proves nothing either way.
   */
  readonly engineMode?: 'RW' | 'WO' | 'ERR' | 'none';
  /**
   * Longhorn `spec.healthyAt`: set when the copy first became complete (RW),
   * empty while it is being built — the only sign of that left once its volume
   * detaches and no engine lists it. Null when empty; absent when not read.
   */
  readonly healthyAt?: string | null;
}

export interface VolumeFact {
  readonly volumeName: string;
  /** PVC namespace, resolved from the bound PV's claimRef. */
  readonly namespace: string | null;
  readonly pvcName: string | null;
  /** Longhorn `status.robustness`: healthy | degraded | faulted | unknown. */
  readonly robustness: string | null;
  /**
   * Longhorn `status.state === 'attached'`.
   *
   * A DETACHED volume has no replica PROCESS running anywhere — Longhorn stops
   * them all when the last workload unmounts. "No running replica" is therefore
   * its normal resting state, not a fault, and judging it by the same rule as an
   * attached volume reported three healthy production tenants as fully Down on
   * a cluster where every node was Ready.
   *
   * Transitional states (attaching / detaching / creating) count as NOT
   * attached: the placement test below is the non-alarming one, and a volume
   * mid-transition is not evidence of data loss.
   */
  readonly attached: boolean;
  /**
   * Longhorn `status.kubernetesStatus.lastPVCRefAt` — set to the moment the
   * volume STOPPED being referenced by a live PVC, empty while it still is.
   *
   * Non-empty means this is a leftover Longhorn volume, not the tenant's data.
   * They keep the old `kubernetesStatus.namespace`/`pvcName` forever, so a
   * re-provisioned tenant carries a ghost that looks exactly like its real
   * volume — one such ghost was reporting a serving tenant as Down.
   */
  readonly pvcRefLostAt: string | null;
  /** Longhorn `status.currentNodeID`: the node the volume is attached to, or null. */
  readonly attachedNode: string | null;
  /**
   * Longhorn `status.remountRequestedAt`: when Longhorn last salvaged the
   * volume (all replicas failed) and asked its workload to remount. Null when
   * that never happened. The storage-failover signal.
   */
  readonly remountRequestedAt: string | null;
  /**
   * Longhorn's reason while its `Scheduled` condition is False — it cannot
   * place a replica the volume should have (e.g. `insufficient storage` for
   * the local copy data locality wants on the node the tenant moved to). Null
   * while scheduling is fine. Why a tenant's data is not following it.
   */
  readonly scheduleFailure: string | null;
  /**
   * The volume's tags and sizes — what decides where Longhorn may put a copy.
   * Read to say WHY a copy is refused (tenant-placement/copy-refusal.ts);
   * absent where a caller did not read them.
   */
  readonly scheduling?: RefusedVolume;
  /**
   * `spec.numberOfReplicas`, `spec.replicaAutoBalance` and whether the
   * platform set the latter (tenant-placement/auto-balance.ts). Absent where
   * a caller did not read them.
   */
  readonly autoBalance?: {
    readonly replicas: number | null;
    readonly mode: string | null;
    readonly setByPlatform: boolean;
  };
}

/** One entry of a Longhorn object's `status.conditions`. */
export interface LonghornCondition {
  readonly type?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly message?: string;
}

/** The volume's `Scheduled=False` reason in Longhorn's words, or null. Pure. */
export function scheduleFailureOf(conditions: readonly LonghornCondition[] | undefined): string | null {
  const c = (conditions ?? []).find((x) => x.type === 'Scheduled' && x.status === 'False');
  if (!c) return null;
  return (c.message?.trim() || c.reason?.trim() || 'no reason given').slice(0, 200);
}

export interface TenantFact {
  readonly id: string;
  readonly name: string;
  readonly namespace: string;
  readonly storageTier: 'local' | 'ha';
  /** `tenants.node_name` — the pin. Null for HA tier. */
  readonly pinnedNode: string | null;
  /** Lifecycle status; suspended/archived tenants are not "unhealthy". */
  readonly status: string;
  /** Whether this tenant has any mailboxes, i.e. whether mail loss affects it. */
  readonly hasMailboxes: boolean;
}

export interface OutageInput {
  readonly nodes: ReadonlyArray<NodeFact>;
  readonly pods: ReadonlyArray<PodFact>;
  readonly replicas: ReadonlyArray<ReplicaFact>;
  readonly volumes: ReadonlyArray<VolumeFact>;
  readonly tenants: ReadonlyArray<TenantFact>;
  /** Where the mail stack currently runs, per system_settings. */
  readonly mailActiveNode: string | null;
  readonly observedAt: Date;
  /** Non-null when a cluster read failed — forces `unknown` rather than green. */
  readonly readError?: string | null;
  /**
   * Ready-endpoint counts for the watched platform services. Absent (or an
   * empty array) means "not measured" and produces no claim — never a green one.
   */
  readonly endpoints?: ReadonlyArray<{
    readonly namespace: string;
    readonly serviceName: string;
    readonly readyEndpoints: number;
  }>;  /** Oldest `last_seen_at` when `nodes` came from the inventory; null if live. */
  readonly nodesAsOf?: string | null;
}


/**
 * Lifecycle states where "unhealthy" is meaningless — the tenant is
 * intentionally not running, so absent pods are correct, not a fault.
 */
const NON_SERVING_STATUSES: ReadonlySet<string> = new Set([
  'suspended', 'archived', 'deleted', 'deleting', 'pending',
]);

/** Highest severity wins: down > degraded > info. */
function worstState(findings: ReadonlyArray<TenantHealthFinding>): TenantHealthState {
  if (findings.some((f) => f.severity === 'down')) return 'down';
  if (findings.some((f) => f.severity === 'degraded')) return 'degraded';
  return 'healthy';
}

/**
 * Per-tenant findings for one tenant.
 *
 * Exported for focused unit tests of the degradation matrix.
 */
/**
 * How long a not-Ready pod is given before it counts as broken.
 *
 * Every tenant Deployment runs `strategy: Recreate` at `replicas: 1`, so any
 * ordinary restart — an env-var edit, an image bump, a node reboot — deletes
 * the only pod and then creates its replacement. For the seconds in between,
 * the namespace holds exactly one pod that is not Ready and nothing else, which
 * is precisely the shape of a total outage. Without this window the tenant list
 * flashes a red "Down" chip on every routine change.
 *
 * 120s is comfortably longer than a pull-cached container takes to pass its
 * readiness probe and far shorter than any stuck state worth reporting
 * (ImagePullBackOff, CrashLoopBackOff and unschedulable all outlive it).
 */
const POD_START_GRACE_MS = 120_000;

/** True while a pod is still young enough that "not Ready" means "starting". */
function withinStartGrace(pod: PodFact, observedAt: Date): boolean {
  if (!pod.createdAt) return false;
  const created = Date.parse(pod.createdAt);
  if (!Number.isFinite(created)) return false;
  return observedAt.getTime() - created < POD_START_GRACE_MS;
}

/** Nodes holding a RUNNING replica of `volumeName` that are still up. */
function liveRunningReplicaNodes(
  volumeName: string,
  byVolumeRunning: Map<string, string[]>,
  downNodeNames: ReadonlySet<string>,
): string[] {
  return (byVolumeRunning.get(volumeName) ?? []).filter((n) => !downNodeNames.has(n));
}

/**
 * The sentence for volumes that are degraded while none of their copies is on
 * a down node: what is rebuilding and where, and the node that must stay up
 * when it holds the only complete copy. Pure.
 */
function degradedBeforeDetail(
  volumes: ReadonlyArray<{ readonly rebuildingOn: readonly string[]; readonly completeOn: readonly string[] }>,
  downNodeNames: ReadonlySet<string>,
): string {
  const join = (nodes: readonly string[]) => [...new Set(nodes)].sort().join(', ');
  // A rebuild is named only where the engines said so; a failed engines read
  // leaves every volume in the second sentence.
  const named = volumes.filter((v) => v.rebuildingOn.length > 0);
  const unnamed = volumes.length - named.length;
  const restoring = (n: number) => `${n} volume(s) are running on reduced redundancy while Longhorn restores it.`;
  const what = named.length === 0
    ? restoring(unnamed)
    : `${named.length} volume(s) are rebuilding their copy on ${join(named.flatMap((v) => v.rebuildingOn))}.`
      + (unnamed > 0 ? ` ${restoring(unnamed)}` : '');
  const head = downNodeNames.size === 0
    ? what
    : `${what} None of their copies is on ${join([...downNodeNames])}, so this outage did not cause it — `
      + 'most often an earlier restart is still catching up.';
  // Per volume: a node that is some volume's one complete copy.
  const onlyCopies = [...new Set(volumes.filter((v) => v.completeOn.length === 1).map((v) => v.completeOn[0]!))].sort();
  if (onlyCopies.length === 0) return head;
  return onlyCopies.length === 1
    ? `${head} Until it finishes, the only complete copy is on ${onlyCopies[0]}: keep that node up.`
    : `${head} Until it finishes, the only complete copies are on ${onlyCopies.join(', ')}: keep those nodes up.`;
}

export function findingsForTenant(
  tenant: TenantFact,
  input: OutageInput,
  downNodeNames: ReadonlySet<string>,
  mailDown: boolean,
): TenantHealthFinding[] {
  const findings: TenantHealthFinding[] = [];

  // ── Hosting: workloads pinned to a dead node ────────────────────
  // A `local`-tier tenant MUST be pinned (the single Longhorn replica only
  // exists on that node), so this is the normal, expected shape — and it is
  // exactly why losing that node takes the tenant fully down rather than
  // rescheduling it.
  if (tenant.pinnedNode && downNodeNames.has(tenant.pinnedNode)) {
    findings.push({
      kind: 'workloads_pinned_to_down_node',
      severity: 'down',
      detail: `Tenant is pinned to ${tenant.pinnedNode}, which is offline. `
        + 'Its workloads cannot be scheduled anywhere else until the pin moves or the node returns.',
      nodes: [tenant.pinnedNode],
      resources: [],
    });
  }

  // ── Storage: volumes whose only replica is on a dead node ───────
  const nsVolumes = input.volumes.filter((v) => v.namespace === tenant.namespace);
  const byVolume = new Map<string, string[]>();
  const byVolumeRunning = new Map<string, string[]>();
  for (const r of input.replicas) {
    const list = byVolume.get(r.volumeName) ?? [];
    if (r.nodeId) list.push(r.nodeId);
    byVolume.set(r.volumeName, list);
    if (r.nodeId && r.running) {
      const running = byVolumeRunning.get(r.volumeName) ?? [];
      running.push(r.nodeId);
      byVolumeRunning.set(r.volumeName, running);
    }
  }

  const stranded: string[] = [];
  const strandedNodes = new Set<string>();
  // Lost a copy on a down node: Longhorn rebuilds it elsewhere.
  const rebuilding: string[] = [];
  const lostOn = new Set<string>();
  // Degraded with no copy on a down node: from before this outage.
  const degradedBefore: Array<{ name: string; rebuildingOn: string[]; completeOn: string[] }> = [];
  for (const v of nsVolumes) {
    // A volume Longhorn no longer links to a live PVC is a LEFTOVER, not this
    // tenant's data — it keeps the old namespace/pvcName in `kubernetesStatus`
    // indefinitely, so it is indistinguishable from the real volume by name.
    // Nothing about it can tell us whether the tenant is serving.
    if (v.pvcRefLostAt) continue;

    const replicaNodes = byVolume.get(v.volumeName) ?? [];
    // No replica scheduled yet (volume still being created): nothing to claim.
    if (replicaNodes.length === 0) continue;

    const dead = replicaNodes.filter((n) => downNodeNames.has(n));
    // Where the data physically SITS, ignoring whether a process is serving it.
    const liveNodes = replicaNodes.filter((n) => !downNodeNames.has(n));
    // A live copy means a RUNNING replica on a live node. An empty
    // rebuild target that Longhorn just scheduled is on a live node but
    // holds no data, and treating it as a survivor turns "your data is on
    // the dead node" into "rebuilding, no action required" — the single
    // most reassuring thing the platform could wrongly say. Observed on
    // staging for a one-replica local-tier volume, which can
    // never rebuild because the only source is the node that died.
    const liveRunning = liveRunningReplicaNodes(v.volumeName, byVolumeRunning, downNodeNames);

    // ATTACHED: a replica process must be running somewhere alive, or the data
    // is not reachable. Unchanged from the rule the drill produced.
    //
    // DETACHED: Longhorn stops every replica process on the last unmount, so
    // `liveRunning` is empty for every idle volume on a perfectly healthy
    // cluster. Judge it by PLACEMENT instead — the data is only unreachable
    // when every node holding a replica is down. Applying the attached rule
    // here marked the SYSTEM tenant and two serving tenants fully Down on
    // production with the single node Ready and sites up.
    const unreachable = v.attached ? liveRunning.length === 0 : liveNodes.length === 0;

    if (v.robustness === 'faulted' || unreachable) {
      // Every replica is on a downed node: the data is unreachable until a
      // node returns or the tenant is restored from a bundle.
      stranded.push(v.pvcName ?? v.volumeName);
      dead.forEach((n) => strandedNodes.add(n));
    } else if (dead.length > 0) {
      // Surviving copy exists — Longhorn rebuilds. Serving, no data risk.
      rebuilding.push(v.pvcName ?? v.volumeName);
      dead.forEach((n) => lostOn.add(n));
    } else if (v.robustness === 'degraded') {
      // None of its copies is on a down node, so this outage did not cause it:
      // most often a rebuild still running after an earlier restart. Reported
      // all the same — its one complete copy is a node that must stay up — but
      // under its own cause. Production: a tenant with copies on two other
      // nodes was listed under a third node's restart while it rebuilt the
      // copy the previous restart had stopped.
      const live = input.replicas.filter((r) => r.volumeName === v.volumeName && r.nodeId && !downNodeNames.has(r.nodeId));
      degradedBefore.push({
        name: v.pvcName ?? v.volumeName,
        rebuildingOn: live.filter((r) => r.rebuilding).map((r) => r.nodeId as string),
        completeOn: live.filter((r) => r.running && !r.rebuilding && !r.failed).map((r) => r.nodeId as string),
      });
    }
  }

  if (stranded.length > 0) {
    findings.push({
      kind: 'volume_last_replica_on_down_node',
      severity: 'down',
      detail: `${stranded.length} volume(s) have no replica on a live node. `
        + 'The data is unreachable until the node returns; recovering sooner means restoring the tenant from its latest backup bundle.',
      nodes: [...strandedNodes].sort(),
      resources: stranded.sort(),
    });
  }
  if (rebuilding.length > 0 || degradedBefore.length > 0) {
    // One finding per kind: the modal lists findings by kind.
    const parts: string[] = [];
    if (rebuilding.length > 0) {
      parts.push(`${rebuilding.length} volume(s) are running on reduced redundancy while Longhorn rebuilds. `
        + 'No action required — this resolves itself.');
    }
    if (degradedBefore.length > 0) parts.push(degradedBeforeDetail(degradedBefore, downNodeNames));
    const rebuildNodes = degradedBefore.flatMap((d) => d.rebuildingOn);
    findings.push({
      kind: 'volume_degraded_rebuilding',
      severity: 'degraded',
      detail: parts.join(' '),
      nodes: [...new Set([...lostOn, ...rebuildNodes])].sort(),
      resources: [...rebuilding, ...degradedBefore.map((d) => d.name)].sort(),
    });
  }

  // ── Workloads that exist but are not Ready ──────────────────────
  // Only counted when the tenant is supposed to be serving; a suspended
  // tenant with no running pods is correct, not degraded.
  if (!NON_SERVING_STATUSES.has(tenant.status)) {
    const nsPods = input.pods.filter((p) => p.namespace === tenant.namespace);
    // TERMINAL pods are records, not workloads. A Succeeded rollout corpse or
    // an evicted Failed pod is not something the tenant is missing, and it must
    // not sit in the denominator either: the old rule escalated to `down` only
    // when EVERY pod was broken, so a leftover corpse silently downgraded a
    // genuinely dead tenant to `degraded` while its absence promoted a healthy
    // one to `down`. Whether a corpse has been garbage-collected yet is not a
    // fact about the tenant.
    const workloads = nsPods.filter((p) => p.phase !== 'Succeeded' && p.phase !== 'Failed');
    const broken = workloads.filter(
      (p) => !p.ready && !withinStartGrace(p, input.observedAt),
    );
    const readyPods = workloads.filter((p) => p.ready);
    // Suppress when already explained by the pin finding — otherwise every
    // pinned-to-dead-node tenant reports the same problem twice.
    const alreadyExplained = findings.some(
      (f) => f.kind === 'workloads_pinned_to_down_node',
    );
    if (broken.length > 0 && !alreadyExplained) {
      findings.push({
        kind: 'workloads_not_ready',
        // `down` means NOTHING is serving, which is the question an operator is
        // actually asking. Counting "all pods broken" answered a different one.
        severity: readyPods.length === 0 ? 'down' : 'degraded',
        detail: `${broken.length} of ${workloads.length} pod(s) are not Ready.`,
        nodes: [...new Set(broken.map((p) => p.nodeName).filter((n): n is string => !!n))].sort(),
        resources: broken.map((p) => `${p.namespace}/${p.name}`).sort().slice(0, 20),
      });
    }
  }

  // ── Mail: one Stalwart serves everyone ──────────────────────────
  // Independent of tier and pin. A tenant can be fine on hosting and still
  // have no mail, or vice versa — reporting them separately is the point.
  if (mailDown && tenant.hasMailboxes) {
    findings.push({
      kind: 'mail_unavailable',
      severity: 'down',
      detail: 'The mail server\'s active node is offline, so this tenant\'s mailboxes are unreachable. '
        + 'Mail failover moves the stack to another node.',
      nodes: input.mailActiveNode ? [input.mailActiveNode] : [],
      resources: [],
    });
  }

  return findings;
}

/**
 * Fleet-wide impact. One pass over already-collected cluster facts.
 *
 * Healthy tenants are omitted from `affectedTenants` — the banner and the
 * modal only ever want the affected ones, and a 100-tenant fleet should not
 * ship 100 green rows to render a pill.
 */
/**
 * Watched platform services that currently have NO ready endpoint.
 *
 * The worker drill is the case this exists for: the lost node held
 * no tenant workloads, so the banner said "0 tenants affected" — true, and
 * badly incomplete, because the backup plugin's Service had zero ready
 * endpoints and backups were unavailable the entire time.
 *
 * Kubernetes marks an endpoint on a NotReady node not-ready even when the
 * process behind it is healthy and still renewing its leader lease. The standby
 * therefore cannot take over, and nothing resolves it until the node is fixed
 * or removed — measured wedged for the full 5m37s of that drill.
 */
export function degradedServicesFrom(
  endpoints: OutageInput['endpoints'],
): Array<{ namespace: string; name: string; label: string }> {
  if (!endpoints || endpoints.length === 0) return [];
  const out: Array<{ namespace: string; name: string; label: string }> = [];
  for (const e of endpoints) {
    if (e.readyEndpoints > 0) continue;
    const watched = WATCHED_SERVICE_LABELS.find(
      (w) => w.namespace === e.namespace && w.name === e.serviceName,
    );
    out.push({
      namespace: e.namespace,
      name: e.serviceName,
      label: watched?.label ?? `${e.namespace}/${e.serviceName}`,
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

/** Operator-facing names. Kept here so the computation stays pure. */
const WATCHED_SERVICE_LABELS: ReadonlyArray<{ namespace: string; name: string; label: string }> = [
  { namespace: 'cnpg-system', name: 'barman-cloud', label: 'Backups (barman-cloud plugin)' },
];

export function computeOutageImpact(input: OutageInput): ClusterOutageImpact {
  const downNodes = input.nodes.filter((n) => !n.ready);
  const downNodeNames = new Set(downNodes.map((n) => n.name));
  const mailDown = !!input.mailActiveNode && downNodeNames.has(input.mailActiveNode);

  const nodesDown: NodeDown[] = downNodes.map((n) => ({
    name: n.name,
    role: n.role,
    notReadySince: n.notReadySince,
    isMailActiveNode: n.name === input.mailActiveNode,
    ingressMode: n.ingressMode,
    // Only worth listing when the node actually serves ingress: a
    // `none`-mode node's addresses were never published, so telling the
    // operator to withdraw them would send them after records that do not
    // exist.
    ingressAddresses: n.ingressMode === 'none' ? [] : [...n.ingressAddresses],
  })).sort((a, b) => a.name.localeCompare(b.name));

  const affected: TenantHealthEntry[] = [];
  for (const tenant of input.tenants) {
    // A failed cluster read must not render as healthy. An empty finding
    // list is indistinguishable from a healthy tenant, so say `unknown`.
    if (input.readError) {
      affected.push({
        tenantId: tenant.id,
        tenantName: tenant.name,
        namespace: tenant.namespace,
        storageTier: tenant.storageTier,
        pinnedNode: tenant.pinnedNode,
        state: 'unknown',
        hostingAffected: false,
        mailAffected: false,
        findings: [],
      });
      continue;
    }

    const findings = findingsForTenant(tenant, input, downNodeNames, mailDown);
    if (findings.length === 0) continue;

    const mailAffected = findings.some((f) => f.kind === 'mail_unavailable');
    const hostingAffected = findings.some((f) => f.kind !== 'mail_unavailable');
    affected.push({
      tenantId: tenant.id,
      tenantName: tenant.name,
      namespace: tenant.namespace,
      storageTier: tenant.storageTier,
      pinnedNode: tenant.pinnedNode,
      state: worstState(findings),
      hostingAffected,
      mailAffected,
      findings,
    });
  }

  affected.sort((a, b) => {
    const rank = (s: TenantHealthState) => (s === 'down' ? 0 : s === 'degraded' ? 1 : 2);
    const d = rank(a.state) - rank(b.state);
    return d !== 0 ? d : a.tenantName.localeCompare(b.tenantName);
  });

  return {
    nodesDown,
    affectedTenants: affected,
    affectedTenantCount: affected.length,
    downTenantCount: affected.filter((t) => t.state === 'down').length,
    degradedTenantCount: affected.filter((t) => t.state === 'degraded').length,
    mailAffected: mailDown,
    // A service with zero ready endpoints is unreachable no matter how healthy
    // its pods look. Reported only while a node is actually down, so a rollout
    // blip on a healthy cluster does not raise an outage alarm.
    degradedServices: downNodes.length === 0 ? [] : degradedServicesFrom(input.endpoints),
    observedAt: input.observedAt.toISOString(),
    readError: input.readError ?? null,
    nodesAsOf: input.nodesAsOf ?? null,
  };
}

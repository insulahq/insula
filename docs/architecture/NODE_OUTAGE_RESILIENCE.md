# Node-outage resilience — model, findings, and work tracker

> **Status:** in progress. Started 2026-09-11 after a four-phase destructive drill on
> staging in HA mode. This document is the single place where the outage model, the
> measured behaviour, and the remaining work live. Update it as items land.

Scope: what happens to the platform and to tenants when a node is lost — temporarily or
permanently — how the operator finds out, and how they recover. Total-cluster loss is
covered at the end.

---

## 1. Measured baseline (staging, 3 servers + 1 worker, HA mode)

Four drills, each killing k3s on a live node and restoring it afterwards.

| Event | Measured |
|---|---|
| k3s killed → Kubernetes `NotReady` | ≤ 69 s |
| → platform node-health detects | **4 m 20 s** (5-min reconciler tick) |
| Management API unavailable after losing the DB-primary node | **~3 min** |
| Management API + DB unavailable when the dead node held `barman-cloud` | **~6.5 min** |
| Mail auto-failover, configured (death → serving elsewhere) | **~4 min** |
| Mail failback to primary | **~3 min** |
| Mail outage with failover unconfigured + manual recovery | **~11.5 min** |

Data survived every path: a canary planted in the mail store was recovered intact through
a restic cold restore, an automatic failover, and a failback.

---

## 2. The tenant degradation model

A tenant's availability after a node loss is decided almost entirely by its
**storage tier**, because the tier decides whether the tenant is pinned to one node.

### 2.1 How tenants are placed

- **`storage_tier = 'local'` (the default).** The Longhorn volume gets
  `numberOfReplicas = 1`, and the tenant **must** be pinned to a node
  (`tenants.node_name`); provisioning auto-picks one if the operator chose "Auto".
  The single replica exists only there, so workloads are pinned to match.
- **`storage_tier = 'ha'`.** `numberOfReplicas = 2`, `node_name` stays null, and
  `dataLocality=best-effort` lets the primary drift. The scheduler places freely.

> Note the asymmetry with the platform's own volumes: Apply HA moves *system* volumes to
> 3 replicas, but a tenant on the HA tier gets **2**. One node loss therefore leaves an
> HA tenant with a single surviving replica — serving, but with no redundancy left.

### 2.2 Degradation matrix

| Tenant tier | Which node died | Storage | Workloads | Verdict |
|---|---|---|---|---|
| `local`, pinned to the dead node | its own | **faulted** — only replica gone | **unschedulable** — pinned | **Down** |
| `local`, pinned elsewhere | another | fine | fine | Healthy |
| `ha` | any one | **degraded** — 1 of 2 replicas | reschedules | **Degraded**, self-healing |
| any tier | the **mail active node** | — | — | **Mail degraded** (see 2.3) |

### 2.3 Mail is a separate, cross-cutting axis

Mail is a single Stalwart instance on one node. When that node dies, **every tenant with
mailboxes loses mail at once**, regardless of its storage tier or pin. So a tenant can be:

- **Partially degraded** — sites/databases down (pinned to the dead node) but mail fine,
  or mail down but sites fine.
- **Fully degraded** — pinned to the dead node *and* that node was the mail active node.

These are independent conditions and must be reported independently; collapsing them into
one status hides which half the operator can actually fix.

### 2.4 Findings → recovery actions

The recovery primitives already exist; what is missing is the mapping and the surface.

| Finding | Detect via | Recovery action | Exists today |
|---|---|---|---|
| `workloads_pinned_to_down_node` | `tenants.node_name` = a NotReady node | Re-pin the tenant to a live node | yes — the drain flow's `tenantPlacement` already re-pins workloads + volumes + DB row |
| `volume_last_replica_on_down_node` | Longhorn replica set for the tenant's volumes (see §2.5) | Wait for node return, or restore from the latest tenant bundle | yes — `dr-recover` restores a tenant from a bundle |
| `volume_degraded_rebuilding` | Longhorn `robustness=degraded`. A volume with no copy on a down node is degraded from before the outage (most often a rebuild after an earlier restart): its finding says so, names the node being rebuilt (a write-only replica in the engine's `replicaModeMap`), and names the node holding the only complete copy | None — informational, self-heals. Keep the node with the only complete copy up until the rebuild finishes | n/a |
| `mail_unavailable` | mail active node NotReady / `mail/health` unhealthy | Mail failover, then failback | yes — `/admin/mail/failover`, `/admin/mail/failback` |
| `namespace_resources_missing` | existing namespace-integrity audit | Repair | yes — `namespace-integrity` |

### 2.5 What does NOT count as a stranded volume

Two Longhorn states look exactly like "the last replica died" and are not:

- **Detached.** Longhorn stops every replica PROCESS when the last workload unmounts a
  volume, so *no replica is running anywhere* is the resting state of every idle volume on
  a perfectly healthy cluster. A detached volume is judged by replica **placement** — it is
  only unreachable when every node holding a replica is down. Judging it by running
  replicas reported the SYSTEM tenant and two serving tenants as fully Down on production
  2026-09-13 with the single node Ready and every site up.
- **No live PVC.** A re-provisioned tenant leaves its old Longhorn volume behind, and
  `status.kubernetesStatus` keeps the original `namespace` and `pvcName` forever — so the
  ghost is indistinguishable from the real volume by name. `lastPVCRefAt` is non-empty
  exactly when the PVC reference has been lost; those volumes are skipped outright, because
  nothing they report is a fact about the tenant that is running today.

A pod that is not Ready is likewise given a 120s grace window from its creation timestamp.
Every tenant Deployment runs `strategy: Recreate` at one replica, so an ordinary restart
deletes the only pod before creating its replacement — without the window the tenant list
flashes a red "Down" chip on every env-var edit, image bump and node reboot. Terminal pods
(`Succeeded`/`Failed`) are excluded from both sides of the ratio: whether a corpse has been
garbage-collected yet is not a fact about the tenant.

`buildDrainImpact` already computes most of the blast radius (per-tenant workloads, PVCs,
last-replica detection) and **already works against a dead node** — it is simply not
reachable outside the planned-drain modal.

---

## 3. Failback: what happens when the dead node comes back

Two mechanisms behave very differently, and only one of them is clean.

### 3.1 Longhorn (tenant volumes) — clean

Verified by deleting a server node and re-adding it. The Longhorn `Node` CR is reused, the
node returns `Ready`, and replicas resume on it. A stale replica is rebuilt from the
healthy copy rather than promoted, so there is **no split-brain risk** and no operator
action is required.

One caveat: the Longhorn `Node` CR for a deleted node is **not** removed when the
Kubernetes node is deleted, so it lingers as a stale object until the node returns.

### 3.2 Mail (local-path PVC) — leaks a full copy of the mail store, every time

The mail stack deliberately uses `local-path`, so the PVC does not migrate. A failover
**deletes** the PVC object and creates a fresh one on the target node. The old PVC's
*directory* stays on the source node's disk forever.

Observed on staging after a day of drills — six orphaned directories across three nodes
alongside the one live PVC:

```
node-a   4.0K  …/pvc-<id-1>_mail_mail-stack-data     (orphan)
node-a   146M  …/pvc-<id-2>_mail_mail-stack-data     (LIVE)
node-a   7.6M  …/pvc-<id-3>_mail_mail-stack-data     (orphan)
node-c   6.7M  …/pvc-<id-4>_mail_mail-stack-data     (orphan)
node-c   5.8M  …/pvc-<id-5>_mail_mail-stack-data     (orphan)
node-c   1.4M  …/pvc-<id-6>_mail_mail-stack-data     (orphan)
node-c   1.7M  …/pvc-<id-7>_mail_mail-stack-data     (orphan)
```

Nothing reaps these. The `mail-standby-janitor` DaemonSet only scans for
`mail-stack-standby.deelected-*` directories (confirmed: `found=0 cleaned=0` while the
seven directories above existed), and the `orphaned-volumes` module classifies *PV
objects* for deleted tenants — neither looks at local-path host directories whose PV has
already been deleted.

**Consequence:** on a real mail store, every failover permanently consumes another full
copy of the mailbox data on the node it left, until an operator deletes it by hand. Two
failovers on a 40 GB store leak 80 GB. Disk pressure then triggers eviction, which is
itself a node-outage cause.

**No correctness risk** — the PV is deleted, so the stale directory can never be
re-mounted or served. This is a capacity bug, not a split-brain bug.

### 3.3 The other failback gap: standby data is staged on the wrong nodes

The placement reconciler labels whatever is configured as `secondary` + `tertiary`. After
a failover the active node is usually one of those, so it replicates from itself, while
the **primary — the failback target — carries no fresh standby data at all**. On staging
the primary's standby sentinel was two months old, so failback correctly rejected it via
the max-age gate and fell back to the slower restic path.

Standby nodes should be derived as *"viable candidates that are not currently active"*,
recomputed after every placement change.

---

## 4. Operator-visibility findings

Ranked by consequence. Detail and evidence for each is in the drill report.

| # | Finding | Severity |
|---|---|---|
| 1 | `barman-cloud` is `replicas=1`, has no spread/PDB, is **not** in Apply-HA's scope, and gates **all** CNPG reconciliation — losing its node means no primary failover, so DB + management API stay down until Kubernetes' 300 s eviction | Critical |
| 2 | `/admin/status` never checks node readiness, so the only globally-mounted banner stays green through every outage | Critical |
| 3 | A dead node keeps its ingress DNS records, so a share of all traffic blackholes | High — *accepted, manual* (see §6) |
| 4 | Mail auto-failover defaults off, and `dr-watcher` returns immediately when off — no degraded state, no alert, no action | High |
| 5 | Operator-triggered failover wedges for the full 5-min snapshot timeout on a dead source node; the automatic path correctly skips it | High |
| 6 | Every Bulwark restore reports data loss: `cp -a` as UID 1000 cannot preserve times on the root-owned PVC root, exits non-zero **after copying every file**, and writes a fresh-start sentinel. Nothing reads that sentinel (0 backend references vs 4 for Stalwart) | High |
| 7 | Node-down notifications: severity mismatch (`flagged CRITICAL` dispatched as `info`), duplicated, and the title carries no node name | Medium |
| 8 | Detection lags ~4 m 20 s; an API restart caused by the outage resets the reconciler timer | Medium |
| 9 | A NotReady node still renders live-looking CPU/memory/pod counts labelled "just now", plus `ingress: all` | Medium |
| 10 | Standby data staged on the active node instead of the failback target (§3.3) | Medium |
| 11 | Specialised banners (mail, backup, DNS drift, namespace integrity) mount only on their own deep pages | Low |
| 12 | Decommission residue: stale Longhorn `Node` CR, mail placement still naming a deleted node, orphaned mail PVC directories (§3.2) | Low |

---

## 5. Total-cluster loss

Backup coverage is layered and, when checked, current: etcd snapshots hourly offsite and
12-hourly local, Postgres base backup daily plus continuous WAL archiving, cluster-state
and secrets bundles daily, mail restic every 30 min, Longhorn volume backups daily and
weekly. `DISASTER_RECOVERY.md`, `dr-restore.sh` and `dr-drill.sh` (three fidelity modes up
to a real recovery onto a throwaway VM) all exist.

**The gap was proof, not machinery** — partly closed 2026-09-11. `DR_DRILL_LOG.md` now
exists with an exact, repeatable procedure and two recorded runs: `validate` (1 s) and
`dind` (30 s), the latter confirming the bundle decrypts, the production restore library
processes it, and every restored Secret passes a **server-side dry-run against a live
cluster**. A quarterly/annual cadence is written down.

**Still open:** the `bootstrap` mode — a real recovery onto a throwaway VM — has never
been run, so the ≤ 2 h RTO remains an aspiration rather than an observation. And the
operator age key on staging currently lives on a cluster node, i.e. on the machine that a
total-cluster-loss scenario assumes is gone; an off-cluster copy needs confirming.

Everything is encrypted to the operator age key. If that key is lost, none of it is
recoverable — the one single point of failure that replication cannot address.

---

## 6. Decisions taken

- **DNS is not automated.** The platform does not own DNS. A dead node's records stay
  published and removing them is a **manual operator action**. Document it in the outage
  runbook rather than building withdrawal logic.
- **Mail failover is never auto-enabled.** Turning it on is a deliberate operator
  decision. Instead, **warn** when the platform is in HA mode while mail failover is off
  or has no secondary/tertiary configured.

---

## 7. Work tracker

| ID | Item | State |
|---|---|---|
| A1 | Tenant degradation model (§2) | done |
| A2 | Failback with a returning node (§3) | done |
| A3 | This document | done |
| B1 | `barman-cloud` + any control-plane singleton into HA scope | **done** |
| B2 | Node-aware platform health | **done** |
| B3 | Global node-outage banner + affected-tenants drill-down | **done** |
| B4 | Tenant health column + degraded modal with action items | **done** |
| B5 | Warn when mail failover is unconfigured in HA mode | **done** |
| B6 | Skip snapshotting on a dead source in operator-triggered failover | **done** |
| B7 | Fix Bulwark false restore-failure; read both sentinels | **done** |
| B8 | Node-outage notification severity / dedupe / naming | **done** |
| B9 | Faster node-readiness detection | **done** |
| B10 | Stop rendering stale metrics for NotReady nodes | **done** |
| B11 | Derive standby nodes from non-active candidates | **done** |
| B12 | Decommission residue: Longhorn node CR, placement refs, orphaned mail PVC dirs | **done** |
| D1 | Reap orphaned mail-store directories left by failovers (§3.2) | **done** |
| D3 | Auto re-pin HA-tier tenants off a downed node | **done** (waits 5 min since §8.11) |
| D2 | Restoration wizard for degraded tenants | **done** |
| C1 | Exact DR drill procedure, executed and recorded | **done** (validate + dind run and logged; `bootstrap` RTO still unmeasured) |
| C2 | Correct the runbooks (see below) | **done** |
| G1 | API survives a DB-primary failover (§8.1) | **done** |
| G2 | Failback review after a node returns (§8.2) | **done** |
| G3 | Manual DNS action surfaced during an outage (§8.3) | **done** |
| G4 | Auto re-pin verified on a real HA-tier tenant | **done** (§8.4) |
| G5 | Mail-failover-not-configured banner verified rendering | **done** (§8.4) |
| G6 | Re-pin driven end to end through the recovery wizard | **done** (§8.4) |
| G7 | Worker-node loss drilled (§8.6) | **done** |
| G9 | DB-primary node loss drilled against the RC (§8.7) | **done** |
| G10 | Degraded-services pill seen rendering (§8.7) | **done** |
| G11 | Control-plane quorum loss drilled (§8.8) | **done** |
| G8 | Re-pin evicts pods stranded on the dead node (§8.5) | **done** |

### Known doc inaccuracies to fix under C2

- `HA_MODE.md` describes the mail stack as a **StatefulSet** whose failover is handled by
  "Longhorn HA volume rebind (~30–60 s)". Both halves are wrong: the mail stack is
  Deployments on a `local-path` PVC, and failover is the restore-based state machine in
  `MAIL_HA_FAILOVER.md` taking ~4 min.
- `MAIL_HA_FAILOVER.md` says the standby DaemonSet pre-stages data on `mailPrimaryNode`
  after a failover. It does not — labels follow `secondary` + `tertiary` (§3.3).
- `MAIL_HA_FAILOVER.md` lists a filed follow-up for platform-api to detect the fresh-start
  sentinels and banner them. Still not done, and the Bulwark sentinel is unreadable noise
  until B7 lands.
- `NODE_HEALTH_MONITORING.md` does not mention that a dead node's row keeps rendering
  stale metrics, nor the detection latency.
- `DISASTER_RECOVERY.md` RTO/RPO table has never been filled in.


## 8. Gaps closed after the first drill round (2026-09-11)

Answering "is every failover scenario except total cluster loss now either automated or
visible?" honestly meant saying **no** first. These are the gaps that answer covered.

### 8.1 The management API died with its database (G1)

The drill recorded the API unreachable for ~3 minutes after the node carrying the Postgres
primary went NotReady, and the first explanation — "it waits for the DB" — was wrong. The
probes were never implicated: liveness and readiness both hit `/api/v1/healthz`, which is
shallow and has no DB dependency, so a DB blip cannot evict the pod.

The pod **died**: `exitCode=1`, `reason=Error`, and in the previous container's log

```
TypeError: Cannot read properties of undefined (reading 'Symbol(pino.msgPrefix)')
```

`safeTick` — the helper whose entire job is to stop a failing scheduler tick from killing
the process — extracted its logger as `log?.warn`, which **detaches the method from its
object**. Every caller passes a real pino logger, whose `warn` needs its receiver. So the
moment a tick failed, the error handler itself threw, inside an async timer callback, which
is an unhandled rejection, which is fatal on Node 15+. The DB errors were all caught and
logged correctly; the process was killed by the code that was reporting them.

Every existing `safeTick` test passed `{ warn: vi.fn() }` — a bare object literal with no
`this` to lose — which is exactly why the suite stayed green. The guard tests now use a
receiver-bound logger; reverting the fix fails those three and leaves the original five
passing.

Also hardened, so the next instance of this class degrades instead of killing:

- global `unhandledRejection` (log loudly, keep serving) and `uncaughtException` (log, exit)
  handlers in `server.ts`;
- the outage collector's **DB** reads are now guarded like its cluster reads. A node loss is
  the one moment that endpoint exists for, and it is also the moment the DB may be mid-
  failover. Node readiness comes from Kubernetes and survives that, so the banner still
  names the down node and sets `readError` — "tenant impact unknown", never a reassuring
  zero.

### 8.2 Placement changes became permanent in silence (G2)

§3 analysed failback for storage and mail. It did not cover the tenants themselves. While a
node is down the platform moves tenants off it — HA-tier automatically, local-tier by
operator through the recovery wizard — and when the node rejoined, nothing moved back and
**nothing said so**. The returned node looked healthy while sitting empty, and an operator
who had pinned a tenant deliberately had that intent erased without a word.

The fix is a *review*, not an automatic failback. Moving storage back is real data movement
with no urgency behind it, and for an HA-tier tenant the unpinned state is usually the
better one — more nodes eligible, no single host left to lose. The platform states what
changed, says which way it leans, and leaves the decision with the operator. The same stance
as mail failover, which is never auto-enabled.

It is a projection over audit rows the platform already writes (`tenant.auto_repin` records
`strandedOn`; `tenant.repin` records `from`/`to`), so there is no new table and no background
job holding state. Acknowledgement uses the same mechanism (`tenant.failback_reviewed`),
which reduces the whole rule to **latest placement event wins** — and that falls out
correctly for repeated outages: a tenant moved off A and later off B is displaced from B, and
an ack that predates a move does not silence it.

### 8.3 The one step the platform cannot take was the quietest (G3)

The platform does not own DNS and will not withdraw records for a dead node — deliberate, per
the operator decision in §6. But the only place it admitted this was a strikethrough on an
ingress pill on the Cluster Nodes page: no addresses, no instruction, on a surface nobody
opens mid-incident. The affected-tenants modal now leads with the stale A/AAAA records, states
that nothing will remove them, and offers a copy button. Nodes with `ingress-mode: none`
contribute nothing — their addresses were never published.


## 8.4 Drill: staging1 loss — auto re-pin and the recovery wizard (2026-09-11)

Set up so the drill isolated placement behaviour: the Postgres primary
(`system-db-1`) and the active mail node were both staging3, so killing staging1
exercised re-pinning **without** the noise of a database failover. An `ha`-tier
tenant was created for the drill with a real two-replica Longhorn volume, live on
staging1 *and* staging3 — the auto-repin gate requires a **proven** live replica,
not one inferred from the tier.

| Time (UTC) | Event |
|---|---|
| 21:53:13 | `systemctl stop k3s` on staging1 |
| 21:54:02 | **auto re-pin fires** — the HA-tier tenant is unpinned, 49 s after the kill |
| 21:54:30 | node observed `NotReady`; outage endpoint reports `down=[staging1] tenants=3` |
| ~21:55 | operator drives banner → pill → modal → wizard in a real browser |
| 21:56:02 | **wizard re-pin commits** — a local-tier tenant moves staging1 → staging2 |

Auto re-pin beat the 30 s node poll because the fast-down watch sees the
readiness flip directly rather than waiting for a sample.

**G4.** The audit row, not a log line:
`tenant.auto_repin strandedOn=staging1 liveReplicaNodes=[staging2, staging3]
workloadsPatched=2 volumesPatched=1`. The HA-tier tenant was unpinned and its
Deployment `nodeSelector` cleared; the two **local**-tier tenants were left
pinned, correctly — a local-tier volume has one replica, so moving the pin would
not move the data. That selectivity is the point: the gate acted on the tenant it
could prove was safe to move and declined the ones it could not.

**G6.** Executed end to end in a browser, from a surviving node's address. The
wizard's target list offered `worker, staging2, staging3` — **staging1 absent**,
so the dead node cannot be chosen as a recovery target. The execute button was
asserted **disabled before** the typed-name confirmation and enabled only after
(both states, not just the second). Zero JS errors and zero failed `/api/v1`
responses throughout.

**G5.** With mail failover configured, `shouldWarn` is correctly `false`. Toggling
auto-failover off (and restoring it immediately afterwards) produced
`shouldWarn: true, reasons: ['automatic failover is disabled']` and the banner
rendered on the dashboard **and** on every other admin page.

One thing worth keeping: the wizard reported "was moved" about 8 seconds before
the database showed the new pin. That is the write landing after the optimistic
UI, not a bug — but it is exactly the shape that makes a self-reported success
untrustworthy. The pass here is the audit row and `tenants.node_name`.

## 8.5 What the drill found that analysis had not (G8)

Re-pinning succeeded in every visible way and **the tenant stayed down anyway**
— `0/1`, no replacement ReplicaSet, still unchanged twenty minutes later.

Tenant workloads use `strategy: Recreate`, which is correct: the volume is RWO
and two pods cannot mount it at once. Recreate waits for every old pod to be
*fully gone* before creating a new one, and a pod on a dead node never gets
there — only its kubelet can confirm the container stopped, so the pod object
sits in `Terminating` indefinitely and the Deployment waits behind it
indefinitely. Force-deleting the stranded pod produced a new ReplicaSet on the
target node within seconds, which is what identified the cause.

This had been invisible because **a temporary outage hides it**: when the node
comes back its kubelet confirms the deletions, the stranded pods clear, and
everything proceeds. Observed directly here — the HA-tier tenant that had been
stuck for twenty minutes got a new ReplicaSet moments after staging1 rejoined.
The failure only bites on a **permanent** loss, which is exactly the case a
re-pin exists for.

`repinTenantPlacement` now evicts pods stranded on the released node, but only
when that node is `NotReady`. That check is the safety boundary, not a nicety:
force-delete drops the pod object with no confirmation the container stopped, so
on a live node it would risk two writers on one RWO volume. On a drain the
kubelet is alive and terminates pods properly, so the step must not run there.

### A replica object is not a copy of the data

The same drill surfaced a second, quieter problem. When a node dies Longhorn
immediately schedules an empty rebuild target on a survivor. Counting that as a
surviving replica made the platform tell an operator whose **one-replica**
local-tier volume had just died that it was *"running on reduced redundancy while
Longhorn rebuilds — no action required, this resolves itself."* It could never
resolve itself: the only source was the dead node, and the volume went `faulted`
minutes later.

Saying "no action required" to an operator whose tenant data has just become
unreachable is close to the most damaging thing this endpoint could get wrong.
A live replica now means a **running** one, and a `faulted` volume is believed
outright rather than argued with.


## 8.6 Drill: worker-node loss (G7, 2026-09-11)

`systemctl stop k3s-agent` on `worker` at 22:15:19 UTC. The worker carried no
tenant workloads but did hold the **barman-cloud leader**, one of two CNPG
operator replicas, a Traefik DaemonSet pod, oauth2-proxy and two small platform
Deployments.

| Check | Result |
|---|---|
| Detection | `worker=NotReady` at 22:16:35 — **76 s** |
| Outage endpoint | `down=['worker'] tenants=0` — correct |
| Platform health | `degraded`; `kubernetes: degraded`, `database: ok` |
| Database | writable throughout, every probe returned a row |

### The drill is not a machine loss, and that is the interesting part

Stopping `k3s-agent` stops the kubelet; it does **not** stop the containers.
Three minutes after the "kill", the barman leader was still renewing its
15-second leader lease with a `renewTime` one second old. The node was NotReady
while its workloads were alive and still talking to the API server — a kubelet
failure, which is a real and common mode (agent crash, partial partition).

The HA arrangement does not survive it:

    barman ready endpoints: 0 of 2

Kubernetes marks an endpoint on a NotReady node not-ready even though the
process behind it is healthy, so the Service will not route to the live leader —
and the standby cannot take over, because the lease is legitimately held and
still being renewed. The backup plugin was therefore **unreachable while its
leader was fine**, and it stayed that way for the full 5m37s, recovering only
when the node rejoined (at which point the standby on staging3 took the lease).

This is distinct from the earlier ~76 s recovery measured by **rebooting** a
node: that kills the containers, the lease expires, and the standby takes over.
Both are real; the second replica only covers the first. "barman is HA" should
not be read as covering a kubelet-only failure on the leader's node.

The platform cannot safely resolve this automatically — from the cluster's side
a live-but-unmanageable node is indistinguishable from a partition, and forcing a
second leader is precisely the split-brain the lease exists to prevent. The
operator action is to fix the kubelet or delete the node; either releases the
lease. What the platform *can* do is stop it being invisible, which it now does:
the outage banner reports watched platform Services with zero ready endpoints
next to the tenant count, and the "No tenant impact detected" reassurance only
appears when nothing else is broken either.

### Noticed, not fixed

`/api/v1/admin/status` reports a `redis` service as `ok`. Redis was removed in
M14; `shared/redis.ts` is now an in-process LRU cache whose `ping()` cannot fail.
The check can only ever return `ok`, so it tells an operator nothing while naming
a component that no longer exists. Left alone here — it is a health-API shape
change, not a failover gap.


## 8.7 Drill: DB-primary node loss on rc.6 (G9 + G10, 2026-09-12)

Cut v2026.9.18-rc.6 specifically because none of §8.1–8.6 could be verified where
it sat: staging ran rc.5, which predates all of it, and DEV has everything but is
a single node, so it cannot produce a node loss, a database failover or a leader
failover at all.

Kill target **staging3**, chosen because it held three things at once — the
Postgres primary, the barman-cloud leader (the only `ready=True` endpoint) and
the active mail node. That placement was **checked before committing to the
target**, not assumed; had the barman leader been elsewhere, G10 would have been
reported as *not exercised* rather than as a pass.

### The first attempt did not test what it looked like it tested

`systemctl stop k3s` produced a NotReady node — and the database kept serving.
Two minutes in, CNPG still reported `system-db-1` primary and `Cluster in healthy
state`, and the API's DB-backed reads still returned `err=none`. Checking the
node directly:

    pgrep -fa postgres  →  1670164 postgres -D /var/lib/postgresql/data/pgdata

Postgres was **still running**. Stopping k3s stops the kubelet, not the
containers, and the API's pooled connections go straight to the pod IP, so
nothing broke. This is the trap recorded in §8.6, now confirmed a second time
against the database itself — and it would have been very easy to write up as
"the API survived a DB failover". It had not been tested at all. A **reboot** was
required to produce a real machine loss.

### G9 — the API survives a real failover

Reboot issued 00:06:20 UTC.

| Time | Event |
|---|---|
| 00:06:51 | DB-backed endpoint returns nothing — database genuinely gone |
| 00:06:54 | `system-db-1 \| Failing over` |
| 00:07:20 | DB answering again (`err=none`) — ~29 s unavailable |
| 00:07:22 | primary promoted **system-db-1 → system-db-2** |

`healthz` stayed **200 throughout**. The pass condition was fixed in writing
beforehand and read from `kubectl`, not from the observer's own parsing:

| Pod | Node | restarts before | after |
|---|---|---|---|
| …-mbj2g | staging1 | 0 | **0** |
| …-sn5tp | staging1 | 0 | **0** |
| …-zwqv7 | staging3 | 0 | killed with the node — not evidence |

Neither surviving pod restarted. This is the scenario that previously took the
API down for ~3 minutes; the database was gone for ~29 s and the API carried on
serving everything that did not need it.

"The API answered" was deliberately **not** accepted as evidence: a crashed pod
is replaced within seconds and would answer either way. Only the restart count
distinguishes the two.

### G10 — the pill, seen rendering

56 s after the node went down:

    down=['staging3'] tenants=0 svc=['Backups (barman-cloud plugin)']

and on the dashboard:

    Node offline — staging3 · Mail server affected · Backups (barman-cloud plugin) unavailable

Zero JS errors. Before this work the same outage produced only *"No tenant impact
detected"* — true, since no tenant workload ran there, and silent about backups.

**Noticed, not fixed:** the dashboard's *Failing Backups: 0 — all healthy* card
sits directly beneath that banner. Not a contradiction (it counts failed backup
*runs*, and none were attempted during the window) but the two read oddly
together, and a hurried operator could take the card as reassurance.


## 8.8 Drill: control-plane quorum loss (G11, 2026-09-12, rc.8)

Stopped k3s on **staging2 and staging3**, leaving staging1 as the only etcd
member of three. Run last, and only after a preflight confirmed the
reboot-rejoin fix was in effect on all three servers — quorum loss is the drill
most likely to need a reboot to recover from.

### Tenants were untouched

| Measurement | During quorum loss |
|---|---|
| Tenant site via staging1 | **200** |
| Tenant site via staging2 (k3s stopped) | **200** |
| Tenant site via staging3 (k3s stopped) | **200** |
| Admin UI, `/healthz`, login, `/tenants` | **200** |
| `kubectl get nodes` | `ServiceUnavailable` |

Already-running containers keep serving without a control plane: the kubelet and
containerd do not need etcd to keep a pod alive, and Traefik's hostPort DNAT
lives in the kernel. Sites served **from the two nodes whose k3s was stopped**,
which is the clearest available statement that serving and control are separate.
Operator login worked, so the database was serving too — its primary was on the
surviving node.

What is lost is *change*: nothing schedules, reschedules or reconciles. A tenant
whose pod died during the window would have stayed dead.

### Recovery was immediate, and did not exercise the reboot fix

Starting k3s on staging2 restored quorum (2 of 3) and the API answered on the
next poll, under 10 s. staging3 rejoined the same way; preflight green
afterwards.

No reboot was required, so this drill did **not** test boot-restore. Stopping
k3s leaves the nft sets in the kernel; only a reboot clears them. That is
precisely why the fix had to be verified by preflight rather than inferred from
a green drill.

### The operator surface was honest but unusable, and is now fixed

No false green — the dashboard showed *"Cluster health unknown"*, *"System
unhealthy — kubernetes (error)"*, and `database: ok`. `outage-impact` set
`readError` and reported all tenants as affected rather than healthy.

Two defects, both fixed:

1. The banner printed the raw Kubernetes client output — status code, JSON body,
   response headers — as its entire message. It now leads with the consequence,
   keeps the raw text behind a disclosure, and states that already-running
   tenants keep serving (without which a control-plane outage reads like a total
   one).
2. **Failed / Orphaned Pods 0 — all clear** and **Failing Backups 0 — all
   healthy** rendered green beneath an "unhealthy" banner. Both queries had
   failed and fallen back to empty lists, so zero-because-unreadable looked
   exactly like zero-because-fine. They now render an em dash on a colourless
   accent: *"cannot read pods — unknown, not zero"*.

One limitation remains recorded rather than fixed: with the node list itself
unreadable, `nodesDown` is empty and the platform cannot name which machine
broke. The read-error banner covers the state, but not the identity.

## 8.9 The host-migration delivery path, proven

§8.7 noted that a migration rides in the signed `platform-ops` binary and that
the binary self-upgrades on a **daily** timer, so "the RC is deployed" does not
imply "the migration ran". That was an observation; this is the proof.

The three servers were unusable as evidence — the migration had been applied to
them by hand during the earlier repair. The **worker** was clean: `platform-ops
2026.9.18-rc.6`, catalogue `32 shipped`, and no include line in
`/etc/nftables.conf`.

Running the real unit the daily timer fires:

    systemctl start platform-ops-update.service

    before:  platform-ops 2026.9.18-rc.6
    after:   platform-ops 2026.9.18-rc.8

Its `ExecStartPost` chains into host-config, which then logged:

    host-migrations enforce [embedded]: 1 applied, 0 pending, 33 shipped
      applied          2026.9.18/0001-nftables-peer-set-boot-restore.sh

and left a done-marker at
`/var/lib/insula/host-migrations/2026.9.18/0001-…​.sh.done`. The include line
appeared, `/etc/nftables.d/` held both the placeholder and the reconciler's
drop-in, and `nft -c` validated the result.

A second host-config run fired immediately afterwards and reported **0 applied**
— idempotency demonstrated on a real host, not only in a sandbox.

So the automatic path works end to end: self-upgrade → catalogue 32 → 33 →
migration applied → done-marker → valid config. The only caveat is latency: left
alone, the worker would have waited for the daily timer.


## 8.10 rc.9 verified, and the limit of the cached node state

Neither the reworked read-error banner nor the cached-node fallback renders on a
healthy cluster, so verification meant inducing quorum loss again on rc.9 rather
than photographing a green dashboard.

### What held

Driven in a real browser during genuine quorum loss:

> **Cluster health cannot be determined.** The platform could not read the
> cluster, so tenant health and service availability on this page are *unknown
> rather than healthy*. Tenants already running are unaffected by this — their
> sites keep serving without the control plane. The last recorded state, from
> 1m ago, had every node online.

with the raw Kubernetes output behind a disclosure and zero JS errors. The stat
cards read *"cannot read pods — unknown, not zero"* and *"cannot read backup
health — unknown, not zero"* in place of green zeros. Tenant sites returned
**200 from all three addresses** throughout, re-confirming §8.8 under the new
build. On a healthy cluster `nodesAsOf` is null, so the fallback is not firing
spuriously.

### What did not, and why it cannot

The fallback fired — `nodesAsOf` populated, `readError` set — but `nodesDown`
was **empty**, so the banner reported *"had every node online"* instead of
naming the two stopped nodes.

That is a structural limit, not a defect:

**In a quorum loss the cached state always predates the outage.** The node-sync
reconciler learns node state by reading the API server. When quorum dies it
loses that same API server, so it can never observe "staging2 is down" and
persist it. The last successful write is necessarily from before the failure.

So the cached fallback recovers node identity where the API server stayed up
long enough to record a failure and *then* became unreadable — a single-node
loss followed by an API blip, a transient control-plane outage. It does **not**
recover identity in the scenario that motivated it.

What it does still deliver there is worth keeping: *"as of 1m ago, everything
was online"* tells an operator the outage is seconds old and that nothing was
already failing — which is genuinely useful triage, and much better than the
silence it replaced.

Closing the gap properly needs a source of node liveness that does not depend on
the API server: a node-level heartbeat writing to Postgres directly. The
database demonstrably survives quorum loss (§8.8 — it served operator logins
throughout), so the substrate exists. That is a new subsystem and a design
decision rather than a fix, and is **not** built.

## 8.11 The auto re-pin waits for the node to be gone

§8.4 sized the auto re-pin for speed: it fired 49 s after the kill. In
production the same speed made a network blip expensive. A provider cut of 57 s
isolated one server; the API saw it NotReady for about 20 s, and the 60 s tick
that happened to land inside that window re-pinned an HA-tier tenant off it five
seconds before it was Ready again. The re-pin force-deleted the tenant's eight
pods and restarted them on another server: apps down for up to 88 s over a cut
that would otherwise have cost them nothing, a full rebuild of its volume, and
the operator's placement gone. The force-delete is safe only on a node that is
really gone (§8.5); this one was back.

Three changes followed, all in `tenant-health/auto-repin.ts`:

- **The wait.** A tenant moves only once its node has been NotReady for
  `AUTO_REPIN_MIN_DOWN_MS`, 5 minutes, measured from the Ready condition's
  `lastTransitionTime`. That is the mail failover's default threshold and the
  time Kubernetes gives an unreachable node before it evicts its pods. The
  production blips it is sized against left a server NotReady for 4 s to
  2 min 43 s; a reboot takes about as long. A node with no readable transition
  time never comes due. Until then the tick logs each tenant it is holding and
  how long the node has been down. `AUTO_REPIN_MIN_DOWN_SECONDS` (0-3600)
  overrides the wait; 0 acts on the first tick after the node goes NotReady.
- **A complete copy, not any copy.** Gate 4 counted replicas by node only, so a
  copy still being rebuilt, one its engine had dropped, or one created and not
  yet filled counted as the surviving data. Now it needs a copy on a live node
  that has been complete (`spec.healthyAt`), has not failed since, and is not
  listed `WO` or `ERR` by its engine. The engine's mode map cannot be required:
  the engine ran on the node that is down. A tenant refused here is logged as
  blocked on every tick instead of being skipped in silence.
- **The notice.** `admin.tenant_auto_repinned` was class `ambient` ("the reader
  was there"), so it was delivered in-app only, and its dedupe key was tenant +
  node, which the dispatcher holds for 30 days: the production move above came
  22 days after the same tenant was moved off the same server and was not
  reported at all. It is now class `incident` (in-app, email, ntfy), like
  `admin.tenant_storage_failover`, migration 0197 updates databases that seeded
  the old channels, and the key carries the node's NotReady time: one notice
  per outage.

What the wait does not change: during a partition the API's view of replica
health is frozen at the moment the node was cut off, because the node that
would record a dropped copy is the one that cannot reach the API. Gate 4 sees
copies that were incomplete *before* the outage; it cannot see one that fell
behind during it. The wait keeps a short partition from reaching that case at
all.

### Measured on lab staging

Three servers, an HA tenant with one app pinned to server 1, its volume with two
copies.

- **Control, on the release without this change.** A 110 s network cut of
  server 1 (everything dropped but SSH) left it NotReady for about a minute. The
  release re-pinned the tenant 12 s after the cut had healed and 7 s before the
  server was Ready again, and its list of live copies named one that was still
  being built.
- **The same cut with the change** (NotReady 95 s): the tenant stayed, on the
  same pod.
- **k3s stopped on server 1 for 7.5 minutes.** The tick logged the wait every
  minute (NotReady 39 s … 279 s, "re-pinned once it has been down 300 s") and
  re-pinned at 339 s onto server 2, which held the complete copy. A copy being
  built on server 3 (`healthyAt` empty) was left out. A notice went out under the
  new key, 32 minutes after the control had notified about the same tenant and
  server.
- Longhorn clears the engine's `replicaModeMap` as soon as the engine's node is
  unknown: the map read `null` in every outage. That is why gate 4 cannot require
  `RW`.

### What the network cuts showed

While a server that runs an API server is cut off, the platform API's Kubernetes
reads hang: the client set no request timeout, so a request on a kept-alive
connection to that server waited until the TCP stack gave up. The tick cannot
finish. An 8-minute cut produced one "skipping tick — incomplete cluster read"
and nothing else. So during a partition the re-pin could not act; the first tick
after the link returns can, while the node is still NotReady — exactly when both
the production move and the staging control happened. The wait makes that tick
a no-op after a short cut. Kubernetes' own 300 s eviction still restarts the
pods of a node cut off for longer than that, on the same node once it is back.
§8.12 fixes the client.

## 8.12 The Kubernetes client drops a dead connection

Why every request hung, not some: the platform API pools one undici dispatcher
per API endpoint (`shared/k8s-connection-pool.ts`, to stop a TLS handshake per
request), and undici 8 speaks HTTP/2, so **one connection carries every
Kubernetes request of a replica** — typed calls, the watch caches, logs.
kube-proxy sends that connection to one API server. When that server is cut off,
nothing on the client notices: undici pings the session every 60 s but never
times a ping out, its 300 s headers timeout resets only the stream that missed
it, and TCP gives up on a connection with unacknowledged data after about 15
minutes. In the 8-minute staging cut, the replica on a healthy server failed
every Kubernetes request after exactly 300 s (`HTTP/2: "headers timeout after
300000"`) from the start of the cut to its end.

Every dispatcher the pool makes now carries two things:

- **A deadline per request.** Response headers within
  `K8S_REQUEST_TIMEOUT_SECONDS` (default 65, 5–300), and no longer gap than
  that inside the body. 65 s is past the API server's own 60 s limit for an
  ordinary request, so a request it is still working on ends with its answer
  (a 504 at worst), not ours. Streams — watches, followed logs,
  proxy/exec/attach/portforward subresources — keep undici's own 300 s: a
  followed log of a quiet container sends no headers until its first line.
- **A liveness check.** Any request — streams included — still without
  response headers after 15 s, or one that times out, has its dispatcher asked
  for `/livez/ping`
  on the same connection. Any HTTP answer — a 401 where anonymous requests are
  refused is one — means the connection is alive and nothing is touched: a slow
  request (a big LIST, a write during an etcd stall) is not a dead connection.
  No answer within 10 s drops the dispatcher from the pool and destroys it:
  whatever waited on it fails at once, the watch caches resume on a new
  connection, and kube-proxy picks a server again. The log says
  `[k8s-connection-pool] …: a request had no answer after 15 s and /livez/ping
  none within 10 s — dropped the connection`.

A dead connection is replaced about 25 s after the first request stalls on it.
client-go solves the same problem the same way (an HTTP/2 health check:
`ReadIdleTimeout` + `PingTimeout`).

### Measured on lab staging

The setup:
- one platform-api replica on server 2, with its pooled connection (the one
  carrying 5 MB, found through conntrack) on server 3's API server;
- an HA tenant pinned to server 3, with complete copies on servers 3 and 1;
- server 3 cut off for 450 s: everything on its cluster interface dropped.

What happened:
- **35 s in:** the pool logged the drop. The requests waiting on the dead
  connection failed together, and both watch caches fell back to a LIST. The
  replacement connection went to server 2; by then the `kubernetes` Service had
  already left server 3 out of its endpoints. No Kubernetes request failed after
  that, for the rest of the cut or at the heal.
- **During the cut:** the auto re-pin ran every minute. It logged the wait at
  NotReady 4 s … 244 s, and re-pinned the tenant onto server 1 at NotReady
  304 s. That was 48 s before the link returned, and the notice went out under
  the per-outage key.
- **After the heal:** the tenant's pod on server 1 started once the volume
  could be attached, after server 3 was back. Server 3's copy was rebuilt and
  complete 100 s after the heal.

For comparison, the 8-minute cut in §8.11, on a build without this change:
every Kubernetes request of the replica failed after 300 s, for the whole cut,
and the re-pin's one log line in those 8 minutes was a skipped tick.

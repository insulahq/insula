# Mail-stack HA failover / failback runbook

> **Status**: 2026-05-25 — operator-verified E2E on staging. Full
> code shipped: A1 (Bulwark co-location) → A2/A2.5 (consolidated
> mail-stack-data PVC) → A3 (standby data DaemonSet) → A4 (FAST
> PATH wiring + auto-failover state machine).

## What this runbook covers

- Architecture of the mail-stack HA primitives.
- Operator setup: choosing primary/secondary/tertiary nodes, enabling
  auto-failover.
- Failover triggers + expected behaviour.
- Manual failback after an outage.
- Edge cases observed during live destructive testing.
- Diagnostic queries + recovery commands.

## Critical mental model — the PVC does NOT migrate with the pod

The single most important thing to understand before reading this
runbook: when a failover happens, the `mail-stack-data` PVC on the
dying node is **destroyed** and a **fresh empty PVC** is created on
the target node. The data does NOT follow the pod.

This is intentional. The PVC uses `local-path` provisioner so files
live directly on one node's NVMe — the storage class delivers RocksDB
the I/O latency it needs (Longhorn would migrate the PVC across
nodes but is 3-7× slower per the 2026-05-22 storage perf bench;
that trade-off is rejected).

So "data preservation across node failure" comes from three layers
of restore, NOT from the PVC moving:

| Layer | Trigger | Latency | Source |
|---|---|---|---|
| **1. A3 standby DaemonSet FAST PATH** (default) | failover lands on a standby-labelled node with a complete copy, and no backup snapshot is newer | sub-second local copy | the current generation under `/var/lib/mail-stack-standby/` on the new node |
| **2. restic restore** | no standby copy, or the newest snapshot is newer than it | seconds-to-minutes via shim → upstream | restic repo (offsite per operator's BackupStore config) |
| **3. Fresh-start** (last resort) | neither exists | instant | empty PVC; Stalwart RocksDB initialises fresh, Bulwark generates a new admin.json |

If the restic restore that was preferred over a standby copy fails, both init
containers fall back to that copy instead of crash-looping (Stalwart) or
fresh-starting (Bulwark).

For Bulwark specifically: if it lands in fresh-start mode, the
admin password is a new scrypt hash → operator must reset via the
admin panel or check the pod logs for the printed bootstrap
password. Stalwart's user mailboxes / mail metadata are similarly
gone (all data was in the destroyed PVC).

**In normal operation**, layer 1 (FAST PATH) handles the failover
silently and operators never see data loss. The other layers are
defence-in-depth.

## Architecture

```
                  ┌────────────────────────────────────────┐
                  │ k3s cluster (≥3 server nodes)          │
                  │                                         │
                  │  ┌────────────┐  ┌────────────┐         │
                  │  │ mailActive │  │ standby    │         │
                  │  │ Node       │  │ DaemonSet  │         │
                  │  │            │  │ (every 5m) │         │
                  │  │ • Stalwart │  │            │         │
                  │  │ • Bulwark  │  │ /var/lib/  │         │
                  │  │   (both    │  │ mail-stack-│         │
                  │  │   in same  │  │ standby/   │         │
                  │  │   PVC,     │  │            │         │
                  │  │   subPath) │  └────────────┘         │
                  │  └────────────┘                          │
                  │       ▲                                  │
                  │       │ HAProxy DaemonSet (ingress HA)   │
                  └───────┼──────────────────────────────────┘
                          │
                          ▼
              Mail clients (SMTP/IMAP/Sieve via hostPort 25/465/587/143/993/4190)
```

Three placement variables in `system_settings`:

| Column | Purpose |
|---|---|
| `mailPrimaryNode` | Operator's preferred home for the mail stack. Used by `POST /admin/mail/failback`. |
| `mailSecondaryNode` | First-choice failover target when `mailActiveNode` goes NotReady. |
| `mailTertiaryNode` | Fallback if secondary is also unavailable. |
| `mailActiveNode` | Live tracking — where the stack currently runs. Updated by every migration. Self-healed from kubectl on every read of `GET /admin/mail/placement`. |
| `mailAutoFailoverEnabled` | When true, `dr-watcher` triggers `triggerRestoreBasedFailover` automatically. |
| `mailFailoverThresholdSeconds` | Seconds NotReady before auto-failover fires. Default 300s (5 min). |

The `mail-stack-standby-replicate` DaemonSet runs on every node labelled
`insula.host/mail-standby=true`. Platform-api's
`ensureMailStackPlacementApplied` reconciler keeps that label aligned with
**every configured candidate (primary, secondary, tertiary) EXCEPT the node
the stack is currently running on** — operators never label nodes manually.

> Changed 2026-09-11 (`deriveStandbyNodes`). The label used to follow
> `mailSecondaryNode + mailTertiaryNode` literally, which after a failover put
> a replicator on the ACTIVE node — rsyncing from its own pod — while leaving
> the PRIMARY, the target of `POST /admin/mail/failback`, with no fresh data
> at all. On staging the primary's sentinel was two months old, so the
> max-age gate correctly rejected it and every failback fell through to the
> slow restic path.

## The standby copy: generations, and which source a restore uses

`standby-replicate.sh` keeps the copy in **generations**:

```
/var/lib/mail-stack-standby/
  gen/<epoch>/{stalwart,bulwark}/   complete copies (the current one, and the previous
                                    one while a restore may still be reading it)
  gen/next/                         the copy being built; kept across a failed pass
  current -> gen/<epoch>            swapped in one rename when a pass succeeds
  stalwart -> current/stalwart      stable paths (also for the pre-generation readers)
  bulwark  -> current/bulwark
  .standby-complete                 epoch the current copy's data dates from
  .lock / .writer.lock              restore readers (shared) / one pass at a time
```

Each pass builds `gen/next` with `rsync --link-dest` on the current copy, so
unchanged files are hard links and a pass costs only what changed. `current` and the
marker move only when the pass succeeds. **A complete copy therefore exists at all
times** when the disk has room for a second one (see *Disk* below), also while a long pass runs (a large import, or the mail store rewriting its
files to reclaim deleted mail — once a quarter of it is dead, on Stalwart v0.16.26+, see
[MAIL_STORE_SPACE_RECLAIM.md](MAIL_STORE_SPACE_RECLAIM.md#the-cost-of-blob-gc-periodic-full-rewrites)).
The copy ages during such a pass; it never disappears. A failed pass leaves `current`
alone and the next pass resumes `gen/next`. The old in-place layout is adopted on the
first pass after an upgrade (renames only, no copy).

**Disk:** after a full rewrite the new generation shares nothing with the old one, so a
linked pass would briefly hold about twice the store. On a disk without room for that,
the kubelet starts evicting the node's pods. So each pass first dry-runs the pull (`rsync --dry-run
--stats`, which counts only what it would write) and keeps `STANDBY_MIN_FREE_PERCENT`
(default 20 %, 5 points above the kubelet's 15 % eviction line) of the disk free:

| The pass… | What happens |
|---|---|
| fits beside the current copy | the linked pass above |
| does not fit, one copy does | the current copy is **given up first** and rebuilt in place (`--delete-before`, unchanged files kept, not downloaded again). `current` and the marker go first, so **there is no standby copy until the pass succeeds**: a restore meanwhile uses the backup, and a failed pass resumes the rebuild. `.rebuilding` marks this state. A restore holding the read lock defers the give-up to a later pass |
| even one copy does not fit, or `df` cannot be read | nothing is touched and the pass fails: `NOT ENOUGH DISK … grow this node's disk`. The copy ages, and the **Standby copies** health check alerts |

The **Disk headroom** health check covers standby nodes too.

**Which source a restore uses** — `standby-restore-pick.sh`, shared by the Stalwart and
Bulwark restore-state init containers so both halves agree: the **fresher** of the
standby copy and the newest restic snapshot. A standby copy older than
`FAST_PATH_MAX_AGE_SECONDS` (default 1800 s) is still used when nothing fresher exists
(it loses less than a fresh start); the init log says how old it is. The **Standby
copies** health check alerts when a copy is older than that target.

**Speed limit (optional):** on a metered or slow link, cap the DaemonSet's sync —
re-read every pass, no restart needed:

```bash
kubectl -n mail create configmap mail-standby-settings --from-literal=bwlimit=30m   # 30 MiB/s
kubectl -n mail delete configmap mail-standby-settings                               # no limit
```

With generations a slower sync only lets the copy age; it never leaves the node
without one (an in-place rebuild on a full disk aside, see *Disk*). The planned-move final sync ignores the limit (mail is down while it
runs).

## Initial setup (new cluster)

1. **Configure placement** via admin panel → Mail → Placement, or DB:
   ```sql
   UPDATE system_settings SET
     mail_primary_node   = 'node-a',
     mail_secondary_node = 'node-b',
     mail_tertiary_node  = 'node-c'
   WHERE id = 'system';
   ```
2. **Enable auto-failover** (optional; default false):
   ```sql
   UPDATE system_settings SET
     mail_auto_failover_enabled   = true,
     mail_failover_threshold_seconds = 300
   WHERE id = 'system';
   ```
3. **Saving placement applies it immediately** (admin panel, or
   `PATCH /api/v1/admin/mail/placement`) — `ensureMailStackPlacementApplied`:
   - Pins `stalwart-mail` + `bulwark` Deployments to `mailActiveNode`.
   - Adds `insula.host/mail-standby=true` to every configured candidate
     except the active node (see above), and removes it elsewhere.
   - DaemonSet schedules pods on labelled nodes; the first rsync
     populates `/var/lib/mail-stack-standby/{stalwart,bulwark}/` and
     writes the `.standby-complete` sentinel (seconds for a small store).

   The SQL in steps 1–2 is NOT applied until the next platform-api start
   (the same reconciler runs at boot) — prefer the panel/API. Before
   v2026.10.3 the API save only wrote the DB too, so a standby chosen in the
   panel stayed unlabelled until the next deploy, and a failover in that
   window took the slow restic path.
4. **Verify standby readiness** on each labelled node:
   ```bash
   ssh <secondary> "ls /var/lib/mail-stack-standby/.standby-complete"
   ```

## Planned moves: final sync (v2026.10.3+)

A planned move — `POST /admin/mail/migrate`, `/admin/mail/failback`, or the
placement page's move-now — has a live source, so nothing it received may be
lost. After Stalwart + Bulwark are scaled to 0 on the source and before the PVC
swap, the state machine runs step **`final-sync`** (`mail-admin/final-sync.ts`):

1. a one-shot pod `mail-final-sync-pub-<run>` on the **source** node — the
   Stalwart rsyncd sidecar's image, securityContext and `mail-stack-rsyncd-config`
   — serves the now-quiet `mail-stack-data` volume read-only;
2. a one-shot pod `mail-final-sync-pull-<run>` on the **target** node runs
   `standby-replicate.sh` once (`LOOP_INTERVAL_SECONDS=0`) into
   `/var/lib/mail-stack-standby`, writing a fresh `.standby-complete`;
3. both pods are deleted; the restore on the target then takes the FAST PATH
   from that current copy.

NetworkPolicies admit only the puller to the publisher and let the puller reach
nothing else. Mail is down for this step: usually seconds (a delta against the
≤5-min-old copy), at most 30 min for a target that never held a copy. **Cancel**
is honoured while it runs. On a failure or a cancel the move is aborted: nothing
was swapped yet, the snapshot CronJob is resumed, Stalwart is scaled back up on
the source, and the run is `failed` (or cancelled) with the reason. Skipped for a DR
failover (source down — the ≤5 min standby RPO applies), recovery mode,
restoring a chosen snapshot, and same-node restores (`shouldRunFinalSync`).

The replicate script only touches the standby copy once the publisher
answers: while Stalwart is at 0 (any migration, or the source node lost) nothing
moves, so a restore reading the copy is never disturbed. The final sync and the
DaemonSet share a writer lock; the final sync waits for a running pass, then
refreshes the copy itself.

## Failover scenarios

### Scenario A: Auto-failover on node death

Active node's kubelet dies, k8s reports `Ready=False/Unknown` within
~40s of last heartbeat.

1. `dr-watcher` (interval 30s) detects → state `healthy → degraded`,
   `mailLastFailoverAt = now()`.
2. Next tick logs `Node X still degraded — Ys / Zs threshold`.
3. After `mailFailoverThresholdSeconds`: state `degraded → failing-over`,
   call `triggerRestoreBasedFailover(mailSecondaryNode ?? mailTertiaryNode)`.
4. State machine:
   - Scale `stalwart-mail` + `bulwark` Deployments to 0 (atomic via
     `MAIL_STACK_DEPLOYMENTS` fan-out).
   - Wait for pods to terminate. After 30s, `forceDeleteStuckPodsOnDeadNodes`
     escalates: any pod on a NotReady node is force-deleted (grace=0),
     releasing the pvc-protection finalizer.
   - Delete the legacy PVC.
   - Create new `mail-stack-data` PVC pinned to target node via
     local-path provisioner.
   - Patch Deployments: nodeSelector to target node;
     `allow-restore=true` annotation on stalwart-mail's pod template.
   - Scale Deployments back to 1.
   - Pods spawn on target node, both init containers run.
5. **FAST PATH**: Stalwart + Bulwark restore-state init containers
   read `/standby-data/{stalwart,bulwark}/` (hostPath) and check
   `.standby-complete` sentinel. If present + sentinel data complete,
   `cp -a` into the new PVC's subPath. Bypasses restic entirely.
   Sub-second restore vs minutes for the network restic pull.
6. Pods become Ready. State machine writes `mailActiveNode = target`,
   `mailDrState = 'failed-over'`.

Total time-to-recovery on a 13 MB working set: ~2-3 minutes from node
death to Stalwart Ready.

> **When the dead node also held the database primary** (HA mode, CNPG 3
> instances), CNPG promotes a replica while the mail failover is running —
> about a minute of failed queries. The state machine's progress and outcome
> writes retry through that (`withDbRetry`, ~2 min budget). Before v2026.10.3 a
> single failed progress write abandoned the failover: mail kept running on the
> standby, but the run stayed `running`, `mailDrState` stayed `failing-over`,
> and `mailActiveNode` still named the dead node — the next platform-api start
> re-pinned Stalwart there (Pending: its volume is on the standby). Now:
> - the active node is resolved live pod → bound mail volume → stored column
>   (`resolveActiveMailNode`) by the startup/placement reconcile and the DR
>   watcher, so mail is never pinned away from its data;
> - a `failing-over` state with no run in flight (and the last run ended over
>   60 s ago) is released to `degraded`, so the watcher decides again instead of
>   staying stuck until someone edits `system_settings`.
>
> Recovering a cluster still on an older release from that state: set
> `mail_active_node` to the node the `mail-stack-data` PV is bound to and
> `mail_dr_state = 'failed-over'`, then delete one platform-api pod (its startup
> reconcile re-pins Stalwart); fail back as usual afterwards.

> **Operator-triggered failover no longer stalls on a dead source.**
> `startMailMigration` (the path behind `/admin/mail/failover`, `/failback`
> and `/migrate`) used to take a pre-migration snapshot unconditionally. With
> the source node dead that snapshot Job can never be scheduled — the mail PVC
> is `local-path`, so its PV carries a nodeAffinity pinned to the dead host —
> and the migration burned the full 5-minute timeout with the mail Deployments
> already scaled to zero. It now skips the snapshot whenever the source node
> is NotReady, matching what the automatic DR path always did.

### Scenario B: Operator-triggered explicit migration

`POST /admin/mail/migration` with `{ intent: { kind: 'explicit', targetNode: 'node-X' } }`.

Same state machine as auto-failover but:
- Skips the threshold countdown.
- Takes a fresh stalwart-snapshot first (source PVC is still reachable).
- Uses `mailPrimaryNode` is NOT consulted; operator explicitly names
  target.

### Scenario C: Manual failback

`POST /admin/mail/failback` (no body).

- Resolves target = `mailPrimaryNode`. Errors with
  `MAIL_PLACEMENT_NO_CANDIDATE` if unset.
- Runs the same state machine as explicit migration. The active node
  becomes the new "source" — fresh snapshot, scale down, swap PVC,
  scale up on `mailPrimaryNode`.
- After success, `mailActiveNode = mailPrimaryNode` (back to operator's
  preferred home).

### Failback considerations

- Failback is **operator-triggered** only. There is no auto-failback —
  this is intentional. Auto-failback would risk flapping if the original
  primary's recovery is unstable (still warming up, post-restart kubelet
  flap, etc.).
- Before triggering failback, verify the original primary is genuinely
  healthy:
  ```bash
  kubectl get node mailPrimaryNode -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'
  # → True for at least 5-10 min, no kubelet/k3s restarts
  ```
- If auto-failover is enabled, the standby DaemonSet starts pre-staging
  data on `mailPrimaryNode` as soon as the placement reconciler labels
  it. Wait for `.standby-complete` to appear before failing back, so
  failback also uses FAST PATH:
  ```bash
  ssh mailPrimaryNode "cat /var/lib/mail-stack-standby/.standby-complete"
  ```
- If failback is needed urgently before standby data has populated,
  the state machine falls back to restic restore (takes minutes
  instead of seconds, but works).

## Edge cases observed during E2E testing

### 0. A restic escalation must not outlive the migration

When the restored copy fails the post-restore check (`verifyRestoreContent` — e.g. a domain
created after the standby's last sync), the migration escalates to a restic restore by stamping
`mail.platform/restore-snapshot-id: latest` with `allow-restore`. Step 7 clears **both**
annotations on success. It used to clear only `allow-restore`: that patch restarted Stalwart, and
the init container — which recorded the concrete snapshot id, never `latest` — wiped the restored
store and, without `allow-restore`, fresh-started it empty (VM failover drill, 2026-10-07: the probe
message was lost, TLS and inbound mail broke with it). Now:

- the init records the **requested** id (`latest` included) in `.restore-applied-at`, so a restart
  with the same annotation is a no-op;
- a per-snapshot request is never allowed to wipe an existing DataStore unless `allow-restore` is
  set and a restic repository is configured — the init logs `KEEPING the existing DataStore`.

Check after any failover: `kubectl -n mail get deploy stalwart-mail -o
jsonpath='{.spec.template.metadata.annotations}'` shows neither annotation.

### 1. Source-node pods stuck Terminating

When kubelet on the source node is dead, pods sit `Terminating` forever
(kubelet never confirms graceful termination). The PVC's
`pvc-protection` finalizer blocks PVC deletion indefinitely.

**Mitigation in code (`forceDeleteStuckPodsOnDeadNodes`)**: after 30s
of waiting for the PVC to disappear, the migration helper enumerates
pods mounting the PVC, checks node `Ready` status, and force-deletes
(grace=0) any pod whose node is NotReady/Unknown.

**Operator action**: none needed. The escalation is automatic. If for
some reason it doesn't fire (platform-api crash mid-migration), the
manual recovery is:
```bash
kubectl delete pod -n mail <stuck-pod> --grace-period=0 --force
kubectl patch pvc mail-stack-data -n mail -p '{"metadata":{"finalizers":null}}' --type=merge
```

### 2. dr-watcher refuses to retry

Pre-A4 bug: when migration failed, `mailDrState` was wrongly stamped
`failed-over` and dr-watcher refused to retry (it only acts on
healthy/degraded). Fixed in 2026-05-25 (`b48f5cf4`): state machine's
`failRun + return` intermediate paths now re-throw via a post-call
DB-state check. dr-watcher's existing catch handler resets to
`degraded` for next-tick retry.

**How to spot stuck failover state today**:
```sql
SELECT id, state, current_step, error_message, started_at
FROM mail_migration_runs
ORDER BY started_at DESC
LIMIT 3;
```
A run stuck in `state='failed'` paired with `mail_dr_state='failed-over'`
is the legacy bug. Manual recovery: `UPDATE system_settings SET
mail_dr_state='degraded' WHERE id='system'` → dr-watcher retries.

### 3. Standby data stale

The FAST PATH needs the `.standby-complete` marker and the copy's sentinel (RocksDB
`CURRENT`, Bulwark `admin/admin.json`); the marker belongs to the current generation,
which is only ever a complete copy.

If the standby DaemonSet has been down for hours, or a long sync is running, the copy
is old. The restore then compares it with the newest restic snapshot and takes the
fresher one (`standby-restore-pick.sh`). An old copy is still restored when no newer
snapshot exists, with a log line saying how old it is:

```
standby-restore-pick: standby copy dates from 1791348152 (7268s ago) — OLDER than the 1800s target; mail since then is not in it
```

> Changed 2026-10-07. A copy older than `FAST_PATH_MAX_AGE_SECONDS` used to be
> rejected outright: Stalwart then restored restic even when the snapshot was older
> still, and with no restic repository configured both init containers fell
> through to a FRESH START — an empty mail store, while a complete copy sat on the
> node. Bulwark also never compared against the snapshot, so its half could restore
> from a different point in time than Stalwart's. Both are covered by
> `scripts/test-mail-restore-init.sh` (CI job *Mail restore init scripts*).

**Operator awareness:** the **Standby copies** component of the mail health check
(Email → health banner, and an admin alert) reports any standby node whose newest
complete copy is older than the target. It reads the target from the Deployment's
`FAST_PATH_MAX_AGE_SECONDS`, so an override is judged correctly.

**Every pass fails.** A pass that leaves the copy as it was posts why
(`POST /internal/mail/standby-replicate-failure`), and the alert, the **Standby
copies** card and the standby rows on the Email page show it beside the copy's age:
how many passes failed in a row, since when, and the last one's reason, e.g.

```
standby-1: newest complete copy 59 min old; 11 passes failed in a row (the first 55 min ago),
the last with: rsync exit 23: send_files failed to open "bulwark/admin/plugin-signing.key"
(in mail-stack): Permission denied (13)
```

The copier counts the run on the node (`.failed-passes` in its standby directory):
the next successful pass ends it and clears the alert's text, and a node that stops
being a standby has that directory set aside, so a later stint starts again at one.
A copier that cannot post logs `failure report to platform-api failed (HTTP <code> | no
answer, non-fatal)`. The reasons, from `standby-replicate.sh`:

| Reason | Cause |
|---|---|
| `rsync exit 23: send_files failed to open "<file>" … Permission denied` | a file the publisher (the rsyncd sidecar on the Stalwart pod) cannot read — below |
| `the publisher … did not answer: rsync exit 5: @ERROR: …` | the sidecar refuses the connection (`setgroups failed`: it lacks `SETGID`) |
| `the publisher … did not answer: rsync exit 10: …` | no route to the sidecar: the Stalwart pod is down or moving, or a NetworkPolicy blocks 873 |
| `rsync exit 30: … timeout …` | a transfer hung for 60 s: the link between the nodes |
| `the dry run of the pull gave no totals …: rsync …` | the size check before a pass could not list the publisher: as the rows above |
| `not enough disk: …` | the standby's disk cannot hold the store with 20 % free — grow it |
| `the pass stopped at an unexpected error (exit N)` | a step with no message failed: read the log |

The full output is in the copier's log on the standby node:

```bash
kubectl -n mail logs -l app=mail-stack-standby-replicate --since=1h | grep -B2 FAILED
```

`Permission denied` names a file the publisher cannot read. The sidecar runs as root with `DAC_OVERRIDE` so it reads every file of the mail
stack, also those an app keeps owner-only (Bulwark writes its `plugin-signing.key`
0600). Releases before that ran it as `nobody`; there, make the named file readable
as its owner, e.g. `kubectl -n mail exec deploy/bulwark -- chmod 0644
/app/data/admin/plugin-signing.key`, and the next pass (≤ 5 min) completes. A failed
pass never replaces the current copy, so nothing is lost but freshness.

### 4. Bulwark fresh-start on failover with no standby data

If the standby copy has no `bulwark/admin/admin.json` (or no `.standby-complete`
marker) and restic has nothing either, Bulwark falls through to "fresh
start" — new admin password generated. Operator must reset via the
admin panel or the bulwark-secrets reset flow. Stalwart data is
unaffected (separate restore path).

### 5. PSS conflict on init container `runAsUser`

Bulwark's Deployment sets pod-level `runAsNonRoot: true`. The
restore-state init container cannot override `runAsUser: 0`. Fixed
in `c46f096d` — the init runs as UID 1000 same as the main
container. `cp -a` preserves source ownership (standby files are
already UID 1000), so functional outcome is identical to a root cp.

### 6. Concurrent dr-watcher across HA-3 replicas — FIXED 2026-05-25

Each of the 3 platform-api replicas runs `dr-watcher` every 30s. If
multiple replicas detected NotReady simultaneously, they would all
call `triggerRestoreBasedFailover` in the same window → double-INSERT
into `mail_migration_runs` + competing PVC deletes.

**Fixed** by atomic CAS on both state transitions: every replica
runs `UPDATE system_settings SET mail_dr_state='failing-over' WHERE
mail_dr_state='degraded' RETURNING id`. Only the winning replica's
UPDATE affects a row; others see zero rows and skip. Same pattern
for `healthy → degraded`. Log messages moved inside the affected-rows
guard so we don't get "entering degraded" spam from every replica
on the same tick.

### 7. Concurrent operator migration + dr-watcher failover

`startMailMigration` (operator path) has a concurrency guard:
`SELECT FROM mail_migration_runs WHERE state NOT IN ('done','failed','rolled-back')`
returns 409 `MAIL_MIGRATION_ALREADY_RUNNING` if any active run exists.

**Limitation**: `triggerRestoreBasedFailover` (the dr-watcher path)
deliberately BYPASSES this guard — comment in code says "DR is
force-majeure". This means:

- Operator triggers explicit migration via `POST /admin/mail/migrate`.
- Active node dies during the migration.
- dr-watcher fires `triggerRestoreBasedFailover` → starts a SECOND
  state machine concurrently with the operator's first one.
- Both compete on PVC delete; first one's swapping-pvc step likely
  fails (target PVC already gone by the second's hand).

**Operator awareness**: when manually migrating, also temporarily
set `mailAutoFailoverEnabled=false` in `system_settings` to prevent
dr-watcher from competing. Re-enable after the migration completes.

```sql
-- Before manual migration:
UPDATE system_settings SET mail_auto_failover_enabled=false WHERE id='system';

-- After migration succeeds:
UPDATE system_settings SET mail_auto_failover_enabled=true WHERE id='system';
```

### 8. Worst-case fresh-start (no standby + no restic)

Both `restore-state` init containers (Stalwart, Bulwark) exit 0
cleanly when EVERY recovery path fails: empty PVC, no
`.standby-complete`, restic restore failed (or `RESTIC_REPOSITORY`
unset). The main containers then start with empty data:

- **Stalwart**: RocksDB initialises a fresh DB. All historical
  mail/users/etc. lost from the active store. Mail starts accepting
  new traffic.
- **Bulwark**: regenerates admin.json with a random scrypt-hashed
  password. Operator must reset via the admin panel (or check the
  pod's environment for the printed bootstrap password).

This behaviour is the SAFE failure mode — pods come up Ready, no
crashloop.

**Detecting a fresh-start (2026-05-25 alerting added)**:

Every fresh-start path in both init containers now writes a sentinel
file `.fresh-started-at` into the PVC, with content
`<iso-timestamp> reason=<why>`. The operator can detect a fresh-start
by checking either pod:

```bash
# Stalwart
kubectl exec -n mail deploy/stalwart-mail -c stalwart -- \
  cat /var/lib/stalwart/data/.fresh-started-at 2>/dev/null && \
  echo "⚠️  STALWART WAS FRESH-STARTED — data loss occurred"

# Bulwark
kubectl exec -n mail deploy/bulwark -c bulwark -- \
  cat /app/data/.fresh-started-at 2>/dev/null && \
  echo "⚠️  BULWARK WAS FRESH-STARTED — admin password reset, settings lost"
```

The init container also logs a `RESTORE-STATE-WARNING:` prefixed
message describing the reason. Grep pod logs to see why the
fresh-start happened:

```bash
kubectl logs -n mail -l app=stalwart-mail -c restore-state --tail=20 | grep RESTORE-STATE-WARNING
kubectl logs -n mail -l app=bulwark -c restore-state --tail=20 | grep RESTORE-STATE-WARNING
```

**Reasons logged**:
- `no-restic` — Stalwart RESTIC_REPOSITORY env var unset (no offsite backup configured)
- `allow-restore-not-set` — Stalwart's allow-restore annotation missing (operator did not approve restore)
- `restic-restore-failed` — restic call failed (network, auth, repo corruption)
- `restic-copy-failed` — restic succeeded but cp into PVC failed (disk full?)
- `unexpected-restic-layout` — restic snapshot didn't contain `var/lib/mail-stack/{stalwart,bulwark}/`
- `no-standby-no-restic` — Bulwark had neither standby data nor RESTIC_REPOSITORY
- `restic-no-bulwark-subdir` — restic snapshot was pre-A2.5 (no bulwark/ subtree)

**Status 2026-09-11**: the migration's verify step now reads **both**
sentinels. It previously read only Stalwart's — four references in the backend
versus zero for Bulwark's, despite a manifest comment claiming platform-api
detected it — so a real Bulwark reset on 2026-08-11 went unnoticed for a month
while the migration that caused it stayed recorded `state=done`.

A Bulwark fresh-start now fires the loud admin data-loss notification but does
**not** fail the migration: Stalwart holds the mail, Bulwark holds webmail
admin state, so a run that restored the mailboxes correctly did succeed and
marking it failed would hand the operator a red run for a service that is
serving.

**Also fixed**: Bulwark used to report data loss on every SUCCESSFUL restore.
Its init ran `cp -a "$src/." /app/data/` as UID 1000, which tries to preserve
timestamps on the root-owned PVC root and exits non-zero **after copying every
file correctly** — so the script declared a fresh start and wrote the
sentinel. Stalwart was never affected because its pod runs as root. The copy
now walks children instead.

### 9. Bulwark restic-restore fallback (added 2026-05-25)

Pre-2026-05-25 Bulwark restore-state had ONLY the FAST PATH from
standby. If failover landed on a node with no standby data, Bulwark
fresh-started even when a valid restic snapshot existed.

Now Bulwark's restore-state init container mirrors Stalwart's
cascade:
1. SENTINEL exists (admin.json already on PVC) → skip
2. FAST PATH from the standby copy (current generation), when no restic snapshot
   is newer (`standby-restore-pick.sh`, the same choice as Stalwart's)
3. **restic restore** from `RESTIC_REPOSITORY` (Secret
   `stalwart-snapshot-restic-repo`, shared with Stalwart)
4. Fresh-start (writes `.fresh-started-at` sentinel)

Init container image switched from `alpine:3.20` to
`tenant-backup-tools` (which has restic + GNU date). Init runs once
so image size is irrelevant. Added an emptyDir `restore-tmp`
volume for restic's working dir.

## Diagnostic queries

### Current placement + state

```sql
SELECT mail_primary_node, mail_secondary_node, mail_tertiary_node,
       mail_active_node, mail_dr_state, mail_auto_failover_enabled,
       mail_failover_threshold_seconds, mail_last_failover_at
FROM system_settings WHERE id='system';
```

### Migration history

```sql
SELECT id, state, source_node, target_node, current_step,
       error_message, triggered_by, started_at, finished_at
FROM mail_migration_runs
ORDER BY started_at DESC
LIMIT 10;
```

### Pod placement vs configured active

```bash
kubectl get pod -n mail -l 'app in (stalwart-mail,bulwark)' -o wide
# Both pods should be on mail_active_node.
```

### Standby data freshness on each candidate

```bash
for node in $(kubectl get nodes -l insula.host/mail-standby=true -o jsonpath='{.items[*].metadata.name}'); do
  echo "=== $node ==="
  ssh root@$node "cat /var/lib/mail-stack-standby/.standby-complete 2>&1; du -sh /var/lib/mail-stack-standby/"
done
```

## Recovery procedures

### A. Force a stuck migration to complete

```bash
# 1. Identify the stuck pod / PVC
kubectl get pod -n mail
kubectl get pvc -n mail

# 2. Force-delete any stuck pods on dead source nodes
kubectl delete pod -n mail <pod> --grace-period=0 --force

# 3. Clear PVC finalizers (last resort)
kubectl patch pvc mail-stack-data -n mail -p '{"metadata":{"finalizers":null}}' --type=merge

# 4. Reset dr-state to degraded so dr-watcher retries
psql -c "UPDATE system_settings SET mail_dr_state='degraded' WHERE id='system'"
```

### B. Disable auto-failover during maintenance

```sql
UPDATE system_settings SET mail_auto_failover_enabled=false WHERE id='system';
```
Re-enable after maintenance window. Auto-failover does NOT trigger on
healthy/degraded transitions — only when an active node is observed
NotReady, so disabling is reversible at any time.

### C. Recover after a fresh-start (data was reset)

Triggered when both pods came up Ready with empty data after a
failover where standby was unavailable and restic restore failed
(or wasn't configured). The `.fresh-started-at` sentinel is
present + `RESTORE-STATE-WARNING:` is in pod logs.

**Step 1 — confirm the situation**:

```bash
kubectl exec -n mail deploy/stalwart-mail -c stalwart -- \
  cat /var/lib/stalwart/data/.fresh-started-at 2>/dev/null
kubectl exec -n mail deploy/bulwark -c bulwark -- \
  cat /app/data/.fresh-started-at 2>/dev/null
```

If both empty → false alarm (data is fine). If either prints a
timestamp + reason → data was reset in that subsystem.

**Step 2 — pick recovery source**. Options in order of preference:

| Source | When usable | Data age |
|---|---|---|
| Standby on another node | A3 DaemonSet still running there | Up to 5 min stale |
| Latest restic snapshot | Restic repo reachable now | Up to 2 min stale (cron cadence) |
| Older restic snapshot | When the latest already contains fresh-start state (because the snapshot CronJob ran AFTER the fresh-start) | Pre-incident, may be hours old |

**Step 3 — recovery from latest restic snapshot** (most common):

```bash
# 1. Confirm restic is reachable from the active node
ACTIVE=$(psql -tA -c "SELECT mail_active_node FROM system_settings WHERE id='system'")
kubectl exec -n platform $(kubectl get pod -n platform -l app=backup-rclone-shim --field-selector spec.nodeName=$ACTIVE -o jsonpath='{.items[0].metadata.name}') -- \
  wget -qO- --timeout=5 http://localhost:9000/ && echo "shim OK"

# 2. Scale down both Deployments
kubectl scale deploy stalwart-mail bulwark -n mail --replicas=0
kubectl wait --for=delete pod -n mail -l 'app in (stalwart-mail,bulwark)' --timeout=120s

# 3. Stamp allow-restore annotation on Stalwart's pod template
#    (Bulwark's restore-state will retry restic on its own)
kubectl patch deploy stalwart-mail -n mail --type=merge -p '
  {"spec":{"template":{"metadata":{"annotations":{"mail.platform/allow-restore":"true"}}}}}'

# 4. Delete CURRENT + admin.json sentinels so init containers see "empty PVC"
PVC=$(kubectl get pv $(kubectl get pvc mail-stack-data -n mail -o jsonpath='{.spec.volumeName}') -o jsonpath='{.spec.local.path}')
NODE=$(kubectl get pv $(kubectl get pvc mail-stack-data -n mail -o jsonpath='{.spec.volumeName}') -o jsonpath='{.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}')
ssh root@$NODE "rm -f $PVC/stalwart/CURRENT $PVC/bulwark/admin/admin.json $PVC/stalwart/.fresh-started-at $PVC/bulwark/.fresh-started-at"

# 5. Scale back up — restore-state init containers will detect empty
#    PVC + allow-restore=true + RESTIC_REPOSITORY set → restic restore
kubectl scale deploy stalwart-mail bulwark -n mail --replicas=1

# 6. Watch the restore happen
kubectl logs -n mail -l app=stalwart-mail -c restore-state --tail=20 -f
kubectl logs -n mail -l app=bulwark -c restore-state --tail=20 -f

# 7. Verify CURRENT + admin.json present after main containers come up
kubectl exec -n mail deploy/stalwart-mail -c stalwart -- ls /var/lib/stalwart/data/CURRENT
kubectl exec -n mail deploy/bulwark -c bulwark -- ls /app/data/admin/admin.json
```

**Step 4 — recovery from an OLDER restic snapshot** (when fresh-start
data has been propagated into recent snapshots):

This is the case the operator hits when the original admin password
(or specific mail data) was lost BEFORE the operator noticed the
fresh-start, AND the snapshot CronJob already overwrote the
authoritative data with the fresh-start state.

```bash
# 1. List snapshots in the restic repo. Run from any Pod that has
#    the stalwart-snapshot-restic-repo Secret + restic binary.
kubectl run restic-list --restart=Never --rm -it \
  --image=ghcr.io/insulahq/insula/tenant-backup-tools:latest \
  --env="$(kubectl get secret stalwart-snapshot-restic-repo -n mail -o json | jq -r '.data | to_entries[] | "\(.key)=\(.value | @base64d)"' | head -1)" \
  --env-from='secretRef:{name: stalwart-snapshot-restic-repo}' \
  --command -- restic snapshots --compact

# 2. Identify the snapshot from BEFORE the fresh-start (compare
#    snapshot timestamps vs the .fresh-started-at sentinel time)

# 3. Run a one-shot restic-restore Job with the chosen snapshot ID,
#    mounting mail-stack-data PVC. Same flow as Step 3 above but
#    use `restic restore <snapshot-id>` instead of `latest`.
```

**Step 5 — if all else fails**: nuke + accept fresh-start.
Operator resets admin passwords + asks users to recover from their
own client-side mail copies (IMAP IDLE clients often have local
caches).

### D2. Orphaned mail-store directories (automatic since 2026-09-11)

Because the PVC does not migrate, every failover leaves the **old PVC's
directory** on the source node's disk. Nothing used to reap it: the
`mail-standby-janitor` DaemonSet only matches
`mail-stack-standby.deelected-*`, and `orphaned-volumes` classifies PV objects
rather than local-path directories whose PV is already deleted. Staging
accumulated six orphans across three nodes in a single day of drills. On a
40 GB mail store two failovers leak 80 GB, and the resulting disk pressure is
itself a cause of node outages.

A daily reaper now handles this. platform-api resolves the live PVC directory
from the bound PV and passes it to a per-node Job that **refuses to run
without it**; everything else matching `*_mail_mail-stack-data` is deleted
only once it is older than **48 h**, matching the standby janitor's recovery
window. To inspect what is on a node:

```bash
ssh root@<node> 'du -sh /var/lib/rancher/k3s/storage/*_mail_mail-stack-data'
kubectl logs -n mail -l app.kubernetes.io/component=mail-pvc-reaper --tail=20
```

### D. Decommission a standby node

```sql
UPDATE system_settings SET mail_secondary_node='new-node' WHERE id='system';
```
Platform-api's reconciler will:
- Remove `mail-standby=true` label from old node within 1 tick.
- Add label to new-node.
- DaemonSet pod on old node terminates; new pod spawns on new-node.
- Within 5 min the new node has fresh `.standby-complete`.

The old node's `/var/lib/mail-stack-standby/` directory remains on
disk — clean up manually: `ssh <old-node> "rm -rf /var/lib/mail-stack-standby/"`.

## Related

- `[[scripts/mail-stack-consolidate.sh]]` — one-time legacy-to-consolidated
  PVC migration.
- `[[backend/src/modules/mail-admin/migration.ts]]` — state machine.
- `[[backend/src/modules/mail-admin/dr-watcher.ts]]` — auto-failover trigger.
- `[[backend/src/modules/mail-admin/placement.ts]]` — placement reconciler
  (labels standby nodes, pins deployments).
- Project memory: `project_mail_ha_complete_2026_05_25` — full epic notes
  + bug-fix history.

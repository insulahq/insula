---
verified: 2026.7.2
---

# System backups & disaster recovery

Tenant backups protect your customers' data. **System backups** protect the
platform itself — the cluster state, the platform database, and the secrets that
make everything else decryptable. This is what stands between you and a
from-scratch rebuild when a cluster is lost.

You manage this from **Backups → System** and **Backups → Disaster Recovery**.

## What gets backed up at the system level

| Artefact | What it is |
|---|---|
| **System snapshots** | Block-level (Longhorn) snapshots of the platform PVCs — fast in-cluster recovery |
| **Postgres base + WAL** | The platform database, with write-ahead logs for point-in-time recovery |
| **etcd snapshots** | The Kubernetes cluster state |
| **Secrets bundle** | Every platform + tenant Secret, age-encrypted |

System backups are written to the target you assigned to the **`system`** class
(see [Backup targets](backup-targets.md)).

## System snapshots

On **Backups → System** the **Snapshots** tab gives you block-level snapshots of
the platform PVCs, with per-snapshot actions: take an on-demand snapshot,
restore (in-place revert), and prune older snapshots. CNPG database clusters
collapse into a single row. Snapshots are the quickest way back from an
accidental change when the infrastructure is otherwise intact.

The **mail store** is listed too, but it cannot be snapshotted. It lives on
storage local to its node, which the block-level snapshots do not cover. Its
dialog explains this instead of offering snapshot actions, and the API refuses
a snapshot or restore of it with `VOLUME_NOT_SNAPSHOTTABLE`. Mail is protected
by the mail backup (**Backups → Mail**) and by the standby copy on a second node.

The **Backups** tab covers the off-cluster artefacts: Postgres WAL + base, etcd
snapshots, the secrets bundle, and other restic-backed components.

## Postgres WAL & point-in-time recovery

The platform database runs under CNPG with continuous WAL archiving. That gives
you **point-in-time recovery (PITR)**: restore the latest base backup and replay
WAL up to a chosen moment, so you can recover to just before a bad change. The
recovery-point window is bounded by how often WAL is archived (≈5 minutes in
steady state).

PITR restores run out-of-band (from a recovery host, not the panel) and create a
*new* CNPG cluster from the backup, leaving the live database intact until you
deliberately cut over. The Disaster Recovery page gives you the exact command.

### When WAL archiving fails

The platform checks archiving every 5 minutes and tells you through notifications:

- **Database WAL archiving failing** once uploads have been failing for 10 minutes. A failover
  often fails the new primary's first upload, and the retry succeeds seconds later; that never
  alerts. If `pg_wal` already fills half the data volume, the alert goes out at once.
- **Database WAL archiving working again** when archiving recovers after that alert, with how
  long it failed. It is only sent for a failure that alerted.
- **Database WAL archiving auto-disabled** if archiving keeps failing and `pg_wal` reaches 75% of
  the volume. The platform switches archiving off so the database cannot fill its disk. Fix the
  backup target, then switch archiving back on with
  `POST /api/v1/admin/wal-archive-health/reset-breaker` (super_admin).

### What you configure

**Backups → System → Targets, Schedules & Retention** holds everything for the
platform database, as one switch and three settings:

| Setting | What it does |
|---|---|
| **Offsite backups on / off** | Turns the whole thing on: full copies *and* the write-ahead log. They cannot be separated — a full copy is only restorable together with the log written while it ran. |
| **Base backup cadence** | How often a full copy is taken. |
| **Archive timeout** | How often the write-ahead log is shipped. This is your recovery-point target: lose the server and you lose at most this much work. Choose from **every 5 minutes**, **15 minutes** or **hourly**; new installs default to hourly. |
| **Retention** | How long copies *and* log are kept. Keep it at least twice the cadence, or the last full copy is deleted before the next one is taken and there is nothing left to restore onto — the panel warns you if you go below that. |

Below the settings the same card reports what the archive actually holds: the
window you can restore to, when the last and next base backups run, when the log
was last shipped and how often that succeeds, and how much storage the copies and
the log use at the target. The interval it reports is the one Postgres is
actually running, not the one last saved here — they differ if the cluster was
configured at install or by hand.

!!! warning "Shorter is not better — a log segment is a fixed 16 MB file"
    The log ships in fixed 16 MB segments whichever interval you pick, so the
    volume shipped is set by the *interval*, not by how much was written. The
    platform database produces roughly 10 MB of log an hour, which at every 5
    minutes measured as **194 MB/h of segments to carry 10 MB of change** on a
    production cluster — about 5% of each segment real, the rest padding. It is
    not free padding either: Postgres reuses segment files in place, so hourly
    volume snapshots each pin another copy, and six of them held 1.8 GiB behind
    a 124 MB database.

    Pick the interval from how much work you can afford to lose, not from the
    smallest number offered. Sub-5-minute intervals are no longer offered for
    that reason; a cluster still set to one keeps it, marked *no longer
    recommended*, until you change it. A busy database whose segments genuinely
    fill can go shorter — there the padding, and the amplification with it,
    disappears on its own.

### Timing the other system backups

The platform database comes first on this tab, above the rest — it is the one
backup the platform cannot be rebuilt without, and the others are of limited
use without it. Below it, a card for each of the other things the platform
backs up at the system level, so their timing is visible and changeable in one
place:

| Schedule | What it controls |
|---|---|
| **etcd snapshot upload** | How often the cluster-database snapshots k3s writes to disk are shipped to your backup target. k3s writes them every 12 hours; this setting is how often they are collected and sent. |
| **Secrets bundle** | How often the encrypted copy of your cluster secrets is taken — the bundle you need to rebuild this platform elsewhere. |
| **Cluster state dump** | How often the inventory of Kubernetes objects is captured. |

Longhorn's recurring snapshots are **not** listed here. Their cadence is
compiled into the cluster manifest, which the platform neither owns nor has
permission to change, so a card for them could only display a number and refuse
every edit. The live value belongs with the rest of the Longhorn snapshot state
rather than among schedules you can actually set.

Each card also has an on/off switch. Turning a schedule off stops that backup
until you turn it back on — the platform will not quietly keep running it.

!!! info "Two kinds of retention, and which card has which"
    The database keeps a **window**: its **Retention** setting is a number of
    days, and that is what your recovery range means — "restore to any moment
    in the last N days".

    The other three keep a number of **copies**. Each card has a
    **Retention (keep last N)** field and no days field, because there is no
    time window behind those jobs to set. They start at the numbers their jobs
    have always used — the newest **24** etcd snapshots, **30** secrets bundles
    and **14** cluster state dumps — and each can be changed here.

    They are deliberately not one setting. The values differ, and so do the
    kinds of limit; one platform-wide number would also land very differently
    on each job, because their cadences differ. etcd uploads hourly, so
    "30 days" there is 720 snapshots, where the same number on the daily jobs
    is thirty copies.

!!! warning "Lowering a count deletes copies"
    Each job applies its retention the next time it runs, so reducing a count
    removes the copies it brings you below. Raising one does not bring anything
    back.

    Zero is refused — by the panel, and again by the jobs themselves, which
    keep everything rather than delete everything if they are ever handed a
    value they cannot read.

!!! info "Times are on the platform's clock"
    A schedule you enter here is read in the platform time zone (**Platform
    Settings → General**), the same clock tenant cron jobs use. The platform
    records that zone on the jobs themselves, so changing the server's time
    zone later cannot silently move your backups.

The platform database is **not** in that list: its cadence, retention and
archive timeout are set together on its own card (above), where the panel can
warn you if retention is too short for the cadence you picked — one place to
set it, not two.

!!! note "If you have never turned offsite backups on"
    Until you do, the database is backed up nightly at **03:00 UTC** using the
    platform default. Once you set a cadence on that card it is used instead,
    and it stays set.

!!! note "Changing a time takes effect immediately"
    Two of these — the secrets bundle and the cluster-state dump — normally run
    on a timing the cluster manifest sets. As soon as you choose a different
    time, the platform takes over running them itself so that your choice is
    what actually happens. Set them back to the original time and they go back
    to running the standard way. Either way you should see the change reflected
    within a minute or two; nothing needs to be redeployed.

!!! warning "A schedule you cannot enable yet"
    These backups all upload to whatever the **system** backup class is bound
    to. Until you have bound a target, the panel refuses to enable them and
    tells you why — a schedule with nowhere to upload would only produce
    failures.

The storage figure is measured by listing everything at the target, which takes
minutes on a large archive, so it is measured **in the background** and shown
with its age — *"8.85 GiB · measured 20 minutes ago"*. It refreshes on its own;
nothing on the page waits for it. A figure ending in *"or more"* means the count
was cut short by its time budget and is a floor, not a total.

!!! danger "One missing log segment caps how far a restore can go"
    Recovery replays the write-ahead log **in order**. Postgres asks the archive
    for the next segment, and if it is not there, replay stops — it does not skip
    the hole and continue. So a single absent segment makes every later point in
    time unreachable, no matter how much log was kept afterwards, and a restore
    aimed past it fails partway through with *"recovery ended before configured
    recovery target was reached"*.

    The platform checks the chain while it measures the archive. If segments are
    missing you get a red notice naming how many and the **last point a restore
    can actually reach**, the restorable window on the card ends at that point
    rather than at *now*, and the restore wizard refuses to start a restore aimed
    past it.

    If the archive listing could not finish, the page says the chain **could not
    be checked** — that is not the same as saying it is intact, and the wizard
    warns rather than blocks, because refusing a restore on an unproven suspicion
    during an incident is its own failure.

Turning offsite backups **off** stops both. There is no way to keep base backups
while stopping the log, because such a backup could not be restored.

## The DR bundle and your age key

The whole-cluster recovery story rests on two things: an encrypted **bundle** of
everything that matters, and the **key** to decrypt it.

- **Bundle-everything semantics** — the secrets bundle captures the full Secret
  inventory across the cluster, age-encrypted to your operator recipient. The
  daily secrets-backup CronJob refreshes it and uploads it to your `system`
  target. The platform manages the CronJob's suspend state itself (it runs
  whenever a `system`-class backup target is bound — no separate enable
  step), so don't `kubectl patch` its `spec.suspend` by hand; the
  reconciler owns that field, and GitOps is configured to leave it alone.
- **The operator age key** — a keypair generated at first bootstrap. The public
  half lives on the cluster; the **private half is written once, at install, to
  `/var/lib/hosting-platform/operator-key/operator-private.key`** on the first
  server. Pull it off (`make secrets-fetch`), store it offline, and delete it
  from the host — it is the only thing that can decrypt your backups.

!!! danger "Keep the age key safe — and off the cluster"
    If you lose your `AGE-SECRET-KEY-1…` private key, **every bundle already
    exported becomes permanently unrecoverable**. If it leaks, anyone with your
    backups can read them. Store it in at least two places that are not the
    cluster:

    - a password manager (1Password / Bitwarden / Vaultwarden), and
    - an offline paper copy in a safe (recommended for production).

    Never paste it into chat, email, or a private repo. Never back it up
    alongside the encrypted backups it unlocks. Full guidance:
    [Operator Key Setup](https://github.com/insulahq/insula/blob/main/docs/operations/OPERATOR_KEY_SETUP.md).

**Lost the key?** Rotate to a new one so future backups are protected again:

```bash
insula operator-key status          # what do bundles currently encrypt to?
insula operator-key rotate          # mint a new keypair + update the cluster
```

`rotate` preserves any old key files on the host (`*.old-<stamp>`), updates the
cluster recipient, and immediately triggers a fresh bundle export so the newest
off-site bundle is readable with the new key. Bundles exported **before** the
rotation stay encrypted to the old key — rotation cannot retroactively rescue
them, which is exactly why the key belongs in two offline places.

Check which recipient is currently active:

```bash
kubectl get configmap platform-operator-recipient -n platform \
  -o jsonpath='{.data.recipient}'
```

## The secrets lifecycle (bootstrap bundle)

Bootstrap also writes a Tier-1 secrets bundle to the first server. Pull it off,
verify it, then delete it from the host:

```bash
make secrets-fetch HOST=root@<server>     # pull *.tar.age + the age key
make secrets-restore BUNDLE=<bundle.tar.age> KEY=<age.key>   # restore later
```

Lost the admin password? Reset it on the server in under a second:

```bash
scripts/admin-password-reset.sh --email <addr> --random
```

The generated password is printed once and cannot be recovered — save it before
you close the terminal. The reset also removes the `platform-admin-seed` Secret,
which held the *previous* password: leaving it in place would keep shipping a
credential that no longer works in the secrets bundle, which is misleading
exactly when you need it during an incident. (Changing the password from the
panel has always done the same.) If you see a warning that the Secret could not
be removed, delete it by hand — it is stale from that point on.

The full three-tier model (bootstrap-time / runtime / operator-rotated secrets)
and the daily CronJob that keeps the bundle current are in
[Secrets Lifecycle](https://github.com/insulahq/insula/blob/main/docs/operations/SECRETS_LIFECYCLE.md).

## Cold restore — getting a cluster back

When a cluster is gone, you rebuild on a fresh VM and restore from backups. The
high-level sequence:

1. **Bootstrap a fresh k3s VM** with the *same* operator age recipient so the
   existing backups stay decryptable.
2. **Restore the secrets bundle**, then **Postgres** from the `system` target,
   then **mail** from the `mail` target.
3. **Verify** with the smoke test.

The **Backups → Disaster Recovery → Restore Instructions** tab renders the exact
copy-paste commands for *your* cluster, with placeholders highlighted — secrets
restore, Postgres-from-shim, mail-from-shim, and the verification step.

### `insula dr verify` / `dr restore`

`platform-ops` can inspect and restore a DR bundle directly from a node — useful
when the cluster (and the panel) is down:

```bash
insula dr verify     # decrypt + read the bundle manifest (read-only)
insula dr restore    # restore from a DR bundle (partial rows | full)
```

`dr verify` is read-only and works even with the cluster down — it confirms the
bundle decrypts with the key you have *before* you touch anything destructive.
The full, scripted cold-restore (etcd → Postgres → secrets → Longhorn → smoke
test) is in the
[Disaster Recovery runbook](https://github.com/insulahq/insula/blob/main/docs/operations/DISASTER_RECOVERY.md).

## Before a batch recover: check what you cannot recover

**Backups → Disaster Recovery → Recover all** has a **Preview** that lists the
tenants it would restore. Read the second list too.

Preview now answers two questions rather than one:

- **What will be restored** — each tenant with the bundle chosen for it, **how
  old that bundle is**, and which components it contains. A bundle older than a
  week is highlighted; an empty component list means the bundle exists but holds
  nothing worth restoring.
- **What cannot be restored** — tenants with no completed bundle, shown in an
  amber panel with the status of their newest attempt. *"partial, 2 days ago"*
  and *"never backed up"* are very different situations and need different
  responses.

!!! warning "An empty target list is not automatically good news"
    Preview used to report *"No lost tenants to recover"* in green whenever the
    restore list was empty — including when the list was empty **because** no
    tenant had a usable bundle. The screen was most reassuring in exactly the
    situation that most needed attention. It now says so plainly, and the
    run's progress window repeats the unrecoverable list, where *"recovered 9
    of 9"* can be perfectly true and still not the whole answer.

If a tenant appears in the unrecoverable list, recovering it is not a matter of
retrying: there is no completed bundle to restore from. Fix the backup first
(**Backups → Targets**, then take a fresh bundle), or accept the data loss
knowingly.

### The encryption-key check

Preview also reports whether **this cluster can decrypt its own stored
credentials**, and a batch recover refuses to start when it cannot.

The situation it catches is the ordinary one after a cluster loss: you restore
the platform database from the old cluster, so every encrypted column in it —
backup-target credentials, registry pull tokens, provider secrets — is ciphertext
under the *old* cluster's encryption key. If the rebuilt cluster was bootstrapped
with a fresh key instead of the old one, none of it can be read.

Nothing about that is loud on its own. Each tenant recover provisions a
namespace, volume and quota *before* it reaches anything that needs a cleartext
secret, so without the check you would work through fifty tenants, provision
fifty namespaces, and meet the same failure fifty times.

The panel reports one of three things:

- **Encryption key verified** — the credentials stored here decrypt. Note what
  this does *not* claim: secrets carried inside a bundle from another cluster are
  encrypted with *that* cluster's key, and are reported after the restore if they
  turn out to be unreadable.
- **Encryption key not verified** — there was nothing to test against. Normal on
  a fresh cluster whose database was not restored. It is not a pass, and it is
  not a failure; a key mismatch, if there is one, will surface per tenant.
- **Cannot decrypt N of M stored credentials** — the recover is blocked, the
  failing credentials are listed by name, and the fix is to re-bootstrap this
  cluster with the source cluster's key from its age-encrypted secrets bundle
  (`make secrets-fetch HOST=…`, then `make secrets-restore BUNDLE=… KEY=…`).

You can tick **Recover anyway** to proceed regardless — reasonable if you intend
to re-enter every listed credential by hand. Until you do, private-image
workloads will not be able to pull.

## Moving tenants between clusters

Tenant backups are cluster-agnostic, which makes cluster-to-cluster moves a
read-only operation on the source: on the **destination** cluster, open
**Backups → Disaster Recovery → Migrate Tenants**, point it (read-only) at the
source cluster's tenant backup target, scan, and import a single tenant or all
of them. Each import rebuilds the tenant from its latest bundle — namespace,
sites, databases, mail — with its exact resource limits pinned, regardless of
how the destination's plans are defined. Cutover is then just DNS: repoint the
tenant's records at the new cluster and decommission at your leisure.

The preview also checks the **encryption key**. Every tenant's backup is
encrypted with a key derived from the source cluster's `PLATFORM_ENCRYPTION_KEY`,
so the destination can only read it if it was bootstrapped with the same key
(from the source's secrets bundle). If it does not match, the preview names the
affected tenants and the import refuses to start, before it has created anything.
Leave those tenants out, or set up a new destination cluster with the source's
key. Never replace the key of a cluster already in use: its own backups and
stored credentials would become unreadable.

This is also the escape hatch for evacuating a failing cluster and the
mechanism for splitting tenants across regions.

## Drills — practise before you need it

A restore script you have never run is a script you cannot trust. The
**Disaster Recovery → DR Drill** section tracks drills; schedule them:

- **Staging: quarterly.** Provision a throwaway VM, restore from real staging
  backups, smoke-test, destroy.
- **Production: annually.** Same flow on a throwaway VM. Record date, operator,
  wall-clock recovery time, and any bugs found.

!!! tip "The decrypt smoke-test is your safety gate"
    The restore script pulls the newest secrets bundle and tries to decrypt it
    with your key **before** doing anything destructive. If the key doesn't
    match, it stops there. Always let that gate run.

??? info "Under the hood"
    Postgres backups use the CNPG barman-cloud plugin writing through the
    rclone-shim (`s3://system/postgres`), with daily base backups and continuous
    WAL archiving; the reconciler toggles `isWALArchiver` on only when the
    `system` class is bound, to avoid filling `pg_wal/` when unassigned. etcd
    snapshots upload hourly via the shim with a sha256 sidecar. The secrets
    bundle is encrypted to the `platform-operator-recipient` ConfigMap value.
    `dr restore` wraps the same restore engine the script uses, never throwing
    raw errors and scrubbing credentials from JSON output.

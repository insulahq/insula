---
verified: 2026.7.2
---

# Monitoring & health

Insula's monitoring is deliberately built-in and lightweight. There is no
metrics jungle to operate — the platform watches the things that matter and tells
you, through the panel and notifications, when one of them goes wrong.

!!! warning "There is no bundled Prometheus / Grafana / Loki"
    Insula does **not** ship a Prometheus/Grafana/Loki/Alertmanager stack. The
    observability you get out of the box is the **Monitoring** page, the
    **node-health** and **cluster-health** checks, **backup health**, and the
    **notifications** system. If you want full metrics dashboards or central log
    aggregation, run your own external stack and point it at the cluster — Insula
    doesn't block it, it just doesn't bundle it.

## The Monitoring page

**Monitoring** opens on the **Traffic** tab. It has these tabs:

| Tab | What it shows |
|---|---|
| **Traffic** | What moved over the wire — the default view; see [Traffic](#traffic) below |
| **SLOs** | Service-level indicators and the rule table |
| **Mail** | Mail-flow health |
| **Active Alerts** | Current platform alerts |
| **Alert History** | Past alerts |
| **Health** | Real platform-health checks (not placeholders) |
| **Node Health** | Per-node severity, readiness, pressures, CSI drivers, evictions/h, disk % |
| **Storage Usage** | Storage consumption |
| **Pods** | Pod-level view |

**Traffic is the landing tab.** Whether something is *wrong* already reaches
you without opening this page — alerts notify, and the summary cards at the
top of every tab carry Platform Status and Active Alerts. What traffic costs
and where it went does not announce itself, so that is what the page opens
on. SLOs and Active Alerts are one click away.
Every tab has its own address — `/monitoring/active-alerts`,
`/monitoring/slos` — so you can bookmark or share the exact view. Older links
of the form `/monitoring?tab=active-alerts` still open the right tab, and a tab
name that does not exist opens the page on its default tab instead of an error.

The top summary cards (Platform Status, Active Alerts, Pod Usage) are quick
read-outs; the **Health** tab carries the real checks.

### The SLO rules table

Below the SLI cards, the rules table lists every evaluated rule. **State** is the
first column, shown as a coloured pill — red *firing*, green *ok*, grey
*disabled* — so the leftmost column tells you what is wrong at a glance.

Every column sorts; click a header to toggle direction. The default is
**Evaluated, newest first**, so the freshest signal is on top. Two columns sort
by meaning rather than alphabetically:

- **State** orders *firing → ok → disabled*, so one click puts the worst first.
- **Evaluated** keeps rules that have never been evaluated at the bottom rather
  than treating "no timestamp" as the newest value.

### Which object is affected

Alerts are tracked **per affected object**, not per rule. The **Active Alerts**
tab has an **Affected** column, and the same identifier appears in the
notification you receive:

| Rule | Affected reads |
|---|---|
| Certificate not Ready / expiring | `certificate=<name> namespace=<namespace>` |
| Node CPU / memory, Longhorn headroom | `node=<node>` |
| Scrape target down, CNPG down | `target=<instance> job=<job>` |
| Mail certificate | `host=<hostname>` |
| SYSTEM container OOM-killed | `namespace=… pod=… container=…` |

Two broken certificates are two alerts, and each resolves on its own — fixing
one does not clear the other. Rules with no narrower subject (whole-ingress
error ratio, platform-surface latency, "is monitoring reachable") show
**platform-wide**.

### "Platform surfaces — slow requests"

This warning means **more than 5% of requests to the platform's own surfaces —
admin panel, tenant panel, webmail, Stalwart admin — took longer than 1.2
seconds, and at least ten of them did**, for fifteen minutes. The usual cause is
the management API waiting on the database, so check the API pods and the
platform database before the panels themselves.

It deliberately **excludes tenant websites**. A slow tenant application is that
tenant's problem and appears on their own health page; it is not a platform
breach, and mixing the two produced warnings no one could act on.

It also **excludes file transfers and long-lived connections**: file-manager
uploads and large downloads, webmail attachment uploads and downloads, webmail's
live-update connection, and private workers' tunnel connections. These requests
last as long as the transfer or the connection does. The live-update and tunnel
connections stay open for minutes or longer on purpose. Counted, they set off this warning while
everything else was answering quickly.

It also deliberately reports a *share of requests* rather than a percentile.
Percentiles need a reasonable number of requests to mean anything, and the
platform's own surfaces are quiet — a median of six requests every thirty
minutes. At that volume a "95th percentile" is just the second-slowest request,
and one slow page load would page you.

!!! note "Replaces the old 'Ingress p95 latency' warning"
    That rule measured every site the cluster serves against a 0.5 second
    target, with no minimum number of requests, and warned constantly without
    ever indicating a real problem. If you had set a custom threshold on it,
    that override was **removed rather than carried over**: the old number meant
    seconds and the new one means a percentage, so reusing it would have been
    misread. Set a new threshold if you want one.

!!! note "SOA and certificate alerts you cannot action"
    A `cert-not-ready` alert naming a domain that is still **unverified** is
    expected while DNS is being set up — the platform does not order a
    certificate until the domain verifies. See
    [Domains and DNS](../admin/domains-and-dns.md#ssltls-tab).

## Traffic

**Monitoring → Traffic** answers "what moved over the wire, for whom, and
when". Pick a time range, a breakdown, and a metric.

The **time range** control is one button showing the current range. Opening it
gives presets (last hour, 6 hours, 24 hours, 7 days, 30 days, 90 days and 12
months), two months of calendar, a time of day for each end, and the
resulting duration — so you can see what you are about to ask for before you
ask for it. A range starting more than 30 days back is marked **daily
rollup**, and one starting more than a year back **monthly rollup**, both
beside the duration and on the closed button, because past that only the
rollups survive (see [Retention](#retention)). The longest range the API
accepts is **five years**.

| Break down by | Shows |
|---|---|
| **Cluster** | The whole cluster: internet traffic, traffic between the nodes, all tenants, backups |
| **Node** | One line per node, or a single node's own NIC |
| **Tenant** | One line per tenant, or one tenant in both directions |
| **Pod** | Every pod, or one tenant's pods once a tenant is chosen |
| **Ingress route** | One line per route |

Metrics are **Traffic** (bytes), **Requests**, and **Avg latency**. Requests
and latency are not offered for pods: Traefik counts per backend *service* and
cannot know which pod replied. Asking for them anyway returns an error saying
so rather than a flat zero line.

### What a route is named

A route row is named for its **domain and the tenant that owns it**. Where
that is not knowable it is named for the tenant and the ingress object
instead, never for a guessed domain.

The limit is in the measurement, not the naming. Traefik counts per backend
*service* and its counters carry no host: a tenant gets one ingress object
holding all of its routes, and Traefik mints one service per route inside
it, told apart by a hash of the match rule that cannot be turned back into a
hostname. So a service maps to a domain exactly when the tenant serves one
host — then every service of theirs serves it. Tenants with several hosts
keep object naming. Rows that cannot be told apart at all are numbered.

### Cluster traffic: each byte once

Adding up every node's network card counts every byte that travels **between
two nodes twice** — it leaves one card and enters the other. On a single node
that does not matter; on an HA cluster the nodes talk to each other constantly
(the Kubernetes API, etcd, the pod network), and that traffic can be most of
what the cards carry. The cluster view therefore splits the traffic by where
it went, using per-node counters kept by the firewall reconciler:

| Heading | Rows | Adds up? |
|---|---|---|
| **At the wire — internet and between nodes, each byte once** | `Internet · outbound`, `Internet · inbound`, `Node-to-node` | Yes — these three are the total |
| **Between nodes — by what it was** | `Kubernetes API`, `etcd`, `kubelet`, `pod network (tunnel)`, `other` | They add up to `Node-to-node` |
| **Part of the internet traffic, seen another way** | `All tenants` (in/out, through the ingress), `Backups` (in/out, off-site) | No — already inside the internet rows |
| **Every node's network card added up** | `All NICs` (in/out) | No — between-node bytes count twice here |

The summary tiles (Total, Peak, Average) read the first group, so **Total is
the real total**. The per-class node-to-node rows and the NIC sum start hidden
on the chart; they are listed in the table, and clicking one draws it.

`All tenants` is what the ingress served on the tenants' behalf — the same
measurement as the **Tenant** breakdown. `Backups` is what the backup relay
sent to and fetched from the off-site storage: uploads, and the reads a
restore, a download or a retention prune makes.

The split exists from the moment the per-node counters were first collected.
Before that, those rows are gaps and only `All NICs` reaches back.

Node traffic (**Node** breakdown) is still each node's own network card.
Tenant and pod traffic are measured at the tenant's ingress and the pod's own
interface; they do not add up to the node figures and are not meant to.

Nothing here is tied to an interface called `eth0`. A node whose NIC is
`ens3`, `enp1s0`, `eno1`, `bond0` or a bridge is measured exactly the same
way.

### Reading the chart

- **Hover the plot** for an exact reading. The card is pinned to the top-left
  and appears only while the pointer is over it.
- **Orange markers** flag spikes; click one to zoom to it.
- **Click a row** in the summary table to hide that series. It stays listed,
  dimmed, so you can put it back — and the summary tiles above the chart
  recalculate from what is left, so they always describe the chart you are
  looking at.
- **The trend column** in the summary table sparks each row's own shape, so a
  row that is flat and a row that spiked are distinguishable without hiding
  the others.
- **A gap is a gap.** An unmeasured interval breaks the line instead of
  dropping to zero — a scrape that did not happen is not an hour of silence.
- Times are shown in **your own timezone**.

### Backups

Backup traffic is **always shown** on the cluster view, as `Backups ·
outbound` and `Backups · inbound`: the bytes the backup relay exchanged with
the off-site storage. It covers every kind of backup — tenant bundles (files
and mailboxes), the mail server's snapshots, database backups and WAL
archiving, cluster state and secrets — because all of them leave the cluster
through that relay. Inbound backup traffic is reads: a restore, a bundle
download, or a retention prune repacking old data.

This egress is **not billed to the tenant** — see
[Tenant backups](tenant-backups.md). The tenant's own Monitoring page does not
draw it, because it would contradict the allowance shown above the chart.

### Retention

Detailed metrics are kept for **30 days** in the metrics store, which is not
backed up. Every view's history is also kept in the platform database and is
backed up with the rest of it, so it outlives losing the metrics store:

| Age | Kept as | Drawn |
|---|---|---|
| Up to 30 days | One value per hour | At full detail, from the metrics store |
| 30 days to a year | One value per UTC day | **Daily rollup**: one point per day |
| A year to five years | One value per UTC month | **Monthly rollup**: one point per month |

A collector writes each view's figures every hour: the cluster rows, every
node, route and tenant pod in both directions, and requests and latency for
the cluster, nodes, tenants and routes. Latency is kept weighted by the
requests behind it, so a day's (or a month's) average follows the busy hours
rather than counting a quiet hour the same as a busy one. After an upgrade it
fills in the 30 days the metrics store still holds, two days per pass every
ten minutes, so the backfill takes a few hours; the first day it reaches is a
partial one, and history older than that was never kept and stays empty.

A tenant's traffic in the **Tenant** breakdown is drawn from the bandwidth
meter's billed egress, which has been kept since before the collector existed.
It is outbound only, without the platform's own backups, so it matches the
allowance on the tenant's page.

A rolled-up range marks a day (or month) nobody measured as a gap, and one
that was measured but moved nothing as zero. Each view is measured on its
own: if one view cannot be read for an hour, that view has a gap there and
the others are kept. A backup split outside the cluster
view is not rolled up: asked for further back, it is served short and says so.

## Mail

**Monitoring → Mail** opens with the mail server's live health checks — the
same banner that heads every Email page — and then the mail flow:

| Table | What it shows |
|---|---|
| **Sending domains (7d)** | Every domain that sent in the last 7 days, busiest first: its tenant, mail sent in the last 24 hours and 7 days, and how much the sending limits deferred or rejected |
| **Outbound queue** | Messages waiting to be delivered; a `+` after the count means there are more than the table lists |
| **DMARC**, **Abuse reports**, **Inbound TLS reports** | The reports described under [Report ingestion](../admin/email.md#report-ingestion) |

Every table on the tab has a search box, sortable columns and 20 / 50 / 100 /
All rows per page. A tenant sees the same sending figures for its own domains
on its **Email → Statistics** tab.

Mail notifications open this tab: mail health (the delivery and
deliverability checks among them), a mail IP on a blocklist, sending abuse,
received abuse reports, and a deliverability check that could not be made. The
mailbox-quota notice links to it too, and so does the dashboard's **Mail** tile.

## Dead pod records

The **Pods** tab lists every pod on the cluster, including ones that have already
finished. A completed or failed pod is kept as a *record* — its name, the node it
ran on, why it stopped — after the workload itself is gone. That is deliberate:
it is what you read when you want to know what happened.

What surprises people is that Kubernetes never clears them. It only collects
terminal pods once there are more than 12,500 of them, which on a cluster this
size is never, so they accumulate.

The records a node restart leaves are the exception: the platform deletes them
itself.

- A pod the restarting node rejected before it started is deleted within
  5 minutes.
- A pod the shutdown stopped is kept for 30 minutes, so you can look at it after
  the restart, and then deleted.

It deletes only pods whose controller has already replaced them, in tenant
namespaces too. It never deletes a job's pod, a pod nothing owns, or a database
instance. The dashboard's **Orphaned pods** tile leaves out records that are
about to go this way, and opens this tab on the **Failed** filter.

They are cheap, but not free:

- They use **no** CPU, memory, or scheduling capacity, and they do not count
  against a tenant's quota. Nothing is starved by leaving them.
- They **do** hold their container logs on the node until the record itself is
  deleted. On one production cluster, 43 records from a single reboot were
  holding about 100 MB.

Two controls sit above the pod list:

- **Prune Dead Pods** removes every completed and failed record now.
- **Auto-prune after N days** removes them once they reach that age, checked a
  few times a day. The default is 30 days, which keeps a month of history for
  post-mortems. Set it to `0` to switch automatic pruning off and keep records
  until you clear them yourself.

Pruning never touches a running or pending pod, and it deliberately leaves alone
any record belonging to a job that has not finished — a job counts its successful
pods, so deleting one would make it repeat the work. When that happens the result
message says so.

!!! note "Not the same as the node-level clean-up"
    The **Clean stale pod records on this node** action on the Node Health tab is
    a narrower, node-scoped tool: it only removes *failed* and *evicted* pods, and
    it refuses tenant and database pods entirely. Records left by a normal
    shutdown are *completed*, not failed, and most of them live in tenant
    namespaces — so that action will not clear them. The platform deletes them
    after 30 minutes; use the Pods tab to clear them sooner.

## Workloads that stop running

A tenant's applications can be completely unreachable while every component
around them reports healthy. The namespace exists, the storage volume is `Bound`
and `attached`, the node is `Ready`, nothing has been OOM-killed, no volume is
full — and the tenant's site serves nothing. Namespace integrity only audits
whether the objects are *present*, so it finds nothing to say.

The platform therefore watches the one thing that answers the question directly:
**does each workload have the replicas its own spec asks for?** A reconciler
sweeps every tenant every five minutes and compares them.

### The grace window

A workload short of its replicas opens an *episode*, but nothing acts on it for
**eight minutes**. A rolling update, a cold image pull and a storage volume
re-attaching all look exactly like "down" for a few seconds, and none of them is
a fault. Only an outage that outlives the window is treated as one — which is
also why the dashboard card stays absent during routine churn.

A **rollout** holds the check back while Kubernetes reports it progressing: a
new version, a configuration change or a resize replaces the pods, and an app
that migrates its data on start (a Moodle or Nextcloud upgrade) can take many
minutes to pass its readiness check. That applies only while the new pod may
simply still be starting — it is not ready, or nothing says why. A volume that
will not mount, a node that is down, a quota refusal, a crash or an image that
cannot be pulled is judged during a rollout as at any other time. The hold ends
when the rollout completes, stalls past its progress deadline (ten minutes by
default), or after 30 minutes at most; an outage already open when the rollout
started then gets a full window from the end of the hold.

A workload that goes down again within an hour of recovering continues its
earlier episode — a flapping workload keeps climbing the attempt budget and the
alert ladder — but only when it is the same pods. When every pod of the workload
was created after the episode cleared (it was upgraded, restarted or resized
since), the new outage gets its own window; the attempt budget still carries
over.

One case does not get the full window. When Longhorn has just salvaged the
tenant's volume (a **Tenant storage failover**, within the last 30 minutes) and
the volume then will not attach or mount, the window is **three minutes**. A
salvage shuts the filesystem down, and a staging directory left stale by that is
something the kubelet retries for ever; waiting longer changes nothing. A
workload that is merely slow to return after the salvage — a database running
crash recovery — keeps the eight minutes, because re-staging its volume would
only restart the wait. The check itself runs every minute.

### Automatic recovery, and what it will not attempt

Past the window the platform tries to fix it before telling you. The action is a
controlled re-stage of the tenant's storage: scale every consumer of the volume
to zero, wait for it to detach fully, then scale back up and confirm the replicas
actually return. That clears the two faults it can clear — a stuck mount whose
staging directory the kubelet retries forever without ever repairing, and a
volume wedged mid-attach — and it lets a still-terminating pod release the memory
it is holding against the namespace quota, which is a common reason a restore
cannot fit yet.

It is bounded: at most three attempts, backing off 10 minutes, 40 minutes, then
160 minutes.

A tenant pinned to a node that is **down** is not touched at all: its workloads
come back when the node does, and scaling them down and up against a node that
is not there only leaves the tenant marked failed. That cause is reported as
*the node it is pinned to is down*, never as the quota refusals a shutting-down
node produces in its first seconds.

It is also **gated on the cause**, because the tenant's volume is single-writer:
re-staging it means briefly taking down the workloads in that namespace that are
still healthy. That price is worth paying to clear a stuck mount. It buys nothing
for a container image that cannot be pulled, a container crash-looping on
startup, or a pod no node can schedule — each of those comes back in exactly the
same state. Neither does it for a pod that **runs but is not ready** — its volume
is mounted and its container started, so the app itself is not answering (a long
migration, a configuration error, a database it cannot reach) — nor for a
container that exits with an error, even while it is briefly up between two
restarts. Those causes are reported to you immediately instead, with no
disruption attempted.

A recovery attempt is a real storage operation: it appears in the tenant's
operations list as `autoheal`, and it holds the tenant's storage lock while it
runs, so an operator resize or restore started at the same moment is refused with
a clear conflict rather than colliding with it on the same volume.

### When recovery fails

Only then are you alerted — `Tenant workloads down`, in the bell, by email and by
push. Alerting before the platform has tried teaches people to ignore the alert;
alerting without saying whether it tried sends them to look in the wrong place.
There is **one notification per tenant**, listing its workloads, the cause in
plain language, whether recovery ran (and the error from the last attempt), and
what to go and do about that specific cause. Tenants that are down because the
node they are pinned to is down are reported **together, once per node** — one
dead server does not send one alert per tenant.

When the workloads run again you get **`Tenant workloads running again`**,
grouped the same way, so every alert has its end.

If recovery gave up and left the tenant's storage state **failed**, the platform
resets it to idle by itself once every workload is running again — a failed
recovery that the node's return made moot would otherwise refuse every later
resize, restore, suspend or move. A failure left by an operation *you* started
(resize, restore, disk check) stays failed for you to read. Any tenant whose
storage state is failed shows on the dashboard as **Tenant storage operation
failed**; open the tenant, read the failed operation on its storage card (an
archived tenant shows it on its page), then use **Reset to idle**.

The tenant is told too, in their own panel, in terms they can use: their
application is not running, automatic restart did not succeed, and operators have
already been alerted — so they do not need to report it.

### Recovering a tenant parked at zero replicas

If a storage operation scales a tenant down and never brings it back, the
platform can restore it without guessing. When a workload is scaled to zero for
an operation, the replica count it had is recorded on the workload itself, next to
the marker saying it is being held. Recovery reads that back, so it restores the
right workload to the right number — it does not have to infer which past
operation was responsible, which is a guess that gets worse the longer ago it was.

If that record is missing — a workload parked by an older release — the platform
falls back to the replica snapshot stored on the tenant's operations, but only
after checking that the snapshot actually covers the workloads currently stranded.
A snapshot covering only some of them is refused rather than used to restore a
subset, because a partial restore leaves the tenant down while reporting success.
If nothing covers them, the holds are released so normal auto-start works again
and you are told what could not be recovered and why.

## Node health and recovery actions

The **Node Health** tab is the one to watch. A 5-minute reconciler tracks, per
node:

- **Pressure** — DiskPressure / MemoryPressure / PIDPressure → critical.
- **CSI drivers** — a node missing a baseline storage driver → critical (this is
  what silently broke tenant volumes in a past incident).
- **Evictions in the last hour** — ≥3/h warning, ≥10/h critical.
- **Mail ports out** — whether the node can open outbound TCP 25, 465 and 587. Every
  15 minutes the node opens a connection to public mail servers (nothing is sent). A
  blocked **465 or 587** → warning on any node: apps on it cannot send mail through a
  mail server, the platform's own included, and every send times out. A blocked **25**
  → warning only on a mail node (primary, secondary or tertiary in mail placement); on
  other nodes it is shown greyed, because only the mail server delivers on it. The
  hosting provider blocks these ports, not the node — ask it to unblock them. Hover a
  port for what each target answered. A node whose probe has not reported shows
  *not checked*.
- **Not Ready** → critical.

When a node is in trouble, you get **recovery actions** without leaving the
panel:

- **Clean stale pod records on this node** — bulk-deletes Failed/Evicted pods
  (refuses tenant + database pods; zero risk). It is **suggested automatically
  whenever the node actually has stale records**, which is the usual state after
  a reboot: a scheduled job that fires before its dependencies are up leaves a
  Failed pod behind, and a reboot produces neither the evictions nor the
  disk/memory pressure that used to be required for the action to be offered.
  Restart *counts* on healthy pods are not stale records — they are a history of
  the reboot and are neither clearable nor a problem.
- **Restart Longhorn CSI plugin on this node** — re-registers the storage driver
  when a baseline driver is missing.
- **Recycle a specific system pod** — deletes a pod with runaway storage so its
  controller reschedules it and the writable layer is reclaimed.

The same severity badge appears on the node's card under **Cluster → Nodes**
(see [Nodes & cluster](nodes-and-cluster.md)). Use **Reconcile now** to force a
fresh check instead of waiting out the 5-minute tick.

### Memory events

Below the node table, a **Memory events** card lists every memory incident of
the last 30 days — the node running out of memory, kubelet **pod evictions**,
and containers **OOM-killed** — with the node, the workload hit, and when.

Each row says only what is known. The platform reads the kernel's own
out-of-memory counters for every pod, so a killed container is labelled:

| Label | Meaning |
|---|---|
| **OOM at memory limit** | the kernel confirms the pod hit its own memory limit |
| **OOM (node out of memory)** | the node ran out of memory and the kernel picked this container — raising its limit will not help |
| **OOM-killed** | the kubelet reported an OOM kill; limit vs node could not be determined |
| **SIGKILL, cause unconfirmed** (grey) | the container was killed (exit 137) and there was no evidence either way |

A container that was killed for a reason the kernel shows was **not** memory
(it exited 137 on its own, a liveness probe, a rollout) does not appear at all.
Nor does the kill that ends an evicted pod: the kubelet stops an evicted pod's
containers itself, so the row is the eviction, with its cause. The kernel's
evidence for a pod that ended is kept for 2 hours (24 after an out-of-memory
kill), and kills are judged every 5 minutes; a kill not judged within those 2
hours is left out rather than shown as unconfirmed.
Evictions are labelled with what the kubelet ran short of — **memory**,
**disk** or **PID** pressure — or **storage limit** when a pod exceeded its own
ephemeral-storage limit (an eviction on a healthy node).

The platform is engineered so that under memory pressure **tenant workloads
are always sacrificed before system workloads** (priority tiers + kubelet
eviction headroom on every node), so the card doubles as a verdict: amber
tenant rows are the designed backpressure at work; a red **SYSTEM** row means a
platform component lost a fight it should never lose — investigate. Traefik,
the ingress on every node, and cert-manager run at the highest priority: the
kubelet never evicts them for node pressure, and starts them again on a node
that is still under pressure.

Admins get one notification per event, in the category that matches it:
**Tenant pods evicted** and **Node out of memory / SYSTEM pod evicted** for
evictions and node-level OOMs (grouped per node per hour), **Tenant workload
OOM-killed** and **Platform workload OOM-killed** once per container kill. Two
SLO rules back this at the metrics layer: **Kernel OOM killer fired** (warning)
and **SYSTEM container OOM-killed** (critical).

## Cluster health

The **Cluster → Nodes** page carries a compact cluster health bar: how many
nodes are Ready, CPU/memory pressure counts, cordoned/drained counts, and worker
subsystem (Calico / Longhorn CSI) issues. When everything is fine it collapses to
a single green "All systems healthy" chip; problems surface as red/amber chips.

## Backup health

Backup health is surfaced as a banner and table — last successful backup per
class/tenant, so a silently-failing backup doesn't hide. Pair this with the
checks in [System backups & DR](system-backups-dr.md) and
[Tenant backups](tenant-backups.md).

## Notifications

The notifications system is how the platform reaches *you* when something needs
attention. The model is **Sources × Providers**, managed on
**Platform Settings → Notifications**:

| Tab | What it configures |
|---|---|
| **Sources** | What triggers a notification — per-event (security, subscription, tenant lifecycle, backups, node health, node memory events, bandwidth, mail health…), with default channels and rate limits |
| **Providers** | The transports that deliver them (SMTP relays today — your own Stalwart, Postmark, Brevo, …) |
| **Templates** | Operator-editable Handlebars templates per source/channel/locale |
| **Delivery Log** | Per-channel delivery outcomes, for audit and triage |

Node-health transitions, backup failures, security-hardening drift, and tenant
lifecycle events all flow through here — as do the resource and mail alert
families:

- **Bandwidth** — tenants and admins are told at 80/90/100% of a tenant's
  monthly allowance; at 100% the tenant's sites soft-switch to a maintenance
  page ([details](../admin/plans-and-subscriptions.md#the-monthly-bandwidth-cap)).
- **Tenant resource saturation** — a tenant sitting at ~90%/100% of its CPU,
  memory, or storage allocation alerts the admins (time to upsell or resize
  before things break).
- **Node CPU** — sustained node-level CPU saturation fires warning/critical
  SLO alerts.
- **Node memory events** — SystemOOM / evictions / OOM-kills, see
  [Memory events](#memory-events) above.
- **Mail health** — outbound send-abuse saturation, mailbox quota, the mail IP
  appearing on a DNS blocklist, and certificate expiry all reach you as
  notifications, not just as panel banners
  ([mail operations](mail-operations.md)).
- **Tenant workloads down** — a tenant's applications have been unavailable past
  the grace window *and* automatic recovery could not bring them back (or the
  cause is one recovery cannot fix, such as the tenant's node being down). Sent
  by email and push — never only through the panel it may be reporting on — and
  to the in-app bell as well; the dashboard card shows it while it lasts.
  **Tenant workloads running again** follows when it is over. See
  [Workloads that stop running](#workloads-that-stop-running).

Each source can be enabled, disabled, and routed independently. Email is sent
asynchronously, so a slow relay never blocks the platform.

### Reading a notification

Open the **bell** in the top bar to see recent notifications. Each one is
**clickable** — selecting it marks it read and takes you straight to the page
where you act on it: an SLO alert opens **Monitoring**, a node alert opens
**Cluster → Nodes**, and a tenant-specific alert (OOM, resource saturation,
bandwidth, a failed custom deployment) opens **that tenant's** page rather than
the full list. Alert values are shown in the metric's own units — a percentage
(`3.87%`), a duration (`620ms`, `1.1d`), or a plain count — never a raw ratio.

### Unread-notification reminders

A notification that asks the platform admins to act, such as *Backups never
ran* or a certificate failing to renew, may go unread by **every admin for 48
hours**. It then comes back once, as **N notification(s) unread for over
48h**. Each line says what it was, which tenant it is about (if any), since
when it is unread, and what it said. Reading the original before the 48 hours
are up — or *Mark all as read* — means no reminder.

Tenants' notifications never come here. They reach the tenant, usually by
email, and are the tenant's to read. If you need to know about a tenant
condition, it has its own admin notification: send-limit saturation,
mailboxes near quota, subscriptions expiring.

Warnings about a window that is over long before 48 hours (outbound send-limit
saturation in the last hour) are not chased. Reminders about a tenant never go
to the shared push topic. The source is **Unacknowledged notifications
escalated** under **Sources**, where you can turn it off.

!!! tip "Wire up a Provider on day one"
    Configure at least one SMTP Provider and confirm a test notification arrives.
    Monitoring you never see is monitoring you don't have.

## External monitoring

Because Insula runs on k3s, an external monitoring stack can scrape and observe
it like any Kubernetes cluster — node and pod metrics, ingress, etc. That's an
operator choice and out of scope for the built-ins above. The target design (and
the open decision about adopting it) is documented in
[Monitoring & Observability](https://github.com/insulahq/insula/blob/main/docs/operations/MONITORING_OBSERVABILITY.md).

??? info "Under the hood"
    Node-health lives in `backend/src/modules/node-health/` and notifies admins
    on severity transitions (with a 24-hour re-notify on sustained
    warning/critical and a recovery notice). Bootstrap also writes host-side disk
    caps (no core dumps, journald capped at 2 GB, calico log rotation) so a stuck
    pod can't fill a node's disk — the failure mode behind the original
    node-health work. Details:
    [Node Health Monitoring](https://github.com/insulahq/insula/blob/main/docs/operations/NODE_HEALTH_MONITORING.md),
    [Notifications](https://github.com/insulahq/insula/blob/main/docs/features/NOTIFICATIONS.md).

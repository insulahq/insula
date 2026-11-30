---
verified: 2026.6.7
---

# Platform settings

The **Platform Settings** sidebar group is where you configure the
platform as a product — its identity, plans, limits, integrations,
notifications, and how it updates itself. You touch most of these once and
forget them. This chapter walks each page; some require `super_admin`.

| Page | What it configures |
|------|--------------------|
| **Updates** | Image-update strategy, version check, update now. |
| **Upgrades** | Guarded platform version upgrades (super_admin). |
| **Identity** | Platform name, panel URLs, support contacts. |
| **Hosting Plans** | Plans and resource limits. → [Plans & subscriptions](plans-and-subscriptions.md) |
| **Limits & Regional** | API rate limit, retention windows (snapshots, deleted-tenant backups, file-manager recycle bin), tenant disk limits, timezone, currency. |
| **DNS Providers** | DNS provider groups + servers. → [Domains & DNS](domains-and-dns.md) |
| **Integrations** | Embedded-service URLs (Longhorn, …). |
| **Tenant Lifecycle Hooks** | Lifecycle hook health + controls. |
| **Notifications** | Notification sources, providers, templates, log. |
| **Export / Import** | Configuration export/import (super_admin). |

## Updates

**Platform → Updates** shows the running version vs the latest available,
with an **Auto-Update** toggle and **Check for Updates** / **Update Now**
buttons, plus a **Deployed Images** modal (every component's image, tag,
ready-count). On environments where image updates are managed externally
(Flux Image Automation), the toggle and Update Now button are hidden and
you see a "managed by Flux" badge instead.

## Upgrades (super_admin)

**Platform → Upgrades** is the guarded path for moving the whole platform
to a new version. It shows the version spine (installed → available), runs
live **pre-flight gates** (pass / warn / fail), previews **host
migrations**, and gates **Apply** on pre-flight passing. After applying, a
**post-flight** panel tracks convergence to the new version, and there's a
**roll back the last upgrade** action.

!!! warning "Pre-flight failures block the upgrade"
    Apply stays disabled while any pre-flight gate is failing. Resolve the
    blocking checks first — they exist to stop an upgrade that would break
    the cluster. The operator runbook is in the
    [Operator guide](../operator/updates-and-releases.md).

One of the gates is **No storage operation in flight**. A storage operation
runs inside the management API, and an upgrade restarts every API replica. An
**archive**, a **resize**, a **restore**, a **filesystem check**, a **suspend**
or a **resume** in flight is only a warning: the new replicas pick it up again
a few minutes after the upgrade and carry it on from where it stood — but a
tenant the operation has stopped stays stopped until then, so it is kinder to
wait. A **move** of a tenant is not picked up. The gate names the tenant and
blocks the upgrade until the move has finished (on a production install;
elsewhere it is a warning).

## Identity — name, panel URLs, support

**Platform → Identity** sets the platform's public identity:

- **Platform name** — shown across both panels: the sidebar heading, the
  browser tab title, and the heading on the admin and tenant **sign-in
  pages**. Setting it is all that is needed to rebrand what users see; there
  is no separate per-page label. Changes appear on the next page load.
- **Admin Panel URL** and **Tenant Panel URL** — the canonical URLs. The
  Tenant Panel URL is what **Login as Tenant** uses; if it's blank,
  impersonation can't open the tenant panel.
- **Support email** and **support URL**.

A URL-health indicator flags any of these that aren't reachable. Saving
sends a partial update, so it won't disturb Limits or other settings.

## Limits & Regional

**Platform → Limits & Regional** sets the **API rate limit**, the default
**timezone**, and the **currency** (which is what plan prices are
displayed in everywhere else), the [tenant disk limits](#tenant-disk-limits),
plus three retention windows:

| Setting | What it controls |
|---|---|
| **Snapshot Retention** | How long on-server tenant volume snapshots are kept, in days or hours (1 hour to 30 days; 30 days on a new install). A change applies to snapshots taken after it. A snapshot holds every block the tenant changes after it was taken, outside their disk limit, so a longer window uses more server disk. |
| **Deleted-Tenant Backup Retention** | Grace window before a deleted tenant's off-site bundles are reaped (1–3650 days). |
| **File Manager Recycle Bin** | How long a tenant's deleted files are recoverable (1–365 days, default 14). |

### Timezone and currency

Both pickers are searchable and complete.

**Timezone** is the platform's clock. It is the default for new tenants, and it
is the clock a tenant's [scheduled task](../tenant/cron-jobs.md) is read on
unless that task pins a zone of its own — so changing it here moves every task
that was following it, and leaves pinned ones alone.

**Currency** is the ISO 4217 code every monetary amount is shown in, in both
panels. Search by code or by name: typing `rand` finds ZAR. The list is every
active ISO 4217 code, not a shortlist — if you bill in MXN, KES, PLN or VED,
pick it here and prices display in it everywhere. Codes ISO has since retired
stay selectable too, so a platform that set one years ago can still see and
keep its own currency.

### Tenant disk limits

Every tenant application gets a limit on what it may write to **its own
container filesystem on the server** — temporary files, caches and logs that
land outside the tenant's storage. That filesystem lives on the server's disk,
shared with every other tenant and with the platform itself; without a limit
one application could fill it for everyone.

| Setting | Default | Applies to |
|---|---|---|
| **Tenant App Disk Limit** | 2048 MiB | Every tenant container that is not a database — catalog apps and bring-your-own containers alike. |
| **Tenant Database Disk Limit** | 8192 MiB | Database components (MariaDB, PostgreSQL, …), which spill sorts and temporary tables that do not fit in memory to disk. |

What happens at the limit: the server restarts that application on a clean
filesystem. The tenant's files and databases **on their storage are not
touched** — the limit covers only what the application wrote to its own
container. The tenant receives a notification (*Application restarted: local
disk limit*) naming the application, and you see the same event under
**Node health → memory events** as *pod ephemeral-storage limit exceeded*.

A changed value reaches each application **the next time it is deployed**
(any redeploy, edit, upgrade or restore) — saving it never restarts running
workloads. Raise it only for a workload that genuinely needs the space; an
application that keeps reaching it is usually writing data that belongs on
the tenant's storage. Allowed range: 256–65536 MiB.

What it does not cover (by design, see the operations runbook
`docs/operations/TENANT_DISK_LIMITS.md`): container **images**, which are
shared and cleaned up by the server once its disk passes 70 %; and the sum of
all limits — they overlap on a shared disk, so the server's own disk alerts
(warning 75 %, critical 80 %) remain the backstop.

### File-manager recycle bin

Files a tenant deletes in the file manager move to a recycle bin on **that
tenant's own volume** instead of being erased. They are removed automatically
once this window passes.

!!! warning "Trashed files consume the tenant's quota"

    The bin lives on the tenant's PVC, so deleting a file frees **no** space
    until it expires or the tenant empties the bin. There is deliberately no
    size cap — a size-driven purge would delete one tenant's files because
    another filled the bin — so a longer window means tenants sit closer to
    their quota. The tenant panel shows the bin's size next to their storage
    figure, and every delete dialog offers **Delete permanently** as an opt-in.

Changing this value takes effect immediately; it is not baked into running
tenant pods. Expiry runs from two places: opportunistically while a tenant is
using their file manager, and from a background reconciler every six hours
that covers tenants who deleted something and never came back.

The bin is included in tenant backup bundles, so restoring a bundle also
restores whatever was recoverable at capture time.

## DNS Providers

**Platform → DNS Providers** configures the DNS provider groups and
servers (PowerDNS / BIND) that back Primary and Secondary DNS modes.
Covered in full in [Domains & DNS](domains-and-dns.md).

## Integrations — platform URLs

**Platform → Integrations** holds the operator-editable URLs the admin
panel uses to embed or link to adjacent services — for example the
**Longhorn Dashboard URL** that the [Storage page](nodes-and-storage.md)
opens. Leave a field blank to fall back to the built-in default; the page
shows whether each value is the default or your override, with a reset.

!!! note "These URLs feed the reserved-hostname set"
    Some platform URLs (Longhorn, and the mail/webmail URLs set in
    [Email → Settings](email.md)) are part of the reserved-hostname list
    that blocks tenants from claiming internal subdomains. Editing them
    updates that protection automatically. See [Domains & DNS](domains-and-dns.md).

## Tenant Lifecycle Hooks

**Platform → Tenant Lifecycle Hooks** is the operator surface for the hook
registry that runs every tenant transition (suspend, archive, delete, …).
It shows per-hook **success rate** over recent transitions, a **recent
transitions** tree, and controls to **Retry** a failed hook run and
**reset a hook's circuit breaker** when it's tripped. The
[Dashboard](index.md) links here when a transition fails. The lifecycle
itself is described in [Tenants](tenants.md).

### Automatic archive and delete

The card at the top of the page lets the platform move idle tenants along by
itself. Both steps are **off** until you switch them on.

| Step | What it does | Default limit |
|------|--------------|---------------|
| **Archive suspended tenants** | A tenant that has been suspended for longer than the limit is archived — the same [Archive](tenants.md#the-lifecycle-suspend-resume-archive-restore-delete) as on the tenant page: a final backup bundle of everything is stored off-site, then its applications, volume, mailboxes, DNS zones and mail domains are removed and nobody can sign in. | 30 days |
| **Delete archived tenants** | A tenant that has been archived for longer than the limit is deleted — the same Delete as on the tenant page. | 90 days |

The platform checks every **6 hours**. Days are counted from the moment the
tenant was suspended, or archived; editing the tenant does not restart the
count.

**Tell the tenant … days ahead** (default 7, at most 90). The tenant is sent
a message once it is within that many days of its limit, naming the date, and
**nothing happens to it before that date**. The message goes to the tenant's
admins, in the panel and by email, and by email to the account's contact
addresses — so a tenant nobody ever signed in to is told as well.
The date is the notice period counted from the message, so it is never before
the limit. A tenant already past its limit when you switch a step on is told
at the next run and given the whole period; it is not archived or deleted on
the day you switch on.

- A message counts only for the suspension (or archive) it was sent in: a
  tenant you reactivate and suspend again later is told again.
- Raise a limit and a tenant told the old date is told again, with the later
  one. Lower it and the date the tenant was given still holds.
- A message that reached nobody is no notice. When there is nobody to tell —
  no user and no usable contact address, notifications switched off, or no
  mail provider set up for a tenant that has nobody to read it in the panel —
  the tenant is **left as it is** and told again at every run. The card marks
  it, and the admins are reminded once a day. Give the account a contact
  address or a user; or, to act without telling it, archive or delete it by
  hand.
- Set the period to **0** to tell nobody from then on: a tenant is archived or
  deleted at the first run after it passes its limit. A tenant that was
  already given a date keeps it.

The two messages are the notification sources *Account will be archived* and
*Account will be deleted*; their wording can be edited like any other
template under **Notifications**.

**Keeping a tenant out.** Every tenant listed on the card has a **Keep out**
button, and the tenant's own page has **Actions → Keep out of automatic
archive and delete**. A tenant kept out is never archived or deleted by the
sweep, however long it stays suspended or archived — use it for a tenant you
suspended to hold, or for your own sites. You can still archive or delete it
by hand. The card lists every tenant kept out, with **Put back**; a tenant can
be kept out ahead of time, while it is still active.

**Before you save.** Under each step the card lists the tenants the settings
reach: who is acted on at the next run, who is told at the next run and on
what date it is then acted on, and who comes next. The lists follow what you
type, so you can try a value before saving. Switching a step on, or shortening
a limit or the notice period, can reach tenants that were suspended or
archived long ago — a save that puts tenants in front of the next run asks
first and names every one of them. A tenant that is only told at first is
asked about here too: its archive or delete follows on its date with no
further question. Anything that ends in a delete has to be typed.

**How long an archive is kept.** An archive's expiry deletes its tenant, so
an archive taken automatically is kept **with no end date while automatic
delete is off**. While it is on, it is kept for the platform's archive
retention (90 days unless changed), or for the delete limit plus the notice
period when that is longer, so it never expires before the delete step would
delete the tenant. A deleted
tenant can be recovered only for as
long as its backups are kept: see
[Recovering a deleted tenant](backups-and-restore.md#recovering-a-deleted-tenant).

**What the sweep leaves alone.**

- The SYSTEM tenant, always.
- A tenant you keep out (above).
- A tenant with a storage operation under way, or one whose last storage
  operation failed and has not been cleared — the card says so next to it.
- A tenant with no recorded suspension (or archive) date.
- Every suspended tenant, when no backup target is assigned to tenant
  snapshots: no archive can be taken, so none is. The card shows this as a
  warning with a link to **Backups → Targets**.

**Run now** checks at once instead of waiting for the next run. With tenants
due, or to be told, it names them first. The card shows when the sweep last
ran, what it did, and what it could not do and why; the admins also get a
notification for each run that archived or deleted something, told a tenant,
or failed to.

**An archive interrupted by a restart.** An archive runs inside the platform
API. If the API restarts in the middle — an upgrade, a crash, a lost node —
the archive is picked up again within a few minutes and carried on from where
it stood: a finished copy of the files is not taken twice, and the tenant is
not told twice. This holds for an archive you start by hand too, and for the
other storage operations — see
[Interrupted storage operations](tenants.md#interrupted-storage-operations).
An archive that is interrupted three times over is ended as failed, and its
tenant's page then offers **Reset to idle** on its **Storage & backups** section.

The sweep works through its tenants one at a time, so the first run after
switching it on can take a while when many are due. Just before it archives
or deletes a tenant it checks again that the tenant is still due — if you
resumed or restored it in the meantime, it is left alone.

**Changing your mind while it runs.** The sweep reads the settings again
before every tenant. Switch a step off and a run under way stops before its
next tenant; raise a limit and the next tenant is held to the new one. A
tenant the sweep is already working on is finished.

Every change of these settings, and every **Run now**, is recorded in the
audit log with the admin who made it.

## Notifications

**Platform → Notifications** configures how and when the platform notifies
*you*. The model is **Sources × Providers**, across four tabs.

!!! warning "Stop all notifications"

    At the top of the page is a master switch: **Stop all notifications**.
    It halts every notification on every channel — in-app, email and push —
    and takes effect on the very next event rather than after a delay.

    Use it when something is generating notification traffic you need to stop
    now, and you do not yet know which source is responsible. Disabling takes
    two clicks because it also silences security, backup and certificate
    alerts: while it is off, nobody is being told anything. The page shows a
    red banner for as long as that is true.

    **Resume notifications** turns everything back on in one click. Nothing is
    queued while the switch is off — events that occur during the pause are
    dropped, not delivered late — so turn it back on as soon as the cause is
    contained.

The four tabs:

- **Sources** — what triggers a notification (one entry per event type),
  with its default channels and rate limit. (Subscription-expiry reminders
  are configured here — see [Plans & subscriptions](plans-and-subscriptions.md).)
  The table is **searchable** (the box matches the id, name, description,
  audience, severity and channels — so typing `ntfy` finds every source
  pushed to your phone) and **sortable** by any column header. Tick the
  checkboxes to select rows and a **bulk action bar** appears at the bottom:
  enable or disable a channel across the selection, or activate/deactivate
  the selected sources in one go. **Mandatory** sources cannot be selected —
  they are locked by design, so they are never silently included in a bulk
  change. Bulk changes are applied one source at a time; if any of them
  fails, the panel reports exactly how many succeeded and keeps your
  selection so you can retry just the rest.

    **Every source starts with every delivery channel enabled**, including any
    channel added in a future release. Turn a channel off per source here when
    you do not want it; nothing re-enables it afterwards. A channel only
    actually delivers once a provider exists for it, so enabling *ntfy* on a
    source is inert until you add an ntfy provider under **Providers**.
- **Providers** — the transport endpoints that deliver them: SMTP relays
  for email, and **ntfy push** for phone/desktop push notifications.

!!! tip "Email header & footer"
    Each email provider has an **Email header & footer** section: HTML that
    is placed above and below every notification email the provider sends
    (and its **Test** email) — a logo row, a legal footer, a support link.
    Both are empty by default, which leaves emails unchanged. The **Preview**
    under the two fields shows a sample notification wrapped in what you
    type, exactly as it will be sent; use **Test** to see it in a real mail
    client.

    The HTML is inserted as written: template variables such as
    `{{platformName}}` are not filled in. Each block is limited to 20 KB, and
    scripts, frames, forms, inline SVG, event handlers (`onclick=` …),
    `javascript:` links, `data:` links (an inline PNG/GIF/JPEG/WebP logo in
    an `<img src>` is fine), CSS `expression()` and page-level tags
    (`<html>`, `<body>`, …) are refused, as is a tag, quote or comment left
    open — the field tells you which, and **Save** stays disabled until it is
    fixed.

!!! tip "Push notifications via ntfy"
    Add a provider of type **ntfy push (topic)**: point it at the public
    [ntfy.sh](https://ntfy.sh) or your own self-hosted ntfy server (any
    reachable URL, in-cluster included), pick a topic, and — for private
    topics — an access token or username/password (stored encrypted).
    Mark it **Default for ntfy** and use **Test** to publish a check message.
    The *ntfy* channel is already enabled on every Source, so pushes start as
    soon as a default provider exists — turn it off on any Source you do not
    want pushed.
    ntfy is a **topic broadcast**: one message per event for everyone
    subscribed to the topic (it does not appear in per-user notification
    preferences), with priority mapped from the event severity and a
    tap-through link into the admin panel. Anyone who knows a public
    topic's name can subscribe to it — use a private topic (or an
    unguessable name) for anything sensitive.
- **Templates** — operator-editable Handlebars templates per (source,
  channel, locale). Every source ships a template on **every** channel,
  so enabling a channel on a source never leaves it delivering silence.
  The *subject* field is the email Subject header, the in-app notification
  title, and the ntfy push title respectively — edit it per channel. ntfy
  bodies are plaintext (the push is not rendered as markdown); the tap
  link, priority and severity icon are added automatically and are not
  part of the template.
- **Delivery Log** — per-channel delivery outcomes for audit and triage.

!!! warning "\"One channel cannot deliver\""
    A banner at the top of the page names any channel that Sources route to
    but which has **no enabled default provider**. Those notifications are not
    dropped at the door — they are queued, retried six times, and then
    dead-lettered with `no_default_notification_provider`, which you would
    otherwise only find by reading the **Delivery Log**. A channel that cannot
    deliver also cannot deliver the news that it cannot deliver, so the banner
    is the only place this surfaces.

    A provider that merely *exists* is not enough: it must be platform-scoped,
    **enabled**, and marked **default** for its channel. A provider that is
    disabled, tenant-scoped, or not the default still leaves the channel
    uncovered, and the banner reports it as such even though the **Providers**
    tab looks populated.

    Fix it either way round — add a default provider for the channel, or turn
    that channel off on the Sources that use it. Both clear the banner.

## Export / Import (super_admin)

**Platform → Export / Import** exports the platform configuration to a JSON
file you can download, and imports a previously exported file. Use it to
seed a new environment or to snapshot configuration before a risky change.

## Cluster-level flags (not in the panel)

A few operational flags live in the cluster's `platform-config`
ConfigMap rather than as panel toggles — most notably
**`node-terminal-enabled`**, which controls whether the
[node terminal](nodes-and-storage.md) is available (on in dev/staging,
off in production by default). Changing these is an operator task; see the
[Operator guide](../operator/nodes-and-cluster.md).

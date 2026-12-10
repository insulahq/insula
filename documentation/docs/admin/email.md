---
verified: 2026.7.2
---

# Email

Every **Email** page carries the same header: four tiles — **Storage Usage**
(how much disk the mail data occupies), **Email Domains**, **Total Mailboxes**
and **DKIM Configured** — above the live health banner.

**Total Mailboxes** counts the mailboxes you can open and a tenant can use. It
excludes the platform's own intake mailboxes (the `postmaster@` addresses
described under *Outbound DMARC Reporting* below), which is the same definition
the mailbox lists and the per-plan mailbox cap use — so the tile, the
per-domain **Mailboxes** column and a tenant's quota all agree on one number.

Insula runs a full mail server (Stalwart — SMTP, IMAP, JMAP) for your
tenants. As the admin you manage per-tenant email domains and mailboxes,
keep deliverability healthy, choose the webmail experience, and handle
mail-server placement and recovery. The **Email** sidebar group is split
into four pages, and a live **mail health banner** rides at the top of all
of them so you never lose sight of whether mail is actually flowing.

The health banner runs real probes — Stalwart pod readiness, a JMAP HTTP
check, TLS certificate, ports, and deliverability (rDNS / PTR, DNSBL
listing, banner, certificate SAN). Click it for the full per-component
details modal, or refresh to bypass the cache and probe again.

Two **Capacity** checks sit in the same modal and raise an admin alert when they fail:

- **Standby copies.** Each standby node keeps a complete copy of the mail data, and
  the check fails when the newest one is older than 30 minutes (by default). A failover
  restores the fresher of that copy and the newest backup snapshot, so an old copy
  means mail received since would be lost. Copies age while a standby re-copies the
  whole store, after a large import or after the mail store rewrites its files. While
  the disk has room for two copies, the previous copy stays in place until the new one
  is complete. When it does not, the standby gives up the previous copy first and
  rebuilds it in place, keeping the files that did not change; until that finishes
  there is no standby copy, and a failover restores the newest backup snapshot. Each
  copy leaves at least 20 % of the node's disk free. When even one copy does not fit,
  the standby keeps the copy it has and stops copying, so the copy ages and the check
  fails until the disk is grown. A node that has just
  become a standby — you moved the standby to it — copies the whole store before its
  first report. Until then it is **preparing**, not failing, and raises no alert — as long
  as its copier runs. A first copy whose copier is not running ten minutes after the move
  (the node is down, or the copier pod cannot start) fails the check at once, and one that
  has not finished after six hours fails it too. A failing standby check does not stop
  mail delivery, and its alert says so — what is at stake is mail received since the newest
  copy, should a failover happen now. The same goes for **Disk headroom** until the disk
  is full.
- **Disk headroom.** Every mail node needs free space at least the size of its mail
  data. The mail store periodically rewrites its message files and holds the old and
  new files until it finishes.

An **Outbound delivery** check sits below them and alerts when it fails:

- **Outbound mail ports.** Every node mail placement names — primary, secondary,
  tertiary — must be able to open outbound TCP 25, the port the mail server delivers to
  other mail servers on. Some hosting providers block outbound mail ports on a server
  (often a newly ordered one), and nothing on the server shows it: the traffic leaves
  and is dropped upstream. Each node checks every 15 minutes by opening a connection to
  public mail servers (no mail is sent). A blocked node where the mail server runs means
  outbound mail is queued, not delivered; a blocked secondary or tertiary means mail would
  stop going out the moment a failover put the server there — the check fails for both,
  and says which. Hover a port to see what each target answered, which is what to send
  the provider when you ask them to unblock it. 465 and 587 are shown too; Node health
  judges those, since apps on every node need them.

## Domains & Relays

**Email → Domains & Relays** is the daily-driver page. It has two tabs.

### Domains

A table of every tenant email domain, showing the mailbox count and, for
each of **MX**, **SPF**, **DKIM**, and **DMARC**, whether the required DNS
is provisioned. This is your at-a-glance "is this domain set up to send
and receive mail correctly?" view.

The **DKIM** button opens a read-only status modal for the domain. It
lists the active DKIM **selectors** Stalwart is publishing.

!!! note "DKIM rotation is Stalwart-native"
    Stalwart generates and rotates DKIM keys itself — the panel shows you
    the current selectors but does not rotate them from here. To rotate
    manually, use the Stalwart admin UI (see *Settings* below). The DKIM
    DNS records you publish should match the selectors shown in this modal.

### SMTP Relays

The cluster's **outbound** mail path. By default Stalwart delivers
directly (which needs good IP reputation and a correct PTR record). If you
relay through an external smarthost instead, register it here with **Add
SMTP Relay**, and use the per-relay **Test** action to confirm it works.

## Settings

**Email → Settings** holds the platform-side mail configuration, in three
sub-tabs, plus an embedded Stalwart admin panel.

At the top, **Mail server memory** shows Stalwart's process memory against
its limit and a graph of the last 7 days (the highest value in each hour),
with the alert threshold and when Stalwart was last killed for running out of
memory. Disk cache is left out: the kernel frees it before it kills anything.
The alert *Mail server memory near its limit* fires when the memory stays
above the threshold (85 % by default, changeable under Monitoring) for 15
minutes. Stalwart's memory grows slowly over days, so it usually fires days
before a kill.

- **Server** — the **SMTP/IMAP hostname** Stalwart advertises (it drives
  connection banners and the outbound EHLO, and must be a valid FQDN). The
  page warns you that changing it has knock-on effects: the new hostname
  must be on the certificate SAN, in DNS MX records, and have correct
  forward-confirmed reverse DNS (FCrDNS) at your IP provider before
  outbound mail will be trusted.
- **Webmail** — the **webmail engine** and URL (below).
- **Backup Engine** — which engine captures per-tenant mailbox data for
  the [tenant restore cart](backups-and-restore.md).

### postmaster@ and abuse@

Both names are mandatory for any mail-receiving domain (RFC 2142), and both are
maintained for you — there is nothing to configure.

- **On every mail-enabled tenant domain**, `postmaster@` is a platform-managed
  intake mailbox, and `abuse@` and `dmarc@` are aliases on it. They are hidden
  from tenant panels, do not count against tenant quotas, are capped at 50 MB
  and are emptied every 30 days.
- **On the platform mail hostname** (the name in your SMTP banner, the TLS
  certificate and every EHLO), `postmaster@` and `abuse@` forward to your
  active admin users instead of a mailbox — there is nothing to reap, and a
  report from a remote operator reaches a person.

!!! note "If a tenant already owns the address"

    A tenant may have their own real `abuse@` mailbox. The platform never
    claims an address something else already answers: the goal is that SMTP
    does not refuse it, and shadowing a live abuse desk with a forwarder would
    quietly redirect their mail.

The platform apex itself is **not** covered. Mail to `postmaster@<apex>` is
refused, because the apex is not registered as a mail domain — making it one
means publishing MX and DKIM records for it and running a general-purpose
inbox. Ask if you want that; it is a deliberate omission, not an oversight.

### Outbound DMARC reporting

Providers that receive mail from your tenants' domains publish a `_dmarc`
record asking for daily reports on what passed authentication. Insula can send
those reports back — but **it does not do so until you choose an address to
send them from**. That switch lives in the **Outbound DMARC Reporting** card on
the Server sub-tab, and it is **off on a fresh install**.

The dropdown lists the `postmaster@` address on every mail-enabled domain of
every active tenant — including the SYSTEM tenant's own domain — and nothing
else. These are the platform-maintained intake mailboxes; they are hidden from
tenant panels, don't count against tenant quotas, and are emptied every 30
days. Search matches the tenant name and the domain, not just the address.
Pick **Disable DMARC reporting** to switch reporting back off.

!!! note "Why the address is the switch"

    There is no separate on/off toggle, because reporting can only work from an
    address that actually accepts mail. A report sent from a domain you don't
    control produces a bounce at every receiver and reaches nobody. Choosing
    the address and turning reporting on are therefore the same decision.

Two consequences worth knowing:

- Reports are **outbound mail from a tenant's domain**, but a `postmaster@`
  sender is **exempt from that tenant's sending limits** — a busy domain's own
  reports never consume the quota the tenant paid for.
- If the address you chose stops being available — its tenant is deleted, or
  that domain's email is switched off — the platform **resets the setting to
  disabled** on its next pass and stops sending, rather than leaving reports
  queued behind a dead sender. The card then shows the old address marked
  *no longer available*, so you know to pick another one.

### Automatic IP bans

The mail server blocks an address by itself when it collects too many strikes
for one of four reasons: **failed logins**, **port scanning** (invalid commands,
probing for web exploits), **loitering** (connections that sit idle), and
**mail to unknown recipients**. A blocked address can no longer reach any mail
port or webmail.

The **Automatic IP Bans** card on the Server sub-tab sets how long such a ban
lasts — **24 hours** by default. Tick **Never lift them** for permanent bans,
which is the mail server's own default; Insula does not use it by default
because a permanent ban of a shared or reassigned address (an office NAT, a
mobile carrier, a monitoring probe, your own test machine) locks it out for
good, and nothing in the panel shows that it happened. A new value applies to
the next ban within seconds, without restarting mail.

Bans that were already there get the same lifetime, **counted from when each
was created**: a ban older than the lifetime is lifted at once, a younger one
runs out on schedule. That includes bans from before this setting existed,
bans made while it was set to *never* (once you choose hours), and permanent
bans a restored mail store brings back — the platform checks every hour, and
at once whenever the lifetime changes. Bans you add by hand in the Stalwart
admin UI are never touched. The setting is re-applied every five minutes, so a
mail store restored from a snapshot or moved by a failover picks it up again.

!!! tip "Testing from your own machine"

    Probing mail ports with tools that send a stray line — `echo | openssl
    s_client …` sends an empty line, which the server counts as an invalid
    command — collects port-scanning strikes. Use `openssl s_client … </dev/null`
    instead, which only does the TLS handshake.

The collapsible **Stalwart admin UI** card embeds the upstream Stalwart
web admin for everything the panel doesn't surface natively — advanced
filters, log inspection, manual DKIM rotation.

### Stalwart admin credentials

**Show Stalwart Credentials** reveals the fallback-admin username and password
used to sign in to that embedded admin UI. It is `super_admin`-only: the other
admin roles cannot see it, because holding this password means being able to
talk to Stalwart directly and bypass the platform's audit trail.

**Rotate Password** issues a fresh one. The rotation is applied to Stalwart
in-flight, so nothing restarts and no mail is interrupted. The panel shows the
new password as soon as the rotation returns — including when the credentials
section is already open — so copy it then. It remains retrievable afterwards
via *Show Stalwart Credentials*.

!!! warning "Capture the password before you navigate away"
    The password is stored so you can reveal it again, but the rotation itself
    is not reversible: the previous password stops working immediately. If a
    saved browser credential or a bookmarked session still holds the old one,
    update it.

### Choosing the webmail engine

Two webmail engines ship, and the selector is **platform-wide** — every
mailbox lands in whichever one you pick when the customer clicks "Open
Webmail". Both share the same `webmail.<apex>` URL; flipping the engine
just changes which backend serves it.

| Engine | Notes |
|--------|-------|
| **Bulwark** *(default, recommended)* | The platform's webmail: a modern JMAP-native client with mail, contacts, calendar and files. "Open Webmail" signs users straight into their mailbox. |
| **Roundcube** *(legacy)* | The classic IMAP webmail, kept as an alternative while it is retired. It receives security updates only; new webmail features land in Bulwark, and it has no calendar or files. |

Switching engines triggers a rollout (tracked in the Task Center).

### Webmail feature toggles (Contacts / Calendar / Files)

Below the engine selector are three independent toggles — **Contacts**,
**Calendar**, and **Files** — all **off** by default. Turning one on shows
that feature in the webmail UI.

!!! info "The toggles are cosmetic only"
    These switches change webmail's CSS to show or hide the feature tabs.
    They do **not** disable the underlying CalDAV/CardDAV endpoints —
    native clients (Thunderbird, iOS Mail, macOS Contacts/Calendar)
    keep working over DAV regardless of the toggle. Use the toggles to
    simplify the webmail UI, not as a security control.

## Operations

**Email → Operations** is for day-99 actions, in two sub-tabs.

- **Placement & migration** — the mail-server placement and **disaster
  recovery** card: failover, failback, migrate to another node, and
  standby data-freshness, which lists the nodes that are standbys now. After you
  choose a secondary or tertiary, or move the standby to another node, the card says
  the new standby is being prepared until its first copy is complete, and the old node
  leaves the list. The first copy is a **Task Center** task, *Prepare the mail standby
  on &lt;node&gt;*: saving opens its progress — the percentage copied and about how long
  is left, which the copier reports every 15 seconds — and **View progress** on the notice
  re-opens it. It fails with the reason when the copier does not start or the copy runs past
  six hours. Moving the primary is followed by its own *Migrate mail to &lt;node&gt;* task.
  Below it, the **Mail Port Exposure** card shows
  how the mail ports are published — the default (`allServerNodes`) is
  correct for almost everyone.
- **Storage** — per-node storage for the mail data. Each mail-relevant node
  (active, the placement slots, and any standby-labelled node) gets a card
  showing:

    | Stat | What it means |
    |------|---------------|
    | **Total disk** | The node's capacity as the kubelet reports it |
    | **Mail data used** | What the mail data actually occupies — measured live on the active node, and from the last replication report on a standby |
    | **Free space** | What the node filesystem actually has left, colour-coded by percentage: green above 20%, amber above 10%, red below |

    Keep **free space at least as large as the mail data** on every mail node: the
    mail store periodically rewrites its message files and briefly holds about twice
    its size. The **Disk headroom** health check alerts when a node falls short.

    **Free space is the whole node's**, not mail's private allowance. Mail runs
    on `local-path`, which provisions a plain directory and enforces no quota —
    so nothing reserves disk for mail, and anything else on that node consumes
    the same pool. A card showing plenty of mail headroom can still be a node
    filling up for other reasons.

    A dash instead of a number means that reading failed, not that the value is
    zero.

## Report ingestion

Stalwart parses every report that arrives at the platform's report-intake
addresses and stores it; the platform polls those, files them, and destroys
what it has consumed. Three kinds are ingested, and each has a surface.

| Report | What it tells you | Where |
|---|---|---|
| DMARC aggregate (RFC 7489) | who is sending as a hosted domain, and whether it authenticates | Monitoring → Mail → DMARC; tenant **Authentication** tab |
| Abuse / ARF (RFC 5965) | a remote operator complaining about mail from a tenant | Monitoring → Mail → Abuse reports; tenant **Abuse Reports** tab |
| TLS-RPT (RFC 8460) | whether senders could negotiate TLS to this platform's MX | Monitoring → Mail → Inbound TLS reports; tenant **Delivery Security** tab |

Reports are **not** forwarded to a mailbox as well — the platform stores them
and shows them here instead, so `postmaster@` does not fill with machine mail
nobody reads. Ordinary mail to `postmaster@` and `abuse@` is unaffected: only
messages recognised as reports are intercepted, so a person writing prose to
your abuse desk still lands in the intake mailbox as before.

`postmaster@`, `dmarc@` **and `abuse@`** are all registered as report-intake
addresses. `abuse@` is the one RFC 2142 designates and the one abuse desks and
blocklist operators actually send machine-readable complaints to, so leaving it
unregistered meant the complaints most worth having were the ones never parsed.

### Abuse reports raise a notification

Every ingested abuse, fraud or virus report fans a notification to the admin
roster, deduped per report so a retry cannot announce the same complaint twice.
These are rare and individually actionable, which is why they alert and the
other two do not.

A complaint naming a domain this platform does **not** host is kept and shown
as *unattributed* rather than dropped: that usually means somebody is spoofing
a tenant, and hiding it would make the abuse desk look quiet at exactly the
wrong moment.

### TLS and DMARC do not notify

Both are periodic summaries rather than incidents — one per reporting operator
per day, whether anything is wrong or not. Alerting on them would train
operators to ignore the channel. The surfaces carry the judgement instead, and
the TLS view always shows failures next to the session count they came from.

## Data Drift

**Email → Data Drift** surfaces mismatches between the platform database
and Stalwart's own datastore — typically the residue of a failed mail-stack
operation, where the platform DB has a domain or mailbox that Stalwart is
missing (or vice versa), or Stalwart carries an object no platform row
owns (an **orphaned domain** or an **orphaned mailing list** — the latter
is a live forwarding address nobody manages). The page explains each drift
item and offers remediation: dismiss, recreate the missing Stalwart entry
empty, or — for orphans — a type-to-confirm **delete from Stalwart**.
Detection runs continuously (the reconciler sweeps every few minutes and
alerts admins on new items — the alert opens this page).

Resolved items stay under **Resolved History (last 30 days)** and are deleted
once they were resolved more than 30 days ago.

A **suspended** tenant's mailbox aliases are not drift: suspending a tenant
turns every alias off on the mail server on purpose and keeps the alias rows
for reactivation, so they are only expected on the server while the mailbox is
active.

!!! warning "Recreating empty loses messages"
    "Recreate empty" rebuilds the missing Stalwart entry with no data — a
    mailbox comes back empty. It keeps its settings: quota, suspension,
    send-only and forwarding rules, auto-reply and aliases are put back
    (the item's note names any that could not be yet). Its login passwords
    are gone with the old entry: issue new ones from the mailbox's
    **Login passwords** section. A domain gets its DKIM keys back when the
    platform kept a copy of them and DNS still publishes them (see *DKIM keys
    after a restore* below); otherwise it gets new ones, and the item says
    which records to republish. To preserve messages, restore Stalwart from a
    snapshot instead (the page links the procedure). Treat this page as a
    surface for *pre-existing* drift, not a routine tool.

### DKIM keys after a restore

The platform keeps an encrypted copy (`PLATFORM_ENCRYPTION_KEY`) of every
DKIM key it creates, one per selector (`dkim-1`, `dkim-2`). When Stalwart has
lost a domain's signatures, the paths that would make new keys put the kept
key back under the same selector instead: drift repair's "Recreate empty",
disaster recovery of a tenant, and an email enable that finishes one that
stopped before the domain reached Stalwart. So the published DKIM records
keep verifying and nobody has to change DNS.

A copy goes back only when the selector's TXT record still carries its public
key:

- **Public DNS answers** with the record: the copy must match it. An empty
  `p=` is a revoked key and is never restored.
- **Public DNS says there is no record** (NXDOMAIN, no TXT): the platform's own
  record decides, but only for a zone a platform provider group hosts, and the
  record is then put back on the provider. For a zone hosted elsewhere nothing
  vouches for the copy.
- **Public DNS gives no answer** (SERVFAIL, timeout): the check is
  *undecidable*. Nothing is restored and **no new key is made**, because one
  would replace a key DNS may well still publish. The domain keeps whatever
  Stalwart signs with, and the drift item or recovery report says so. Retry
  with `POST /api/v1/tenants/<tenant>/email-domains/<email domain>/dkim/restore`
  (super_admin and admin). The same call puts back a selector Stalwart lost
  while keeping the domain.

Anything else gets a new key, as before, with its record published where the
platform hosts the zone. For a zone hosted elsewhere, the follow-up says to
verify (or, for a new key, update) the record at the DNS provider.

| What was restored | DKIM afterwards |
|---|---|
| Stalwart lost the domain (drift repair) | The kept keys come back; DNS unchanged. |
| Tenant recovered from its bundle, same cluster | The bundle carries the copies (still encrypted); the keys come back. |
| Tenant recovered onto another cluster | The copies cannot be decrypted there (different `PLATFORM_ENCRYPTION_KEY`): new keys, records to republish. |
| Platform database restored to an older point | The copies are those of that point. A copy that no longer matches what Stalwart signs with is never shown or restored; the card offers **Rotate key**. |
| Stalwart restored to an older point | Stalwart signs with the keys of that point. Both selectors' records stay published, so mail verifies, unless a selector was rotated after that point: its record then carries the newer key, and one **Rotate key** fixes it. Nothing detects a single lost signature while the domain itself is there (the DKIM card shows the selector missing, and the other selector keeps signing); the `…/dkim/restore` call above puts it back. |

Keys created before the platform kept copies have none and get new keys in
these cases, as before. They are not rotated in bulk; a tenant who wants a
copy rotates once.

## Per-tenant email

To manage one tenant's mailboxes, open that tenant and use its **Email**
tab (see [Tenants](tenants.md)). The cross-tenant **Tenants → Email
Accounts** tab gives you every mailbox in one searchable list.

### Mailbox size

A mailbox quota may be set anywhere from **20 MB** to 100 GB. Leave it blank
and the mailbox takes the tenant's effective maximum — their plan limit, or a
per-tenant override if one is set. A value above that maximum is refused with
`MAILBOX_QUOTA_EXCEEDS_LIMIT`; the range here is only an outer sanity bound.

!!! note "Mailboxes are warned before they fill, not after"
    At **80%, 90%, 99% and 100%** of quota the platform notifies the mailbox
    **owner directly at the mailbox** — they usually have no platform login,
    which is exactly why they were the ones who never used to hear — and the
    **tenant admin** through the panel. 99% exists because at 100% the mail is
    already bouncing, and a warning that arrives with the failure is not a
    warning.

    The operator is deliberately *not* told at 80/90/99. That is the tenant's
    business. At 100% you get one aggregated notification naming every
    affected mailbox rather than one per mailbox.

---
verified: 2026.6.7
---

# Welcome to your hosting account

This is your control panel — the **Tenant Portal**. It is where you run your
websites, email, databases, files, and backups, all from a web browser. No
software to install, nothing to keep up to date on your side.

You do not need to know anything about servers to use it. Each section of this
guide starts with the *idea* behind a feature, then gives you short
step-by-step recipes using the exact buttons you will see on screen.

!!! tip "Who runs the platform?"
    Your hosting provider owns and operates the servers behind this panel. If
    something is missing, broken, or you need a plan change, **contact your
    provider's support** — see [Where to get help](#where-to-get-help) at the
    bottom of this page.

## Signing in

Open the portal address your provider gave you. You will see the **Tenant
Portal** sign-in card. Depending on how your provider set things up, you may
see one or more of these options:

=== "Email + password"

    Enter your **Email** and **Password**, then click **Sign In**. This is the
    most common way in.

=== "Passkey"

    A passkey lets you sign in with your device's fingerprint, face, or PIN
    instead of typing a password. If passkeys are available you will see a
    **Sign in with passkey** button.

    Passkeys are more secure than passwords and can't be phished. You set one
    up later under [Account & security](account-and-security.md).

=== "Single sign-on (SSO)"

    If your provider uses a company login, you will see a **Sign in with…**
    button. Click it and you will be sent to that login screen, then returned
    here automatically.

If your account uses **password + passkey**, you will be asked to confirm with
your passkey right after entering your password. That second step is your
two-factor protection.

??? info "Forgot your password?"
    There is no self-service password reset in the portal. Ask your provider's
    support to reset it for you.

## A quick tour of the dashboard

After signing in you land on the **Dashboard** — what your account is using,
and anything that needs you. Every tile is clickable and opens the page that
acts on it; hovering one shows the detail behind the number.

A small **Refresh** sits at the top right, in line with the page title, and
re-reads the whole page at once. Section headings are names only — the counts
that used to sit beside them said what the section below already showed.

### Needs your attention

This section **only appears when something needs you** — when everything is
fine it is not there at all. It covers the things that actually interrupt
service: a mailbox nearly full (which is what starts refusing mail), disk
nearly full, a certificate that failed to renew, a backup that did not run,
an application that is not running, and bandwidth close to your cycle
allowance.

**If an application is not running, you do not need to report it.** The platform
notices by itself, waits a few minutes in case it is only a restart, then tries to
bring the application back. The card tells you which of those is happening: that
the platform is still trying, or that it could not fix it — and in that second
case our operators were alerted at the same moment you were, with the technical
detail they need. It is worth contacting support only if you have extra context,
such as a change you made just before it stopped.

### Your plan

Your plan's CPU, memory and storage each show **reserved** against
**in use**:

- **Reserved** is what your applications have claimed from your plan — it
  counts against your limit whether or not they are busy.
- **In use** is what they are actually consuming right now.

This is why an account can be "full" while everything looks idle: the room
is claimed, not used. Trimming an application's reservation frees plan space
that raw usage figures never show.

Storage is consumed rather than reserved, so it simply reads as used against
your limit.

**CPU may not work that way for your account.** Accounts on the share model
have no CPU reservation to show: your applications take a *share* of the
machine — the level your plan sells — and burst freely up to a **ceiling**
when the machine is quiet. The CPU card then reads your usage against that
ceiling and names your share underneath it, and there is no reserved figure
on it, because nothing is set aside. Memory and storage are unaffected.

CPU is shown to the millicore, because that is the scale small applications
actually run at — a site idling at a few thousandths of a core would otherwise
round away to nothing. If it reads **usage unavailable**, the platform's
metrics service did not answer; a genuine zero is shown as zero, which is
simply what an idle application uses.

### The rest of the page

| Tile | What it tells you |
|---|---|
| **Bandwidth this cycle** | Traffic used against your cycle allowance, and when the cycle resets. |
| **Sites & applications** | Each site with its status, its certificate, and the attacks blocked for it. |
| **Domains & certificates** | Your domains, what is verified, and what renews soon. |
| **Mail** | Your mailboxes measured by the **fullest** one — the one that will start refusing mail — rather than by how many you have. |
| **Attacks blocked for you** | What the platform's web defence stopped on your behalf, and recently blocked sources. |
| **Backups & restore** | Your backups and the points you can restore to. |
| **Scheduled tasks** | Your cron jobs and when they last ran. |
| **Recent activity** | The latest changes on your account. |

If your account is ever **suspended**, or a maintenance task is running, an
**Account state** box appears at the top so you always know where you stand.

The bar across the **top** of every page has a [search box](#search), live
CPU/memory/storage chips, a bell for notifications, a light/dark theme
toggle, and your **user menu** (top-right circle) for settings, changing your
password, and signing out.

### Search

The search box finds both **pages** and **your own things**, in one list.

Type part of a page name — `mail`, `backup`, `files` — and the matching
sections appear straight away. You can also search for what something *does*
rather than what it is called: `phpmyadmin` finds the SQL Manager, `ftp` finds
SFTP Access, `spf` finds your email DNS settings.

Below the pages, the same list matches your own records: domains, applications,
mailboxes, scheduled tasks, users, SFTP accounts, SSH keys and private workers.
Pick one to go straight to it.

`Ctrl+K` (`⌘K` on a Mac) jumps to the box from anywhere. Arrow keys move through
the results, `Enter` opens the highlighted one, and `Esc` clears the box.

!!! note "You only ever see your own account"
    Search only ever returns things that belong to your account. It cannot
    show you another customer's domains, mailboxes or anything else.

The **menu on the left** is how you move around. Here is what each item is for:

| Menu item | What you do there | Guide |
|---|---|---|
| **Dashboard** | The overview above. | — |
| **Domains** | Add domains, manage DNS and certificates, set up websites. | [Domains & websites](domains-and-websites.md) |
| **Applications** | Install apps and runtimes, run custom containers, and reach services you run elsewhere through **Private Workers** (the last tab — there if your plan includes custom containers, or while you still have workers). The pill beside the title shows how many applications your subscription allows and how many you have. | [Deployments & applications](deployments-and-applications.md) |
| **SQL Manager** | Create databases, browse tables, run SQL, import/export. | [Databases](databases.md) |
| **Scheduled Tasks** | Run recurring jobs on a schedule. | [Cron jobs](cron-jobs.md) |
| **File Manager** | Browse, upload, and edit your website files. | [Files & SFTP](files-and-sftp.md) |
| **Email** | Mailboxes, aliases, webmail, mail-client setup. | [Email](email.md) |
| **Backups** | Run and restore backups. | [Backups & restore](backups-and-restore.md) |
| **Users** | Invite teammates and set what they can do. | [Account & security](account-and-security.md) |
| **SSH Keys** | Store public keys for secure file access. | [Files & SFTP](files-and-sftp.md) |
| **SFTP Access** | File-transfer accounts for uploading. | [Files & SFTP](files-and-sftp.md) |
| **Monitoring** | Your traffic, and detailed CPU/memory/storage figures — see below. | — |
| **Notifications** | Your full message history and preferences. | [Account & security](account-and-security.md) |
| **Settings** | Subscription details and account-wide settings. | [Account & security](account-and-security.md) |

### Sorting tables

Click a column heading to sort a table by it, and click again to reverse the
order. Names are compared the way you would read them: capitals don't matter,
and numbers inside a name sort by their value, so `app2` comes before `app10`.


## Monitoring

**Monitoring** has two tabs: **Traffic** and **Resource Usage**. The page used
to be called Resource Usage; old links still work and land on that tab.

### Traffic

The bar at the top is the one number this tab exists to explain: **included
traffic this month**, against your plan's allowance.

Under it are four read-outs of the range you are looking at — **Out / In**,
**Peak** and when it happened, **Average** with how peaky the range was, and
how many **spikes** were flagged. Hiding a row in the table recalculates all
four, so they always describe the chart above them.

Below that, choose a time range and a breakdown. The range button opens
presets, two months of calendar, a time of day for each end, and the
duration you are about to ask for:

| Break down by | Shows |
|---|---|
| **My account** | Everything your workloads moved, in and out |
| **Application** | One line per application |
| **My routes** | One line per website or route |

**Traffic** is always available; **Requests** and **Avg latency** are offered
for your account and your routes, but not per application — the router counts
per website, and cannot tell which copy of an application answered.

Hovering the chart gives an exact reading, and clicking a row in the table
below hides that line. A break in the line means that interval was not
measured — it does not mean traffic stopped. Orange markers flag spikes;
click one to zoom to it. All times are in your own timezone, shown on a pill
in the corner of the chart.

Detailed figures are kept for **30 days**. Ask for a wider range and the page
serves what it has and says so, rather than padding the missing months with
zeroes.

!!! note "Backups do not count against your allowance"
    Backups the platform runs for you happen inside your account, so they look
    like ordinary traffic from the outside — but you did not ask for them, so
    they are **not counted** and are **not drawn** on this chart. A backup you
    start yourself is your traffic, and appears in both.

### Resource Usage

**Resource Usage** shows, for CPU, memory and storage:

- **In use** — what your workloads are actually consuming right now.
- **Reserved** — what has been set aside for them. A workload holds its reserved
  amount even while idle, so reserved is normally higher than in use. This is the
  number your plan limit is checked against when you deploy or resize something.
- **Available** — your plan limit.

On the share model the CPU card reads **Ceiling** instead of *Available* and
shows no reserved figure: the bar is what you are using against the most you
may use. Memory and storage are unchanged.

The figures are read live from the cluster. The page refreshes itself about once
a minute while you have it open, and the **Refresh** button fetches immediately.
It stops polling when you switch to another tab and catches up when you return.

#### Disk usage on an application

Expanding an application shows its **Disk usage** — how much space that app's
own folder occupies, measured against your account's storage limit and shown as
"X of Y GB". Every application in your account shares one volume, so the limit is
the account's, not the app's; the bar uses the same colour scale as everything
else.

#### What the bar colours mean

Every usage bar on every page — dashboard, this page, the file manager, and the
metrics pop-up — uses the same scale, measured against your plan limit:

| Colour | Meaning |
| --- | --- |
| Normal | Below 80% of your plan limit. Nothing to do. |
| Amber | 80% or more. Worth a look before you deploy anything large. |
| Red | You have reached your plan limit — new deployments and resizes will be refused until you free something up or upgrade. |

The grey portion behind the coloured bar is **reserved**. If the grey extends
past the coloured part, you have capacity in use terms but not in allocation
terms — that is the number checked when you deploy, so it is the one that
decides whether a new application fits.

!!! info "Storage shows 0 while everything is stopped"
    Storage in-use is measured from the volume as it is mounted. If every one of
    your applications is stopped, there is nothing mounted to measure and the
    figure reads 0 until something starts again. Your files are untouched —
    opening the File Manager is enough to get a reading.

!!! note "Some pages may be hidden or read-only"
    Your provider and your plan decide which features you get. If you don't see
    a menu item, or a button is greyed out with a "read-only" note, that
    feature isn't enabled for your account or your role. That's normal.

## What you can do here

In plain terms, this portal lets you:

- **Put a website online** — point a domain at the platform, get a free HTTPS
  certificate, and install an app or upload your own files.
- **Run real applications** — WordPress, Node.js, PHP, static sites, databases,
  and more from a catalog, or bring your own container.
- **Send and receive email** — create mailboxes on your domains, read them in
  webmail or your phone, and set up forwarding.
- **Keep your data safe** — automatic backups you can restore from, file by
  file if needed.
- **Work as a team** — invite colleagues and control what each one can touch.

Each of those has its own page in this guide. Start with whatever you need
first — there's no required order.

## Where to get help

This panel is operated by **your hosting provider**, not by the software
authors. For anything you can't do yourself — plan upgrades, billing,
suspended accounts, password resets, or a feature that isn't working — use the
**support contact your provider gave you** (their website, helpdesk, or email).

Notifications about your account (renewals, backups, security events) appear
under **Notifications** in the left menu and, if enabled, by email.

Inside the portal, help is often one hover away: icon buttons, status badges,
shortened values and the small ⓘ icons beside form fields show a short
explanation when you rest the pointer on them; buttons, links and the ⓘ icons
also show it when you **Tab** onto them. The help bubble always opens fully on
screen, and closes when you move away, click, scroll or press **Esc**.

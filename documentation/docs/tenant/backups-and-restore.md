---
verified: 2026.6.7
---

# Backups & restore

Backups are your safety net. The platform captures your account into a
**bundle** — a single saved snapshot of your files, mailboxes, databases,
domains, and apps — that you can restore from later if something goes wrong.
Open **Backups** from the left menu.

!!! abstract "What a bundle contains"
    Each bundle is a point-in-time copy of your account: website files,
    mailboxes, databases, domain settings, and deployments. When you restore,
    you choose exactly which pieces to bring back.

## What's backed up, and when

Scheduled backups run **automatically on a platform-wide schedule** set by your
provider — you don't configure the timing yourself. Whether your account is
included, and how long bundles are kept, depend on your plan.

The **Backups** page lists your bundles with their **status** (completed,
running, partial, failed, expired), two size columns, **created** date, and
**expires** date. The page note reminds you that scheduling is managed
centrally by your admins.

!!! info "Bundle Size and Restic Size answer different questions"
    **Bundle Size** is everything the bundle captured. A scheduled bundle
    re-states your whole site every night, so this figure is large and adding
    up a month of them would suggest far more storage than is really held.

    **Restic Size** is what that bundle actually added to storage after
    deduplication and compression — usually a small fraction of the first, and
    the figure that reflects what a backup costs. A bundle taken before the
    platform recorded this shows **—** rather than `0`.

!!! info "Scheduled backups do not send you notifications"
    Scheduled runs are the platform's, not yours — you did not ask for them and
    the schedule is not yours to change — so neither their success nor their
    failure appears in your notification bell. It would arrive every night and
    train you to ignore the bell, hiding the messages that *do* need you.

    Backups you start yourself, and ones an operator starts on your account,
    still notify you. Every run's outcome is on this page either way, and your
    provider is alerted when a scheduled run fails.

### Database backups

Each backup also dumps every database you have (MariaDB, MySQL, PostgreSQL,
MongoDB, and SQLite files on your storage). The **Database backups** card on the
Backups page starts collapsed; its header says how many databases you have and
how many are failed or overdue. Opened, it lists each one with its **last good
backup**, its **last attempt**
and, when that attempt failed, **what kind of failure** it was (for example,
the database was not running, or the volume was full). A database marked
**Overdue** was not backed up by the latest scheduled nightly backup. A
database you have stopped is marked **Stopped**: it is not backed up while it
is stopped, and it is not reported overdue. A bundle in which not every
database dumped says so under its status.

Only your apps' SQLite databases are dumped. SQLite files in dependency folders
(`node_modules`, `vendor`, `bower_components`, `.git`) and the files your
Nextcloud users keep in their own storage are not treated as databases: they
are backed up as ordinary files, like everything else on your storage.

!!! warning "A database without a good dump is not reliably backed up"
    A bundle also copies your databases' own data files, but it copies them
    while the database is running, so that copy may not restore. The dump is
    the database's backup.

You are notified once when a database's backups become overdue, and again
when it has been backed up again. Your provider is alerted at the same time
and sees the full error. If the reason shown is something you can fix in your
database — starting it, freeing space on your volume — fixing it lets the next
nightly backup succeed.

## Run a backup on demand

Want a fresh snapshot right now — say, before a risky change?

1. Click **Run backup now** (top right).
2. A progress window opens and tracks each part of the bundle — files,
   mailboxes, config, secrets — as it completes.

Closing that window does not stop the backup. It keeps running, and you can
open it again from **Tasks** in the page header, which lists anything still
in flight.

The finished bundle appears in the list, ready to restore from.

## Download a bundle

Each completed bundle has an **Export** action that downloads it as a
`tar.gz`. The download starts immediately and streams to disk, so a large
bundle does not have to fit in the browser first.

This is the whole bundle. The **GDPR** button described below is a different
thing: a smaller, encrypted export of personal data, and it only appears on
bundles that were created with one.

## Import a bundle you have

**Backups → Import bundle.**

If you hold a bundle archive — one you downloaded from here, or one your
previous host gave you in this format — you can put it back yourself.

Pick the file and the dialog uploads it, reads it, and then shows you exactly
what it contains before importing anything: which files and mailboxes it will
restore into your account, your remaining storage, and anything it cannot
bring in. Only then does it ask you to confirm.

The result is a normal bundle in your list, labelled **`manual-import`**. You
can browse it, restore from it, and download it again like any other.

If your archive was downloaded with a passphrase, you will be asked for it.

### What you can and cannot import

You can import your **files** and your **mailboxes**.

You cannot import the `config` or `secrets` parts of a bundle. Those hold
platform configuration and TLS private keys, and only an administrator can
restore them — ask your provider if you need them. The dialog lists them as
skipped rather than quietly leaving them out.

Mailboxes can only be imported for domains already added and verified on your
account. If a bundle contains mail for a domain you have not set up here, add
that domain first.

If an import fails, nothing is changed and your uploaded file is kept, so you
can simply try again without uploading it a second time.

## Restore from a bundle (the restore cart)

Restoring works like an online shopping cart: you browse a bundle, add the
exact items you want back to a cart, then run the restore.

1. On the **Backups** page, find a **completed** (or partial) bundle and click
   **Restore**.
2. The **Restore** page opens for that bundle. Browse it using the tabs on the
   left and **add** items to the cart on the right:

    | Tab | What you can restore |
    |---|---|
    | **Tables** | Specific account configuration tables. |
    | **Deployments** | One or more apps. |
    | **Domains** | Domain and routing settings. |
    | **Mailboxes** | Individual email accounts, by address. |
    | **Files** | Files and folders from your storage. |

3. When the cart has what you need, click **Execute cart**. A progress window
   opens: each item with its state, how long it has been running, and
   everything it reported. A cart with files in it first takes a safety
   snapshot, shown as its own step.
4. Items restore one at a time. If one fails, the cart pauses so you can review
   and retry — it won't silently skip ahead.
5. You can close the progress window: the restore keeps running. It is listed
   in the task center at the top of the panel, which opens the window again,
   and **View results** on the cart shows it once the restore is over.

!!! tip "Restore only what you need"
    You don't have to restore the whole account. If you only deleted one
    mailbox or one folder, add just that to the cart and leave everything else
    untouched.

!!! warning "Restoring overwrites current data"
    Restoring replaces the live version of whatever you restore with the copy
    from the bundle. Make sure you're restoring the right items from the right
    bundle. Undoing a restore (rollback) needs your provider's help — it isn't
    available in the tenant panel.

### Recent restore carts

The page shows your **Recent restore carts** with their status (done, executing,
failed) so you can see what you've restored lately.

**Click a cart to pick up where you left off.** A cart keeps whatever you had
selected, so if you were interrupted part-way through choosing items you do not
have to start again. A cart with nothing in it yet has nothing to reopen onto,
so it is not clickable.

**The bin icon discards a cart.** Only the selection is discarded — your backups
are untouched. A cart that is *currently restoring* cannot be deleted; wait for
it to finish. Abandoned carts are cleaned up automatically after 7 days, but you
do not have to wait for that.

## GDPR / data export

When a completed bundle includes a data export, a **GDPR** download button
(with a lock icon) appears in its row on the **Backups** page. Click it to
download an **encrypted** export of the bundle's personal data — useful for
data-portability or compliance requests.

---
verified: 2026.6.7
---

# Databases

A **database** is where an application stores its data — posts, products, users,
and so on. The **SQL Manager** (left menu) is a browser-based tool to create
databases, look inside tables, run queries, and move data in and out — no
desktop tools needed.

!!! abstract "How databases work here"
    First you **deploy a database engine** (MariaDB, PostgreSQL, MongoDB, Redis,
    or a SQLite file) from the catalog — see
    [Deployments & applications](deployments-and-applications.md). Then the SQL
    Manager connects to that running engine so you can manage the databases
    inside it. One engine can hold many databases.

## Pick a database to work with

1. Open **SQL Manager**.
2. At the top, choose the **deployment** (your database engine) from the
   selector. Only **running** engines can be selected.
3. In the left sidebar, pick the specific **Database** inside that engine.

For a SQLite-based app, the manager works directly on the SQLite file instead of
a server selector.

### If the database list, tables, or users cannot be read

When SQL Manager cannot read something from a running engine, it now shows the
error in place — with a **Retry** button on the database list — instead of an
empty list. An empty list means the engine really is empty; an error panel means
the engine could not be asked.

The most common cause is that the platform can no longer sign in to the engine
as its administrator. That happens when a database deployment is **deleted
without deleting its data and then re-created under the same name**: the new
deployment re-uses the old data folder, and database engines only accept a new
administrator password when they set up an empty one — so the old password stays
in force. Your data and your own database users are unaffected, and applications
using the database keep working; only the management tools are locked out.

!!! tip "Avoid this when replacing a database deployment"
    If you want a clean start, delete the deployment **and** its data, then
    re-create it. If you want to keep the data, keep the existing deployment
    rather than deleting and re-creating it under the same name.

If you hit this, contact your administrator — recovering it requires resetting
the engine's administrator password on the server, which briefly restarts the
database.

## Create a database and users

**Create a database**

In the sidebar next to the **Database** selector, click the **+** (Create
database) button, type a name, and click **Create**. To remove one, select it
and click the trash icon (this is permanent).

**Create a database user**

The sidebar also lists **Users** for the selected engine. To add one, enter a
username, pick which database it can access, and create it. The password is
generated **by the server** and **shown once** — copy it immediately. You can
also:

- **Regenerate password** for an existing user (also shown once).
- **Drop** a user to remove its access.

**Which database can it access?** The dropdown preselects a database, which is
usually what you want: an application needs one database and nothing else.
Choosing **All databases (full access to this server)** grants the user every
database on that engine instance, including ones you create later — convenient
for administration, more access than a single application should have.

!!! tip "If your application reports 'Access denied'"
    Check which of the two things is missing. `Access denied for user … to
    database …` means the user exists but has no rights on that database —
    recreate it with the right database selected, or grant access. `Access
    denied for user … (using password: YES)` means the password does not match:
    use **Regenerate password** and copy the new value, rather than creating the
    same user again — recreating an existing user does not change its password.

!!! warning "Save generated passwords right away"
    Generated database passwords are displayed a single time and can't be
    retrieved later. Copy and store them before closing the dialog. If you lose
    one, regenerate it (which changes the password).

## Browse, query, and edit data

With a database selected, the main area gives you:

- **Tables / Structure** (left sidebar) — click a table to **Browse** its rows,
  or view its **Structure** (columns and types). You can create and drop tables,
  and add or remove columns.
- **Browse** view — page through rows, sort by clicking a column, and edit
  individual rows: use the pencil, or double-click the row. Editing needs a
  table with a primary key.
- **Query (SQL)** view — type any SQL statement and run it. Results appear in a
  table below. This is the power-user tool; a typo in a `DELETE` or `DROP` can
  remove data, so be careful. After an `INSERT`, `UPDATE` or `DELETE` the panel
  shows how many rows the statement affected (the last one, when you run several).
  MariaDB and MySQL count only rows whose value changed: an `UPDATE` that sets a
  value a row already holds reports **0 rows affected**, and the value is still
  right. PostgreSQL and SQLite count every row the statement matched.

!!! tip "Not sure about SQL?"
    For everyday changes, use **Browse** to edit rows directly. Reach for the
    SQL console only when you know the statement you want to run.

## Import and export (dumps)

A **dump** is a single file containing a whole database — handy for backups or
moving a site between hosts.

**Export**

Click **Export**. The platform writes a dump file into your storage and tells
you the path; download it from the [File Manager](files-and-sftp.md).

**Import**

Use the **Import** menu to load a dump:

- **Direct upload** accepts a plain `.sql` file of any size. The file is
  transferred to your storage and imported from there, then removed — so large
  dumps work the same way small ones do.
- For compressed archives (`.gz`, `.tar`, `.zip`), first upload the file in the
  [File Manager](files-and-sftp.md), then choose **Import from File** and pick
  it.

!!! note "Changed in 2026.9"
    Direct upload previously sent the SQL inside the request body, where the
    platform's web firewall inspects it, and **any** dump was rejected there:
    a dump's ordinary contents (`DROP TABLE`, `INSERT … SELECT`) match the
    SQL-injection rules, so even a two-statement file was refused — size was
    never what triggered it. Dumps over **128 KB** additionally exceed the
    firewall's body-inspection limit.

    Uploads now take the same route as **Import from File**: the file is
    transferred as an opaque upload the firewall does not parse as SQL. Direct
    upload therefore works regardless of size or contents, and the old 50 MB
    limit is gone.

!!! warning "Imports overwrite"
    Importing a dump writes its contents into the selected database, replacing
    matching tables. Import into the right database — ideally export a backup
    first.

!!! note "Full-server dumps are refused"
    Export only your application database — for example
    `mariadb-dump --databases <name>` or `mysqldump <name>` (PostgreSQL:
    `pg_dump <name>`). A full-server dump (`--all-databases`, `pg_dumpall`)
    also carries the server's own `mysql` system schema or its roles; importing
    it would replace the server's user accounts, so every app on the database
    would lose its login. The import refuses such a file and names the line
    that triggered it, for example ``USE `mysql`;``, `CREATE USER …` or
    `GRANT …`. Create and manage users under **Database Users** instead.

## Connection details for your apps

Apps you install from the catalog are wired to their database automatically — you
don't normally enter connection details by hand. When you do need them (for a
custom app), the host, name, user, and password live in the **Configuration**
section of the database deployment's **Details** panel — see
[Deployments & applications](deployments-and-applications.md#the-details-panel).

## Restart a database engine

The database deployment's management window (open its **Details** panel, then
**Manage Database**) has **Restart Database**. A restart replaces the engine's pod rather
than restarting it in place, so the database — and every app that uses it — is
unavailable until the new pod is ready.

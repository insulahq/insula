# Cross-cluster tenant migration (R20)

> Move one or many tenants from **cluster A** to **cluster B** — with **no
> preparation on A**. Cluster B mounts A's tenant backup target read-only,
> lists the tenants it finds, and imports single/all. Each import re-creates the
> tenant from its newest off-site bundle (preserving the original id + namespace)
> and restores its data straight from A's target.

Audience: the operator standing up a new region, consolidating clusters, or
evacuating a cluster before decommission. UI: **Admin → Disaster Recovery →
Migrate Tenants**. API: `POST /api/v1/admin/migration/{list-tenants,import}`.

## How it works

A tenant's off-site bundle is **cluster-agnostic** — keyed by `bundleId` +
`meta.json.tenantId`, no cluster in the path. So cluster B can open A's bundles
directly given access to A's target; the tenant row, namespace, plan/region,
domains, and mailboxes are all reconstructed from `meta.json`. Nothing is written
to A — the source is mounted **read-only**.

The import reuses the DR recover engine (`recreateTenantFromBundle` + post-restore
reconcile of ingress / DKIM / workloads), pointed at the migration source target.

The restic parts of the restore — files, mailboxes, database dumps — are read
through a **source shim**: a temporary, read-only copy of the backup shim that
platform-api starts in `platform` (`backup-source-<id>`), bound to the source
target, and removes once no restore has used it for 30 minutes
(`backend/src/modules/backup-source-shim/`). Before it existed those Jobs went
through B's own shim, which serves only the target B's `tenant` class is bound
to — so they found the files and mail only when B's tenant backups were bound to
A's target. Each bundle row names its target (`backup_jobs.target_config_id`),
and any bundle on a target other than the bound one is read this way — an
archive from before a target switch too.

## Prerequisites

- **B can reach A's target.** A tenant bundle target (S3 or SFTP) that A wrote to,
  reachable from B with A's credentials. Two ways to give B access:
  - **Existing cluster B:** add A's target as a backup config on B (Admin →
    Backups → Targets → New), using A's endpoint/bucket/prefix + credentials. You
    do **not** need to assign it as B's backup destination; it's only read here.
  - **Fresh cluster B (cross-node DR):** bootstrap B from A's age-encrypted
    secrets bundle — it carries A's target coordinates, so the target is already
    present. (This is the same secrets-bundle path used by the tenant-restore DR
    drill.)
- Each tenant you migrate must have at least one **completed** bundle on that
  target (`status: completed`).
- Plan + region ids referenced by A's tenants must **exist on B** (seed the same
  catalog/plans/regions first — the import fails fast with a clear error if a
  plan/region id is missing, rather than a raw FK error). The plans only need to
  **exist** (FK) — their **parameters need not match A's**: the bundle captures
  each tenant's resolved effective quotas and the import pins them as explicit
  overrides, so resources are preserved regardless of B's plan definitions.

## Migrate (UI)

1. **Admin → Disaster Recovery → Migrate Tenants.**
2. **Source target:** pick the backup config that points at A's target (or paste
   its config id). It is used read-only — no writes to A. The bundles B registers
   from it are never deleted there either: B does not write to a target its
   tenant backups are not bound to.
3. **List tenants:** B scans the target and lists every tenant it finds — name,
   primary email, newest bundle, size, components. A tenant that **already
   exists on B** is shown but not selectable (it would be skipped to avoid an
   overwrite).
4. **Select** the tenants to import (or choose *import all discovered*).
5. **Preview (dry-run)** shows exactly what would be imported / skipped.
6. **Import.** Each tenant is re-created from its newest bundle and its data is
   restored. The per-tenant results table shows recreated / status / any error.

## Migrate (API)

```bash
# 1. list tenants on the mounted source target
curl -sk -X POST "$B/api/v1/admin/migration/list-tenants" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"targetConfigId":"<A-target-config-id-on-B>"}'

# 2. import selected (or scope:"all")
curl -sk -X POST "$B/api/v1/admin/migration/import" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"targetConfigId":"<id>","scope":"selected","tenantIds":["<t1>","<t2>"],"dryRun":false}'
```

`dryRun:true` resolves the target set + presence without importing.

## After import — cutover + decommission (operator)

The import restores the tenant on B, but the platform will not steal traffic from
a live A automatically. Finish the move deliberately:

1. **Verify on B:** the tenant is `active`, its site loads, mailboxes present.
2. **DNS cutover:** re-point the tenant's routes so traffic lands on B. Each
   route resolves with `A`/`AAAA` records straight at the ingress IP(s), so set
   `ingress_default_ipv4/6` to **B's ingress IP** and run **Refresh route DNS**
   (`POST …/refresh-route-dns`) for the domain — that rewrites every route's
   A/AAAA (apex, subdomain, wildcard) to B's address at your provider group.
3. **Mail:** if the domain's DNS moved, re-publish MX + the DKIM/SPF records for
   B (the import regenerates DKIM; the records must be served from the new DNS).
4. **Decommission on A:** once B is serving and verified, delete the tenant on A
   (Admin → Tenants → delete). This frees A's namespace + resources. A's off-site
   **bundles are retained** (the delete cascade only drops A's local rows) — prune
   them from the target manually if you want the storage back.

## Preconditions to check BEFORE you start

- **Every tenant you intend to move has a bundle with `status: completed`.** A
  `partial` bundle is a FAILED capture, not a usable one — `meta.json` is the
  commit marker and is written last, so a bundle without it restores nothing.
  Check per tenant, not in aggregate.
- **B is bootstrapped from A's age-encrypted secrets bundle** (or has A's
  `PLATFORM_ENCRYPTION_KEY` set). Each tenant's backup repository is encrypted
  with a password derived from that key, so with another key no files, mail or
  databases can be restored. The preview opens every selected tenant's repository
  and says so; the import refuses (409 `MIGRATION_ENCRYPTION_KEY_MISMATCH`)
  before it creates anything. There is no override: leave the affected tenants
  out, or give B the key. Do the latter only on a new cluster — a changed key
  makes B's own backups and stored credentials unreadable. "Not verified" means a
  bundle holds no files, mail or databases, or could not be read just then.
- **B has the same plan + region ids seeded.** The import fails fast on a missing
  id rather than emitting a raw FK error, but it fails the whole tenant.

## Residual gaps (surfaced, operator-actionable)

- **Add-on databases are restored as files, not replayed from their dump.**
  This is the one to read twice. `dr-recover/recreate.ts` restores exactly
  `['config', 'files', 'mailboxes', 'secrets']` — the `databases-by-id` restore
  executor is **not** in that list, and the migration import reuses the same
  engine. Consequences:
  - Tenant databases live *inside* the tenant PVC under a
    `databases/<name>-<suffix>` subPath, so the `files` component does carry
    their on-disk data directory. It is a **file-by-file copy of a running
    database**, taken over minutes with no volume snapshot — not even
    crash-consistent, so it may not come up at all. The dump is what to rely on.
  - The ADR-047 pre-capture hook *does* write a clean logical dump
    (`predump-<db>-<bundleId>.sql`) into the same PVC, and it is restored
    alongside the files — but **nothing replays it automatically.**
  - **What to do:** after the import, for each tenant with an add-on database,
    run a restore cart containing a `databases-by-id` item (`{ kind: 'all' }`)
    against the same bundle. It `find`s the predump on the PVC and imports it
    into the running DB pod. It SKIPS gracefully when the DB workload is not
    running, so re-deploy the database workload first.
  - Streamlining this — folding `databases-by-id` into the recreate engine so a
    migrated tenant needs no follow-up step — is tracked as **R25**.
- **Cross-region DNS:** if B uses a different `ingress_base_domain`, the CNAME
  chain target differs — update client CNAMEs, not just the ingress A record.
- **Secrets re-encryption:** TLS/secret material in a bundle is encrypted with
  **A's** `PLATFORM_ENCRYPTION_KEY`. The key check above covers it for every
  bundle with files, mail or databases. For one without (configuration only) and
  another key on B, secrets that can't be decrypted are surfaced as a residual
  gap — re-enter them on B (or re-issue certs via cert-manager).
- **Mail send-readiness is not re-established by the import.** The mailboxes
  restore auto-heals the Stalwart domain + principals, so mail is *delivered*
  and mail login works, but DKIM signing and mail DNS (MX/SPF/DKIM/DMARC) are
  not regenerated. Re-enable each email domain on B to restore outbound
  signing, then re-verify DNS. (`recreate.ts` surfaces this as a residual gap
  on every run — it is expected, not a failure.)
- **CIFS/SMB source:** the read-only mount uses the direct S3/SFTP store. A CIFS
  source is reached via the shim; assign it to a spare shim class if needed.

## Verify

`scripts/integration-migration-e2e.sh` proves the core end-to-end on one cluster:
capture a probe tenant's bundle → delete the tenant fully → `list-tenants`
surfaces it (alreadyPresent=false) → with the repository under another key,
the preview reports it and `import` refuses → with the right key, `import` re-creates it from the off-site
bundle with no local row → namespace back + site file SHA matches. DEV-validated
2026-07-08.

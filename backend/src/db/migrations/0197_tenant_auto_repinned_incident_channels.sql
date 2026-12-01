-- admin.tenant_auto_repinned: store the channels of its new class.
--
-- The category was class `ambient` ("the reader was there"), which stores
-- default_channels = {in_app}. An automatic re-pin happens unattended, usually
-- at night, and restarts every app of the tenant on another node, so it is now
-- class `incident` (in_app + email + ntfy), like admin.tenant_storage_failover.
-- Production: a tenant was moved at night and the only notice of it was an
-- in-app one. The category seeder never overwrites an existing row
-- (default_channels is operator-editable), so a database that already seeded
-- the old value keeps it without this.
--
-- Touches ONLY that exact first-seed value: an operator who edited the
-- channels since keeps their choice, and a fresh install (no row yet) is a
-- no-op — the seeder inserts the new value after migrations run.
UPDATE "notification_categories"
   SET "default_channels" = ARRAY['in_app', 'email', 'ntfy']::text[],
       "updated_at" = now()
 WHERE "id" = 'admin.tenant_auto_repinned'
   AND "default_channels" = ARRAY['in_app']::text[];

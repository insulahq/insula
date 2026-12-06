-- tenant_storage_failovers: when the salvage was announced.
--
-- A salvage of a server outage is recorded but not announced, and a volume
-- salvaged again within the hour is not announced again
-- (tenant-placement/failover-notice.ts). "Again" must mean "after a salvage
-- the operator was told about": counted against every recorded salvage, a
-- held one would hide the next real one, and a run of repeats would hide each
-- other for good.
--
--   announced_at   when its notice was sent; NULL = recorded only.
--
-- Every salvage recorded before this was announced when fresh, so each is
-- marked as announced at the time it was detected.
ALTER TABLE "tenant_storage_failovers" ADD COLUMN IF NOT EXISTS "announced_at" timestamp with time zone;
UPDATE "tenant_storage_failovers"
   SET "announced_at" = "detected_at"
 WHERE "announced_at" IS NULL;

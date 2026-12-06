-- tenant_workload_health_events: count only the time a workload was DOWN
-- towards the grace window.
--
-- A workload that breaks again within the hour continues its episode (heal
-- budget, notify ladder and start kept), so a flapping workload still reaches
-- the window. The start being kept also counted the time it ran in between
-- as outage. Lab DEV: a container refused for two minutes ran again for four
-- and a half, was refused again, and "workloads down" went out a minute and a
-- half into the second refusal, reporting eight minutes down.
--
--   up_between_seconds   the time the workload was available between the
--                        breaks of this episode. The grace gate and the
--                        minutes shown subtract it; first_seen_at stays the
--                        start of the first break. 0 for a fresh episode.
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "up_between_seconds" integer DEFAULT 0 NOT NULL;

-- One outage of a custom container, one notice (custom-deployments/
-- failure-notice.ts): "Custom deployment failed" and "workloads down" each
-- stay quiet only when the other one REACHED its reader during the current
-- break. Muted, rate-limited, failed or deduplicated copies reach nobody.
--
--   down_since       when the current break began: first_seen_at for the
--                    first, the relapse for a later one. NULL on rows from
--                    before this column: read as first_seen_at.
--   told_admin_at    when this episode's own "workloads down" last reached an
--   told_tenant_at   operator / the tenant (a delivery sent or queued). A
--                    first alert held back for the container's failure
--                    notice sets neither.
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "down_since" timestamp with time zone;
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "told_admin_at" timestamp with time zone;
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "told_tenant_at" timestamp with time zone;

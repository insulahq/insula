-- tenant_workload_health_events: report a recovery the way its outage was
-- reported.
--
-- The "running again" notice was sent per tick from the episode's CURRENT
-- state. When a server came back, the episodes it had taken down changed
-- reason (node_down -> the volume re-attaching) and restarted their clock, so
-- the recovery was grouped per tenant instead of per server, and reported
-- "after 1-2 min" for an outage of two hours. Workloads of one tenant that
-- came back a tick apart got one notice each.
--
--   announced_group      the group key the down alert went out under
--                        (`node:<name>` or `tenant:<id>`), set once.
--   announced_since      the outage start that alert reported.
--   recovery_notified_at when its "running again" was announced. NULL on a
--                        cleared, announced episode = still to announce.
--
-- Every episode already cleared was announced (or deliberately not) by the
-- code before this one, so it is marked done: none is announced twice.
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "announced_group" varchar(300);
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "announced_since" timestamp with time zone;
ALTER TABLE "tenant_workload_health_events" ADD COLUMN IF NOT EXISTS "recovery_notified_at" timestamp with time zone;
UPDATE "tenant_workload_health_events"
   SET "recovery_notified_at" = "cleared_at"
 WHERE "cleared_at" IS NOT NULL AND "recovery_notified_at" IS NULL;

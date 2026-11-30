-- Tenant volume snapshots are kept 30 days by default on a new install; the
-- default was 48 hours. A snapshot is the tenant's undo point before a risky
-- change, and a problem that change caused may show up only weeks later.
--
-- DEFAULT ONLY: an existing install keeps its value. A migration can't tell
-- an admin's deliberate 48 from the old default, and 30 days holds about
-- fifteen times the changed blocks on each Longhorn replica, outside the
-- tenant's disk limit. An admin sets it under Platform -> Limits & Regional
-- -> Snapshot Retention (1 hour to 30 days). The system_settings row is
-- created by the seed after the migrations have run, so a new install takes
-- this default.
ALTER TABLE system_settings
  ALTER COLUMN snapshot_expiry_hours SET DEFAULT 720;

-- Why a standby node's mail copy is not being refreshed. The copier
-- (standby-replicate.sh) reported only successful passes, so the standby
-- alert could say how old a copy was but not why: a file the rsync
-- publisher could not read failed every pass for an hour before anyone
-- read the copier's log. A pass that leaves the copy as it was now posts
-- its reason to POST /internal/mail/standby-replicate-failure.
--
-- Shape: {nodeName: {reason, at, since, passes}} — the latest failed pass
-- (`at`: when it reported), and the copier's count of the passes failing in
-- a row and when the first of them failed. The node's next successful
-- report removes its entry.
ALTER TABLE system_settings
  ADD COLUMN IF NOT EXISTS mail_standby_failures jsonb;

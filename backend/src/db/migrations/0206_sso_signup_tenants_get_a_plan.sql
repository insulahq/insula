-- A tenant created by an SSO sign-up was stored with the plan and the region
-- 'default'. Neither exists, so the tenant had no limits, no price and no plan
-- to provision it on. New ones now get the cheapest active plan and the region
-- of the SYSTEM tenant; this gives the same to the ones that are there.
--
-- Idempotent: only rows that still say 'default' without such a plan or region.
UPDATE tenants t
SET plan_id = (SELECT p.id FROM hosting_plans p WHERE p.status = 'active' ORDER BY p.monthly_price_usd, p.code LIMIT 1)
WHERE t.plan_id = 'default'
  AND NOT EXISTS (SELECT 1 FROM hosting_plans p WHERE p.id = 'default')
  AND EXISTS (SELECT 1 FROM hosting_plans p WHERE p.status = 'active');

UPDATE tenants t
SET region_id = COALESCE(
  (SELECT r.id FROM tenants s JOIN regions r ON r.id = s.region_id WHERE s.is_system LIMIT 1),
  (SELECT r.id FROM regions r ORDER BY r.code LIMIT 1))
WHERE t.region_id = 'default'
  AND NOT EXISTS (SELECT 1 FROM regions r WHERE r.id = 'default')
  AND EXISTS (SELECT 1 FROM regions r);

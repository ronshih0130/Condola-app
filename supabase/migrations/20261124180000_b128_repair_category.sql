-- B-128 / TEN-56-AC11 / Round 25 O6 A: optional Brand 3.0 repair category.
-- Keep the legacy category enum, existing rows and privileges unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.maintenance_tickets
  ADD COLUMN repair_category text
  CONSTRAINT maintenance_tickets_repair_category_check
  CHECK (repair_category IS NULL OR repair_category IN ('漏水', '電力', '冷氣', '熱水器', '門鎖', '其他'));

COMMIT;

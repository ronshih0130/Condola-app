-- B-001 slice B001-S3-flags: every Brand 3.0 organization also carries org-level brand_v2 (Codex r4 finding S3-R12;
-- Ron PR-073 (a) and PR-075, hub DECISIONS 2026-11-23). Design: condola-hub
-- 20-build/receipts/b001-s3-flags/design-note-r1.md (starts from 20-build/receipts/b001-s3/design-note-r3.md section 9).
--
-- The rule, NULL-safe. "True" means the JSON boolean true and nothing else: a missing key, a JSON null, a string
-- "true", a number or an object is NOT true.
--   brand_v3 is true  =>  brand_v2 is true
-- The r3 draft (CHECK (NOT (v3 = 'true') OR v2 = 'true')) evaluated to NULL when brand_v2 was absent, and a NULL CHECK
-- passes. Here both sides use IS [NOT] DISTINCT FROM, so the expression is never NULL.
--
-- 1. Backfill. An existing organization with brand_v3 true and brand_v2 not true gets brand_v2 = true (Ron 2026-11-23:
--    v2 is used only by internal test orgs; 「all user will use v3 in the future」). Both deployed Workers set env
--    BRAND_V2=true (wrangler.jsonc staging and production), so the app's effective 3.0 ((env BRAND_V2 OR org brand_v2)
--    AND org brand_v3) is unchanged for every backfilled row there. SQL gates that read only org flags now agree with
--    the app for those rows. Only the brand_v2 key is written; every other key is kept. Triggers on the backfill UPDATE:
--    the generic trg_organizations_updated_at (updated_at = now()) and trg_organizations_audit (one audit_log row per
--    backfilled org: table organizations, action update, changed_cols {feature_flags}, old/new row, and the reason set
--    below). b028_attempt_org_transition (UPDATE OF feature_flags) has a WHEN on notification_delivery_v2, which is not
--    changed, so it does not fire. No notification, event or delivery row is written.
-- 2. CHECK organizations_brand_v3_needs_v2, added VALID after the backfill (the table is small; the scan runs under
--    the ACCESS EXCLUSIVE lock taken first, so no row can slip in between the backfill and the check).
-- 3. app.org_brand_v3_effective(p_org): true only when both org flags are JSON boolean true; false for a missing
--    organization. Reads no environment and no session setting. With the CHECK in place it equals "org brand_v3 is
--    true", which is the app's effective 3.0 on every deployed Worker. Later e-sign and paper code keys on it.
--    SQL STABLE SECURITY DEFINER, pinned search_path, EXECUTE for service_role only.
-- No table, column, grant or other flag change. Flags stay as they are (no flag is turned on). 0 outbound.
-- Sorts after 20261123130000_b001_s1_void_actor.sql (and after B-011 S1a's 20261123160000 if that lands first).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

LOCK TABLE public.organizations IN ACCESS EXCLUSIVE MODE;

-- b001s3f:backfill-and-check:begin (b001-s3-brand-flags.integration.test.ts replays this block on synthetic rows)
SELECT set_config('app.change_reason', 'B001-S3-flags: brand_v2 backfill on brand_v3 orgs (Ron PR-073 a)', true);
DO $$
DECLARE v_n bigint;
BEGIN
  UPDATE public.organizations
     SET feature_flags = feature_flags || '{"brand_v2": true}'::jsonb
   WHERE (feature_flags->'brand_v3') IS NOT DISTINCT FROM 'true'::jsonb
     AND (feature_flags->'brand_v2') IS DISTINCT FROM 'true'::jsonb;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RAISE NOTICE 'B001-S3-flags: brand_v2 backfilled on % organization(s) with brand_v3 true', v_n;
END $$;

ALTER TABLE public.organizations ADD CONSTRAINT organizations_brand_v3_needs_v2
  CHECK ((feature_flags->'brand_v3') IS DISTINCT FROM 'true'::jsonb
         OR (feature_flags->'brand_v2') IS NOT DISTINCT FROM 'true'::jsonb);
-- b001s3f:backfill-and-check:end

CREATE FUNCTION app.org_brand_v3_effective(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organizations o
     WHERE o.id = p_org
       AND (o.feature_flags->'brand_v2') IS NOT DISTINCT FROM 'true'::jsonb
       AND (o.feature_flags->'brand_v3') IS NOT DISTINCT FROM 'true'::jsonb)
$$;
REVOKE ALL ON FUNCTION app.org_brand_v3_effective(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.org_brand_v3_effective(uuid) TO service_role;
COMMENT ON FUNCTION app.org_brand_v3_effective(uuid) IS
  'B001-S3-flags: true only when the organization''s feature_flags brand_v2 and brand_v3 are both JSON boolean true.';

COMMIT;

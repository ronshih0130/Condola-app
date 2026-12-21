-- B-074 / MGT-143-AC4 (CoS 12/21): the staff record-money list offers a lease only when recordPayment
-- would accept a new manager_entry payment on it. One new read-only boolean. No trigger, table, policy,
-- existing function, existing grant or server refusal changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Caller: auth.uid() under the pinned org (app.active_org_id), through app.has_role, the same check as
-- the payments INSERT policy (team_insert, admin/manager/accountant). Anyone else, a lease outside
-- p_org or a missing lease reads false, without an error.
-- Decision, per branch, as the writer makes it for a NEW confirmed manager_entry payment:
--   MGT-176 ON: app.m176_capture_payment_attribution() records the effective account's collector and
--     refuses an owner one (M1763 with B-010 OFF; with B-010 ON app.b010_payment_collector() returns
--     that attribution and recordPayment refuses). Same join, including an override with no row.
--   MGT-176 OFF, B-010 OFF: recordPayment does not read the collector (same gate as
--     app.b010_lock_payment_context).
--   MGT-176 OFF, B-010 ON: app.m176_payment_collector() reads the legacy per-lease row for a confirmed
--     payment and answers 'management' when there is none.
CREATE FUNCTION app.b074_can_record_money(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, app
AS $$
  SELECT coalesce((
    SELECT CASE
      WHEN app.m176_enabled(l.org_id) THEN b.owner_contact_id IS NULL
      WHEN NOT EXISTS (
        SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key = 'payment_results_v2'
         WHERE o.id = l.org_id AND o.feature_flags->'payment_results_v2' = 'true'::jsonb
           AND f.value->'enabled' = 'true'::jsonb
           AND pg_catalog.jsonb_typeof(f.value->'allowed_org_ids') = 'array'
           AND f.value->'allowed_org_ids' @> pg_catalog.jsonb_build_array(o.id::text)
      ) THEN true
      ELSE coalesce((
        SELECT lc.collector FROM app.b010_lease_collectors lc
         WHERE lc.org_id = l.org_id AND lc.lease_id = l.id
      ), 'management') = 'management'
    END
      FROM public.leases l
      LEFT JOIN public.bank_accounts b ON b.org_id = l.org_id
       AND b.id = coalesce(l.payee_bank_account_id, app.m176_default(l.org_id))
     WHERE l.org_id = p_org AND l.id = p_lease
       AND app.has_role(p_org, ARRAY['admin', 'manager', 'accountant']::public.org_role[])
  ), false)
$$;

REVOKE ALL ON FUNCTION app.b074_can_record_money(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app.b074_can_record_money(uuid, uuid) TO authenticated, service_role;
COMMIT;

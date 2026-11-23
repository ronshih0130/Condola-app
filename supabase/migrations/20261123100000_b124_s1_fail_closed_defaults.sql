-- Version 20261123100000.
-- B-124 S1 fix-forward (#300 follow-up; MGT-157-AC6, CAP-M-09). Staging and the 11/23 pinned
-- list already applied 20261121200000_b124_lease_end_dunning_stop.sql, so this file does not
-- edit that migration. Two review blockers on merge SHA c0448dd1:
--   1. Default-drift is fail-closed. The S1 metadata pin used only
--      pg_get_function_identity_arguments, which omits argument defaults, so a later default
--      could sneak in. This migration re-reads the three live functions and also pins
--      pg_get_function_arguments and pg_get_expr(proargdefaults). Drift aborts the rewrite.
--   2. Caller-date rule. The approved predicate uses D = the later of the caller's instant and
--      clock_timestamp(), both as the organization's local date (same form as
--      app.b010_schedule_rent). S1 wrote that form into b010_schedule_rent, but
--      b028_claim_scheduled and b037_event_reason used e.local_date. This rewrite substitutes
--      the caller date (p_instant) in those two predicates.
-- AC6 is unchanged: automatic reminders still stop once the move-out date has passed; a
-- manager can still send a manual reminder (app.b010_manual_reminder is not rewritten);
-- unpaid invoices stay payable and are never auto-voided (no invoice write). In
-- b028_claim_scheduled the move-out predicate sits in the same WHERE as
-- (p_instant AT TIME ZONE organization.timezone)::date = e.local_date, so a claim that
-- would send is equivalent before and after. In b037_event_reason the stale_day check
-- (p_instant local date IS DISTINCT FROM e.local_date) still refuses a send when the
-- dates differ; only the reason code for a call that would not send can change
-- (terminated vs stale_day). Zero outbound. No table, column, grant, flag or data change.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- B-124 S1 fix-forward begin
DO $b124$
DECLARE
  v_meta_sql constant text := $q$
    SELECT jsonb_build_object(
      'secdef', p.prosecdef, 'strict', p.proisstrict, 'leakproof', p.proleakproof,
      'parallel', p.proparallel, 'volatile', p.provolatile, 'cost', p.procost, 'rows', p.prorows,
      'retset', p.proretset, 'kind', p.prokind, 'config', to_jsonb(p.proconfig),
      'rettype', p.prorettype::regtype::text, 'args', pg_get_function_identity_arguments(p.oid),
      'args_full', pg_get_function_arguments(p.oid),
      'argdefaults', coalesce(pg_get_expr(p.proargdefaults, 0), ''),
      'lang', (SELECT l.lanname FROM pg_catalog.pg_language l WHERE l.oid = p.prolang),
      'grants', coalesce((SELECT jsonb_agg(g ORDER BY g) FROM (
          SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type
                 || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END AS g
            FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           WHERE a.grantee <> p.proowner) x), '[]'::jsonb))
      FROM pg_catalog.pg_proc p WHERE p.oid = $1
  $q$;
  v_targets constant jsonb := jsonb_build_array(
    jsonb_build_object(
      'sig', 'app.b010_schedule_rent(uuid,uuid,timestamp with time zone)',
      'pre', 'f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5',
      'post', 'f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5',
      'old_cond', 'greatest((p_instant AT TIME ZONE o.timezone)::date, (clock_timestamp() AT TIME ZONE o.timezone)::date)',
      'new_cond', 'greatest((p_instant AT TIME ZONE o.timezone)::date, (clock_timestamp() AT TIME ZONE o.timezone)::date)',
      'meta', jsonb_build_object('secdef', true, 'strict', false, 'leakproof', false, 'parallel', 'u',
        'volatile', 'v', 'cost', 100, 'rows', 0, 'retset', false, 'kind', 'f',
        'config', jsonb_build_array('search_path=pg_catalog, public, app'), 'rettype', 'uuid',
        'args', 'p_org uuid, p_invoice uuid, p_instant timestamp with time zone',
        'args_full', 'p_org uuid, p_invoice uuid, p_instant timestamp with time zone',
        'argdefaults', '', 'lang', 'plpgsql',
        'grants', jsonb_build_array('service_role:EXECUTE'))),
    jsonb_build_object(
      'sig', 'app.b028_claim_scheduled(uuid,uuid,uuid[],timestamp with time zone)',
      'pre', 'ee7d68bb495ddb4e246d9a1a6f54a15e2aede17bf22c9c9f18e39497d2630450',
      'post', 'e41f7da24868ff306667dc680c608718210f9df8f0f7b7d09fca0d8c215622ea',
      'old_cond', 'greatest(e.local_date, (clock_timestamp() AT TIME ZONE organization.timezone)::date)',
      'new_cond', 'greatest((p_instant AT TIME ZONE organization.timezone)::date, (clock_timestamp() AT TIME ZONE organization.timezone)::date)',
      'meta', jsonb_build_object('secdef', true, 'strict', false, 'leakproof', false, 'parallel', 'u',
        'volatile', 'v', 'cost', 100, 'rows', 1000, 'retset', true, 'kind', 'f',
        'config', jsonb_build_array('search_path=pg_catalog, public, app'), 'rettype', 'record',
        'args', 'p_org uuid, p_event uuid, p_exclude uuid[], p_instant timestamp with time zone',
        'args_full', 'p_org uuid, p_event uuid, p_exclude uuid[], p_instant timestamp with time zone',
        'argdefaults', '', 'lang', 'plpgsql',
        'grants', jsonb_build_array('service_role:EXECUTE'))),
    jsonb_build_object(
      'sig', 'app.b037_event_reason(uuid,uuid,timestamp with time zone)',
      'pre', '60252fa36cb114d36a4782b8c5039a87b56d7eff4fdd6670fae44cf3d332ca69',
      'post', '37762cc66269f8381c0ee4a17621afc8f675a3af250d6f8ece408906557f7620',
      'old_cond', 'greatest(e.local_date, (SELECT (clock_timestamp() AT TIME ZONE z.name)::date FROM pg_catalog.pg_timezone_names z WHERE z.name=v_tz))',
      'new_cond', 'greatest((p_instant AT TIME ZONE v_tz)::date, (SELECT (clock_timestamp() AT TIME ZONE z.name)::date FROM pg_catalog.pg_timezone_names z WHERE z.name=v_tz))',
      'meta', jsonb_build_object('secdef', true, 'strict', false, 'leakproof', false, 'parallel', 'u',
        'volatile', 'v', 'cost', 100, 'rows', 0, 'retset', false, 'kind', 'f',
        'config', jsonb_build_array('search_path=pg_catalog, public, app, pg_temp', 'lock_timeout=2s'), 'rettype', 'text',
        'args', 'p_org uuid, p_event uuid, p_instant timestamp with time zone',
        'args_full', 'p_org uuid, p_event uuid, p_instant timestamp with time zone',
        'argdefaults', '', 'lang', 'plpgsql',
        'grants', '[]'::jsonb)));
  t jsonb; v_sig text; v_oid oid; v_src text; v_src_after text; v_def text; v_owner oid; v_owner_after oid;
  v_meta jsonb; v_meta_after jsonb; v_old text; v_new text;
BEGIN
  FOR t IN SELECT x.value FROM jsonb_array_elements(v_targets) WITH ORDINALITY AS x(value, ord) ORDER BY x.ord LOOP
    v_sig := t->>'sig';
    v_old := t->>'old_cond';
    v_new := t->>'new_cond';
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: % is missing', v_sig;
    END IF;
    v_oid := to_regprocedure(v_sig)::oid;
    SELECT p.prosrc, p.proowner INTO v_src, v_owner FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
    EXECUTE v_meta_sql INTO v_meta USING v_oid;
    IF v_owner IS DISTINCT FROM (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: reviewed preimage mismatch for % (owner %)', v_sig, v_owner::regrole;
    END IF;
    IF encode(sha256(convert_to(v_src, 'UTF8')), 'hex') IS DISTINCT FROM t->>'pre' THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: reviewed preimage mismatch for % (body)', v_sig;
    END IF;
    IF v_meta IS DISTINCT FROM t->'meta' THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: reviewed preimage mismatch for % (metadata %)', v_sig, v_meta;
    END IF;
    -- Identity arguments omit defaults; args_full / argdefaults must already have matched meta.
    -- Abort clearly if a default is present even if a future editor dropped those keys.
    IF (t->'meta'->>'argdefaults') IS DISTINCT FROM ''
       OR (t->'meta'->>'args') IS DISTINCT FROM (t->'meta'->>'args_full') THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: reviewed metadata for % pins a default; refuse to apply', v_sig;
    END IF;
    IF (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old) <> 1 THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: unexpected body shape for %', v_sig;
    END IF;
    v_def := pg_get_functiondef(v_oid);
    IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: unexpected definition shape for %', v_sig;
    END IF;
    IF v_old IS DISTINCT FROM v_new THEN
      EXECUTE replace(v_def, v_old, v_new);
    END IF;
    SELECT p.prosrc, p.proowner INTO v_src_after, v_owner_after FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
    EXECUTE v_meta_sql INTO v_meta_after USING v_oid;
    IF v_src_after IS DISTINCT FROM replace(v_src, v_old, v_new)
       OR encode(sha256(convert_to(v_src_after, 'UTF8')), 'hex') IS DISTINCT FROM t->>'post'
       OR v_meta_after IS DISTINCT FROM v_meta
       OR v_owner_after IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'B-124 S1 fix-forward: post-image check failed for %', v_sig;
    END IF;
  END LOOP;
END
$b124$;
-- B-124 S1 fix-forward end

COMMIT;

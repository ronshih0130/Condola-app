-- Version 20261121200000.
-- B-124 S1 (LPQ-50; MGT-157-AC1/AC5/AC6): automatic rent reminders stop after a lease ends.
-- Ron 2026-11-22: a move-out stops reminders only after the move-out date has passed, in the
-- organization's own calendar (Q4); pre-due rent_due reminders follow the same rule (Q5); a
-- holdover with no move-out keeps reminders (Q6). PR-055 (a): no new lock, a read-only
-- predicate with a fresh date at each decision. PR-057 (a): the legacy claim fence
-- (app.b010_fence_legacy_reminders) is NOT changed; the reviewed preimages are pinned by hash.
--
-- What this does: CREATE OR REPLACE of three existing functions from their live definitions,
-- adding one predicate after the single `l.terminated_on IS NULL` in each:
--   app.b010_schedule_rent    (v2 producer)
--   app.b028_claim_scheduled  (v2 capture claim)
--   app.b037_event_reason     (LINE claim and prepare)
-- The predicate is `moved_out_on IS NULL OR moved_out_on >= D`, where D is the later of the
-- caller's instant and clock_timestamp(), both as the organization's local date. The later date
-- can only stop more. It references only aliases and variables already in scope at that statement
-- (plus the catalog view pg_timezone_names in b037_event_reason). No lock statement, table,
-- column, grant, flag or data change. Zero outbound.
--
-- Fail closed: for each function, before rewriting, the stored body (prosrc) must hash to the
-- reviewed preimage and the behaviour-relevant pg_proc metadata must equal the reviewed values
-- (security definer, STRICT, leakproof, parallel, volatility, cost, rows, set-returning, kind,
-- SET clauses, return type, arguments, language, non-owner grants), and the owner must be the
-- role applying this migration (current_user; it created these SECURITY DEFINER functions, and a
-- different owner changes whose privileges they run with). After rewriting, the body
-- must equal the preimage plus the predicate exactly, hash to the reviewed post-image, and keep
-- the same metadata and owner. Any drift since review (an alias rename, STRICT, a new grant)
-- aborts the migration instead of patching it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- B-124 patch begin
DO $b124$
DECLARE
  v_needle constant text := 'l.terminated_on IS NULL';
  v_meta_sql constant text := $q$
    SELECT jsonb_build_object(
      'secdef', p.prosecdef, 'strict', p.proisstrict, 'leakproof', p.proleakproof,
      'parallel', p.proparallel, 'volatile', p.provolatile, 'cost', p.procost, 'rows', p.prorows,
      'retset', p.proretset, 'kind', p.prokind, 'config', to_jsonb(p.proconfig),
      'rettype', p.prorettype::regtype::text, 'args', pg_get_function_identity_arguments(p.oid),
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
      'pre', '646a70dafa00a728a3cfe4a76e6549b708a079c65a759afdc55cfcb7fd19fa3b',
      'post', 'f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5',
      'cond', '(l.moved_out_on IS NULL OR l.moved_out_on >= greatest((p_instant AT TIME ZONE o.timezone)::date, (clock_timestamp() AT TIME ZONE o.timezone)::date))',
      'meta', jsonb_build_object('secdef', true, 'strict', false, 'leakproof', false, 'parallel', 'u',
        'volatile', 'v', 'cost', 100, 'rows', 0, 'retset', false, 'kind', 'f',
        'config', jsonb_build_array('search_path=pg_catalog, public, app'), 'rettype', 'uuid',
        'args', 'p_org uuid, p_invoice uuid, p_instant timestamp with time zone', 'lang', 'plpgsql',
        'grants', jsonb_build_array('service_role:EXECUTE'))),
    jsonb_build_object(
      'sig', 'app.b028_claim_scheduled(uuid,uuid,uuid[],timestamp with time zone)',
      'pre', '2f298e0357fffb509e1462d13dfa507d57a341796ac4e239281c07235c9a61ee',
      'post', 'ee7d68bb495ddb4e246d9a1a6f54a15e2aede17bf22c9c9f18e39497d2630450',
      'cond', '(l.moved_out_on IS NULL OR l.moved_out_on >= greatest(e.local_date, (clock_timestamp() AT TIME ZONE organization.timezone)::date))',
      'meta', jsonb_build_object('secdef', true, 'strict', false, 'leakproof', false, 'parallel', 'u',
        'volatile', 'v', 'cost', 100, 'rows', 1000, 'retset', true, 'kind', 'f',
        'config', jsonb_build_array('search_path=pg_catalog, public, app'), 'rettype', 'record',
        'args', 'p_org uuid, p_event uuid, p_exclude uuid[], p_instant timestamp with time zone', 'lang', 'plpgsql',
        'grants', jsonb_build_array('service_role:EXECUTE'))),
    jsonb_build_object(
      'sig', 'app.b037_event_reason(uuid,uuid,timestamp with time zone)',
      'pre', '5d1b35c5fc8744b9df815359033541cd3268af47a9f383496265b1603af9f827',
      'post', '60252fa36cb114d36a4782b8c5039a87b56d7eff4fdd6670fae44cf3d332ca69',
      'cond', '(l.moved_out_on IS NULL OR l.moved_out_on >= greatest(e.local_date, (SELECT (clock_timestamp() AT TIME ZONE z.name)::date FROM pg_catalog.pg_timezone_names z WHERE z.name=v_tz)))',
      'meta', jsonb_build_object('secdef', true, 'strict', false, 'leakproof', false, 'parallel', 'u',
        'volatile', 'v', 'cost', 100, 'rows', 0, 'retset', false, 'kind', 'f',
        'config', jsonb_build_array('search_path=pg_catalog, public, app, pg_temp', 'lock_timeout=2s'), 'rettype', 'text',
        'args', 'p_org uuid, p_event uuid, p_instant timestamp with time zone', 'lang', 'plpgsql',
        'grants', '[]'::jsonb)));
  t jsonb; v_sig text; v_oid oid; v_src text; v_src_after text; v_def text; v_owner oid; v_owner_after oid;
  v_meta jsonb; v_meta_after jsonb; v_replacement text;
BEGIN
  FOR t IN SELECT x.value FROM jsonb_array_elements(v_targets) WITH ORDINALITY AS x(value, ord) ORDER BY x.ord LOOP
    v_sig := t->>'sig';
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'B-124: % is missing', v_sig;
    END IF;
    v_oid := to_regprocedure(v_sig)::oid;
    SELECT p.prosrc, p.proowner INTO v_src, v_owner FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
    EXECUTE v_meta_sql INTO v_meta USING v_oid;
    -- Reviewed owner: the role applying migrations, which created these SECURITY DEFINER
    -- functions (role names differ per environment, so it is pinned as current_user, not a name).
    IF v_owner IS DISTINCT FROM (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
      RAISE EXCEPTION 'B-124: reviewed preimage mismatch for % (owner %)', v_sig, v_owner::regrole;
    END IF;
    -- Reviewed preimage: exact body hash and behaviour-relevant metadata.
    IF encode(sha256(convert_to(v_src, 'UTF8')), 'hex') IS DISTINCT FROM t->>'pre' THEN
      RAISE EXCEPTION 'B-124: reviewed preimage mismatch for % (body)', v_sig;
    END IF;
    IF v_meta IS DISTINCT FROM t->'meta' THEN
      RAISE EXCEPTION 'B-124: reviewed preimage mismatch for % (metadata %)', v_sig, v_meta;
    END IF;
    IF (length(v_src) - length(replace(v_src, v_needle, ''))) / length(v_needle) <> 1
       OR strpos(v_src, 'moved_out_on') > 0 THEN
      RAISE EXCEPTION 'B-124: unexpected body shape for %', v_sig;
    END IF;
    v_def := pg_get_functiondef(v_oid);
    IF (length(v_def) - length(replace(v_def, v_src, ''))) / length(v_src) <> 1
       OR (length(v_def) - length(replace(v_def, v_needle, ''))) / length(v_needle) <> 1 THEN
      RAISE EXCEPTION 'B-124: unexpected definition shape for %', v_sig;
    END IF;
    v_replacement := v_needle || ' AND ' || (t->>'cond');
    EXECUTE replace(v_def, v_needle, v_replacement);
    SELECT p.prosrc, p.proowner INTO v_src_after, v_owner_after FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
    EXECUTE v_meta_sql INTO v_meta_after USING v_oid;
    IF v_src_after IS DISTINCT FROM replace(v_src, v_needle, v_replacement)
       OR encode(sha256(convert_to(v_src_after, 'UTF8')), 'hex') IS DISTINCT FROM t->>'post'
       OR v_meta_after IS DISTINCT FROM v_meta
       OR v_owner_after IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'B-124: post-image check failed for %', v_sig;
    END IF;
  END LOOP;
END
$b124$;
-- B-124 patch end

COMMIT;

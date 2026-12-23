-- MGT-200: a cost that only a corrected report holds is as fixed as one in the original. Its lines are stored with the correction, not in
-- owner_statement_lines, so the lock missed it: with a new date it would be deducted again in the next open month.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX owner_statement_offsets_expense ON app.owner_statement_offsets (org_id, expense_id) WHERE expense_id IS NOT NULL AND version_id IS NOT NULL;

-- The latest correction of some report holds this expense. Only for the two functions below.
CREATE FUNCTION app.expense_in_correction(p_org uuid, p_expense uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.owner_statement_offsets o JOIN public.owner_statements s ON s.org_id = o.org_id AND s.id = o.statement_id AND s.status IN ('draft','issued')
    WHERE o.org_id = p_org AND o.expense_id = p_expense AND o.version_id IS NOT NULL
      AND o.version_id = (SELECT v.id FROM app.b014_statement_versions v WHERE v.org_id = o.org_id AND v.statement_id = o.statement_id ORDER BY v.version_no DESC LIMIT 1));
$$;
REVOKE ALL ON FUNCTION app.expense_in_correction(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The same for the expense page, so it shows the lock before anybody types.
CREATE FUNCTION app.staff_expense_in_correction(p_expense uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT app.has_role(e.org_id, ARRAY['admin','manager','accountant']::public.org_role[]) AND app.expense_in_correction(e.org_id, e.id)
    FROM public.expenses e WHERE e.id = p_expense), false);
$$;
REVOKE ALL ON FUNCTION app.staff_expense_in_correction(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.staff_expense_in_correction(uuid) TO authenticated;

DO $patch$
DECLARE
  v_def text := pg_get_functiondef('public.fn_expense_locks()'::regprocedure);
  v_old constant text := $old$    ) INTO issued;$old$;
  v_new constant text := $new$    ) OR app.expense_in_correction(NEW.org_id, NEW.id) INTO issued;$new$;
BEGIN
  IF (length(v_def) - length(replace(v_def, v_old, ''))) <> length(v_old) THEN
    RAISE EXCEPTION 'public.fn_expense_locks changed since this migration was written';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $patch$;
COMMIT;

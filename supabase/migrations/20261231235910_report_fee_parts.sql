-- MGT-243: a management fee can be a percentage and a fixed amount a month together. The report's row names both parts, so the function that
-- hands out an issued report passes on two more of the terms stored with it: how the two are combined, and the fixed amount. Only for a report
-- that was issued with both parts named (`feeParts`); every other report comes out as it did, without the two keys. No amount changes.
-- One exact place of the function's present text, or nothing is changed. Rights, owner and settings stay.
-- Undo: scripts/rollback/, the file of the same name.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE
  v_def text := pg_get_functiondef('app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure);
  v_old constant text := $old$      WHERE o.org_id=s.org_id AND o.statement_id=s.id AND o.version_id IS NOT DISTINCT FROM v.id AND o.expense_id IS NULL));
  IF p_mode='list' THEN RETURN result; END IF;$old$;
  v_new constant text := $new$      WHERE o.org_id=s.org_id AND o.statement_id=s.id AND o.version_id IS NOT DISTINCT FROM v.id AND o.expense_id IS NULL));
  IF fee->>'kind'='hybrid' AND fee->>'hybrid_mode'='fixed_plus_percent' AND d->'feeParts'='true'::jsonb THEN
    result:=result || jsonb_build_object('feeHybridMode',fee->>'hybrid_mode','feeFixedMinor',fee->>'fixed_amount_minor');
  END IF;
  IF p_mode='list' THEN RETURN result; END IF;$new$;
BEGIN
  IF length(v_def) - length(replace(v_def, v_old, '')) <> length(v_old) THEN
    RAISE EXCEPTION 'Expected one matching fee projection in app.statement_document';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $patch$;
COMMIT;

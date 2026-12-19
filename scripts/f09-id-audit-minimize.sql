-- Historical cleanup only: run as audit_log table owner AFTER separate GO.
-- Unresolvable references are skipped and reported by f09-id-audit-count.sql.
BEGIN;
WITH targets AS MATERIALIZED (
  SELECT a.id, public.f09_minimal_id_audit(a) AS minimal
  FROM public.audit_log a
  WHERE public.f09_is_id_audit(a)
)
UPDATE public.audit_log a SET
  table_name = (t.minimal).table_name, row_id = (t.minimal).row_id,
  event_type = (t.minimal).event_type,
  old_row = NULL, new_row = NULL, changed_cols = NULL, reason = NULL,
  request_id = NULL, active_role = NULL, context_revision = NULL,
  session_id = NULL, auth_method = NULL, auth_owner_id = NULL, context_targets = NULL
FROM targets t
WHERE a.id = t.id AND (t.minimal).row_id IS NOT NULL AND to_jsonb(a) IS DISTINCT FROM to_jsonb(t.minimal);
COMMIT;

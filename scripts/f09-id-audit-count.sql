-- Read-only, count-only after migration 20261231205000. Run as table owner.
WITH targets AS MATERIALIZED (
  SELECT a.*, public.f09_minimal_id_audit(a) AS minimal
  FROM public.audit_log a WHERE public.f09_is_id_audit(a)
)
SELECT count(*) AS id_audit_events,
       count(*) FILTER (WHERE (minimal).row_id IS NOT NULL
         AND to_jsonb(a) - 'minimal' IS DISTINCT FROM to_jsonb(minimal)) AS events_requiring_minimization,
       count(*) FILTER (WHERE (minimal).row_id IS NULL) AS events_without_document_reference
FROM targets a;

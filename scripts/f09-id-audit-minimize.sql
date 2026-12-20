-- Historical cleanup only: run as audit_log table owner AFTER separate GO.
-- Unresolvable references are skipped and reported by f09-id-audit-count.sql.
BEGIN;
SELECT count(*) FILTER (WHERE app.f09_minimize_id_audit(a, NULL::uuid)) AS events_minimized
FROM public.audit_log a
WHERE public.f09_is_id_audit(a);
COMMIT;

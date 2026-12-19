-- Read-only, count-only after migration 20261231205000. Run as table owner.
SELECT count(*) AS id_audit_events,
       count(*) FILTER (WHERE old_row IS NOT NULL OR new_row IS NOT NULL
         OR changed_cols IS NOT NULL OR reason IS NOT NULL OR request_id IS NOT NULL
         OR active_role IS NOT NULL OR context_revision IS NOT NULL OR session_id IS NOT NULL
         OR auth_method IS NOT NULL OR auth_owner_id IS NOT NULL OR context_targets IS NOT NULL
         OR table_name <> 'identity_documents') AS events_requiring_minimization
FROM public.audit_log a
WHERE public.f09_is_id_audit(a);

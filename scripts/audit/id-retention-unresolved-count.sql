-- Read-only, aggregate-only inventory. Run under separately authorized access.
BEGIN READ ONLY;
SELECT CASE
         WHEN l.id IS NULL THEN 'missing_or_cross_org_lease'
         WHEN l.id_retention_auto_end IS NULL THEN 'unknown_end_origin'
         WHEN l.id_retention_auto_end IS TRUE THEN 'manufactured_end_without_actual_departure'
         ELSE 'missing_closure_evidence'
       END AS reason,
       count(*) AS document_count
FROM public.identity_documents d
LEFT JOIN public.leases l ON l.id=d.lease_id AND l.org_id=d.org_id
WHERE d.deleted_at IS NULL
  AND app.id_revision_delete_after(d)=DATE '9999-12-31'
GROUP BY 1
ORDER BY 1;
COMMIT;

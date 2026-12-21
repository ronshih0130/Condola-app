-- Read-only preflight for the Privacy I/K historical scrub, before migration
-- 20261231180000. Mirrors the migration's projection and row predicate inline
-- because its helper functions do not exist yet. Returns only a total count.
BEGIN READ ONLY;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

SELECT count(*) AS affected_audit_rows
FROM public.audit_log a
WHERE a.event_type IS NULL
  AND a.table_name IN ('contacts','line_account_links','line_channels')
  AND EXISTS (
    SELECT 1
    FROM (VALUES (a.old_row), (a.new_row)) AS s(snapshot)
    WHERE s.snapshot IS DISTINCT FROM (
      SELECT CASE WHEN s.snapshot IS NULL THEN NULL ELSE
        coalesce(jsonb_object_agg(key,
          CASE WHEN key = 'phone_e164' THEN coalesce(to_jsonb(
            CASE
              WHEN btrim(value #>> '{}') = '' THEN NULL
              WHEN (value #>> '{}') ~ '^(09[0-9]{2}‑•••‑[0-9]{3}|•••‑•••‑([0-9]{3}|•••))$' THEN value #>> '{}'
              WHEN (value #>> '{}') ~ '^\+8869[0-9]{8}$' THEN '09'||substr(value #>> '{}',6,2)||'‑•••‑'||right(value #>> '{}',3)
              WHEN length(regexp_replace(value #>> '{}','[^0-9]','','g')) >= 8
                THEN '•••‑•••‑'||right(regexp_replace(value #>> '{}','[^0-9]','','g'),3)
              WHEN (value #>> '{}') IS NULL THEN NULL
              ELSE '•••‑•••‑•••'
            END), 'null'::jsonb)
          ELSE value END), '{}'::jsonb) END
      FROM jsonb_each(s.snapshot)
      WHERE key = ANY(CASE WHEN a.table_name = 'contacts' THEN
        ARRAY['id','org_id','user_id','is_owner','is_tenant','is_vendor','preferred_channel','archived_at','created_at','updated_at','phone_e164']
      ELSE
        ARRAY['id','org_id','contact_id','status','is_friend','notification_opt_in','identity_verified_at','linked_at','unlinked_at','friend_event_at','is_active','mode','tenant_config_verified_at']
      END)
    )
  );

COMMIT;

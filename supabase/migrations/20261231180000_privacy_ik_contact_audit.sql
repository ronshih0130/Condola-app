-- Privacy I/K: contact audit minimization. Ron GO required before applying.
-- Preserve change metadata; remove contact PII even for ordinary contacts.
-- Proposed ordinary operational audit horizon: 365 days, pending legal review
-- and separately governed evidence/holds. No retention deletion is included.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Drain old contact writers before replacing their trigger function.
LOCK TABLE public.contacts IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION app.b005_unit_qr_contact_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
 o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
 n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
 cols text[];
 fields CONSTANT text[] := ARRAY['id','org_id','user_id','is_owner','is_tenant','is_vendor','preferred_channel','archived_at','created_at','updated_at'];
BEGIN
 IF TG_OP='UPDATE' THEN
   SELECT array_agg(k) INTO cols FROM jsonb_each(n) e(k,v) WHERE o->k IS DISTINCT FROM v AND k<>'updated_at';
   IF cols IS NULL THEN RETURN NEW; END IF;
 END IF;
 IF o IS NOT NULL THEN
   SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO o FROM jsonb_each(o) WHERE key=ANY(fields);
 END IF;
 IF n IS NOT NULL THEN
   SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO n FROM jsonb_each(n) WHERE key=ANY(fields);
 END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,old_row,new_row,changed_cols,reason,request_id)
 VALUES(coalesce((n->>'org_id')::uuid,(o->>'org_id')::uuid),auth.uid(),current_user,TG_TABLE_NAME,
   coalesce(n->>'id',o->>'id'),lower(TG_OP)::public.audit_action,o,n,cols,
   nullif(current_setting('app.change_reason',true),''),nullif(current_setting('app.request_id',true),''));
 RETURN coalesce(NEW,OLD);
END $$;
-- CREATE OR REPLACE retains the existing private trigger function ACL.
COMMENT ON FUNCTION app.b005_unit_qr_contact_audit() IS
 'Privacy I/K: allowlisted contact snapshots; changed_cols computed before projection.';

-- Historical scrub (separately identifiable approval step).
-- Only generic row snapshots: typed vendor events contain separate internal
-- reference IDs and issuer types. Keep their evidence unchanged.
-- The lock and transactional trigger restoration prevent a concurrent write
-- from bypassing the audit append-only guard.
-- BEGIN PRIVACY IK SCRUB
LOCK TABLE public.audit_log IN ACCESS EXCLUSIVE MODE;
DO $scrub$
DECLARE
 contact_fields CONSTANT text[] := ARRAY['id','org_id','user_id','is_owner','is_tenant','is_vendor','preferred_channel','archived_at','created_at','updated_at'];
 line_fields CONSTANT text[] := ARRAY['id','org_id','contact_id','status','is_friend','notification_opt_in','identity_verified_at','linked_at','unlinked_at','friend_event_at','is_active','mode','tenant_config_verified_at'];
 before_count bigint;
 rewritten bigint;
 after_count bigint;
BEGIN
 SELECT count(*) INTO before_count FROM public.audit_log a
 WHERE a.event_type IS NULL AND a.table_name IN ('contacts','line_account_links','line_channels')
 AND EXISTS (
   SELECT 1 FROM jsonb_object_keys(coalesce(a.old_row,'{}'::jsonb) || coalesce(a.new_row,'{}'::jsonb)) AS k(key)
   WHERE NOT (key=ANY(CASE WHEN a.table_name='contacts' THEN contact_fields ELSE line_fields END))
 );
 RAISE NOTICE 'Privacy I/K affected audit rows before: %', before_count;
 ALTER TABLE public.audit_log DISABLE TRIGGER trg_audit_log_append_only;
 UPDATE public.audit_log a
 SET old_row = CASE WHEN a.old_row IS NULL THEN NULL ELSE
       (SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) FROM jsonb_each(a.old_row)
        WHERE key=ANY(CASE WHEN a.table_name='contacts' THEN contact_fields ELSE line_fields END)) END,
     new_row = CASE WHEN a.new_row IS NULL THEN NULL ELSE
       (SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) FROM jsonb_each(a.new_row)
        WHERE key=ANY(CASE WHEN a.table_name='contacts' THEN contact_fields ELSE line_fields END)) END
 WHERE a.event_type IS NULL AND a.table_name IN ('contacts','line_account_links','line_channels')
 AND EXISTS (
   SELECT 1 FROM jsonb_object_keys(coalesce(a.old_row,'{}'::jsonb) || coalesce(a.new_row,'{}'::jsonb)) AS k(key)
   WHERE NOT (key=ANY(CASE WHEN a.table_name='contacts' THEN contact_fields ELSE line_fields END))
 );
 GET DIAGNOSTICS rewritten = ROW_COUNT;
 ALTER TABLE public.audit_log ENABLE TRIGGER trg_audit_log_append_only;
 SELECT count(*) INTO after_count FROM public.audit_log a
 WHERE a.event_type IS NULL AND a.table_name IN ('contacts','line_account_links','line_channels')
 AND EXISTS (
   SELECT 1 FROM jsonb_object_keys(coalesce(a.old_row,'{}'::jsonb) || coalesce(a.new_row,'{}'::jsonb)) AS k(key)
   WHERE NOT (key=ANY(CASE WHEN a.table_name='contacts' THEN contact_fields ELSE line_fields END))
 );
 RAISE NOTICE 'Privacy I/K audit rows rewritten: %, remaining: %', rewritten, after_count;
 IF rewritten <> before_count OR after_count <> 0 THEN
   RAISE EXCEPTION 'Privacy I/K audit scrub count mismatch';
 END IF;
END
$scrub$;
-- END PRIVACY IK SCRUB
COMMIT;

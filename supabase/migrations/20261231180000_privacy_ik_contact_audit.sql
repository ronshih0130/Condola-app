-- Privacy I/K: contact audit minimization. Ron GO required before applying.
-- Preserve change metadata and masked phone history for all contacts.
-- Proposed ordinary operational audit horizon: 365 days, pending legal review
-- and separately governed evidence/holds. No retention deletion is included.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Drain old contact writers before replacing their trigger function.
LOCK TABLE public.contacts IN SHARE ROW EXCLUSIVE MODE;

-- Shared MGT-76 mask. Recognize only the three exact output shapes so both
-- the reader and the historical scrub can safely consume already masked rows.
CREATE FUNCTION app.privacy_ik_mask_phone(phone text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN btrim(phone)='' THEN NULL
   WHEN phone ~ '^(09[0-9]{2}‑•••‑[0-9]{3}|•••‑•••‑([0-9]{3}|•••))$' THEN phone
   WHEN phone ~ '^\+8869[0-9]{8}$' THEN '09'||substr(phone,6,2)||'‑•••‑'||right(phone,3)
   WHEN length(regexp_replace(phone,'[^0-9]','','g'))>=8
     THEN '•••‑•••‑'||right(regexp_replace(phone,'[^0-9]','','g'),3)
   ELSE '•••‑•••‑•••' END
$$;
REVOKE ALL ON FUNCTION app.privacy_ik_mask_phone(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.privacy_ik_project_snapshot(snapshot jsonb, is_contact boolean) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 contact_fields CONSTANT text[] := ARRAY['id','org_id','user_id','is_owner','is_tenant','is_vendor','preferred_channel','archived_at','created_at','updated_at','phone_e164'];
 line_fields CONSTANT text[] := ARRAY['id','org_id','contact_id','status','is_friend','notification_opt_in','identity_verified_at','linked_at','unlinked_at','friend_event_at','is_active','mode','tenant_config_verified_at'];
BEGIN
 RETURN (SELECT coalesce(jsonb_object_agg(key,
   CASE WHEN key='phone_e164' THEN coalesce(to_jsonb(app.privacy_ik_mask_phone(value #>> '{}')), 'null'::jsonb)
        ELSE value END),'{}'::jsonb)
 FROM jsonb_each(snapshot)
 WHERE key=ANY(CASE WHEN is_contact THEN contact_fields ELSE line_fields END));
END $$;
REVOKE ALL ON FUNCTION app.privacy_ik_project_snapshot(jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b005_unit_qr_contact_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
 o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
 n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
 cols text[];
BEGIN
 IF TG_OP='UPDATE' THEN
   SELECT array_agg(k) INTO cols FROM jsonb_each(n) e(k,v) WHERE o->k IS DISTINCT FROM v AND k<>'updated_at';
   IF cols IS NULL THEN RETURN NEW; END IF;
 END IF;
 o := app.privacy_ik_project_snapshot(o,true);
 n := app.privacy_ik_project_snapshot(n,true);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,old_row,new_row,changed_cols,reason,request_id)
 VALUES(coalesce((n->>'org_id')::uuid,(o->>'org_id')::uuid),auth.uid(),current_user,TG_TABLE_NAME,
   coalesce(n->>'id',o->>'id'),lower(TG_OP)::public.audit_action,o,n,cols,
   nullif(current_setting('app.change_reason',true),''),nullif(current_setting('app.request_id',true),''));
 RETURN coalesce(NEW,OLD);
END $$;
-- CREATE OR REPLACE retains the existing private trigger function ACL.
COMMENT ON FUNCTION app.b005_unit_qr_contact_audit() IS
 'Privacy I/K: allowlisted contact snapshots; changed_cols computed before projection.';

-- MGT-76 reader retains its existing admission, paging and output contract.
CREATE OR REPLACE FUNCTION app.b076a_phone_history(p_org uuid,p_live uuid,p_env text,p_session uuid,p_contact uuid,
 p_after bigint DEFAULT NULL,p_limit integer DEFAULT 20)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; member_role text; tz text; tenant text; place text; result jsonb;
 page_limit integer:=greatest(1,least(50,coalesce(p_limit,20)));
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id=p_live AND m.user_id=actor AND m.status::text='active' FOR SHARE;
 IF member_role IS NULL OR member_role NOT IN ('admin','manager')
   OR app.b056_member_paused(p_live,actor) OR app.b056_member_paused(p_org,actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_directory_edit'
  WHERE o.id=p_org AND o.feature_flags->'tenant_directory_edit'='true'::jsonb
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) THEN
  RETURN NULL;
 END IF;
 IF p_contact IS NULL OR (p_after IS NOT NULL AND p_after<1) THEN
  RAISE EXCEPTION 'Invalid phone history request' USING ERRCODE='22023'; END IF;
 -- Another org's contact, a missing, archived or non-tenant contact are indistinguishable (the tenant page's population).
 SELECT c.display_name INTO tenant FROM public.contacts c
 WHERE c.org_id=p_org AND c.id=p_contact AND c.is_tenant AND c.archived_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT o.timezone INTO tz FROM public.organizations o WHERE o.id=p_org;
 SELECT pr.name||' '||u.label||coalesce(' '||r.label,'') INTO place
 FROM public.lease_parties lp
 JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
 JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
 JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
 LEFT JOIN public.rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
 WHERE lp.org_id=p_org AND lp.contact_id=p_contact AND l.status::text='active'
 ORDER BY l.created_at DESC,l.id DESC LIMIT 1;
 WITH h AS MATERIALIZED (
  SELECT a.id,a.occurred_at,cmd.actor_role,nullif(btrim(p.display_name),'') AS actor_name,
   a.old_row->>'phone_e164' AS old_phone,a.new_row->>'phone_e164' AS new_phone,
   row_number() OVER (ORDER BY a.id DESC) AS rn
  FROM public.audit_log a
  JOIN app.b015_edit_commands cmd ON cmd.org_id=a.org_id AND cmd.actor_id=a.actor_user_id
   AND cmd.request_id::text=a.request_id AND cmd.command_kind='edit' AND cmd.outcome='changed'
   AND cmd.scoped_contact_id=p_contact
  LEFT JOIN public.profiles p ON p.id=cmd.actor_id
  WHERE a.org_id=p_org AND a.table_name='contacts' AND a.row_id=p_contact::text AND a.action='update'
   AND a.reason='tenant_directory_contact_edit' AND 'phone_e164'=ANY(a.changed_cols)
   AND (p_after IS NULL OR a.id<p_after)
  ORDER BY a.id DESC
  LIMIT page_limit+1
 ), masked AS (
  SELECT h.*,
   app.privacy_ik_mask_phone(h.old_phone) AS old_masked,
   app.privacy_ik_mask_phone(h.new_phone) AS new_masked
  FROM h
 )
 SELECT jsonb_build_object('tenant',tenant,'place',place,
  'rows',coalesce((SELECT jsonb_agg(jsonb_build_object('id',x.id::text,'occurredAt',x.occurred_at,
     'at',to_char(x.occurred_at AT TIME ZONE tz,'YYYY/MM/DD HH24:MI'),'status','direct',
     'actorRole',x.actor_role,'actorName',x.actor_name,'oldMasked',x.old_masked,'newMasked',x.new_masked) ORDER BY x.rn)
   FROM masked x WHERE x.rn<=page_limit),'[]'::jsonb),
  'next',(SELECT x.id::text FROM masked x WHERE x.rn=page_limit AND EXISTS (SELECT 1 FROM masked y WHERE y.rn>page_limit)))
 INTO result;
 RETURN result;
END $$;

-- Historical scrub (separately identifiable approval step).
-- Only generic row snapshots: typed vendor events contain separate internal
-- reference IDs and issuer types. Keep their evidence unchanged.
-- SHARE ROW EXCLUSIVE is sufficient for DISABLE/ENABLE TRIGGER and conflicts
-- with writers' ROW EXCLUSIVE locks. Held through commit, it drains existing
-- writers and prevents new writes between the scan, trigger restoration and
-- post-checks, while allowing ordinary readers' ACCESS SHARE locks.
-- BEGIN PRIVACY IK SCRUB
LOCK TABLE public.audit_log IN SHARE ROW EXCLUSIVE MODE;
DO $scrub$
DECLARE
 before_count bigint;
 rewritten bigint;
 after_count bigint;
BEGIN
 SELECT count(*) INTO before_count FROM public.audit_log a
 WHERE a.event_type IS NULL AND a.table_name IN ('contacts','line_account_links','line_channels')
 AND (a.old_row IS DISTINCT FROM app.privacy_ik_project_snapshot(a.old_row,a.table_name='contacts')
   OR a.new_row IS DISTINCT FROM app.privacy_ik_project_snapshot(a.new_row,a.table_name='contacts'));
 RAISE NOTICE 'Privacy I/K affected audit rows before: %', before_count;
 ALTER TABLE public.audit_log DISABLE TRIGGER trg_audit_log_append_only;
 UPDATE public.audit_log a
 SET old_row = app.privacy_ik_project_snapshot(a.old_row,a.table_name='contacts'),
     new_row = app.privacy_ik_project_snapshot(a.new_row,a.table_name='contacts')
 WHERE a.event_type IS NULL AND a.table_name IN ('contacts','line_account_links','line_channels')
 AND (a.old_row IS DISTINCT FROM app.privacy_ik_project_snapshot(a.old_row,a.table_name='contacts')
   OR a.new_row IS DISTINCT FROM app.privacy_ik_project_snapshot(a.new_row,a.table_name='contacts'));
 GET DIAGNOSTICS rewritten = ROW_COUNT;
 ALTER TABLE public.audit_log ENABLE TRIGGER trg_audit_log_append_only;
 SELECT count(*) INTO after_count FROM public.audit_log a
 WHERE a.event_type IS NULL AND a.table_name IN ('contacts','line_account_links','line_channels')
 AND (a.old_row IS DISTINCT FROM app.privacy_ik_project_snapshot(a.old_row,a.table_name='contacts')
   OR a.new_row IS DISTINCT FROM app.privacy_ik_project_snapshot(a.new_row,a.table_name='contacts'));
 RAISE NOTICE 'Privacy I/K audit rows rewritten: %, remaining: %', rewritten, after_count;
 IF rewritten <> before_count OR after_count <> 0 THEN
   RAISE EXCEPTION 'Privacy I/K audit scrub count mismatch';
 END IF;
END
$scrub$;
-- END PRIVACY IK SCRUB
COMMIT;

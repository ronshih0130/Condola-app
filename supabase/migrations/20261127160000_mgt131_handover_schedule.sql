-- MGT-131-AC9 / TEN-57-AC8; R34-DESIGN-r1 §§3-5,9 and approved UPDATE.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Deliberate hard dependency on B-089 S1; never silently omit a fact.
SELECT 'app.lease_intent_staff_actions'::regclass, 'app.b089_action_fact_producers'::regclass;
CREATE TABLE app.handover_schedule_revisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 revision integer NOT NULL CHECK(revision>0), scheduled_on date NOT NULL CHECK(scheduled_on BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
 scheduled_time time CHECK(scheduled_time < TIME '24:00' AND extract(second FROM scheduled_time)=0),
 scheduled_timezone text NOT NULL, note text NOT NULL CHECK(char_length(note)<=2000),
 actor_user_id uuid NOT NULL REFERENCES auth.users(id), recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), request_id uuid NOT NULL,
 UNIQUE(org_id,lease_id,revision), UNIQUE(org_id,lease_id,id),
 FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id)
);
CREATE TABLE app.handover_schedule_receipts (
 org_id uuid NOT NULL, actor_user_id uuid NOT NULL REFERENCES auth.users(id), request_id uuid NOT NULL,
 lease_id uuid NOT NULL, revision_id uuid NOT NULL, payload jsonb NOT NULL, result jsonb NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(org_id,actor_user_id,request_id),
 FOREIGN KEY(org_id,lease_id,revision_id) REFERENCES app.handover_schedule_revisions(org_id,lease_id,id)
);
ALTER TABLE app.handover_schedule_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.handover_schedule_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.handover_schedule_revisions,app.handover_schedule_receipts FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER r34_immutable BEFORE UPDATE OR DELETE ON app.handover_schedule_revisions FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER r34_no_truncate BEFORE TRUNCATE ON app.handover_schedule_revisions FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER r34_immutable BEFORE UPDATE OR DELETE ON app.handover_schedule_receipts FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER r34_no_truncate BEFORE TRUNCATE ON app.handover_schedule_receipts FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
INSERT INTO public.platform_settings(key,value) VALUES('handover_schedule','{"enabled":false,"allowed_org_ids":[]}') ON CONFLICT(key) DO NOTHING;

CREATE FUNCTION app.r34_enabled(p_org uuid,p_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=p_org
 AND (p_v2 IS TRUE OR o.feature_flags->'brand_v2'='true'::jsonb) AND o.feature_flags->'brand_v3'='true'::jsonb
 AND o.feature_flags->'handover_schedule'='true'::jsonb AND o.feature_flags->'handover_records'='true'::jsonb
 AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['handover_schedule','handover_records']) k WHERE NOT EXISTS(
 SELECT 1 FROM public.platform_settings f WHERE f.key=k AND f.value->'enabled'='true'::jsonb
 AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))))
$$;
-- Read-only identity/consent check also runs before rollout admission. No business reads.
CREATE FUNCTION app.r34_identity(p_org uuid,p_live uuid,p_env text,p_session uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 SELECT user_id INTO a FROM public.auth_sessions WHERE id=p_session AND user_id=auth.uid() AND revoked_at IS NULL AND expires_at>clock_timestamp();
 IF a IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.consents WHERE user_id=a AND terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND privacy_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND terms_version>='2026-10-22' AND privacy_version>='2026-10-22')
 THEN RAISE EXCEPTION 'consent_required' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;
-- Callable before lazy input. Scope errors remain 42501, including when OFF.
CREATE FUNCTION app.r34_admission(p_org uuid,p_live uuid,p_env text,p_session uuid,p_v2 boolean,p_write boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.r34_identity(p_org,p_live,p_env,p_session);
 IF NOT app.r34_enabled(p_org,p_v2) THEN RETURN false; END IF;
 IF NOT app.is_member(p_org) OR NOT app.has_role(p_org,CASE WHEN p_write THEN '{admin,manager}'::public.org_role[] ELSE '{admin,manager,accountant}'::public.org_role[] END)
 OR ((p_write OR NOT app.has_role(p_org,'{accountant}'::public.org_role[])) AND NOT coalesce('leases.edit'=ANY(app.b017_effective(p_live,auth.uid())),false)) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN true;
END $$;
CREATE FUNCTION app.r34_context(p_org uuid,p_lease uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('contextFingerprint',md5(jsonb_build_array(l.id,l.status,l.start_date,l.end_date,l.terminated_on,l.moved_out_on,l.renewal_status,l.property_id,p.timezone,to_jsonb(n))::text),
 'intentRevision',coalesce(i.current_revision,0),'noticeRevision',coalesce(h.current_revision,0),'timezone',p.timezone)
 FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
 LEFT JOIN app.lease_party_intents i ON i.org_id=l.org_id AND i.lease_id=l.id
 LEFT JOIN app.lease_move_out_notices h ON h.org_id=l.org_id AND h.lease_id=l.id
 CROSS JOIN LATERAL app.read_effective_move_out_notice(p_org,p_lease,(clock_timestamp() AT TIME ZONE p.timezone)::date) n
 WHERE l.org_id=p_org AND l.id=p_lease
$$;
CREATE FUNCTION app.r34_read_handover_schedule(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_cursor integer,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current_row app.handover_schedule_revisions; history jsonb;
BEGIN
 PERFORM app.r34_identity(p_org,p_live,p_env,p_session);
 IF NOT app.r34_enabled(p_org,p_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 IF NOT app.is_member(p_org) OR NOT app.has_role(p_org,'{admin,manager,accountant}'::public.org_role[])
 OR (NOT app.has_role(p_org,'{accountant}'::public.org_role[]) AND NOT coalesce('leases.edit'=ANY(app.b017_effective(p_live,auth.uid())),false)) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.leases WHERE org_id=p_org AND id=p_lease AND status IN ('active','ended','terminated')) THEN RETURN '{"status":"not_found"}'; END IF;
 SELECT * INTO current_row FROM app.handover_schedule_revisions WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
 SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.revision DESC),'[]'::jsonb) INTO history FROM
 (SELECT * FROM app.handover_schedule_revisions WHERE org_id=p_org AND lease_id=p_lease AND (p_cursor IS NULL OR revision<p_cursor) ORDER BY revision DESC LIMIT 50) r;
 RETURN jsonb_build_object('status','ready','current',CASE WHEN current_row.id IS NOT NULL THEN to_jsonb(current_row) END,'history',history,
 'expectedRevision',coalesce(current_row.revision,0),'canWrite',app.has_role(p_org,'{admin,manager}'::public.org_role[]) AND coalesce('leases.edit'=ANY(app.b017_effective(p_live,auth.uid())),false))||app.r34_context(p_org,p_lease);
END $$;
CREATE FUNCTION app.r34_save_handover_schedule(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,
 p_expected integer,p_fingerprint text,p_intent integer,p_notice integer,p_date text,p_time text,p_note text,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; l public.leases; z text; ctx jsonb; old app.handover_schedule_revisions; saved app.handover_schedule_revisions;
 receipt app.handover_schedule_receipts; payload jsonb; result jsonb; d date; t time; wall timestamp; matches integer; actor_name text;
BEGIN
 PERFORM app.r34_identity(p_org,p_live,p_env,p_session);
 IF NOT app.r34_enabled(p_org,p_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM set_config('lock_timeout','3s',true); PERFORM set_config('statement_timeout','8s',true);
 -- Same authority -> lease -> parties/property -> intent -> notice order as B-089.
 a:=app.b089_context(p_org,p_live,p_env,p_session,true);
 PERFORM 1 FROM public.platform_settings WHERE key IN ('handover_schedule','handover_records') ORDER BY key FOR SHARE;
 IF NOT app.r34_enabled(p_org,p_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease FOR UPDATE;
 IF l.id IS NULL OR l.status NOT IN ('active','ended','terminated') THEN RETURN '{"status":"not_found"}'; END IF;
 PERFORM 1 FROM public.lease_parties WHERE org_id=p_org AND lease_id=p_lease ORDER BY contact_id FOR SHARE;
 SELECT timezone INTO z FROM public.properties WHERE org_id=p_org AND id=l.property_id FOR SHARE;
 PERFORM 1 FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 PERFORM 1 FROM app.lease_move_out_notices WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 -- Recheck expiry after lease waits, before receipts or any private result.
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 IF p_date IS NULL OR btrim(p_date)='' THEN RETURN '{"status":"invalid","key":"date_required"}'; END IF;
 IF p_date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RETURN '{"status":"invalid","key":"date_invalid"}'; END IF;
 BEGIN
  d:=p_date::date;
  IF d NOT BETWEEN DATE '0001-01-01' AND DATE '9999-12-31' OR to_char(d,'YYYY-MM-DD')<>p_date THEN RETURN '{"status":"invalid","key":"date_invalid"}'; END IF;
 EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN RETURN '{"status":"invalid","key":"date_invalid"}'; END;
 -- Unicode White_Space plus BOM; keep in sync with TS normalization.
 p_note:=btrim(coalesce(p_note,''), U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF');
 IF char_length(p_note)>2000 THEN RETURN '{"status":"invalid","key":"noteTooLong"}'; END IF;
 p_time:=nullif(p_time,'');
 IF p_time IS NOT NULL THEN
  IF p_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN RETURN '{"status":"invalid","key":"date_invalid"}'; END IF;
  t:=p_time::time; wall:=d+t;

 END IF;
 IF p_request IS NULL OR p_expected IS NULL OR p_expected<0 OR p_intent IS NULL OR p_notice IS NULL THEN RETURN '{"status":"invalid","key":"invalid_input"}'; END IF;
 payload:=jsonb_build_array(p_lease,p_expected,p_fingerprint,p_intent,p_notice,p_date,p_time,p_note);
 -- Cross-lease same-key serialization, bounded by lock_timeout. No raw unique-violation escape.
 PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(p_org,a,p_request)::text,34));
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 SELECT * INTO receipt FROM app.handover_schedule_receipts WHERE org_id=p_org AND actor_user_id=a AND request_id=p_request;
 IF FOUND THEN
  IF receipt.payload=payload THEN RETURN receipt.result||'{"replayed":true}'::jsonb; END IF;
  RETURN '{"status":"conflict"}';
 END IF;
 IF z IS NULL OR NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=z) THEN RETURN '{"status":"invalid","key":"date_invalid"}'; END IF;
 IF p_time IS NOT NULL THEN
  -- Enumerate actual nearby offsets, then count inverse mappings. Round-trip alone misses folds.
  SELECT count(*) INTO matches FROM (
   SELECT DISTINCT (sample AT TIME ZONE z)-(sample AT TIME ZONE 'UTC') AS offset_value
   FROM generate_series((wall AT TIME ZONE z)-interval '2 days',(wall AT TIME ZONE z)+interval '2 days',interval '1 hour') sample
  ) offsets WHERE ((wall-offset_value) AT TIME ZONE 'UTC') AT TIME ZONE z=wall;
  IF matches<>1 THEN RETURN '{"status":"invalid","key":"date_invalid"}'; END IF;
 END IF;
 SELECT * INTO old FROM app.handover_schedule_revisions WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
 ctx:=app.r34_context(p_org,p_lease);
 -- Tenant/context changes must never be attributed to the previous schedule editor.
 IF p_intent IS DISTINCT FROM (ctx->>'intentRevision')::integer OR p_notice IS DISTINCT FROM (ctx->>'noticeRevision')::integer THEN
  RETURN jsonb_build_object('status','stale','reason','tenant');
 END IF;
 IF p_fingerprint IS DISTINCT FROM ctx->>'contextFingerprint' THEN
  RETURN jsonb_build_object('status','stale','reason','context');
 END IF;
 IF p_expected IS DISTINCT FROM coalesce(old.revision,0) THEN
  IF old.actor_user_id<>a THEN
   SELECT p.display_name INTO actor_name FROM public.org_members m
   JOIN public.profiles p ON p.id=m.user_id
   WHERE m.org_id=p_org AND m.user_id=old.actor_user_id AND m.status='active' AND NOT app.b056_member_paused(m.org_id,m.user_id);
  END IF;
  RETURN jsonb_build_object('status','stale','reason','schedule') ||
   CASE WHEN nullif(btrim(actor_name),'') IS NOT NULL THEN jsonb_build_object('editorName',actor_name) ELSE '{}'::jsonb END;
 END IF;
 IF old.id IS NOT NULL AND old.scheduled_on=d AND old.scheduled_time IS NOT DISTINCT FROM t AND old.note=p_note THEN
  result:=jsonb_build_object('status','unchanged','revision',old.revision,'current',to_jsonb(old),
   'date',old.scheduled_on,'time',p_time,'timezone',old.scheduled_timezone,'replayed',false);
  INSERT INTO app.handover_schedule_receipts(org_id,actor_user_id,request_id,lease_id,revision_id,payload,result)
  VALUES(p_org,a,p_request,p_lease,old.id,payload,result);
  PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
  RETURN result;
 END IF;
 INSERT INTO app.handover_schedule_revisions(org_id,lease_id,revision,scheduled_on,scheduled_time,scheduled_timezone,note,actor_user_id,request_id)
 VALUES(p_org,p_lease,coalesce(old.revision,0)+1,d,t,z,p_note,a,p_request) RETURNING * INTO saved;
 INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id,scheduled_on,scheduled_time,scheduled_timezone)
 VALUES(p_org,p_lease,'handover_scheduled',saved.id,a,d,t,z);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id)
 VALUES(p_org,a,CASE WHEN app.has_role(p_org,'{admin}'::public.org_role[]) THEN 'admin' ELSE 'manager' END,
 'handover_schedule_revisions',saved.id,'INSERT','handover_schedule_saved',
 jsonb_build_object('leaseId',p_lease,'oldRevisionId',old.id,'newRevisionId',saved.id,'requestId',p_request,
 'changedFields',(SELECT jsonb_agg(field) FROM (VALUES ('date',old.scheduled_on IS DISTINCT FROM d),('time',old.scheduled_time IS DISTINCT FROM t),('timezone',old.scheduled_timezone IS DISTINCT FROM z),('note',old.note IS DISTINCT FROM p_note)) fields(field,changed) WHERE changed)),p_request);
 result:=jsonb_build_object('status','saved','revision',saved.revision,'date',d,'time',p_time,'timezone',z,'replayed',false,'toastKey','handoverScheduled');
 INSERT INTO app.handover_schedule_receipts(org_id,actor_user_id,request_id,lease_id,revision_id,payload,result) VALUES(p_org,a,p_request,p_lease,saved.id,payload,result);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 RETURN result;
END $$;
-- Deferred integrity checks use only the changed source key, never whole-table scans.
CREATE FUNCTION app.r34_matching_fact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_id uuid; o uuid; l uuid; r app.handover_schedule_revisions;
BEGIN
 IF TG_TABLE_NAME='lease_intent_staff_actions' THEN
  IF NEW.kind<>'handover_scheduled' THEN RETURN NULL; END IF;
  source_id:=NEW.source_record_id;
 ELSE source_id:=NEW.id; END IF;
 o:=NEW.org_id; l:=NEW.lease_id;
 SELECT * INTO r FROM app.handover_schedule_revisions WHERE org_id=o AND lease_id=l AND id=source_id;
 IF r.id IS NULL OR NOT EXISTS(SELECT 1 FROM app.lease_intent_staff_actions f WHERE f.org_id=o AND f.lease_id=l AND f.kind='handover_scheduled' AND f.source_record_id=source_id
 AND f.actor_user_id=r.actor_user_id AND f.scheduled_on=r.scheduled_on AND f.scheduled_time IS NOT DISTINCT FROM r.scheduled_time AND f.scheduled_timezone=r.scheduled_timezone)
 THEN RAISE EXCEPTION 'handover fact mismatch' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER r34_matching_fact AFTER INSERT ON app.handover_schedule_revisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.r34_matching_fact();
CREATE CONSTRAINT TRIGGER r34_matching_fact AFTER INSERT ON app.lease_intent_staff_actions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.r34_matching_fact();
REVOKE ALL ON FUNCTION app.r34_enabled(uuid,boolean),app.r34_identity(uuid,uuid,text,uuid),app.r34_context(uuid,uuid),app.r34_matching_fact() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.r34_admission(uuid,uuid,text,uuid,boolean,boolean),app.r34_read_handover_schedule(uuid,uuid,text,uuid,uuid,integer,boolean),app.r34_save_handover_schedule(uuid,uuid,text,uuid,uuid,uuid,integer,text,integer,integer,text,text,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.r34_admission(uuid,uuid,text,uuid,boolean,boolean),app.r34_read_handover_schedule(uuid,uuid,text,uuid,uuid,integer,boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION app.r34_save_handover_schedule(uuid,uuid,text,uuid,uuid,uuid,integer,text,integer,integer,text,text,text,boolean) TO service_role;
INSERT INTO app.b089_action_fact_producers(kind,registered_by_migration) VALUES('handover_scheduled','20261127160000_mgt131_handover_schedule.sql');
COMMIT;

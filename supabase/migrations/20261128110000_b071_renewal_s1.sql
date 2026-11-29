-- MGT-130 AC1-9 / TEN-57 AC6-8; design r2 + Design Session #221.
-- Shared-stream key upgrade; apply only with matching Worker. Flags are unchanged.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Drop only dependent intent FKs, retaining notice head/predecessor and org FKs.
DO $upgrade$ DECLARE dep record; BEGIN
 FOR dep IN SELECT conrelid::regclass rel,conname FROM pg_constraint
 WHERE contype='f' AND confrelid IN ('app.lease_party_intents'::regclass,'app.lease_party_intent_versions'::regclass)
 LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I',dep.rel,dep.conname); END LOOP;
END $upgrade$;
ALTER TABLE app.lease_party_intents DROP CONSTRAINT lease_party_intents_pkey, DROP CONSTRAINT lease_party_intents_side_check;
ALTER TABLE app.lease_party_intent_versions DROP CONSTRAINT lease_party_intent_versions_pkey, DROP CONSTRAINT lease_party_intent_versions_source_check;
ALTER TABLE app.lease_party_intents ADD COLUMN party_key text NOT NULL DEFAULT 'tenant', ADD COLUMN party_contact_id uuid,
 ADD COLUMN origin text NOT NULL DEFAULT 'tenant_app', ALTER COLUMN answerer_user_id DROP NOT NULL, ALTER COLUMN answerer_contact_id DROP NOT NULL;
-- Existing histories must be genuine tenant-origin; never infer a staff answerer.
DO $upgrade$ BEGIN
 IF EXISTS(SELECT 1 FROM app.lease_party_intents hi LEFT JOIN app.lease_party_intent_versions vi
 ON vi.org_id=hi.org_id AND vi.lease_id=hi.lease_id AND vi.revision=1 WHERE vi.source IS DISTINCT FROM 'tenant_app')
 THEN RAISE EXCEPTION 'unsupported intent origin history'; END IF;
END $upgrade$;
ALTER TABLE app.lease_party_intents ADD PRIMARY KEY(org_id,lease_id,party_key),
 ADD CHECK(side IN ('tenant','owner')),
 ADD CHECK((side='tenant' AND party_key='tenant' AND party_contact_id IS NULL) OR
 (side='owner' AND party_contact_id IS NOT NULL AND party_key='owner:'||party_contact_id::text)),
 ADD CHECK(origin IN ('tenant_app','owner_app','staff')),
 ADD CHECK((answerer_user_id IS NULL AND answerer_contact_id IS NULL AND origin='staff') OR
 (answerer_user_id IS NOT NULL AND answerer_contact_id IS NOT NULL)),
 ADD CHECK((origin='tenant_app' AND side='tenant') OR (origin='owner_app' AND side='owner' AND answerer_contact_id=party_contact_id) OR origin='staff'),
 ADD FOREIGN KEY(org_id,party_contact_id) REFERENCES public.contacts(org_id,id);
ALTER TABLE app.lease_party_intent_versions ADD COLUMN party_key text NOT NULL DEFAULT 'tenant',
 ADD COLUMN staff_channel text CHECK(staff_channel IN ('in_person','phone','message','other')),
 ADD PRIMARY KEY(org_id,lease_id,party_key,revision), ADD CHECK(source IN ('tenant_app','owner_app','staff')),
 ADD FOREIGN KEY(org_id,lease_id,party_key) REFERENCES app.lease_party_intents(org_id,lease_id,party_key),
 ADD FOREIGN KEY(org_id,lease_id,party_key,predecessor) REFERENCES app.lease_party_intent_versions(org_id,lease_id,party_key,revision);
ALTER TABLE app.lease_party_intents ADD CONSTRAINT b089_intent_current FOREIGN KEY(org_id,lease_id,party_key,current_revision)
 REFERENCES app.lease_party_intent_versions(org_id,lease_id,party_key,revision) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE app.lease_intent_audit ADD COLUMN party_key text NOT NULL DEFAULT 'tenant',
 DROP CONSTRAINT lease_intent_audit_persona_check, ADD CHECK(persona IN ('tenant','owner','staff')),
 ADD FOREIGN KEY(org_id,lease_id,party_key,new_revision) REFERENCES app.lease_party_intent_versions(org_id,lease_id,party_key,revision);
ALTER TABLE app.lease_move_out_notice_versions ADD COLUMN intent_party_key text, ADD COLUMN giver_side text CHECK(giver_side IN ('tenant','owner')),
 ADD COLUMN giver_party_key text, DROP CONSTRAINT lease_move_out_notice_versions_source_check, ADD CHECK(source IN ('tenant_app','owner_app','staff','legacy_unknown')), ADD COLUMN staff_channel text CHECK(staff_channel IN ('in_person','phone','message','other'));
-- Controlled backfill only; immutable triggers restored in this same transaction.
ALTER TABLE app.lease_move_out_notice_versions DISABLE TRIGGER b089_immutable;
UPDATE app.lease_move_out_notice_versions SET intent_party_key='tenant',giver_side='tenant',giver_party_key='tenant' WHERE intent_revision IS NOT NULL;
ALTER TABLE app.lease_move_out_notice_versions ENABLE TRIGGER b089_immutable;
ALTER TABLE app.lease_move_out_notice_versions ADD CHECK((intent_revision IS NULL)=(intent_party_key IS NULL)),
 ADD CHECK((giver_side IS NULL)=(giver_party_key IS NULL)),
 ADD CHECK((giver_side IS NULL AND giver_party_key IS NULL) OR (giver_side='tenant' AND giver_party_key='tenant') OR
 (giver_side='owner' AND giver_contact_id IS NOT NULL AND giver_party_key='owner:'||giver_contact_id::text)),
 ADD FOREIGN KEY(org_id,lease_id,intent_party_key,intent_revision) REFERENCES app.lease_party_intent_versions(org_id,lease_id,party_key,revision);
CREATE INDEX b071_party_side ON app.lease_party_intents(org_id,lease_id,side);
CREATE INDEX b071_previous_lease ON public.leases(org_id,previous_lease_id) WHERE previous_lease_id IS NOT NULL;
CREATE UNIQUE INDEX b071_fact_source ON app.lease_intent_staff_actions(org_id,source_record_id) WHERE kind='renewal_drafted';
-- Design #223 L3: facts remain immutable; lifecycle closure is separate evidence.
CREATE TABLE app.b071_renewal_fact_closures (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, kind text NOT NULL DEFAULT 'renewal_drafted' CHECK(kind='renewal_drafted'),
 source_record_id uuid NOT NULL, closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 actor_user_id uuid REFERENCES auth.users(id), reason text NOT NULL CHECK(reason IN ('cancelled','voided')),
 PRIMARY KEY(org_id,source_record_id),
 FOREIGN KEY(org_id,lease_id,kind,source_record_id)
 REFERENCES app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id)
);
ALTER TABLE app.b071_renewal_fact_closures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b071_renewal_fact_closures FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b071_immutable BEFORE UPDATE OR DELETE ON app.b071_renewal_fact_closures FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b071_no_truncate BEFORE TRUNCATE ON app.b071_renewal_fact_closures FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE VIEW app.b071_open_staff_actions AS
 SELECT fact.* FROM app.lease_intent_staff_actions fact
 WHERE NOT EXISTS(SELECT 1 FROM app.b071_renewal_fact_closures closed
 WHERE closed.org_id=fact.org_id AND closed.lease_id=fact.lease_id AND closed.kind=fact.kind AND closed.source_record_id=fact.source_record_id);
REVOKE ALL ON app.b071_open_staff_actions FROM PUBLIC,anon,authenticated,service_role;

-- Archive ancestry advisories precede ALL physical locks, including authority rows.
-- Discover without a row lock; callers recheck ancestry after locking the lease.
CREATE FUNCTION app.b071_lock_archive(p_org uuid,p_lease uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE property_key uuid;
BEGIN
 SELECT property_id INTO property_key FROM public.leases WHERE org_id=p_org AND id=p_lease;
 IF property_key IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('condola:record-archive:'||lower(p_org::text)||':property:'||property_key::text,0));
 END IF;
 RETURN property_key;
END $$;
REVOKE ALL ON FUNCTION app.b071_lock_archive(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b089_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_worker boolean,p_v2 boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; l public.leases; c uuid; z text; d date; h app.lease_party_intents; v app.lease_party_intent_versions; n record; acted boolean; fp text; question_hidden boolean;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b089_enabled(p_org,p_worker,p_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 a:=app.b089_context(p_org,p_live,p_env,p_session,false);
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease;
 SELECT ct.id INTO c FROM public.contacts ct JOIN public.lease_parties lp ON lp.org_id=ct.org_id AND lp.contact_id=ct.id
 WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant') AND ct.user_id=a AND ct.is_tenant AND ct.archived_at IS NULL ORDER BY ct.id LIMIT 1;
 IF c IS NULL OR l.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 IF NOT app.b086_tenant(p_org,p_lease,a) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT timezone INTO z FROM public.properties WHERE org_id=p_org AND id=l.property_id;
 IF z IS NULL OR NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=z) THEN RAISE EXCEPTION 'invalid property timezone'; END IF;
 d:=(clock_timestamp() AT TIME ZONE z)::date;
 SELECT * INTO h FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease AND party_key='tenant';
 SELECT * INTO v FROM app.lease_party_intent_versions WHERE org_id=p_org AND lease_id=p_lease AND party_key='tenant' AND revision=h.current_revision;
 SELECT * INTO n FROM app.read_effective_move_out_notice(p_org,p_lease,d);
 question_hidden:=n.planned_on IS NOT NULL AND NOT coalesce(n.declined,false);
 acted:=EXISTS(SELECT 1 FROM app.b071_open_staff_actions WHERE org_id=p_org AND lease_id=p_lease AND kind IN ('renewal_drafted','handover_scheduled'));
 fp:=md5(jsonb_build_array(l.id,l.start_date,l.end_date,l.status,l.terminated_on,l.moved_out_on,z)::text);
 RETURN jsonb_build_object('status','ready','revision',coalesce(h.current_revision,0),'fingerprint',fp,'today',d,'endDate',l.end_date,
 'currentTerms',jsonb_build_object('startDate',l.start_date,'endDate',l.end_date,'rentMinor',l.rent_amount_minor,'currency',l.currency),
 'choice',v.choice,'answererName',(SELECT display_name FROM public.contacts WHERE org_id=p_org AND id=h.answerer_contact_id),'answerer',h.answerer_contact_id,'recordedAt',v.recorded_at,'modified',coalesce(h.current_revision>1,false),
 'isAnswerer',(h.answerer_user_id=a OR (h.origin='staff' AND h.answerer_user_id IS NULL)),
 'questionHidden',question_hidden,'notice',CASE WHEN NOT question_hidden THEN jsonb_build_object('managed',n.managed,'planned_on',n.planned_on,'declined',n.declined,'revision',n.revision,
 'source',CASE WHEN n.declined AND (h.origin='tenant_app' OR h.answerer_user_id IS NOT NULL) THEN 'tenant_app' END) END,'withdrawable',NOT question_hidden AND v.choice='decline' AND n.declined AND NOT acted AND (h.answerer_user_id=a OR (h.origin='staff' AND h.answerer_user_id IS NULL)),'staffActed',acted,'activation',app.b089_activation(),'proposal',NULL,
 'eligible',l.status='active' AND l.start_date<=d AND l.end_date BETWEEN d AND d+60 AND l.terminated_on IS NULL
 AND (l.moved_out_on IS NULL OR l.moved_out_on>d) AND v.choice IS NULL AND (h.answerer_user_id IS NULL OR h.answerer_user_id=a)
 AND NOT acted AND n.planned_on IS NULL,
 'editable',NOT question_hidden AND l.status='active' AND l.start_date<=d AND l.end_date>=d AND l.terminated_on IS NULL
 AND (l.moved_out_on IS NULL OR l.moved_out_on>d) AND (h.answerer_user_id=a OR (h.origin='staff' AND h.answerer_user_id IS NULL)) AND NOT acted);
END $$;
CREATE OR REPLACE FUNCTION app.read_effective_move_out_notice(p_org uuid,p_lease uuid,p_today date)
RETURNS TABLE(managed boolean,planned_on date,source text,declined boolean,revision integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT h.lease_id IS NOT NULL,
 CASE WHEN h.lease_id IS NOT NULL THEN CASE WHEN v.status='active' THEN v.planned_move_out_on END
      WHEN l.moved_out_on>p_today THEN l.moved_out_on END,
 CASE WHEN h.lease_id IS NOT NULL THEN v.source WHEN l.moved_out_on>p_today THEN 'legacy_unknown' END,
 CASE WHEN h.lease_id IS NOT NULL THEN v.status='active' AND CASE WHEN v.giver_side IS NOT NULL THEN v.giver_side='tenant' ELSE v.source='tenant_app' END ELSE l.moved_out_on IS NULL AND l.renewal_status='declined' END,
 h.current_revision
 FROM public.leases l LEFT JOIN app.lease_move_out_notices h ON h.org_id=l.org_id AND h.lease_id=l.id
 LEFT JOIN app.lease_move_out_notice_versions v ON v.org_id=h.org_id AND v.lease_id=h.lease_id AND v.revision=h.current_revision
 WHERE l.org_id=p_org AND l.id=p_lease
$$;
CREATE OR REPLACE FUNCTION app.b089_legacy_notice_unmanaged(p_org uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS(
 SELECT 1 FROM app.lease_move_out_notices h
 JOIN app.lease_move_out_notice_versions v
 ON v.org_id=h.org_id AND v.lease_id=h.lease_id AND v.revision=h.current_revision
 WHERE h.org_id=p_org AND h.lease_id=p_lease AND v.status='active')
$$;
CREATE OR REPLACE FUNCTION app.r34_context(p_org uuid,p_lease uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('contextFingerprint',md5(jsonb_build_array(l.id,l.status,l.start_date,l.end_date,l.terminated_on,l.moved_out_on,l.renewal_status,l.property_id,p.timezone,to_jsonb(n))::text),
 'intentRevision',coalesce(i.current_revision,0),'noticeRevision',coalesce(h.current_revision,0),'timezone',p.timezone)
 FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
 LEFT JOIN app.lease_party_intents i ON i.org_id=l.org_id AND i.lease_id=l.id AND i.party_key='tenant'
 LEFT JOIN app.lease_move_out_notices h ON h.org_id=l.org_id AND h.lease_id=l.id
 CROSS JOIN LATERAL app.read_effective_move_out_notice(p_org,p_lease,(clock_timestamp() AT TIME ZONE p.timezone)::date) n
 WHERE l.org_id=p_org AND l.id=p_lease
$$;
CREATE OR REPLACE FUNCTION app.r34_save_handover_schedule(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,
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
 PERFORM 1 FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease AND party_key='tenant' FOR UPDATE;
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
 'handover_schedule_revisions',saved.id,'insert','handover_schedule_saved',
 jsonb_build_object('leaseId',p_lease,'oldRevisionId',old.id,'newRevisionId',saved.id,'requestId',p_request,
 'changedFields',(SELECT jsonb_agg(field) FROM (VALUES ('date',old.scheduled_on IS DISTINCT FROM d),('time',old.scheduled_time IS DISTINCT FROM t),('timezone',old.scheduled_timezone IS DISTINCT FROM z),('note',old.note IS DISTINCT FROM p_note)) fields(field,changed) WHERE changed)),p_request);
 result:=jsonb_build_object('status','saved','revision',saved.revision,'date',d,'time',p_time,'timezone',z,'replayed',false,'toastKey','handoverScheduled');
 INSERT INTO app.handover_schedule_receipts(org_id,actor_user_id,request_id,lease_id,revision_id,payload,result) VALUES(p_org,a,p_request,p_lease,saved.id,payload,result);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 RETURN result;
END $$;
CREATE OR REPLACE FUNCTION app.b071_intent_core(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,
 p_expected integer,p_fingerprint text,p_op text,p_choice text,p_date text,p_staff boolean,p_worker boolean,p_v2 boolean,p_b071 boolean,p_party text,p_channel text,p_stated text,p_notice integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; c uuid; l public.leases; z text; d date; planned date; fp text; payload jsonb; receipt app.lease_intent_receipts;
 h app.lease_party_intents; v app.lease_party_intent_versions; n record; nv app.lease_move_out_notice_versions;
 rev integer; nr integer; answer jsonb; source text; party_contact uuid; stated date;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF p_b071 THEN
  IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 ELSIF NOT app.b089_enabled(p_org,p_worker,p_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM set_config('lock_timeout','3s',true); PERFORM set_config('statement_timeout','8s',true);
 PERFORM app.b071_lock_archive(p_org,p_lease);
 a:=app.b089_context(p_org,p_live,p_env,p_session,p_staff);
 PERFORM app.b071_lock_context(p_org,p_lease);
 -- The context helper stabilized archive ancestry and the complete party set.
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease FOR UPDATE;
 IF l.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 SELECT ct.id INTO c FROM public.contacts ct JOIN public.lease_parties lp ON lp.org_id=ct.org_id AND lp.contact_id=ct.id
 WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant') AND ct.user_id=a AND ct.is_tenant AND ct.archived_at IS NULL
 ORDER BY ct.id LIMIT 1 FOR SHARE OF ct,lp;
 IF NOT p_staff AND NOT app.b086_tenant(p_org,p_lease,a) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT p_staff AND c IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 SELECT timezone INTO z FROM public.properties WHERE org_id=p_org AND id=l.property_id FOR SHARE;
 IF z IS NULL OR NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=z) THEN RAISE EXCEPTION 'invalid property timezone'; END IF;
 d:=(clock_timestamp() AT TIME ZONE z)::date;
 SELECT * INTO h FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease AND party_key=p_party FOR UPDATE;
 PERFORM 1 FROM app.lease_move_out_notices WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 SELECT * INTO v FROM app.lease_party_intent_versions WHERE org_id=p_org AND lease_id=p_lease AND party_key=p_party AND revision=h.current_revision;
 payload:=jsonb_build_array(p_lease,p_expected,p_fingerprint,p_op,p_choice,p_date,p_staff);
 IF p_b071 THEN payload:=jsonb_build_array('b071-v1',payload,p_party,p_channel,p_stated,p_notice); END IF;
 SELECT * INTO receipt FROM app.lease_intent_receipts WHERE org_id=p_org AND actor_user_id=a AND request_id=p_request FOR UPDATE;
 IF FOUND THEN
  IF receipt.payload=payload THEN RETURN receipt.result||'{"replayed":true}'::jsonb; END IF;
  RETURN '{"status":"conflict"}';
 END IF;
 fp:=md5(jsonb_build_array(l.id,l.start_date,l.end_date,l.status,l.terminated_on,l.moved_out_on,z)::text);
 IF p_expected IS DISTINCT FROM coalesce(h.current_revision,0) OR p_fingerprint IS DISTINCT FROM fp THEN RETURN '{"status":"conflict"}'; END IF;
 IF p_request IS NULL OR p_staff IS NULL OR p_op IS NULL OR p_op NOT IN ('answer','change','withdraw','staff_change')
 OR (p_staff AND p_op<>'staff_change') OR (NOT p_staff AND p_op='staff_change') THEN RETURN '{"status":"invalid"}'; END IF;
 IF NOT p_staff AND h.answerer_user_id IS NOT NULL AND h.answerer_user_id<>a THEN RETURN '{"status":"answered"}'; END IF;
 IF NOT p_staff AND EXISTS(SELECT 1 FROM app.b071_open_staff_actions WHERE org_id=p_org AND lease_id=p_lease AND kind IN ('renewal_drafted','handover_scheduled')) THEN RETURN '{"status":"locked"}'; END IF;
 IF p_staff AND NOT p_b071 AND h.lease_id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 IF NOT p_staff AND (l.status<>'active' OR l.start_date>d OR l.end_date IS NULL OR l.end_date<d OR l.terminated_on IS NOT NULL OR l.moved_out_on<=d)
 THEN RETURN '{"status":"not_found"}'; END IF;
 IF p_op='answer' AND (v.choice IS NOT NULL OR l.end_date>d+60) THEN RETURN '{"status":"conflict"}'; END IF;
 IF p_op IN ('change','withdraw') AND v.choice IS NULL THEN RETURN '{"status":"conflict"}'; END IF;
 IF p_op='withdraw' THEN
  IF p_choice IS NOT NULL OR p_date IS NOT NULL OR v.choice<>'decline' THEN RETURN '{"status":"invalid"}'; END IF;
 ELSE
  IF p_choice IS NULL OR p_choice NOT IN ('renew','decline','undecided') THEN RETURN '{"status":"invalid"}'; END IF;
  IF p_choice='decline' THEN
   BEGIN
    IF p_date IS NULL OR p_date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RAISE EXCEPTION 'date'; END IF;
    planned:=p_date::date;
    IF (NOT p_staff AND (planned<d OR planned>l.end_date OR l.end_date IS NULL)) OR NOT isfinite(planned) OR planned<DATE '0001-01-01' OR planned>DATE '9999-12-31' THEN RAISE EXCEPTION 'date'; END IF;
   EXCEPTION WHEN OTHERS THEN IF p_staff THEN RETURN jsonb_build_object('status','invalid_date','message','請輸入有效的日期。'); END IF; RETURN jsonb_build_object('status','invalid_date','message','請選擇今天至 '||l.end_date::text||' 之間的日期。'); END;
  ELSIF p_date IS NOT NULL THEN RETURN '{"status":"invalid"}'; END IF;
 END IF;
 SELECT * INTO n FROM app.read_effective_move_out_notice(p_org,p_lease,d);
 SELECT vv.* INTO nv FROM app.lease_move_out_notice_versions vv JOIN app.lease_move_out_notices hh
 ON hh.org_id=vv.org_id AND hh.lease_id=vv.lease_id AND hh.current_revision=vv.revision WHERE hh.org_id=p_org AND hh.lease_id=p_lease;
 IF n.planned_on IS NOT NULL AND nv.giver_party_key IS DISTINCT FROM p_party THEN RETURN '{"status":"conflict"}'; END IF;
 IF p_b071 THEN
  IF p_notice IS DISTINCT FROM coalesce(n.revision,0) THEN RETURN '{"status":"conflict"}'; END IF;
  IF NOT app.b071_mutable(p_org,p_lease) THEN RETURN '{"status":"locked"}'; END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('in_person','phone','message','other') THEN RETURN '{"status":"invalid"}'; END IF;
  BEGIN
   IF p_stated IS NULL OR p_stated !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RAISE EXCEPTION 'date'; END IF;
   stated:=p_stated::date;
   IF NOT isfinite(stated) OR stated<DATE '0001-01-01' OR stated>DATE '9999-12-31' THEN RAISE EXCEPTION 'date'; END IF;
  EXCEPTION WHEN OTHERS THEN RETURN '{"status":"invalid_date"}'; END;
  IF p_party<>'tenant' THEN
   SELECT ct.id INTO party_contact FROM public.contacts ct JOIN public.property_owners po ON po.org_id=ct.org_id AND po.owner_contact_id=ct.id
   WHERE ct.org_id=p_org AND 'owner:'||ct.id::text=p_party AND ct.is_owner AND ct.archived_at IS NULL
   AND po.property_id=l.property_id AND po.effective_from<=d AND (po.effective_to IS NULL OR po.effective_to>=d)
   ORDER BY ct.id LIMIT 1 FOR SHARE OF ct,po;
   IF party_contact IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
  END IF;
 END IF;
 rev:=coalesce(h.current_revision,0)+1;
 IF h.lease_id IS NULL THEN
  INSERT INTO app.lease_party_intents(org_id,lease_id,party_key,side,party_contact_id,origin,answerer_user_id,answerer_contact_id,current_revision)
  VALUES(p_org,p_lease,p_party,CASE WHEN p_party='tenant' THEN 'tenant' ELSE 'owner' END,party_contact,
   CASE WHEN p_staff THEN 'staff' ELSE 'tenant_app' END,CASE WHEN NOT p_staff THEN a END,CASE WHEN NOT p_staff THEN c END,rev);
 ELSE UPDATE app.lease_party_intents SET current_revision=rev,
  answerer_user_id=CASE WHEN NOT p_staff AND answerer_user_id IS NULL THEN a ELSE answerer_user_id END,
  answerer_contact_id=CASE WHEN NOT p_staff AND answerer_contact_id IS NULL THEN c ELSE answerer_contact_id END
  WHERE org_id=p_org AND lease_id=p_lease AND party_key=p_party; END IF;
 source:=CASE WHEN p_staff THEN 'staff' ELSE 'tenant_app' END;
 INSERT INTO app.lease_party_intent_versions(org_id,lease_id,revision,choice,operation,source,recorder_user_id,stated_on,predecessor,party_key,staff_channel)
 VALUES(p_org,p_lease,rev,p_choice,p_op,source,a,coalesce(stated,d),CASE WHEN rev>1 THEN rev-1 END,p_party,p_channel);
 IF p_choice='decline' OR (nv.status='active' AND nv.giver_party_key=p_party) THEN
  nr:=coalesce(n.revision,0)+1;
  INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES(p_org,p_lease,nr)
  ON CONFLICT(org_id,lease_id) DO UPDATE SET current_revision=EXCLUDED.current_revision;
  INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_contact_id,notice_on,recorder_user_id,intent_revision,predecessor,intent_party_key,giver_side,giver_party_key,staff_channel)
  VALUES(p_org,p_lease,nr,CASE WHEN p_choice='decline' THEN 'active' ELSE 'withdrawn' END,coalesce(planned,nv.planned_move_out_on),source,
  coalesce(party_contact,h.answerer_contact_id,c),coalesce(stated,nv.notice_on,d),a,rev,CASE WHEN nr>1 THEN nr-1 END,p_party,CASE WHEN p_party='tenant' THEN 'tenant' ELSE 'owner' END,p_party,p_channel);
 END IF;
 INSERT INTO app.lease_intent_audit(org_id,lease_id,actor_user_id,persona,operation,old_revision,new_revision,request_id,changed_fields,party_key)
 VALUES(p_org,p_lease,a,CASE WHEN p_staff THEN 'staff' ELSE 'tenant' END,p_op,h.current_revision,rev,p_request,jsonb_build_object('choice',p_choice,'plannedOn',planned,'source',source),p_party);
 IF p_b071 THEN
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id)
  VALUES(p_org,a,CASE WHEN app.has_role(p_org,'{admin}'::public.org_role[]) THEN 'admin' ELSE 'manager' END,
  'lease_party_intents',p_lease,'insert','renewal_intent_saved',jsonb_build_object('leaseId',p_lease,'partyKey',p_party,'revision',rev,'changedFields',jsonb_build_array('choice','notice')),p_request);
 END IF;
 answer:=jsonb_build_object('status','saved','revision',rev,'modified',rev>1);
 INSERT INTO app.lease_intent_receipts(org_id,actor_user_id,request_id,lease_id,payload,result) VALUES(p_org,a,p_request,p_lease,payload,answer);
 -- Recheck wall-clock expiry after any lock wait, before returning success.
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,p_staff);
 IF p_b071 AND NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RAISE EXCEPTION 'errors.notFound'; END IF;
 RETURN answer;
END $$;
CREATE OR REPLACE FUNCTION app.b089_write(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,
 p_expected integer,p_fingerprint text,p_op text,p_choice text,p_date text,p_staff boolean,p_worker boolean,p_v2 boolean)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.b071_intent_core(p_org,p_live,p_env,p_session,p_lease,p_request,p_expected,p_fingerprint,p_op,p_choice,p_date,p_staff,p_worker,p_v2,false,'tenant',NULL,NULL,NULL)
$$;

CREATE TABLE app.lease_renewal_term_revisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 revision integer NOT NULL CHECK(revision>0), predecessor integer,
 actor_user_id uuid NOT NULL REFERENCES auth.users(id), request_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 inputs jsonb NOT NULL, terms jsonb NOT NULL, context_fingerprint text NOT NULL, deposit_override_reason text,
 start_date date NOT NULL, months integer NOT NULL CHECK(months>0), monthly_rent_minor bigint NOT NULL CHECK(monthly_rent_minor>=0),
 due_day integer NOT NULL CHECK(due_day BETWEEN 1 AND 31), deposit_months numeric NOT NULL CHECK(deposit_months>=0 AND mod(deposit_months,0.5)=0),
 currency text NOT NULL, minor_unit integer NOT NULL CHECK(minor_unit BETWEEN 0 AND 4), end_date date NOT NULL, deposit_amount_minor bigint NOT NULL CHECK(deposit_amount_minor>=0),
 UNIQUE(org_id,lease_id,revision), UNIQUE(org_id,id),
 FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 FOREIGN KEY(org_id,lease_id,predecessor) REFERENCES app.lease_renewal_term_revisions(org_id,lease_id,revision),
 CHECK(predecessor IS NULL AND revision=1 OR predecessor=revision-1)
);
CREATE TABLE app.b071_renewal_handoffs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, live_org_id uuid NOT NULL,
 environment text NOT NULL CHECK(environment IN ('live','sandbox')),
 lease_id uuid NOT NULL, actor_user_id uuid NOT NULL REFERENCES auth.users(id), terms_revision integer NOT NULL,
 snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '2 hours'),
 consumed_at timestamptz, new_lease_id uuid,
 FOREIGN KEY(org_id,lease_id,terms_revision) REFERENCES app.lease_renewal_term_revisions(org_id,lease_id,revision),
 FOREIGN KEY(org_id,new_lease_id) REFERENCES public.leases(org_id,id),
 UNIQUE(org_id,new_lease_id),
 CHECK(expires_at>created_at), CHECK((consumed_at IS NULL)=(new_lease_id IS NULL))
);
ALTER TABLE app.b071_renewal_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b071_renewal_handoffs FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE app.lease_renewal_receipts (
 org_id uuid NOT NULL, actor_user_id uuid NOT NULL REFERENCES auth.users(id), request_id uuid NOT NULL,
 lease_id uuid NOT NULL, operation text NOT NULL CHECK(operation IN ('terms','create')),
 payload jsonb NOT NULL, result jsonb NOT NULL, new_lease_id uuid,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,actor_user_id,request_id), UNIQUE(org_id,new_lease_id),
 FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 FOREIGN KEY(org_id,new_lease_id) REFERENCES public.leases(org_id,id),
 CHECK((operation='create')=(new_lease_id IS NOT NULL))
);
CREATE TABLE app.lease_renewal_audit (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, actor_user_id uuid NOT NULL,
 request_id uuid NOT NULL, operation text NOT NULL CHECK(operation IN ('terms','create')),
 lease_id uuid NOT NULL, changed_fields jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(org_id,actor_user_id,request_id) REFERENCES app.lease_renewal_receipts(org_id,actor_user_id,request_id)
);
ALTER TABLE app.lease_renewal_term_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lease_renewal_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lease_renewal_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_renewal_term_revisions,app.lease_renewal_receipts,app.lease_renewal_audit FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b071_immutable BEFORE UPDATE OR DELETE ON app.lease_renewal_term_revisions FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b071_no_truncate BEFORE TRUNCATE ON app.lease_renewal_term_revisions FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b071_immutable BEFORE UPDATE OR DELETE ON app.lease_renewal_receipts FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b071_no_truncate BEFORE TRUNCATE ON app.lease_renewal_receipts FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b071_immutable BEFORE UPDATE OR DELETE ON app.lease_renewal_audit FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b071_no_truncate BEFORE TRUNCATE ON app.lease_renewal_audit FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();

CREATE FUNCTION app.b071_enabled(p_org uuid,p_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.organizations orgrow JOIN public.platform_settings flagrow ON flagrow.key='lease_renewal'
 WHERE orgrow.id=p_org AND (p_v2 IS TRUE OR orgrow.feature_flags->'brand_v2'='true'::jsonb)
 AND orgrow.feature_flags->'brand_v3'='true'::jsonb AND orgrow.feature_flags->'lease_renewal'='true'::jsonb
 AND flagrow.value->'enabled'='true'::jsonb AND jsonb_typeof(flagrow.value->'allowed_org_ids')='array'
 AND CASE WHEN jsonb_typeof(flagrow.value->'allowed_org_ids')='array' THEN NOT EXISTS(SELECT 1 FROM jsonb_array_elements(flagrow.value->'allowed_org_ids') item(value) WHERE jsonb_typeof(item.value)<>'string' OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') ELSE false END
 AND flagrow.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))
$$;
CREATE FUNCTION app.b071_admission(p_org uuid,p_live uuid,p_env text,p_session uuid,p_v2 boolean,p_write boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.r34_identity(p_org,p_live,p_env,p_session);
 IF NOT app.b071_enabled(p_org,p_v2) THEN RETURN false; END IF;
 IF NOT app.is_member(p_org) OR NOT app.has_role(p_org,CASE WHEN p_write THEN '{admin,manager}'::public.org_role[] ELSE '{admin,manager,accountant}'::public.org_role[] END)
 OR ((p_write OR NOT app.has_role(p_org,'{accountant}'::public.org_role[])) AND NOT coalesce('leases.edit'=ANY(app.b017_effective(p_live,auth.uid())),false))
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN true;
END $$;
CREATE FUNCTION app.b071_mutable(p_org uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.leases oldrow WHERE oldrow.org_id=p_org AND oldrow.id=p_lease
 AND oldrow.status='active' AND oldrow.start_date<=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date
 AND oldrow.end_date BETWEEN (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date AND (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+60
 AND oldrow.terminated_on IS NULL AND (oldrow.moved_out_on IS NULL OR oldrow.moved_out_on>(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date)
 AND oldrow.renewal_status IS DISTINCT FROM 'renewed'
 AND NOT EXISTS(SELECT 1 FROM app.b071_open_staff_actions fact WHERE fact.org_id=p_org AND fact.lease_id=p_lease AND fact.kind='renewal_drafted'))
$$;
-- Private exact wizard tuple validator. All minor-unit calculations are numeric integers.
CREATE FUNCTION app.b071_terms(p_inputs jsonb,p_currency text,p_unit integer) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE start_on date; end_on date; months_n integer; due_n integer; rent_n numeric; deposit_n numeric; half_n numeric;
BEGIN
 IF p_inputs IS NULL OR jsonb_typeof(p_inputs) IS DISTINCT FROM 'object' OR (SELECT count(*) FROM jsonb_object_keys(p_inputs))<>5
 OR NOT p_inputs ?& ARRAY['startDate','months','rent','dueDay','depositMonths']
 OR EXISTS(SELECT 1 FROM jsonb_each(p_inputs) item WHERE jsonb_typeof(item.value)<>'string') THEN RETURN NULL; END IF;
 IF (p_inputs->>'startDate') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR (p_inputs->>'months') !~ '^[1-9][0-9]{0,3}$'
 OR (p_inputs->>'dueDay') !~ '^([1-9]|[12][0-9]|3[01])$' OR (p_inputs->>'rent') !~ '^[0-9]+(\.[0-9]+)?$'
 OR (p_inputs->>'depositMonths') !~ '^[0-9]+(\.0|\.5)?$' OR p_unit NOT BETWEEN 0 AND 4 THEN RETURN NULL; END IF;
 start_on:=(p_inputs->>'startDate')::date; months_n:=(p_inputs->>'months')::integer; due_n:=(p_inputs->>'dueDay')::integer;
 IF start_on<DATE '0001-01-01' OR start_on>DATE '9999-12-31' THEN RETURN NULL; END IF;
 -- Match addCalendarMonths: JS overflow from the first of the destination month, minus one day.
 end_on:=((date_trunc('month',start_on::timestamp)+make_interval(months=>months_n,years=>CASE WHEN extract(year FROM start_on)<100 THEN 1900 ELSE 0 END))::date+extract(day FROM start_on)::integer-2);
 IF end_on>DATE '9999-12-31' THEN RETURN NULL; END IF;
 rent_n:=(p_inputs->>'rent')::numeric*power(10::numeric,p_unit); half_n:=(p_inputs->>'depositMonths')::numeric;
 deposit_n:=CASE WHEN p_currency='TWD' THEN round(rent_n/100*half_n)*100 ELSE round(rent_n*half_n) END;
 IF half_n*2>9007199254740991 OR length(p_inputs->>'rent')>32 OR rent_n<>trunc(rent_n) OR (p_currency='TWD' AND mod(rent_n,100)<>0)
 OR length(split_part(p_inputs->>'rent','.',2))>p_unit OR rent_n>9007199254740991 OR deposit_n>9007199254740991 THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('startDate',start_on,'endDate',end_on,'rentMinor',rent_n::bigint::text,'frequency','monthly','dueDay',due_n,
 'depositMinor',deposit_n::bigint::text,'currency',p_currency,'minorUnit',p_unit);
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END $$;
ALTER TABLE app.lease_renewal_term_revisions ADD CONSTRAINT b071_terms_exact CHECK(
 app.b071_terms(inputs,currency,minor_unit) IS NOT NULL AND terms=app.b071_terms(inputs,currency,minor_unit)
 AND start_date::text=inputs->>'startDate' AND months=(inputs->>'months')::integer AND due_day=(inputs->>'dueDay')::integer
 AND deposit_months=(inputs->>'depositMonths')::numeric AND monthly_rent_minor=(terms->>'rentMinor')::bigint
 AND deposit_amount_minor=(terms->>'depositMinor')::bigint AND end_date::text=terms->>'endDate');
-- No fabricated owner rows; explicit intent always beats rules, even rules OFF.
CREATE FUNCTION app.b071_owner_renewal_context(p_org uuid,p_lease uuid,p_rent text,p_currency text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH owners AS (
 SELECT DISTINCT ct.id,ct.display_name FROM public.leases oldrow
 JOIN public.properties property ON property.org_id=oldrow.org_id AND property.id=oldrow.property_id
 JOIN public.property_owners binding ON binding.org_id=oldrow.org_id AND binding.property_id=oldrow.property_id
 JOIN public.contacts ct ON ct.org_id=binding.org_id AND ct.id=binding.owner_contact_id AND ct.is_owner AND ct.archived_at IS NULL
 WHERE oldrow.org_id=p_org AND oldrow.id=p_lease AND binding.effective_from<=(clock_timestamp() AT TIME ZONE property.timezone)::date AND (binding.effective_to IS NULL OR binding.effective_to>=(clock_timestamp() AT TIME ZONE property.timezone)::date)
 ), cards AS (
 SELECT owners.id,owners.display_name,hi.current_revision,vi.choice,rr.revision rule_revision,rr.renewal_rule,rr.created_at,
 EXISTS(SELECT 1 FROM public.organizations orgrow JOIN public.platform_settings flagrow ON flagrow.key='owner_rules'
 WHERE orgrow.id=p_org AND orgrow.feature_flags->'owner_rules'='true'::jsonb AND flagrow.value->'enabled'='true'::jsonb
 AND jsonb_typeof(flagrow.value->'allowed_org_ids')='array' AND CASE WHEN jsonb_typeof(flagrow.value->'allowed_org_ids')='array' THEN NOT EXISTS(SELECT 1 FROM jsonb_array_elements(flagrow.value->'allowed_org_ids') item(value) WHERE jsonb_typeof(item.value)<>'string' OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') ELSE false END
 AND flagrow.value->'allowed_org_ids' @> jsonb_build_array(p_org::text)) rule_on,
 oldrow.rent_amount_minor,oldrow.rent_frequency,oldrow.currency
 FROM owners JOIN public.leases oldrow ON oldrow.org_id=p_org AND oldrow.id=p_lease
 LEFT JOIN app.lease_party_intents hi ON hi.org_id=p_org AND hi.lease_id=p_lease AND hi.party_key='owner:'||owners.id::text
 LEFT JOIN app.lease_party_intent_versions vi ON vi.org_id=hi.org_id AND vi.lease_id=hi.lease_id AND vi.party_key=hi.party_key AND vi.revision=hi.current_revision
 LEFT JOIN LATERAL (SELECT rule.* FROM app.b091_owner_rule_revisions rule WHERE rule.org_id=p_org AND rule.owner_contact_id=owners.id ORDER BY rule.revision DESC LIMIT 1) rr ON true
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('partyKey','owner:'||id::text,'contactId',id,'name',display_name,
 'revision',coalesce(current_revision,0),'choice',CASE WHEN current_revision IS NOT NULL THEN coalesce(choice,'undecided')
 WHEN NOT rule_on THEN 'undecided' WHEN coalesce(renewal_rule,'delegate_notify')='delegate_notify' THEN 'renew'
 WHEN renewal_rule='delegate_unless_lower' AND currency=p_currency AND p_rent ~ '^[0-9]+$'
 AND p_rent::numeric*(CASE rent_frequency WHEN 'monthly' THEN 1 WHEN 'quarterly' THEN 3 WHEN 'yearly' THEN 12 END)>=rent_amount_minor THEN 'renew' ELSE 'undecided' END,
 'ruleRevision',CASE WHEN current_revision IS NULL AND rule_on THEN coalesce(rule_revision,0) END,
 'rule',CASE WHEN current_revision IS NULL AND rule_on THEN coalesce(renewal_rule,'delegate_notify') END,
 'ruleDate',CASE WHEN current_revision IS NULL AND rule_on THEN created_at END) ORDER BY id),'[]'::jsonb) FROM cards
$$;
CREATE FUNCTION app.b071_snapshot(p_org uuid,p_lease uuid,p_inputs jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE oldrow public.leases; money_unit integer; new_terms jsonb; owner_cards jsonb; tenant_choice text; tenant_revision integer;
 notice_revision integer; primary_row record; snapshot jsonb; zone text; last_terms integer; deposit_rule record; deposit_state text:='none';
BEGIN
 SELECT * INTO oldrow FROM public.leases WHERE org_id=p_org AND id=p_lease;
 IF oldrow.id IS NULL THEN RETURN NULL; END IF;
 SELECT minor_unit INTO money_unit FROM public.currencies WHERE code=oldrow.currency;
 SELECT false regional_enabled,NULL::uuid rule_id,NULL::numeric max_months,NULL::text enforcement INTO deposit_rule;
 new_terms:=app.b071_terms(p_inputs,oldrow.currency,money_unit);
 IF new_terms IS NOT NULL THEN
  SELECT * INTO deposit_rule FROM public.resolve_deposit_rule(p_org,oldrow.property_id,(new_terms->>'startDate')::date);
  IF NOT FOUND THEN RAISE EXCEPTION 'deposit policy unavailable'; END IF;
  IF NOT deposit_rule.regional_enabled AND (p_inputs->>'depositMonths')::numeric>2 THEN deposit_state:='reason';
  ELSIF deposit_rule.regional_enabled AND deposit_rule.max_months IS NOT NULL AND (p_inputs->>'depositMonths')::numeric>deposit_rule.max_months THEN
   deposit_state:=CASE deposit_rule.enforcement WHEN 'hard_block' THEN 'block' WHEN 'override_required' THEN 'reason' WHEN 'warn' THEN 'warn' ELSE 'none' END;
  END IF;
 END IF;
 owner_cards:=app.b071_owner_renewal_context(p_org,p_lease,new_terms->>'rentMinor',oldrow.currency);
 SELECT vi.choice,hi.current_revision INTO tenant_choice,tenant_revision FROM app.lease_party_intents hi
 JOIN app.lease_party_intent_versions vi ON vi.org_id=hi.org_id AND vi.lease_id=hi.lease_id AND vi.party_key=hi.party_key AND vi.revision=hi.current_revision
 WHERE hi.org_id=p_org AND hi.lease_id=p_lease AND hi.party_key='tenant';
 SELECT current_revision INTO notice_revision FROM app.lease_move_out_notices WHERE org_id=p_org AND lease_id=p_lease;
 SELECT ct.id,ct.user_id INTO primary_row FROM public.lease_parties lp JOIN public.contacts ct ON ct.org_id=lp.org_id AND ct.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role='primary' AND ct.is_tenant AND ct.archived_at IS NULL;
 SELECT timezone INTO zone FROM public.properties WHERE org_id=p_org AND id=oldrow.property_id;
 SELECT max(revision) INTO last_terms FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=p_lease;
 snapshot:=jsonb_build_object('leaseId',p_lease,'targetId',coalesce(oldrow.target_room_id,oldrow.target_unit_id),'propertyId',oldrow.property_id,
 'successorLeaseId',(SELECT fact.source_record_id FROM app.b071_open_staff_actions fact WHERE fact.org_id=p_org AND fact.lease_id=p_lease AND fact.kind='renewal_drafted' LIMIT 1),
 'tenantContactId',primary_row.id,'tenantUserId',primary_row.user_id,'tenantChoice',tenant_choice,'intentRevision',coalesce(tenant_revision,0),
 'depositPolicy',to_jsonb(deposit_rule),'depositState',deposit_state,
 'noticeRevision',coalesce(notice_revision,0),'termsRevision',coalesce(last_terms,0),'owners',owner_cards,
 'bindings',coalesce((SELECT jsonb_agg(jsonb_build_array(binding.id,binding.owner_contact_id,binding.effective_from,binding.effective_to,binding.ownership_bp) ORDER BY binding.id)
 FROM public.property_owners binding WHERE binding.org_id=p_org AND binding.property_id=oldrow.property_id),'[]'::jsonb),
 'baseline',md5(to_jsonb(oldrow)::text),'terms',new_terms,'inputs',p_inputs,
 'intentFingerprint',md5(jsonb_build_array(oldrow.id,oldrow.start_date,oldrow.end_date,oldrow.status,oldrow.terminated_on,oldrow.moved_out_on,zone)::text));
 RETURN snapshot||jsonb_build_object('fingerprint',md5(snapshot::text),'mutable',app.b071_mutable(p_org,p_lease),
 'ready',coalesce(tenant_choice='renew',false) AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(owner_cards) card WHERE card->>'choice'<>'renew')
 AND primary_row.user_id IS NOT NULL AND new_terms IS NOT NULL AND deposit_state<>'block'
 AND NOT EXISTS(SELECT 1 FROM public.leases occupied WHERE occupied.org_id=p_org AND occupied.status IN ('active','pending_signature')
 AND daterange(occupied.start_date,occupied.end_date,'[]') && daterange((new_terms->>'startDate')::date,(new_terms->>'endDate')::date,'[]')
 AND ((oldrow.target_room_id IS NOT NULL AND (occupied.target_room_id=oldrow.target_room_id OR occupied.target_unit_id=oldrow.unit_id))
 OR (oldrow.target_unit_id IS NOT NULL AND occupied.unit_id=oldrow.unit_id))));
END $$;
CREATE FUNCTION app.b071_read_renewal(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_inputs jsonb,p_cursor integer,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot jsonb; histories jsonb; saved_terms jsonb; zone text;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,false) THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT to_jsonb(termrow) INTO saved_terms FROM app.lease_renewal_term_revisions termrow WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
 p_inputs:=coalesce(p_inputs,saved_terms->'inputs');
 snapshot:=app.b071_snapshot(p_org,p_lease,p_inputs);
 IF snapshot IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 SELECT p.timezone INTO zone FROM public.properties p JOIN public.leases l ON l.org_id=p.org_id AND l.property_id=p.id WHERE l.org_id=p_org AND l.id=p_lease;
 SELECT coalesce(jsonb_agg(to_jsonb(vrow) ORDER BY vrow.party_key,vrow.revision DESC),'[]'::jsonb) INTO histories FROM
 (SELECT * FROM app.lease_party_intent_versions WHERE org_id=p_org AND lease_id=p_lease AND (p_cursor IS NULL OR revision<p_cursor) ORDER BY revision DESC,party_key LIMIT 50) vrow;
 RETURN snapshot||jsonb_build_object('status','ready','history',histories,'savedTerms',saved_terms,
 'currentTerms',(SELECT jsonb_build_object('startDate',start_date,'endDate',end_date,'rentMinor',rent_amount_minor::text,'frequency',rent_frequency,'dueDay',due_day,'depositMinor',deposit_amount_minor::text,'currency',currency,
 'minorUnit',(SELECT minor_unit FROM public.currencies WHERE code=currency)) FROM public.leases WHERE org_id=p_org AND id=p_lease),
 'notice',(SELECT to_jsonb(effective) FROM app.read_effective_move_out_notice(p_org,p_lease,(clock_timestamp() AT TIME ZONE zone)::date) effective));
END $$;
-- Order: archive property advisory SHARED -> lease UPDATE -> sorted DISTINCT
-- tenant/owner contacts SHARE -> bindings SHARE -> property/parties/heads -> recheck.
-- updateProperty and seedPortfolio take the matching EXCLUSIVE advisory first;
-- B091 and updateOwner take contacts before bindings. Never take a table lock or
-- follow a newly discovered member after waiting: changed sets fail with 40001.
-- Row locks do not predicate-lock an empty set or prevent later binding inserts.
CREATE FUNCTION app.b071_lock_context(p_org uuid,p_lease uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE property_key uuid; archive_property uuid; binding_ids uuid[]; contact_ids uuid[];
BEGIN
 archive_property:=app.b071_lock_archive(p_org,p_lease);
 SELECT property_id INTO property_key FROM public.leases WHERE org_id=p_org AND id=p_lease FOR UPDATE;
 IF property_key IS DISTINCT FROM archive_property THEN RAISE EXCEPTION 'renewal ancestry changed' USING ERRCODE='40001'; END IF;
 SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO binding_ids FROM public.property_owners WHERE org_id=p_org AND property_id=property_key;
 SELECT coalesce(array_agg(DISTINCT contact_key ORDER BY contact_key),'{}') INTO contact_ids FROM (
 SELECT contact_id contact_key FROM public.lease_parties WHERE org_id=p_org AND lease_id=p_lease
 UNION SELECT owner_contact_id FROM public.property_owners WHERE org_id=p_org AND property_id=property_key) members;
 PERFORM 1 FROM public.contacts WHERE org_id=p_org AND id=ANY(contact_ids) ORDER BY id FOR SHARE;
 PERFORM 1 FROM public.property_owners WHERE org_id=p_org AND id=ANY(binding_ids) ORDER BY id FOR SHARE;
 PERFORM 1 FROM public.properties WHERE org_id=p_org AND id=property_key FOR SHARE;
 PERFORM 1 FROM public.lease_parties WHERE org_id=p_org AND lease_id=p_lease ORDER BY contact_id FOR SHARE;
 PERFORM 1 FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease ORDER BY party_key FOR UPDATE;
 PERFORM 1 FROM app.lease_move_out_notices WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 IF binding_ids IS DISTINCT FROM (SELECT coalesce(array_agg(id ORDER BY id),'{}') FROM public.property_owners WHERE org_id=p_org AND property_id=property_key)
 OR contact_ids IS DISTINCT FROM (SELECT coalesce(array_agg(DISTINCT contact_key ORDER BY contact_key),'{}') FROM (
 SELECT contact_id contact_key FROM public.lease_parties WHERE org_id=p_org AND lease_id=p_lease
 UNION SELECT owner_contact_id FROM public.property_owners WHERE org_id=p_org AND property_id=property_key) members)
 THEN RAISE EXCEPTION 'renewal context changed' USING ERRCODE='40001'; END IF;
END $$;
CREATE FUNCTION app.b071_record_party_intent(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,
 p_party text,p_expected integer,p_notice integer,p_fingerprint text,p_choice text,p_channel text,p_stated text,p_date text,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_party IS NULL OR (p_party<>'tenant' AND p_party !~ '^owner:[0-9a-f-]{36}$') THEN RETURN '{"status":"invalid"}'; END IF;
 PERFORM app.b071_lock_archive(p_org,p_lease);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 PERFORM 1 FROM public.platform_settings WHERE key IN ('lease_renewal','owner_rules') ORDER BY key FOR SHARE;
 PERFORM app.b071_lock_context(p_org,p_lease);
 RETURN app.b071_intent_core(p_org,p_live,p_env,p_session,p_lease,p_request,p_expected,p_fingerprint,'staff_change',p_choice,p_date,true,false,p_v2,true,p_party,p_channel,p_stated,p_notice);
END $$;
CREATE FUNCTION app.b071_save_renewal_terms(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,p_expected text,p_inputs jsonb,p_reason text,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot jsonb; prior app.lease_renewal_receipts; payload jsonb; result jsonb; next_rev integer;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM app.b071_lock_archive(p_org,p_lease);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 PERFORM 1 FROM public.platform_settings WHERE key IN ('lease_renewal','owner_rules') ORDER BY key FOR SHARE;
 PERFORM app.b071_lock_context(p_org,p_lease);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 payload:=jsonb_build_array('terms-v1',p_lease,p_expected,p_inputs,p_reason);
 SELECT * INTO prior FROM app.lease_renewal_receipts WHERE org_id=p_org AND actor_user_id=auth.uid() AND request_id=p_request;
 IF FOUND THEN IF prior.payload=payload THEN RETURN prior.result||'{"replayed":true}'; ELSE RETURN '{"status":"conflict"}'; END IF; END IF;
 snapshot:=app.b071_snapshot(p_org,p_lease,p_inputs);
 IF snapshot->>'fingerprint' IS DISTINCT FROM p_expected THEN RETURN '{"status":"conflict"}'; END IF;
 IF snapshot->'mutable' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"locked"}'; END IF;
 IF snapshot->'ready' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"invalid"}'; END IF;
 IF snapshot->>'depositState'='reason' AND coalesce(btrim(p_reason),'')='' THEN RETURN '{"status":"invalid","key":"errors.depositCap"}'; END IF;
 next_rev:=(snapshot->>'termsRevision')::integer+1;
 INSERT INTO app.lease_renewal_term_revisions(org_id,lease_id,revision,predecessor,actor_user_id,request_id,inputs,terms,context_fingerprint,start_date,months,monthly_rent_minor,due_day,deposit_months,currency,minor_unit,end_date,deposit_amount_minor,deposit_override_reason)
 VALUES(p_org,p_lease,next_rev,CASE WHEN next_rev>1 THEN next_rev-1 END,auth.uid(),p_request,p_inputs,snapshot->'terms',p_expected,
 (p_inputs->>'startDate')::date,(p_inputs->>'months')::integer,(snapshot->'terms'->>'rentMinor')::bigint,(p_inputs->>'dueDay')::integer,
 (p_inputs->>'depositMonths')::numeric,snapshot->'terms'->>'currency',(snapshot->'terms'->>'minorUnit')::integer,
 (snapshot->'terms'->>'endDate')::date,(snapshot->'terms'->>'depositMinor')::bigint,nullif(btrim(p_reason),''));
 result:=jsonb_build_object('status','saved','revision',next_rev);
 INSERT INTO app.lease_renewal_receipts(org_id,actor_user_id,request_id,lease_id,operation,payload,result) VALUES(p_org,auth.uid(),p_request,p_lease,'terms',payload,result);
 INSERT INTO app.lease_renewal_audit(org_id,actor_user_id,request_id,lease_id,operation,changed_fields) VALUES(p_org,auth.uid(),p_request,p_lease,'terms','["inputs"]');
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id)
 VALUES(p_org,auth.uid(),CASE WHEN app.has_role(p_org,'{admin}'::public.org_role[]) THEN 'admin' ELSE 'manager' END,
 'lease_renewal_term_revisions',p_lease,'insert','renewal_terms_saved',jsonb_build_object('leaseId',p_lease,'revision',next_rev,'changedFields',jsonb_build_array('inputs')),p_request);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 RETURN result;
END $$;
-- MGT-130 AC6: issue only from current saved terms, never client-supplied linked fields.
CREATE FUNCTION app.b071_issue_handoff(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_revision integer,p_fingerprint text,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE terms_row app.lease_renewal_term_revisions; view_row jsonb; handoff_id uuid;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM app.b071_lock_archive(p_org,p_lease);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 PERFORM 1 FROM public.platform_settings WHERE key IN ('lease_renewal','owner_rules') ORDER BY key FOR SHARE;
 PERFORM app.b071_lock_context(p_org,p_lease);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT * INTO terms_row FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
 IF terms_row.id IS NULL OR terms_row.revision IS DISTINCT FROM p_revision THEN RETURN '{"status":"conflict"}'; END IF;
 view_row:=app.b071_snapshot(p_org,p_lease,terms_row.inputs);
 IF view_row->>'fingerprint' IS DISTINCT FROM p_fingerprint THEN RETURN '{"status":"conflict"}'; END IF;
 IF view_row->'mutable' IS DISTINCT FROM 'true'::jsonb OR view_row->'ready' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"locked"}'; END IF;
 IF view_row->>'depositState'='reason' AND nullif(btrim(terms_row.deposit_override_reason),'') IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 INSERT INTO app.b071_renewal_handoffs(org_id,live_org_id,environment,lease_id,actor_user_id,terms_revision,snapshot)
 VALUES(p_org,p_live,p_env,p_lease,auth.uid(),terms_row.revision,view_row) RETURNING id INTO handoff_id;
 RETURN jsonb_build_object('status','issued','handoffId',handoff_id);
END $$;
-- Private resolver: admission is repeated by each service gateway before this function.
-- Consumed projections are only useful to prepare's exact receipt replay, even after expiry.
CREATE FUNCTION app.b071_handoff_context(p_org uuid,p_live uuid,p_env text,p_handoff uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE handoff app.b071_renewal_handoffs; terms_row app.lease_renewal_term_revisions; view_row jsonb;
BEGIN
 SELECT * INTO handoff FROM app.b071_renewal_handoffs WHERE id=p_handoff AND org_id=p_org
 AND live_org_id=p_live AND environment=p_env AND actor_user_id=auth.uid();
 IF handoff.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 IF handoff.consumed_at IS NULL AND handoff.expires_at<=clock_timestamp() THEN RETURN '{"status":"expired"}'; END IF;
 SELECT * INTO terms_row FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=handoff.lease_id AND revision=handoff.terms_revision;
 IF handoff.consumed_at IS NULL THEN
  view_row:=app.b071_snapshot(p_org,handoff.lease_id,terms_row.inputs);
  IF (view_row->>'termsRevision')::integer IS DISTINCT FROM handoff.terms_revision
   OR view_row->>'fingerprint' IS DISTINCT FROM handoff.snapshot->>'fingerprint' THEN RETURN '{"status":"conflict"}'; END IF;
  IF view_row->'mutable' IS DISTINCT FROM 'true'::jsonb OR view_row->'ready' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"locked"}'; END IF;
 END IF;
 RETURN handoff.snapshot||jsonb_build_object('status','ready','handoffId',handoff.id,'inputs',terms_row.inputs,'depositReason',coalesce(terms_row.deposit_override_reason,''));
END $$;
CREATE FUNCTION app.b071_read_handoff(p_org uuid,p_live uuid,p_env text,p_session uuid,p_handoff uuid,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 RETURN app.b071_handoff_context(p_org,p_live,p_env,p_handoff);
END $$;
-- Invoked on createLease's SAME transaction after ancestry admission. Locks survive role reset.
CREATE FUNCTION app.b071_prepare_create(p_org uuid,p_live uuid,p_env text,p_session uuid,p_handoff uuid,p_payload jsonb,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior app.lease_renewal_receipts; view_row jsonb; handoff app.b071_renewal_handoffs;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 -- Consent-bearing session context precedes any handoff access; it locks no property/lease rows,
 -- so the archive advisory below still precedes every physical lease/row lock (F1).
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 SELECT * INTO handoff FROM app.b071_renewal_handoffs WHERE id=p_handoff AND org_id=p_org
 AND live_org_id=p_live AND environment=p_env AND actor_user_id=auth.uid();
 PERFORM app.b071_lock_archive(p_org,handoff.lease_id);
 PERFORM 1 FROM public.platform_settings WHERE key IN ('lease_renewal','owner_rules') ORDER BY key FOR SHARE;
 SELECT * INTO handoff FROM app.b071_renewal_handoffs WHERE id=p_handoff AND org_id=p_org
 AND live_org_id=p_live AND environment=p_env AND actor_user_id=auth.uid() FOR UPDATE;
 IF handoff.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 IF handoff.consumed_at IS NOT NULL THEN
  view_row:=app.b071_handoff_context(p_org,p_live,p_env,p_handoff);
  IF view_row->>'status'<>'ready' THEN RETURN view_row; END IF;
  SELECT * INTO prior FROM app.lease_renewal_receipts WHERE org_id=p_org AND actor_user_id=auth.uid() AND request_id=p_handoff;
  IF prior.operation='create' AND prior.lease_id=handoff.lease_id AND prior.new_lease_id=handoff.new_lease_id
   AND prior.payload=jsonb_build_object('context',view_row,'input',p_payload)
  THEN RETURN prior.result||'{"replayed":true}'; END IF;
  RETURN '{"status":"conflict"}';
 END IF;
 -- Expiry limits fresh creation, not recovery of an already committed result.
 IF handoff.expires_at<=clock_timestamp() THEN RETURN '{"status":"expired"}'; END IF;
 PERFORM app.b071_lock_context(p_org,handoff.lease_id);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 view_row:=app.b071_handoff_context(p_org,p_live,p_env,p_handoff);
 IF view_row->>'status'<>'ready' THEN RETURN view_row; END IF;
 IF EXISTS(SELECT 1 FROM public.leases existing WHERE existing.org_id=p_org AND existing.idempotency_key=p_handoff::text)
 THEN RETURN '{"status":"conflict"}'; END IF;
 RETURN view_row;
END $$;
CREATE FUNCTION app.b071_record_renewal_created(p_org uuid,p_live uuid,p_env text,p_session uuid,p_handoff uuid,p_payload jsonb,p_new uuid,p_result jsonb,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot jsonb; fresh jsonb; old_id uuid; request_key uuid; source_row public.leases; answer jsonb;
 handoff app.b071_renewal_handoffs; terms_row app.lease_renewal_term_revisions;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RAISE EXCEPTION 'errors.notFound'; END IF;
 -- Consent-bearing session context precedes any handoff access (share locks on org/session/member rows only).
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 SELECT * INTO handoff FROM app.b071_renewal_handoffs WHERE id=p_handoff AND org_id=p_org
 AND live_org_id=p_live AND environment=p_env AND actor_user_id=auth.uid();
 PERFORM app.b071_lock_archive(p_org,handoff.lease_id);
 SELECT * INTO handoff FROM app.b071_renewal_handoffs WHERE id=p_handoff AND org_id=p_org
 AND live_org_id=p_live AND environment=p_env AND actor_user_id=auth.uid() FOR UPDATE;
 IF handoff.id IS NULL OR handoff.consumed_at IS NOT NULL OR handoff.expires_at<=clock_timestamp()
 THEN RAISE EXCEPTION 'renewal handoff invalid' USING ERRCODE='40001'; END IF;
 old_id:=handoff.lease_id; request_key:=p_handoff;
 PERFORM app.b071_lock_context(p_org,old_id);
 SELECT * INTO terms_row FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=old_id AND revision=handoff.terms_revision;
 fresh:=app.b071_snapshot(p_org,old_id,terms_row.inputs);
 IF fresh->>'fingerprint' IS DISTINCT FROM handoff.snapshot->>'fingerprint'
 OR (fresh->>'termsRevision')::integer IS DISTINCT FROM handoff.terms_revision
 OR fresh->'mutable' IS DISTINCT FROM 'true'::jsonb
 THEN RAISE EXCEPTION 'renewal handoff changed' USING ERRCODE='40001'; END IF;
 -- The newly inserted successor now occupies the target. Validate every OTHER overlap;
 -- all other readiness inputs are fingerprint-bound under the original context locks.
 IF EXISTS(SELECT 1 FROM public.leases occupied JOIN public.leases oldrow ON oldrow.org_id=p_org AND oldrow.id=old_id
 WHERE occupied.org_id=p_org AND occupied.id<>p_new AND occupied.status IN ('active','pending_signature')
 AND daterange(occupied.start_date,occupied.end_date,'[]') && daterange(terms_row.start_date,terms_row.end_date,'[]')
 AND ((oldrow.target_room_id IS NOT NULL AND (occupied.target_room_id=oldrow.target_room_id OR occupied.target_unit_id=oldrow.unit_id))
 OR (oldrow.target_unit_id IS NOT NULL AND occupied.unit_id=oldrow.unit_id)))
 THEN RAISE EXCEPTION 'renewal target occupied' USING ERRCODE='40001'; END IF;
 snapshot:=handoff.snapshot||jsonb_build_object('status','ready','handoffId',handoff.id,'inputs',terms_row.inputs,'depositReason',coalesce(terms_row.deposit_override_reason,''));
 SELECT * INTO source_row FROM public.leases WHERE org_id=p_org AND id=p_new AND xmin::text::bigint=(pg_current_xact_id()::text::numeric%4294967296)::bigint;
 IF source_row.id IS NULL OR source_row.previous_lease_id IS DISTINCT FROM old_id OR source_row.created_by IS DISTINCT FROM auth.uid()
 OR source_row.idempotency_key IS DISTINCT FROM request_key::text OR source_row.status<>'pending_signature' OR source_row.esign_status<>'sent'
 OR coalesce(source_row.target_room_id,source_row.target_unit_id)::text IS DISTINCT FROM snapshot->>'targetId'
 OR source_row.start_date::text IS DISTINCT FROM snapshot->'terms'->>'startDate' OR source_row.end_date::text IS DISTINCT FROM snapshot->'terms'->>'endDate'
 OR source_row.rent_amount_minor::numeric IS DISTINCT FROM (snapshot->'terms'->>'rentMinor')::numeric
 OR source_row.deposit_amount_minor::numeric IS DISTINCT FROM (snapshot->'terms'->>'depositMinor')::numeric
 OR source_row.due_day IS DISTINCT FROM (snapshot->'terms'->>'dueDay')::integer
 OR source_row.currency IS DISTINCT FROM snapshot->'terms'->>'currency' OR source_row.rent_frequency<>'monthly'
 OR source_row.deposit_months IS DISTINCT FROM (snapshot->'inputs'->>'depositMonths')::numeric
 OR (snapshot->>'depositState'='reason' AND (nullif(btrim(source_row.deposit_override_reason),'') IS NULL OR source_row.deposit_overridden_by IS DISTINCT FROM auth.uid() OR source_row.deposit_overridden_at IS NULL))
 OR NOT EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org AND lp.lease_id=p_new AND lp.role='primary' AND lp.contact_id::text=snapshot->>'tenantContactId')
 THEN RAISE EXCEPTION 'renewal source mismatch' USING ERRCODE='23514'; END IF;
 answer:=p_result||jsonb_build_object('status','saved','leaseId',p_new,'tenantUserId',snapshot->>'tenantUserId');
 INSERT INTO app.lease_renewal_receipts(org_id,actor_user_id,request_id,lease_id,operation,payload,result,new_lease_id)
 VALUES(p_org,auth.uid(),request_key,old_id,'create',jsonb_build_object('context',snapshot,'input',p_payload),answer,p_new);
 INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id)
 VALUES(p_org,old_id,'renewal_drafted',p_new,auth.uid());
 INSERT INTO app.lease_renewal_audit(org_id,actor_user_id,request_id,lease_id,operation,changed_fields)
 VALUES(p_org,auth.uid(),request_key,old_id,'create',jsonb_build_object('newLeaseId',p_new,'intentRevision',snapshot->'intentRevision','noticeRevision',snapshot->'noticeRevision'));
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id)
 VALUES(p_org,auth.uid(),CASE WHEN app.has_role(p_org,'{admin}'::public.org_role[]) THEN 'admin' ELSE 'manager' END,
 'leases',p_new,'insert','renewal_created',jsonb_build_object('leaseId',old_id,'newLeaseId',p_new,'changedFields',jsonb_build_array('previous_lease_id')),request_key);
 UPDATE app.b071_renewal_handoffs SET consumed_at=clock_timestamp(),new_lease_id=p_new
 WHERE id=p_handoff AND org_id=p_org AND actor_user_id=auth.uid() AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'renewal handoff consumed' USING ERRCODE='40001'; END IF;
 RETURN answer;
END $$;
CREATE FUNCTION app.b071_matching_fact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_id uuid; org_key uuid;
BEGIN
 org_key:=NEW.org_id;
 IF TG_TABLE_NAME='lease_intent_staff_actions' THEN
  IF NEW.kind<>'renewal_drafted' THEN RETURN NULL; END IF; source_id:=NEW.source_record_id;
 ELSIF TG_TABLE_NAME='lease_renewal_receipts' THEN
  IF NEW.operation<>'create' THEN RETURN NULL; END IF; source_id:=NEW.new_lease_id;
 ELSE
  RETURN NULL;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.leases newrow JOIN app.lease_renewal_receipts receipt ON receipt.org_id=newrow.org_id AND receipt.new_lease_id=newrow.id AND receipt.operation='create'
 JOIN app.lease_intent_staff_actions fact ON fact.org_id=receipt.org_id AND fact.lease_id=receipt.lease_id AND fact.kind='renewal_drafted' AND fact.source_record_id=newrow.id AND fact.actor_user_id=receipt.actor_user_id
 WHERE newrow.org_id=org_key AND newrow.id=source_id AND newrow.previous_lease_id=receipt.lease_id AND newrow.created_by=receipt.actor_user_id
 AND newrow.idempotency_key=receipt.request_id::text
 AND EXISTS(SELECT 1 FROM app.b071_renewal_handoffs handoff WHERE handoff.id=receipt.request_id AND handoff.org_id=receipt.org_id AND handoff.actor_user_id=receipt.actor_user_id AND handoff.lease_id=receipt.lease_id AND handoff.new_lease_id=newrow.id AND handoff.consumed_at IS NOT NULL)
 AND coalesce(newrow.target_room_id,newrow.target_unit_id)::text=receipt.payload->'context'->>'targetId'
 AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=newrow.org_id AND lp.lease_id=newrow.id AND lp.role='primary' AND lp.contact_id::text=receipt.payload->'context'->>'tenantContactId'))
 THEN RAISE EXCEPTION 'renewal fact mismatch' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
-- No trigger on public.leases: previous_lease_id predates B-071 and other writers/fixtures may set it.
-- Fact integrity is enforced from the receipt and the fact side (both must match a real linked lease).
CREATE CONSTRAINT TRIGGER b071_matching_fact AFTER INSERT ON app.lease_renewal_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b071_matching_fact();
CREATE CONSTRAINT TRIGGER b071_matching_fact AFTER INSERT ON app.lease_intent_staff_actions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b071_matching_fact();
-- This is a lease lifecycle hook, not an e-sign version or paper-document void hook.
-- Runs in the writer's transaction; existing lease/version gateways already lock
-- their lease. Do not lock the predecessor here (avoids successor -> predecessor inversion).
CREATE FUNCTION app.b071_close_successor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM app.lease_intent_staff_actions fact
 WHERE fact.org_id=OLD.org_id AND fact.source_record_id=OLD.id AND fact.kind='renewal_drafted') THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM app.b071_renewal_fact_closures WHERE org_id=OLD.org_id AND source_record_id=OLD.id) THEN
  IF NEW.status<>'cancelled' OR NEW.esign_status='fully_signed' OR NEW.signed_at IS NOT NULL THEN
   RAISE EXCEPTION 'closed renewal successor cannot reopen' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 IF (NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status<>'cancelled')
 AND (NEW.esign_status IS NOT DISTINCT FROM OLD.esign_status OR NEW.esign_status<>'voided') THEN RETURN NEW; END IF;
 -- Historical signed evidence counts even after a paper contract/version is voided.
 IF OLD.signed_at IS NOT NULL OR NEW.signed_at IS NOT NULL OR OLD.esign_status='fully_signed' OR NEW.esign_status='fully_signed'
 OR EXISTS(SELECT 1 FROM app.lease_paper_contracts WHERE org_id=OLD.org_id AND lease_id=OLD.id)
 OR EXISTS(SELECT 1 FROM public.lease_signed_pdfs WHERE org_id=OLD.org_id AND lease_id=OLD.id)
 OR EXISTS(SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id=v.case_id
   WHERE c.org_id=OLD.org_id AND c.lease_id=OLD.id AND (v.status IN ('fully_signed','superseded') OR v.completed_at IS NOT NULL))
 OR EXISTS(SELECT 1 FROM public.lease_signatures sig JOIN public.lease_signature_events ev ON ev.org_id=sig.org_id AND ev.signature_id=sig.id
   WHERE sig.org_id=OLD.org_id AND sig.lease_id=OLD.id AND ev.event='signed') THEN RETURN NEW; END IF;
 INSERT INTO app.b071_renewal_fact_closures(org_id,lease_id,source_record_id,actor_user_id,reason)
 SELECT fact.org_id,fact.lease_id,fact.source_record_id,auth.uid(),CASE WHEN NEW.esign_status='voided' THEN 'voided' ELSE 'cancelled' END
 FROM app.lease_intent_staff_actions fact WHERE fact.org_id=OLD.org_id AND fact.source_record_id=OLD.id AND fact.kind='renewal_drafted';
 -- Existing occupancy exclusions key on lease.status, not esign_status.
 NEW.status:='cancelled';
 RETURN NEW;
END $$;
CREATE TRIGGER b071_close_successor BEFORE UPDATE ON public.leases FOR EACH ROW EXECUTE FUNCTION app.b071_close_successor();
REVOKE ALL ON FUNCTION app.b071_close_successor() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b071_contract_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.lease_intent_staff_actions fact WHERE fact.org_id=OLD.org_id AND fact.kind='renewal_drafted' AND (fact.lease_id=OLD.id OR fact.source_record_id=OLD.id)) THEN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'renewal contract is read only' USING ERRCODE='42501'; END IF;
  IF (NEW.org_id,NEW.previous_lease_id,NEW.created_by,NEW.idempotency_key,NEW.unit_id,NEW.target_room_id,NEW.target_unit_id)
   IS DISTINCT FROM (OLD.org_id,OLD.previous_lease_id,OLD.created_by,OLD.idempotency_key,OLD.unit_id,OLD.target_room_id,OLD.target_unit_id)
  THEN RAISE EXCEPTION 'renewal link is immutable' USING ERRCODE='42501'; END IF;
  -- New pending-signature lease keeps its existing signing/editor policy; freeze the OLD contract.
  IF EXISTS(SELECT 1 FROM app.lease_intent_staff_actions fact WHERE fact.org_id=OLD.org_id AND fact.lease_id=OLD.id AND fact.kind='renewal_drafted')
  AND (NEW.start_date,NEW.end_date,NEW.rent_amount_minor,NEW.rent_frequency,NEW.currency,NEW.due_day,NEW.deposit_amount_minor,NEW.deposit_months)
   IS DISTINCT FROM (OLD.start_date,OLD.end_date,OLD.rent_amount_minor,OLD.rent_frequency,OLD.currency,OLD.due_day,OLD.deposit_amount_minor,OLD.deposit_months)
  THEN RAISE EXCEPTION 'renewal contract is read only' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER b071_contract_guard BEFORE UPDATE OR DELETE ON public.leases FOR EACH ROW EXECUTE FUNCTION app.b071_contract_guard();

CREATE FUNCTION app.b071_party_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP<>'INSERT' AND EXISTS(SELECT 1 FROM app.lease_intent_staff_actions fact WHERE fact.org_id=OLD.org_id AND fact.kind='renewal_drafted'
 AND (fact.lease_id=OLD.lease_id OR (fact.source_record_id=OLD.lease_id AND OLD.role='primary'))) THEN
  RAISE EXCEPTION 'renewal party is read only' USING ERRCODE='42501';
 END IF;
 IF TG_OP<>'DELETE' AND EXISTS(SELECT 1 FROM app.lease_intent_staff_actions fact WHERE fact.org_id=NEW.org_id AND fact.kind='renewal_drafted'
 AND (fact.lease_id=NEW.lease_id OR (fact.source_record_id=NEW.lease_id AND NEW.role='primary'))) THEN
  RAISE EXCEPTION 'renewal party is read only' USING ERRCODE='42501';
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER b071_party_guard BEFORE INSERT OR UPDATE OR DELETE ON public.lease_parties FOR EACH ROW EXECUTE FUNCTION app.b071_party_guard();
REVOKE ALL ON FUNCTION app.b071_party_guard() FROM PUBLIC,anon,authenticated,service_role;

REVOKE ALL ON FUNCTION app.b071_intent_core(uuid,uuid,text,uuid,uuid,uuid,integer,text,text,text,text,boolean,boolean,boolean,boolean,text,text,text,integer),
 app.b071_enabled(uuid,boolean),app.b071_mutable(uuid,uuid),app.b071_terms(jsonb,text,integer),app.b071_owner_renewal_context(uuid,uuid,text,text),
 app.b071_handoff_context(uuid,uuid,text,uuid),app.b071_snapshot(uuid,uuid,jsonb),app.b071_lock_context(uuid,uuid),app.b071_matching_fact(),app.b071_contract_guard()
 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b071_admission(uuid,uuid,text,uuid,boolean,boolean),
 app.b071_issue_handoff(uuid,uuid,text,uuid,uuid,integer,text,boolean),app.b071_read_handoff(uuid,uuid,text,uuid,uuid,boolean),
 app.b071_read_renewal(uuid,uuid,text,uuid,uuid,jsonb,integer,boolean),
 app.b071_record_party_intent(uuid,uuid,text,uuid,uuid,uuid,text,integer,integer,text,text,text,text,text,boolean),
 app.b071_save_renewal_terms(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,text,boolean),
 app.b071_prepare_create(uuid,uuid,text,uuid,uuid,jsonb,boolean),app.b071_record_renewal_created(uuid,uuid,text,uuid,uuid,jsonb,uuid,jsonb,boolean)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b071_admission(uuid,uuid,text,uuid,boolean,boolean),
 app.b071_issue_handoff(uuid,uuid,text,uuid,uuid,integer,text,boolean),app.b071_read_handoff(uuid,uuid,text,uuid,uuid,boolean),
 app.b071_read_renewal(uuid,uuid,text,uuid,uuid,jsonb,integer,boolean),
 app.b071_record_party_intent(uuid,uuid,text,uuid,uuid,uuid,text,integer,integer,text,text,text,text,text,boolean),
 app.b071_save_renewal_terms(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,text,boolean),
 app.b071_prepare_create(uuid,uuid,text,uuid,uuid,jsonb,boolean),app.b071_record_renewal_created(uuid,uuid,text,uuid,uuid,jsonb,uuid,jsonb,boolean)
 TO service_role;
-- Last: complete producer, deferred source/fact/receipt integrity, matching createLease Worker required.
INSERT INTO app.b089_action_fact_producers(kind,registered_by_migration) VALUES('renewal_drafted','20261128110000_b071_renewal_s1.sql');
COMMIT;

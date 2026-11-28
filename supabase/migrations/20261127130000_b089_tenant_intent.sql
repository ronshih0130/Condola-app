-- TEN-57 AC1-8; design r3.1. Planned notices NEVER mutate leases.moved_out_on.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE TABLE app.lease_party_intents (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, side text NOT NULL DEFAULT 'tenant' CHECK(side='tenant'),
 answerer_user_id uuid NOT NULL REFERENCES auth.users(id), answerer_contact_id uuid NOT NULL,
 current_revision integer NOT NULL DEFAULT 0 CHECK(current_revision>=0),
 PRIMARY KEY(org_id,lease_id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 FOREIGN KEY(org_id,answerer_contact_id) REFERENCES public.contacts(org_id,id)
);
CREATE TABLE app.lease_party_intent_versions (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>0),
 choice text CHECK(choice IN ('renew','decline','undecided')), operation text NOT NULL CHECK(operation IN ('answer','change','withdraw','staff_change')),
 source text NOT NULL CHECK(source IN ('tenant_app','staff')), recorder_user_id uuid NOT NULL REFERENCES auth.users(id),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), stated_on date NOT NULL,
 predecessor integer, PRIMARY KEY(org_id,lease_id,revision),
 FOREIGN KEY(org_id,lease_id) REFERENCES app.lease_party_intents(org_id,lease_id),
 FOREIGN KEY(org_id,lease_id,predecessor) REFERENCES app.lease_party_intent_versions(org_id,lease_id,revision),
 CHECK(predecessor IS NULL AND revision=1 OR predecessor=revision-1)
);
CREATE TABLE app.lease_move_out_notices (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, current_revision integer NOT NULL CHECK(current_revision>0),
 PRIMARY KEY(org_id,lease_id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id)
);
CREATE TABLE app.lease_move_out_notice_versions (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>0),
 status text NOT NULL CHECK(status IN ('active','withdrawn')), planned_move_out_on date NOT NULL,
 source text NOT NULL CHECK(source IN ('tenant_app','staff','legacy_unknown')), giver_contact_id uuid,
 notice_on date NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), recorder_user_id uuid NOT NULL REFERENCES auth.users(id),
 intent_revision integer, predecessor integer, PRIMARY KEY(org_id,lease_id,revision),
 FOREIGN KEY(org_id,lease_id) REFERENCES app.lease_move_out_notices(org_id,lease_id),
 FOREIGN KEY(org_id,giver_contact_id) REFERENCES public.contacts(org_id,id),
 FOREIGN KEY(org_id,lease_id,intent_revision) REFERENCES app.lease_party_intent_versions(org_id,lease_id,revision),
 FOREIGN KEY(org_id,lease_id,predecessor) REFERENCES app.lease_move_out_notice_versions(org_id,lease_id,revision),
 CHECK(predecessor IS NULL AND revision=1 OR predecessor=revision-1)
);
ALTER TABLE app.lease_party_intents ADD CONSTRAINT b089_intent_current FOREIGN KEY(org_id,lease_id,current_revision)
 REFERENCES app.lease_party_intent_versions(org_id,lease_id,revision) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE app.lease_move_out_notices ADD CONSTRAINT b089_notice_current FOREIGN KEY(org_id,lease_id,current_revision)
 REFERENCES app.lease_move_out_notice_versions(org_id,lease_id,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE app.lease_intent_receipts (
 org_id uuid NOT NULL, actor_user_id uuid NOT NULL REFERENCES auth.users(id), request_id uuid NOT NULL,
 lease_id uuid NOT NULL, payload jsonb NOT NULL, result jsonb NOT NULL,
 payload_hash text GENERATED ALWAYS AS (md5(payload::text)) STORED,
 PRIMARY KEY(org_id,actor_user_id,request_id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id)
);
-- AC8 producer contract (no registrations are seeded by B-089):
-- B-071's 建立續約租約 migration registers renewal_drafted only when it ships
-- its writer of a linked renewal fact. Round 34 / MGT-131-AC9 排定點交時間
-- registers handover_scheduled only when its matching fact writer ships.
-- Each producer writes app.lease_intent_staff_actions below: session-derived
-- org_id, lease_id, matching kind, durable source_record_id, actor_user_id,
-- recorded_at (default). Renewal leaves all scheduled_* inputs NULL; handover
-- supplies scheduled_on and the property's scheduled_timezone, optional time.
-- Registration is deployment evidence, never a substitute for a per-lease fact.
CREATE TABLE app.b089_action_fact_producers (
 kind text PRIMARY KEY CHECK(kind IN ('renewal_drafted','handover_scheduled')),
 registered_by_migration text NOT NULL,
 registered_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.b089_action_fact_producers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b089_action_fact_producers FROM PUBLIC,anon,authenticated,service_role;
-- Round 34 / MGT-131-AC9 producer contract: actual saved move-out schedule, never a photo or empty record.
-- Future producers must lock authority -> lease -> parties -> heads; recheck expected revision;
-- insert this immutable fact atomically with schedule/link. Cancellation does not delete evidence.
CREATE TABLE app.lease_intent_staff_actions (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('renewal_drafted','handover_scheduled')),
 source_record_id uuid NOT NULL, actor_user_id uuid NOT NULL REFERENCES auth.users(id),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 -- Round 34: date required, time OPTIONAL. Never invent midnight for a date-only arrangement.
 scheduled_on date, scheduled_time time, scheduled_timezone text,
 scheduled_at timestamptz GENERATED ALWAYS AS ((scheduled_on+scheduled_time) AT TIME ZONE scheduled_timezone) STORED,
 PRIMARY KEY(org_id,lease_id,kind,source_record_id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 CHECK((kind='handover_scheduled' AND scheduled_on IS NOT NULL AND scheduled_timezone IS NOT NULL)
 OR (kind='renewal_drafted' AND scheduled_on IS NULL AND scheduled_time IS NULL AND scheduled_timezone IS NULL))
);
CREATE TABLE app.lease_intent_audit (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 actor_user_id uuid NOT NULL REFERENCES auth.users(id), persona text NOT NULL CHECK(persona IN ('tenant','staff')),
 operation text NOT NULL, old_revision integer, new_revision integer NOT NULL, request_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), changed_fields jsonb NOT NULL,
 FOREIGN KEY(org_id,lease_id,new_revision) REFERENCES app.lease_party_intent_versions(org_id,lease_id,revision)
);
ALTER TABLE app.lease_party_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_party_intents FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.lease_party_intent_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_party_intent_versions FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.lease_move_out_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_move_out_notices FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.lease_move_out_notice_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_move_out_notice_versions FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.lease_intent_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_intent_receipts FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.lease_intent_staff_actions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_intent_staff_actions FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.lease_intent_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_intent_audit FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b089_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN RAISE EXCEPTION 'immutable intent history' USING ERRCODE='42501'; END $$;
CREATE TRIGGER b089_immutable BEFORE UPDATE OR DELETE ON app.lease_party_intent_versions FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_no_truncate BEFORE TRUNCATE ON app.lease_party_intent_versions FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_immutable BEFORE UPDATE OR DELETE ON app.lease_move_out_notice_versions FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_no_truncate BEFORE TRUNCATE ON app.lease_move_out_notice_versions FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_immutable BEFORE UPDATE OR DELETE ON app.lease_intent_receipts FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_no_truncate BEFORE TRUNCATE ON app.lease_intent_receipts FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_immutable BEFORE UPDATE OR DELETE ON app.lease_intent_staff_actions FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_no_truncate BEFORE TRUNCATE ON app.lease_intent_staff_actions FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_immutable BEFORE UPDATE OR DELETE ON app.lease_intent_audit FOR EACH ROW EXECUTE FUNCTION app.b089_immutable();
CREATE TRIGGER b089_no_truncate BEFORE TRUNCATE ON app.lease_intent_audit FOR EACH STATEMENT EXECUTE FUNCTION app.b089_immutable();

INSERT INTO public.platform_settings(key,value) VALUES('tenant_intent','{"enabled":false,"allowed_org_ids":[],"expires_on":"2026-12-26"}') ON CONFLICT(key) DO NOTHING;
-- Producer readiness only; b089_enabled combines this with Worker/platform/org gates.
CREATE FUNCTION app.b089_activation() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH missing AS (
  SELECT kind FROM (VALUES ('renewal_drafted'),('handover_scheduled')) required(kind)
  WHERE NOT EXISTS(SELECT 1 FROM app.b089_action_fact_producers p WHERE p.kind=required.kind)
 )
 SELECT jsonb_build_object('ready',NOT EXISTS(SELECT 1 FROM missing),
 'missing',coalesce((SELECT jsonb_agg(kind ORDER BY kind) FROM missing),'[]'::jsonb))
$$;
CREATE FUNCTION app.b089_enabled(p_org uuid,p_worker boolean,p_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT p_worker IS TRUE AND (app.b089_activation()->'ready')='true'::jsonb AND EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=p_org
 AND (p_v2 IS TRUE OR o.feature_flags->'brand_v2'='true'::jsonb) AND o.feature_flags->'brand_v3'='true'::jsonb
 AND o.feature_flags->'tenant_intent'='true'::jsonb AND o.feature_flags->'move_out_notice'='true'::jsonb
 AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['tenant_intent','move_out_notice']) k WHERE NOT EXISTS(
 SELECT 1 FROM public.platform_settings f WHERE f.key=k AND f.value->'enabled'='true'::jsonb
 AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))))
$$;
-- Single effective reader. A tombstone suppresses BOTH legacy paths; no history scan or union.
CREATE FUNCTION app.read_effective_move_out_notice(p_org uuid,p_lease uuid,p_today date)
RETURNS TABLE(managed boolean,planned_on date,source text,declined boolean,revision integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT h.lease_id IS NOT NULL,
 CASE WHEN h.lease_id IS NOT NULL THEN CASE WHEN v.status='active' THEN v.planned_move_out_on END
      WHEN l.moved_out_on>p_today THEN l.moved_out_on END,
 CASE WHEN h.lease_id IS NOT NULL THEN v.source WHEN l.moved_out_on>p_today THEN 'legacy_unknown' END,
 CASE WHEN h.lease_id IS NOT NULL THEN v.status='active' AND v.source='tenant_app' ELSE l.moved_out_on IS NULL AND l.renewal_status='declined' END,
 h.current_revision
 FROM public.leases l LEFT JOIN app.lease_move_out_notices h ON h.org_id=l.org_id AND h.lease_id=l.id
 LEFT JOIN app.lease_move_out_notice_versions v ON v.org_id=h.org_id AND v.lease_id=h.lease_id AND v.revision=h.current_revision
 WHERE l.org_id=p_org AND l.id=p_lease
$$;
-- Authenticated read projection: same membership/pause/pending-firm gate as lease RLS.
-- r3.1 semantics remain exclusively in read_effective_move_out_notice.
CREATE FUNCTION app.b089_effective_move_out_notices(p_org uuid,p_today date)
RETURNS TABLE(lease_id uuid,managed boolean,planned_on date,source text,declined boolean,revision integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.is_member(p_org) THEN RETURN; END IF;
 RETURN QUERY
 SELECT l.id,n.managed,n.planned_on,n.source,n.declined,n.revision
 FROM public.leases l
 CROSS JOIN LATERAL app.read_effective_move_out_notice(p_org,l.id,p_today) n
 WHERE l.org_id=p_org;
END
$$;
REVOKE ALL ON FUNCTION app.b089_effective_move_out_notices(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b089_effective_move_out_notices(uuid,date) TO authenticated;

CREATE FUNCTION app.b089_context(p_org uuid,p_live uuid,p_env text,p_session uuid,p_staff boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 PERFORM 1 FROM public.organizations WHERE id IN (p_org,p_live) ORDER BY id FOR SHARE;
 SELECT user_id INTO a FROM public.auth_sessions WHERE id=p_session AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE;
 IF a IS NULL OR a IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.consents WHERE user_id=a AND terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND privacy_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND terms_version>='2026-10-22' AND privacy_version>='2026-10-22' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'consent_required' USING ERRCODE='42501'; END IF;
 IF p_staff THEN
  -- Native membership revocation must wait too, even when custom roles are OFF.
  PERFORM 1 FROM public.org_members WHERE org_id=p_live AND user_id=a FOR SHARE;
  PERFORM public.b017_authorize(p_org,a,p_session,'leases.edit',false);
  IF NOT app.has_role(p_org,'{admin,manager}'::public.org_role[]) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN a;
END $$;
CREATE FUNCTION app.b089_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_worker boolean,p_v2 boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; l public.leases; c uuid; z text; d date; h app.lease_party_intents; v app.lease_party_intent_versions; n record; acted boolean; fp text;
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
 SELECT * INTO h FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease;
 SELECT * INTO v FROM app.lease_party_intent_versions WHERE org_id=p_org AND lease_id=p_lease AND revision=h.current_revision;
 SELECT * INTO n FROM app.read_effective_move_out_notice(p_org,p_lease,d);
 acted:=EXISTS(SELECT 1 FROM app.lease_intent_staff_actions WHERE org_id=p_org AND lease_id=p_lease AND kind IN ('renewal_drafted','handover_scheduled'));
 fp:=md5(jsonb_build_array(l.id,l.start_date,l.end_date,l.status,l.terminated_on,l.moved_out_on,z)::text);
 RETURN jsonb_build_object('status','ready','revision',coalesce(h.current_revision,0),'fingerprint',fp,'today',d,'endDate',l.end_date,
 'currentTerms',jsonb_build_object('startDate',l.start_date,'endDate',l.end_date,'rentMinor',l.rent_amount_minor,'currency',l.currency),
 'choice',v.choice,'answererName',(SELECT display_name FROM public.contacts WHERE org_id=p_org AND id=h.answerer_contact_id),'answerer',h.answerer_contact_id,'recordedAt',v.recorded_at,'modified',coalesce(h.current_revision>1,false),
 'notice',to_jsonb(n),'staffActed',acted,'activation',app.b089_activation(),'proposal',NULL,
 'eligible',l.status='active' AND l.start_date<=d AND l.end_date BETWEEN d AND d+60 AND l.terminated_on IS NULL
 AND (l.moved_out_on IS NULL OR l.moved_out_on>d) AND v.choice IS NULL AND (h.answerer_user_id IS NULL OR h.answerer_user_id=a)
 AND NOT acted AND n.planned_on IS NULL,
 'editable',l.status='active' AND l.start_date<=d AND l.end_date>=d AND l.terminated_on IS NULL
 AND (l.moved_out_on IS NULL OR l.moved_out_on>d) AND h.answerer_user_id=a AND NOT acted);
END $$;
CREATE FUNCTION app.b089_write(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,
 p_expected integer,p_fingerprint text,p_op text,p_choice text,p_date text,p_staff boolean,p_worker boolean,p_v2 boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; c uuid; l public.leases; z text; d date; planned date; fp text; payload jsonb; receipt app.lease_intent_receipts;
 h app.lease_party_intents; v app.lease_party_intent_versions; n record; nv app.lease_move_out_notice_versions;
 rev integer; nr integer; answer jsonb; source text;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b089_enabled(p_org,p_worker,p_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM set_config('lock_timeout','3s',true); PERFORM set_config('statement_timeout','8s',true);
 a:=app.b089_context(p_org,p_live,p_env,p_session,p_staff);
 -- Same parent lock as B-002 UPDATE: all authority precedes this; no document lock precedes a lease.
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
 SELECT * INTO h FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 PERFORM 1 FROM app.lease_move_out_notices WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 SELECT * INTO v FROM app.lease_party_intent_versions WHERE org_id=p_org AND lease_id=p_lease AND revision=h.current_revision;
 payload:=jsonb_build_array(p_lease,p_expected,p_fingerprint,p_op,p_choice,p_date,p_staff);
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
 IF NOT p_staff AND EXISTS(SELECT 1 FROM app.lease_intent_staff_actions WHERE org_id=p_org AND lease_id=p_lease AND kind IN ('renewal_drafted','handover_scheduled')) THEN RETURN '{"status":"locked"}'; END IF;
 IF p_staff AND h.lease_id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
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
    IF planned<d OR planned>l.end_date OR l.end_date IS NULL THEN RAISE EXCEPTION 'date'; END IF;
   EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('status','invalid_date','message','請選擇今天至 '||l.end_date::text||' 之間的日期。'); END;
  ELSIF p_date IS NOT NULL THEN RETURN '{"status":"invalid"}'; END IF;
 END IF;
 SELECT * INTO n FROM app.read_effective_move_out_notice(p_org,p_lease,d);
 SELECT vv.* INTO nv FROM app.lease_move_out_notice_versions vv JOIN app.lease_move_out_notices hh
 ON hh.org_id=vv.org_id AND hh.lease_id=vv.lease_id AND hh.current_revision=vv.revision WHERE hh.org_id=p_org AND hh.lease_id=p_lease;
 IF NOT p_staff AND n.planned_on IS NOT NULL AND n.source IS DISTINCT FROM 'tenant_app' THEN RETURN '{"status":"conflict"}'; END IF;
 rev:=coalesce(h.current_revision,0)+1;
 IF h.lease_id IS NULL THEN
  INSERT INTO app.lease_party_intents(org_id,lease_id,answerer_user_id,answerer_contact_id,current_revision) VALUES(p_org,p_lease,a,c,rev);
 ELSE UPDATE app.lease_party_intents SET current_revision=rev WHERE org_id=p_org AND lease_id=p_lease; END IF;
 source:=coalesce(v.source,'tenant_app');
 INSERT INTO app.lease_party_intent_versions(org_id,lease_id,revision,choice,operation,source,recorder_user_id,stated_on,predecessor)
 VALUES(p_org,p_lease,rev,p_choice,p_op,source,a,d,CASE WHEN rev>1 THEN rev-1 END);
 IF p_choice='decline' OR (nv.status='active' AND nv.source='tenant_app') THEN
  nr:=coalesce(n.revision,0)+1;
  INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES(p_org,p_lease,nr)
  ON CONFLICT(org_id,lease_id) DO UPDATE SET current_revision=EXCLUDED.current_revision;
  INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_contact_id,notice_on,recorder_user_id,intent_revision,predecessor)
  VALUES(p_org,p_lease,nr,CASE WHEN p_choice='decline' THEN 'active' ELSE 'withdrawn' END,coalesce(planned,nv.planned_move_out_on),source,
  coalesce(h.answerer_contact_id,c),coalesce(nv.notice_on,d),a,rev,CASE WHEN nr>1 THEN nr-1 END);
 END IF;
 INSERT INTO app.lease_intent_audit(org_id,lease_id,actor_user_id,persona,operation,old_revision,new_revision,request_id,changed_fields)
 VALUES(p_org,p_lease,a,CASE WHEN p_staff THEN 'staff' ELSE 'tenant' END,p_op,h.current_revision,rev,p_request,jsonb_build_object('choice',p_choice,'plannedOn',planned,'source',source));
 answer:=jsonb_build_object('status','saved','revision',rev);
 INSERT INTO app.lease_intent_receipts(org_id,actor_user_id,request_id,lease_id,payload,result) VALUES(p_org,a,p_request,p_lease,payload,answer);
 -- Recheck wall-clock expiry after any lock wait, before returning success.
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,p_staff);
 RETURN answer;
END $$;
REVOKE ALL ON FUNCTION app.b089_immutable() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b089_enabled(uuid,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b089_enabled(uuid,boolean,boolean) TO service_role;
REVOKE ALL ON FUNCTION app.b089_activation() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b089_activation() TO service_role;
REVOKE ALL ON FUNCTION app.read_effective_move_out_notice(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.read_effective_move_out_notice(uuid,uuid,date) TO service_role;
REVOKE ALL ON FUNCTION app.b089_context(uuid,uuid,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b089_context(uuid,uuid,text,uuid,boolean) TO service_role;
REVOKE ALL ON FUNCTION app.b089_read(uuid,uuid,text,uuid,uuid,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b089_read(uuid,uuid,text,uuid,uuid,boolean,boolean) TO service_role;
REVOKE ALL ON FUNCTION app.b089_write(uuid,uuid,text,uuid,uuid,uuid,integer,text,text,text,text,boolean,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b089_write(uuid,uuid,text,uuid,uuid,uuid,integer,text,text,text,text,boolean,boolean,boolean) TO service_role;
-- Existing B-002 actual-date path: unmanaged leases retain legacy behavior. A managed notice
-- requires the correction gateway's expected revision; the old form cannot overwrite it blindly.
CREATE FUNCTION app.b089_legacy_notice_unmanaged(p_org uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS(
 SELECT 1 FROM app.lease_move_out_notices h
 JOIN app.lease_move_out_notice_versions v
 ON v.org_id=h.org_id AND v.lease_id=h.lease_id AND v.revision=h.current_revision
 WHERE h.org_id=p_org AND h.lease_id=p_lease AND v.status='active' AND v.source='tenant_app')
$$;
REVOKE ALL ON FUNCTION app.b089_legacy_notice_unmanaged(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b089_legacy_notice_unmanaged(uuid,uuid) TO service_role;
COMMIT;

-- PLT-55 / binding design-review-r1 amendments 1–16. New migration only.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Fail closed on all replaced bodies; hashes preserve dollar-quoted prosrc bytes.
DO $b120_preflight$
BEGIN
 -- 20261107090000_b037_line_rent_pushes.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b037_enabled(uuid)'::regprocedure)
  IS DISTINCT FROM '1a54e75eafa5c49ce43b1ac456415bf1' THEN RAISE EXCEPTION 'B120 preflight: app.b037_enabled changed' USING ERRCODE='23514'; END IF;
 -- 20261107100000_b038_line_repair_pushes.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b038_repair_enabled(uuid)'::regprocedure)
  IS DISTINCT FROM '83f5fcf6a0387c3b90cf7a0ce10895e6' THEN RAISE EXCEPTION 'B120 preflight: app.b038_repair_enabled changed' USING ERRCODE='23514'; END IF;
 -- 20261107105000_b039_line_dispatch_pushes.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b039_dispatch_push_enabled(uuid)'::regprocedure)
  IS DISTINCT FROM 'e582c9eeb4ca08d8dec54af40e56bc52' THEN RAISE EXCEPTION 'B120 preflight: app.b039_dispatch_push_enabled changed' USING ERRCODE='23514'; END IF;
 -- 20261107000000_b033_line_shared_foundation.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b033_push_fallback(uuid,uuid,uuid,uuid,text,uuid)'::regprocedure)
  IS DISTINCT FROM '745c739a78cf2d3da09d5c842caddb89' THEN RAISE EXCEPTION 'B120 preflight: app.b033_push_fallback changed' USING ERRCODE='23514'; END IF;
 -- 20261106235000_b028_notification_delivery_claims.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b028_delivery_complete(uuid,text,text,text,text)'::regprocedure)
  IS DISTINCT FROM '2864ca45ae6a8a995588b9440b250a23' THEN RAISE EXCEPTION 'B120 preflight: app.b028_delivery_complete changed' USING ERRCODE='23514'; END IF;
 -- 20261107080000_b028_notification_event_producers.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b028_delivery_claim(uuid,text,integer,integer)'::regprocedure)
  IS DISTINCT FROM '8972c2abbf44b4a6f1968e84d329d8be' THEN RAISE EXCEPTION 'B120 preflight: app.b028_delivery_claim changed' USING ERRCODE='23514'; END IF;
 -- 20261107090000_b037_line_rent_pushes.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b033_push_expire(uuid)'::regprocedure)
  IS DISTINCT FROM '68d5fdd1bdf75be4b339cac7c1e19aef' THEN RAISE EXCEPTION 'B120 preflight: app.b033_push_expire changed' USING ERRCODE='23514'; END IF;
 -- 20261124100000_b001_s3_bell.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b028_center_source_valid()'::regprocedure)
  IS DISTINCT FROM 'd888f692ae3e261015e0a661b579b608' THEN RAISE EXCEPTION 'B120 preflight: app.b028_center_source_valid changed' USING ERRCODE='23514'; END IF;
 -- 20261124150000_b001_s3_bell_2.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b028_center_recipient_valid()'::regprocedure)
  IS DISTINCT FROM '47ff10e82ef784e9ac2c2977ca4628d5' THEN RAISE EXCEPTION 'B120 preflight: app.b028_center_recipient_valid changed' USING ERRCODE='23514'; END IF;
 -- 20261124150000_b001_s3_bell_2.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure)
  IS DISTINCT FROM '7477704c2c76cf266b55a8a05da086c9' THEN RAISE EXCEPTION 'B120 preflight: app.b028_center_session changed' USING ERRCODE='23514'; END IF;
 -- 20261124100000_b001_s3_bell.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure)
  IS DISTINCT FROM 'be604a0ce6219c231fe58367e3fd55de' THEN RAISE EXCEPTION 'B120 preflight: app.b064_center_session changed' USING ERRCODE='23514'; END IF;
 -- 20261121140000_b064_center_destinations.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b064_center_vendor_account(text,uuid,uuid,uuid)'::regprocedure)
  IS DISTINCT FROM 'f9badf5616afc4faad0b218df765784e' THEN RAISE EXCEPTION 'B120 preflight: app.b064_center_vendor_account changed' USING ERRCODE='23514'; END IF;
END $b120_preflight$;

-- Deparse exact prior constraint expressions (S3-bell-2 kind + S3-bell source + original job key).
-- Temporary expected shape avoids assumptions about whitespace/casts across PG versions.
CREATE TEMP TABLE b120_expected_center (org_id uuid,kind text,b010_event_id uuid,neutral_source_id uuid,
 ticket_id uuid,job_id uuid,esign_notice_id uuid) ON COMMIT DROP;
ALTER TABLE pg_temp.b120_expected_center ADD CONSTRAINT b028_center_events_kind_check CHECK (kind IN ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked'));
ALTER TABLE pg_temp.b120_expected_center ADD CONSTRAINT b017_center_exact_source CHECK (
 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
);
ALTER TABLE pg_temp.b120_expected_center ADD CONSTRAINT b028_center_events_org_id_job_id_key UNIQUE(org_id,job_id);
DO $b120_constraints$
BEGIN
 IF (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='app.b028_center_events'::regclass AND c.conname='b028_center_events_kind_check')
 IS DISTINCT FROM (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='pg_temp.b120_expected_center'::regclass AND c.conname='b028_center_events_kind_check')
 THEN RAISE EXCEPTION 'B120 preflight: b028_center_events_kind_check changed' USING ERRCODE='23514'; END IF;
 IF (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='app.b028_center_events'::regclass AND c.conname='b017_center_exact_source')
 IS DISTINCT FROM (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='pg_temp.b120_expected_center'::regclass AND c.conname='b017_center_exact_source')
 THEN RAISE EXCEPTION 'B120 preflight: b017_center_exact_source changed' USING ERRCODE='23514'; END IF;
 IF (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='app.b028_center_events'::regclass AND c.conname='b028_center_events_org_id_job_id_key')
 IS DISTINCT FROM (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='pg_temp.b120_expected_center'::regclass AND c.conname='b028_center_events_org_id_job_id_key')
 THEN RAISE EXCEPTION 'B120 preflight: b028_center_events_org_id_job_id_key changed' USING ERRCODE='23514'; END IF;
END $b120_constraints$;
DROP TABLE pg_temp.b120_expected_center;

INSERT INTO public.platform_settings(key,value) VALUES
 ('handoff_notifications_v3','{"enabled":false,"allowed_org_ids":[],"review_on":"2027-01-24"}'::jsonb)
 ON CONFLICT(key) DO NOTHING;

-- Per-org admission epochs prevent old pending rows from coming back after OFF -> ON.
CREATE TABLE app.b120_admission_epochs(org_id uuid NOT NULL REFERENCES public.organizations(id),
 became_on_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(org_id,became_on_at));
ALTER TABLE app.b120_admission_epochs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b120_admission_epochs FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.b120_flag_value(p_value jsonb,p_flags jsonb,p_org uuid) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT (p_value->'enabled'='true'::jsonb AND jsonb_typeof(p_value->'allowed_org_ids')='array'
 AND p_value->'allowed_org_ids' @> jsonb_build_array(p_org::text) AND p_flags->'handoff_notifications_v3'='true'::jsonb) IS TRUE
$$;
CREATE FUNCTION app.b120_epoch_hook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v jsonb;
BEGIN
 IF TG_TABLE_NAME='platform_settings' THEN
  INSERT INTO app.b120_admission_epochs(org_id) SELECT o.id FROM public.organizations o
  WHERE app.b120_flag_value(NEW.value,o.feature_flags,o.id)
  AND NOT (TG_OP='UPDATE' AND app.b120_flag_value(OLD.value,o.feature_flags,o.id));
 ELSE
  SELECT value INTO v FROM public.platform_settings WHERE key='handoff_notifications_v3' FOR SHARE;
  IF app.b120_flag_value(v,NEW.feature_flags,NEW.id) AND NOT app.b120_flag_value(v,OLD.feature_flags,NEW.id) THEN
   INSERT INTO app.b120_admission_epochs(org_id) VALUES(NEW.id); END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER b120_setting_epoch AFTER INSERT OR UPDATE ON public.platform_settings
 FOR EACH ROW WHEN(NEW.key='handoff_notifications_v3') EXECUTE FUNCTION app.b120_epoch_hook();
CREATE TRIGGER b120_org_epoch AFTER UPDATE OF feature_flags ON public.organizations
 FOR EACH ROW WHEN(OLD.feature_flags->'handoff_notifications_v3' IS DISTINCT FROM NEW.feature_flags->'handoff_notifications_v3') EXECUTE FUNCTION app.b120_epoch_hook();

-- A missing org is UNKNOWN, not v2. The env half is supplied by trusted server code.
CREATE FUNCTION app.b120_brand(p_org uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT (o.feature_flags->'brand_v3'='true'::jsonb) IS TRUE
 AND (p_env_v2 IS TRUE OR (o.feature_flags->'brand_v2'='true'::jsonb) IS TRUE)
 FROM public.organizations o WHERE o.id=p_org
$$;
CREATE FUNCTION app.b120_legacy_allowed(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT app.b120_brand(p_org,current_setting('app.b120_env_v2',true)='true') IS FALSE
$$;
-- B028 events_flag deliberately accepts only its own two keys; B120 has a separate closed registry.
CREATE FUNCTION app.b120_flag(p_org uuid,p_key text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT p_key IN ('handoff_notifications_v3','notification_center_v2','payment_results_v2','handover_records','repair_approvals',
  'line_rent_push','line_repair_push','line_dispatch_push')
 AND (nullif(current_setting('app.active_org_id',true),'') IS NULL OR current_setting('app.active_org_id',true)=p_org::text)
 AND EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key=p_key
  WHERE o.id=p_org AND o.feature_flags->p_key='true'::jsonb AND f.value->'enabled'='true'::jsonb
  AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))
$$;
CREATE FUNCTION app.b120_enabled(p_org uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT app.b120_brand(p_org,p_env_v2) IS TRUE AND EXISTS(SELECT 1 FROM public.organizations o
 WHERE o.id=p_org AND o.environment='live' AND o.live_org_id IS NULL)
 AND app.b120_flag(p_org,'handoff_notifications_v3')
 AND (nullif(current_setting('app.active_org_id',true),'') IS NULL OR current_setting('app.active_org_id',true)=p_org::text)
$$;

CREATE TABLE app.b120_handoff_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES public.organizations(id),
 kind text NOT NULL CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed')),
 source_table text NOT NULL CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses')),
 source_id uuid NOT NULL, actor_id uuid, lease_id uuid, ticket_id uuid, unit_id uuid,
 created_tx_id bigint NOT NULL DEFAULT txid_current(),
 policy text NOT NULL DEFAULT 'v3' CHECK(policy='v3'), admitted_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(org_id,id), UNIQUE(org_id,source_table,source_id,kind),
 FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 FOREIGN KEY(org_id,ticket_id) REFERENCES public.maintenance_tickets(org_id,id),
 FOREIGN KEY(org_id,unit_id) REFERENCES public.units(org_id,id),
 CHECK(kind NOT IN ('payment_confirmed','handover_published','payment_report_edited','payment_report_withdrawn') OR lease_id IS NOT NULL),
 CHECK(kind NOT IN ('repair_approval_requested','dispatch_assigned','vendor_time_confirmed') OR ticket_id IS NOT NULL)
);
CREATE TABLE app.b120_handoff_recipients (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),org_id uuid NOT NULL,event_id uuid NOT NULL,
 persona text NOT NULL CHECK(persona IN ('tenant','owner','vendor','staff')),contact_id uuid,member_id uuid,member_org_id uuid,
 principal_id uuid REFERENCES auth.users(id), preference_key text NOT NULL CHECK(preference_key IN ('handoff_action','handoff_result')),
 UNIQUE(org_id,id), FOREIGN KEY(org_id,event_id) REFERENCES app.b120_handoff_events(org_id,id),
 FOREIGN KEY(org_id,contact_id) REFERENCES public.contacts(org_id,id),
 FOREIGN KEY(member_org_id,member_id) REFERENCES public.org_members(org_id,id),
 CHECK((persona='staff' AND member_id IS NOT NULL AND member_org_id IS NOT NULL AND contact_id IS NULL AND principal_id IS NOT NULL)
 OR (persona<>'staff' AND contact_id IS NOT NULL AND member_id IS NULL AND member_org_id IS NULL))
);
CREATE UNIQUE INDEX b120_recipient_identity ON app.b120_handoff_recipients(event_id,persona,coalesce(principal_id,contact_id,member_id));
CREATE TABLE app.b120_handoff_deliveries (
 claim_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),org_id uuid NOT NULL,recipient_id uuid NOT NULL,
 notification_id uuid,email_attempt_id uuid REFERENCES app.b028_delivery_attempts(id),
 attempted_at timestamptz,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','email','suppressed','withheld')),
 reason text, UNIQUE(org_id,recipient_id),
 FOREIGN KEY(org_id,recipient_id) REFERENCES app.b120_handoff_recipients(org_id,id),
 FOREIGN KEY(org_id,notification_id) REFERENCES public.notifications(org_id,id)
);
-- Contact/principal switches have no public write gateway in L-S1; L-S3 supplies self-only settings.
CREATE TABLE app.b120_handoff_preferences (
 org_id uuid NOT NULL REFERENCES public.organizations(id),persona text NOT NULL CHECK(persona IN ('tenant','owner','vendor')),
 contact_id uuid NOT NULL,principal_id uuid REFERENCES auth.users(id),handoff_action boolean NOT NULL DEFAULT true,
 handoff_result boolean NOT NULL DEFAULT true, PRIMARY KEY(org_id,persona,contact_id),
 FOREIGN KEY(org_id,contact_id) REFERENCES public.contacts(org_id,id)
);
ALTER TABLE app.b028_delivery_attempts ADD COLUMN b120_provider_started_at timestamptz;
ALTER TABLE app.b120_handoff_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b120_handoff_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b120_handoff_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b120_handoff_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b120_handoff_events,app.b120_handoff_recipients,app.b120_handoff_deliveries,app.b120_handoff_preferences FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b120_events_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON app.b120_handoff_events
 FOR EACH STATEMENT EXECUTE FUNCTION app.b028_notification_events_immutable();
CREATE TRIGGER b120_recipients_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON app.b120_handoff_recipients
 FOR EACH STATEMENT EXECUTE FUNCTION app.b028_notification_events_immutable();

-- AC4: live membership mapping, current custom-role authority, pause, B-059 unit OR assignment scope.
CREATE FUNCTION app.b120_staff(p_org uuid,p_permission text,p_ticket uuid DEFAULT NULL)
RETURNS TABLE(member_id uuid,user_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 WITH eligible AS (
 SELECT m.id,m.user_id,t.assigned_member_id FROM public.organizations o
 JOIN public.org_members m ON m.org_id=coalesce(o.live_org_id,o.id)
 LEFT JOIN public.maintenance_tickets t ON t.org_id=o.id AND t.id=p_ticket
 WHERE o.id=p_org AND m.status='active' AND NOT app.b056_member_paused(m.org_id,m.user_id)
 AND p_permission=ANY(app.b017_effective(m.org_id,m.user_id))
 AND (p_ticket IS NULL OR t.id IS NOT NULL)
 AND (p_ticket IS NULL OR m.role<>'maintenance' OR NOT app.b059_flag_on(p_org)
 OR t.assigned_member_id=m.id OR EXISTS(SELECT 1 FROM app.b059_unit_assignments a
 WHERE a.org_id=p_org AND a.unit_id=t.unit_id AND (a.member_id=m.id OR a.invitation_id IN
 (SELECT i.id FROM public.invitations i WHERE i.org_id=p_org AND i.accepted_by=m.user_id AND i.status='accepted')))))
 SELECT e.id,e.user_id FROM eligible e WHERE p_ticket IS NULL OR e.id=e.assigned_member_id
 OR NOT EXISTS(SELECT 1 FROM eligible a WHERE a.id=a.assigned_member_id)
$$;

-- Private source adapter. No caller text, link, recipient list or historical scan is accepted.
CREATE FUNCTION app.b120_emit(p_org uuid,p_source text,p_id uuid,p_env_v2 boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE s record;k text;e uuid;l uuid;t uuid;u uuid;actor uuid;contact uuid;persona text;permission text;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE OR NOT
  (app.b120_enabled(p_org,p_env_v2) OR app.b120_flag(p_org,'notification_center_v2')) THEN RETURN NULL; END IF;
 IF p_source='payments' THEN
  SELECT * INTO s FROM public.payments WHERE org_id=p_org AND id=p_id AND status='confirmed';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='payment_confirmed';l:=s.lease_id;contact:=s.payer_contact_id;persona:='tenant';actor:=auth.uid();
 ELSIF p_source='handover_versions' THEN
  SELECT * INTO s FROM app.handover_versions WHERE org_id=p_org AND id=p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='handover_published';l:=s.lease_id;actor:=s.created_by;persona:='tenant';
 ELSIF p_source='b013_estimate_versions' THEN
  SELECT * INTO s FROM app.b013_estimate_versions WHERE org_id=p_org AND id=p_id AND requires_owner_decision;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='repair_approval_requested';t:=s.ticket_id;contact:=s.designated_contact_id;actor:=s.submitted_by;persona:='owner';
 ELSIF p_source='b117_report_changes' THEN
  SELECT c.*,p.lease_id INTO s FROM app.b117_report_changes c JOIN public.payments p ON p.org_id=c.org_id AND p.id=c.payment_id
  WHERE c.org_id=p_org AND c.payment_id=p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:=CASE s.kind WHEN 'edit' THEN 'payment_report_edited' ELSE 'payment_report_withdrawn' END;
  l:=s.lease_id;actor:=s.actor_id;persona:='staff';permission:='pay.record';
 ELSIF p_source='repair_vendor_jobs' THEN
  SELECT j.* INTO s FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  WHERE j.org_id=p_org AND j.id=p_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
   AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL AND j.vendor_contact_id=t.assigned_vendor_contact_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='dispatch_assigned';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=auth.uid();
 ELSIF p_source='b088_time_responses' THEN
  SELECT r.*,j.vendor_contact_id INTO s FROM app.b088_time_responses r
  JOIN app.b013_repair_appointments a ON a.org_id=r.org_id AND a.id=r.appointment_id
  JOIN public.repair_vendor_jobs j ON j.org_id=a.org_id AND j.id=a.repair_vendor_job_id
  WHERE r.org_id=p_org AND r.id=p_id AND r.response='accepted';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='vendor_time_confirmed';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=s.actor_user_id;
 ELSIF p_source='invitations' THEN
  SELECT * INTO s FROM public.invitations WHERE org_id=p_org AND id=p_id AND kind='tenant' AND status='accepted';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='tenant_joined';actor:=s.accepted_by;persona:='staff';permission:='leases.edit';
 ELSIF p_source='unit_bindings' THEN
  SELECT * INTO s FROM app.unit_bindings WHERE org_id=p_org AND id=p_id AND status IN ('pending','lease_linked');
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='tenant_joined';actor:=s.user_id;u:=s.unit_id;l:=s.lease_id;persona:='staff';permission:='leases.edit';
 ELSE RETURN NULL; -- NOT BUILT / needs-copy sources are deliberately unregistered.
 END IF;
 INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,actor_id,lease_id,ticket_id,unit_id)
 VALUES(p_org,k,p_source,p_id,actor,l,t,u) ON CONFLICT DO NOTHING RETURNING id INTO e;
 IF e IS NULL THEN RETURN NULL; END IF; -- replay never adds newly authorized recipients
 IF persona='staff' THEN
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,member_id,member_org_id,principal_id,preference_key)
  SELECT p_org,e,'staff',m.member_id,(SELECT om.org_id FROM public.org_members om WHERE om.id=m.member_id),m.user_id,'handoff_result' FROM app.b120_staff(p_org,permission,t) m
  WHERE m.user_id IS DISTINCT FROM actor ON CONFLICT DO NOTHING;
 ELSE
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key)
  SELECT DISTINCT ON(coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id)) p_org,e,persona,c.id,app.b033_contact_user(c.org_id,c.id,persona),
   CASE WHEN k IN ('payment_confirmed','vendor_time_confirmed') THEN 'handoff_result' ELSE 'handoff_action' END
  FROM public.contacts c WHERE c.org_id=p_org AND c.archived_at IS NULL AND (actor IS NULL OR app.b033_contact_user(c.org_id,c.id,persona) IS DISTINCT FROM actor)
  AND ((persona='vendor' AND c.is_vendor AND c.id=contact) OR (persona='owner' AND c.is_owner AND c.id=contact) OR (persona='tenant' AND c.is_tenant
   AND (contact IS NULL OR c.id=contact) AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
    AND lp.lease_id=l AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))))
  ORDER BY coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id),c.id ON CONFLICT DO NOTHING;
 END IF;
 INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id)
 SELECT p_org,r.id FROM app.b120_handoff_recipients r WHERE r.event_id=e AND app.b120_enabled(p_org,p_env_v2);
 PERFORM app.b120_bell_emit(p_org,e,p_env_v2);
 RETURN e;
END $$;

-- PL/pgSQL EXCEPTION creates a subtransaction (savepoint). Even a query cancellation is
-- isolated; no source write, existing bell, or synchronous signing mail is changed.
CREATE FUNCTION app.b120_source_hook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 -- Cheap read-only rejection before opening the source isolation savepoint (amendment 8).
 IF app.b120_brand(NEW.org_id,current_setting('app.b120_env_v2',true)='true') IS NOT TRUE
 OR NOT (app.b120_enabled(NEW.org_id,current_setting('app.b120_env_v2',true)='true')
  OR app.b120_flag(NEW.org_id,'notification_center_v2')) THEN RETURN NULL; END IF;
 BEGIN
  IF TG_TABLE_NAME='payments' THEN
   IF NEW.status='confirmed' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
  ELSIF TG_TABLE_NAME='repair_vendor_jobs' THEN
   IF NEW.sharing_approved_at IS NOT NULL AND (TG_OP='INSERT' OR OLD.sharing_approved_at IS NULL) THEN
    PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
  ELSIF TG_TABLE_NAME='invitations' THEN
   IF NEW.status='accepted' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
  ELSIF TG_TABLE_NAME='b117_report_changes' THEN
   PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.payment_id,current_setting('app.b120_env_v2',true)='true');
  ELSE
   PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true');
  END IF;
 EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_source_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NULL;
END $$;
CREATE TRIGGER b120_vendor_shared AFTER INSERT OR UPDATE OF sharing_approved_at ON public.repair_vendor_jobs FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_tenant_accept AFTER INSERT ON app.b088_time_responses FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_payment AFTER INSERT OR UPDATE OF status ON public.payments FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_handover AFTER INSERT ON app.handover_versions FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_estimate AFTER INSERT ON app.b013_estimate_versions FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_report_change AFTER INSERT ON app.b117_report_changes FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
-- Covers acceptInviteV3Core -> acceptInvite and ALL unit_line_accept definitions, including room invites.
CREATE TRIGGER b120_invitation AFTER INSERT OR UPDATE OF status ON public.invitations FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_binding AFTER INSERT ON app.unit_bindings FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();

CREATE FUNCTION app.b120_recipient_current(p_org uuid,p_recipient uuid,p_env_v2 boolean,p_outbound boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;c public.contacts;permission text;
BEGIN
 IF (p_outbound AND NOT app.b120_enabled(p_org,p_env_v2)) OR app.b120_brand(p_org,p_env_v2) IS NOT TRUE THEN RETURN false; END IF;
 IF p_outbound AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient) THEN RETURN false; END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 IF p_outbound AND e.admitted_at < (SELECT max(became_on_at) FROM app.b120_admission_epochs WHERE org_id=p_org) THEN RETURN false; END IF;
 IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;
 IF r.persona='staff' THEN
  permission:=CASE WHEN e.kind='tenant_joined' THEN 'leases.edit' ELSE 'pay.record' END;
  IF NOT EXISTS(SELECT 1 FROM app.b120_staff(p_org,permission,e.ticket_id) s WHERE s.member_id=r.member_id AND s.user_id=r.principal_id)
  OR (p_outbound AND EXISTS(SELECT 1 FROM public.org_members m WHERE m.id=r.member_id AND m.email_prefs->r.preference_key='false'::jsonb))
  THEN RETURN false; END IF;
 ELSE
  SELECT * INTO c FROM public.contacts WHERE org_id=p_org AND id=r.contact_id AND archived_at IS NULL;
  IF NOT FOUND OR app.b033_contact_user(c.org_id,c.id,r.persona) IS DISTINCT FROM r.principal_id THEN RETURN false; END IF;
  IF p_outbound AND EXISTS(SELECT 1 FROM app.b120_handoff_preferences p WHERE p.org_id=p_org AND p.persona=r.persona
   AND (p.contact_id=r.contact_id OR (r.principal_id IS NOT NULL AND p.principal_id=r.principal_id))
   AND NOT CASE r.preference_key WHEN 'handoff_action' THEN p.handoff_action ELSE p.handoff_result END) THEN RETURN false; END IF;
  IF r.persona='tenant' AND (NOT c.is_tenant OR NOT EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
   AND lp.lease_id=e.lease_id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))) THEN RETURN false; END IF;
 END IF;
 IF e.kind='payment_confirmed' THEN
  RETURN app.b120_flag(p_org,'payment_results_v2') AND EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='confirmed' AND p.payer_contact_id=r.contact_id);
 ELSIF e.kind='handover_published' THEN
  RETURN app.b120_flag(p_org,'handover_records') AND EXISTS(SELECT 1 FROM app.handover_versions v
   WHERE v.org_id=p_org AND v.id=e.source_id AND NOT EXISTS(SELECT 1 FROM app.handover_versions n WHERE n.org_id=v.org_id AND n.record_id=v.record_id AND n.revision>v.revision));
 ELSIF e.kind='repair_approval_requested' THEN
  RETURN c.is_owner AND app.b120_flag(p_org,'repair_approvals') AND EXISTS(SELECT 1 FROM app.b013_estimate_versions v
   JOIN app.b013_estimate_heads h ON h.org_id=v.org_id AND h.ticket_id=v.ticket_id AND h.current_version_id=v.id
   JOIN public.property_owners po ON po.org_id=v.org_id AND po.id=v.designated_ownership_id AND po.owner_contact_id=r.contact_id
   WHERE v.org_id=p_org AND v.id=e.source_id AND v.designated_principal_id=r.principal_id AND v.requires_owner_decision
   AND po.effective_from <= (clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date
   AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date)
   AND NOT EXISTS(SELECT 1 FROM app.b013_estimate_decisions d WHERE d.org_id=v.org_id AND d.version_id=v.id));
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed') THEN
  RETURN c.is_vendor AND app.vendor_dispatch_enabled(p_org)
   AND (e.kind<>'vendor_time_confirmed' OR app.b088_enabled(p_org,p_env_v2))
   AND EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active
   AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.sharing_approved_at IS NOT NULL
   AND j.scope='case_collaboration' AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
   AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR EXISTS(SELECT 1 FROM app.b088_time_responses tr
    JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    JOIN app.b013_estimate_heads h ON h.org_id=a.org_id AND h.ticket_id=a.ticket_id AND h.current_version_id=a.version_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id
    AND NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments newer WHERE newer.org_id=a.org_id
     AND newer.ticket_id=a.ticket_id AND newer.event_kind='vendor_proposed' AND newer.occurred_at>a.occurred_at))));
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  RETURN EXISTS(SELECT 1 FROM app.b117_report_changes x WHERE x.org_id=p_org AND x.payment_id=e.source_id AND x.actor_id=e.actor_id);
 ELSIF e.kind='tenant_joined' THEN
  RETURN CASE WHEN e.source_table='invitations' THEN EXISTS(SELECT 1 FROM public.invitations i WHERE i.org_id=p_org AND i.id=e.source_id AND i.status='accepted' AND i.accepted_by=e.actor_id)
  ELSE EXISTS(SELECT 1 FROM app.unit_bindings b WHERE b.org_id=p_org AND b.id=e.source_id AND b.status IN ('pending','lease_linked') AND b.user_id=e.actor_id) END;
 END IF;
 RETURN false;
END $$;

CREATE FUNCTION app.b120_authorized(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT app.b120_recipient_current(p_org,p_recipient,p_env_v2,true)
$$;

-- Shared LINE fallback classifier: only LINE-owned attempts are suppressed. B-010 / MGT-135 untouched.
CREATE FUNCTION app.b120_legacy_notification(p_org uuid,p_notification uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT EXISTS(SELECT 1 FROM app.b037_rent_push_claims WHERE org_id=p_org AND notification_id=p_notification
 UNION ALL SELECT 1 FROM app.b038_repair_pushes WHERE org_id=p_org AND notification_id=p_notification
 UNION ALL SELECT 1 FROM app.b039_dispatch_events WHERE org_id=p_org AND notification_id=p_notification)
$$;

-- No fresh recipient discovery: only occurrences admitted by the committing source hook.
-- Read-only eligibility shared by context creation and the B-028 ownership decision.
-- Keep source queries below for rendering; all withholding predicates live here.
CREATE FUNCTION app.b120_deliverable(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;s record;
 locale text;email text;company text;required text[]:='{}';channel uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient
  AND d.status IN ('pending','email','sent')) THEN RETURN false; END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 SELECT name INTO company FROM public.organizations WHERE id=p_org;
 IF r.persona='staff' THEN
  SELECT coalesce(p.locale,'zh-TW'),coalesce(nullif(u.email,''),nullif(p.email,'')) INTO locale,email
   FROM auth.users u LEFT JOIN public.profiles p ON p.id=u.id WHERE u.id=r.principal_id;
 ELSE
  SELECT coalesce(c.locale,'zh-TW'),nullif(c.email,'') INTO locale,email FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id;
 END IF;
 IF locale IS DISTINCT FROM 'zh-TW' THEN RETURN false; END IF;
 IF e.kind='payment_confirmed' THEN
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
   FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
   JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
   WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0 GROUP BY p.id,p.amount_minor,p.currency;
  IF NOT FOUND OR s.currency<>'TWD' OR s.period_start IS NULL OR s.months<>1
   OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[company];
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.phase NOT IN ('move_in','move_out') THEN RETURN false; END IF;
  required:=ARRAY[company,s.phase];
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,t.title INTO s FROM app.b013_estimate_versions v
   JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
   JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.currency<>'TWD' OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[s.property,s.title];
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed') THEN
  SELECT secret.token,p.address_display,p.timezone INTO s FROM public.repair_vendor_jobs j
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
   WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active AND j.revoked_at IS NULL
    AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
    AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
    AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR (e.kind='vendor_time_confirmed' AND EXISTS(
     SELECT 1 FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
     WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id)));
  IF NOT FOUND OR nullif(s.token,'') IS NULL OR s.token ~ '[\\#[:cntrl:]]' THEN RETURN false; END IF;
  IF e.kind='dispatch_assigned' THEN required:=ARRAY[company];
  ELSE
   SELECT ARRAY[to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),s.address_display] INTO required
    FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
 ELSIF e.kind='tenant_joined' THEN
  IF e.source_table='invitations' THEN
   SELECT c.display_name AS name,c.id INTO s FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSE
   SELECT coalesce(c.display_name,b.entered_name,b.display_name) AS name,c.id INTO s FROM app.unit_bindings b
    LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id;
  END IF;
  IF NOT FOUND OR s.id IS NULL THEN RETURN false; END IF;
  required:=ARRAY[s.name];
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  IF NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.paid_on IS NOT NULL) THEN RETURN false; END IF;
 ELSE RETURN false;
 END IF;
 -- Same required-value/control-character rule as renderB120Copy; no guessed copy.
 IF required IS NULL OR EXISTS(SELECT 1 FROM unnest(required) v WHERE nullif(v,'') IS NULL OR v ~ '[\x01-\x1f]') THEN RETURN false; END IF;
 IF email IS NOT NULL AND app.b028_delivery_enabled(p_org) THEN RETURN true; END IF;
 IF r.persona='staff' OR NOT app.b033_push_enabled(p_org) OR NOT app.b033_portal_enabled(p_org,r.persona)
  OR (e.kind='payment_confirmed' AND NOT app.b120_flag(p_org,'line_rent_push'))
  OR (e.kind IN ('repair_approval_requested','vendor_time_confirmed') AND NOT app.b120_flag(p_org,'line_repair_push'))
  OR (r.persona='vendor' AND NOT app.b120_flag(p_org,'line_dispatch_push')) THEN RETURN false; END IF;
 channel:=app.b033_selected_channel(p_org);
 RETURN EXISTS(SELECT 1 FROM public.line_account_links al JOIN public.line_channels ch ON ch.id=al.line_channel_id
  WHERE al.org_id=p_org AND al.contact_id=r.contact_id AND al.line_channel_id=channel AND al.persona=r.persona
   AND al.status='linked' AND al.unlinked_at IS NULL AND al.is_friend AND al.notification_opt_in
   AND nullif(CASE r.persona WHEN 'tenant' THEN ch.liff_id_tenant WHEN 'vendor' THEN ch.liff_id_vendor ELSE ch.liff_id_owner END,'') IS NOT NULL);
END $$;

CREATE FUNCTION app.b120_withhold(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN; END IF;
 UPDATE app.b120_handoff_deliveries SET status='withheld',reason='b120_context_unavailable',attempted_at=clock_timestamp()
  WHERE org_id=p_org AND recipient_id=p_recipient AND status='pending';
END $$;

CREATE FUNCTION app.b120_pending(p_org uuid,p_env_v2 boolean,p_limit integer DEFAULT 25)
RETURNS TABLE(claim_id uuid,recipient_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN; END IF;
 RETURN QUERY SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d
 JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
 JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
 WHERE d.org_id=p_org AND d.status='pending' AND app.b120_authorized(p_org,r.id,p_env_v2) ORDER BY d.attempted_at NULLS FIRST,e.admitted_at,d.claim_id LIMIT greatest(1,least(p_limit,100));
END $$;
CREATE FUNCTION app.b120_context(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;d app.b120_handoff_deliveries;
 s record;company text;locale text;email text;vars jsonb:='{}';dest text;channel uuid;link uuid;liff text;n uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) THEN RETURN NULL; END IF;
 IF NOT app.b120_deliverable(p_org,p_recipient,p_env_v2) THEN
  PERFORM app.b120_withhold(p_org,p_recipient,p_env_v2);RETURN NULL;
 END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND recipient_id=p_recipient FOR UPDATE;
 IF NOT FOUND OR d.status NOT IN ('pending','email') THEN RETURN NULL; END IF;
 UPDATE app.b120_handoff_deliveries SET attempted_at=clock_timestamp() WHERE claim_id=d.claim_id;
 SELECT name INTO company FROM public.organizations WHERE id=p_org;
 IF r.persona='staff' THEN
  SELECT coalesce(p.locale,'zh-TW'),coalesce(nullif(u.email,''),nullif(p.email,'')) INTO locale,email
  FROM auth.users u LEFT JOIN public.profiles p ON p.id=u.id WHERE u.id=r.principal_id;
 ELSE
  SELECT coalesce(c.locale,'zh-TW'),nullif(c.email,'') INTO locale,email FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id;
 END IF;
 IF e.kind='payment_confirmed' THEN
  -- Bill period, not the date the tenant happened to pay. A multi-month allocation
  -- cannot truthfully use this singular-month approved sentence and stays unsent.
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
  FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
  JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0
  GROUP BY p.id,p.amount_minor,p.currency;
  vars:=jsonb_build_object('month',extract(month FROM s.period_start)::text,'amount_minor',s.amount_minor::text);
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||'&month='||to_char(s.period_start,'YYYY-MM');
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('phase',s.phase);
  dest:='/t/handover/'||e.lease_id||'?phase='||s.phase||'&version='||e.source_id;
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,t.title,v.property_id INTO s FROM app.b013_estimate_versions v
  JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
  JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('amount_minor',s.amount_minor::text,'property',s.property,'item',s.title);
  dest:='/o?property='||s.property_id||'&ticket='||e.ticket_id||'&version='||e.source_id;
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed') THEN
  SELECT j.id,secret.token,p.address_display,p.timezone INTO s FROM public.repair_vendor_jobs j
  JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
  JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active AND j.revoked_at IS NULL
   AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
   AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
   AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR (e.kind='vendor_time_confirmed' AND EXISTS(
    SELECT 1 FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id)));
  IF s.token IS NULL THEN dest:=NULL; ELSE dest:='/v/'||s.token; END IF;
  IF e.kind='vendor_time_confirmed' THEN
   SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    'time',to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),'address',s.address_display) INTO vars
   FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
   WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  SELECT p.paid_on INTO s FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id;
  dest:='/m/payments?month='||to_char(s.paid_on,'YYYY-MM')||'&tab=all&bill='||e.lease_id||'&payment='||e.source_id;
 ELSIF e.kind='tenant_joined' THEN
  IF e.source_table='invitations' THEN
   SELECT c.display_name AS name,c.id INTO s FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSE
   SELECT coalesce(c.display_name,b.entered_name,b.display_name) AS name,c.id FROM app.unit_bindings b
   LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id INTO s;
  END IF;
  vars:=jsonb_build_object('tenant',s.name);dest:='/m/tenants/'||s.id;
 ELSE RETURN NULL;
 END IF;
 IF dest IS NULL THEN RETURN NULL; END IF;
 n:=d.notification_id;
 IF n IS NULL THEN
  INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,payload,related_table,related_id,dedupe_key)
  VALUES(p_org,e.kind,'b120.'||e.kind,r.principal_id,r.contact_id,e.lease_id,locale,'{"source":"b120","policy":"v3"}',e.source_table,e.source_id,'b120:'||r.id)
  RETURNING id INTO n;
  UPDATE app.b120_handoff_deliveries SET notification_id=n WHERE claim_id=d.claim_id;
 END IF;
 IF r.persona<>'staff' AND app.b033_push_enabled(p_org) AND app.b033_portal_enabled(p_org,r.persona)
 AND (e.kind<>'payment_confirmed' OR app.b120_flag(p_org,'line_rent_push'))
 AND (e.kind NOT IN ('repair_approval_requested','vendor_time_confirmed') OR app.b120_flag(p_org,'line_repair_push'))
 AND (r.persona<>'vendor' OR app.b120_flag(p_org,'line_dispatch_push')) THEN
  channel:=app.b033_selected_channel(p_org);
  SELECT al.id INTO link FROM public.line_account_links al WHERE al.org_id=p_org AND al.contact_id=r.contact_id
   AND al.line_channel_id=channel AND al.persona=r.persona AND al.status='linked' AND al.unlinked_at IS NULL
   AND al.is_friend AND al.notification_opt_in ORDER BY al.linked_at DESC,al.id LIMIT 1;
  SELECT CASE r.persona WHEN 'tenant' THEN ch.liff_id_tenant WHEN 'vendor' THEN ch.liff_id_vendor ELSE ch.liff_id_owner END INTO liff FROM public.line_channels ch WHERE ch.id=channel;
 END IF;
 RETURN jsonb_build_object('kind',e.kind,'persona',r.persona,'contactId',r.contact_id,'claimId',d.claim_id,
 'notificationId',n,'channelId',channel,'linkId',link,'liffId',liff,'email',email,'locale',locale,'company',company,'vars',vars,'destination',dest);
END $$;

CREATE FUNCTION app.b120_email(p_org uuid,p_recipient uuid,p_env_v2 boolean,p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE ctx jsonb;d app.b120_handoff_deliveries;a uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) OR NOT app.b028_delivery_enabled(p_org) THEN RETURN NULL; END IF;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND recipient_id=p_recipient FOR UPDATE;
 IF NOT FOUND OR d.status='sent' OR EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.claim_id=d.claim_id
  AND r.status IN ('settled','reserved','dispatching','unknown')) THEN RETURN NULL; END IF;
 IF d.email_attempt_id IS NOT NULL THEN RETURN d.email_attempt_id; END IF;
 ctx:=app.b120_context(p_org,p_recipient,p_env_v2);
 IF ctx IS NULL OR nullif(ctx->>'email','') IS NULL THEN RETURN NULL; END IF;
 a:=app.b028_delivery_enqueue(p_org,'b120_handoff',p_recipient,'handoff:'||p_recipient,'email');
 UPDATE app.b120_handoff_deliveries SET email_attempt_id=a,status='email',reason=p_reason WHERE claim_id=d.claim_id;
 RETURN a;
END $$;

-- Durable provider-start fence: committed BEFORE the adapter. Never-started leases may be reclaimed;
-- a crash/timeout after this point can never cause a second provider call.
CREATE FUNCTION app.b120_email_start(p_org uuid,p_attempt uuid,p_token text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE a app.b028_delivery_attempts;ctx jsonb;
BEGIN
 SELECT * INTO a FROM app.b028_delivery_attempts WHERE org_id=p_org AND id=p_attempt FOR UPDATE;
 IF NOT FOUND OR a.source_kind<>'b120_handoff' OR a.channel<>'email' OR a.status<>'claimed'
 OR a.claim_expires_at<=clock_timestamp() OR a.claim_token_hash<>encode(public.digest(p_token,'sha256'),'hex')
 OR a.b120_provider_started_at IS NOT NULL OR NOT app.b120_authorized(p_org,a.source_id,p_env_v2) THEN RETURN NULL; END IF;
 ctx:=app.b120_context(p_org,a.source_id,p_env_v2);
 IF ctx IS NULL OR nullif(ctx->>'email','') IS NULL THEN RETURN NULL; END IF;
 UPDATE app.b028_delivery_attempts SET b120_provider_started_at=clock_timestamp() WHERE id=p_attempt;
 RETURN ctx;
END $$;

CREATE FUNCTION app.b120_email_cancel(p_org uuid,p_attempt uuid,p_token text,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
 OR p_reason NOT IN ('b120_policy_denied','b120_context_unavailable') THEN
  RAISE EXCEPTION 'B120 scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts a SET status='failed',failure_code=p_reason,
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
 WHERE a.org_id=p_org AND a.id=p_attempt AND a.status='claimed' AND a.claim_expires_at>clock_timestamp()
  AND a.claim_token_hash=encode(public.digest(p_token,'sha256'),'hex')
  AND a.source_kind IN ('b120_handoff','b028_event','line_notification');
END $$;

CREATE FUNCTION app.b120_push_fallback(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,p_reason text,p_owner uuid DEFAULT NULL)
RETURNS TABLE(state text,email_claim uuid,reason text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE d app.b120_handoff_deliveries;r app.b033_push_reservations;a uuid;env_v2 boolean:=current_setting('app.b120_env_v2',true)='true';
BEGIN
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND claim_id=p_claim AND notification_id=p_notification;
 IF NOT FOUND OR NOT app.b120_authorized(p_org,d.recipient_id,env_v2) THEN RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO r FROM app.b033_push_reservations WHERE claim_id=p_claim FOR UPDATE;
 IF FOUND THEN
  IF ROW(r.org_id,r.notification_id,r.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN RAISE EXCEPTION 'B120 scope' USING ERRCODE='42501'; END IF;
  IF r.status='settled' THEN RETURN QUERY SELECT 'accepted',NULL::uuid,NULL::text; RETURN; END IF;
  IF r.status='dispatching' AND p_owner IS NOT NULL THEN
   IF NOT app.b033_push_release(p_claim,p_owner) THEN RETURN QUERY SELECT 'unknown',NULL::uuid,NULL::text; RETURN; END IF;
  ELSIF r.status NOT IN ('released','expired') THEN RETURN QUERY SELECT 'busy',NULL::uuid,NULL::text; RETURN;
  END IF;
 END IF;
 a:=app.b120_email(p_org,d.recipient_id,env_v2,p_reason);
 IF a IS NULL THEN RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF;
 INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id)
 VALUES(p_claim,p_org,p_notification,p_channel,p_reason,a) ON CONFLICT(claim_id) DO NOTHING;
 UPDATE app.b033_push_reservations SET fallback_claim_id=a WHERE claim_id=p_claim;
 RETURN QUERY SELECT 'skipped',a,p_reason;
END $$;
CREATE FUNCTION app.b120_sent(p_org uuid,p_claim uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 UPDATE app.b120_handoff_deliveries d SET status='sent' WHERE d.org_id=p_org AND d.claim_id=p_claim
 AND EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.org_id=p_org AND r.claim_id=p_claim AND r.status='settled');
END $$;

-- Latest definition: 20261107090000_b037_line_rent_pushes.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b037_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF app.b120_legacy_allowed(p_org) IS NOT TRUE THEN RETURN false; END IF; -- B-120
 IF p_org IS NULL OR app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN false; END IF;
 RETURN (EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='line_rent_push'
  WHERE o.id=p_org AND o.environment='live'
   AND (o.feature_flags->'line_rent_push'='true'::jsonb) IS TRUE
   AND (f.value->'enabled'='true'::jsonb) IS TRUE
   AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
   AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE)) IS TRUE;
END $$;

-- Latest definition: 20261107100000_b038_line_repair_pushes.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b038_repair_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF app.b120_legacy_allowed(p_org) IS NOT TRUE THEN RETURN false; END IF; -- B-120
 -- b033_push_enabled already requires line_platform, line_push, notification_delivery_v2
 -- and a matching pinned org context.
 IF app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN false; END IF;
 RETURN (EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='line_repair_push'
  WHERE o.id=p_org AND (o.feature_flags->'line_repair_push'='true'::jsonb) IS TRUE
   AND (f.value->'enabled'='true'::jsonb) IS TRUE
   AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
   AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE)) IS TRUE;
END $$;

-- Latest definition: 20261107105000_b039_line_dispatch_pushes.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b039_dispatch_push_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF app.b120_legacy_allowed(p_org) IS NOT TRUE THEN RETURN false; END IF; -- B-120
 IF nullif(current_setting('app.active_org_id',true),'') IS NOT NULL
    AND current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN RETURN false; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE OR app.b033_portal_enabled(p_org,'vendor') IS NOT TRUE THEN RETURN false; END IF;
 RETURN (EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='line_dispatch_push'
  WHERE o.id=p_org AND (o.feature_flags->'line_dispatch_push'='true'::jsonb) IS TRUE
   AND (f.value->'enabled'='true'::jsonb) IS TRUE
   AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
   AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE)) IS TRUE;
END $$;

-- Latest definition: 20261107000000_b033_line_shared_foundation.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b033_push_fallback(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,
 p_reason text,p_owner uuid DEFAULT NULL) RETURNS TABLE(state text,email_claim uuid,reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; f app.b033_push_fallbacks%ROWTYPE;
 v_contact uuid; v_email uuid; v_status public.delivery_status:='skipped';
BEGIN
 IF app.b120_legacy_allowed(p_org) IS NOT TRUE AND app.b120_legacy_notification(p_org,p_notification) THEN
  RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF; -- B-120
 IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'fallback_unavailable',NULL::uuid,NULL::text; RETURN; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO f FROM app.b033_push_fallbacks WHERE claim_id=p_claim;
 IF FOUND THEN
  IF ROW(f.org_id,f.notification_id,f.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  RETURN QUERY SELECT 'skipped',f.email_claim_id,f.reason; RETURN;
 END IF;
 SELECT * INTO r FROM app.b033_push_reservations WHERE claim_id=p_claim FOR UPDATE NOWAIT;
 IF FOUND THEN
  IF ROW(r.org_id,r.notification_id,r.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  IF r.status='settled' THEN RETURN QUERY SELECT 'accepted',NULL::uuid,NULL::text; RETURN; END IF;
  IF r.status='expired' THEN RETURN QUERY SELECT 'skipped',r.fallback_claim_id,'line_unknown_possible_duplicate'; RETURN; END IF;
  IF r.status='dispatching' AND p_owner IS NOT NULL THEN
   IF app.b033_push_release(p_claim,p_owner) IS NOT TRUE THEN RETURN QUERY SELECT 'unknown',NULL::uuid,NULL::text; RETURN; END IF;
  ELSIF r.status<>'released' THEN RETURN QUERY SELECT 'busy',NULL::uuid,NULL::text; RETURN;
  END IF;
  v_status:='failed';
 END IF;
 SELECT recipient_contact_id INTO STRICT v_contact FROM public.notifications WHERE org_id=p_org AND id=p_notification;
 v_email:=app.b028_delivery_enqueue(p_org,'line_notification',p_notification,'contact:'||v_contact::text,'email');
 INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id)
 VALUES(p_claim,p_org,p_notification,p_channel,p_reason,v_email);
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
 VALUES(p_org,p_notification,v_contact,p_channel,'line','line_captured',v_status,p_reason,false,p_claim)
 ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status=excluded.status,error=excluded.error;
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
 VALUES(p_org,p_notification,v_contact,'email','b028_email','queued',p_reason,false,v_email)
 ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
 UPDATE app.b033_push_reservations SET fallback_claim_id=v_email WHERE claim_id=p_claim;
 RETURN QUERY SELECT 'skipped',v_email,p_reason;
END $$;

-- Latest definition: 20261106235000_b028_notification_delivery_claims.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b028_delivery_complete(p_attempt uuid,p_token text,p_result text,p_provider_ref text,p_failure_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_org uuid; v_attempt integer;
BEGIN
  -- Completion has no org parameter: the service must pin its org in this transaction.
  SELECT o.id INTO v_org FROM public.organizations o
    WHERE o.id::text=nullif(current_setting('app.active_org_id',true),'');
  IF v_org IS NULL OR app.b028_delivery_enabled(v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'Delivery unavailable' USING ERRCODE='42501';
  END IF;
  IF p_result IS NULL OR p_result NOT IN ('captured','accepted','failed','unknown') THEN
    RAISE EXCEPTION 'Invalid delivery result' USING ERRCODE='22023';
  END IF;
  SELECT a.attempt INTO v_attempt FROM app.b028_delivery_attempts a
    WHERE a.id=p_attempt AND a.org_id=v_org FOR UPDATE NOWAIT; -- row contention => 55P03 busy; other lock waits bounded by lock_timeout (55P03)
  UPDATE app.b028_delivery_attempts SET status=p_result,provider_ref=p_provider_ref,failure_code=p_failure_code,
    claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
    WHERE id=p_attempt AND org_id=v_org AND status='claimed' AND claim_expires_at>clock_timestamp()
      AND claim_token_hash=encode(public.digest(p_token,'sha256'),'hex');
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery unavailable' USING ERRCODE='42501'; END IF;
  IF p_result='failed' AND v_attempt<5 AND NOT EXISTS(SELECT 1 FROM app.b028_delivery_attempts WHERE id=p_attempt AND source_kind='b120_handoff') THEN -- B-120 terminal
    UPDATE app.b028_delivery_attempts SET status='queued',updated_at=clock_timestamp() WHERE id=p_attempt;
  END IF;
END $$;

-- Latest definition: 20261107080000_b028_notification_event_producers.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b028_delivery_claim(p_org uuid,p_channel text,p_limit integer,p_ttl_seconds integer)
RETURNS TABLE(attempt_id uuid,token text,source_kind text,source_id uuid,recipient_key text,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_row app.b028_delivery_attempts%ROWTYPE; v_token text; v_on timestamptz;
BEGIN
  IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('email','line') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023';
  END IF;
  SELECT max(t.became_on_at) INTO v_on FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org;
  IF v_on IS NOT NULL THEN
    UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
      failure_code='stale_admission',updated_at=clock_timestamp()
      WHERE id IN (SELECT a.id FROM app.b028_delivery_attempts a
        LEFT JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
        WHERE a.org_id=p_org AND a.channel=p_channel AND a.source_kind='b028_event'
          AND coalesce(e.admitted_at,a.created_at)<v_on
          AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
        FOR UPDATE OF a SKIP LOCKED);
  END IF;
  -- B-120: expired started Email is unknown, never another provider call.
  UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE x.org_id=p_org AND x.source_kind='b120_handoff' AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
  FOR v_row IN SELECT a.* FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel
      AND (a.source_kind<>'b120_handoff' OR (a.b120_provider_started_at IS NULL
       AND app.b120_authorized(p_org,a.source_id,current_setting('app.b120_env_v2',true)='true')))
      AND NOT (a.source_kind='line_notification' AND app.b120_legacy_allowed(p_org) IS NOT TRUE
       AND app.b120_legacy_notification(p_org,a.source_id))
      AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
    ORDER BY a.created_at,a.id LIMIT p_limit FOR UPDATE OF a SKIP LOCKED
  LOOP
    IF v_row.attempt>=5 THEN
      UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
        failure_code='claim_expired',updated_at=clock_timestamp() WHERE id=v_row.id;
      CONTINUE;
    END IF;
    v_token:=encode(public.gen_random_bytes(32),'hex');
    UPDATE app.b028_delivery_attempts SET status='claimed',attempt=v_row.attempt+1,
      claim_token_hash=encode(public.digest(v_token,'sha256'),'hex'),
      claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
      provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp() WHERE id=v_row.id;
    RETURN QUERY SELECT v_row.id,v_token,v_row.source_kind,v_row.source_id,v_row.recipient_key,v_row.attempt+1;
  END LOOP;
END $$;

-- Latest definition: 20261107090000_b037_line_rent_pushes.sql; B-120 marked branches only.
CREATE OR REPLACE FUNCTION app.b033_push_expire(p_org uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; v_contact uuid; v_email uuid; v_count int:=0; v_state text; v_existing uuid;
BEGIN
 IF app.b033_push_enabled(p_org) IS NOT TRUE AND NOT app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true') THEN RETURN 0; END IF;
 FOR r IN SELECT * FROM app.b033_push_reservations WHERE org_id=p_org
  AND status IN ('reserved','dispatching','unknown') AND (notification_deadline<=now() OR retry_until<=now())
  ORDER BY notification_deadline LIMIT 25 FOR UPDATE SKIP LOCKED LOOP
  -- B-120 owns expiry even when LINE is now disabled; no legacy fallback or new retry key.
  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id) THEN
   IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=r.claim_id
    AND app.b120_authorized(p_org,d.recipient_id,current_setting('app.b120_env_v2',true)='true')) THEN CONTINUE; END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   PERFORM app.b120_push_fallback(r.line_channel_id,r.claim_id,p_org,r.notification_id,'line_unknown_possible_duplicate');
   v_count:=v_count+1; CONTINUE;
  END IF;
  IF app.b120_legacy_allowed(p_org) IS NOT TRUE AND app.b120_legacy_notification(p_org,r.notification_id) THEN CONTINUE; END IF;
  IF app.b033_push_enabled(p_org) IS NOT TRUE THEN CONTINUE; END IF;
  SELECT c.state INTO v_state FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
  SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
  IF v_state='suppressed' THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_suppressed',false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  v_existing:=CASE WHEN v_state IS NOT NULL THEN app.b037_email_owner(r.claim_id) END;
  IF v_existing IS NULL THEN
   v_email:=app.b028_delivery_enqueue(r.org_id,'line_notification',r.notification_id,'contact:'||v_contact::text,'email');
  ELSE v_email:=v_existing; END IF;
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_possible_duplicate',false,r.claim_id)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
  IF v_existing IS NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,'email','b028_email','queued','line_unknown_possible_duplicate',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,
   completed_at=now(),fallback_claim_id=v_email WHERE claim_id=r.claim_id;
  v_count:=v_count+1;
 END LOOP;
 RETURN v_count;
END $$;

CREATE FUNCTION app.b120_expire(p_org uuid,p_env_v2 boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b033_push_reservations;n integer:=0;
BEGIN
 IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN 0; END IF;
 PERFORM set_config('app.b120_env_v2',p_env_v2::text,true);
 FOR r IN SELECT x.* FROM app.b033_push_reservations x JOIN app.b120_handoff_deliveries d ON d.org_id=x.org_id AND d.claim_id=x.claim_id
  WHERE x.org_id=p_org AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
  AND app.b120_authorized(p_org,d.recipient_id,p_env_v2) ORDER BY x.notification_deadline LIMIT 25 FOR UPDATE OF x SKIP LOCKED LOOP
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
  PERFORM app.b120_push_fallback(r.line_channel_id,r.claim_id,p_org,r.notification_id,'line_unknown_possible_duplicate');
  n:=n+1;
 END LOOP;
 RETURN n;
END $$;
-- Only matching B-028 event/recipient pairs cede ownership to B-120. No B-010
-- bell source, reminder, synchronous signing mail or unrelated Email is suppressed.
CREATE FUNCTION app.b120_legacy_email_allowed(p_org uuid,p_attempt uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT CASE WHEN a.source_kind='line_notification' AND app.b120_legacy_notification(p_org,a.source_id)
  THEN app.b120_brand(p_org,p_env_v2) IS FALSE
 WHEN a.source_kind='b028_event' AND app.b120_brand(p_org,p_env_v2) IS NOT FALSE THEN
  app.b120_brand(p_org,p_env_v2) IS TRUE AND NOT EXISTS(
   SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND app.b120_enabled(p_org,p_env_v2)
    AND EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
     ON hr.org_id=he.org_id AND hr.event_id=he.id
     WHERE he.org_id=ne.org_id AND he.kind=ne.kind AND he.source_id=ne.source_row_id
      AND he.source_table=ne.source_row_table AND hr.persona=nr.persona
      AND (hr.contact_id=nr.contact_id OR hr.member_id=nr.member_id)
      AND app.b120_deliverable(p_org,hr.id,p_env_v2)))
  -- B-059 scope tightening belongs only to the enabled B-120 rollout.
  AND NOT EXISTS(SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND app.b120_enabled(p_org,p_env_v2)
    AND ne.kind='repair_decision_recorded' AND nr.persona='staff'
    AND NOT EXISTS(SELECT 1 FROM app.b120_staff(p_org,'tickets.update',ne.source_id) st
     WHERE st.member_id=nr.member_id AND st.user_id=nr.principal_user_id))
 ELSE true END
 FROM app.b028_delivery_attempts a WHERE a.org_id=p_org AND a.id=p_attempt
$$;

-- B-064 bell mapping requires B-120 rollout and effective brand 3.0, independently of outbound/personal switches.
-- Payment retains its authoritative legacy center event; B-120 only writes its own source rows.
ALTER TABLE app.b028_center_events ADD COLUMN b120_event_id uuid;
-- Preserve the original one-bell-per-job invariant for every legacy row.
-- B-120 acceptance bells use their own event key, never a second legacy row.
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_org_id_job_id_key;
CREATE UNIQUE INDEX b120_center_legacy_job_once ON app.b028_center_events(org_id,job_id) WHERE b120_event_id IS NULL;
ALTER TABLE app.b028_center_events ADD COLUMN b120_dispatch_owned boolean NOT NULL DEFAULT false;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b120_center_dispatch_source CHECK
 (NOT b120_dispatch_owned OR (kind='vendor_job_assigned' AND b120_event_id IS NOT NULL AND job_id IS NOT NULL));
CREATE UNIQUE INDEX b120_center_dispatch_once ON app.b028_center_events(org_id,job_id) WHERE b120_dispatch_owned;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b120_center_source_fk FOREIGN KEY(org_id,b120_event_id) REFERENCES app.b120_handoff_events(org_id,id);
ALTER TABLE app.b028_center_events ADD CONSTRAINT b120_center_source_once UNIQUE(org_id,b120_event_id);
ALTER TABLE app.b028_center_recipients ADD COLUMN b120_recipient_id uuid;
ALTER TABLE app.b028_center_recipients ADD CONSTRAINT b120_center_recipient_fk FOREIGN KEY(org_id,b120_recipient_id) REFERENCES app.b120_handoff_recipients(org_id,id);
ALTER TABLE app.b028_center_recipients ADD CONSTRAINT b120_center_recipient_once UNIQUE(org_id,b120_recipient_id);
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b017_center_exact_source;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK(
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined') AND ticket_id IS NULL AND job_id IS NULL))));

CREATE FUNCTION app.b120_bell_emit(p_org uuid,p_event uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE e app.b120_handoff_events; v_recipient app.b120_handoff_recipients; ce uuid;j uuid;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE OR NOT app.b120_flag(p_org,'handoff_notifications_v3')
 OR NOT app.b120_flag(p_org,'notification_center_v2') THEN RETURN; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=p_event AND created_tx_id=txid_current();
 IF NOT FOUND OR e.kind='payment_confirmed' THEN RETURN; END IF;
 IF e.kind='dispatch_assigned' THEN
  j:=e.source_id;
 ELSIF e.kind='vendor_time_confirmed' THEN
  SELECT a.repair_vendor_job_id INTO j FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a
   ON a.org_id=tr.org_id AND a.id=tr.appointment_id WHERE tr.org_id=p_org AND tr.id=e.source_id;
  IF j IS NULL THEN RETURN; END IF;
 END IF;
 INSERT INTO app.b028_center_events(org_id,kind,occurred_at,b120_event_id,ticket_id,job_id,b120_dispatch_owned)
 VALUES(p_org,CASE WHEN e.kind='dispatch_assigned' THEN 'vendor_job_assigned' ELSE e.kind END,
  e.admitted_at,e.id,CASE WHEN j IS NOT NULL THEN e.ticket_id END,j,e.kind='dispatch_assigned')
 ON CONFLICT (org_id,b120_event_id) DO NOTHING RETURNING id INTO ce;
 IF ce IS NULL THEN RETURN; END IF;
 FOR v_recipient IN SELECT * FROM app.b120_handoff_recipients WHERE org_id=p_org AND event_id=e.id LOOP
  IF v_recipient.persona='vendor' THEN
   INSERT INTO app.b028_center_recipients(org_id,event_id,persona,ticket_id,job_id,b120_recipient_id)
    VALUES(p_org,ce,'vendor_job',e.ticket_id,j,v_recipient.id) ON CONFLICT DO NOTHING;
  ELSIF v_recipient.principal_id IS NOT NULL THEN
   INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id,b120_recipient_id)
    VALUES(p_org,ce,v_recipient.persona,v_recipient.principal_id,v_recipient.member_id,v_recipient.contact_id,v_recipient.id) ON CONFLICT DO NOTHING;
  END IF;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION app.b028_center_source_valid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
BEGIN
 IF NEW.b010_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b010_source_events b WHERE b.id=NEW.b010_event_id AND b.org_id=NEW.org_id AND b.kind=NEW.kind AND b.created_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 IF NEW.neutral_source_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b017_occurrences n WHERE n.id=NEW.neutral_source_id AND n.org_id=NEW.org_id AND n.kind=NEW.kind AND n.occurred_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 -- B001-S3-bell: an e-sign notice source of the same org, kind and instant, written in this transaction.
 IF NEW.esign_notice_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b001s3_esign_notices n WHERE n.id=NEW.esign_notice_id AND n.org_id=NEW.org_id AND n.kind=NEW.kind AND n.occurred_at=NEW.occurred_at AND n.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 IF NEW.b120_event_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_events e
  WHERE e.org_id=NEW.org_id AND e.id=NEW.b120_event_id
   AND CASE WHEN e.kind='dispatch_assigned' THEN 'vendor_job_assigned' ELSE e.kind END=NEW.kind
   AND e.admitted_at=NEW.occurred_at AND e.created_tx_id=txid_current()) THEN
  RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
 IF NEW.b120_event_id IS NULL AND NEW.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.id=NEW.job_id AND j.org_id=NEW.org_id AND j.ticket_id=NEW.ticket_id AND j.created_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $function$;
CREATE OR REPLACE FUNCTION app.b028_center_recipient_valid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
DECLARE e app.b028_center_events; v_lease uuid; v_property uuid; v_ticket uuid; v_esn app.b001s3_esign_notices;
BEGIN
 SELECT * INTO e FROM app.b028_center_events WHERE id=NEW.event_id AND org_id=NEW.org_id FOR SHARE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 -- B-120 BEGIN: validate only the handoff-owned recipient snapshot.
 IF e.b120_event_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
   ON hr.org_id=he.org_id AND hr.event_id=he.id WHERE he.org_id=e.org_id AND he.id=e.b120_event_id
   AND he.created_tx_id=txid_current() AND hr.id=NEW.b120_recipient_id
   AND ((NEW.persona=hr.persona AND NEW.principal_user_id=hr.principal_id
    AND NEW.contact_id IS NOT DISTINCT FROM hr.contact_id AND NEW.member_id IS NOT DISTINCT FROM hr.member_id
    AND (hr.persona<>'staff' OR hr.member_org_id=(SELECT coalesce(o.live_org_id,o.id) FROM public.organizations o WHERE o.id=e.org_id)))
   OR (NEW.persona='vendor_job' AND hr.persona='vendor' AND NEW.job_id=e.job_id AND NEW.ticket_id=e.ticket_id
    AND EXISTS(SELECT 1 FROM public.repair_vendor_jobs j WHERE j.org_id=e.org_id AND j.id=e.job_id AND j.vendor_contact_id=hr.contact_id)))) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.b120_recipient_id IS NOT NULL THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 -- B-120 END
 -- B001-S3-bell: e-sign bell rows. Recipients are re-derived from the notice and DB facts, only in the
 -- transaction that wrote the notice; the existing branches below never see an e-sign event.
 IF e.esign_notice_id IS NOT NULL THEN
  SELECT x.* INTO v_esn FROM app.b001s3_esign_notices x WHERE x.id=e.esign_notice_id AND x.org_id=e.org_id AND x.kind=e.kind FOR SHARE NOWAIT;
  IF NOT FOUND OR v_esn.created_tx_id<>txid_current() THEN RAISE EXCEPTION 'Historical recipient unavailable' USING ERRCODE='23514'; END IF;
  PERFORM 1 FROM auth.users u WHERE u.id=NEW.principal_user_id FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  SELECT l.property_id INTO v_property FROM public.leases l WHERE l.id=v_esn.lease_id AND l.org_id=v_esn.org_id FOR SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  IF v_esn.kind IN ('esign_sign_requested','esign_document_checked') AND NEW.persona='tenant' THEN
   PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
    WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id
     AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v_esn.lease_id AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
  ELSIF v_esn.kind IN ('esign_sign_requested','esign_document_checked') AND NEW.persona='owner' THEN
   PERFORM 1 FROM public.contacts c JOIN public.property_owners po ON po.owner_contact_id=c.id AND po.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id
    WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id
     AND c.is_owner AND c.archived_at IS NULL AND po.property_id=v_property AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date) FOR SHARE OF c,po NOWAIT;
  ELSIF v_esn.kind='esign_signer_assigned' AND NEW.persona='staff' THEN
   PERFORM 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
    WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id AND v_esn.sender_user_id IS DISTINCT FROM v_esn.subject_user_id
     AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
     AND m.status = 'active' AND m.role IN ('admin','manager') FOR SHARE OF m NOWAIT;
  ELSIF v_esn.kind IN ('esign_objected','esign_identity_failed','esign_expired') AND NEW.persona='staff' THEN
   PERFORM 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
    WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id
     AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
     AND m.status = 'active'
     AND (m.role='admin' OR (m.role='manager' AND m.user_id=v_esn.sender_user_id)) FOR SHARE OF m NOWAIT;
  ELSE
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF (e.b010_event_id IS NOT NULL OR e.neutral_source_id IS NOT NULL) AND NEW.principal_user_id IS NOT NULL THEN
  PERFORM 1 FROM auth.users u WHERE u.id=NEW.principal_user_id FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 END IF;
 IF e.b010_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b017_old_source_transactions t
   WHERE t.org_id=e.org_id AND t.source_id=e.b010_event_id AND t.tx_id=txid_current()) THEN
  RAISE EXCEPTION 'Historical recipient unavailable' USING ERRCODE='23514';
 END IF;
 IF e.neutral_source_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b017_occurrences n
   WHERE n.org_id=e.org_id AND n.id=e.neutral_source_id AND n.created_tx_id=txid_current()) THEN
  RAISE EXCEPTION 'Historical recipient unavailable' USING ERRCODE='23514';
 END IF;
 IF e.b010_event_id IS NOT NULL THEN
  SELECT b.lease_id INTO v_lease FROM app.b010_source_events b WHERE b.id=e.b010_event_id AND b.org_id=e.org_id;
  IF e.kind LIKE 'payment_%' AND NEW.persona='tenant' AND NOT EXISTS (SELECT 1 FROM app.b010_source_events b
    JOIN public.payments p ON p.id=b.payment_id AND p.org_id=b.org_id
    JOIN public.contacts pc ON pc.id=p.payer_contact_id AND pc.org_id=p.org_id
    WHERE b.id=e.b010_event_id AND b.org_id=e.org_id AND p.payer_contact_id=NEW.contact_id AND pc.user_id=NEW.principal_user_id) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
 ELSIF e.neutral_source_id IS NOT NULL THEN
  SELECT n.lease_id INTO v_lease FROM app.b017_occurrences n WHERE n.id=e.neutral_source_id AND n.org_id=e.org_id FOR SHARE NOWAIT;
  IF e.kind LIKE 'payment_%' AND NEW.persona<>'tenant' THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
  IF e.kind LIKE 'payment_%' AND NEW.persona='tenant' AND NOT EXISTS (SELECT 1 FROM app.b017_occurrences n WHERE n.id=e.neutral_source_id AND n.org_id=e.org_id AND n.payer_contact_id=NEW.contact_id AND n.payer_principal_user_id=NEW.principal_user_id) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
 ELSE
  SELECT t.lease_id,t.property_id,t.id INTO v_lease,v_property,v_ticket FROM public.maintenance_tickets t
   JOIN public.repair_vendor_jobs j ON j.ticket_id=t.id AND j.org_id=t.org_id
   WHERE j.id=e.job_id AND j.org_id=e.org_id AND t.id=e.ticket_id FOR SHARE OF t,j NOWAIT;
 END IF;
 IF NEW.persona='staff' THEN
  PERFORM 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
   WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id AND m.status='active'
    AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
    AND ((e.kind LIKE 'payment_%' AND m.role IN ('admin','manager','accountant')) OR (e.kind IN ('rent_due','rent_overdue','rent_manual') AND m.role IN ('admin','manager')) OR (e.kind='vendor_job_assigned' AND m.role IN ('admin','manager','maintenance'))) FOR SHARE OF m NOWAIT;
 ELSIF NEW.persona='tenant' THEN
  IF v_ticket IS NOT NULL THEN PERFORM app.lock_tables_nowait_retry(ARRAY['public.contacts']::regclass[], 'SHARE'); END IF;
  PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
   WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND c.is_tenant AND c.archived_at IS NULL
    AND lp.lease_id=v_lease AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
  IF FOUND AND v_ticket IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.maintenance_tickets t WHERE t.id=v_ticket AND t.org_id=NEW.org_id AND (
   t.reported_by_user=NEW.principal_user_id OR t.reported_by_contact_id=NEW.contact_id OR
   (t.reported_by_contact_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.contacts other WHERE other.user_id=t.reported_by_user AND other.is_tenant AND other.archived_at IS NULL AND other.user_id IS DISTINCT FROM NEW.principal_user_id)))) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
 ELSIF NEW.persona='owner' THEN
  PERFORM 1 FROM public.contacts c JOIN public.property_owners po ON po.owner_contact_id=c.id AND po.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id
   WHERE e.kind='vendor_job_assigned' AND c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND c.is_owner AND c.archived_at IS NULL
    AND po.property_id=v_property AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date) FOR SHARE OF c,po NOWAIT;
 ELSE
  PERFORM 1 FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.id=j.ticket_id AND t.org_id=j.org_id
   WHERE e.kind='vendor_job_assigned' AND j.id=e.job_id AND j.id=NEW.job_id AND j.ticket_id=NEW.ticket_id AND j.org_id=NEW.org_id
    AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.vendor_contact_id IS NOT NULL AND j.vendor_contact_id=t.assigned_vendor_contact_id FOR SHARE OF j,t NOWAIT;
 END IF;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $function$;
CREATE OR REPLACE FUNCTION app.b028_center_session(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_role text, p_mark uuid DEFAULT NULL::uuid, p_cursor uuid DEFAULT NULL::uuid)
 RETURNS TABLE(recipient_id uuid, kind text, occurred_at timestamp with time zone, read_at timestamp with time zone, continuation uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
DECLARE v_actor uuid:=auth.uid(); r record; v_lease uuid; v_property uuid; v_read timestamptz; v_count integer:=0; v_scanned integer:=0; v_after_time timestamptz; v_after_id uuid; v_last_time timestamptz; v_last_id uuid; v_owner_recipients uuid[]:=ARRAY[]::uuid[]; v_esign boolean:=false;
BEGIN
 IF NOT app.b028_center_context(p_org,p_live,p_env,p_session,p_persona,p_role) THEN RETURN; END IF;
 -- B001-S3-bell: e-sign rows are listed only while esign_bell is on (read after the context's org lock).
 v_esign:=app.b001s3_bell_enabled(p_org);
 DELETE FROM app.b028_center_cursors WHERE id IN (SELECT cur.id FROM app.b028_center_cursors cur WHERE cur.expires_at<=clock_timestamp() ORDER BY cur.expires_at,cur.id LIMIT 100 FOR UPDATE SKIP LOCKED);
 IF p_cursor IS NOT NULL THEN
  SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id FROM app.b028_center_cursors cur
   WHERE cur.id=p_cursor AND cur.org_id=p_org AND cur.actor_id=v_actor AND cur.session_id=p_session AND cur.persona=p_persona AND cur.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 FOR r IN SELECT ent.id AS rid,ent.contact_id,ent.member_id,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.job_id,e.esign_notice_id,e.b120_event_id,ent.b120_recipient_id -- B-120: handoff source and recipient
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona=p_persona AND ent.principal_user_id=v_actor AND (p_mark IS NULL OR ent.id=p_mark)
     AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  v_lease:=NULL; v_property:=NULL;
  -- B-120 BEGIN: handoff authorization; legacy rows retain bell-2 checks.
  IF r.b120_event_id IS NOT NULL THEN
   IF NOT app.b120_recipient_current(p_org,r.b120_recipient_id,current_setting('app.b120_env_v2',true)='true',false) THEN CONTINUE; END IF;
   SELECT he.lease_id,coalesce(l.property_id,t.property_id) INTO v_lease,v_property FROM app.b120_handoff_events he
    LEFT JOIN public.leases l ON l.org_id=he.org_id AND l.id=he.lease_id
    LEFT JOIN public.maintenance_tickets t ON t.org_id=he.org_id AND t.id=he.ticket_id WHERE he.org_id=p_org AND he.id=r.b120_event_id;
   IF p_persona='staff' AND NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.id=r.member_id AND m.user_id=v_actor AND m.role::text=p_role) THEN CONTINUE; END IF;
  ELSE -- B-120 END: existing bell-2 branch follows.
  IF r.b010_event_id IS NOT NULL THEN
   SELECT b.lease_id INTO v_lease FROM app.b010_source_events b WHERE b.org_id=p_org AND b.id=r.b010_event_id AND b.kind=r.ekind;
  ELSIF r.neutral_source_id IS NOT NULL THEN
   SELECT n.lease_id INTO v_lease FROM app.b017_occurrences n WHERE n.org_id=p_org AND n.id=r.neutral_source_id AND n.kind=r.ekind;
  ELSIF r.esign_notice_id IS NOT NULL THEN
   IF NOT v_esign THEN CONTINUE; END IF;
   SELECT n.lease_id INTO v_lease FROM app.b001s3_esign_notices n WHERE n.org_id=p_org AND n.id=r.esign_notice_id AND n.kind=r.ekind;
   SELECT l.property_id INTO v_property FROM public.leases l WHERE l.org_id=p_org AND l.id=v_lease;
  ELSE
   SELECT t.lease_id,t.property_id INTO v_lease,v_property FROM public.maintenance_tickets t JOIN public.repair_vendor_jobs j ON j.ticket_id=t.id AND j.org_id=t.org_id
    WHERE t.org_id=p_org AND t.id=r.ticket_id AND j.id=r.job_id;
  END IF;
  IF p_persona='staff' THEN
   IF NOT EXISTS (SELECT 1 FROM public.org_members m JOIN public.organizations o ON o.id=p_org WHERE m.id=r.member_id AND m.user_id=v_actor AND m.status='active' AND m.role::text=p_role AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
     AND ((r.ekind LIKE 'payment_%' AND m.role IN ('admin','manager','accountant')) OR (r.ekind IN ('rent_due','rent_overdue','rent_manual') AND m.role IN ('admin','manager')) OR (r.ekind='vendor_job_assigned' AND m.role IN ('admin','manager','maintenance'))
     OR (r.esign_notice_id IS NOT NULL AND r.ekind IN ('esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired') AND m.role IN ('admin','manager')))) THEN CONTINUE; END IF;
  ELSIF p_persona='tenant' THEN
   IF v_lease IS NULL THEN CONTINUE; END IF;
   IF r.ticket_id IS NOT NULL THEN PERFORM app.lock_tables_nowait_retry(ARRAY['public.contacts']::regclass[], 'SHARE'); END IF;
   PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
    WHERE c.id=r.contact_id AND c.org_id=p_org AND c.user_id=v_actor AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v_lease AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  ELSE
   IF (r.ekind<>'vendor_job_assigned' AND NOT (r.ekind IN ('esign_sign_requested','esign_document_checked') AND r.esign_notice_id IS NOT NULL)) OR v_property IS NULL THEN CONTINUE; END IF;
   PERFORM 1 FROM public.contacts c JOIN public.property_owners po ON po.owner_contact_id=c.id AND po.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id
    WHERE c.id=r.contact_id AND c.org_id=p_org AND c.user_id=v_actor AND c.is_owner AND c.archived_at IS NULL AND po.property_id=v_property
      AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date) FOR SHARE OF c,po NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  END IF;
  IF v_lease IS NOT NULL THEN PERFORM 1 FROM public.leases l WHERE l.id=v_lease AND l.org_id=p_org FOR SHARE NOWAIT; IF NOT FOUND THEN CONTINUE; END IF; END IF;
  IF r.ticket_id IS NOT NULL THEN
   PERFORM 1 FROM public.maintenance_tickets t WHERE t.id=r.ticket_id AND t.org_id=p_org AND t.lease_id IS NOT DISTINCT FROM v_lease AND t.property_id=v_property FOR SHARE NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
   IF p_persona='tenant' AND NOT app.tenant_owns_ticket(r.ticket_id) THEN CONTINUE; END IF;
   PERFORM 1 FROM public.repair_vendor_jobs j WHERE j.id=r.job_id AND j.ticket_id=r.ticket_id AND j.org_id=p_org FOR SHARE NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  END IF;
  END IF; -- B-120: close handoff/legacy branch.
  PERFORM 1 FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id AND ent.org_id=e.org_id
   WHERE e.id=r.eid AND ent.id=r.rid AND ent.principal_user_id=v_actor AND ent.persona=p_persona FOR SHARE OF e,ent NOWAIT;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=v_actor AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  IF p_mark IS NOT NULL THEN
   INSERT INTO app.b028_center_reads(org_id,recipient_id) VALUES(p_org,r.rid) ON CONFLICT DO NOTHING;
   IF NOT EXISTS(SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=v_actor AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
   INSERT INTO app.b028_center_mark_contexts(tx_id,org_id,recipient_id,actor_id,session_id,persona,contact_id,property_id) VALUES(txid_current(),p_org,r.rid,v_actor,p_session,p_persona,r.contact_id,v_property) ON CONFLICT DO NOTHING;
  END IF;
  SELECT rd.read_at INTO v_read FROM app.b028_center_reads rd WHERE rd.org_id=p_org AND rd.recipient_id=r.rid;
  IF p_persona='owner' THEN v_owner_recipients:=array_append(v_owner_recipients,r.rid); END IF;
  recipient_id:=r.rid; kind:=r.ekind; occurred_at:=r.happened; read_at:=v_read; continuation:=NULL; RETURN NEXT;
  v_count:=v_count+1; IF v_count>=100 THEN EXIT; END IF;
 END LOOP;
 IF p_mark IS NULL AND (v_count>=100 OR v_scanned>=500) THEN
  IF NOT EXISTS(SELECT 1 FROM public.auth_sessions sess WHERE sess.id=p_session AND sess.user_id=v_actor AND sess.revoked_at IS NULL AND sess.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  INSERT INTO app.b028_center_cursors(org_id,actor_id,session_id,persona,after_time,after_id) VALUES(p_org,v_actor,p_session,p_persona,v_last_time,v_last_id) RETURNING id INTO continuation;
  recipient_id:=NULL;kind:=NULL;occurred_at:=NULL;read_at:=NULL; RETURN NEXT;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.auth_sessions sess WHERE sess.id=p_session AND sess.user_id=v_actor AND sess.revoked_at IS NULL AND sess.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 IF p_persona='owner' AND EXISTS(SELECT 1 FROM unnest(v_owner_recipients) AS requested(id) JOIN app.b028_center_recipients ent ON ent.id=requested.id JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id JOIN public.maintenance_tickets t ON t.id=e.ticket_id AND t.org_id=e.org_id
  WHERE NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.contacts c ON c.org_id=o.id JOIN public.property_owners po ON po.org_id=o.id AND po.owner_contact_id=c.id
   WHERE o.id=p_org AND c.id=ent.contact_id AND c.user_id=v_actor AND c.is_owner AND c.archived_at IS NULL AND po.property_id=t.property_id AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
    AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 -- B001-S3-bell: the same final owner re-check for e-sign rows, on the notice's lease property.
 IF p_persona='owner' AND EXISTS(SELECT 1 FROM unnest(v_owner_recipients) AS requested(id) JOIN app.b028_center_recipients ent ON ent.id=requested.id JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
  JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id AND n.org_id=e.org_id JOIN public.leases l ON l.id=n.lease_id AND l.org_id=n.org_id
  WHERE NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.contacts c ON c.org_id=o.id JOIN public.property_owners po ON po.org_id=o.id AND po.owner_contact_id=c.id
   WHERE o.id=p_org AND c.id=ent.contact_id AND c.user_id=v_actor AND c.is_owner AND c.archived_at IS NULL AND po.property_id=l.property_id AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
    AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
END $function$;
CREATE OR REPLACE FUNCTION app.b064_center_session(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_role text, p_mark uuid DEFAULT NULL::uuid, p_cursor uuid DEFAULT NULL::uuid)
 RETURNS TABLE(recipient_id uuid, kind text, occurred_at timestamp with time zone, read_at timestamp with time zone, continuation uuid, place text, unit_label text, org_timezone text, dest_kind text, dest_ref uuid, dest_lease uuid, dest_unit uuid, dest_room uuid, dest_property uuid, dest_month text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
#variable_conflict use_column
DECLARE r record; ev record; v_tz text; v_lease uuid; v_invoice uuid; v_payment uuid; v_ticket uuid; v_property uuid; v_unit uuid; v_room uuid; v_version uuid;
BEGIN
 IF p_persona IS NULL OR p_persona NOT IN ('staff','tenant','owner') THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone);
 FOR r IN SELECT inner_row.* FROM app.b028_center_session(p_org,p_live,p_env,p_session,p_persona,p_role,p_mark,p_cursor) AS inner_row LOOP
  recipient_id:=r.recipient_id; kind:=r.kind; occurred_at:=r.occurred_at; read_at:=r.read_at; continuation:=r.continuation;
  place:=NULL; unit_label:=NULL; org_timezone:=NULL; dest_kind:=NULL; dest_ref:=NULL; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_property:=NULL; dest_month:=NULL;
  IF r.recipient_id IS NOT NULL THEN
   SELECT e.kind AS ekind,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.esign_notice_id,e.b120_event_id INTO ev FROM app.b028_center_recipients ent
    JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id WHERE ent.org_id=p_org AND ent.id=r.recipient_id;
   v_lease:=NULL; v_invoice:=NULL; v_payment:=NULL; v_ticket:=NULL; v_property:=NULL; v_unit:=NULL; v_room:=NULL; v_version:=NULL;
   IF ev.b120_event_id IS NOT NULL THEN
    SELECT he.lease_id,he.ticket_id,he.unit_id,CASE WHEN he.kind IN ('payment_report_edited','payment_report_withdrawn') THEN he.source_id END
     INTO v_lease,v_ticket,v_unit,v_payment FROM app.b120_handoff_events he WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    IF v_ticket IS NOT NULL THEN SELECT t.property_id,t.unit_id,t.room_id INTO v_property,v_unit,v_room FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=v_ticket; END IF;
   ELSIF ev.b010_event_id IS NOT NULL THEN
    SELECT b.lease_id,b.invoice_id,b.payment_id INTO v_lease,v_invoice,v_payment FROM app.b010_source_events b WHERE b.org_id=p_org AND b.id=ev.b010_event_id;
   ELSIF ev.neutral_source_id IS NOT NULL THEN
    SELECT n.lease_id,n.invoice_id,n.payment_id INTO v_lease,v_invoice,v_payment FROM app.b017_occurrences n WHERE n.org_id=p_org AND n.id=ev.neutral_source_id;
   ELSIF ev.esign_notice_id IS NOT NULL THEN
    SELECT n.lease_id,n.version_id INTO v_lease,v_version FROM app.b001s3_esign_notices n WHERE n.org_id=p_org AND n.id=ev.esign_notice_id;
   ELSE
    SELECT t.id,t.lease_id,t.property_id,t.unit_id,t.room_id INTO v_ticket,v_lease,v_property,v_unit,v_room FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=ev.ticket_id;
   END IF;
   IF v_ticket IS NULL AND v_lease IS NOT NULL THEN
    SELECT l.property_id,l.unit_id INTO v_property,v_unit FROM public.leases l WHERE l.org_id=p_org AND l.id=v_lease;
   END IF;
   SELECT p.name INTO place FROM public.properties p WHERE p.org_id=p_org AND p.id=v_property;
   IF p_persona='staff' AND v_unit IS NOT NULL THEN SELECT u.label INTO unit_label FROM public.units u WHERE u.org_id=p_org AND u.id=v_unit; END IF;
   org_timezone:=v_tz;
   IF p_mark IS NOT NULL THEN
    dest_lease:=v_lease; dest_property:=v_property;
    IF ev.ekind='handover_published' THEN
     SELECT CASE h.phase WHEN 'move_in' THEN 'handover_in' WHEN 'move_out' THEN 'handover_out' END,v.id INTO dest_kind,dest_ref
      FROM app.b120_handoff_events he JOIN app.handover_versions v ON v.org_id=he.org_id AND v.id=he.source_id
      JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF ev.ekind='tenant_joined' THEN
     dest_kind:='tenant';
     SELECT coalesce(i.contact_id,b.contact_id) INTO dest_ref FROM app.b120_handoff_events he
      LEFT JOIN public.invitations i ON he.source_table='invitations' AND i.org_id=he.org_id AND i.id=he.source_id
      LEFT JOIN app.unit_bindings b ON he.source_table='unit_bindings' AND b.org_id=he.org_id AND b.id=he.source_id
      WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF v_ticket IS NOT NULL THEN
     dest_kind:='repair'; dest_ref:=v_ticket; dest_unit:=v_unit; dest_room:=v_room;
    ELSIF v_version IS NOT NULL THEN
     -- B001-S3-bell: the signing (version) is the reference; the lease is the page scope.
     dest_kind:='esign'; dest_ref:=v_version; dest_unit:=v_unit;
    ELSIF v_invoice IS NOT NULL THEN
     dest_kind:='rent'; dest_ref:=v_invoice;
     SELECT to_char(date_trunc('month',i.period_start),'YYYY-MM') INTO dest_month FROM public.invoices i WHERE i.org_id=p_org AND i.id=v_invoice;
    ELSE
     dest_kind:='payment'; dest_ref:=v_payment;
     IF p_persona='staff' THEN
      -- The 收款 bill row of the payment's first allocation: that invoice's lease and month. No allocation → no bill
      -- row to highlight (dest_lease NULL) and the payment's own month.
      dest_lease:=NULL;
      SELECT to_char(date_trunc('month',i.period_start),'YYYY-MM'),i.lease_id INTO dest_month,dest_lease FROM public.payment_allocations pa
       JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
       WHERE pa.org_id=p_org AND pa.payment_id=v_payment AND i.period_start IS NOT NULL ORDER BY i.period_start,i.lease_id,i.id LIMIT 1;
     END IF;
     IF dest_month IS NULL THEN
      SELECT to_char(pm.paid_on,'YYYY-MM') INTO dest_month FROM public.payments pm WHERE pm.org_id=p_org AND pm.id=v_payment;
     END IF;
    END IF;
   END IF;
  END IF;
  RETURN NEXT;
 END LOOP;
END $function$;
CREATE OR REPLACE FUNCTION app.b064_center_vendor_account(p_session_hash text,p_org uuid,p_mark uuid DEFAULT NULL,p_cursor uuid DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,kind text,occurred_at timestamptz,read_at timestamptz,continuation uuid,place text,unit_label text,org_timezone text,
 dest_kind text,dest_ref uuid,dest_lease uuid,dest_unit uuid,dest_room uuid,dest_property uuid,dest_month text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
#variable_conflict use_column
DECLARE ctx record; r record; v_tz text; v_read timestamptz; v_count integer:=0; v_scanned integer:=0; v_after_time timestamptz; v_after_id uuid;
 v_last_time timestamptz; v_last_id uuid; v_locked uuid[]:=ARRAY[]::uuid[]; v_ok uuid[]:=ARRAY[]::uuid[]; v_contact uuid; v_property uuid;
BEGIN
 SELECT * INTO ctx FROM app.b064_vendor_account_context(p_session_hash,p_org);
 IF ctx.actor_id IS NULL THEN RETURN; END IF;
 SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone);
 DELETE FROM app.b064_center_cursors WHERE id IN (SELECT cur.id FROM app.b064_center_cursors cur WHERE cur.expires_at<=clock_timestamp() ORDER BY cur.expires_at,cur.id LIMIT 100 FOR UPDATE SKIP LOCKED);
 IF p_cursor IS NOT NULL THEN
  SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id FROM app.b064_center_cursors cur
   WHERE cur.id=p_cursor AND cur.org_id=p_org AND cur.actor_id=ctx.actor_id AND cur.session_id=ctx.session_id AND cur.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 FOR r IN SELECT ent.id AS rid,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.ticket_id AS tid,e.job_id AS jid,ent.b120_recipient_id
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   JOIN app.b026_vendor_job_accounts l ON l.job_id=ent.job_id AND l.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona='vendor_job' AND e.kind IN ('vendor_job_assigned','vendor_time_confirmed') AND e.job_id=ent.job_id AND e.ticket_id=ent.ticket_id
    AND l.user_id=ctx.actor_id AND (p_mark IS NULL OR ent.id=p_mark)
    AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  IF r.b120_recipient_id IS NOT NULL AND NOT app.b120_recipient_current(p_org,r.b120_recipient_id,current_setting('app.b120_env_v2',true)='true',false) THEN CONTINUE; END IF;
  IF NOT (r.jid = ANY(v_locked)) THEN
   -- Lock every row that authorizes this job, then re-read the predicate on the locked rows. NOWAIT: a busy
   -- row is 55P03 (busy), never a queued wait, so no lock-wait edge with the B-026 mutators.
   SELECT j.vendor_contact_id INTO v_contact FROM public.repair_vendor_jobs j WHERE j.id=r.jid AND j.org_id=p_org;
   PERFORM 1 FROM public.contacts c WHERE c.id=v_contact AND c.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM app.b026_vendor_accounts a WHERE a.org_id=p_org AND a.contact_id=v_contact AND a.user_id=ctx.actor_id FOR SHARE NOWAIT;
   PERFORM 1 FROM app.b026_vendor_job_accounts l WHERE l.job_id=r.jid AND l.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.maintenance_tickets t WHERE t.id=r.tid AND t.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.repair_vendor_jobs j WHERE j.id=r.jid AND j.org_id=p_org FOR SHARE NOWAIT;
   v_locked:=array_append(v_locked,r.jid);
   IF app.b064_vendor_job_ok(p_org,ctx.actor_id,r.jid) THEN v_ok:=array_append(v_ok,r.jid); END IF;
  END IF;
  IF NOT (r.jid = ANY(v_ok)) THEN CONTINUE; END IF;
  PERFORM 1 FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id AND ent.org_id=e.org_id
   WHERE e.id=r.eid AND ent.id=r.rid FOR SHARE OF e,ent NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  IF p_mark IS NOT NULL THEN
   INSERT INTO app.b028_center_reads(org_id,recipient_id) VALUES(p_org,r.rid) ON CONFLICT DO NOTHING;
   INSERT INTO app.b064_vendor_account_marks(tx_id,org_id,recipient_id,actor_id,session_id,job_id)
    VALUES(txid_current(),p_org,r.rid,ctx.actor_id,ctx.session_id,r.jid) ON CONFLICT DO NOTHING;
  END IF;
  SELECT rd.read_at INTO v_read FROM app.b028_center_reads rd WHERE rd.org_id=p_org AND rd.recipient_id=r.rid;
  SELECT t.property_id INTO v_property FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=r.tid;
  recipient_id:=r.rid; kind:=r.ekind; occurred_at:=r.happened; read_at:=v_read; continuation:=NULL;
  SELECT p.name INTO place FROM public.properties p WHERE p.org_id=p_org AND p.id=v_property;
  unit_label:=NULL; org_timezone:=v_tz; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_month:=NULL;
  IF p_mark IS NOT NULL THEN dest_kind:='repair'; dest_ref:=r.jid; dest_property:=v_property; ELSE dest_kind:=NULL; dest_ref:=NULL; dest_property:=NULL; END IF;
  RETURN NEXT;
  v_count:=v_count+1; IF v_count>=100 THEN EXIT; END IF;
 END LOOP;
 IF p_mark IS NULL AND (v_count>=100 OR v_scanned>=500) THEN
  INSERT INTO app.b064_center_cursors(org_id,actor_id,session_id,after_time,after_id) VALUES(p_org,ctx.actor_id,ctx.session_id,v_last_time,v_last_id) RETURNING id INTO continuation;
  recipient_id:=NULL; kind:=NULL; occurred_at:=NULL; read_at:=NULL; place:=NULL; unit_label:=NULL; org_timezone:=NULL;
  dest_kind:=NULL; dest_ref:=NULL; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_property:=NULL; dest_month:=NULL;
  RETURN NEXT;
 END IF;
END $$;
CREATE FUNCTION app.b120_center_mark_current() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r uuid;
BEGIN
 SELECT b120_recipient_id INTO r FROM app.b028_center_recipients WHERE org_id=NEW.org_id AND id=NEW.recipient_id;
 IF r IS NOT NULL AND NOT app.b120_recipient_current(NEW.org_id,r,current_setting('app.b120_env_v2',true)='true',false) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER b120_center_mark_current AFTER INSERT ON app.b028_center_reads
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b120_center_mark_current();


-- Only the already-authorized bell recipient's approved-copy parameters; no raw vendor token is returned.
CREATE FUNCTION app.b120_bell_content(p_org uuid,p_recipients uuid[],p_vendor_hash text DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,context jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE cr record;r app.b120_handoff_recipients;e app.b120_handoff_events;ctx record;vars jsonb;company text;locale text;
BEGIN
 IF NOT app.b120_flag(p_org,'notification_center_v2') OR cardinality(p_recipients)>100 THEN RETURN; END IF;
 IF p_vendor_hash IS NOT NULL THEN SELECT * INTO ctx FROM app.b064_vendor_account_context(p_vendor_hash,p_org); END IF;
 FOR cr IN SELECT ent.* FROM app.b028_center_recipients ent WHERE ent.org_id=p_org AND ent.id=ANY(p_recipients) AND ent.b120_recipient_id IS NOT NULL LOOP
  IF p_vendor_hash IS NULL THEN
   IF cr.principal_user_id IS DISTINCT FROM auth.uid() OR auth.uid() IS NULL THEN CONTINUE; END IF;
  ELSE
   IF ctx.actor_id IS NULL OR cr.persona<>'vendor_job' OR NOT app.b064_vendor_job_ok(p_org,ctx.actor_id,cr.job_id) THEN CONTINUE; END IF;
  END IF;
  IF NOT app.b120_recipient_current(p_org,cr.b120_recipient_id,current_setting('app.b120_env_v2',true)='true',false) THEN CONTINUE; END IF;
  SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=cr.b120_recipient_id;
  SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
  SELECT name INTO company FROM public.organizations WHERE id=p_org;
  IF r.persona='staff' THEN SELECT coalesce(p.locale,'zh-TW') INTO locale FROM public.profiles p WHERE p.id=r.principal_id;
  ELSE SELECT coalesce(c.locale,'zh-TW') INTO locale FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id; END IF;
  vars:='{}'::jsonb;
  IF e.kind='handover_published' THEN
   SELECT jsonb_build_object('phase',h.phase) INTO vars FROM app.handover_versions hv JOIN app.handover_records h
    ON h.org_id=hv.org_id AND h.id=hv.record_id WHERE hv.org_id=p_org AND hv.id=e.source_id;
  ELSIF e.kind='repair_approval_requested' THEN
   SELECT jsonb_build_object('amount_minor',v.amount_minor::text,'property',p.name,'item',t.title) INTO vars
    FROM app.b013_estimate_versions v JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
    JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id AND v.currency='TWD';
  ELSIF e.kind='tenant_joined' THEN
   IF e.source_table='invitations' THEN
    SELECT jsonb_build_object('tenant',c.display_name) INTO vars FROM public.invitations i JOIN public.contacts c
     ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
   ELSE
    SELECT jsonb_build_object('tenant',coalesce(c.display_name,b.entered_name,b.display_name)) INTO vars FROM app.unit_bindings b
     LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id;
   END IF;
  ELSIF e.kind='vendor_time_confirmed' THEN
   SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
    'time',to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),'address',p.address_display) INTO vars
    FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
  recipient_id:=cr.id;context:=jsonb_build_object('kind',e.kind,'locale',coalesce(locale,'zh-TW'),'vars',coalesce(vars,'{}'::jsonb)||jsonb_build_object('company',company));RETURN NEXT;
 END LOOP;
END $$;
-- Explicit closed gateway allowlist. All helpers and triggers stay private.
DO $$ DECLARE f regprocedure; BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='app' AND p.proname LIKE 'b120_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f);
 END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION app.b120_withhold(uuid,uuid,boolean),app.b120_bell_content(uuid,uuid[],text),app.b120_legacy_email_allowed(uuid,uuid,boolean),app.b120_expire(uuid,boolean),app.b120_brand(uuid,boolean),app.b120_email_cancel(uuid,uuid,text,text),app.b120_pending(uuid,boolean,integer),
 app.b120_context(uuid,uuid,boolean),app.b120_authorized(uuid,uuid,boolean),app.b120_email(uuid,uuid,boolean,text),
 app.b120_email_start(uuid,uuid,text,boolean),app.b120_push_fallback(uuid,uuid,uuid,uuid,text,uuid),app.b120_sent(uuid,uuid) TO service_role;
COMMIT;

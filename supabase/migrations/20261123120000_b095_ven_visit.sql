-- B-095 VEN-VISIT S1, back end only (VEN-27-AC1…AC4 / AC6 data, MGT-146-AC1 / AC2 / AC4, TEN-56-AC3 vendor half).
-- Design note r2 + r3 (hub 20-build/receipts/b095/design-note-r2.md, design-note-r3.md); Codex r3 PASS.
-- * 「送出時間」: the assigned vendor's B-105 case bearer proposes one visit time, written as one ordinary B-013
--   vendor_proposed row (proposed_end NULL, the optional out-of-slot reason in response_reason), so B-088's tenant
--   question (app.b088_time_state / app.b088_respond_time) answers it unchanged.
-- * 「記下電話約好的時間」: the vendor, or admin / manager staff with effective tickets.update, record a time agreed by
--   phone: one vendor_proposed row plus one app.b095_time_agreements row on it.
-- * Readers: RV-TIME (vendor; never the tenant's phone, name or contact) and RV-MGR (staff).
-- * Refused: any write while the current visit choice is 授權進入 (until B-096 names the door opener, VEN-28-AC1) or
--   when there is no B-088 visit choice; repairs without a current B-013 estimate version (E1 a).
-- * Three CREATE OR REPLACEs, each its only definition byte for byte plus one marked addition (tested by stripping it):
--   app.b088_time_state (a phone agreement reads as agreed) and the two legacy appointment writers (E3: no legacy
--   vendor_proposed while B-095 is live for the organization, decided under share locks on the switch rows).
-- * maintenance_tickets is only row-locked: no scheduled_on, no status write.
-- Gate: the existing default-OFF vendor_job_v3 (app.b105_enabled) AND tenant_visit (app.b088_enabled); both include
-- effective brand_v3. No new flag. OFF or not admitted: writers raise 42501 (as for an unknown link), readers NULL.
-- 0 outbound: nothing here sends or queues a message; no outbox, notification or delivery row.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Every accepted B-095 write: who asked (the vendor job and its contact, or the staff user), for which repair, what
-- they sent and the first answer. The same caller and payload replays that answer; anything else under the id is a
-- conflict. Never holds the token or its hash.
CREATE TABLE app.b095_requests (
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 request_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('propose','phone')),
 actor_kind text NOT NULL CHECK (actor_kind IN ('vendor','staff')),
 actor_id uuid NOT NULL,
 vendor_contact_id uuid,
 ticket_id uuid NOT NULL,
 version_id uuid NOT NULL,
 appointment_id uuid NOT NULL UNIQUE,
 payload jsonb NOT NULL,
 answer jsonb NOT NULL CHECK (answer->>'status'='recorded'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (org_id, request_id),
 CHECK ((actor_kind='vendor') = (vendor_contact_id IS NOT NULL)),
 CHECK (kind='phone' OR actor_kind='vendor'),
 FOREIGN KEY (org_id, ticket_id) REFERENCES public.maintenance_tickets(org_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, ticket_id, version_id, appointment_id)
  REFERENCES app.b013_repair_appointments(org_id, ticket_id, version_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, vendor_contact_id) REFERENCES public.contacts(org_id, id) ON DELETE RESTRICT
);

-- One row per phone-recorded time, naming the proposal it agrees. basis is 'phone' only (B-118 may widen it).
CREATE TABLE app.b095_time_agreements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 version_id uuid NOT NULL,
 appointment_id uuid NOT NULL UNIQUE,
 vendor_job_id uuid NOT NULL REFERENCES public.repair_vendor_jobs(id) ON DELETE RESTRICT,
 basis text NOT NULL CHECK (basis IN ('phone')),
 agreed_start timestamptz NOT NULL,
 actor_kind text NOT NULL CHECK (actor_kind IN ('vendor','staff')),
 actor_user_id uuid,
 actor_contact_id uuid,
 request_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((actor_kind='vendor' AND actor_contact_id IS NOT NULL AND actor_user_id IS NULL)
  OR (actor_kind='staff' AND actor_user_id IS NOT NULL AND actor_contact_id IS NULL)),
 UNIQUE (org_id, request_id),
 FOREIGN KEY (org_id, ticket_id, version_id, appointment_id)
  REFERENCES app.b013_repair_appointments(org_id, ticket_id, version_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, actor_contact_id) REFERENCES public.contacts(org_id, id) ON DELETE RESTRICT
);
CREATE INDEX b095_time_agreements_ticket ON app.b095_time_agreements(org_id, ticket_id);

ALTER TABLE app.b095_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b095_time_agreements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b095_requests FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON app.b095_time_agreements FROM PUBLIC,anon,authenticated,service_role;
-- Append-only history: the existing B-013 immutable-row function (as B-088).
CREATE TRIGGER b095_immutable_row BEFORE UPDATE OR DELETE ON app.b095_requests
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b095_immutable_truncate BEFORE TRUNCATE ON app.b095_requests
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b095_immutable_row BEFORE UPDATE OR DELETE ON app.b095_time_agreements
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b095_immutable_truncate BEFORE TRUNCATE ON app.b095_time_agreements
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();

-- The gate (internal): vendor_job_v3 AND tenant_visit, each with its platform allowlist and effective brand_v3.
CREATE FUNCTION app.b095_enabled(p_org uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(app.b105_enabled(p_org,p_env_v2),false) AND coalesce(app.b088_enabled(p_org,p_env_v2),false)
$$;
REVOKE ALL ON FUNCTION app.b095_enabled(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- The one write rule (internal), shared by both readers and all three writers: NULL when a time may be sent or
-- recorded, otherwise the first reason it may not. closed: any status outside open / triaged / assigned /
-- in_progress / on_hold; no_version: no current B-013 estimate version; work_not_allowed: the current version does
-- not allow the work (app.b013_dispatch_allowed: owner wait, undecided or returned estimate, approvals off);
-- no_choice: no B-088 visit row; authorised_entry: the current visit choice is 授權進入.
CREATE FUNCTION app.b095_blocker(p_org uuid,p_ticket uuid,p_status text,p_head uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current_choice text;
BEGIN
 IF p_status IS NULL OR p_status NOT IN ('open','triaged','assigned','in_progress','on_hold') THEN RETURN 'closed'; END IF;
 IF p_head IS NULL THEN RETURN 'no_version'; END IF;
 IF NOT coalesce(app.b013_dispatch_allowed(p_org,p_head),false) THEN RETURN 'work_not_allowed'; END IF;
 SELECT e.choice INTO current_choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 IF current_choice IS NULL THEN RETURN 'no_choice'; END IF;
 IF current_choice<>'home' THEN RETURN 'authorised_entry'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b095_blocker(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- E3 (internal): true while B-095 is live for the organization, so the legacy appointment writers write no
-- vendor_proposed row. The switch rows and the organization are share-locked first, so a flag change waits for the
-- caller's transaction. p_env_v2 = true: the legacy writers have no brand input, so this closes in the wider case.
CREATE FUNCTION app.b095_legacy_proposal_closed(p_org uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM 1 FROM public.platform_settings f WHERE f.key IN ('tenant_visit','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 RETURN coalesce(app.b105_enabled(p_org,true),false) AND coalesce(app.b088_enabled(p_org,true),false);
END $$;
REVOKE ALL ON FUNCTION app.b095_legacy_proposal_closed(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The write (internal; called by the gateways only after their decision): the B-013 vendor_proposed row, the
-- agreement row for a phone record, then the ledger row. Returns the answer.
CREATE FUNCTION app.b095_record(p_org uuid,p_ticket uuid,p_version uuid,p_job uuid,p_b013_actor uuid,p_kind text,
 p_start timestamptz,p_reason text,p_actor_kind text,p_actor_id uuid,p_actor_user uuid,p_actor_contact uuid,
 p_request uuid,p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE appointment uuid; answer jsonb;
BEGIN
 INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,
  proposed_end,actor_id,response_reason)
 VALUES (p_org,p_ticket,p_version,p_job,'vendor_proposed',p_start,NULL,p_b013_actor,
  CASE WHEN p_kind='propose' THEN p_reason END) RETURNING id INTO appointment;
 IF p_kind='phone' THEN
  INSERT INTO app.b095_time_agreements(org_id,ticket_id,version_id,appointment_id,vendor_job_id,basis,agreed_start,
   actor_kind,actor_user_id,actor_contact_id,request_id)
  VALUES (p_org,p_ticket,p_version,appointment,p_job,'phone',p_start,p_actor_kind,p_actor_user,p_actor_contact,p_request);
 END IF;
 answer:=jsonb_build_object('status','recorded','appointmentId',appointment,'replayed',false);
 INSERT INTO app.b095_requests(org_id,request_id,kind,actor_kind,actor_id,vendor_contact_id,ticket_id,version_id,
  appointment_id,payload,answer)
 VALUES (p_org,p_request,p_kind,p_actor_kind,p_actor_id,CASE WHEN p_actor_kind='vendor' THEN p_actor_contact END,p_ticket,
  p_version,appointment,p_payload,answer);
 RETURN answer;
END $$;
REVOKE ALL ON FUNCTION app.b095_record(uuid,uuid,uuid,uuid,uuid,text,timestamptz,text,text,uuid,uuid,uuid,uuid,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;

-- The vendor write (internal), shared by 送出時間 and the vendor's phone record. Lock order: the request key, then
-- (FOR SHARE unless noted) the three switch rows, the organization, the ticket (FOR UPDATE), every job on it by id,
-- this job's B-105 decision, the estimate head, its version (KEY SHARE) and the vendor contact (KEY SHARE): every row
-- the decision and the inserts' FK targets depend on. Jobs are SHARE-locked (revocation and reassignment UPDATE
-- them and wait), which is compatible with the legacy writer's job SHARE, so there is no lock cycle with it.
-- Then: admission (42501, nothing written) → request shape → replay → the state rule → the write.
CREATE FUNCTION app.b095_vendor_write(p_token_hash text,p_env_v2 boolean,p_request uuid,p_kind text,
 p_start timestamptz,p_reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE tgt record; locked_switches int; locked_org int; locked_contact int; locked_jobs uuid[];
 t public.maintenance_tickets; j public.repair_vendor_jobs; d app.b105_vendor_job_decisions; head uuid; version uuid;
 reason text; payload jsonb; prior app.b095_requests; blocker text;
BEGIN
 IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_kind IS NULL OR p_kind NOT IN ('propose','phone')
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Lock target only; this lookup admits nothing.
 SELECT x.id,x.org_id,x.ticket_id,x.vendor_contact_id INTO tgt FROM public.repair_vendor_jobs x WHERE x.token_hash=p_token_hash;
 IF tgt.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('b095/request/'||tgt.org_id::text||'/'||p_request::text,0));
 END IF;
 SELECT count(*) INTO locked_switches FROM (SELECT 1 FROM public.platform_settings f
  WHERE f.key IN ('tenant_visit','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;
 SELECT count(*) INTO locked_org FROM (SELECT 1 FROM public.organizations o WHERE o.id=tgt.org_id FOR SHARE) x;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=tgt.org_id AND x.id=tgt.ticket_id FOR UPDATE;
 SELECT coalesce(array_agg(x.id),'{}') INTO locked_jobs FROM (SELECT x.id FROM public.repair_vendor_jobs x
  WHERE x.org_id=tgt.org_id AND x.ticket_id=tgt.ticket_id ORDER BY x.id FOR SHARE) x;
 SELECT * INTO d FROM app.b105_vendor_job_decisions x WHERE x.vendor_job_id=tgt.id AND x.org_id=tgt.org_id FOR SHARE;
 SELECT h.current_version_id INTO head FROM app.b013_estimate_heads h
  WHERE h.org_id=tgt.org_id AND h.ticket_id=tgt.ticket_id FOR SHARE;
 SELECT x.id INTO version FROM app.b013_estimate_versions x
  WHERE x.org_id=tgt.org_id AND x.ticket_id=tgt.ticket_id AND x.id=head FOR KEY SHARE;
 SELECT count(*) INTO locked_contact FROM (SELECT 1 FROM public.contacts c
  WHERE c.org_id=tgt.org_id AND c.id=tgt.vendor_contact_id FOR KEY SHARE) x;
 SELECT * INTO j FROM public.repair_vendor_jobs x WHERE x.id=tgt.id AND x.org_id=tgt.org_id AND x.ticket_id=tgt.ticket_id;
 -- Admission, on the locked rows only (the B-105 case bearer, accepted).
 IF locked_switches<>3 OR locked_org<>1 OR locked_contact<>1 OR t.id IS NULL OR j.id IS NULL OR NOT (j.id=ANY(locked_jobs))
  OR j.token_hash IS DISTINCT FROM p_token_hash
  OR NOT EXISTS(SELECT 1 FROM app.open_vendor_job(p_token_hash) o WHERE o.job_id=j.id AND o.org_id=j.org_id AND o.ticket_id=j.ticket_id)
  OR NOT j.active OR j.revoked_at IS NOT NULL OR j.expires_at<=clock_timestamp()
  OR j.scope<>'case_collaboration' OR j.sharing_approved_at IS NULL OR j.vendor_contact_id IS NULL
  OR j.vendor_contact_id IS DISTINCT FROM t.assigned_vendor_contact_id OR j.vendor_contact_id IS DISTINCT FROM tgt.vendor_contact_id
  OR d.vendor_job_id IS NULL OR d.decision<>'accepted'
  OR NOT app.b095_enabled(j.org_id,p_env_v2)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Request shape. The time only has to be a real instant (bounds are OQ-B095-4); a phone record has no reason.
 reason:=nullif(btrim(p_reason),'');
 IF p_request IS NULL OR p_start IS NULL OR NOT isfinite(p_start) OR (p_kind='phone' AND p_reason IS NOT NULL)
  OR (reason IS NOT NULL AND (char_length(reason)>500 OR reason ~ '[\x01-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]'))
 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 payload:=jsonb_build_object('start',extract(epoch FROM p_start),'reason',reason);
 -- Replay before any state rule: a lost answer is returned even after the repair changed.
 SELECT * INTO prior FROM app.b095_requests r WHERE r.org_id=j.org_id AND r.request_id=p_request;
 IF FOUND THEN
  IF prior.kind=p_kind AND prior.actor_kind='vendor' AND prior.actor_id=j.id AND prior.ticket_id=j.ticket_id
   AND prior.payload=payload THEN RETURN prior.answer||'{"replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_conflict"}'::jsonb;
 END IF;
 blocker:=app.b095_blocker(j.org_id,j.ticket_id,t.status::text,version);
 IF blocker='closed' THEN RETURN '{"status":"rejected_closed"}'::jsonb; END IF;
 IF blocker IS NOT NULL THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 -- B-013 actor: the dispatching staff member, else the job (the B-024 convention); the ledger names the vendor contact.
 RETURN app.b095_record(j.org_id,j.ticket_id,version,j.id,coalesce(j.created_by,j.id),p_kind,p_start,reason,
  'vendor',j.id,NULL,j.vendor_contact_id,p_request,payload);
END $$;
REVOKE ALL ON FUNCTION app.b095_vendor_write(text,boolean,uuid,text,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;

-- 送出時間 (VEN-27-AC2): one visit time with an optional reason (R4: optional; shown nowhere until drawn).
CREATE FUNCTION app.b095_vendor_propose(p_token_hash text,p_env_v2 boolean,p_request uuid,p_start timestamptz,p_reason text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 SELECT app.b095_vendor_write(p_token_hash,p_env_v2,p_request,'propose',p_start,p_reason)
$$;
REVOKE ALL ON FUNCTION app.b095_vendor_propose(text,boolean,uuid,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b095_vendor_propose(text,boolean,uuid,timestamptz,text) TO service_role;

-- 記下電話約好的時間 by the vendor (VEN-27-AC3): agreed at once; the tenant sees it as agreed.
CREATE FUNCTION app.b095_vendor_record_phone(p_token_hash text,p_env_v2 boolean,p_request uuid,p_start timestamptz)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 SELECT app.b095_vendor_write(p_token_hash,p_env_v2,p_request,'phone',p_start,NULL)
$$;
REVOKE ALL ON FUNCTION app.b095_vendor_record_phone(text,boolean,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b095_vendor_record_phone(text,boolean,uuid,timestamptz) TO service_role;

-- 記下電話約好的時間 by staff (MGT-146-AC2 / AC4): admin / manager seat (app.b026_account_staff) whose current authority
-- includes tickets.update (public.b017_authorize: native, or the custom role when custom roles are on). The job is the
-- ticket's one active job, admitted by the same rules as the vendor writer. Lock order: the request key, the three
-- switch rows, the organization, the ticket (FOR UPDATE), its jobs by id, their B-105 decisions, the estimate head,
-- its version (KEY SHARE) and the active job's vendor contact (KEY SHARE); then the decision, whose session and
-- membership locks are NOWAIT (busy, never a wait). One audit row, without phone or name.
CREATE FUNCTION app.b095_staff_record_phone(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_start timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE target uuid; locked_switches int; locked_org int; locked_contact int; locked_jobs uuid[];
 t public.maintenance_tickets; j public.repair_vendor_jobs; d app.b105_vendor_job_decisions; head uuid; version uuid;
 actor uuid; payload jsonb; prior app.b095_requests; blocker text; answer jsonb;
BEGIN
 IF p_org IS NULL OR p_ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Lock target only: the signed-in caller of this service connection. b026_account_staff decides below.
 target:=auth.uid();
 IF target IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('b095/request/'||p_org::text||'/'||p_request::text,0));
 END IF;
 SELECT count(*) INTO locked_switches FROM (SELECT 1 FROM public.platform_settings f
  WHERE f.key IN ('tenant_visit','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;
 SELECT count(*) INTO locked_org FROM (SELECT 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE) x;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 SELECT coalesce(array_agg(x.id),'{}') INTO locked_jobs FROM (SELECT x.id FROM public.repair_vendor_jobs x
  WHERE x.org_id=p_org AND x.ticket_id=p_ticket ORDER BY x.id FOR SHARE) x;
 PERFORM 1 FROM app.b105_vendor_job_decisions x WHERE x.vendor_job_id=ANY(locked_jobs) ORDER BY x.vendor_job_id FOR SHARE;
 SELECT h.current_version_id INTO head FROM app.b013_estimate_heads h WHERE h.org_id=p_org AND h.ticket_id=p_ticket FOR SHARE;
 SELECT x.id INTO version FROM app.b013_estimate_versions x
  WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND x.id=head FOR KEY SHARE;
 SELECT * INTO j FROM public.repair_vendor_jobs x WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND x.active;
 SELECT count(*) INTO locked_contact FROM (SELECT 1 FROM public.contacts c
  WHERE c.org_id=p_org AND c.id=j.vendor_contact_id FOR KEY SHARE) x;
 SELECT * INTO d FROM app.b105_vendor_job_decisions x WHERE x.vendor_job_id=j.id AND x.org_id=p_org;
 -- Admission.
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM target OR locked_switches<>3 OR locked_org<>1 OR t.id IS NULL
  OR NOT app.b095_enabled(p_org,p_env_v2)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 IF p_request IS NULL OR p_start IS NULL OR NOT isfinite(p_start) THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 payload:=jsonb_build_object('start',extract(epoch FROM p_start),'reason',NULL);
 SELECT * INTO prior FROM app.b095_requests r WHERE r.org_id=p_org AND r.request_id=p_request;
 IF FOUND THEN
  IF prior.kind='phone' AND prior.actor_kind='staff' AND prior.actor_id=actor AND prior.ticket_id=p_ticket
   AND prior.payload=payload THEN RETURN prior.answer||'{"replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_conflict"}'::jsonb;
 END IF;
 blocker:=app.b095_blocker(p_org,p_ticket,t.status::text,version);
 IF blocker='closed' THEN RETURN '{"status":"rejected_closed"}'::jsonb; END IF;
 IF blocker IS NOT NULL THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 -- The vendor whose visit this is: the one active job, live and accepted, of the assigned vendor.
 IF j.id IS NULL OR NOT (j.id=ANY(locked_jobs)) OR locked_contact<>1 OR j.revoked_at IS NOT NULL
  OR j.expires_at<=clock_timestamp() OR j.scope<>'case_collaboration' OR j.sharing_approved_at IS NULL
  OR j.vendor_contact_id IS NULL OR j.vendor_contact_id IS DISTINCT FROM t.assigned_vendor_contact_id
  OR d.vendor_job_id IS NULL OR d.decision<>'accepted'
 THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 answer:=app.b095_record(p_org,p_ticket,version,j.id,actor,'phone',p_start,NULL,'staff',actor,actor,NULL,p_request,payload);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id)
 VALUES (p_org,actor,'staff','maintenance_tickets',p_ticket::text,'update','repair_visit_phone_recorded',NULL,
  jsonb_build_object('appointmentId',answer->'appointmentId','agreedStart',p_start),p_request::text);
 RETURN answer;
END $$;
REVOKE ALL ON FUNCTION app.b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz) TO service_role;

-- RV-TIME read (VEN-27-AC1 / AC2 / AC6 data). NULL unless the B-105 case bearer is admitted, accepted, the gate is ON
-- and the case is open and allows the work (SCOPING §7 R1); otherwise exactly these keys. Never the tenant's phone,
-- name or contact, any user or contact id, the reason or the appointment id.
CREATE FUNCTION app.b095_vendor_visit(p_token_hash text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; t public.maintenance_tickets; head uuid; blocker text; st record;
 current_choice text; zone text;
BEGIN
 j:=app.b105_read_job(p_token_hash,p_env_v2);
 IF j.id IS NULL OR NOT app.b095_enabled(j.org_id,p_env_v2)
  OR NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id AND d.org_id=j.org_id AND d.decision='accepted')
 THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=j.org_id AND x.id=j.ticket_id;
 SELECT h.current_version_id INTO head FROM app.b013_estimate_heads h WHERE h.org_id=j.org_id AND h.ticket_id=j.ticket_id;
 blocker:=app.b095_blocker(j.org_id,j.ticket_id,t.status::text,head);
 IF blocker IN ('closed','work_not_allowed') THEN RETURN NULL; END IF;
 SELECT * INTO st FROM app.b088_time_state(j.org_id,j.ticket_id);
 SELECT e.choice INTO current_choice FROM app.b088_visit_events e WHERE e.org_id=j.org_id AND e.ticket_id=j.ticket_id
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 SELECT pr.timezone INTO zone FROM public.properties pr WHERE pr.org_id=t.org_id AND pr.id=t.property_id;
 RETURN jsonb_build_object(
  'choice',current_choice,
  'slots',to_jsonb(app.b088_current_slots(j.org_id,j.ticket_id)),
  'state',st.state,
  'start',CASE WHEN st.state IN ('question','agreed','informed') THEN st.start_at END,
  'phoneAgreed',st.state='agreed' AND EXISTS(SELECT 1 FROM app.b095_time_agreements g
    WHERE g.org_id=j.org_id AND g.ticket_id=j.ticket_id AND g.appointment_id=st.appointment_id),
  'timezone',zone,
  'blocker',blocker);
END $$;
REVOKE ALL ON FUNCTION app.b095_vendor_visit(text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b095_vendor_visit(text,boolean) TO service_role;

-- RV-MGR read (MGT-146-AC1 data): admin / manager with tickets.update (as the staff writer). NULL when the gate is OFF;
-- a ticket outside p_org is refused. Who chose 在家 / 授權進入 and when, the time state, and for a phone-recorded
-- time who recorded it and when. No phone; no reason (D6).
CREATE FUNCTION app.b095_staff_visit(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; head uuid; st record; ev app.b088_visit_events;
 g app.b095_time_agreements; proposed_at timestamptz; chosen_by text; recorded_by text; zone text;
BEGIN
 IF NOT app.b095_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT h.current_version_id INTO head FROM app.b013_estimate_heads h WHERE h.org_id=p_org AND h.ticket_id=p_ticket;
 SELECT * INTO st FROM app.b088_time_state(p_org,p_ticket);
 SELECT e.* INTO ev FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 SELECT c.display_name INTO chosen_by FROM public.contacts c WHERE c.org_id=p_org AND c.id=ev.actor_contact_id;
 SELECT a.occurred_at INTO proposed_at FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.id=st.appointment_id;
 IF st.state='agreed' THEN
  SELECT x.* INTO g FROM app.b095_time_agreements x WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND x.appointment_id=st.appointment_id;
 END IF;
 IF g.actor_kind='vendor' THEN
  SELECT c.display_name INTO recorded_by FROM public.contacts c WHERE c.org_id=p_org AND c.id=g.actor_contact_id;
 ELSIF g.actor_kind='staff' THEN
  SELECT p.display_name INTO recorded_by FROM public.profiles p WHERE p.id=g.actor_user_id;
 END IF;
 SELECT pr.timezone INTO zone FROM public.properties pr WHERE pr.org_id=t.org_id AND pr.id=t.property_id;
 RETURN jsonb_build_object(
  'choice',ev.choice,
  'slots',CASE WHEN ev.id IS NULL THEN NULL ELSE to_jsonb(ev.slots) END,
  'chosenAt',ev.occurred_at,
  'chosenBy',chosen_by,
  'currentSlots',to_jsonb(app.b088_current_slots(p_org,p_ticket)),
  'state',st.state,
  'start',CASE WHEN st.state IN ('question','agreed','informed') THEN st.start_at END,
  'proposedAt',CASE WHEN st.state IN ('question','agreed','informed','waiting') THEN proposed_at END,
  'phoneAgreed',g.id IS NOT NULL,
  'recordedBy',g.actor_kind,
  'recordedByName',recorded_by,
  'recordedAt',g.recorded_at,
  'timezone',zone,
  'blocker',app.b095_blocker(p_org,p_ticket,t.status::text,head));
END $$;
REVOKE ALL ON FUNCTION app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- Replaced: app.b088_time_state = 20261121150000_b088_ten_visit.sql:170-197 byte for byte (CREATE -> CREATE OR REPLACE)
-- plus the one marked B-095 statement; same signature, OUT columns, owner, SECURITY DEFINER, search_path; ACL restated.
CREATE OR REPLACE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer text;
BEGIN
 state:='none';
 v:=app.b104_current_repair_version(p_org,p_ticket);
 IF v IS NULL THEN RETURN; END IF;
 SELECT a.* INTO p FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.event_kind='vendor_proposed'
  ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND (a.occurred_at,a.id)>(p.occurred_at,p.id)
   AND (a.event_kind='vendor_rejected' OR (a.event_kind='company_confirmed'
    AND (a.confirmed_start IS DISTINCT FROM p.proposed_start OR a.confirmed_end IS DISTINCT FROM p.proposed_end))))
 THEN RETURN; END IF;
 SELECT max(e.occurred_at) INTO withdrawn FROM app.b088_visit_events e
  WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason='authorisation_withdrawn';
 IF withdrawn IS NOT NULL AND withdrawn>=p.occurred_at THEN RETURN; END IF;
 SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 appointment_id:=p.id; version_id:=v; start_at:=p.proposed_start; end_at:=p.proposed_end;
 IF choice='authorised_entry' THEN state:='informed'; RETURN; END IF;
 SELECT r.response INTO answer FROM app.b088_time_responses r
  WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=p.id ORDER BY r.occurred_at DESC, r.id DESC LIMIT 1;
 state:=CASE answer WHEN 'accepted' THEN 'agreed' WHEN 'change_requested' THEN 'waiting' ELSE 'question' END;
 -- B-095 addition (E2): a phone agreement on P reads as agreed until the tenant's own 「換個時間」.
 IF state='question' AND EXISTS (SELECT 1 FROM app.b095_time_agreements g
  WHERE g.org_id=p_org AND g.ticket_id=p_ticket AND g.appointment_id=p.id) THEN state:='agreed'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Replaced (E3): app.b013_record_vendor_appointment = 20261105190000_b024_vendor_completion_reason.sql:71-128 byte for
-- byte plus the one marked ELSIF branch, decided after the ticket lock (app.b013_lock_version); ACL restated (:129-132).
CREATE OR REPLACE FUNCTION app.b013_record_vendor_appointment(p_org uuid, p_job uuid, p_token_hash text,
 p_request uuid, p_version uuid, p_event_kind text,
 p_proposed_start timestamptz, p_proposed_end timestamptz,
 p_confirmed_start timestamptz, p_confirmed_end timestamptz,
 p_response_reason text, p_payload_sha256 bytea)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE j public.repair_vendor_jobs; v app.b013_estimate_versions;
 actor uuid; input jsonb; result jsonb; appointment_id uuid;
BEGIN
 -- The capability pins org and ticket; no auth_session is available on /v/[token].
 SELECT * INTO j FROM public.repair_vendor_jobs
 WHERE id=p_job AND org_id=p_org AND token_hash=p_token_hash
  AND active AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO v FROM app.b013_estimate_versions WHERE org_id=p_org AND id=p_version;
 IF NOT FOUND OR v.ticket_id IS DISTINCT FROM j.ticket_id THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 -- Attribute to the dispatching staff member. If absent, use the job UUID itself
 -- as a stable synthetic actor (ledger actor_id has no auth.users foreign key).
 actor := coalesce(j.created_by,j.id);
 -- Namespace vendor identity so a staff request cannot replay as a vendor request.
 -- Never persist the token or its hash in input/result JSON.
 input := jsonb_build_array('vendor',p_job,p_version,p_event_kind,
  extract(epoch FROM p_proposed_start),extract(epoch FROM p_proposed_end),
  extract(epoch FROM p_confirmed_start),extract(epoch FROM p_confirmed_end),p_response_reason);
 result := app.b013_replay(p_org,actor,p_request,'appointment',p_payload_sha256,input);
 IF result IS NOT NULL THEN RETURN result; END IF;
 IF NOT app.b013_approvals_enabled(p_org) OR NOT coalesce(app.vendor_dispatch_enabled(p_org),false) THEN
  RETURN app.b013_store_result(p_org,actor,p_request,v.ticket_id,'appointment',NULL,
   p_version,p_payload_sha256,input,'{"status":"rejected_disabled"}');
 END IF;
 v := app.b013_lock_version(p_org,p_version);
 IF p_event_kind IS NULL OR p_event_kind NOT IN
  ('vendor_proposed','vendor_rejected','vendor_completion_submitted')
  OR (p_response_reason IS NOT NULL AND length(btrim(p_response_reason)) NOT BETWEEN 1 AND 4000)
  OR (p_event_kind='vendor_rejected' AND p_response_reason IS NULL)
  OR (p_proposed_start IS NOT NULL AND p_proposed_end IS NOT NULL AND p_proposed_end<p_proposed_start)
  OR (p_confirmed_start IS NOT NULL AND p_confirmed_end IS NOT NULL AND p_confirmed_end<p_confirmed_start) THEN
  result := '{"status":"rejected_invalid"}';
 ELSIF p_event_kind='vendor_completion_submitted' AND NOT app.b013_dispatch_allowed(p_org,p_version) THEN
  result := '{"status":"rejected_conflict"}';
 -- B-095 addition (E3): no legacy proposal while B-095 is live for the organization.
 ELSIF p_event_kind='vendor_proposed' AND app.b095_legacy_proposal_closed(p_org) THEN
  result := '{"status":"rejected_disabled"}';
 ELSE
  INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,
   event_kind,proposed_start,proposed_end,confirmed_start,confirmed_end,response_reason,actor_id)
  VALUES(p_org,v.ticket_id,p_version,p_job,p_event_kind,p_proposed_start,p_proposed_end,
   p_confirmed_start,p_confirmed_end,p_response_reason,actor) RETURNING id INTO appointment_id;
  result := jsonb_build_object('status','recorded','version_id',p_version,'appointment_id',appointment_id);
 END IF;
 -- Recheck expiry after waiting for the version lock. The SHARE lock prevents
 -- concurrent revocation/reassignment until this transaction ends.
 IF j.expires_at<=clock_timestamp() THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 -- Appointment events never write maintenance_tickets.status.
 RETURN app.b013_store_result(p_org,actor,p_request,v.ticket_id,'appointment',NULL,
  p_version,p_payload_sha256,input,result);
END $$;
REVOKE ALL ON FUNCTION app.b013_record_vendor_appointment(uuid,uuid,text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,timestamptz,text,bytea)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b013_record_vendor_appointment(uuid,uuid,text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,timestamptz,text,bytea)
 TO service_role;
-- CREATE OR REPLACE resets settings: restate 20261107151000_s3_b013_mutator_lock_timeout.sql:25-26 verbatim.
ALTER FUNCTION app.b013_record_vendor_appointment(uuid, uuid, text, uuid, uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, text, bytea)
 SET lock_timeout = '3s';

-- Replaced (E3): app.b013_record_appointment = 20261107120000_b028_repair_context_integrity.sql:281-330 byte for byte
-- plus the one marked ELSIF branch, decided after the ticket lock; ACL restated (:331-334).
CREATE OR REPLACE FUNCTION app.b013_record_appointment(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
 p_version uuid, p_vendor_job uuid, p_event_kind text,
 p_proposed_start timestamptz, p_proposed_end timestamptz,
 p_confirmed_start timestamptz, p_confirmed_end timestamptz, p_payload_sha256 bytea,
 p_response_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE a record; v app.b013_estimate_versions; input jsonb; result jsonb; appointment_id uuid;
BEGIN
 SELECT * INTO a FROM app.b028_repair_actor(p_org, p_live, p_env, p_session);
 IF a.member_role IS NULL OR a.member_role NOT IN ('admin', 'manager') THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
 END IF;
 -- Epoch values keep replay identity independent of the caller's TimeZone.
 input := jsonb_build_array(p_version, p_vendor_job, p_event_kind,
  extract(epoch FROM p_proposed_start), extract(epoch FROM p_proposed_end),
  extract(epoch FROM p_confirmed_start), extract(epoch FROM p_confirmed_end));
 -- Preserve old replay identity when no reason was supplied.
 IF p_response_reason IS NOT NULL THEN input := input || jsonb_build_array(p_response_reason); END IF;
 result := app.b013_replay(p_org, a.actor, p_request, 'appointment', p_payload_sha256, input);
 IF result IS NOT NULL THEN RETURN result; END IF;
 SELECT * INTO v FROM app.b013_estimate_versions WHERE org_id = p_org AND id = p_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
 IF NOT app.b013_approvals_enabled(p_org) OR NOT coalesce(app.vendor_dispatch_enabled(p_org), false) THEN
  RETURN app.b013_store_result(p_org, a.actor, p_request, v.ticket_id, 'appointment', NULL,
   p_version, p_payload_sha256, input, '{"status":"rejected_disabled"}');
 END IF;
 v := app.b013_lock_version(p_org, p_version);
 PERFORM 1 FROM public.repair_vendor_jobs
 WHERE id = p_vendor_job AND org_id = p_org AND ticket_id = v.ticket_id FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
 IF p_event_kind IS NULL OR p_event_kind NOT IN
  ('vendor_proposed', 'company_confirmed', 'vendor_rejected', 'vendor_completion_submitted')
  OR (p_response_reason IS NOT NULL AND length(btrim(p_response_reason)) NOT BETWEEN 1 AND 4000)
  OR (p_event_kind = 'vendor_rejected' AND p_response_reason IS NULL)
  OR (p_proposed_end IS NOT NULL AND p_proposed_start IS NOT NULL AND p_proposed_end < p_proposed_start)
  OR (p_confirmed_end IS NOT NULL AND p_confirmed_start IS NOT NULL AND p_confirmed_end < p_confirmed_start)
  OR (p_event_kind = 'company_confirmed' AND (p_confirmed_start IS NULL OR p_confirmed_end IS NULL)) THEN
  result := '{"status":"rejected_invalid"}';
 -- B-095 addition (E3): no legacy proposal while B-095 is live for the organization.
 ELSIF p_event_kind = 'vendor_proposed' AND app.b095_legacy_proposal_closed(p_org) THEN
  result := '{"status":"rejected_disabled"}';
 ELSE
  INSERT INTO app.b013_repair_appointments(org_id, ticket_id, version_id, repair_vendor_job_id,
   event_kind, proposed_start, proposed_end, confirmed_start, confirmed_end, actor_id, response_reason)
  VALUES (p_org, v.ticket_id, p_version, p_vendor_job, p_event_kind,
   p_proposed_start, p_proposed_end, p_confirmed_start, p_confirmed_end, a.actor, p_response_reason) RETURNING id INTO appointment_id;
  result := jsonb_build_object('status', 'recorded', 'version_id', p_version, 'appointment_id', appointment_id);
 END IF;
 -- Appointment events never write maintenance_tickets.status.
 PERFORM app.b028_repair_actor(p_org, p_live, p_env, p_session);
 RETURN app.b013_store_result(p_org, a.actor, p_request, v.ticket_id, 'appointment', NULL,
  p_version, p_payload_sha256, input, result);
END $$;
REVOKE ALL ON FUNCTION app.b013_record_appointment(uuid, uuid, text, uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, bytea, text)
 FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b013_record_appointment(uuid, uuid, text, uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, bytea, text)
 TO service_role;
-- CREATE OR REPLACE resets settings: restate 20261107151000_s3_b013_mutator_lock_timeout.sql:23-24 verbatim.
ALTER FUNCTION app.b013_record_appointment(uuid, uuid, text, uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, bytea, text)
 SET lock_timeout = '3s';
COMMIT;

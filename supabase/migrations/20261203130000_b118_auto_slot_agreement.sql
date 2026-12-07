-- B118 TEN-56-AC8 / VEN-27-AC5, approved R8 + R13. DRAFT, not applied.
-- One distinct append-only slot agreement per proposal; never claim the tenant
-- clicked 可以. Existing phone agreements, out-of-slot answer, and change
-- requests keep their exact paths. B095/tenant_visit gates remain OFF.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $b118_preflight$
BEGIN
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b095_record(uuid,uuid,uuid,uuid,uuid,text,timestamptz,text,text,uuid,uuid,uuid,uuid,jsonb)'::regprocedure) IS DISTINCT FROM '2452267502a0df0dbbaaadb242e23b266059e225e2a125cb299db91b743c4cfe' THEN
  RAISE EXCEPTION 'B118 preimage changed: b095_record(uuid,uuid,uuid,uuid,uuid,text,timestamptz,text,text,uuid,uuid,uuid,uuid,jsonb)' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b088_time_state(uuid,uuid)'::regprocedure) IS DISTINCT FROM 'c60ff03dedb632f20b4bca9e6adca5dcd017acd06ea3c45c92c650c7e3d1d81c' THEN
  RAISE EXCEPTION 'B118 preimage changed: b088_time_state(uuid,uuid)' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b095_vendor_visit(text,boolean)'::regprocedure) IS DISTINCT FROM '143741fe056ff7241d068cad00d9371613eac228f5c300fa787859a3c2d4854b' THEN
  RAISE EXCEPTION 'B118 preimage changed: b095_vendor_visit' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)'::regprocedure) IS DISTINCT FROM '07a8dc893a4a09726da3de854cf47c0faf0675bb3300d189b1ca343f85458449' THEN
  RAISE EXCEPTION 'B118 preimage changed: b095_staff_visit' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])'::regprocedure) IS DISTINCT FROM 'e88e839a98a18c78b3afdc5efe3cb716fd9ec99532a37c671a959250c22871e4' THEN
  RAISE EXCEPTION 'B118 preimage changed: b088_tenant_visits' USING ERRCODE='23514'; END IF;
END $b118_preflight$;

CREATE TABLE app.b118_slot_agreements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,ticket_id uuid NOT NULL,version_id uuid NOT NULL,
 appointment_id uuid NOT NULL UNIQUE,
 vendor_job_id uuid NOT NULL REFERENCES public.repair_vendor_jobs(id) ON DELETE RESTRICT,
 agreed_start timestamptz NOT NULL,slot_kind text NOT NULL CHECK(slot_kind IN ('weekday_day','weekday_evening','weekend')),
 request_id uuid NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(org_id,request_id),
 FOREIGN KEY(org_id,ticket_id,version_id,appointment_id)
  REFERENCES app.b013_repair_appointments(org_id,ticket_id,version_id,id) ON DELETE RESTRICT
);
ALTER TABLE app.b118_slot_agreements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b118_slot_agreements FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b118_immutable_row BEFORE UPDATE OR DELETE ON app.b118_slot_agreements
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b118_immutable_truncate BEFORE TRUNCATE ON app.b118_slot_agreements
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();

-- Called only inside the existing B095 locked write. The selected time uses
-- the property's timezone and the latest tenant slot preference. The approved
-- seven-day chooser bounds automatic agreement; outside it remains a proposal.
-- No new rule for manual/phone proposals. Half-open intervals avoid double
-- classifying 18:00 as weekday daytime and evening.
CREATE FUNCTION app.b118_slot_match(p_org uuid,p_ticket uuid,p_start timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE zone text; choice text; slots text[]; local_start timestamp; today date; dow int; local_time time;
BEGIN
 IF p_start IS NULL OR NOT isfinite(p_start) THEN RETURN NULL; END IF;
 SELECT z.name INTO zone FROM public.maintenance_tickets t
  JOIN public.properties pr ON pr.org_id=t.org_id AND pr.id=t.property_id
  JOIN pg_catalog.pg_timezone_names z ON z.name=pr.timezone WHERE t.org_id=p_org AND t.id=p_ticket;
 IF zone IS NULL THEN RETURN NULL; END IF;
 SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1;
 IF choice IS DISTINCT FROM 'home' THEN RETURN NULL; END IF;
 slots:=app.b088_current_slots(p_org,p_ticket);
 local_start:=p_start AT TIME ZONE zone;
 today:=(clock_timestamp() AT TIME ZONE zone)::date;
 IF local_start::date<today OR local_start::date>today+6 OR p_start<=clock_timestamp() THEN RETURN NULL; END IF;
 dow:=extract(isodow FROM local_start)::int; local_time:=local_start::time;
 IF dow IN (6,7) AND 'weekend'=ANY(slots) AND local_time>=time '09:00' AND local_time<time '21:00' THEN RETURN 'weekend'; END IF;
 IF dow BETWEEN 1 AND 5 AND 'weekday_day'=ANY(slots) AND local_time>=time '09:00' AND local_time<time '18:00' THEN RETURN 'weekday_day'; END IF;
 IF dow BETWEEN 1 AND 5 AND 'weekday_evening'=ANY(slots) AND local_time>=time '18:00' AND local_time<time '21:00' THEN RETURN 'weekday_evening'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b118_slot_match(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b095_record(p_org uuid,p_ticket uuid,p_version uuid,p_job uuid,p_b013_actor uuid,p_kind text,
 p_start timestamptz,p_reason text,p_actor_kind text,p_actor_id uuid,p_actor_user uuid,p_actor_contact uuid,
 p_request uuid,p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE appointment uuid; answer jsonb; matched_slot text;
BEGIN
 INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,
  proposed_end,actor_id,response_reason)
 VALUES (p_org,p_ticket,p_version,p_job,'vendor_proposed',p_start,NULL,p_b013_actor,
  CASE WHEN p_kind='propose' THEN p_reason END) RETURNING id INTO appointment;
 -- Ticket and current visit/estimate/job are already pinned by B095. The
 -- auto basis is a separate record, never a fabricated tenant response.
 IF p_kind='propose' THEN
  matched_slot:=app.b118_slot_match(p_org,p_ticket,p_start);
  IF matched_slot IS NOT NULL THEN
   INSERT INTO app.b118_slot_agreements(org_id,ticket_id,version_id,appointment_id,vendor_job_id,agreed_start,slot_kind,request_id)
   VALUES(p_org,p_ticket,p_version,appointment,p_job,p_start,matched_slot,p_request);
  END IF;
 END IF;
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
 -- B118: the separately recorded slot basis agrees P, but a later tenant
 -- request to change time still wins. No tenant actor or accepted answer minted.
 IF state='question' AND EXISTS(SELECT 1 FROM app.b118_slot_agreements a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.appointment_id=p.id AND a.agreed_start=p.proposed_start) THEN
  state:='agreed'; END IF;
END $$;


CREATE OR REPLACE FUNCTION app.b095_vendor_visit(p_token_hash text,p_env_v2 boolean) RETURNS jsonb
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
  'blocker',blocker,
  'proposalReason',CASE WHEN st.state='question' THEN (SELECT a.response_reason FROM app.b013_repair_appointments a
    WHERE a.org_id=j.org_id AND a.ticket_id=j.ticket_id AND a.version_id=st.version_id AND a.id=st.appointment_id
     AND EXISTS(SELECT 1 FROM app.b095_requests rq WHERE rq.org_id=a.org_id AND rq.ticket_id=a.ticket_id
      AND rq.version_id=a.version_id AND rq.appointment_id=a.id AND rq.kind='propose' AND rq.actor_kind='vendor')) END,
  'priorStart',CASE WHEN st.state='waiting' THEN st.start_at END,
  'autoSlot',CASE WHEN st.state='agreed' THEN (SELECT a.slot_kind FROM app.b118_slot_agreements a
    WHERE a.org_id=j.org_id AND a.ticket_id=j.ticket_id AND a.version_id=st.version_id AND a.appointment_id=st.appointment_id) END);
END $$;

CREATE OR REPLACE FUNCTION app.b095_staff_visit(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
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
  'blocker',app.b095_blocker(p_org,p_ticket,t.status::text,head),
  'proposalReason',CASE WHEN st.state IN ('question','waiting') THEN (SELECT a.response_reason FROM app.b013_repair_appointments a
    WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=st.version_id AND a.id=st.appointment_id
     AND EXISTS(SELECT 1 FROM app.b095_requests rq WHERE rq.org_id=a.org_id AND rq.ticket_id=a.ticket_id
      AND rq.version_id=a.version_id AND rq.appointment_id=a.id AND rq.kind='propose' AND rq.actor_kind='vendor')) END,
  'priorStart',CASE WHEN st.state='waiting' THEN st.start_at END,
  'autoSlot',CASE WHEN st.state='agreed' THEN (SELECT a.slot_kind FROM app.b118_slot_agreements a
    WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=st.version_id AND a.appointment_id=st.appointment_id) END);
END $$;

CREATE OR REPLACE FUNCTION app.b088_tenant_visits(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_lease uuid,p_tickets uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_tickets IS NULL OR cardinality(p_tickets)>20 THEN RAISE EXCEPTION 'invalid tickets' USING ERRCODE='22023'; END IF;
 PERFORM app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'ticket_id',t.id,
   'choice',v.choice,
   'slots',to_jsonb(v.slots),
   'chosen_at',v.occurred_at,
   'current_slots',to_jsonb(app.b088_current_slots(p_org,t.id)),
   'state',s.state,
   'appointment_id',CASE WHEN s.state IN ('question','agreed') THEN s.appointment_id END,
   'start',CASE WHEN s.state IN ('question','informed','agreed') THEN s.start_at END,
   'end',CASE WHEN s.state IN ('question','informed','agreed') THEN s.end_at END,
   'timezone',pr.timezone,
   'proposal_reason',CASE WHEN s.state='question' THEN (SELECT a.response_reason FROM app.b013_repair_appointments a
    WHERE a.org_id=t.org_id AND a.ticket_id=t.id AND a.version_id=s.version_id AND a.id=s.appointment_id
     AND EXISTS(SELECT 1 FROM app.b095_requests rq WHERE rq.org_id=a.org_id AND rq.ticket_id=a.ticket_id
      AND rq.version_id=a.version_id AND rq.appointment_id=a.id AND rq.kind='propose' AND rq.actor_kind='vendor')) END,
   'phone_agreed',s.state='agreed' AND EXISTS(SELECT 1 FROM app.b095_time_agreements a
    WHERE a.org_id=t.org_id AND a.ticket_id=t.id AND a.version_id=s.version_id AND a.appointment_id=s.appointment_id),
   'auto_slot',CASE WHEN s.state='agreed' THEN (SELECT a.slot_kind FROM app.b118_slot_agreements a
    WHERE a.org_id=t.org_id AND a.ticket_id=t.id AND a.version_id=s.version_id AND a.appointment_id=s.appointment_id) END) ORDER BY t.id),'[]'::jsonb) INTO result
 FROM public.maintenance_tickets t
 JOIN public.properties pr ON pr.org_id=t.org_id AND pr.id=t.property_id
 LEFT JOIN LATERAL (SELECT e.choice,e.slots,e.occurred_at FROM app.b088_visit_events e
   WHERE e.org_id=t.org_id AND e.ticket_id=t.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) v ON true
 CROSS JOIN LATERAL app.b088_time_state(t.org_id,t.id) s
 WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.id=ANY(p_tickets);
 RETURN result;
END $$;

COMMIT;

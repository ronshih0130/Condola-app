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

COMMIT;

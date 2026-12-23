-- PLT-77-AC11: app.b088_time_state stops every proposal and agreement made before a cancelled join, also a time
-- without an estimate version. It starts from the body of 20261231235320_visit_time_no_estimate.sql and changes only
-- the lines about the cancelled join. Same signature, owner, grants and settings. Without a visit row of the reason
-- 'join_cancelled' (20261231235404) every answer is the same.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.b088_time_state(uuid,uuid)'::regprocedure)
    IS DISTINCT FROM '0381d9bd0a366553e0418efb7465912b' THEN
    RAISE EXCEPTION 'PLT-77 preflight: app.b088_time_state changed' USING ERRCODE = '23514';
  END IF;
END $preflight$;

CREATE OR REPLACE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer text; reopen_at timestamptz; current_job uuid; cut timestamptz;
BEGIN
 state:='none';
 v:=app.b104_current_repair_version(p_org,p_ticket);
 -- A new visit turn starts at the latest B097 reopen. It is ticket-scoped
 -- so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT max(c.reopened_at) INTO reopen_at FROM app.b097_completions c
  WHERE c.org_id=p_org AND c.ticket_id=p_ticket;
 -- A time without an estimate counts only for the vendor job that offered it: no version tells two vendors apart.
 IF reopen_at IS NOT NULL OR v IS NULL THEN
  SELECT j.id INTO current_job FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=p_ticket AND j.active AND j.revoked_at IS NULL
    AND j.vendor_contact_id=t.assigned_vendor_contact_id;
 END IF;
 SELECT a.* INTO p FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id IS NOT DISTINCT FROM v AND a.event_kind='vendor_proposed'
   AND (reopen_at IS NULL OR a.occurred_at>reopen_at)
   AND ((reopen_at IS NULL AND v IS NOT NULL) OR a.repair_vendor_job_id=current_job)
  ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id IS NOT DISTINCT FROM v AND (a.occurred_at,a.id)>(p.occurred_at,p.id)
   AND ((reopen_at IS NULL AND v IS NOT NULL) OR a.repair_vendor_job_id=current_job)
   AND (a.event_kind='vendor_rejected' OR (a.event_kind='company_confirmed'
    AND (a.confirmed_start IS DISTINCT FROM p.proposed_start OR a.confirmed_end IS DISTINCT FROM p.proposed_end))))
 THEN RETURN; END IF;
 SELECT max(e.occurred_at) INTO withdrawn FROM app.b088_visit_events e
  WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason='authorisation_withdrawn';
 IF withdrawn IS NOT NULL AND withdrawn>=p.occurred_at THEN RETURN; END IF;
 -- PLT-77-AC11: a cancelled join ends every time and permission given before it. A visit that is already
 -- over stays the visit it was, read with the choice of that day, but no longer as a permission to enter.
 SELECT max(e.occurred_at) INTO cut FROM app.b088_visit_events e
  WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason='join_cancelled' AND e.occurred_at>=p.occurred_at;
 IF cut IS NOT NULL AND coalesce(p.proposed_end,p.proposed_start)>cut THEN RETURN; END IF;
 SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
   AND (cut IS NULL OR e.occurred_at<cut)
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 appointment_id:=p.id; version_id:=v; start_at:=p.proposed_start; end_at:=p.proposed_end;
 IF choice='authorised_entry' THEN state:=CASE WHEN cut IS NULL THEN 'informed' ELSE 'agreed' END; RETURN; END IF;
 SELECT r.response INTO answer FROM app.b088_time_responses r
  WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=p.id
   AND (reopen_at IS NULL OR r.occurred_at>reopen_at) ORDER BY r.occurred_at DESC, r.id DESC LIMIT 1;
 state:=CASE answer WHEN 'accepted' THEN 'agreed' WHEN 'change_requested' THEN 'waiting' ELSE 'question' END;
 -- B-095 addition (E2): a phone agreement on P reads as agreed until the tenant's own 「換個時間」.
 IF state='question' AND EXISTS (SELECT 1 FROM app.b095_time_agreements g
  WHERE g.org_id=p_org AND g.ticket_id=p_ticket AND g.appointment_id=p.id
   AND (reopen_at IS NULL OR g.recorded_at>reopen_at)) THEN state:='agreed'; END IF;
 -- B118: the separately recorded slot basis agrees P, but a later tenant
 -- request to change time still wins. No tenant actor or accepted answer minted.
 IF state='question' AND EXISTS(SELECT 1 FROM app.b118_slot_agreements a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id IS NOT DISTINCT FROM v AND a.appointment_id=p.id AND a.agreed_start=p.proposed_start
   AND (reopen_at IS NULL OR a.recorded_at>reopen_at)) THEN
  state:='agreed'; END IF;
 IF cut IS NOT NULL AND state<>'agreed' THEN
  state:='none'; appointment_id:=NULL; version_id:=NULL; start_at:=NULL; end_at:=NULL; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;

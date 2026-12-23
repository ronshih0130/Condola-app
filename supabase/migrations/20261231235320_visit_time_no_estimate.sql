-- VEN-27 / TEN-56-AC3 / MGT-146: agree a visit time without an estimate when the company does not use estimates.
-- * A visit time, its answer, its phone or slot agreement and its request may have no estimate version. No estimate
--   is made up. Existing rows are not changed; every row with a version keeps its version-bound foreign key.
-- * A missing estimate stops a time only where app.b026_estimates_enabled is true. An estimate that exists and is not
--   approved still stops it, and an estimate made after the time was agreed means the time must be agreed again.
-- * A time without a version counts only for the vendor job that offered it (app.b088_time_state).
-- Replaced functions and where each was last defined (MD5 checked; owner, grants and settings stay):
--   app.b095_blocker, app.b095_vendor_write, app.b095_staff_record_phone: 20261123120000_b095_ven_visit.sql
--   app.b088_time_state: 20261231090000_rm_reopen.sql
--   app.b095_vendor_visit, app.b095_staff_visit, app.b088_tenant_visits: 20261203130000_b118_auto_slot_agreement.sql
--   app.b120_recipient_current: 20261231202000_b120_visit_handoff.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b095_blocker(uuid,uuid,text,uuid)'::regprocedure)
   IS DISTINCT FROM '07311acbb7b97ddf30254d81989d9237' THEN RAISE EXCEPTION 'visit time: b095_blocker changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_time_state(uuid,uuid)'::regprocedure)
   IS DISTINCT FROM '9f1bf2e6c6fa8d9b7d100a1672f23e6e' THEN RAISE EXCEPTION 'visit time: b088_time_state changed' USING ERRCODE='23514'; END IF;
END $preflight$;

-- Only an offered time may lack a version. The version-bound foreign keys are not checked when the version is NULL,
-- so each child row also points at an appointment of the same company and repair without it.
ALTER TABLE app.b013_repair_appointments
 ALTER COLUMN version_id DROP NOT NULL,
 ADD CONSTRAINT b013_appointment_version_required CHECK (version_id IS NOT NULL OR event_kind='vendor_proposed'),
 ADD CONSTRAINT b013_appointment_ticket_unique UNIQUE (org_id,ticket_id,id);
ALTER TABLE app.b088_time_responses
 ALTER COLUMN version_id DROP NOT NULL,
 ADD CONSTRAINT b088_time_responses_appointment_fkey FOREIGN KEY (org_id,ticket_id,appointment_id)
  REFERENCES app.b013_repair_appointments(org_id,ticket_id,id) ON DELETE RESTRICT;
ALTER TABLE app.b095_requests
 ALTER COLUMN version_id DROP NOT NULL,
 ADD CONSTRAINT b095_requests_appointment_fkey FOREIGN KEY (org_id,ticket_id,appointment_id)
  REFERENCES app.b013_repair_appointments(org_id,ticket_id,id) ON DELETE RESTRICT;
ALTER TABLE app.b095_time_agreements
 ALTER COLUMN version_id DROP NOT NULL,
 ADD CONSTRAINT b095_time_agreements_appointment_fkey FOREIGN KEY (org_id,ticket_id,appointment_id)
  REFERENCES app.b013_repair_appointments(org_id,ticket_id,id) ON DELETE RESTRICT;
ALTER TABLE app.b118_slot_agreements
 ALTER COLUMN version_id DROP NOT NULL,
 ADD CONSTRAINT b118_slot_agreements_appointment_fkey FOREIGN KEY (org_id,ticket_id,appointment_id)
  REFERENCES app.b013_repair_appointments(org_id,ticket_id,id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer text; reopen_at timestamptz; current_job uuid;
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
 SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 appointment_id:=p.id; version_id:=v; start_at:=p.proposed_start; end_at:=p.proposed_end;
 IF choice='authorised_entry' THEN state:='informed'; RETURN; END IF;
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
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b095_blocker(p_org uuid,p_ticket uuid,p_status text,p_head uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current_choice text;
BEGIN
 IF p_status IS NULL OR p_status NOT IN ('open','triaged','assigned','in_progress','on_hold') THEN RETURN 'closed'; END IF;
 IF p_head IS NULL THEN
  -- No estimate stops a time only where the company uses estimates. A time already offered or agreed without one
  -- by the current vendor can still be moved after the company switches estimates on.
  IF app.b026_estimates_enabled(p_org) AND NOT EXISTS (SELECT 1 FROM app.b088_time_state(p_org,p_ticket) s
   WHERE s.appointment_id IS NOT NULL) THEN RETURN 'no_version'; END IF;
 ELSIF NOT coalesce(app.b013_dispatch_allowed(p_org,p_head),false) THEN RETURN 'work_not_allowed';
 END IF;
 SELECT e.choice INTO current_choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 IF current_choice IS NULL THEN RETURN 'no_choice'; END IF;
 IF current_choice<>'home' THEN RETURN 'authorised_entry'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b095_blocker(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Both writers also hold the estimate and approval switches, so a change waits for the write; a missing one of these
-- two rows means OFF and refuses nothing. The readers and the vendor's time-confirmed notice compare versions
-- NULL-safely.
DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b095_vendor_write(text,boolean,uuid,text,timestamptz,text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'d892e2a8e8bd0f1bd8e02982dc9b4b87' THEN RAISE EXCEPTION 'visit time: b095_vendor_write changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$SELECT count(*) INTO locked_switches FROM (SELECT 1 FROM public.platform_settings f
  WHERE f.key IN ('tenant_visit','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;$q$,
   $q$SELECT count(*) FILTER (WHERE x.key NOT IN ('repair_approvals','vendor_estimates')) INTO locked_switches
  FROM (SELECT f.key FROM public.platform_settings f WHERE f.key IN
   ('repair_approvals','tenant_visit','vendor_estimates','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;$q$);
 IF md5(amended)<>'b3d323e28eb05d727e4fb21a6726937b' THEN RAISE EXCEPTION 'visit time: b095_vendor_write patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'a2bcd9f117b755b25728d586fa144631' THEN RAISE EXCEPTION 'visit time: b095_staff_record_phone changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$SELECT count(*) INTO locked_switches FROM (SELECT 1 FROM public.platform_settings f
  WHERE f.key IN ('tenant_visit','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;$q$,
   $q$SELECT count(*) FILTER (WHERE x.key NOT IN ('repair_approvals','vendor_estimates')) INTO locked_switches
  FROM (SELECT f.key FROM public.platform_settings f WHERE f.key IN
   ('repair_approvals','tenant_visit','vendor_estimates','vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;$q$);
 IF md5(amended)<>'e7254000af3acf3ff9452ed062243039' THEN RAISE EXCEPTION 'visit time: b095_staff_record_phone patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_vendor_visit(text,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'17464fab7f52e2c555d4e6d8e1de1300' THEN RAISE EXCEPTION 'visit time: b095_vendor_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$a.version_id=st.version_id$q$,
   $q$a.version_id IS NOT DISTINCT FROM st.version_id$q$),$q$rq.version_id=a.version_id$q$,
   $q$rq.version_id IS NOT DISTINCT FROM a.version_id$q$);
 IF md5(amended)<>'7540c8d9891b702e3c7c8987da6a6515' THEN RAISE EXCEPTION 'visit time: b095_vendor_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'1154d946ea6de3a99f0fd07ea3e9b31d' THEN RAISE EXCEPTION 'visit time: b095_staff_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$a.version_id=st.version_id$q$,
   $q$a.version_id IS NOT DISTINCT FROM st.version_id$q$),$q$rq.version_id=a.version_id$q$,
   $q$rq.version_id IS NOT DISTINCT FROM a.version_id$q$);
 IF md5(amended)<>'3ec44d7ff2df302dc3a572f0406d0a5d' THEN RAISE EXCEPTION 'visit time: b095_staff_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'c23d7f2b2f811f9c47395d4e7759bb75' THEN RAISE EXCEPTION 'visit time: b088_tenant_visits changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$a.version_id=s.version_id$q$,
   $q$a.version_id IS NOT DISTINCT FROM s.version_id$q$),$q$rq.version_id=a.version_id$q$,
   $q$rq.version_id IS NOT DISTINCT FROM a.version_id$q$);
 IF md5(amended)<>'21a676b4384e4a3a60fa7cb8d215e12b' THEN RAISE EXCEPTION 'visit time: b088_tenant_visits patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7733b2904ee9fcfaf5d58b3ab120fa4e' THEN RAISE EXCEPTION 'visit time: b120_recipient_current changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$JOIN app.b013_estimate_heads h ON h.org_id=a.org_id AND h.ticket_id=a.ticket_id AND h.current_version_id=a.version_id
    WHERE tr.org_id=p_org$q$,
   $q$LEFT JOIN app.b013_estimate_heads h ON h.org_id=a.org_id AND h.ticket_id=a.ticket_id
    WHERE h.current_version_id IS NOT DISTINCT FROM a.version_id AND tr.org_id=p_org$q$);
 IF md5(amended)<>'479db07c28f863238f2e8e48228f1948' THEN RAISE EXCEPTION 'visit time: b120_recipient_current patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

COMMIT;

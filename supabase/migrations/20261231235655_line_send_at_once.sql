-- PLT-55 / G4: LINE messages somebody is waiting for are sent right after the save: a payment result (tenant), the
-- question about a visit time (tenant), a new job (vendor) and a confirmed visit time (vendor, tenant). The daily run
-- keeps the rest.
-- Nothing here sends. All send switches stay as they are.
-- A message whose reason is gone is closed as 'not_needed' instead of waiting for good.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_repair_fresh(app.b120_handoff_events)'::regprocedure)
   IS DISTINCT FROM '15652697f15d2909eba7bcd778286176' THEN
  RAISE EXCEPTION 'send at once: b120_repair_fresh changed' USING ERRCODE='23514'; END IF;
 IF to_regprocedure('app.b120_line_authorized(uuid,uuid,uuid,boolean)') IS NULL THEN
  RAISE EXCEPTION 'send at once: the pending drain is missing' USING ERRCODE='23514'; END IF;
END $preflight$;

-- Two new messages for the tenant and two new sources: a time agreed by phone, and a time inside the offered hours.
CREATE TEMP TABLE send_at_once_expected (
 kind text CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','payment_rejected','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','vendor_case_reopened','visit_proposed')),
 source_table text CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions','b097_completions','b013_repair_appointments'))
) ON COMMIT DROP;
DO $constraints$
DECLARE check_name text;
BEGIN
 FOREACH check_name IN ARRAY ARRAY['b120_handoff_events_kind_check','b120_handoff_events_source_table_check'] LOOP
  IF (SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
      WHERE conrelid='app.b120_handoff_events'::regclass AND conname=check_name AND convalidated)
   IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
      WHERE conrelid='pg_temp.send_at_once_expected'::regclass AND conname=check_name) THEN
   RAISE EXCEPTION 'send at once: % changed',check_name USING ERRCODE='23514'; END IF;
 END LOOP;
END $constraints$;
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','payment_rejected','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','vendor_case_reopened','visit_proposed',
 'visit_agreed','visit_agreed_in_slots'));
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_source_table_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions','b097_completions','b013_repair_appointments',
 'b095_time_agreements','b118_slot_agreements'));

-- What a "visit time confirmed" message is about: the tenant's answer in the app, staff's record of a phone call, or a
-- time the vendor picked inside the hours the tenant offered.
CREATE FUNCTION app.b120_agreed_time(p_org uuid,p_source uuid)
RETURNS TABLE(org_id uuid,id uuid,appointment_id uuid,response text,occurred_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT r.org_id,r.id,r.appointment_id,r.response,r.occurred_at FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.id=p_source
 UNION ALL
 SELECT g.org_id,g.id,g.appointment_id,'accepted',g.recorded_at FROM app.b095_time_agreements g
  WHERE g.org_id=p_org AND g.id=p_source AND g.actor_kind='staff'
 UNION ALL
 SELECT g.org_id,g.id,g.appointment_id,'accepted',g.recorded_at FROM app.b118_slot_agreements g WHERE g.org_id=p_org AND g.id=p_source
$$;
CREATE FUNCTION app.b120_visit_of(e app.b120_handoff_events) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN e.kind='visit_proposed' THEN e.source_id
  ELSE (SELECT g.appointment_id FROM app.b120_agreed_time(e.org_id,e.source_id) g) END
$$;

-- Facts only: is the reason for this message gone for good? Switches, consent and LINE links are no part of it, because
-- they can come back. A withdrawn sharing approval isn't either: approving again reuses the same message.
CREATE FUNCTION app.b120_not_needed(e app.b120_handoff_events) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a app.b013_repair_appointments; wanted text; st record;
BEGIN
 IF e.kind IN ('payment_confirmed','payment_rejected') THEN
  RETURN NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=e.org_id AND p.id=e.source_id
   AND p.status::text=CASE e.kind WHEN 'payment_confirmed' THEN 'confirmed' ELSE 'rejected' END);
 ELSIF e.kind='dispatch_assigned' THEN
  RETURN NOT EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
    JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=e.org_id AND j.id=e.source_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
    AND j.vendor_contact_id=t.assigned_vendor_contact_id AND t.status NOT IN ('closed','cancelled')
    AND NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.org_id=j.org_id AND d.vendor_job_id=j.id AND d.decision='declined'));
 ELSIF e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots','vendor_time_confirmed') THEN
  wanted:=CASE e.kind WHEN 'visit_proposed' THEN 'question' ELSE 'agreed' END;
  SELECT x.* INTO a FROM app.b013_repair_appointments x WHERE x.org_id=e.org_id AND x.id=app.b120_visit_of(e);
  -- The visit is over.
  IF coalesce(a.proposed_end,a.proposed_start)<=clock_timestamp() THEN RETURN true; END IF;
  IF a.id IS NULL OR NOT EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
    JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=e.org_id AND j.id=a.repair_vendor_job_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
    AND j.vendor_contact_id=t.assigned_vendor_contact_id AND t.status NOT IN ('closed','cancelled')) THEN RETURN true; END IF;
  SELECT * INTO st FROM app.b088_time_state(e.org_id,e.ticket_id);
  RETURN st.state IS DISTINCT FROM wanted OR st.appointment_id IS DISTINCT FROM a.id;
 END IF;
 RETURN false;
END $$;

-- Up to 25 waiting messages of one company. A message that was ever reserved for LINE is left alone: LINE may have it.
-- Lock 33 is the sender's own lock, so none of these is being sent while it is judged here.
CREATE FUNCTION app.b120_close_not_needed(p_org uuid,p_kinds text[],p_allowed jsonb,p_claims uuid[] DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record;
BEGIN
 FOR r IN SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d
   JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
   JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE d.org_id=p_org AND d.status='pending' AND e.kind=ANY(p_kinds) AND p_allowed->>e.kind=h.persona
   AND (p_claims IS NULL OR d.claim_id=ANY(p_claims))
   AND app.b120_category_allowed(p_org,h.persona,h.contact_id,h.preference_key)
   AND (d.notification_id IS NULL OR app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,p_allowed))
   AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=d.claim_id)
   AND NOT EXISTS(SELECT 1 FROM app.b033_push_fallbacks x WHERE x.claim_id=d.claim_id)
   AND app.b120_not_needed(e)
  ORDER BY e.admitted_at,d.claim_id LIMIT 25
 LOOP
  CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33));
  PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id AND d.status='pending' FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND;
  -- Judged again under both locks.
  UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='not_needed'
   FROM app.b120_handoff_recipients h JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
   WHERE d.org_id=p_org AND d.claim_id=r.claim_id AND d.status='pending' AND h.org_id=d.org_id AND h.id=d.recipient_id
    AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=d.claim_id)
    AND app.b120_not_needed(e);
 END LOOP;
END $$;

-- Without a clear yes from LINE, a person with an Email address gets one Email, as before (app.b033_push_expire).
-- These Emails are only written in Chinese (app.b120_context), so an address of somebody who reads English doesn't count.
CREATE FUNCTION app.b120_can_email(p_org uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.b028_delivery_enabled(p_org) AND EXISTS(SELECT 1 FROM public.contacts c
  WHERE c.org_id=p_org AND c.id=p_contact AND nullif(btrim(c.email::text),'') IS NOT NULL AND coalesce(c.locale,'zh-TW')='zh-TW')
$$;

-- For a person without one, only LINE is left. After the last try with the same key the message is recorded:
-- 'line_unknown' (LINE may have it; it is never sent again) or 'line_refused' (LINE said no).
CREATE FUNCTION app.b120_close_unanswered(p_org uuid,p_kinds text[],p_allowed jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record; v app.b033_push_reservations;
BEGIN
 FOR r IN SELECT d.claim_id FROM app.b120_handoff_deliveries d
   JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
   JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
   JOIN app.b033_push_reservations x ON x.org_id=d.org_id AND x.claim_id=d.claim_id
  WHERE d.org_id=p_org AND d.status='pending' AND e.kind=ANY(p_kinds) AND p_allowed->>e.kind=h.persona
   AND NOT app.b120_can_email(p_org,h.contact_id)
   AND (x.status IN ('released','expired')
    OR (x.status IN ('reserved','dispatching','unknown') AND least(x.notification_deadline,x.retry_until)<=clock_timestamp()))
  ORDER BY e.admitted_at,d.claim_id LIMIT 25
 LOOP
  CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33));
  PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id AND d.status='pending' FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND;
  SELECT x.* INTO v FROM app.b033_push_reservations x WHERE x.claim_id=r.claim_id FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND OR v.status='settled';
  IF v.status NOT IN ('released','expired') THEN
   CONTINUE WHEN least(v.notification_deadline,v.retry_until)>clock_timestamp();
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=clock_timestamp()
    WHERE claim_id=r.claim_id;
  END IF;
  UPDATE public.deliveries SET status='failed',
   error=CASE v.status WHEN 'released' THEN 'line_failed' ELSE 'line_unknown_possible_duplicate' END
   WHERE org_id=p_org AND b033_claim_id=r.claim_id AND channel='line' AND status='queued';
  UPDATE app.b120_handoff_deliveries SET status='withheld',reason=CASE v.status WHEN 'released' THEN 'line_refused' ELSE 'line_unknown' END
   WHERE org_id=p_org AND claim_id=r.claim_id AND status='pending';
 END LOOP;
END $$;

-- The last check before sending: a confirmed visit that is over isn't announced any more, nor an old payment result.
CREATE OR REPLACE FUNCTION app.b120_repair_fresh(e app.b120_handoff_events) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE freshness_window CONSTANT interval := interval '72 hours';
BEGIN
 RETURN CASE e.kind
 WHEN 'visit_proposed' THEN e.admitted_at>clock_timestamp()-freshness_window
  AND EXISTS(SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=e.org_id AND a.id=e.source_id AND a.proposed_start>clock_timestamp())
 WHEN 'dispatch_assigned' THEN EXISTS(SELECT 1 FROM public.repair_vendor_jobs j WHERE j.org_id=e.org_id AND j.id=e.source_id
   AND j.sharing_approved_at>clock_timestamp()-freshness_window)
 -- A payment result is a day old at most, so that switching LINE on or linking later never sends old ones. One hour
 -- more than a day: every message meets one daily run.
 WHEN 'payment_confirmed' THEN e.admitted_at>clock_timestamp()-interval '25 hours'
 WHEN 'payment_rejected' THEN e.admitted_at>clock_timestamp()-interval '25 hours'
 ELSE e.kind NOT IN ('visit_agreed','visit_agreed_in_slots','vendor_time_confirmed')
  OR (e.admitted_at>clock_timestamp()-freshness_window AND EXISTS(SELECT 1 FROM app.b013_repair_appointments a
   WHERE a.org_id=e.org_id AND a.id=app.b120_visit_of(e) AND coalesce(a.proposed_end,a.proposed_start)>clock_timestamp())) END;
END $$;

-- The bodies below stay as they are except for the named lines: the confirmed time is read through b120_agreed_time,
-- the emitter gets the new cases, the checks and the content know the tenant's two messages, and the two daily sweeps
-- also see messages that aren't needed any more.
DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'49bff4cb7db41f7bf5c67ce0706b290f' THEN RAISE EXCEPTION 'send at once: b120_emit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(body,$q$ ELSIF p_source='b119_vendor_acceptance_events' THEN$q$,
  $q$ ELSIF p_source='b095_time_agreements' THEN
  -- A time agreed by phone and recorded by staff. The vendor isn't told of a time the vendor recorded.
  SELECT g.ticket_id,g.actor_user_id,j.vendor_contact_id INTO s FROM app.b095_time_agreements g
  JOIN public.repair_vendor_jobs j ON j.org_id=g.org_id AND j.id=g.vendor_job_id
  WHERE g.org_id=p_org AND g.id=p_id AND g.actor_kind='staff';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='vendor_time_confirmed';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=s.actor_user_id;
 ELSIF p_source IN ('b118_slot_agreements','visit_agreed_by_phone') THEN
  -- The tenant's side: the vendor picked a time inside the hours the tenant offered, or staff recorded a phone call.
  -- A tenant who has just accepted in the app isn't told.
  IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
  SELECT mt.id AS ticket_id,mt.lease_id,mt.reported_by_contact_id,x.actor_id INTO s
  FROM (SELECT g.appointment_id,NULL::uuid AS actor_id FROM app.b118_slot_agreements g
    WHERE p_source='b118_slot_agreements' AND g.org_id=p_org AND g.id=p_id
   UNION ALL SELECT g.appointment_id,g.actor_user_id FROM app.b095_time_agreements g
    WHERE p_source='visit_agreed_by_phone' AND g.org_id=p_org AND g.id=p_id AND g.actor_kind='staff') x
  JOIN app.b013_repair_appointments a ON a.org_id=p_org AND a.id=x.appointment_id
  JOIN public.maintenance_tickets mt ON mt.org_id=a.org_id AND mt.id=a.ticket_id
  CROSS JOIN LATERAL app.b088_time_state(a.org_id,a.ticket_id) st
  WHERE st.state='agreed' AND st.appointment_id=a.id AND mt.lease_id IS NOT NULL AND mt.reported_by_contact_id IS NOT NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:=CASE p_source WHEN 'b118_slot_agreements' THEN 'visit_agreed_in_slots' ELSE 'visit_agreed' END;
  -- One phone record tells two people. Both messages keep it as their source.
  IF p_source='visit_agreed_by_phone' THEN p_source:='b095_time_agreements'; END IF;
  t:=s.ticket_id;l:=s.lease_id;contact:=s.reported_by_contact_id;persona:='tenant';actor:=s.actor_id;
 ELSIF p_source='b119_vendor_acceptance_events' THEN$q$),$q$(k='visit_proposed' OR EXISTS$q$,
  $q$(k IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') OR EXISTS$q$),$q$WHEN k IN ('payment_confirmed','payment_rejected','vendor_time_confirmed',$q$,
  $q$WHEN k IN ('payment_confirmed','payment_rejected','visit_agreed','visit_agreed_in_slots','vendor_time_confirmed',$q$),$q$-- The existing tenant visit question remains the in-app surface.
 IF k<>'visit_proposed' THEN$q$,
  $q$-- For the tenant the repair page already shows the question and the agreed time.
 IF k NOT IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN$q$);
 IF md5(amended)<>'d9dded44512fe569683b0ef8f53e43dd' THEN RAISE EXCEPTION 'send at once: b120_emit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'a77a06814e29967b25a42cd5739f0282' THEN RAISE EXCEPTION 'send at once: b120_bell_emit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$);
 IF md5(amended)<>'49faac34c9d0713807667379e63d54e8' THEN RAISE EXCEPTION 'send at once: b120_bell_emit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_bell_content(uuid,uuid[],text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'dff1aeaa409c213af61a9fb051efdd97' THEN RAISE EXCEPTION 'send at once: b120_bell_content changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$'address',p.address_display)$q$,
  $q$'address',p.address_display,'property',p.name)$q$);
 IF md5(amended)<>'4115d7d8450358ec32e4f5893f494233' THEN RAISE EXCEPTION 'send at once: b120_bell_content patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'479db07c28f863238f2e8e48228f1948' THEN RAISE EXCEPTION 'send at once: b120_recipient_current changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$(e.kind<>'visit_proposed' AND NOT EXISTS$q$,
  $q$(e.kind NOT IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') AND NOT EXISTS$q$),$q$ELSIF e.kind='visit_proposed' THEN$q$,
  $q$ELSIF e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN$q$),$q$AND a.id=e.source_id AND st.state='question' AND st.appointment_id=a.id$q$,
  $q$AND a.id=app.b120_visit_of(e) AND st.appointment_id=a.id
     AND st.state=CASE e.kind WHEN 'visit_proposed' THEN 'question' ELSE 'agreed' END$q$);
 IF md5(amended)<>'00e94298a8468e0f751d0784fdeb955b' THEN RAISE EXCEPTION 'send at once: b120_recipient_current patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_deliverable(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'24863251984f741c6a43f718cf050044' THEN RAISE EXCEPTION 'send at once: b120_deliverable changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$OR e.kind IN ('visit_proposed','dispatch_assigned'$q$,
  $q$OR e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots','dispatch_assigned'$q$),$q$ ELSIF e.kind='handover_published' THEN$q$,
  $q$ ELSIF e.kind IN ('visit_agreed','visit_agreed_in_slots') THEN
  SELECT ARRAY[to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
   to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),p.name] INTO required
  FROM app.b013_repair_appointments a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE a.org_id=p_org AND a.id=app.b120_visit_of(e);
 ELSIF e.kind='handover_published' THEN$q$),$q$'vendor_acceptance_recorded','visit_proposed') AND NOT$q$,
  $q$'vendor_acceptance_recorded','visit_proposed','visit_agreed','visit_agreed_in_slots') AND NOT$q$);
 IF md5(amended)<>'66e70b7b26b041e585a10d35556742bb' THEN RAISE EXCEPTION 'send at once: b120_deliverable patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_context(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'1aeff3eb5b941aec9fd2d3f34077b832' THEN RAISE EXCEPTION 'send at once: b120_context changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$ ELSIF e.kind='handover_published' THEN$q$,
  $q$ ELSIF e.kind IN ('visit_agreed','visit_agreed_in_slots') THEN
  SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
   'time',to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),'property',p.name) INTO vars
  FROM app.b013_repair_appointments a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE a.org_id=p_org AND a.id=app.b120_visit_of(e);
  dest:='/t/repair?id='||e.ticket_id;
 ELSIF e.kind='handover_published' THEN$q$),$q$'vendor_acceptance_recorded','visit_proposed') OR$q$,
  $q$'vendor_acceptance_recorded','visit_proposed','visit_agreed','visit_agreed_in_slots') OR$q$);
 IF md5(amended)<>'04d9dc8b8be0b37d8cc98a342a252d54' THEN RAISE EXCEPTION 'send at once: b120_context patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.f14_b120_pending(uuid,boolean,integer)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'273511a2559a32d0dfdb0cbf5bd1af2e' THEN RAISE EXCEPTION 'send at once: f14_b120_pending changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$app.b120_repair_fresh(e) IS NOT TRUE AS stale$q$,
  $q$(app.b120_repair_fresh(e) IS NOT TRUE OR app.b120_not_needed(e)) AS stale$q$);
 IF md5(amended)<>'e9a7f892df2a83a43afa4b2720ca8171' THEN RAISE EXCEPTION 'send at once: f14_b120_pending patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_close_stale_repairs(uuid,text[],jsonb)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7e9cb0a2763a20800b3fa8192a4d5e64' THEN RAISE EXCEPTION 'send at once: b120_close_stale_repairs changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,$q$
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason=stale.reason,$q$,
  $q$
 SELECT app.b120_close_unanswered(p_org,p_kinds,p_allowed);
 SELECT app.b120_close_not_needed(p_org,p_kinds,p_allowed);
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason=stale.reason,$q$),$q$ELSE 'repair_handoff_stale' END AS reason$q$,
  $q$WHEN e.kind IN ('payment_confirmed','payment_rejected') THEN 'too_old' ELSE 'repair_handoff_stale' END AS reason$q$),$q$   AND app.b120_repair_fresh(e) IS NOT TRUE
$q$,
  $q$   AND app.b120_repair_fresh(e) IS NOT TRUE
   -- LINE may still have this one. It is closed when its key ends.
   AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations v WHERE v.claim_id=x.claim_id AND v.status IN ('reserved','dispatching','unknown'))
$q$);
 IF md5(amended)<>'202632a60226246a150bd853e82547dc' THEN RAISE EXCEPTION 'send at once: b120_close_stale_repairs patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.line_pending_items(uuid,timestamptz)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'c511e6d51c986a054d334a5ccc1b0250' THEN RAISE EXCEPTION 'send at once: line_pending_items changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$'payment_rejected','visit_proposed','handover_published')$q$,
  $q$'payment_rejected','visit_proposed','visit_agreed','visit_agreed_in_slots','handover_published')$q$),$q$         OR (e.reason='first_release_event_denied' AND$q$,
  $q$         OR (e.lane='handoff' AND e.st='withheld' AND e.reason='line_unknown' AND e.err='line_unknown_possible_duplicate' AND e.ds='failed' AND e.failed_evidence)
         OR (e.reason='first_release_event_denied' AND$q$);
 IF md5(amended)<>'e67c706b8befbc8cbe2e156a351cdea3' THEN RAISE EXCEPTION 'send at once: line_pending_items patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b033_push_reserve(uuid,uuid,uuid,uuid,integer)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'b0046a470b42b142462909465b32dc16' THEN RAISE EXCEPTION 'send at once: b033_push_reserve changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='22023'; END IF;
$q$,
  $q$ IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='22023'; END IF;
 -- LINE knows a message's key for 24 hours after the first request. Until then the daily run may ask again, for a person
 -- without an Email address. With one, the daily run sends the Email instead.
 -- How old a message may get before its first request is app.b120_repair_fresh.
 IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.notification_id=p_notification) THEN
  v_deadline:=now()+CASE WHEN app.b120_can_email(p_org,(SELECT n.recipient_contact_id FROM public.notifications n
   WHERE n.org_id=p_org AND n.id=p_notification)) THEN interval '5 minutes' ELSE interval '23 hours 59 minutes' END;
 END IF;
$q$);
 IF md5(amended)<>'3b7cb90b45e330009917ad47e43c313b' THEN RAISE EXCEPTION 'send at once: b033_push_reserve patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b033_push_expire(uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'fec3fdf992bd697c4ce2f91375d7c43a' THEN RAISE EXCEPTION 'send at once: b033_push_expire changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id) THEN
$q$,
  $q$  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id) THEN
   -- Sent right after the save, to a person without an Email address: app.b120_close_unanswered records these.
   IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
     JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
    WHERE d.org_id=p_org AND d.claim_id=r.claim_id AND e.kind IN ('payment_confirmed','payment_rejected','visit_proposed','visit_agreed',
     'visit_agreed_in_slots','dispatch_assigned','vendor_time_confirmed') AND NOT app.b120_can_email(p_org,h.contact_id)) THEN CONTINUE; END IF;
$q$);
 IF md5(amended)<>'6ca11451b7aca942a06c22915c957169' THEN RAISE EXCEPTION 'send at once: b033_push_expire patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.owner_payment_reminder_line_reserve(uuid,uuid,uuid,uuid,jsonb,integer)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'26a56ee7ddb4cb5f3e8392c65815bf6e' THEN RAISE EXCEPTION 'send at once: owner_payment_reminder_line_reserve changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$  PERFORM app.b033_quota_alert_once(v_channel,v_month);
  RETURN 'retry';$q$,
  $q$  -- The day's limit isn't the month's: only the month's is reported.
  IF EXISTS(SELECT 1 FROM public.line_push_usage u WHERE u.line_channel_id=v_channel AND u.period_month=v_month
   AND u.pushed_count+u.reserved_count>=p_limit) THEN PERFORM app.b033_quota_alert_once(v_channel,v_month); END IF;
  RETURN 'retry';$q$);
 IF md5(amended)<>'c4dceff493017a84b4645d555073f51f' THEN RAISE EXCEPTION 'send at once: owner_payment_reminder_line_reserve patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

-- The same time was already agreed with this vendor, and every message about it went out: everybody has it, and recording
-- it once more tells nobody again.
CREATE FUNCTION app.b120_time_known(p_org uuid,p_appointment uuid,p_kinds text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE n app.b013_repair_appointments; p app.b013_repair_appointments; answer text;
BEGIN
 SELECT * INTO n FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.id=p_appointment;
 SELECT * INTO p FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.ticket_id=n.ticket_id AND a.id<>n.id
  AND (a.occurred_at,a.id)<(n.occurred_at,n.id) ORDER BY a.occurred_at DESC,a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.event_kind<>'vendor_proposed' OR p.proposed_start IS DISTINCT FROM n.proposed_start
  OR p.repair_vendor_job_id IS DISTINCT FROM n.repair_vendor_job_id OR p.version_id IS DISTINCT FROM n.version_id
  OR EXISTS(SELECT 1 FROM app.b088_visit_events v WHERE v.org_id=p_org AND v.ticket_id=n.ticket_id
   AND v.reason IN ('authorisation_withdrawn','join_cancelled') AND v.occurred_at>=p.occurred_at)
  OR EXISTS(SELECT 1 FROM app.b097_completions c WHERE c.org_id=p_org AND c.ticket_id=n.ticket_id AND c.reopened_at>=p.occurred_at)
 THEN RETURN false; END IF;
 SELECT x.response INTO answer FROM app.b088_time_responses x WHERE x.org_id=p_org AND x.appointment_id=p.id
  ORDER BY x.occurred_at DESC,x.id DESC LIMIT 1;
 IF (answer='accepted' OR (answer IS NULL AND (
   EXISTS(SELECT 1 FROM app.b095_time_agreements g WHERE g.org_id=p_org AND g.appointment_id=p.id)
   OR EXISTS(SELECT 1 FROM app.b118_slot_agreements g WHERE g.org_id=p_org AND g.appointment_id=p.id)))) IS NOT TRUE THEN RETURN false; END IF;
 RETURN NOT EXISTS(SELECT 1 FROM app.b120_handoff_events e JOIN app.b120_handoff_recipients h ON h.org_id=e.org_id AND h.event_id=e.id
  JOIN app.b120_handoff_deliveries d ON d.org_id=h.org_id AND d.recipient_id=h.id
  WHERE e.org_id=p_org AND e.ticket_id=n.ticket_id AND e.kind=ANY(p_kinds) AND d.status NOT IN ('sent','email') AND app.b120_visit_of(e)=p.id);
END $$;

-- Written in the transaction that records the agreed time. A failure here never fails that record.
CREATE FUNCTION app.b120_time_agreed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_source text;
BEGIN
 FOREACH v_source IN ARRAY CASE TG_TABLE_NAME WHEN 'b118_slot_agreements' THEN ARRAY['b118_slot_agreements']
  ELSE ARRAY['b095_time_agreements','visit_agreed_by_phone'] END LOOP
  BEGIN
   CONTINUE WHEN app.b120_time_known(NEW.org_id,NEW.appointment_id,CASE v_source WHEN 'b095_time_agreements'
    THEN ARRAY['vendor_time_confirmed'] ELSE ARRAY['visit_agreed','visit_agreed_in_slots'] END);
   PERFORM app.b120_emit(NEW.org_id,v_source,NEW.id,current_setting('app.b120_env_v2',true)='true');
  EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_time_agreed_skip sqlstate=%',SQLSTATE;
  END;
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER b120_phone_time_agreed AFTER INSERT ON app.b095_time_agreements
FOR EACH ROW WHEN (NEW.actor_kind='staff') EXECUTE FUNCTION app.b120_time_agreed();
CREATE TRIGGER b120_slot_time_agreed AFTER INSERT ON app.b118_slot_agreements
FOR EACH ROW EXECUTE FUNCTION app.b120_time_agreed();

-- The waiting LINE messages of one thing that was just saved. Only messages nobody has tried yet: a second try is the
-- daily run's. The company comes from the message itself, never from the caller.
CREATE FUNCTION app.b120_line_of(p_source text,p_id uuid,p_env_v2 boolean,p_kinds text[],p_allowed jsonb)
RETURNS TABLE(org_id uuid,claim_id uuid,recipient_id uuid,kind text,persona text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
#variable_conflict use_column
DECLARE v_org uuid; v_claims uuid[]; v_sources uuid[]:=ARRAY[p_id]; v_tables text[];
BEGIN
 IF p_id IS NULL OR p_env_v2 IS NULL OR p_kinds IS NULL OR p_allowed IS NULL
  OR p_source IS NULL OR p_source NOT IN ('payment','vendor_job','visit') THEN RETURN; END IF;
 v_tables:=CASE p_source WHEN 'payment' THEN ARRAY['payments'] WHEN 'vendor_job' THEN ARRAY['repair_vendor_jobs']
  ELSE ARRAY['b013_repair_appointments','b088_time_responses','b095_time_agreements','b118_slot_agreements'] END;
 IF p_source='visit' THEN
  v_sources:=v_sources||ARRAY(SELECT r.id FROM app.b088_time_responses r WHERE r.appointment_id=p_id)
   ||ARRAY(SELECT g.id FROM app.b095_time_agreements g WHERE g.appointment_id=p_id)
   ||ARRAY(SELECT g.id FROM app.b118_slot_agreements g WHERE g.appointment_id=p_id);
 END IF;
 SELECT min(e.org_id::text)::uuid,array_agg(d.claim_id) INTO v_org,v_claims
  FROM app.b120_handoff_events e JOIN app.b120_handoff_recipients h ON h.org_id=e.org_id AND h.event_id=e.id
  JOIN app.b120_handoff_deliveries d ON d.org_id=h.org_id AND d.recipient_id=h.id
  WHERE e.source_table=ANY(v_tables) AND e.source_id=ANY(v_sources) AND e.kind=ANY(p_kinds) AND p_allowed->>e.kind=h.persona
   AND d.status='pending' AND d.notification_id IS NULL
  HAVING count(DISTINCT e.org_id)=1;
 IF v_org IS NULL OR app.b120_enabled(v_org,p_env_v2) IS NOT TRUE OR app.b033_push_enabled(v_org) IS NOT TRUE THEN RETURN; END IF;
 PERFORM app.b120_close_not_needed(v_org,p_kinds,p_allowed,v_claims);
 RETURN QUERY SELECT d.org_id,d.claim_id,d.recipient_id,e.kind,h.persona FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE d.org_id=v_org AND d.claim_id=ANY(v_claims) AND d.status='pending' AND app.b120_authorized(v_org,h.id,p_env_v2)
  ORDER BY e.admitted_at,d.claim_id LIMIT 25;
END $$;

-- PLT-55-AC16: the payment results or agreed visit times a tenant without an Email address didn't get by LINE ('refused')
-- or may not have got ('unclear'). 'refused' covers LINE's no as well as a tenant who is connected but can't be written
-- to: no friend, no answer yet about these messages, no address. Which one it is stays here. Nothing for somebody who
-- said no or while a switch is off. The caller names payments, or repairs for the visit times, of one company.
CREATE FUNCTION app.b120_staff_note(p_org uuid,p_env_v2 boolean,p_source text,p_ids uuid[])
RETURNS TABLE(about_id uuid,state text,tenant text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE r record; al public.line_account_links; x app.b033_push_reservations; v_channel uuid; v_flag text;
BEGIN
 IF p_source IS NULL OR p_source NOT IN ('payment','visit') OR p_ids IS NULL OR cardinality(p_ids)>50 THEN RETURN; END IF;
 v_flag:=CASE p_source WHEN 'payment' THEN 'line_rent_push' ELSE 'line_repair_push' END;
 IF app.b120_enabled(p_org,p_env_v2) IS NOT TRUE OR app.b033_push_enabled(p_org) IS NOT TRUE
  OR app.b033_portal_enabled(p_org,'tenant') IS NOT TRUE OR app.b120_flag(p_org,v_flag) IS NOT TRUE THEN RETURN; END IF;
 v_channel:=app.b033_selected_channel(p_org);
 FOR r IN
  SELECT CASE p_source WHEN 'payment' THEN e.source_id ELSE e.ticket_id END AS about,h.contact_id,c.display_name,d.claim_id,d.status,d.reason
  FROM app.b120_handoff_events e JOIN app.b120_handoff_recipients h ON h.org_id=e.org_id AND h.event_id=e.id
  JOIN app.b120_handoff_deliveries d ON d.org_id=h.org_id AND d.recipient_id=h.id
  JOIN public.contacts c ON c.org_id=h.org_id AND c.id=h.contact_id
  WHERE e.org_id=p_org AND h.persona='tenant' AND d.status IN ('pending','withheld','suppressed')
   AND CASE p_source
    -- Until the tenant reports again, 14 days at most.
    WHEN 'payment' THEN e.source_table='payments' AND e.source_id=ANY(p_ids) AND e.kind IN ('payment_confirmed','payment_rejected')
     AND e.admitted_at>clock_timestamp()-interval '14 days'
     AND NOT EXISTS(SELECT 1 FROM public.payments p JOIN public.payments n ON n.org_id=p.org_id AND n.lease_id=p.lease_id
       AND n.id<>p.id
       AND n.payer_contact_id=p.payer_contact_id AND n.source='tenant_portal' AND n.submitted_at>e.admitted_at
      WHERE p.org_id=p_org AND p.id=e.source_id)
    -- Until the visit begins. app.b120_recipient_current ends it when the time changes or is cancelled.
    ELSE e.ticket_id=ANY(p_ids) AND e.kind IN ('visit_agreed','visit_agreed_in_slots')
     AND EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.id=app.b120_visit_of(e)
      AND a.proposed_start>clock_timestamp()) END
   AND EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key='line_push' AND f.value->'allowed_contact_ids' @> to_jsonb(h.contact_id::text))
   AND app.b120_category_allowed(p_org,'tenant',h.contact_id,h.preference_key)
   AND NOT app.b120_can_email(p_org,h.contact_id)
   AND app.b120_recipient_current(p_org,h.id,p_env_v2,false)
  ORDER BY e.admitted_at,d.claim_id
 LOOP
  SELECT l.* INTO al FROM public.line_account_links l WHERE l.org_id=p_org AND l.contact_id=r.contact_id AND l.line_channel_id=v_channel
   AND l.status='linked' AND l.unlinked_at IS NULL AND (l.persona='tenant' OR l.persona IS NULL)
   ORDER BY (l.persona IS NULL),l.linked_at DESC,l.id LIMIT 1;
  -- Said no. Without a date of consent the question was never answered.
  CONTINUE WHEN al.notification_opt_in IS FALSE AND al.consented_at IS NOT NULL;
  SELECT v.* INTO x FROM app.b033_push_reservations v WHERE v.org_id=p_org AND v.claim_id=r.claim_id;
  state:=CASE
   WHEN r.status='withheld' AND r.reason='line_unknown' THEN 'unclear'
   WHEN r.status='withheld' AND r.reason='line_refused' THEN 'refused'
   WHEN x.claim_id IS NOT NULL THEN CASE
    WHEN r.status<>'pending' THEN NULL
    WHEN x.status='released' THEN 'refused'
    WHEN x.status IN ('unknown','expired') OR (x.status='dispatching' AND x.started_at<clock_timestamp()-interval '15 seconds') THEN 'unclear' END
   WHEN al.id IS NOT NULL AND (r.status='pending' OR r.reason IN ('too_old','repair_handoff_stale','b120_context_unavailable'))
    AND (al.is_friend IS NOT TRUE OR al.notification_opt_in IS NOT TRUE OR al.persona IS NULL
     OR NOT EXISTS(SELECT 1 FROM app.b137_recipient_get(p_org,v_channel,al.id,r.contact_id))) THEN 'refused' END;
  CONTINUE WHEN state IS NULL;
  about_id:=r.about; tenant:=r.display_name;
  RETURN NEXT;
 END LOOP;
END $$;

-- An optional limit for one day, next to the monthly one: platform_settings line_push {"daily_limit": N}. All LINE lanes
-- take their place in the month through this one row, so all of them count. No setting: no daily limit. A setting that
-- can't be read refuses everything.
ALTER TABLE public.line_push_usage ADD COLUMN usage_day date, ADD COLUMN day_count integer NOT NULL DEFAULT 0;
CREATE FUNCTION app.line_push_day_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE today date:=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date; day_limit jsonb;
BEGIN
 NEW.day_count:=CASE WHEN OLD.usage_day=today THEN OLD.day_count ELSE 0 END+1;
 NEW.usage_day:=today;
 SELECT f.value->'daily_limit' INTO day_limit FROM public.platform_settings f WHERE f.key='line_push';
 IF day_limit IS NULL THEN RETURN NEW; END IF;
 IF day_limit::text!~'^[0-9]{1,4}$' THEN RETURN NULL; END IF;
 IF NEW.day_count>day_limit::text::integer THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER line_push_day_limit BEFORE UPDATE ON public.line_push_usage
FOR EACH ROW WHEN (NEW.reserved_count>OLD.reserved_count) EXECUTE FUNCTION app.line_push_day_limit();

REVOKE ALL ON FUNCTION app.b120_agreed_time(uuid,uuid), app.b120_visit_of(app.b120_handoff_events), app.b120_not_needed(app.b120_handoff_events),
 app.b120_close_not_needed(uuid,text[],jsonb,uuid[]), app.b120_repair_fresh(app.b120_handoff_events), app.b120_time_agreed(),
 app.b120_close_unanswered(uuid,text[],jsonb), app.b120_can_email(uuid,uuid), app.b120_time_known(uuid,uuid,text[]), app.line_push_day_limit(), app.b120_line_of(text,uuid,boolean,text[],jsonb),
 app.b120_staff_note(uuid,boolean,text,uuid[])
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_line_of(text,uuid,boolean,text[],jsonb), app.b120_staff_note(uuid,boolean,text,uuid[]) TO service_role;
COMMIT;

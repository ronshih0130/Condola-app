-- After 20261231235620_one_visit_answer.sql (PLT-60-AC14f-4, MGT-205-AC8; CoS and Design, 2026-12-23):
-- * Nobody reads a visit time that was agreed after the day they left: on their own repair, on 首頁 and on the short card of
--   another tenant's repair. Who lives there is one rule, now also for an earlier day.
-- * Who agreed to a visit is somebody who lived there that day. Staff read when there is nobody, and whether the tenant they spoke
--   with is somebody else than the one the repair belongs to. When there is nobody, staff may write down what the tenant who lives
--   there now says, and then the time they agreed by phone.
--
-- Changed functions, each compared by MD5 before the change (signature, owner, grants, settings and returned fields stay):
--   app.b088_lives_there, app.b088_agreed_by, app.b088_staff_may_record, app.b088_tenant_visits, app.mgt204_shared_repairs:
--   20261231235620_one_visit_answer.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_lives_there(uuid,uuid,uuid)'::regprocedure)
   IS DISTINCT FROM 'd4ece9f1a581d7a9ad1ba79377065b43' THEN RAISE EXCEPTION 'after leaving: b088_lives_there changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_agreed_by(uuid,uuid)'::regprocedure)
   IS DISTINCT FROM '6c8927d13350530250b24e945dd585a2' THEN RAISE EXCEPTION 'after leaving: b088_agreed_by changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_staff_may_record(uuid,uuid)'::regprocedure)
   IS DISTINCT FROM '58dd504d2f96b8dcd4b784e45d665ca8' THEN RAISE EXCEPTION 'after leaving: b088_staff_may_record changed' USING ERRCODE='23514'; END IF;
END $preflight$;

-- The rule of app.b088_lives_there on a given day by the property's calendar (internal). What is recorded about the leases now
-- decides, also for an earlier day: a move-out recorded late counts from its own day. For an earlier day, a lease that was ended
-- without a day ran until its end date.
CREATE FUNCTION app.b088_lived_there(p_org uuid,p_lease uuid,p_contact uuid,p_day date) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH RECURSIVE place AS MATERIALIZED (SELECT l.unit_id,l.target_room_id,p_day AS day,(clock_timestamp() AT TIME ZONE p.timezone)::date AS today FROM public.leases l
   JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id WHERE l.org_id=p_org AND l.id=p_lease),
 found(id) AS (SELECT l.id FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease UNION
  SELECT n.id FROM found CROSS JOIN place JOIN public.leases n ON n.org_id=p_org AND (n.previous_lease_id=found.id OR (n.unit_id=place.unit_id
    AND (n.target_room_id IS NULL OR place.target_room_id IS NULL OR n.target_room_id=place.target_room_id)))
   WHERE n.status::text NOT IN ('draft','pending_signature','cancelled') AND n.start_date<=place.day),
 home AS MATERIALIZED (SELECT l.id,l.unit_id,l.target_room_id,l.previous_lease_id,l.start_date,l.end_date,l.created_at,
   l.status::text NOT IN ('draft','pending_signature','cancelled') AND l.start_date<=place.day AS begun,
   l.status::text<>'cancelled' AND coalesce(l.terminated_on>=place.day,true) AND coalesce(l.moved_out_on>=place.day,true)
    AND (l.status::text NOT IN ('ended','terminated') OR coalesce(coalesce(l.moved_out_on,l.terminated_on,CASE WHEN place.day<place.today THEN l.end_date END)>=place.day,false)) AS runs
  FROM found JOIN public.leases l ON l.org_id=p_org AND l.id=found.id CROSS JOIN place)
 SELECT EXISTS(SELECT 1 FROM home l
   JOIN public.lease_parties running ON running.org_id=p_org AND running.lease_id=l.id
   JOIN public.lease_parties own ON own.org_id=p_org AND own.lease_id=p_lease AND own.contact_id=running.contact_id
   JOIN public.contacts c ON c.org_id=p_org AND c.id=own.contact_id
  WHERE l.runs AND (p_contact IS NULL OR c.id=p_contact) AND c.is_tenant AND c.archived_at IS NULL
   AND running.role::text IN ('primary','co_tenant','occupant') AND own.role::text IN ('primary','co_tenant','occupant')
   AND NOT EXISTS(SELECT 1 FROM home n WHERE n.begun AND n.id<>l.id AND (n.previous_lease_id=l.id
    OR (l.previous_lease_id IS DISTINCT FROM n.id AND n.unit_id=l.unit_id
     AND (n.target_room_id IS NULL OR l.target_room_id IS NULL OR n.target_room_id=l.target_room_id)
     AND (n.start_date,n.created_at,n.id)>(l.start_date,l.created_at,l.id) AND (n.runs OR coalesce(l.end_date<n.start_date,false))))))
$$;
REVOKE ALL ON FUNCTION app.b088_lived_there(uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b088_lives_there(p_org uuid,p_lease uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT app.b088_lived_there(p_org,p_lease,p_contact,(clock_timestamp() AT TIME ZONE p.timezone)::date) FROM public.leases l
   JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id WHERE l.org_id=p_org AND l.id=p_lease),false)
$$;

-- An agreed visit, or one the tenant was told of after 授權進入 (internal): on which day by the property's calendar it was agreed,
-- and by whose word. Agreed when: the 「可以」, else when it was recorded by phone or by the slots, else, for 授權進入, when the
-- permission and the time were both there. agreed_by: who said 「可以」, else like app.b088_answer at that moment the newest answer of this turn that it can rest on (for
-- a time inside the chosen slots one that has the slot), always of somebody who lived there that day. NULL: nobody who did.
CREATE FUNCTION app.b088_agreement(p_org uuid,p_ticket uuid,p_state text,p_appointment uuid,OUT agreed_on date,OUT agreed_by uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE home record; said record; agreed_at timestamptz; turn_at timestamptz;
BEGIN
 IF coalesce(p_state NOT IN ('agreed','informed'),true) THEN RETURN; END IF;
 SELECT t.lease_id,p.timezone INTO home FROM public.maintenance_tickets t JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  WHERE t.org_id=p_org AND t.id=p_ticket;
 SELECT r.occurred_at AS at,r.actor_contact_id AS contact_id,NULL::text AS slot INTO said FROM app.b088_time_responses r
  WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=p_appointment AND r.response='accepted' ORDER BY r.occurred_at DESC,r.id DESC LIMIT 1;
 IF said.at IS NOT NULL THEN
  agreed_on:=(said.at AT TIME ZONE home.timezone)::date;
  IF app.b088_lived_there(p_org,home.lease_id,said.contact_id,agreed_on) THEN agreed_by:=said.contact_id; END IF;
  RETURN;
 END IF;
 SELECT g.at,NULL::uuid AS contact_id,g.slot INTO said FROM (
   SELECT a.recorded_at AS at,NULL::text AS slot FROM app.b095_time_agreements a WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.appointment_id=p_appointment
   UNION ALL SELECT a.recorded_at,a.slot_kind FROM app.b118_slot_agreements a WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.appointment_id=p_appointment) g
  ORDER BY g.at LIMIT 1;
 agreed_at:=coalesce(said.at,greatest((SELECT a.occurred_at FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.id=p_appointment),
  (SELECT max(e.occurred_at) FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.choice='authorised_entry' AND p_state='informed')));
 agreed_on:=(agreed_at AT TIME ZONE home.timezone)::date;
 turn_at:=greatest((SELECT o.reopened_at FROM app.b088_reopened(p_org,p_ticket) o),app.b088_join_cancelled_at(p_org,p_ticket));
 SELECT x.contact_id INTO agreed_by FROM (
   SELECT e.actor_contact_id AS contact_id,e.occurred_at,e.id,e.choice,e.slots FROM app.b088_visit_events e
    WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason<>'join_cancelled'
   UNION ALL SELECT r.actor_contact_id,r.occurred_at,r.id,'home',r.slots FROM app.b088_time_responses r
    WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.response='change_requested') x
  WHERE x.occurred_at<=agreed_at AND (turn_at IS NULL OR x.occurred_at>turn_at)
   AND x.choice=CASE WHEN p_state='informed' AND said.at IS NULL THEN 'authorised_entry' ELSE 'home' END
   AND (said.slot IS NULL OR said.slot=ANY(x.slots)) AND app.b088_lived_there(p_org,home.lease_id,x.contact_id,agreed_on)
  ORDER BY x.occurred_at DESC,x.id DESC LIMIT 1;
END $$;
REVOKE ALL ON FUNCTION app.b088_agreement(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Who agreed to the visit that is still ahead (internal). NULL: no such visit, or nobody who lived there on the day it was agreed.
CREATE OR REPLACE FUNCTION app.b088_agreed_by(p_org uuid,p_ticket uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT g.agreed_by FROM app.b088_time_state(p_org,p_ticket) s CROSS JOIN LATERAL app.b088_agreement(p_org,p_ticket,s.state,s.appointment_id) g
  WHERE coalesce(s.end_at,s.start_at)>clock_timestamp()
$$;

-- app.b088_time_state as the signed-in tenant may read it (internal; the callers check that they are on the lease). Nobody reads a
-- visit time that was agreed after the day they left, whoever agreed to it and whenever the move-out was recorded; an agreed visit
-- is read by who lives there now or lived there on the day of the agreement. Any other time is read by who lives there now.
CREATE FUNCTION app.b088_time_state_shown(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s record; agreed_on date;
BEGIN
 SELECT x.* INTO s FROM app.b088_time_state(p_org,p_ticket) x;
 state:=s.state; appointment_id:=s.appointment_id; version_id:=s.version_id; start_at:=s.start_at; end_at:=s.end_at;
 IF s.state='none' THEN RETURN; END IF;
 SELECT g.agreed_on INTO agreed_on FROM app.b088_agreement(p_org,p_ticket,s.state,s.appointment_id) g;
 IF NOT EXISTS(SELECT 1 FROM public.maintenance_tickets t JOIN public.lease_parties lp ON lp.org_id=t.org_id AND lp.lease_id=t.lease_id
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE t.org_id=p_org AND t.id=p_ticket AND c.user_id=auth.uid()
    AND (app.b088_lives_there(p_org,t.lease_id,c.id) OR (agreed_on IS NOT NULL AND app.b088_lived_there(p_org,t.lease_id,c.id,agreed_on)))) THEN
  state:='none'; appointment_id:=NULL; version_id:=NULL; start_at:=NULL; end_at:=NULL; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state_shown(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE r record; fn regprocedure; body text; amended text;
BEGIN
 FOR r IN SELECT * FROM (VALUES
   ('app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])','95bd2538cf0ce2013ff3eb330f9e1f70',
    'app.b088_time_state(t.org_id,t.id)','app.b088_time_state_shown(t.org_id,t.id)','ef50301a2db77308a018802d8b684e32'),
   ('app.mgt204_shared_repairs(uuid,uuid,boolean)','f0a34f87c172a6cbfb2573476e18b1d8',
    'app.b088_time_state(t.org_id, t.id)','app.b088_time_state_shown(t.org_id, t.id)','f481719934386147110a027d0a8bb78c')
  ) AS v(signature,before_md5,old_text,new_text,after_md5) LOOP
  fn:=r.signature::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)<>r.before_md5 THEN RAISE EXCEPTION 'after leaving: % changed',r.signature USING ERRCODE='23514'; END IF;
  amended:=replace(body,r.old_text,r.new_text);
  IF md5(amended)<>r.after_md5 THEN RAISE EXCEPTION 'after leaving: % patch failed',r.signature USING ERRCODE='23514'; END IF;
  EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
 END LOOP;
END $patch$;

-- A visit is ahead and somebody answered about it, but nobody who lived there on the day it was agreed (internal).
CREATE FUNCTION app.b088_agreed_by_nobody(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.b088_agreed_by(p_org,p_ticket) IS NULL
   AND EXISTS(SELECT 1 FROM app.b088_time_state(p_org,p_ticket) s WHERE s.state IN ('agreed','informed') AND s.start_at>clock_timestamp())
    AND EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.status::text NOT IN ('resolved','closed','cancelled'))
    AND (EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason<>'join_cancelled')
     OR EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket))
$$;
REVOKE ALL ON FUNCTION app.b088_agreed_by_nobody(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- As before, and also while such a visit is ahead: staff write down what the tenant who lives there now says (MGT-205-AC8).
CREATE OR REPLACE FUNCTION app.b088_staff_may_record(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id IS NOT NULL
   AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold'))
  AND NOT EXISTS(SELECT 1 FROM app.b088_answer(p_org,p_ticket) e WHERE e.id IS NOT NULL AND e.reason NOT IN ('staff_recorded','join_cancelled'))
  AND ((SELECT s.state FROM app.b088_time_state(p_org,p_ticket) s) NOT IN ('agreed','informed') OR app.b088_waits(p_org,p_ticket)
   OR app.b088_agreed_by_nobody(p_org,p_ticket))
$$;

-- app.b088_staff_answer, which does every check, and two more facts for the page. `recordedForOther`: the recorded answer is of a
-- tenant the repair doesn't belong to, so that tenant can't open it and gets no notice. `agreedByNobody`: a visit is ahead and
-- somebody answered about it, but nobody who lived there when it was agreed; livedIn: a tenant lives there now. It ends when
-- somebody who lives there agrees, when the time is changed or cancelled, when the repair ends and when the visit has begun.
CREATE FUNCTION app.b088_staff_answer_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b088_staff_answer(p_org,p_live,p_env,p_session,p_env_v2,p_ticket);
 IF answer IS NULL THEN RETURN NULL; END IF;
 RETURN answer||jsonb_build_object('recordedForOther',EXISTS(SELECT 1 FROM app.b088_staff_recorded(p_org,p_ticket) e
   JOIN public.maintenance_tickets t ON t.org_id=p_org AND t.id=p_ticket WHERE e.id IS NOT NULL AND e.actor_contact_id IS DISTINCT FROM t.reported_by_contact_id),
  'agreedByNobody',CASE WHEN app.b088_agreed_by_nobody(p_org,p_ticket)
   THEN jsonb_build_object('livedIn',app.b088_home_lived_in(p_org,p_ticket)) END);
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_answer_read(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_answer_read(uuid,uuid,text,uuid,boolean,uuid) TO service_role;
COMMIT;

-- After 20261231235620_one_visit_answer.sql (PLT-60-AC14f-4, MGT-205-AC8; CoS and Design, 2026-12-23):
-- * A tenant who has left reads a visit that was agreed while they still lived there, never one agreed after that: on their
--   own repair, on 首頁 and on the short card of another tenant's repair. Who lives there is one rule, now also for an earlier day.
-- * Staff read whether the tenant they spoke with is somebody else than the one the repair belongs to.
--
-- Changed functions, each compared by MD5 before the change (signature, owner, grants, settings and returned fields stay):
--   app.b088_lives_there, app.b088_tenant_visits, app.mgt204_shared_repairs: 20261231235620_one_visit_answer.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_lives_there(uuid,uuid,uuid)'::regprocedure)
   IS DISTINCT FROM 'd4ece9f1a581d7a9ad1ba79377065b43' THEN RAISE EXCEPTION 'after leaving: b088_lives_there changed' USING ERRCODE='23514'; END IF;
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

-- app.b088_time_state as the signed-in tenant may read it (internal; the callers check that they are on the lease): 'none' for a
-- visit that was agreed after they left. What they agreed to themselves stays, also when their move-out is recorded later for an
-- earlier day. Agreed when: the 「可以」, else the first agreement by phone or by the slots, else, for 授權進入, when the time was sent.
CREATE FUNCTION app.b088_time_state_shown(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s record; home record; agreed_at timestamptz;
BEGIN
 SELECT x.* INTO s FROM app.b088_time_state(p_org,p_ticket) x;
 state:=s.state; appointment_id:=s.appointment_id; version_id:=s.version_id; start_at:=s.start_at; end_at:=s.end_at;
 IF s.state NOT IN ('agreed','informed') THEN RETURN; END IF;
 SELECT t.lease_id,p.timezone INTO home FROM public.maintenance_tickets t JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  WHERE t.org_id=p_org AND t.id=p_ticket;
 IF EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE lp.org_id=p_org AND lp.lease_id=home.lease_id AND c.user_id=auth.uid()
    AND (app.b088_lives_there(p_org,home.lease_id,c.id) OR c.id=app.b088_agreed_by(p_org,p_ticket))) THEN RETURN; END IF;
 SELECT coalesce(
   (SELECT max(r.occurred_at) FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=s.appointment_id AND r.response='accepted'),
   least((SELECT min(g.recorded_at) FROM app.b095_time_agreements g WHERE g.org_id=p_org AND g.ticket_id=p_ticket AND g.appointment_id=s.appointment_id),
    (SELECT min(g.recorded_at) FROM app.b118_slot_agreements g WHERE g.org_id=p_org AND g.ticket_id=p_ticket AND g.appointment_id=s.appointment_id)),
   (SELECT a.occurred_at FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.id=s.appointment_id)) INTO agreed_at;
 IF NOT EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE lp.org_id=p_org AND lp.lease_id=home.lease_id AND c.user_id=auth.uid()
    AND (app.b088_lived_there(p_org,home.lease_id,c.id,(agreed_at AT TIME ZONE home.timezone)::date) OR EXISTS(SELECT 1 FROM app.b088_time_responses r
     WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=s.appointment_id AND r.response='accepted' AND r.actor_contact_id=c.id))) THEN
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

-- app.b088_staff_answer, which does every check, and one more yes or no for the page, `recordedForOther`: the recorded answer is of
-- a tenant the repair doesn't belong to, so that tenant can't open it and gets no notice.
CREATE FUNCTION app.b088_staff_answer_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b088_staff_answer(p_org,p_live,p_env,p_session,p_env_v2,p_ticket);
 IF answer IS NULL THEN RETURN NULL; END IF;
 RETURN answer||jsonb_build_object('recordedForOther',EXISTS(SELECT 1 FROM app.b088_staff_recorded(p_org,p_ticket) e
   JOIN public.maintenance_tickets t ON t.org_id=p_org AND t.id=p_ticket WHERE e.id IS NOT NULL AND e.actor_contact_id IS DISTINCT FROM t.reported_by_contact_id));
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_answer_read(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_answer_read(uuid,uuid,text,uuid,boolean,uuid) TO service_role;
COMMIT;

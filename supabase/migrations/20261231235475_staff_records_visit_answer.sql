-- MGT-205-AC1 to AC5: staff write down when the tenant is home, for a repair whose tenant hasn't answered about the visit.
-- * One new kind of answer in app.b088_visit_events, 'staff_recorded': always 在家 with at least one slot, never 授權進入.
--   actor_user_id is the staff member who wrote it down, actor_contact_id the tenant it is about.
-- * Staff may write or correct it only while the tenant has not answered and no time is agreed. The tenant's own change
--   ('changed') always wins.
-- * After a reopen the tenant chooses again (20261231235470). Only for a tenant who has not joined may staff ask by phone
--   and record the fresh answer (MGT-205-AC8). Whether the tenant has joined is decided here, on the locked person, by the
--   rule the invitations use (app.mgt172_contact_joined). The answer belongs to that reopen; the earlier one never counts.
-- * It also says whose repair it is; from then on only that tenant opens the full repair. A tenant that the system filled in
--   on a repair entered by staff (the main tenant, MGT-204-AC9b) stands only until somebody says who called. The two
--   migrations work in either order.
-- * After a cancelled join (PLT-77, reason 'join_cancelled') there is no answer: staff can record a new one, and after a
--   reopen the question comes back.
-- * Nobody answers, and staff write nothing down, for a tenant who no longer lives there (app.b088_tenant_stays), also on a
--   repair that was never reopened.
-- * Three readers say that an answer was recorded by the company. Existing readers keep their exact answers.
-- Changed functions, with the body checked before and after by MD5 (owner, grants and settings stay):
--   app.b088_record_visit, app.b088_time_state: 20261231235470_visit_choice_after_reopen.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.b088_visit_events
 DROP CONSTRAINT b088_visit_events_reason_check,
 ADD CONSTRAINT b088_visit_events_reason_check
  CHECK (reason IN ('reported','authorisation_withdrawn','join_cancelled','reopened','staff_recorded','changed')),
 ADD CONSTRAINT b088_visit_events_recorded_home CHECK (reason NOT IN ('staff_recorded','changed') OR choice='home'),
 DROP CONSTRAINT b088_visit_events_reopen_check,
 ADD CONSTRAINT b088_visit_events_reopen_check CHECK (CASE reason WHEN 'reopened' THEN reopen_id IS NOT NULL
  WHEN 'staff_recorded' THEN true WHEN 'changed' THEN true ELSE reopen_id IS NULL END);
-- The answer that counts, when the company recorded it and the tenant has not asked for other times since (internal).
CREATE FUNCTION app.b088_staff_recorded(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_events
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.reason='staff_recorded'
  AND NOT EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket
   AND r.response='change_requested' AND r.occurred_at>e.occurred_at)
$$;
REVOKE ALL ON FUNCTION app.b088_staff_recorded(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The tenant can change the recorded answer while the repair is open and no time was offered (internal). With a time
-- offered or agreed the tenant has 「可以」 and 「換個時間」. Only a tenant who still lives there, like any answer: the callers ask.
CREATE FUNCTION app.b088_answer_changeable(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket
   AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold'))
  AND EXISTS(SELECT 1 FROM app.b088_staff_recorded(p_org,p_ticket) e WHERE e.id IS NOT NULL)
  AND (SELECT s.state FROM app.b088_time_state(p_org,p_ticket) s)='none'
$$;
REVOKE ALL ON FUNCTION app.b088_answer_changeable(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Repairs where staff said whose it is before anybody answered about the visit (「尚未詢問租客」). An answer says it itself.
CREATE TABLE app.b088_repair_named (
 org_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 named_by uuid NOT NULL,
 named_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (org_id, ticket_id),
 FOREIGN KEY (org_id, ticket_id) REFERENCES public.maintenance_tickets(org_id, id) ON DELETE CASCADE
);
ALTER TABLE app.b088_repair_named ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b088_repair_named FROM PUBLIC,anon,authenticated,service_role;

-- Whose repair it is (internal): NULL while nobody has said so. That is a repair without a tenant, and one that staff
-- entered whose tenant was filled in by default: no answer yet, and staff have not named anybody.
CREATE FUNCTION app.b088_repair_tenant(p_org uuid,p_ticket uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT t.reported_by_contact_id FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket
  AND (EXISTS(SELECT 1 FROM app.b088_repair_named n WHERE n.org_id=t.org_id AND n.ticket_id=t.id)
   OR EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=t.org_id AND e.ticket_id=t.id AND e.reason<>'join_cancelled'
    AND (e.reason='staff_recorded' OR e.occurred_at>coalesce(app.b088_join_cancelled_at(p_org,p_ticket),'-infinity')))
   OR NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.org_members m ON m.org_id=coalesce(o.live_org_id,o.id)
    WHERE o.id=t.org_id AND m.user_id=t.reported_by_user)
   -- A staff member who is this tenant too: their own repair, except to themselves.
   OR (t.reported_by_user IS DISTINCT FROM auth.uid() AND EXISTS(SELECT 1 FROM public.contacts c
    WHERE c.org_id=t.org_id AND c.id=t.reported_by_contact_id AND c.user_id=t.reported_by_user)))
$$;
REVOKE ALL ON FUNCTION app.b088_repair_tenant(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whose repair it is, or can be (internal): that tenant, else the lease's tenants, the primary one first. The people
-- app.tenant_owns_ticket lets open the full repair, whether or not they have joined, and only who still lives there
-- (app.b088_tenant_stays): nothing is written down for a tenant whose lease is over, reopened or not. A staff member who
-- entered it and is also somebody's tenant counts as staff.
CREATE FUNCTION app.b088_repair_tenants(p_org uuid,p_ticket uuid) RETURNS TABLE(contact_id uuid,name text,n bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH named AS MATERIALIZED (SELECT app.b088_repair_tenant(p_org,p_ticket) AS id)
 SELECT c.id,c.display_name,row_number() OVER (ORDER BY lp.role::text<>'primary',lp.created_at,lp.id)
 FROM public.maintenance_tickets t CROSS JOIN named
 JOIN public.lease_parties lp ON lp.org_id=t.org_id AND lp.lease_id=t.lease_id
 JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
 WHERE t.org_id=p_org AND t.id=p_ticket AND app.b088_tenant_stays(t.org_id,t.lease_id,c.id) AND (c.id=named.id
  OR (named.id IS NULL AND lp.role::text IN ('primary','co_tenant') AND (t.reported_by_contact_id IS NOT NULL OR c.user_id=t.reported_by_user
   OR NOT EXISTS(SELECT 1 FROM public.contacts x WHERE x.user_id=t.reported_by_user AND x.is_tenant AND x.archived_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.org_members m ON m.org_id=coalesce(o.live_org_id,o.id)
     WHERE o.id=t.org_id AND m.user_id=x.user_id)))))
$$;
REVOKE ALL ON FUNCTION app.b088_repair_tenants(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether staff may write the answer down now (internal), shared by the page and the write; both also need somebody in
-- app.b088_repair_tenants. On a reopened repair only while nobody who could choose on the repair page has joined: the tenant
-- the repair names, or anybody on the lease when it names nobody. What the tenant answered counts while it stands.
CREATE FUNCTION app.b088_staff_may_record(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id IS NOT NULL
   AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold'))
  AND (NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.id IS NOT NULL)
   OR NOT EXISTS(SELECT 1 FROM app.b088_repair_tenants(p_org,p_ticket) r
    JOIN public.maintenance_tickets t ON t.org_id=p_org AND t.id=p_ticket AND coalesce(t.reported_by_contact_id,r.contact_id)=r.contact_id
    WHERE app.mgt172_contact_joined(p_org,r.contact_id)))
  AND ((EXISTS(SELECT 1 FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.id IS NOT NULL) AND NOT app.b088_answer_stands(p_org,p_ticket))
   OR (NOT EXISTS(SELECT 1 FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.id IS NOT NULL AND e.reason NOT IN ('staff_recorded','join_cancelled'))
    AND NOT EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket
     AND (r.occurred_at>greatest(app.b088_join_cancelled_at(p_org,p_ticket),(SELECT o.reopened_at FROM app.b088_reopened(p_org,p_ticket) o))) IS NOT FALSE)))
  AND ((SELECT s.state FROM app.b088_time_state(p_org,p_ticket) s) NOT IN ('agreed','informed') OR app.b088_waits_again(p_org,p_ticket))
$$;
REVOKE ALL ON FUNCTION app.b088_staff_may_record(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- 記下租客的回覆 (MGT-205-AC1, AC2, AC5): an admin or manager seat whose authority includes tickets.update. Everything is
-- decided on the locked repair, so a tenant who answers at the same moment wins or is seen. One audit row, without a name.
-- p_reopen: the latest reopen when the form was opened, NULL for a repair that was never reopened; another one is refused.
-- p_slots NULL: only say whose repair it is (「尚未詢問租客」 on the new-repair form); nothing is known about the visit.
CREATE FUNCTION app.b088_staff_record_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_contact uuid,p_reopen uuid,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; t public.maintenance_tickets; prior app.b088_visit_events; tenant uuid; people bigint; reopen uuid; person uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() OR t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 IF p_request IS NULL OR (p_slots IS NOT NULL AND (NOT app.b088_slots_ok(p_slots) OR cardinality(p_slots)=0)) THEN
  RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT e.* INTO prior FROM app.b088_visit_events e WHERE e.actor_user_id=actor AND e.request_id=p_request;
 IF prior.id IS NOT NULL THEN
  IF prior.org_id=p_org AND prior.ticket_id=p_ticket AND prior.reason='staff_recorded' AND prior.slots=p_slots
   AND (p_contact IS NULL OR p_contact=prior.actor_contact_id) AND prior.reopen_id IS NOT DISTINCT FROM p_reopen
  THEN RETURN '{"status":"recorded","replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 -- After a reopen it matters who has joined. Accepting an invitation holds this lock for its person (lockPortalContact in
 -- portal-invite.ts), so a tenant who joins at the same moment is seen below, or joins after this answer.
 SELECT o.id INTO reopen FROM app.b088_reopened(p_org,p_ticket) o;
 IF reopen IS DISTINCT FROM p_reopen THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 IF reopen IS NOT NULL THEN
  FOR person IN SELECT r.contact_id FROM app.b088_repair_tenants(p_org,p_ticket) r ORDER BY r.contact_id LOOP
   PERFORM pg_catalog.pg_advisory_xact_lock(50052,pg_catalog.hashtext('portal-invite:'||person::text));
  END LOOP;
 END IF;
 -- Everybody it could belong to stays on the lease and unarchived until this is saved; connecting an account waits too.
 PERFORM 1 FROM app.b088_repair_tenants(p_org,p_ticket) r
  JOIN public.lease_parties lp ON lp.org_id=p_org AND lp.lease_id=t.lease_id AND lp.contact_id=r.contact_id
  JOIN public.contacts c ON c.org_id=p_org AND c.id=r.contact_id ORDER BY c.id FOR SHARE OF lp,c;
 IF reopen IS NOT NULL THEN
  PERFORM 1 FROM auth.users u JOIN public.contacts c ON c.user_id=u.id JOIN app.b088_repair_tenants(p_org,p_ticket) r ON r.contact_id=c.id
   WHERE c.org_id=p_org ORDER BY u.id FOR SHARE OF u;
 END IF;
 IF t.lease_id IS NULL OR NOT app.b088_staff_may_record(p_org,p_ticket) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 SELECT count(*) INTO people FROM app.b088_repair_tenants(p_org,p_ticket);
 IF people=0 THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 -- With two or more people it could belong to, somebody has to say whose it is.
 IF p_contact IS NULL AND people>1 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT r.contact_id INTO tenant FROM app.b088_repair_tenants(p_org,p_ticket) r WHERE p_contact IS NULL OR r.contact_id=p_contact;
 IF tenant IS NULL THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 IF reopen IS NOT NULL AND app.mgt172_contact_joined(p_org,tenant) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 UPDATE public.maintenance_tickets SET reported_by_contact_id=tenant
  WHERE org_id=p_org AND id=p_ticket AND reported_by_contact_id IS DISTINCT FROM tenant;
 IF p_slots IS NOT NULL THEN
  INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id,reopen_id)
  VALUES (p_org,p_ticket,t.lease_id,'home',p_slots,'staff_recorded',actor,tenant,p_request,reopen);
 ELSE
  INSERT INTO app.b088_repair_named(org_id,ticket_id,named_by) VALUES (p_org,p_ticket,actor) ON CONFLICT DO NOTHING;
 END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id)
 VALUES (p_org,actor,'staff','maintenance_tickets',p_ticket::text,'update',
  CASE WHEN p_slots IS NULL THEN 'repair_tenant_named' ELSE 'repair_visit_answer_recorded' END,
  jsonb_build_object('tenantContactId',t.reported_by_contact_id),
  jsonb_build_object('tenantContactId',tenant,'slots',to_jsonb(p_slots))
   ||CASE WHEN reopen IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('askedBy','phone','reopenId',reopen) END,p_request::text);
 RETURN '{"status":"recorded","replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[]) TO service_role;

-- The company's repair page: whether staff may record, for whom, whether a reopened repair waits for a new answer, and what
-- was recorded by whom and when. reopenId: the latest reopen, which the form sends back. NULL: OFF or no lease.
CREATE FUNCTION app.b088_staff_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; e app.b088_visit_events; tenants jsonb; reopen uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 -- Read first: after a reopen in between, the form carries the older one and is refused.
 SELECT o.id INTO reopen FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF t.lease_id IS NULL THEN RETURN NULL; END IF;
 SELECT x.* INTO e FROM app.b088_staff_recorded(p_org,p_ticket) x;
 SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',r.contact_id,'name',r.name) ORDER BY r.n),'[]'::jsonb) INTO tenants
  FROM app.b088_repair_tenants(p_org,p_ticket) r;
 RETURN jsonb_build_object('leaseId',t.lease_id,'tenants',tenants,
  'canRecord',jsonb_array_length(tenants)>0 AND app.b088_staff_may_record(p_org,p_ticket),
  'reopenId',reopen,'reopened',app.b088_waits_again(p_org,p_ticket),
  'recorded',CASE WHEN e.id IS NOT NULL THEN jsonb_build_object('slots',to_jsonb(e.slots),'at',e.occurred_at,
   'by',(SELECT p.display_name FROM public.profiles p WHERE p.id=e.actor_user_id)) END);
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_answer(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_answer(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- The new-repair form: whom staff can ask, by lease, the main tenant first. A lease whose tenants all left isn't in it.
CREATE FUNCTION app.b088_lease_tenants(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 RETURN (WITH lease AS MATERIALIZED (SELECT l.id,app.b088_lease_current(p_org,l.id) AS runs FROM public.leases l
   WHERE l.org_id=p_org AND l.status::text NOT IN ('draft','cancelled')),
  people AS (SELECT lease.id,jsonb_agg(jsonb_build_object('contactId',c.id,'name',c.display_name)
    ORDER BY lp.role::text<>'primary',lp.created_at,lp.id) AS list
   FROM lease JOIN public.lease_parties lp ON lp.org_id=p_org AND lp.lease_id=lease.id AND lp.role::text IN ('primary','co_tenant')
   JOIN public.contacts c ON c.org_id=p_org AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
   WHERE lease.runs OR app.b088_tenant_stays(p_org,lease.id,c.id) GROUP BY lease.id)
  SELECT coalesce(jsonb_object_agg(people.id,people.list),'{}'::jsonb) FROM people);
END $$;
REVOKE ALL ON FUNCTION app.b088_lease_tenants(uuid,uuid,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_lease_tenants(uuid,uuid,text,uuid,boolean) TO service_role;

-- The tenant's repair page: the times the company recorded, and whether they can be changed. NULL: OFF or not recorded.
CREATE FUNCTION app.b088_tenant_recorded(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b088_visit_events; contact uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 contact:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 IF NOT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id=p_lease)
  OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO e FROM app.b088_staff_recorded(p_org,p_ticket) x;
 IF e.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('slots',to_jsonb(e.slots),'canChange',app.b088_answer_changeable(p_org,p_ticket)
  AND app.b088_tenant_stays(p_org,p_lease,contact),'reopenId',e.reopen_id);
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;

-- 「修改時段」: app.b088_record_visit with the reopen that the recorded answer on the page belonged to, as app.b088_choose_again.
CREATE FUNCTION app.b088_change_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid,p_request uuid,p_reopen uuid,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b088_record_visit(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,p_request,'changed','home',p_slots);
 IF answer->>'status'='recorded' AND NOT EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND e.actor_user_id=auth.uid() AND e.request_id=p_request AND e.reopen_id IS NOT DISTINCT FROM p_reopen) THEN
  RAISE EXCEPTION 'staff answer: another reopen' USING ERRCODE='VR001'; END IF;
 RETURN answer;
EXCEPTION WHEN SQLSTATE 'VR001' THEN RETURN '{"status":"rejected_conflict"}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_change_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_change_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[]) TO service_role;

-- The vendor's time page: whether the company recorded the times. No name and no person reaches the vendor.
CREATE FUNCTION app.b088_vendor_recorded(p_token_hash text,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs;
BEGIN
 j:=app.b105_read_job(p_token_hash,p_env_v2);
 IF j.id IS NULL OR NOT app.b095_enabled(j.org_id,p_env_v2)
  OR NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id AND d.org_id=j.org_id AND d.decision='accepted')
 THEN RETURN false; END IF;
 RETURN EXISTS(SELECT 1 FROM app.b088_staff_recorded(j.org_id,j.ticket_id) e WHERE e.id IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION app.b088_vendor_recorded(text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_vendor_recorded(text,boolean) TO service_role;

DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'91a216b1093566ebfd96555e15c11459' THEN RAISE EXCEPTION 'staff answer: b088_record_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(body,
   $q$p_reason='reopened' AND NOT (coalesce(app.tenant_owns_ticket($q$,
   $q$p_reason IN ('reopened','changed') AND NOT (coalesce(app.tenant_owns_ticket($q$),
   $q$ -- The answer after a reopen belongs$q$,
   $q$ -- The answer after a reopen, or instead of the one the company recorded, belongs$q$),
   $q$  IF NOT app.b088_waits_again(p_org,p_ticket) THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
$q$,
   $q$  IF NOT app.b088_waits_again(p_org,p_ticket) THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSIF p_reason='changed' THEN
  IF p_choice<>'home' OR cardinality(p_slots)=0 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF NOT app.b088_answer_changeable(p_org,p_ticket) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
$q$),
   $q$CASE WHEN p_reason='reopened' THEN reopened.id END$q$,
   $q$CASE p_reason WHEN 'reopened' THEN reopened.id WHEN 'changed' THEN visit.reopen_id END$q$);
 IF md5(amended)<>'ed195df2e046093e2102764777e540e9' THEN RAISE EXCEPTION 'staff answer: b088_record_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 -- The visit after a reopen starts with its tenant's first answer (since a cancelled join, or an answer about somebody else,
 -- if any): a time offered meanwhile survives a correction by staff.
 fn:='app.b088_time_state(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'3906462eb0eb8e0bea1d2c958e4aed35' THEN RAISE EXCEPTION 'staff answer: b088_time_state changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$reopen_at:=visit.occurred_at;$q$,
   $q$reopen_at:=(SELECT min(e.occurred_at) FROM app.b088_visit_events e WHERE e.reopen_id=reopened.id
   AND e.occurred_at>coalesce((SELECT max(x.occurred_at) FROM app.b088_visit_events x
    WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND (x.reason='join_cancelled' OR x.actor_contact_id<>visit.actor_contact_id)
     AND x.occurred_at<visit.occurred_at),'-infinity'));$q$);
 IF md5(amended)<>'5bb3ae7d43cc2f858eaf9d15cbbc5bf5' THEN RAISE EXCEPTION 'staff answer: b088_time_state patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

COMMIT;

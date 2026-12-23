-- MGT-205-AC1 to AC5: staff write down when the tenant is home, for a repair whose tenant hasn't answered about the visit.
-- * One new kind of answer in app.b088_visit_events, 'staff_recorded': always 在家 with at least one slot, never 授權進入.
--   actor_user_id is the staff member who wrote it down, actor_contact_id the tenant it is about.
-- * Staff may write or correct it only while the tenant has not answered, no time is agreed and the repair was not reopened
--   (after a reopen the tenant chooses again, 20261231235330). The tenant's own change ('changed') always wins.
-- * It also names the tenant of a repair that names none; from then on only that tenant opens the full repair.
-- * Three readers say that an answer was recorded by the company. Existing readers keep their exact answers.
-- Changed function, with the body checked before and after by MD5 (owner, grants and settings stay):
--   app.b088_record_visit: 20261231235330_visit_choice_after_reopen.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.b088_visit_events
 DROP CONSTRAINT b088_visit_events_reason_check,
 ADD CONSTRAINT b088_visit_events_reason_check
  CHECK (reason IN ('reported','authorisation_withdrawn','reopened','staff_recorded','changed')),
 ADD CONSTRAINT b088_visit_events_recorded_home CHECK (reason NOT IN ('staff_recorded','changed') OR choice='home');

-- The answer that counts, when the company recorded it and the tenant has not asked for other times since (internal).
CREATE FUNCTION app.b088_staff_recorded(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_events
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.reason='staff_recorded'
  AND NOT EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket
   AND r.response='change_requested' AND r.occurred_at>e.occurred_at)
$$;
REVOKE ALL ON FUNCTION app.b088_staff_recorded(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The tenant can change the recorded answer while the repair is open and no time was offered (internal). With a time
-- offered or agreed the tenant has 「可以」 and 「換個時間」.
CREATE FUNCTION app.b088_answer_changeable(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket
   AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold'))
  AND EXISTS(SELECT 1 FROM app.b088_staff_recorded(p_org,p_ticket) e WHERE e.id IS NOT NULL)
  AND (SELECT s.state FROM app.b088_time_state(p_org,p_ticket) s)='none'
$$;
REVOKE ALL ON FUNCTION app.b088_answer_changeable(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether staff may write the answer down now (internal), shared by the page and the write.
CREATE FUNCTION app.b088_staff_may_record(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id IS NOT NULL
   AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold'))
  AND NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.choice_required)
  AND NOT EXISTS(SELECT 1 FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.id IS NOT NULL AND e.reason<>'staff_recorded')
  AND NOT EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket)
  AND (SELECT s.state FROM app.b088_time_state(p_org,p_ticket) s) NOT IN ('agreed','informed')
$$;
REVOKE ALL ON FUNCTION app.b088_staff_may_record(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whose repair it is, or can be (internal): the tenant it names, else the lease's tenants, the primary one first.
-- The people app.tenant_owns_ticket lets open the full repair, whether or not they have joined. A staff member who
-- entered it and is also somebody's tenant counts as staff.
CREATE FUNCTION app.b088_repair_tenants(p_org uuid,p_ticket uuid) RETURNS TABLE(contact_id uuid,name text,n bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id,c.display_name,row_number() OVER (ORDER BY lp.role::text<>'primary',lp.created_at,lp.id)
 FROM public.maintenance_tickets t
 JOIN public.lease_parties lp ON lp.org_id=t.org_id AND lp.lease_id=t.lease_id
 JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
 WHERE t.org_id=p_org AND t.id=p_ticket AND (c.id=t.reported_by_contact_id
  OR (t.reported_by_contact_id IS NULL AND lp.role::text IN ('primary','co_tenant') AND (c.user_id=t.reported_by_user
   OR NOT EXISTS(SELECT 1 FROM public.contacts x WHERE x.user_id=t.reported_by_user AND x.is_tenant AND x.archived_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.org_id=t.org_id AND m.user_id=x.user_id)))))
$$;
REVOKE ALL ON FUNCTION app.b088_repair_tenants(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- 記下租客的回覆 (MGT-205-AC1, AC2, AC5): an admin or manager seat whose authority includes tickets.update. Everything is
-- decided on the locked repair, so a tenant who answers at the same moment wins or is seen. One audit row, without a name.
-- p_slots NULL: only say whose repair it is (「尚未詢問租客」 on the new-repair form); nothing is known about the visit.
CREATE FUNCTION app.b088_staff_record_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_contact uuid,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; t public.maintenance_tickets; prior app.b088_visit_events; tenant uuid; people bigint;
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
   AND (p_contact IS NULL OR p_contact=prior.actor_contact_id)
  THEN RETURN '{"status":"recorded","replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 IF t.lease_id IS NULL OR (p_slots IS NOT NULL AND NOT app.b088_staff_may_record(p_org,p_ticket)) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 SELECT count(*) INTO people FROM app.b088_repair_tenants(p_org,p_ticket);
 IF people=0 THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 -- With two or more people it could belong to, somebody has to say whose it is.
 IF p_contact IS NULL AND people>1 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT r.contact_id INTO tenant FROM app.b088_repair_tenants(p_org,p_ticket) r WHERE p_contact IS NULL OR r.contact_id=p_contact;
 IF tenant IS NULL THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 -- The person stays on the lease and unarchived until this is saved.
 PERFORM 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  WHERE lp.org_id=p_org AND lp.lease_id=t.lease_id AND c.id=tenant AND c.is_tenant AND c.archived_at IS NULL FOR SHARE OF lp,c;
 IF NOT FOUND THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 UPDATE public.maintenance_tickets SET reported_by_contact_id=tenant
  WHERE org_id=p_org AND id=p_ticket AND reported_by_contact_id IS NULL;
 IF p_slots IS NOT NULL THEN
  INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
  VALUES (p_org,p_ticket,t.lease_id,'home',p_slots,'staff_recorded',actor,tenant,p_request);
 END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id)
 VALUES (p_org,actor,'staff','maintenance_tickets',p_ticket::text,'update',
  CASE WHEN p_slots IS NULL THEN 'repair_tenant_named' ELSE 'repair_visit_answer_recorded' END,
  jsonb_build_object('tenantContactId',t.reported_by_contact_id),
  jsonb_build_object('tenantContactId',tenant,'slots',to_jsonb(p_slots)),p_request::text);
 RETURN '{"status":"recorded","replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[]) TO service_role;

-- The company's repair page: whether staff may record, for whom, and what was recorded by whom and when. NULL: OFF or no lease.
CREATE FUNCTION app.b088_staff_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; e app.b088_visit_events; tenants jsonb;
BEGIN
 IF NOT app.b095_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF t.lease_id IS NULL THEN RETURN NULL; END IF;
 SELECT x.* INTO e FROM app.b088_staff_recorded(p_org,p_ticket) x;
 SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',r.contact_id,'name',r.name) ORDER BY r.n),'[]'::jsonb) INTO tenants
  FROM app.b088_repair_tenants(p_org,p_ticket) r;
 RETURN jsonb_build_object('leaseId',t.lease_id,'tenants',tenants,
  'canRecord',jsonb_array_length(tenants)>0 AND app.b088_staff_may_record(p_org,p_ticket),
  'recorded',CASE WHEN e.id IS NOT NULL THEN jsonb_build_object('slots',to_jsonb(e.slots),'at',e.occurred_at,
   'by',(SELECT p.display_name FROM public.profiles p WHERE p.id=e.actor_user_id)) END);
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_answer(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_answer(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- The tenant's repair page: the times the company recorded, and whether they can be changed. NULL: OFF or not recorded.
CREATE FUNCTION app.b088_tenant_recorded(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b088_visit_events;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 PERFORM app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 IF NOT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id=p_lease)
  OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO e FROM app.b088_staff_recorded(p_org,p_ticket) x;
 IF e.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('slots',to_jsonb(e.slots),'canChange',app.b088_answer_changeable(p_org,p_ticket));
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;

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
 IF md5(body)<>'a6ec84bebf166d81288ad108c2236671' THEN RAISE EXCEPTION 'staff answer: b088_record_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,
   $q$p_reason='reopened' AND NOT coalesce($q$,
   $q$p_reason IN ('reopened','changed') AND NOT coalesce($q$),
   $q$ -- The answer after a reopen belongs$q$,
   $q$ -- The answer after a reopen, or instead of the one the company recorded, belongs$q$),
   $q$OR reopened.choice_required IS NOT TRUE OR visit.id IS NOT NULL THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
$q$,
   $q$OR reopened.choice_required IS NOT TRUE OR visit.id IS NOT NULL THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSIF p_reason='changed' THEN
  IF p_choice<>'home' OR cardinality(p_slots)=0 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF NOT app.b088_answer_changeable(p_org,p_ticket) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
$q$);
 IF md5(amended)<>'a4e69c6f22484da2a41e065acbacbd73' THEN RAISE EXCEPTION 'staff answer: b088_record_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

COMMIT;

-- VEN-29-AC6 / TEN-56-AC12 / MGT-205-AC8: after a reopen the tenant answers again when somebody can come. Until then
-- there is no answer and no visit time, for the vendor, the company and the tenant.
-- * One place knows a reopen: a trigger on the repair's status writes app.b088_visit_reopens whenever an ended repair
--   (resolved, closed, cancelled) becomes open again, whichever page or function did it.
--   A cancelled repair counts only when it has an answer or an offered time that would otherwise still count.
-- * The earlier answer, 授權進入 and time stay as history. app.b088_current_visit is the one rule for which answer counts.
-- * The new answer (reason 'reopened') is 在家 with at least one slot, one for each reopen, by a tenant who can open the
--   full repair (app.tenant_owns_ticket) and still lives there. Nothing is written for a tenant who has not answered.
-- * Who still lives there: a tenant on the repair's own lease and on the lease that runs now, which is the same one or one
--   that renewed it. Somebody who is only on the renewal has nothing to do with the earlier repair.
-- * An answer does not outlive that: no time is offered, recorded or accepted on the word of somebody who left. A time that was
--   agreed before stays.
-- * A join that is cancelled (PLT-77) ends the answer for a reopen as well: the question comes back.
-- * Reopens recorded before this migration are copied, and every one of them asks again: whether a newer time still stands
--   can not be told from the history alone.
-- Changed functions, with the body checked before and after by MD5 (owner, grants and settings stay):
--   app.b088_current_slots, app.b088_record_visit, app.b088_respond_time: 20261121150000_b088_ten_visit.sql
--   app.rm_reopen_tenant_pending: 20261231090000_rm_reopen.sql
--   app.b088_time_state: 20261231235408_plt77_time_state.sql
--   app.b095_blocker, app.b095_vendor_visit, app.b095_staff_visit, app.b088_tenant_visits:
--     20261231235320_visit_time_no_estimate.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.b088_visit_reopens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 reopened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (org_id, ticket_id, id),
 FOREIGN KEY (org_id, ticket_id) REFERENCES public.maintenance_tickets(org_id, id) ON DELETE CASCADE
);
CREATE INDEX b088_visit_reopens_ticket ON app.b088_visit_reopens(org_id, ticket_id, reopened_at DESC, id DESC);
ALTER TABLE app.b088_visit_reopens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b088_visit_reopens FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b088_note_reopen() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 -- A cancelled repair is no visit that has to be repeated: opening it again only voids what still counts, an answer or a
 -- time that was offered since the last reopen. A time can stand without an answer: the tenant accepted it, or by phone.
 IF OLD.status::text='cancelled' AND NOT EXISTS(SELECT 1 FROM app.b088_current_visit(NEW.org_id,NEW.id) e WHERE e.id IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=NEW.org_id AND a.ticket_id=NEW.id AND a.event_kind='vendor_proposed'
   AND (a.occurred_at>(SELECT o.reopened_at FROM app.b088_reopened(NEW.org_id,NEW.id) o)) IS NOT FALSE) THEN
  RETURN NULL; END IF;
 INSERT INTO app.b088_visit_reopens(org_id,ticket_id) VALUES (NEW.org_id,NEW.id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b088_note_reopen() FROM PUBLIC,anon,authenticated,service_role;
-- The trigger comes before the copy: a reopen that is running now is either copied or noted.
CREATE TRIGGER b088_note_reopen AFTER UPDATE OF status ON public.maintenance_tickets
 FOR EACH ROW WHEN (OLD.status IN ('resolved','closed','cancelled') AND NEW.status NOT IN ('resolved','closed','cancelled'))
 EXECUTE FUNCTION app.b088_note_reopen();
INSERT INTO app.b088_visit_reopens(org_id,ticket_id,reopened_at)
 SELECT c.org_id,c.ticket_id,c.reopened_at FROM app.b097_completions c WHERE c.reopened_at IS NOT NULL;

ALTER TABLE app.b088_visit_events
 ADD COLUMN reopen_id uuid,
 DROP CONSTRAINT b088_visit_events_reason_check,
 ADD CONSTRAINT b088_visit_events_reason_check CHECK (reason IN ('reported','authorisation_withdrawn','join_cancelled','reopened')),
 ADD CONSTRAINT b088_visit_events_reopen_check CHECK ((reason='reopened')=(reopen_id IS NOT NULL)),
 ADD CONSTRAINT b088_visit_events_reopen_fkey FOREIGN KEY (org_id,ticket_id,reopen_id)
  REFERENCES app.b088_visit_reopens(org_id,ticket_id,id) ON DELETE RESTRICT;
-- Not unique: after a cancelled join (PLT-77) the same reopen is answered again. That two answers can't stand side by side
-- is decided on the locked repair, in app.b088_record_visit.
CREATE INDEX b088_visit_events_reopen ON app.b088_visit_events(reopen_id) WHERE reopen_id IS NOT NULL;

-- The repair's latest reopen (internal); no row values when it was never reopened.
CREATE FUNCTION app.b088_reopened(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_reopens
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT o FROM app.b088_visit_reopens o WHERE o.org_id=p_org AND o.ticket_id=p_ticket
  ORDER BY o.reopened_at DESC,o.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.b088_reopened(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- When a tenant's join was last cancelled for this repair (PLT-77, 20261231235404) (internal); NULL: never.
CREATE FUNCTION app.b088_join_cancelled_at(p_org uuid,p_ticket uuid) RETURNS timestamptz
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT max(e.occurred_at) FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason='join_cancelled'
$$;
REVOKE ALL ON FUNCTION app.b088_join_cancelled_at(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The tenant's answer that counts now (internal): the one given for the latest reopen, unless that tenant's join was
-- cancelled since; for a repair that was never reopened the latest one.
CREATE FUNCTION app.b088_current_visit(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_events
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND e.reopen_id IS NOT DISTINCT FROM (SELECT o.id FROM app.b088_reopened(p_org,p_ticket) o)
  AND (e.reopen_id IS NULL OR e.occurred_at>coalesce(app.b088_join_cancelled_at(p_org,p_ticket),'-infinity'))
  ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.b088_current_visit(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether the lease is current today at its property (internal): begun, not ended, terminated or moved out, and within its
-- dates unless it goes on month to month. The same dates as the notice of a visit time (20261231202000).
CREATE FUNCTION app.b088_lease_current(p_org uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
  CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE p.timezone)::date AS today) d
  WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text='active' AND l.start_date<=d.today
   AND NOT app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,d.today)
   AND (l.end_date IS NULL OR l.end_date>=d.today OR l.renewal_status='month_to_month'))
$$;
REVOKE ALL ON FUNCTION app.b088_lease_current(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether this person still lives there (internal): a tenant on that lease and on the one that runs now, itself or a later
-- one that renewed it, however many renewals. NULL contact: whether any such person does.
CREATE FUNCTION app.b088_tenant_stays(p_org uuid,p_lease uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH RECURSIVE chain(id) AS (SELECT p_lease UNION
  SELECT n.id FROM public.leases n JOIN chain ON n.previous_lease_id=chain.id WHERE n.org_id=p_org AND n.status::text<>'cancelled')
 SELECT EXISTS(SELECT 1 FROM chain JOIN public.lease_parties running ON running.org_id=p_org AND running.lease_id=chain.id
   JOIN public.lease_parties own ON own.org_id=p_org AND own.lease_id=p_lease AND own.contact_id=running.contact_id
   JOIN public.contacts c ON c.org_id=p_org AND c.id=own.contact_id
  WHERE (p_contact IS NULL OR c.id=p_contact) AND c.is_tenant AND c.archived_at IS NULL
   AND running.role::text IN ('primary','co_tenant') AND own.role::text IN ('primary','co_tenant')
   AND app.b088_lease_current(p_org,chain.id))
$$;
REVOKE ALL ON FUNCTION app.b088_tenant_stays(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether the answer that counts comes from somebody who still lives there (internal). After a cancelled join nobody's answer
-- is left, so any tenant who does is enough; a repair on the building has no lease to ask for.
CREATE FUNCTION app.b088_answer_stands(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.id IS NOT NULL AND (e.lease_id IS NULL
  OR app.b088_tenant_stays(p_org,e.lease_id,CASE WHEN e.reason<>'join_cancelled' THEN e.actor_contact_id END)))
$$;
REVOKE ALL ON FUNCTION app.b088_answer_stands(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether an open repair waits for a new answer after a reopen (internal): there is none, or it no longer stands and no agreed
-- visit is still ahead.
CREATE FUNCTION app.b088_waits_again(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket
   AND t.status::text NOT IN ('resolved','closed','cancelled'))
  AND EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.id IS NOT NULL)
  AND NOT app.b088_answer_stands(p_org,p_ticket)
  AND NOT EXISTS(SELECT 1 FROM app.b088_time_state(p_org,p_ticket) s WHERE s.state IN ('agreed','informed')
   AND coalesce(s.end_at,s.start_at)>clock_timestamp())
$$;
REVOKE ALL ON FUNCTION app.b088_waits_again(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b095_blocker(uuid,uuid,text,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7e9d26ffa6eb7015de8baef70c5d5613' THEN RAISE EXCEPTION 'visit reopen: b095_blocker changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_current_visit(p_org,p_ticket) e;$q$),
   $q$ IF current_choice IS NULL THEN RETURN 'no_choice'; END IF;$q$,
   $q$ -- An answer does not outlive the tenancy of the person who gave it: no new time on it, offered or by phone.
 IF current_choice IS NULL OR NOT app.b088_answer_stands(p_org,p_ticket) THEN RETURN 'no_choice'; END IF;$q$);
 IF md5(amended)<>'5675e701c1ad03bfcdbfef322281d5ec' THEN RAISE EXCEPTION 'visit reopen: b095_blocker patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_vendor_visit(text,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7540c8d9891b702e3c7c8987da6a6515' THEN RAISE EXCEPTION 'visit reopen: b095_vendor_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=j.org_id AND e.ticket_id=j.ticket_id
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_current_visit(j.org_id,j.ticket_id) e;$q$);
 IF md5(amended)<>'663b5f0ef390ca02e5102b8b68e702d5' THEN RAISE EXCEPTION 'visit reopen: b095_vendor_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'3ec44d7ff2df302dc3a572f0406d0a5d' THEN RAISE EXCEPTION 'visit reopen: b095_staff_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_current_visit(p_org,p_ticket) e;$q$);
 IF md5(amended)<>'d9a755d54dffc0e5719e70bdd4eb382c' THEN RAISE EXCEPTION 'visit reopen: b095_staff_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'21a676b4384e4a3a60fa7cb8d215e12b' THEN RAISE EXCEPTION 'visit reopen: b088_tenant_visits changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$LEFT JOIN LATERAL (SELECT e.choice,e.slots,e.occurred_at FROM app.b088_visit_events e
   WHERE e.org_id=t.org_id AND e.ticket_id=t.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) v ON true$q$,
   $q$LEFT JOIN LATERAL app.b088_current_visit(t.org_id,t.id) v ON true$q$);
 IF md5(amended)<>'5a12b76cf316a84b059d2c7cd4441826' THEN RAISE EXCEPTION 'visit reopen: b088_tenant_visits patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_current_slots(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'abbca4f16a61119e8bb0020716e5d209' THEN RAISE EXCEPTION 'visit reopen: b088_current_slots changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,
   $q$SELECT e.slots,e.occurred_at,e.id FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket$q$,
   $q$SELECT e.slots,e.occurred_at,e.id FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.id IS NOT NULL$q$),
   $q$r.response='change_requested'$q$,
   $q$r.response='change_requested'
     AND (r.occurred_at>greatest((SELECT o.reopened_at FROM app.b088_reopened(p_org,p_ticket) o),app.b088_join_cancelled_at(p_org,p_ticket))) IS NOT FALSE$q$);
 IF md5(amended)<>'45d1c9499ba2eb4e4308e584c15c960c' THEN RAISE EXCEPTION 'visit reopen: b088_current_slots patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_time_state(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'ca325d10016b3e182383bc2be3bfe70b' THEN RAISE EXCEPTION 'visit reopen: b088_time_state changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,
   $q$current_job uuid; cut timestamptz;$q$,
   $q$current_job uuid; cut timestamptz;
 reopened app.b088_visit_reopens; visit app.b088_visit_events;$q$),
   $q$ -- A new visit turn starts at the latest B097 reopen. It is ticket-scoped
 -- so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT max(c.reopened_at) INTO reopen_at FROM app.b097_completions c
  WHERE c.org_id=p_org AND c.ticket_id=p_ticket;
$q$,
   $q$ -- After a reopen a new visit turn starts with the tenant's new answer; before it there is no time. It is
 -- ticket-scoped so a later reassignment cannot revive an earlier vendor's appointment.
 -- An answer whose join was cancelled since is read too: below, that ends its times, except a visit that is over.
 SELECT o.* INTO reopened FROM app.b088_reopened(p_org,p_ticket) o;
 IF reopened.id IS NOT NULL THEN
  SELECT e.* INTO visit FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reopen_id=reopened.id
   ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1;
  IF visit.id IS NULL THEN RETURN; END IF;
  reopen_at:=visit.occurred_at;
 END IF;
$q$),
   $q$ IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
$q$,
   $q$ IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 -- After a reopen a time also needs an answer that stood when it was offered.
 IF reopened.id IS NOT NULL AND EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND e.reason='join_cancelled' AND e.occurred_at>visit.occurred_at AND e.occurred_at<p.occurred_at) THEN RETURN; END IF;
$q$);
 IF md5(amended)<>'3906462eb0eb8e0bea1d2c958e4aed35' THEN RAISE EXCEPTION 'visit reopen: b088_time_state patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'24913e8af80b8b57f01d2e2323a139bd' THEN RAISE EXCEPTION 'visit reopen: b088_record_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(replace(replace(body,
   $q$ current_choice text;
BEGIN$q$,
   $q$ current_choice text; reopened app.b088_visit_reopens; visit app.b088_visit_events;
BEGIN$q$),
   $q$  AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
$q$,
   $q$  AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- The answer after a reopen belongs to a tenant who can open the full repair and still lives there.
 IF p_reason='reopened' AND NOT (coalesce(app.tenant_owns_ticket(p_ticket),false) AND app.b088_tenant_stays(p_org,lease,contact)) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
$q$),
   $q$ SELECT e.choice INTO current_choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
$q$,
   $q$ SELECT o.* INTO reopened FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT e.* INTO visit FROM app.b088_current_visit(p_org,p_ticket) e;
 current_choice:=visit.choice;
$q$),
   $q$IS DISTINCT FROM uid OR current_choice IS NOT NULL THEN$q$,
   $q$IS DISTINCT FROM uid OR current_choice IS NOT NULL OR reopened.id IS NOT NULL THEN$q$),
   $q$ ELSE
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 INSERT$q$,
   $q$ ELSIF p_reason='reopened' THEN
  IF p_choice<>'home' OR cardinality(p_slots)=0 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF NOT app.b088_waits_again(p_org,p_ticket) THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSE
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 INSERT$q$),
   $q$actor_user_id,actor_contact_id,request_id)
 VALUES (p_org,p_ticket,lease,p_choice,p_slots,p_reason,uid,contact,p_request);$q$,
   $q$actor_user_id,actor_contact_id,request_id,reopen_id)
 VALUES (p_org,p_ticket,lease,p_choice,p_slots,p_reason,uid,contact,p_request,CASE WHEN p_reason='reopened' THEN reopened.id END);$q$);
 IF md5(amended)<>'91a216b1093566ebfd96555e15c11459' THEN RAISE EXCEPTION 'visit reopen: b088_record_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'02d2f5fad599b4122bf378ed0de594e0' THEN RAISE EXCEPTION 'visit reopen: rm_reopen_tenant_pending changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$OR NOT coalesce((SELECT c.reopened_at IS NOT NULL FROM app.b097_completions c
    WHERE c.org_id=p_org AND c.ticket_id=p_ticket ORDER BY c.closed_at DESC,c.id DESC LIMIT 1),false)$q$,
   $q$OR NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.id IS NOT NULL)$q$);
 IF md5(amended)<>'fc6d3ce2de60a850509c547ffc8f86c1' THEN RAISE EXCEPTION 'visit reopen: rm_reopen_tenant_pending patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'42054b82f404afe025a13157c94a764e' THEN RAISE EXCEPTION 'visit reopen: b088_respond_time changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ IF current_choice='authorised_entry' THEN$q$,
   $q$ -- Nobody agrees to a time after the tenancy.
 IF p_response='accepted' AND NOT app.b088_tenant_stays(p_org,lease,contact) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 IF current_choice='authorised_entry' THEN$q$);
 IF md5(amended)<>'63fc7e6b952983d0fae878c7be1d9da9' THEN RAISE EXCEPTION 'visit reopen: b088_respond_time patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

-- Staff read: which tenants can answer again on a reopened repair that waits for it, none when they all left; NULL when it
-- doesn't wait or when OFF. The same admission as app.b095_staff_visit. Names only: the page asks the invitation reader who
-- has joined. It needs only tenant_visit, like the answer that the reopen ended: without vendor_job_v3 the tenant has to be
-- asked again too.
CREATE FUNCTION app.b088_staff_visit_again(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; tenants jsonb;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF t.lease_id IS NULL OR NOT app.b088_waits_again(p_org,p_ticket) THEN RETURN NULL; END IF;
 -- The people app.tenant_owns_ticket lets open the full repair and who still live there, whether or not they have joined.
 SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',c.id,'name',c.display_name)
   ORDER BY lp.role::text<>'primary',lp.created_at,lp.id),'[]'::jsonb) INTO tenants
 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=t.lease_id AND lp.role::text IN ('primary','co_tenant')
  AND app.b088_tenant_stays(p_org,t.lease_id,c.id)
  AND (c.user_id=t.reported_by_user OR c.id=t.reported_by_contact_id
   OR (t.reported_by_contact_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.contacts x WHERE x.user_id=t.reported_by_user
    AND x.is_tenant AND x.archived_at IS NULL)));
 RETURN jsonb_build_object('leaseId',t.lease_id,'tenants',tenants);
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- Tenant read: the reopen that waits for this tenant's new answer; NULL when nothing waits, when this tenant can't open the
-- full repair, or when OFF. The same rules as the write.
CREATE FUNCTION app.b088_tenant_reopen(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE contact uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 contact:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 IF NOT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id=p_lease)
  OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) OR NOT app.b088_tenant_stays(p_org,p_lease,contact)
  OR NOT app.b088_waits_again(p_org,p_ticket) THEN RETURN NULL; END IF;
 RETURN (SELECT o.id FROM app.b088_reopened(p_org,p_ticket) o);
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_reopen(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_tenant_reopen(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;

-- Vendor read: whether the case of this link waits for the tenant's new answer after a reopen, so that its page offers no time.
-- False when OFF or when the link does not open the case.
CREATE FUNCTION app.b088_vendor_waits(p_token_hash text,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs;
BEGIN
 j:=app.b105_read_job(p_token_hash,p_env_v2);
 RETURN j.id IS NOT NULL AND app.b088_enabled(j.org_id,p_env_v2) AND app.b088_waits_again(j.org_id,j.ticket_id);
END $$;
REVOKE ALL ON FUNCTION app.b088_vendor_waits(text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_vendor_waits(text,boolean) TO service_role;

-- The forms carry the reopen they were opened for; NULL: the repair was never reopened. The write runs with its own checks
-- and locks first. When the repair, locked by then, has another latest reopen, the write is taken back and refused.
CREATE FUNCTION app.b088_vendor_reopen(p_token_hash text) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT (app.b088_reopened(j.org_id,j.ticket_id)).id FROM public.repair_vendor_jobs j WHERE j.token_hash=p_token_hash
$$;
CREATE FUNCTION app.b088_staff_reopen(p_org uuid,p_ticket uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT o.id FROM app.b088_reopened(p_org,p_ticket) o
$$;
CREATE FUNCTION app.b088_choose_again(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_reopen uuid,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b088_record_visit(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,p_request,'reopened','home',p_slots);
 IF answer->>'status'='recorded' AND NOT EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND e.actor_user_id=auth.uid() AND e.request_id=p_request AND e.reopen_id=p_reopen) THEN
  RAISE EXCEPTION 'visit reopen: another reopen' USING ERRCODE='VR001'; END IF;
 RETURN answer;
EXCEPTION WHEN SQLSTATE 'VR001' THEN RETURN '{"status":"rejected_conflict"}'::jsonb;
END $$;
CREATE FUNCTION app.b088_vendor_phone(p_token_hash text,p_env_v2 boolean,p_request uuid,p_start timestamptz,p_reopen uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b095_vendor_record_phone(p_token_hash,p_env_v2,p_request,p_start);
 IF answer->>'status'='recorded' AND answer->'replayed'='false'::jsonb AND app.b088_vendor_reopen(p_token_hash) IS DISTINCT FROM p_reopen THEN
  RAISE EXCEPTION 'visit reopen: another reopen' USING ERRCODE='VR001'; END IF;
 RETURN answer;
EXCEPTION WHEN SQLSTATE 'VR001' THEN RETURN '{"status":"rejected_conflict"}'::jsonb;
END $$;
CREATE FUNCTION app.b088_staff_phone(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_start timestamptz,p_reopen uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b095_staff_record_phone(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,p_request,p_start);
 IF answer->>'status'='recorded' AND answer->'replayed'='false'::jsonb AND app.b088_staff_reopen(p_org,p_ticket) IS DISTINCT FROM p_reopen THEN
  RAISE EXCEPTION 'visit reopen: another reopen' USING ERRCODE='VR001'; END IF;
 RETURN answer;
EXCEPTION WHEN SQLSTATE 'VR001' THEN RETURN '{"status":"rejected_conflict"}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_vendor_reopen(text),app.b088_staff_reopen(uuid,uuid),
 app.b088_choose_again(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[]),app.b088_vendor_phone(text,boolean,uuid,timestamptz,uuid),
 app.b088_staff_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_vendor_reopen(text),app.b088_staff_reopen(uuid,uuid),
 app.b088_choose_again(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[]),app.b088_vendor_phone(text,boolean,uuid,timestamptz,uuid),
 app.b088_staff_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz,uuid) TO service_role;

COMMIT;

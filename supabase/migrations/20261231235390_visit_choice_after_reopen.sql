-- VEN-29-AC6 / TEN-56-AC12 / MGT-205-AC8: after a reopen the tenant answers again when somebody can come. Until then
-- there is no answer and no visit time, for the vendor, the company and the tenant.
-- * One place knows a reopen: a trigger on the repair's status writes app.b088_visit_reopens whenever an ended repair
--   (resolved, closed, cancelled) becomes open again, whichever page or function did it.
--   A cancelled repair counts only when it has an answer that would otherwise still count.
-- * The earlier answer, 授權進入 and time stay as history. app.b088_current_visit is the one rule for which answer counts.
-- * The new answer (reason 'reopened') is 在家 with at least one slot, one for each reopen, by a tenant who can open the
--   full repair (app.tenant_owns_ticket). Nothing is written for a tenant who has not answered.
-- * Reopens recorded before this migration are copied. One that already has a newer visit time keeps it.
-- Changed functions, with the body checked before and after by MD5 (owner, grants and settings stay):
--   app.b088_current_slots, app.b088_record_visit: 20261121150000_b088_ten_visit.sql
--   app.rm_reopen_tenant_pending: 20261231090000_rm_reopen.sql
--   app.b088_time_state, app.b095_blocker, app.b095_vendor_visit, app.b095_staff_visit, app.b088_tenant_visits:
--     20261231235320_visit_time_no_estimate.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.b088_visit_reopens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 reopened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 choice_required boolean NOT NULL DEFAULT true,
 UNIQUE (org_id, ticket_id, id),
 FOREIGN KEY (org_id, ticket_id) REFERENCES public.maintenance_tickets(org_id, id) ON DELETE CASCADE
);
CREATE INDEX b088_visit_reopens_ticket ON app.b088_visit_reopens(org_id, ticket_id, reopened_at DESC, id DESC);
ALTER TABLE app.b088_visit_reopens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b088_visit_reopens FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b088_note_reopen() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 -- A cancelled repair is no visit that has to be repeated: opening it again only voids an answer that still counts.
 IF OLD.status::text='cancelled' AND NOT EXISTS(SELECT 1 FROM app.b088_current_visit(NEW.org_id,NEW.id) e WHERE e.id IS NOT NULL) THEN
  RETURN NULL; END IF;
 INSERT INTO app.b088_visit_reopens(org_id,ticket_id) VALUES (NEW.org_id,NEW.id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b088_note_reopen() FROM PUBLIC,anon,authenticated,service_role;
-- The trigger comes before the copy: a reopen that is running now is either copied or noted.
CREATE TRIGGER b088_note_reopen AFTER UPDATE OF status ON public.maintenance_tickets
 FOR EACH ROW WHEN (OLD.status IN ('resolved','closed','cancelled') AND NEW.status NOT IN ('resolved','closed','cancelled'))
 EXECUTE FUNCTION app.b088_note_reopen();
INSERT INTO app.b088_visit_reopens(org_id,ticket_id,reopened_at,choice_required)
 SELECT c.org_id,c.ticket_id,c.reopened_at,NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=c.org_id AND a.ticket_id=c.ticket_id AND a.occurred_at>c.reopened_at)
 FROM app.b097_completions c WHERE c.reopened_at IS NOT NULL;

ALTER TABLE app.b088_visit_events
 ADD COLUMN reopen_id uuid,
 DROP CONSTRAINT b088_visit_events_reason_check,
 ADD CONSTRAINT b088_visit_events_reason_check CHECK (reason IN ('reported','authorisation_withdrawn','reopened')),
 ADD CONSTRAINT b088_visit_events_reopen_check CHECK ((reason='reopened')=(reopen_id IS NOT NULL)),
 ADD CONSTRAINT b088_visit_events_reopen_fkey FOREIGN KEY (org_id,ticket_id,reopen_id)
  REFERENCES app.b088_visit_reopens(org_id,ticket_id,id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX b088_visit_events_one_per_reopen ON app.b088_visit_events(reopen_id) WHERE reopen_id IS NOT NULL;

-- The repair's latest reopen (internal); no row values when it was never reopened.
CREATE FUNCTION app.b088_reopened(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_reopens
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT o FROM app.b088_visit_reopens o WHERE o.org_id=p_org AND o.ticket_id=p_ticket
  ORDER BY o.reopened_at DESC,o.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.b088_reopened(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The tenant's answer that counts now (internal): the one given for the latest reopen, else the latest one.
CREATE FUNCTION app.b088_current_visit(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_events
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND (e.reopen_id=(SELECT o.id FROM app.b088_reopened(p_org,p_ticket) o WHERE o.choice_required)
   OR NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.choice_required))
  ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.b088_current_visit(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b095_blocker(uuid,uuid,text,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7e9d26ffa6eb7015de8baef70c5d5613' THEN RAISE EXCEPTION 'visit reopen: b095_blocker changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_current_visit(p_org,p_ticket) e;$q$);
 IF md5(amended)<>'5cf5ca979569566cac239682e95188c0' THEN RAISE EXCEPTION 'visit reopen: b095_blocker patch failed' USING ERRCODE='23514'; END IF;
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
     AND (r.occurred_at>(SELECT o.reopened_at FROM app.b088_reopened(p_org,p_ticket) o WHERE o.choice_required)) IS NOT FALSE$q$);
 IF md5(amended)<>'497e04c093d2eac49d9fbcac95c561fb' THEN RAISE EXCEPTION 'visit reopen: b088_current_slots patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_time_state(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'0381d9bd0a366553e0418efb7465912b' THEN RAISE EXCEPTION 'visit reopen: b088_time_state changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,
   $q$reopen_at timestamptz; current_job uuid;$q$,
   $q$reopen_at timestamptz; current_job uuid;
 reopened app.b088_visit_reopens; visit app.b088_visit_events;$q$),
   $q$ -- A new visit turn starts at the latest B097 reopen. It is ticket-scoped
 -- so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT max(c.reopened_at) INTO reopen_at FROM app.b097_completions c
  WHERE c.org_id=p_org AND c.ticket_id=p_ticket;
$q$,
   $q$ -- After a reopen a new visit turn starts with the tenant's new answer; before it there is no time. It is
 -- ticket-scoped so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT o.* INTO reopened FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT e.* INTO visit FROM app.b088_current_visit(p_org,p_ticket) e;
 IF reopened.choice_required AND visit.id IS NULL THEN RETURN; END IF;
 reopen_at:=CASE WHEN reopened.choice_required THEN visit.occurred_at ELSE reopened.reopened_at END;
$q$),
   $q$ SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
$q$,
   $q$ choice:=visit.choice;
$q$);
 IF md5(amended)<>'dea81621430e220f3cd46638f2a4efb0' THEN RAISE EXCEPTION 'visit reopen: b088_time_state patch failed' USING ERRCODE='23514'; END IF;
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
 -- The answer after a reopen belongs to a tenant who can open the full repair.
 IF p_reason='reopened' AND NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN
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
  IF t.status::text IN ('resolved','closed','cancelled') OR reopened.choice_required IS NOT TRUE OR visit.id IS NOT NULL THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSE
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 INSERT$q$),
   $q$actor_user_id,actor_contact_id,request_id)
 VALUES (p_org,p_ticket,lease,p_choice,p_slots,p_reason,uid,contact,p_request);$q$,
   $q$actor_user_id,actor_contact_id,request_id,reopen_id)
 VALUES (p_org,p_ticket,lease,p_choice,p_slots,p_reason,uid,contact,p_request,CASE WHEN p_reason='reopened' THEN reopened.id END);$q$);
 IF md5(amended)<>'a6ec84bebf166d81288ad108c2236671' THEN RAISE EXCEPTION 'visit reopen: b088_record_visit patch failed' USING ERRCODE='23514'; END IF;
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
END $patch$;

-- Staff read: which tenants can answer again on a reopened repair that waits for it; NULL otherwise or when OFF. The
-- same admission as app.b095_staff_visit. Names only: the page asks the invitation reader who has joined.
CREATE FUNCTION app.b088_staff_visit_again(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; tenants jsonb;
BEGIN
 IF NOT app.b095_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF t.lease_id IS NULL OR t.status::text IN ('resolved','closed','cancelled')
  OR NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.choice_required)
  OR EXISTS(SELECT 1 FROM app.b088_current_visit(p_org,p_ticket) e WHERE e.id IS NOT NULL) THEN RETURN NULL; END IF;
 -- The people app.tenant_owns_ticket lets open the full repair, whether or not they have joined.
 SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',c.id,'name',c.display_name)
   ORDER BY lp.role::text<>'primary',lp.created_at,lp.id),'[]'::jsonb) INTO tenants
 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=t.lease_id AND lp.role::text IN ('primary','co_tenant')
  AND c.is_tenant AND c.archived_at IS NULL
  AND (c.user_id=t.reported_by_user OR c.id=t.reported_by_contact_id
   OR (t.reported_by_contact_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.contacts x WHERE x.user_id=t.reported_by_user
    AND x.is_tenant AND x.archived_at IS NULL)));
 RETURN jsonb_build_object('leaseId',t.lease_id,'tenants',tenants);
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

COMMIT;

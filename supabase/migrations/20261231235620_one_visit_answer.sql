-- One rule for the tenant's answer about a visit: an answer counts only while its author lives there, and whoever stays can
-- always answer. VEN-29-AC6, TEN-56-AC12, MGT-205-AC1 to AC5, AC8 and AC10 to AC12.
-- * Who lives there is decided in one place, app.b088_lives_there.
-- * Which answer counts is decided in one place, app.b088_answer. The blocker, the slots, the time state and every page read it.
-- * What a tenant writes about a visit passes one check, app.b088_tenant_actor(..., true): whoever has left is refused.
--   Taking back 授權進入 is the exception. It is always possible, without new times, and it also ends a visit that was arranged.
-- * After a reopen the earlier answer, permission and time are history: the tenant answers again. A trigger on the repair's
--   status notes every reopen, whichever page or function did it. A cancelled repair counts only when something still stood.
-- * A repair without an answer that counts asks its tenant, reopened or not ('answered'), also one that staff entered.
-- * Staff may write down what the tenant said by phone ('staff_recorded'): 在家 with at least one slot, never 授權進入, with who
--   wrote it, when, and which tenant it was. The tenant's own change ('changed') and own answer win. It is the same after a
--   reopen, whether or not the tenant has joined.
-- * It also says whose repair it is, unless the repair belongs to somebody who has left, or somebody else has already written,
--   added a photo or answered on it (app.b088_others_took_part): then the repair stays whose it is, and only the answer is
--   stored with the tenant staff spoke with.
-- * A visit that was agreed stays when the person who agreed leaves; the company reads who that was.
-- * A new repair by somebody who has left is refused, on the form and in the LINE group. Their old repairs and messages stay readable.
-- * The older app reads and writes with this schema: every reader it knows keeps its fields.
-- Changed functions, with the body checked by MD5 (owner, grants and settings stay), and where each was last defined:
--   app.b088_tenant_actor, app.b088_current_slots, app.b088_record_visit, app.b088_respond_time: 20261121150000_b088_ten_visit.sql
--     (the last two with the check of 20261231235465_mgt204_cotenant_conversation.sql: the repair is the tenant's own)
--   app.b118_slot_match: 20261203130000_b118_auto_slot_agreement.sql
--   app.rm_reopen_tenant_pending: 20261231090000_rm_reopen.sql
--   app.b088_time_state: 20261231235408_plt77_time_state.sql
--   app.helper_group_reporter: 20261231235550_helper_one_tap.sql
--   app.b095_blocker, app.b095_vendor_visit, app.b095_staff_visit, app.b088_tenant_visits:
--     20261231235320_visit_time_no_estimate.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM 'fd41d85ad70b7d75991b5d68322cee65' THEN RAISE EXCEPTION 'one answer: b088_tenant_actor changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_time_state(uuid,uuid)'::regprocedure)
   IS DISTINCT FROM 'ca325d10016b3e182383bc2be3bfe70b' THEN RAISE EXCEPTION 'one answer: b088_time_state changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[])'::regprocedure)
   IS DISTINCT FROM '044e77a9ff03895ee57d721ddd4cc469' THEN RAISE EXCEPTION 'one answer: b088_record_visit changed' USING ERRCODE='23514'; END IF;
END $preflight$;

-- ---------- Reopens ----------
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
 -- time that was offered since the last reopen, whoever said it. A time can stand without an answer: the tenant accepted it, or by phone.
 IF OLD.status::text='cancelled' AND NOT EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=NEW.org_id AND e.ticket_id=NEW.id
   AND e.reopen_id IS NOT DISTINCT FROM (SELECT o.id FROM app.b088_reopened(NEW.org_id,NEW.id) o))
  AND NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=NEW.org_id AND a.ticket_id=NEW.id AND a.event_kind='vendor_proposed'
   AND (a.occurred_at>(SELECT o.reopened_at FROM app.b088_reopened(NEW.org_id,NEW.id) o)) IS NOT FALSE) THEN
  RETURN NULL; END IF;
 INSERT INTO app.b088_visit_reopens(org_id,ticket_id) VALUES (NEW.org_id,NEW.id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b088_note_reopen() FROM PUBLIC,anon,authenticated,service_role;
-- The trigger comes before the copy: a reopen that is running now is either copied or noted. Every copied reopen asks again:
-- whether a newer time still stands can not be told from the history alone.
CREATE TRIGGER b088_note_reopen AFTER UPDATE OF status ON public.maintenance_tickets
 FOR EACH ROW WHEN (OLD.status IN ('resolved','closed','cancelled') AND NEW.status NOT IN ('resolved','closed','cancelled'))
 EXECUTE FUNCTION app.b088_note_reopen();
INSERT INTO app.b088_visit_reopens(org_id,ticket_id,reopened_at)
 SELECT c.org_id,c.ticket_id,c.reopened_at FROM app.b097_completions c WHERE c.reopened_at IS NOT NULL;
-- Reopens without a vendor's completion are in the repair's timeline: every page that changes a status writes a row there. For
-- repairs that are open now; a finished one is noted when it opens again. A row carries the start of its transaction, so it is
-- never later than what somebody answered after it. The row of a copied completion is the last one before that moment. From
-- cancelled, the rule of app.b088_note_reopen: only when somebody had answered, or a time was offered, since the reopen before.
INSERT INTO app.b088_visit_reopens(org_id,ticket_id,reopened_at)
 SELECT r.org_id,r.ticket_id,r.created_at FROM (SELECT c.org_id,c.ticket_id,c.status_from,c.created_at,
    lag(c.created_at) OVER turn AS earlier,lead(c.created_at) OVER turn AS later FROM public.ticket_comments c
   WHERE c.status_from IN ('resolved','closed','cancelled') AND c.status_to NOT IN ('resolved','closed','cancelled')
   WINDOW turn AS (PARTITION BY c.org_id,c.ticket_id ORDER BY c.created_at,c.id)) r
  JOIN public.maintenance_tickets t ON t.org_id=r.org_id AND t.id=r.ticket_id AND t.status NOT IN ('resolved','closed','cancelled')
  WHERE NOT EXISTS(SELECT 1 FROM app.b097_completions k WHERE k.org_id=r.org_id AND k.ticket_id=r.ticket_id
    AND k.reopened_at>=r.created_at AND (k.reopened_at<r.later) IS NOT FALSE)
   AND (r.status_from<>'cancelled'
    OR EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=r.org_id AND e.ticket_id=r.ticket_id
     AND e.occurred_at<=r.created_at AND (e.occurred_at>r.earlier) IS NOT FALSE)
    OR EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=r.org_id AND a.ticket_id=r.ticket_id
     AND a.event_kind='vendor_proposed' AND a.occurred_at<=r.created_at AND (a.occurred_at>r.earlier) IS NOT FALSE));

-- ---------- What can be stored ----------
-- 'answered': the tenant's own answer to a repair that waited for one. 'staff_recorded': written down by staff, actor_user_id is
-- the staff member and actor_contact_id the tenant they spoke with. 'changed': the tenant's own times instead of those.
ALTER TABLE app.b088_visit_events
 ADD COLUMN reopen_id uuid,
 DROP CONSTRAINT b088_visit_events_reason_check,
 ADD CONSTRAINT b088_visit_events_reason_check
  CHECK (reason IN ('reported','authorisation_withdrawn','join_cancelled','answered','staff_recorded','changed')),
 ADD CONSTRAINT b088_visit_events_recorded_home CHECK (reason NOT IN ('answered','staff_recorded','changed') OR choice='home'),
 ADD CONSTRAINT b088_visit_events_reopen_check CHECK (reopen_id IS NULL OR reason IN ('answered','staff_recorded','changed')),
 -- Somebody who has left takes a permission back without times.
 DROP CONSTRAINT b088_visit_events_check,
 ADD CONSTRAINT b088_visit_events_check
  CHECK (choice='authorised_entry' OR cardinality(slots)>=1 OR reason IN ('join_cancelled','authorisation_withdrawn')),
 ADD CONSTRAINT b088_visit_events_reopen_fkey FOREIGN KEY (org_id,ticket_id,reopen_id)
  REFERENCES app.b088_visit_reopens(org_id,ticket_id,id) ON DELETE RESTRICT;
-- Not unique: after a cancelled join (PLT-77) the same reopen is answered again. That two answers can't stand side by side
-- is decided on the locked repair, in app.b088_record_visit.
CREATE INDEX b088_visit_events_reopen ON app.b088_visit_events(reopen_id) WHERE reopen_id IS NOT NULL;
-- One 「可以」 and one 「換個時間」 for each time and tenant: when the one who asked for other times has left, the tenant who
-- stays answers the same time.
ALTER TABLE app.b088_time_responses
 DROP CONSTRAINT b088_time_responses_appointment_id_response_key,
 ADD CONSTRAINT b088_time_responses_one_each UNIQUE (appointment_id,response,actor_contact_id);

-- ---------- Who lives there ----------
-- Whether this person lives there (internal). NULL contact: whether any tenant or occupant of the lease does.
-- A tenant or occupant on the repair's lease lives there while any lease of that home runs with them on it: this lease, a
-- follow-up of it, or another lease of the same unit or room, whether or not it was made as a renewal of this one.
-- A lease no longer runs once its recorded move-out day has passed, it is ended, terminated or cancelled, or a later lease took
-- its place: a follow-up, or a later one of the same home that runs, or that began after this one's end date. The last day still
-- counts as living there. By the property's calendar. A lease that is only past its end date says nothing, and neither does a
-- later one that has not begun, waits for signatures or was cancelled. Somebody who is only on the later lease has nothing to do
-- with the earlier one.
CREATE FUNCTION app.b088_lives_there(p_org uuid,p_lease uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH RECURSIVE place AS MATERIALIZED (SELECT l.unit_id,l.target_room_id,(clock_timestamp() AT TIME ZONE p.timezone)::date AS day FROM public.leases l
   JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id WHERE l.org_id=p_org AND l.id=p_lease),
 found(id) AS (SELECT l.id FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease UNION
  SELECT n.id FROM found CROSS JOIN place JOIN public.leases n ON n.org_id=p_org AND (n.previous_lease_id=found.id OR (n.unit_id=place.unit_id
    AND (n.target_room_id IS NULL OR place.target_room_id IS NULL OR n.target_room_id=place.target_room_id)))
   WHERE n.status::text NOT IN ('draft','pending_signature','cancelled') AND n.start_date<=place.day),
 home AS MATERIALIZED (SELECT l.id,l.unit_id,l.target_room_id,l.previous_lease_id,l.start_date,l.end_date,l.created_at,
   l.status::text NOT IN ('draft','pending_signature','cancelled') AND l.start_date<=place.day AS begun,
   l.status::text<>'cancelled' AND coalesce(l.terminated_on>=place.day,true) AND coalesce(l.moved_out_on>=place.day,true)
    AND (l.status::text NOT IN ('ended','terminated') OR coalesce(coalesce(l.moved_out_on,l.terminated_on)>=place.day,false)) AS runs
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
REVOKE ALL ON FUNCTION app.b088_lives_there(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The signed-in tenant, for a new repair on this lease.
CREATE FUNCTION app.tenant_lives_there(p_lease uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  WHERE lp.lease_id=p_lease AND c.user_id=auth.uid() AND app.b088_lives_there(lp.org_id,lp.lease_id,c.id))
$$;
REVOKE ALL ON FUNCTION app.tenant_lives_there(uuid) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION app.tenant_lives_there(uuid) TO authenticated;
-- The rule of 20261023150000_repair_records.sql, and the tenant lives there.
ALTER POLICY tenant_ticket_insert ON public.maintenance_tickets WITH CHECK (
 lease_id IS NOT NULL
 AND app.is_lease_tenant(lease_id)
 AND app.tenant_lives_there(lease_id)
 AND reported_by_user = auth.uid()
 AND status = 'open'
 AND assigned_member_id IS NULL
 AND assigned_vendor_contact_id IS NULL
 AND vendor_name IS NULL
 AND estimated_cost_minor IS NULL
 AND final_cost_minor IS NULL
 AND currency IS NULL
 AND cost_bearer = 'undecided'
 AND scheduled_on IS NULL
 AND completed_on IS NULL
 AND expense_id IS NULL
 AND resolved_at IS NULL
 AND closed_at IS NULL
 AND owner_approval = 'not_required'
);

-- Tenant admission (internal), as before, and an occupant too: they report repairs, so they answer about their own. Every
-- caller checks app.tenant_owns_ticket for the repair itself. With p_lock, for a write, the tenant also has to live there; p_may_have_left lets
-- somebody who has left through, only to take 授權進入 back.
CREATE FUNCTION app.b088_tenant_actor(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_lock boolean,p_may_have_left boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=auth.uid(); contact uuid;
BEGIN
 IF uid IS NULL OR p_org IS NULL OR p_session IS NULL OR p_lease IS NULL OR p_env IS NULL OR p_env NOT IN ('live','sandbox')
  OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_lock THEN
  PERFORM 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
   AND s.expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  SELECT c.id INTO contact FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role::text IN ('primary','co_tenant','occupant')
    AND c.user_id=uid AND c.is_tenant AND c.archived_at IS NULL
   ORDER BY c.id LIMIT 1 FOR SHARE OF lp, c;
  IF contact IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text<>'draft' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSE
  PERFORM 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
   AND s.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  SELECT c.id INTO contact FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role::text IN ('primary','co_tenant','occupant')
    AND c.user_id=uid AND c.is_tenant AND c.archived_at IS NULL
   ORDER BY c.id LIMIT 1;
  IF contact IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text<>'draft';
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 END IF;
 -- The one check for everything a tenant writes about a visit: whoever has left is refused.
 IF p_lock AND NOT p_may_have_left AND NOT app.b088_lives_there(p_org,p_lease,contact) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN contact;
END $$;
CREATE OR REPLACE FUNCTION app.b088_tenant_actor(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_lock boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 RETURN app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,p_lock,false);
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean,boolean),app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean)
 FROM PUBLIC,anon,authenticated,service_role;

-- ---------- Which answer counts ----------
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
-- THE answer about the visit (internal): the newest answer or change request, since the last reopen and the last cancelled join,
-- whose author lives there. id NULL: none counts. A permission to enter counts only until anybody says something later, and a
-- permission taken back without times says nothing more. After a cancelled join on a repair that was never reopened, its row
-- stands (at home, no times) until somebody answers.
CREATE FUNCTION app.b088_answer(p_org uuid,p_ticket uuid,OUT id uuid,OUT reason text,OUT choice text,OUT slots text[],
 OUT occurred_at timestamptz,OUT actor_user_id uuid,OUT actor_contact_id uuid,OUT reopen_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH turn AS MATERIALIZED (SELECT t.lease_id,o.id AS reopen_id,o.reopened_at,app.b088_join_cancelled_at(p_org,p_ticket) AS cancelled_at
   FROM public.maintenance_tickets t LEFT JOIN LATERAL app.b088_reopened(p_org,p_ticket) o ON true WHERE t.org_id=p_org AND t.id=p_ticket),
 said AS (
  SELECT e.id,e.reason,e.choice,e.slots,e.occurred_at,e.actor_user_id,e.actor_contact_id,e.reopen_id
   FROM app.b088_visit_events e CROSS JOIN turn WHERE e.org_id=p_org AND e.ticket_id=p_ticket
    AND e.reopen_id IS NOT DISTINCT FROM turn.reopen_id
    AND (e.occurred_at>turn.cancelled_at OR turn.cancelled_at IS NULL OR (e.reason='join_cancelled' AND turn.reopen_id IS NULL))
    AND (e.reason<>'authorisation_withdrawn' OR cardinality(e.slots)>0)
    AND ((e.choice='home' AND e.reason<>'join_cancelled') OR NOT EXISTS(SELECT 1 FROM app.b088_visit_events x
     WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND (x.occurred_at,x.id)>(e.occurred_at,e.id)))
  UNION ALL
  SELECT r.id,'time_change','home',r.slots,r.occurred_at,r.actor_user_id,r.actor_contact_id,turn.reopen_id
   FROM app.b088_time_responses r CROSS JOIN turn WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.response='change_requested'
    AND (r.occurred_at>greatest(turn.reopened_at,turn.cancelled_at)) IS NOT FALSE)
 SELECT said.id,said.reason,said.choice,said.slots,said.occurred_at,said.actor_user_id,said.actor_contact_id,said.reopen_id
  FROM said CROSS JOIN turn
  WHERE CASE WHEN said.reason='join_cancelled' THEN turn.lease_id IS NULL OR app.b088_lives_there(p_org,turn.lease_id,NULL)
   ELSE app.b088_lives_there(p_org,turn.lease_id,said.actor_contact_id) END
  ORDER BY said.occurred_at DESC,said.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.b088_answer(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- 授權進入 that can be taken back (internal): given on a repair that was never reopened, and the last thing anybody said.
CREATE FUNCTION app.b088_entry_open(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT e.choice='authorised_entry' FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
   ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1),false)
  AND NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.id IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION app.b088_entry_open(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The one time-state rule (internal), as before, with the turn and the answers of the rules above.
CREATE OR REPLACE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer app.b088_time_responses; turn_at timestamptz; current_job uuid; cut timestamptz;
 reopened app.b088_visit_reopens; visit app.b088_visit_events; before_at timestamptz;
BEGIN
 state:='none';
 v:=app.b104_current_repair_version(p_org,p_ticket);
 -- A visit turn starts with the first answer of the tenant who answered last. After a reopen there is no time before it; a
 -- repair that was never reopened has one turn, until another tenant answers. A time offered meanwhile survives a
 -- correction. It is ticket-scoped, so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT o.* INTO reopened FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT e.* INTO visit FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
   AND (reopened.id IS NULL OR e.reopen_id=reopened.id) ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1;
 -- A reopen that was copied can already be followed by a 「換個時間」, which has no row of its own there: the turn starts with it.
 IF reopened.id IS NOT NULL AND visit.id IS NULL THEN
  SELECT min(r.occurred_at) INTO turn_at FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket
    AND r.response='change_requested' AND r.occurred_at>greatest(reopened.reopened_at,app.b088_join_cancelled_at(p_org,p_ticket));
  IF turn_at IS NULL THEN RETURN; END IF;
 END IF;
 SELECT max(x.occurred_at) INTO before_at FROM app.b088_visit_events x WHERE x.org_id=p_org AND x.ticket_id=p_ticket
   AND x.occurred_at<visit.occurred_at AND visit.reason<>'join_cancelled'
   AND CASE WHEN x.reason='join_cancelled' THEN reopened.id IS NOT NULL ELSE x.actor_contact_id<>visit.actor_contact_id END;
 IF turn_at IS NULL AND (reopened.id IS NOT NULL OR before_at IS NOT NULL) THEN
  SELECT min(e.occurred_at) INTO turn_at FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
    AND e.reopen_id IS NOT DISTINCT FROM reopened.id AND e.occurred_at>coalesce(before_at,'-infinity');
 END IF;
 -- A time without an estimate counts only for the vendor job that offered it: no version tells two vendors apart.
 IF turn_at IS NOT NULL OR v IS NULL THEN
  SELECT j.id INTO current_job FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=p_ticket AND j.active AND j.revoked_at IS NULL
    AND j.vendor_contact_id=t.assigned_vendor_contact_id;
 END IF;
 SELECT a.* INTO p FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id IS NOT DISTINCT FROM v AND a.event_kind='vendor_proposed'
   AND (turn_at IS NULL OR a.occurred_at>turn_at)
   AND ((turn_at IS NULL AND v IS NOT NULL) OR a.repair_vendor_job_id=current_job)
  ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 -- After a reopen a time also needs an answer whose join was not cancelled when it was offered.
 IF reopened.id IS NOT NULL AND EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND e.reason='join_cancelled' AND e.occurred_at>visit.occurred_at AND e.occurred_at<p.occurred_at) THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id IS NOT DISTINCT FROM v AND (a.occurred_at,a.id)>(p.occurred_at,p.id)
   AND ((turn_at IS NULL AND v IS NOT NULL) OR a.repair_vendor_job_id=current_job)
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
 IF choice='authorised_entry' AND visit.id IS NOT NULL THEN state:=CASE WHEN cut IS NULL THEN 'informed' ELSE 'agreed' END; RETURN; END IF;
 SELECT r.* INTO answer FROM app.b088_time_responses r
  WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=p.id
   AND (turn_at IS NULL OR r.occurred_at>turn_at) ORDER BY r.occurred_at DESC, r.id DESC LIMIT 1;
 -- What was agreed stays, also when the person who agreed has left. Other times count while the person who asked for them
 -- lives there; after that the time is a question for whoever stays, never agreed again by itself.
 state:=CASE WHEN answer.response='accepted' THEN 'agreed' WHEN answer.response='change_requested'
   AND app.b088_lives_there(p_org,(SELECT t.lease_id FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket),answer.actor_contact_id)
  THEN 'waiting' ELSE 'question' END;
 -- B-095 addition (E2): a phone agreement on P reads as agreed until the tenant's own 「換個時間」.
 IF state='question' AND answer.id IS NULL AND EXISTS (SELECT 1 FROM app.b095_time_agreements g
  WHERE g.org_id=p_org AND g.ticket_id=p_ticket AND g.appointment_id=p.id
   AND (turn_at IS NULL OR g.recorded_at>turn_at)) THEN state:='agreed'; END IF;
 -- B118: the separately recorded slot basis agrees P, but a later tenant
 -- request to change time still wins. No tenant actor or accepted answer minted.
 IF state='question' AND answer.id IS NULL AND EXISTS(SELECT 1 FROM app.b118_slot_agreements a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id IS NOT DISTINCT FROM v AND a.appointment_id=p.id AND a.agreed_start=p.proposed_start
   AND (turn_at IS NULL OR a.recorded_at>turn_at)) THEN
  state:='agreed'; END IF;
 -- Somebody answered, and everybody who did has left: the question is over.
 IF (cut IS NOT NULL AND state<>'agreed') OR (state='question' AND (visit.id IS NOT NULL OR answer.id IS NOT NULL OR reopened.id IS NOT NULL)
   AND NOT EXISTS(SELECT 1 FROM app.b088_answer(p_org,p_ticket) e WHERE e.id IS NOT NULL)) THEN
  state:='none'; appointment_id:=NULL; version_id:=NULL; start_at:=NULL; end_at:=NULL; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether an open repair waits for the tenant (internal), reopened or not: no answer counts, no time is offered, and no agreed
-- visit is still ahead.
CREATE FUNCTION app.b088_waits(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id IS NOT NULL
   AND t.status::text NOT IN ('resolved','closed','cancelled'))
  AND NOT EXISTS(SELECT 1 FROM app.b088_answer(p_org,p_ticket) e WHERE e.id IS NOT NULL AND e.reason<>'join_cancelled')
  AND EXISTS(SELECT 1 FROM app.b088_time_state(p_org,p_ticket) s WHERE s.state='none'
   OR (s.state IN ('agreed','informed') AND coalesce(s.end_at,s.start_at)<=clock_timestamp()))
$$;
REVOKE ALL ON FUNCTION app.b088_waits(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
-- The same, after a reopen (internal).
CREATE FUNCTION app.b088_waits_again(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.id IS NOT NULL) AND app.b088_waits(p_org,p_ticket)
$$;
REVOKE ALL ON FUNCTION app.b088_waits_again(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The answer that counts, when the company recorded it (internal).
CREATE FUNCTION app.b088_staff_recorded(p_org uuid,p_ticket uuid) RETURNS app.b088_visit_events
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e FROM app.b088_visit_events e WHERE e.reason='staff_recorded' AND e.id=(SELECT a.id FROM app.b088_answer(p_org,p_ticket) a)
$$;
REVOKE ALL ON FUNCTION app.b088_staff_recorded(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
-- Whether the company recorded that answer with another tenant than this one (internal). It says when the vendor can come; the
-- tenant whose repair it is didn't say it. They read no answer of their own, are asked, and what they choose wins.
CREATE FUNCTION app.b088_recorded_with_another(p_org uuid,p_ticket uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b088_staff_recorded(p_org,p_ticket) e WHERE e.actor_contact_id<>p_contact)
$$;
REVOKE ALL ON FUNCTION app.b088_recorded_with_another(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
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
-- Writer, as before. New: 'answered' (the repair waited for an answer, or the company wrote one down meanwhile; it belongs to the
-- latest reopen, if any) and 'changed' (instead of the times the company wrote down).
CREATE OR REPLACE FUNCTION app.b088_record_visit(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_reason text,p_choice text,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=auth.uid(); lease uuid; contact uuid; t public.maintenance_tickets; prior app.b088_visit_events;
 reopened app.b088_visit_reopens; stays boolean; answered uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
 IF p_ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.lease_id INTO lease FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF lease IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 contact:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,lease,true,coalesce(p_reason='authorisation_withdrawn',false));
 SELECT x.* INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 IF t.id IS NULL OR t.lease_id IS DISTINCT FROM lease THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
  AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- The answer belongs to the tenant whose repair it is (PLT-60-AC14f-4).
 IF NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 stays:=app.b088_lives_there(p_org,lease,contact);
 IF p_request IS NULL OR p_reason IS NULL OR p_choice IS NULL OR NOT app.b088_slots_ok(p_slots) THEN
  RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT o.* INTO reopened FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT e.* INTO prior FROM app.b088_visit_events e WHERE e.actor_user_id=uid AND e.request_id=p_request;
 IF prior.id IS NOT NULL THEN
  IF prior.org_id=p_org AND prior.ticket_id=p_ticket AND prior.reason=p_reason AND prior.choice=p_choice
   AND (prior.slots=p_slots OR (p_reason='authorisation_withdrawn' AND prior.slots='{}'))
  THEN
   -- Sent again after another reopen: that answer no longer counts, so the page shows what it asks now.
   IF p_reason IN ('answered','changed') AND prior.reopen_id IS DISTINCT FROM reopened.id THEN
    RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
   RETURN '{"status":"recorded","replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 IF p_reason='reported' THEN
  IF p_choice NOT IN ('home','authorised_entry') OR (p_choice='home' AND cardinality(p_slots)=0) THEN
   RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF t.status::text<>'open' OR t.reported_by_user IS DISTINCT FROM uid OR reopened.id IS NOT NULL
   OR EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket) THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSIF p_reason='authorisation_withdrawn' THEN
  -- Whoever lives there says when they are home instead. Nobody has to give times for a home they left, and none are kept.
  IF p_choice<>'home' OR (stays AND cardinality(p_slots)=0) THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF NOT stays THEN p_slots:='{}'; END IF;
  IF t.status::text IN ('resolved','closed','cancelled') OR NOT app.b088_entry_open(p_org,p_ticket) THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSIF p_reason IN ('answered','changed') THEN
  IF p_choice<>'home' OR cardinality(p_slots)=0 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  -- When the company wrote an answer down while the tenant had the question open, the tenant's own answer still wins.
  IF NOT (app.b088_answer_changeable(p_org,p_ticket) OR (p_reason='answered' AND app.b088_waits(p_org,p_ticket))) THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  answered:=reopened.id;
 ELSE
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id,reopen_id)
 VALUES (p_org,p_ticket,lease,p_choice,p_slots,p_reason,uid,contact,p_request,answered);
 RETURN '{"status":"recorded","replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[]) TO service_role;

-- Everybody else reads app.b088_answer in place of the latest row. The LINE group takes repairs only from who lives there.
DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b095_vendor_visit(text,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7540c8d9891b702e3c7c8987da6a6515' THEN RAISE EXCEPTION 'one answer: b095_vendor_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=j.org_id AND e.ticket_id=j.ticket_id
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_answer(j.org_id,j.ticket_id) e;$q$);
 IF md5(amended)<>'c5543f4ee80a54c6e39e4f7f0d6229ea' THEN RAISE EXCEPTION 'one answer: b095_vendor_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'3ec44d7ff2df302dc3a572f0406d0a5d' THEN RAISE EXCEPTION 'one answer: b095_staff_visit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,
   $q$st record; ev app.b088_visit_events;$q$,
   $q$st record; ev record;$q$),
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_answer(p_org,p_ticket) e;$q$);
 IF md5(amended)<>'61bfd1fd51123512ba9c675a43c42653' THEN RAISE EXCEPTION 'one answer: b095_staff_visit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b118_slot_match(uuid,uuid,timestamptz)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'a69d54095b89c1ebee7cff2dde05be80' THEN RAISE EXCEPTION 'one answer: b118_slot_match changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_answer(p_org,p_ticket) e;$q$);
 IF md5(amended)<>'0d55cb8ad9bb3eb0acb8b96e619cf29a' THEN RAISE EXCEPTION 'one answer: b118_slot_match patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'21a676b4384e4a3a60fa7cb8d215e12b' THEN RAISE EXCEPTION 'one answer: b088_tenant_visits changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(body,
   $q$DECLARE result jsonb;$q$,
   $q$DECLARE result jsonb; me uuid; stays boolean;$q$),
   $q$ PERFORM app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
$q$,
   $q$ -- Somebody who has left keeps a visit that was arranged, to read. The answer and the question are no longer theirs.
 me:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false); stays:=app.b088_lives_there(p_org,p_lease,me);
$q$),
   $q$to_jsonb(app.b088_current_slots(p_org,t.id))$q$,
   $q$coalesce(to_jsonb(v.slots),'[]'::jsonb)$q$),
   $q$'auto_slot',CASE WHEN s.state='agreed' THEN$q$,
   $q$'auto_slot',CASE WHEN s.state='agreed' AND NOT app.b088_recorded_with_another(t.org_id,t.id,me) THEN$q$),
   $q$'state',s.state,$q$,
   $q$'state',CASE WHEN NOT stays AND s.state IN ('question','waiting') THEN 'none' ELSE s.state END,$q$),
   $q$CASE WHEN s.state IN ('question','agreed') THEN s.appointment_id END$q$,
   $q$CASE WHEN s.state='agreed' OR (stays AND s.state='question') THEN s.appointment_id END$q$),
   $q$'start',CASE WHEN s.state IN ('question','informed','agreed')$q$,
   $q$'start',CASE WHEN (stays OR s.state<>'question') AND s.state IN ('question','informed','agreed')$q$),
   $q$'end',CASE WHEN s.state IN ('question','informed','agreed')$q$,
   $q$'end',CASE WHEN (stays OR s.state<>'question') AND s.state IN ('question','informed','agreed')$q$),
   $q$'proposal_reason',CASE WHEN s.state='question'$q$,
   $q$'proposal_reason',CASE WHEN stays AND s.state='question'$q$),
   $q$(SELECT e.choice,e.slots,e.occurred_at FROM app.b088_visit_events e
   WHERE e.org_id=t.org_id AND e.ticket_id=t.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) v ON true$q$,
   $q$(SELECT e.choice,e.slots,e.occurred_at FROM app.b088_answer(t.org_id,t.id) e
   WHERE stays AND NOT app.b088_recorded_with_another(t.org_id,t.id,me)) v ON true$q$),
   $q$AND t.id=ANY(p_tickets);$q$,
   $q$AND t.id=ANY(p_tickets)
  AND coalesce(app.tenant_owns_ticket(t.id),false);$q$);
 IF md5(amended)<>'95bd2538cf0ce2013ff3eb330f9e1f70' THEN RAISE EXCEPTION 'one answer: b088_tenant_visits patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'02d2f5fad599b4122bf378ed0de594e0' THEN RAISE EXCEPTION 'one answer: rm_reopen_tenant_pending changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$OR NOT coalesce((SELECT c.reopened_at IS NOT NULL FROM app.b097_completions c
    WHERE c.org_id=p_org AND c.ticket_id=p_ticket ORDER BY c.closed_at DESC,c.id DESC LIMIT 1),false)$q$,
   $q$OR NOT EXISTS(SELECT 1 FROM app.b088_reopened(p_org,p_ticket) o WHERE o.id IS NOT NULL)$q$);
 IF md5(amended)<>'fc6d3ce2de60a850509c547ffc8f86c1' THEN RAISE EXCEPTION 'one answer: rm_reopen_tenant_pending patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.mgt204_shared_repairs(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7d8441e9d98025a6e849f2f7fbc9aa34' THEN RAISE EXCEPTION 'one answer: mgt204_shared_repairs changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$AND (SELECT c.reopened_at IS NOT NULL FROM app.b097_completions c WHERE c.org_id = t.org_id AND c.ticket_id = t.id
            ORDER BY c.closed_at DESC, c.id DESC LIMIT 1)$q$,
   $q$AND EXISTS (SELECT 1 FROM app.b088_reopened(t.org_id, t.id) o WHERE o.id IS NOT NULL)$q$);
 IF md5(amended)<>'f0a34f87c172a6cbfb2573476e18b1d8' THEN RAISE EXCEPTION 'one answer: mgt204_shared_repairs patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.helper_group_reporter(uuid,text,text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'4e6944dcadd85e19e7d7bf8b32e1c5fa' THEN RAISE EXCEPTION 'one answer: helper_group_reporter changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$AND t.contact IS NOT NULL$q$,
   $q$AND t.contact IS NOT NULL
  AND app.b088_lives_there(s.org_id,s.lease_id,t.contact)$q$);
 IF md5(amended)<>'f34d348d952e3b1cc5c5035e7bac2e20' THEN RAISE EXCEPTION 'one answer: helper_group_reporter patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[])'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'713694c2c646d2aa09131b9a04755a38' THEN RAISE EXCEPTION 'one answer: b088_respond_time changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_answer(p_org,p_ticket) e;$q$);
 IF md5(amended)<>'5b3ab06a6f798bccdc6fb63a1185ee2a' THEN RAISE EXCEPTION 'one answer: b088_respond_time patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b095_blocker(uuid,uuid,text,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'7e9d26ffa6eb7015de8baef70c5d5613' THEN RAISE EXCEPTION 'one answer: b095_blocker changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$ FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;$q$,
   $q$ FROM app.b088_answer(p_org,p_ticket) e;$q$);
 IF md5(amended)<>'b80937d49739398aacf8d59250ce7ec4' THEN RAISE EXCEPTION 'one answer: b095_blocker patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b088_current_slots(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'abbca4f16a61119e8bb0020716e5d209' THEN RAISE EXCEPTION 'one answer: b088_current_slots changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,
   $q$
 SELECT coalesce((SELECT x.slots FROM (
   SELECT e.slots,e.occurred_at,e.id FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
   UNION ALL
   SELECT r.slots,r.occurred_at,r.id FROM app.b088_time_responses r
    WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.response='change_requested'
  ) x ORDER BY x.occurred_at DESC, x.id DESC LIMIT 1),'{}'::text[])
$q$,
   $q$
 SELECT coalesce((SELECT e.slots FROM app.b088_answer(p_org,p_ticket) e),'{}'::text[])
$q$);
 IF md5(amended)<>'23918d6247e23c6efde5a7e1c25e25c8' THEN RAISE EXCEPTION 'one answer: b088_current_slots patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

-- ---------- Whose repair it is ----------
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

-- Whether staff entered this repair (internal): its reporter has a seat in the company.
CREATE FUNCTION app.b088_entered_by_staff(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t JOIN public.organizations o ON o.id=t.org_id
  JOIN public.org_members m ON m.org_id=coalesce(o.live_org_id,o.id) AND m.user_id=t.reported_by_user
  WHERE t.org_id=p_org AND t.id=p_ticket)
$$;
REVOKE ALL ON FUNCTION app.b088_entered_by_staff(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whose repair it is (internal): NULL while nobody has said so. That is a repair without a tenant, and one that staff
-- entered whose tenant was filled in by default: no answer of that tenant yet, and staff have not named anybody.
CREATE FUNCTION app.b088_repair_tenant(p_org uuid,p_ticket uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT t.reported_by_contact_id FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket
  AND (EXISTS(SELECT 1 FROM app.b088_repair_named n WHERE n.org_id=t.org_id AND n.ticket_id=t.id)
   OR EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=t.org_id AND e.ticket_id=t.id AND e.reason<>'join_cancelled'
    AND e.actor_contact_id=t.reported_by_contact_id AND (e.reason='staff_recorded' OR e.occurred_at>coalesce(app.b088_join_cancelled_at(p_org,p_ticket),'-infinity')))
   OR NOT app.b088_entered_by_staff(p_org,p_ticket)
   -- A staff member who is this tenant too: their own repair, except to themselves.
   OR (t.reported_by_user IS DISTINCT FROM auth.uid() AND EXISTS(SELECT 1 FROM public.contacts c
    WHERE c.org_id=t.org_id AND c.id=t.reported_by_contact_id AND c.user_id=t.reported_by_user)))
$$;
REVOKE ALL ON FUNCTION app.b088_repair_tenant(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
-- Whether the repair belongs to a tenant who has left (internal): the one it names, or the tenant who reported it when it names
-- nobody. It is never handed to another tenant, who can still be asked by phone when the vendor may come.
CREATE FUNCTION app.b088_tenant_left(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT bool_and(NOT app.b088_lives_there(t.org_id,t.lease_id,c.id)) FROM public.maintenance_tickets t
  JOIN public.contacts c ON c.org_id=t.org_id AND CASE WHEN t.reported_by_contact_id IS NOT NULL THEN c.id=t.reported_by_contact_id
   ELSE c.user_id=t.reported_by_user AND c.is_tenant AND c.archived_at IS NULL AND NOT app.b088_entered_by_staff(p_org,p_ticket) END
  WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id IS NOT NULL),false)
$$;
REVOKE ALL ON FUNCTION app.b088_tenant_left(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether another tenant than this one has already written, added a photo or answered on the repair (internal). The repair then
-- never becomes this tenant's: what the others sent was not meant for them. Counted by the person who sent it, also when their
-- join was cancelled since. Somebody who works for the company writes as staff.
CREATE FUNCTION app.b088_others_took_part(p_org uuid,p_ticket uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
   AND e.reason<>'join_cancelled' AND e.actor_contact_id<>p_contact)
  OR EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.actor_contact_id<>p_contact)
  OR EXISTS(SELECT 1 FROM (
    SELECT c.author_user_id AS sender FROM public.ticket_comments c
     WHERE c.org_id=p_org AND c.ticket_id=p_ticket AND c.body IS NOT NULL AND NOT c.is_internal
    UNION SELECT f.uploaded_by FROM public.ticket_attachments a JOIN public.files f ON f.org_id=a.org_id AND f.id=a.file_id
     WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND NOT a.is_internal) sent
   WHERE sent.sender IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM public.contacts own WHERE own.org_id=p_org AND own.id=p_contact AND own.user_id=sent.sender)
    AND NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.org_members m ON m.org_id=coalesce(o.live_org_id,o.id)
     WHERE o.id=p_org AND m.user_id=sent.sender)
    AND (EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org AND c.user_id=sent.sender AND c.is_tenant)
     OR EXISTS(SELECT 1 FROM app.plt77_join_cancellations x WHERE x.org_id=p_org AND x.user_id=sent.sender)))
$$;
REVOKE ALL ON FUNCTION app.b088_others_took_part(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whose repair it is, or can be (internal): that tenant, else the lease's tenants, the primary one first. The people
-- app.tenant_owns_ticket lets open the full repair, whether or not they have joined, and only who still lives there
-- (app.b088_lives_there). When the repair belongs to somebody who has left: the lease's tenants who still live there. A staff
-- member who entered it and is also somebody's tenant counts as staff.
CREATE FUNCTION app.b088_repair_tenants(p_org uuid,p_ticket uuid) RETURNS TABLE(contact_id uuid,name text,n bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH named AS MATERIALIZED (SELECT app.b088_repair_tenant(p_org,p_ticket) AS id,app.b088_tenant_left(p_org,p_ticket) AS gone)
 SELECT c.id,c.display_name,row_number() OVER (ORDER BY lp.role::text<>'primary',lp.created_at,lp.id)
 FROM public.maintenance_tickets t CROSS JOIN named
 JOIN public.lease_parties lp ON lp.org_id=t.org_id AND lp.lease_id=t.lease_id
 JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
 WHERE t.org_id=p_org AND t.id=p_ticket AND app.b088_lives_there(t.org_id,t.lease_id,c.id) AND (c.id=named.id
  OR (lp.role::text IN ('primary','co_tenant') AND (named.gone OR (named.id IS NULL AND (t.reported_by_contact_id IS NOT NULL
   OR c.user_id=t.reported_by_user OR app.b088_entered_by_staff(p_org,p_ticket)
   OR NOT EXISTS(SELECT 1 FROM public.contacts x WHERE x.user_id=t.reported_by_user AND x.is_tenant AND x.archived_at IS NULL))))))
$$;
REVOKE ALL ON FUNCTION app.b088_repair_tenants(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether staff may write the answer down now (internal), shared by the page and the write; both also need somebody in
-- app.b088_repair_tenants. Only while no tenant's own answer counts, and no agreed visit is ahead. Whether the tenant
-- has joined makes no difference, also after a reopen (MGT-205-AC8).
CREATE FUNCTION app.b088_staff_may_record(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id IS NOT NULL
   AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold'))
  AND NOT EXISTS(SELECT 1 FROM app.b088_answer(p_org,p_ticket) e WHERE e.id IS NOT NULL AND e.reason NOT IN ('staff_recorded','join_cancelled'))
  AND ((SELECT s.state FROM app.b088_time_state(p_org,p_ticket) s) NOT IN ('agreed','informed') OR app.b088_waits(p_org,p_ticket))
$$;
REVOKE ALL ON FUNCTION app.b088_staff_may_record(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- 記下租客的回覆 (MGT-205-AC1, AC2, AC5): an admin or manager seat whose authority includes tickets.update. Everything is
-- decided on the locked repair, so a tenant who answers at the same moment wins or is seen. One audit row, without a name.
-- p_reopen: the latest reopen when the form was opened, NULL for a repair that was never reopened; another one is refused.
-- p_slots NULL: only say whose repair it is (「尚未詢問租客」 on the new-repair form); nothing is known about the visit.
CREATE FUNCTION app.b088_staff_record_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_contact uuid,p_reopen uuid,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; t public.maintenance_tickets; prior app.b088_visit_events; tenant uuid; people bigint; reopen uuid; stays boolean;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() OR t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 IF p_request IS NULL OR (p_slots IS NOT NULL AND (NOT app.b088_slots_ok(p_slots) OR cardinality(p_slots)=0)) THEN
  RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT o.id INTO reopen FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT e.* INTO prior FROM app.b088_visit_events e WHERE e.actor_user_id=actor AND e.request_id=p_request;
 IF prior.id IS NOT NULL THEN
  IF prior.org_id=p_org AND prior.ticket_id=p_ticket AND prior.reason='staff_recorded' AND prior.slots=p_slots
   AND (p_contact IS NULL OR p_contact=prior.actor_contact_id) AND prior.reopen_id IS NOT DISTINCT FROM p_reopen
  THEN
   -- Sent again after another reopen: that answer no longer counts, so the page shows what it asks now.
   IF reopen IS DISTINCT FROM p_reopen THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
   RETURN '{"status":"recorded","replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 IF reopen IS DISTINCT FROM p_reopen THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 -- Everybody it could belong to stays on the lease and unarchived until this is saved.
 PERFORM 1 FROM app.b088_repair_tenants(p_org,p_ticket) r
  JOIN public.lease_parties lp ON lp.org_id=p_org AND lp.lease_id=t.lease_id AND lp.contact_id=r.contact_id
  JOIN public.contacts c ON c.org_id=p_org AND c.id=r.contact_id ORDER BY c.id FOR SHARE OF lp,c;
 IF t.lease_id IS NULL OR NOT app.b088_staff_may_record(p_org,p_ticket) THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 SELECT count(*) INTO people FROM app.b088_repair_tenants(p_org,p_ticket);
 IF people=0 THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 -- With two or more people it could belong to, somebody has to say whose it is.
 IF p_contact IS NULL AND people>1 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT r.contact_id INTO tenant FROM app.b088_repair_tenants(p_org,p_ticket) r WHERE p_contact IS NULL OR r.contact_id=p_contact;
 IF tenant IS NULL THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 -- The repair of somebody who has left stays theirs: the person who was asked doesn't get to see it (MGT-205-AC12).
 -- So does a repair that another tenant already wrote, added a photo or answered on: what they sent stays with who could read it.
 stays:=app.b088_tenant_left(p_org,p_ticket);
 IF NOT stays AND t.reported_by_contact_id IS DISTINCT FROM tenant AND app.b088_others_took_part(p_org,p_ticket,tenant) THEN
  -- Without an answer there would be nothing to store.
  IF p_slots IS NULL THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  stays:=true; END IF;
 IF NOT stays THEN UPDATE public.maintenance_tickets SET reported_by_contact_id=tenant
  WHERE org_id=p_org AND id=p_ticket AND reported_by_contact_id IS DISTINCT FROM tenant; END IF;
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
  jsonb_build_object('tenantContactId',CASE WHEN stays THEN t.reported_by_contact_id ELSE tenant END,'askedContactId',tenant,'slots',to_jsonb(p_slots))
   ||CASE WHEN reopen IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('askedBy','phone','reopenId',reopen) END,p_request::text);
 RETURN '{"status":"recorded","replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[]) TO service_role;
-- ---------- What the company reads ----------
-- Who agreed to the visit that is still ahead (internal): the tenant who said 「可以」, else whose answer it rested on when it was
-- agreed by phone or by a slot, or who gave the permission. NULL: no such visit, or nobody answered.
CREATE FUNCTION app.b088_agreed_by(p_org uuid,p_ticket uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT r.actor_contact_id FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.ticket_id=p_ticket
    AND r.appointment_id=s.appointment_id AND r.response='accepted' ORDER BY r.occurred_at DESC,r.id DESC LIMIT 1),
  (SELECT x.actor_contact_id FROM (
    SELECT e.actor_contact_id,e.occurred_at,e.id FROM app.b088_visit_events e
     WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason<>'join_cancelled'
    UNION ALL SELECT r.actor_contact_id,r.occurred_at,r.id FROM app.b088_time_responses r
     WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.response='change_requested') x
   WHERE x.occurred_at<=coalesce((SELECT max(g.recorded_at) FROM app.b095_time_agreements g WHERE g.org_id=p_org AND g.ticket_id=p_ticket
      AND g.appointment_id=s.appointment_id),(SELECT max(g.recorded_at) FROM app.b118_slot_agreements g WHERE g.org_id=p_org
      AND g.ticket_id=p_ticket AND g.appointment_id=s.appointment_id),'infinity')
   ORDER BY x.occurred_at DESC,x.id DESC LIMIT 1))
 FROM app.b088_time_state(p_org,p_ticket) s
 WHERE s.state IN ('agreed','informed') AND coalesce(s.end_at,s.start_at)>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION app.b088_agreed_by(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Whether a tenant lives in the repair's home now, on any lease that has begun (internal).
CREATE FUNCTION app.b088_home_lived_in(p_org uuid,p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.maintenance_tickets t JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  JOIN public.leases l ON l.org_id=t.org_id AND l.property_id=t.property_id AND l.unit_id=t.unit_id
   AND (t.room_id IS NULL OR l.target_room_id IS NULL OR l.target_room_id=t.room_id)
   AND l.status::text NOT IN ('draft','pending_signature','cancelled') AND l.start_date<=(clock_timestamp() AT TIME ZONE p.timezone)::date
  WHERE t.org_id=p_org AND t.id=p_ticket AND app.b088_lives_there(p_org,l.id,NULL))
$$;
REVOKE ALL ON FUNCTION app.b088_home_lived_in(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The company's repair page. NULL: OFF or no lease.
-- tenants: whom the answer can be about; joined: which of them have an account; canRecord: whether staff may write it down.
-- waits: no answer counts; reopened: the same, after a reopen. reopenId: the latest reopen, which the form sends back.
-- recorded: the times staff wrote down, with whom they spoke. withdrawn: the last thing said was taking 授權進入 back.
-- tenantLeft: the repair belongs to somebody who has left; the tenants in the list can be asked, but don't see it.
-- agreedByLeft: the visit ahead was agreed by somebody who has left, and whether somebody lives there now.
CREATE FUNCTION app.b088_staff_answer(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; e app.b088_visit_events; tenants jsonb; joined jsonb; reopen uuid; last app.b088_visit_events; agreed uuid;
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
 SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',r.contact_id,'name',r.name) ORDER BY r.n),'[]'::jsonb),
   coalesce(jsonb_agg(r.contact_id ORDER BY r.n) FILTER (WHERE app.mgt172_contact_joined(p_org,r.contact_id)),'[]'::jsonb) INTO tenants,joined
  FROM app.b088_repair_tenants(p_org,p_ticket) r;
 SELECT x.* INTO last FROM app.b088_visit_events x WHERE x.org_id=p_org AND x.ticket_id=p_ticket
   AND reopen IS NULL ORDER BY x.occurred_at DESC,x.id DESC LIMIT 1;
 agreed:=app.b088_agreed_by(p_org,p_ticket);
 IF app.b088_lives_there(p_org,t.lease_id,agreed) THEN agreed:=NULL; END IF;
 RETURN jsonb_build_object('leaseId',t.lease_id,'tenants',tenants,'joined',joined,'waits',app.b088_waits(p_org,p_ticket),
  'tenantLeft',app.b088_tenant_left(p_org,p_ticket),
  'withdrawn',CASE WHEN last.reason='authorisation_withdrawn' THEN jsonb_build_object('at',last.occurred_at,
   'name',(SELECT c.display_name FROM public.contacts c WHERE c.org_id=p_org AND c.id=last.actor_contact_id)) END,
  'agreedByLeft',CASE WHEN agreed IS NOT NULL THEN jsonb_build_object('livedIn',app.b088_home_lived_in(p_org,p_ticket),
   'name',(SELECT c.display_name FROM public.contacts c WHERE c.org_id=p_org AND c.id=agreed)) END,
  'canRecord',jsonb_array_length(tenants)>0 AND app.b088_staff_may_record(p_org,p_ticket),
  'reopenId',reopen,'reopened',app.b088_waits_again(p_org,p_ticket),
  'recorded',CASE WHEN e.id IS NOT NULL THEN jsonb_build_object('slots',to_jsonb(e.slots),'at',e.occurred_at,
   'name',(SELECT c.display_name FROM public.contacts c WHERE c.org_id=p_org AND c.id=e.actor_contact_id),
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
 RETURN (WITH lease AS MATERIALIZED (SELECT l.id FROM public.leases l WHERE l.org_id=p_org AND l.status::text NOT IN ('draft','cancelled')),
  people AS (SELECT lease.id,jsonb_agg(jsonb_build_object('contactId',c.id,'name',c.display_name)
    ORDER BY lp.role::text<>'primary',lp.created_at,lp.id) AS list
   FROM lease JOIN public.lease_parties lp ON lp.org_id=p_org AND lp.lease_id=lease.id AND lp.role::text IN ('primary','co_tenant')
   JOIN public.contacts c ON c.org_id=p_org AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
   WHERE app.b088_lives_there(p_org,lease.id,c.id) GROUP BY lease.id)
  SELECT coalesce(jsonb_object_agg(people.id,people.list),'{}'::jsonb) FROM people);
END $$;
REVOKE ALL ON FUNCTION app.b088_lease_tenants(uuid,uuid,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_lease_tenants(uuid,uuid,text,uuid,boolean) TO service_role;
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
  AND app.b088_lives_there(p_org,t.lease_id,c.id)
  AND (c.user_id=t.reported_by_user OR c.id=t.reported_by_contact_id
   OR (t.reported_by_contact_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.contacts x WHERE x.user_id=t.reported_by_user
    AND x.is_tenant AND x.archived_at IS NULL)));
 RETURN jsonb_build_object('leaseId',t.lease_id,'tenants',tenants);
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid) TO service_role;
-- ---------- What the tenant reads and writes ----------
-- What the repair page asks this tenant; NULL when OFF or when this tenant can't open the full repair.
-- waits: this tenant gave no answer that counts, and can give one (reopenId: the latest reopen, NULL when it was never reopened).
-- mayWithdraw: 授權進入 stands and can be taken back, also by somebody who has left (livesThere false: without new times).
-- byStaff: staff entered the repair.
CREATE FUNCTION app.b088_tenant_ask(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE me uuid; stays boolean; t public.maintenance_tickets; reopen uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 me:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false); stays:=app.b088_lives_there(p_org,p_lease,me);
 -- Read first: after a reopen in between, the form carries the older one and is refused.
 SELECT o.id INTO reopen FROM app.b088_reopened(p_org,p_ticket) o;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket AND x.lease_id=p_lease;
 IF t.id IS NULL OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('waits',stays AND (app.b088_waits(p_org,p_ticket)
   OR (app.b088_recorded_with_another(p_org,p_ticket,me) AND app.b088_answer_changeable(p_org,p_ticket))),'reopenId',reopen,'livesThere',stays,
  'mayWithdraw',t.status::text NOT IN ('resolved','closed','cancelled') AND app.b088_entry_open(p_org,p_ticket),
  'byStaff',app.b088_entered_by_staff(p_org,p_ticket));
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_ask(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_tenant_ask(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;

-- The tenant's repair page: the times the company recorded with this tenant, and whether they can be changed. NULL: OFF or none.
CREATE FUNCTION app.b088_tenant_recorded(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b088_visit_events; contact uuid;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 contact:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 IF NOT EXISTS(SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket AND t.lease_id=p_lease)
  OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO e FROM app.b088_staff_recorded(p_org,p_ticket) x;
 IF e.id IS NULL OR e.actor_contact_id<>contact OR NOT app.b088_lives_there(p_org,p_lease,contact) THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('slots',to_jsonb(e.slots),'canChange',app.b088_answer_changeable(p_org,p_ticket),'reopenId',e.reopen_id);
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;
-- The forms carry the reopen they were opened for; NULL: the repair was never reopened. The write runs with its own checks
-- and locks first. When the repair, locked by then, has another latest reopen, the write is taken back and refused.
CREATE FUNCTION app.b088_choose_again(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_reopen uuid,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b088_record_visit(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,p_request,'answered','home',p_slots);
 IF answer->>'status'='recorded' AND NOT EXISTS(SELECT 1 FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  AND e.actor_user_id=auth.uid() AND e.request_id=p_request AND e.reopen_id IS NOT DISTINCT FROM p_reopen) THEN
  RAISE EXCEPTION 'visit reopen: another reopen' USING ERRCODE='VR001'; END IF;
 RETURN answer;
EXCEPTION WHEN SQLSTATE 'VR001' THEN RETURN '{"status":"rejected_conflict"}'::jsonb;
END $$;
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
CREATE FUNCTION app.b088_vendor_phone(p_token_hash text,p_env_v2 boolean,p_request uuid,p_start timestamptz,p_reopen uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE answer jsonb;
BEGIN
 answer:=app.b095_vendor_record_phone(p_token_hash,p_env_v2,p_request,p_start);
 IF answer->>'status'='recorded' AND app.b088_vendor_reopen(p_token_hash) IS DISTINCT FROM p_reopen THEN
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
 IF answer->>'status'='recorded' AND app.b088_staff_reopen(p_org,p_ticket) IS DISTINCT FROM p_reopen THEN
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

-- ---------- What the vendor reads ----------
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
COMMIT;

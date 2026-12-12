-- RM-REOPEN: MGT-146-AC3/4/5, VEN-29-AC2/5, screens rows 989–990.
-- No data rewrite, no notification/outbound change. Existing B097 writer is unchanged.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_time_state(uuid,uuid)'::regprocedure)
   IS DISTINCT FROM '92dd98d8c136b6c88d19235b5a0d8257' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b088_time_state changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

-- Before/after prosrc MD5: 92dd98d8c136b6c88d19235b5a0d8257 -> 9f1bf2e6c6fa8d9b7d100a1672f23e6e.
CREATE OR REPLACE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer text; reopen_at timestamptz; current_job uuid;
BEGIN
 state:='none';
 v:=app.b104_current_repair_version(p_org,p_ticket);
 IF v IS NULL THEN RETURN; END IF;
 -- A new visit turn starts at the latest B097 reopen. It is ticket-scoped
 -- so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT max(c.reopened_at) INTO reopen_at FROM app.b097_completions c
  WHERE c.org_id=p_org AND c.ticket_id=p_ticket;
 IF reopen_at IS NOT NULL THEN
  SELECT j.id INTO current_job FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=p_ticket AND j.active AND j.revoked_at IS NULL
    AND j.vendor_contact_id=t.assigned_vendor_contact_id;
 END IF;
 SELECT a.* INTO p FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.event_kind='vendor_proposed'
   AND (reopen_at IS NULL OR (a.occurred_at>reopen_at AND a.repair_vendor_job_id=current_job))
  ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND (a.occurred_at,a.id)>(p.occurred_at,p.id)
   AND (reopen_at IS NULL OR a.repair_vendor_job_id=current_job)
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
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.appointment_id=p.id AND a.agreed_start=p.proposed_start
   AND (reopen_at IS NULL OR a.recorded_at>reopen_at)) THEN
  state:='agreed'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Staff sees only the current vendor close window (no bearer, reason, photos
-- or completion history). Match the original writer's session/permission
-- admission and additionally require an exact pinned org and pause-aware role.
CREATE FUNCTION app.rm_reopen_staff_close(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; c app.b097_completions; at_now timestamptz; can_reopen boolean;
BEGIN
 IF p_org IS NULL OR p_ticket IS NULL OR auth.uid() IS NULL
  OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR current_setting('app.env',true) IS DISTINCT FROM p_env
  OR NOT coalesce(app.has_role(p_org,ARRAY['admin','manager']::public.org_role[]),false)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 IF NOT app.b105_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF t.status::text<>'closed' THEN RETURN NULL; END IF;
 SELECT * INTO c FROM app.b097_completions x WHERE x.org_id=p_org AND x.ticket_id=p_ticket
  AND x.reopened_at IS NULL AND x.superseded_at IS NULL AND x.closed_at=t.closed_at;
 IF c.id IS NULL THEN RETURN NULL; END IF;
 at_now:=clock_timestamp();
 can_reopen:=app.b097_reopen_open(c,at_now);
 RETURN jsonb_build_object('closedAt',c.closed_at,'reopenable',can_reopen,
  'daysLeft',CASE WHEN can_reopen THEN ceil(extract(epoch FROM (c.reopen_until-at_now))/86400)::int ELSE 0 END);
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_staff_close(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rm_reopen_staff_close(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- The vendor has no arbitrary org/ticket selector. The existing B105 access
-- predicate identifies the current live job; only that exact job's reopen
-- reason/date is projected, never another assignment's history.
CREATE FUNCTION app.rm_reopen_vendor_facts(p_token_hash text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; result jsonb;
BEGIN
 j:=app.b105_read_job(p_token_hash,p_env_v2);
 IF j.id IS NULL THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('date',c.reopened_at,'reason',c.reopen_reason) INTO result
 FROM app.b097_completions c
 JOIN public.maintenance_tickets t ON t.org_id=c.org_id AND t.id=c.ticket_id
 WHERE c.org_id=j.org_id AND c.ticket_id=j.ticket_id AND c.vendor_job_id=j.id
  AND c.reopened_at IS NOT NULL
 ORDER BY c.reopened_at DESC,c.id DESC LIMIT 1;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_vendor_facts(text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rm_reopen_vendor_facts(text,boolean) TO service_role;

-- Tenant-only scalar. Existing tenant lease admission (session, live/sandbox,
-- primary/co-tenant) AND the ticket's lease must match. Neither the reason nor
-- the reopen timestamp ever crosses this gateway.
CREATE FUNCTION app.rm_reopen_tenant_pending(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t public.maintenance_tickets; s record;
BEGIN
 IF p_org IS NULL OR p_ticket IS NULL
  OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR current_setting('app.env',true) IS DISTINCT FROM p_env
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket AND x.lease_id=p_lease;
 IF t.id IS NULL OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT app.b105_enabled(p_org,p_env_v2) OR t.status::text NOT IN ('in_progress','on_hold','assigned','open','triaged')
  OR NOT coalesce((SELECT c.reopened_at IS NOT NULL FROM app.b097_completions c
    WHERE c.org_id=p_org AND c.ticket_id=p_ticket ORDER BY c.closed_at DESC,c.id DESC LIMIT 1),false)
 THEN RETURN false; END IF;
 SELECT * INTO s FROM app.b088_time_state(p_org,p_ticket);
 RETURN s.state NOT IN ('agreed','informed');
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;
COMMIT;

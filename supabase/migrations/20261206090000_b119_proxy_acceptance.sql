-- B-119 (R8-ON-BEHALF) slice B1: 師傅已接（代記錄）. MGT-152-AC4/AC5/AC6, Q-M2 (CoS 12/05, tier 2).
-- A property manager records that the assigned vendor accepted a repair job by phone / LINE / in person. The record
-- is the staff member's, never the vendor's click: an immutable event (who, when — the server clock — source, note),
-- one audit row, and the B-105 effective decision marked acceptance_origin='staff_proxy'. The job then moves exactly
-- as after the vendor's own 接受工單 (the decision row is what every downstream reader already consumes).
-- Q-M2: the vendor's own 確定不接 on a proxy-accepted job supersedes it (an appended 'vendor_declined_after_proxy'
-- event; the effective decision becomes 'declined'), leaving exactly the state a direct decline leaves today: the job
-- stays readable to the vendor at its declined stage and the ticket stays dispatchable for staff to 重新派工 (J5.3).
-- A vendor's own acceptance keeps today's rule (the first decision wins).
-- Gate: new org flag vendor_proxy_acceptance (platform allowlist + org flag, seeded OFF) on top of app.b105_enabled.
-- Admission: app.b026_account_staff (native admin/manager, live session, org/environment pins) AND
-- public.b017_authorize(...,'tickets.update') — tickets.update alone would admit maintenance.
-- 0 outbound: nothing here sends or queues a message (the staff bell and PLT-55 are slice B4).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

INSERT INTO public.platform_settings(key,value) VALUES
 ('vendor_proxy_acceptance','{"enabled":false,"allowed_org_ids":[]}'::jsonb) ON CONFLICT DO NOTHING;

-- Immutable history: one row per proxy acceptance, one per vendor decline that supersedes it.
CREATE TABLE app.b119_vendor_acceptance_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 ticket_id uuid NOT NULL,
 vendor_job_id uuid NOT NULL,
 vendor_contact_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('staff_proxy_accepted','vendor_declined_after_proxy')),
 supersedes_id uuid,
 actor_user_id uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
 source text CHECK (source IN ('phone','line','in_person','other')),
 agreed_completion_on date,
 note text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500),
 decline_reason text CHECK (decline_reason IS NULL OR length(btrim(decline_reason)) BETWEEN 1 AND 500),
 evidence_id uuid,
 request_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (org_id, id),
 UNIQUE (org_id, request_id, kind),
 FOREIGN KEY (org_id, ticket_id, vendor_job_id) REFERENCES public.repair_vendor_jobs(org_id, ticket_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, ticket_id) REFERENCES public.maintenance_tickets(org_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, vendor_contact_id) REFERENCES public.contacts(org_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, supersedes_id) REFERENCES app.b119_vendor_acceptance_events(org_id, id) ON DELETE RESTRICT,
 CHECK (kind<>'staff_proxy_accepted' OR (actor_user_id IS NOT NULL AND supersedes_id IS NULL AND decline_reason IS NULL)),
 CHECK (kind<>'vendor_declined_after_proxy' OR (actor_user_id IS NULL AND supersedes_id IS NOT NULL AND source IS NULL
  AND agreed_completion_on IS NULL AND note IS NULL AND evidence_id IS NULL))
);
CREATE UNIQUE INDEX b119_events_superseded_once ON app.b119_vendor_acceptance_events(supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE INDEX b119_events_ticket ON app.b119_vendor_acceptance_events(org_id, ticket_id);
CREATE INDEX b119_events_job ON app.b119_vendor_acceptance_events(org_id, vendor_job_id);

-- Replay receipts for the staff command: the first answer per (org, request), bound to actor, job and payload.
CREATE TABLE app.b119_requests (
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 request_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind='proxy_accept'),
 actor_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
 ticket_id uuid NOT NULL,
 vendor_job_id uuid NOT NULL,
 payload jsonb NOT NULL,
 answer jsonb NOT NULL CHECK (answer->>'status'='recorded'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (org_id, request_id)
);

ALTER TABLE app.b119_vendor_acceptance_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b119_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b119_vendor_acceptance_events FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON app.b119_requests FROM PUBLIC,anon,authenticated,service_role;
-- Append-only: the existing B-013 immutable-row function (as B-088 / B-095).
CREATE TRIGGER b119_immutable_row BEFORE UPDATE OR DELETE ON app.b119_vendor_acceptance_events
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b119_immutable_truncate BEFORE TRUNCATE ON app.b119_vendor_acceptance_events
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b119_immutable_row BEFORE UPDATE OR DELETE ON app.b119_requests
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b119_immutable_truncate BEFORE TRUNCATE ON app.b119_requests
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();

-- The B-105 decision stays the current effective decision; it learns who recorded an acceptance.
ALTER TABLE app.b105_vendor_job_decisions
 ADD COLUMN acceptance_origin text NOT NULL DEFAULT 'vendor_direct' CHECK (acceptance_origin IN ('vendor_direct','staff_proxy')),
 ADD COLUMN proxy_event_id uuid,
 ADD COLUMN superseded_at timestamptz,
 ADD CONSTRAINT b119_proxy_event_origin CHECK ((acceptance_origin='staff_proxy') = (proxy_event_id IS NOT NULL)),
 ADD CONSTRAINT b119_proxy_event_fk FOREIGN KEY (org_id, proxy_event_id)
  REFERENCES app.b119_vendor_acceptance_events(org_id, id) ON DELETE RESTRICT,
 ADD CONSTRAINT b119_superseded_declined CHECK (superseded_at IS NULL OR (decision='declined' AND acceptance_origin='staff_proxy'));

-- No writer updates a B-105 decision today (first decision wins). The one allowed UPDATE is Q-M2: a staff-proxy
-- acceptance, not yet superseded, becomes declined with superseded_at; nothing else moves. Deletes keep today's
-- behaviour (the cascade from repair_vendor_jobs); a job with B-119 history cannot be deleted (RESTRICT on the events).
CREATE FUNCTION app.b119_decision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP='UPDATE' AND OLD.decision='accepted' AND OLD.acceptance_origin='staff_proxy' AND OLD.superseded_at IS NULL
  AND NEW.decision='declined' AND NEW.superseded_at IS NOT NULL AND NEW.agreed_completion_on IS NULL
  AND NEW.vendor_job_id=OLD.vendor_job_id AND NEW.org_id=OLD.org_id AND NEW.ticket_id=OLD.ticket_id
  AND NEW.acceptance_origin=OLD.acceptance_origin AND NEW.proxy_event_id=OLD.proxy_event_id
  AND NEW.request_id=OLD.request_id AND NEW.decided_at=OLD.decided_at
 THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'b105 vendor decisions change only by the Q-M2 supersede' USING ERRCODE='55000';
END $$;
REVOKE ALL ON FUNCTION app.b119_decision_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b119_decision_guard BEFORE UPDATE ON app.b105_vendor_job_decisions
 FOR EACH ROW EXECUTE FUNCTION app.b119_decision_guard();

-- Gate: own flag (platform allowlist + org flag) on top of the whole B-105 gate.
CREATE FUNCTION app.b119_enabled(p_org uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT o.feature_flags->'vendor_proxy_acceptance'='true'::jsonb
  AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
  AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
  AND coalesce(app.b105_enabled(o.id,p_env_v2),false)
  FROM public.organizations o JOIN public.platform_settings f ON f.key='vendor_proxy_acceptance'
  WHERE o.id=p_org),false)
$$;
REVOKE ALL ON FUNCTION app.b119_enabled(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- Shared staff admission + locks for the command and the read. Lock order (as b095_staff_record_phone): the three
-- switch rows, the organization, the ticket (FOR UPDATE when p_write), its jobs by id, their decisions; then the
-- live session/membership (b026_account_staff, NOWAIT) and the effective tickets.update. Raises 42501 for anything
-- not admitted; never writes.
CREATE FUNCTION app.b119_admit_staff(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_write boolean) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target uuid; actor uuid; locked_switches int; locked_org int; found_ticket uuid; locked_jobs uuid[];
BEGIN
 target:=auth.uid();
 IF target IS NULL OR p_org IS NULL OR p_ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT count(*) INTO locked_switches FROM (SELECT 1 FROM public.platform_settings f
  WHERE f.key IN ('vendor_job_v3','vendor_link','vendor_proxy_acceptance') ORDER BY f.key FOR SHARE) x;
 SELECT count(*) INTO locked_org FROM (SELECT 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE) x;
 IF p_write THEN
  SELECT t.id INTO found_ticket FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket FOR UPDATE;
  SELECT coalesce(array_agg(x.id),'{}') INTO locked_jobs FROM (SELECT x.id FROM public.repair_vendor_jobs x
   WHERE x.org_id=p_org AND x.ticket_id=p_ticket ORDER BY x.id FOR UPDATE) x;
  PERFORM 1 FROM app.b105_vendor_job_decisions x WHERE x.vendor_job_id=ANY(locked_jobs) ORDER BY x.vendor_job_id FOR UPDATE;
 ELSE
  SELECT t.id INTO found_ticket FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket;
 END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM target OR locked_switches<>3 OR locked_org<>1 OR found_ticket IS NULL
  OR NOT app.b119_enabled(p_org,p_env_v2)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 RETURN actor;
END $$;
REVOKE ALL ON FUNCTION app.b119_admit_staff(uuid,uuid,text,uuid,boolean,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- The ticket's one job a proxy acceptance may be recorded on, by the same rules app.b105_vendor_write_job admits the
-- vendor with (minus the bearer token): active, live, case collaboration with sharing approved, the assigned vendor,
-- an open ticket. NULL when there is none. The caller holds the locks.
CREATE FUNCTION app.b119_open_job(p_org uuid,p_ticket uuid) RETURNS public.repair_vendor_jobs
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t public.maintenance_tickets; j public.repair_vendor_jobs;
BEGIN
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 SELECT * INTO j FROM public.repair_vendor_jobs x WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND x.active;
 IF t.id IS NULL OR j.id IS NULL OR j.revoked_at IS NOT NULL OR j.expires_at<=clock_timestamp()
  OR j.scope<>'case_collaboration' OR j.sharing_approved_at IS NULL OR j.vendor_contact_id IS NULL
  OR j.vendor_contact_id IS DISTINCT FROM t.assigned_vendor_contact_id
  OR t.status::text NOT IN ('open','triaged','assigned','in_progress','on_hold','resolved')
 THEN RETURN NULL; END IF;
 RETURN j;
END $$;
REVOKE ALL ON FUNCTION app.b119_open_job(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- MGT-152-AC4/AC5/AC6: record 師傅已接 on the vendor's behalf. Answers (jsonb status): recorded (eventId, replayed),
-- rejected_invalid, rejected_conflict (same request id, other actor/job/payload), rejected_state (the job is not
-- the open job awaiting 接單 any more: decided, reassigned, revoked; the UI says 「狀態已變更，請重新整理。」), rejected_closed.
-- A replay of the same request returns its first answer BEFORE any state check, so a save whose answer was lost
-- stays discoverable after the vendor or staff moved the job on. Operation time is the server clock only.
CREATE FUNCTION app.b119_staff_record_acceptance(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_job uuid,p_request uuid,p_source text,p_agreed_on date,p_note text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; payload jsonb; prior app.b119_requests; j public.repair_vendor_jobs; t public.maintenance_tickets;
 event uuid; answer jsonb; note text;
BEGIN
 IF p_org IS NOT NULL AND p_request IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('b119/request/'||p_org::text||'/'||p_request::text,0));
 END IF;
 actor:=app.b119_admit_staff(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,true);
 note:=nullif(btrim(p_note),'');
 IF p_request IS NULL OR p_job IS NULL
  OR (p_source IS NOT NULL AND p_source NOT IN ('phone','line','in_person','other'))
  OR (note IS NOT NULL AND length(note)>500)
  OR (p_agreed_on IS NOT NULL AND NOT isfinite(p_agreed_on))
 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 payload:=jsonb_build_object('job',p_job,'source',p_source,'agreedOn',p_agreed_on,'note',note);
 SELECT * INTO prior FROM app.b119_requests r WHERE r.org_id=p_org AND r.request_id=p_request;
 IF FOUND THEN
  IF prior.kind='proxy_accept' AND prior.actor_id=actor AND prior.ticket_id=p_ticket AND prior.vendor_job_id=p_job
   AND prior.payload=payload THEN RETURN prior.answer||'{"replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_conflict"}'::jsonb;
 END IF;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.status::text NOT IN ('open','triaged','assigned','in_progress','on_hold','resolved') THEN
  RETURN '{"status":"rejected_closed"}'::jsonb; END IF;
 j:=app.b119_open_job(p_org,p_ticket);
 IF j.id IS NULL OR j.id<>p_job
  OR EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id)
 THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 -- As the vendor's own 接受工單: the agreed completion date cannot precede the scheduled visit.
 IF p_agreed_on IS NOT NULL AND t.scheduled_on IS NOT NULL AND p_agreed_on<t.scheduled_on THEN
  RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 INSERT INTO app.b119_vendor_acceptance_events(org_id,ticket_id,vendor_job_id,vendor_contact_id,kind,actor_user_id,
  source,agreed_completion_on,note,request_id)
 VALUES (p_org,p_ticket,j.id,j.vendor_contact_id,'staff_proxy_accepted',actor,p_source,p_agreed_on,note,p_request)
 RETURNING id INTO event;
 INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,agreed_completion_on,request_id,
  acceptance_origin,proxy_event_id)
 VALUES (j.id,p_org,p_ticket,'accepted',p_agreed_on,p_request,'staff_proxy',event);
 answer:=jsonb_build_object('status','recorded','eventId',event,'decision','accepted');
 INSERT INTO app.b119_requests(org_id,request_id,kind,actor_id,ticket_id,vendor_job_id,payload,answer)
 VALUES (p_org,p_request,'proxy_accept',actor,p_ticket,j.id,payload,answer);
 -- MGT-152-AC5 (操作紀錄): the recorder is the actor; the source and file are on the event (no note text, no names).
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id)
 VALUES (p_org,actor,'staff','maintenance_tickets',p_ticket::text,'update','vendor_acceptance_recorded',NULL,
  jsonb_build_object('eventId',event,'jobId',j.id,'source',p_source,'agreedCompletionOn',p_agreed_on),p_request::text);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b119_staff_record_acceptance(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,date,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b119_staff_record_acceptance(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,date,text) TO service_role;

-- B3 read: whether 「師傅已接（代記錄）」 is offered on this ticket now, for whom, and the context the save must match.
-- NULL when OFF or not admitted (the page then shows nothing). Read only (no row locks on the ticket).
CREATE FUNCTION app.b119_staff_acceptance_context(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; t public.maintenance_tickets; vendor text;
BEGIN
 BEGIN
  PERFORM app.b119_admit_staff(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,false);
 EXCEPTION WHEN insufficient_privilege THEN RETURN NULL;
 END;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 j:=app.b119_open_job(p_org,p_ticket);
 IF j.id IS NULL OR EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id) THEN
  RETURN jsonb_build_object('eligible',false); END IF;
 SELECT c.display_name INTO vendor FROM public.contacts c WHERE c.org_id=p_org AND c.id=j.vendor_contact_id;
 RETURN jsonb_build_object('eligible',true,'jobId',j.id,'vendorName',coalesce(vendor,''),'scheduledOn',t.scheduled_on);
END $$;
REVOKE ALL ON FUNCTION app.b119_staff_acceptance_context(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b119_staff_acceptance_context(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- B-105 write gateway, extended for Q-M2 only. Everything else is byte-for-byte the B-105 rule: a replay (same
-- request) or a repeat of the same decision returns the first result; an opposite decision conflicts. New: the vendor's
-- 確定不接 on a staff-proxy acceptance that is not yet superseded appends the superseding event and flips the effective
-- decision to declined (the state a direct decline leaves). Its replay (the decline's request id) returns recorded.
CREATE OR REPLACE FUNCTION app.b105_vendor_decide(p_token_hash text,p_env_v2 boolean,p_request uuid,
 p_decision text,p_agreed_on date,p_reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; d app.b105_vendor_job_decisions; scheduled date;
BEGIN
 j:=app.b105_vendor_write_job(p_token_hash,p_env_v2);
 SELECT * INTO d FROM app.b105_vendor_job_decisions WHERE vendor_job_id=j.id FOR UPDATE;
 IF FOUND THEN
  -- A replay (same request) or a repeat of the same decision returns the first result unchanged.
  IF d.request_id=p_request OR d.decision=p_decision
   OR (d.superseded_at IS NOT NULL AND EXISTS(SELECT 1 FROM app.b119_vendor_acceptance_events e
     WHERE e.org_id=d.org_id AND e.supersedes_id=d.proxy_event_id AND e.request_id=p_request))
  THEN RETURN jsonb_build_object('status','recorded','decision',d.decision,'replayed',true); END IF;
  -- Q-M2: the vendor declines a job staff recorded as accepted on their behalf.
  IF d.decision='accepted' AND d.acceptance_origin='staff_proxy' AND d.superseded_at IS NULL AND p_decision='declined'
   AND p_request IS NOT NULL
  THEN
   IF p_agreed_on IS NOT NULL OR (p_reason IS NOT NULL AND length(btrim(p_reason)) NOT BETWEEN 1 AND 500) THEN
    RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
   INSERT INTO app.b119_vendor_acceptance_events(org_id,ticket_id,vendor_job_id,vendor_contact_id,kind,supersedes_id,
    decline_reason,request_id)
   VALUES (d.org_id,d.ticket_id,j.id,j.vendor_contact_id,'vendor_declined_after_proxy',d.proxy_event_id,
    btrim(p_reason),p_request);
   UPDATE app.b105_vendor_job_decisions SET decision='declined',agreed_completion_on=NULL,
    decline_reason=btrim(p_reason),superseded_at=clock_timestamp()
   WHERE vendor_job_id=j.id;
   RETURN jsonb_build_object('status','recorded','decision','declined','replayed',false);
  END IF;
  RETURN '{"status":"rejected_conflict"}'::jsonb;
 END IF;
 SELECT t.scheduled_on INTO scheduled FROM public.maintenance_tickets t WHERE t.org_id=j.org_id AND t.id=j.ticket_id;
 IF p_request IS NULL OR p_decision IS NULL OR p_decision NOT IN ('accepted','declined')
  OR (p_decision='accepted' AND p_reason IS NOT NULL)
  OR (p_decision='declined' AND p_agreed_on IS NOT NULL)
  OR (p_reason IS NOT NULL AND length(btrim(p_reason)) NOT BETWEEN 1 AND 500)
  OR (p_agreed_on IS NOT NULL AND scheduled IS NOT NULL AND p_agreed_on<scheduled)
 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,agreed_completion_on,decline_reason,request_id)
 VALUES (j.id,j.org_id,j.ticket_id,p_decision,p_agreed_on,btrim(p_reason),p_request);
 RETURN jsonb_build_object('status','recorded','decision',p_decision,'replayed',false);
END $$;
REVOKE ALL ON FUNCTION app.b105_vendor_decide(text,boolean,uuid,text,date,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b105_vendor_decide(text,boolean,uuid,text,date,text) TO service_role;
COMMIT;

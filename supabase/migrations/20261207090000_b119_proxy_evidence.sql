-- B-119 (R8-ON-BEHALF) slice B2: the optional screenshot on 「師傅已接（代記錄）」 and its 操作紀錄 line.
-- MGT-152-AC4 (截圖或照片，選填) and MGT-152-AC5 (操作紀錄 with the recorder, the source and any file); CoS 12/05.
-- A private bucket of its own (never ticket photos or attachments). The app server receives the bytes, verifies
-- size, type signature and SHA-256 and seals them at a server-chosen path no client grant can reach (the B-086
-- pattern). One upload intent per acceptance request: it is bound to the staff actor, ticket, job and the request id
-- of the acceptance it may be attached to, and only that acceptance can claim it, in the same transaction.
-- Reading the file needs the same admission as recording (native admin/manager AND effective tickets.update).
-- Unclaimed intents expire after an hour; an operator-only sweep enrolls them in the existing storage GC.
-- 0 outbound.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $$ BEGIN
 IF to_regclass('storage.buckets') IS NOT NULL THEN
  INSERT INTO storage.buckets(id,name,"public",file_size_limit,allowed_mime_types)
  VALUES('repair-proxy-evidence-private','repair-proxy-evidence-private',false,5242880,ARRAY['image/jpeg','image/png','image/webp'])
  ON CONFLICT(id) DO NOTHING;
  IF NOT EXISTS(SELECT 1 FROM storage.buckets WHERE id='repair-proxy-evidence-private' AND "public" IS FALSE
   AND file_size_limit=5242880 AND allowed_mime_types=ARRAY['image/jpeg','image/png','image/webp']) THEN
   RAISE EXCEPTION 'Proxy evidence bucket has unsafe configuration' USING ERRCODE='23514';
  END IF;
 END IF;
END $$;

CREATE TABLE app.b119_evidence_intents (
 id uuid PRIMARY KEY,
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 ticket_id uuid NOT NULL,
 vendor_job_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
 request_id uuid NOT NULL,
 mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
 size_bytes int NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
 storage_path text NOT NULL UNIQUE,
 sha256 text CHECK (sha256 ~ '^[a-f0-9]{64}$'),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','attached','discarded')),
 attached_event_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
 UNIQUE (org_id, id),
 UNIQUE (org_id, request_id),
 FOREIGN KEY (org_id, ticket_id, vendor_job_id) REFERENCES public.repair_vendor_jobs(org_id, ticket_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, attached_event_id) REFERENCES app.b119_vendor_acceptance_events(org_id, id) ON DELETE RESTRICT,
 CHECK (storage_path='org/'||org_id||'/tickets/'||ticket_id||'/proxy-evidence/'||id||'/sealed'),
 CHECK (status NOT IN ('verified','attached') OR sha256 IS NOT NULL),
 CHECK ((status='attached')=(attached_event_id IS NOT NULL))
);
CREATE INDEX b119_evidence_intents_open_expiry ON app.b119_evidence_intents(expires_at) WHERE status IN ('pending','verified');
ALTER TABLE app.b119_evidence_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b119_evidence_intents FROM PUBLIC,anon,authenticated,service_role;
-- The event's file is an intent of the same organization (it was NULL in B1).
ALTER TABLE app.b119_vendor_acceptance_events
 ADD CONSTRAINT b119_event_evidence_fk FOREIGN KEY (org_id, evidence_id) REFERENCES app.b119_evidence_intents(org_id, id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX b119_events_evidence_once ON app.b119_vendor_acceptance_events(evidence_id) WHERE evidence_id IS NOT NULL;

ALTER TABLE app.handover_gc_tombstones DROP CONSTRAINT handover_gc_tombstones_storage_path_check,
 ADD CONSTRAINT handover_gc_tombstones_storage_path_check CHECK(
 storage_path ~ '^org/[0-9a-f-]{36}/handover/[0-9a-f-]{36}/[0-9a-f-]{36}(/sealed)?$' OR
 storage_path ~ '^org/[0-9a-f-]{36}/settlements/[0-9a-f-]{36}/lines/[0-9a-f-]{36}/[0-9a-f-]{36}/sealed$' OR
 storage_path ~ '^org/[0-9a-f-]{36}/payment-reports/[0-9a-f-]{36}/sealed$' OR
 storage_path ~ '^org/[0-9a-f-]{36}/tickets/[0-9a-f-]{36}/proxy-evidence/[0-9a-f-]{36}/sealed$');
ALTER TABLE app.handover_gc_tombstones DROP CONSTRAINT handover_gc_tombstones_reason_check,
 ADD CONSTRAINT handover_gc_tombstones_reason_check CHECK(reason IN ('demo_reset','b086_unbound','b119_unbound'));

-- Only the gateways (as the function owner) write intents, and only forward: pending → verified | discarded,
-- verified → attached | discarded. Nothing but status, hash and the attached event changes; nothing is deleted.
CREATE FUNCTION app.b119_evidence_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') OR current_user IS DISTINCT FROM (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.b119_admit_staff'::regproc)
 THEN RAISE EXCEPTION 'Proxy evidence immutable' USING ERRCODE='42501'; END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'pending' OR NEW.sha256 IS NOT NULL OR NEW.attached_event_id IS NOT NULL THEN
   RAISE EXCEPTION 'Intent must start pending' USING ERRCODE='23514'; END IF;
 ELSIF (to_jsonb(NEW)-ARRAY['status','sha256','attached_event_id']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','sha256','attached_event_id'])
  OR NOT ((OLD.status='pending' AND NEW.status IN ('verified','discarded')) OR (OLD.status='verified' AND NEW.status IN ('attached','discarded')))
  OR (OLD.sha256 IS NOT NULL AND NEW.sha256 IS DISTINCT FROM OLD.sha256)
 THEN RAISE EXCEPTION 'Invalid proxy evidence transition' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b119_evidence_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b119_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b119_evidence_intents FOR EACH ROW EXECUTE FUNCTION app.b119_evidence_guard();
CREATE TRIGGER b119_evidence_guard_truncate BEFORE TRUNCATE ON app.b119_evidence_intents FOR EACH STATEMENT EXECUTE FUNCTION app.b119_evidence_guard();

-- Reserve the upload for one acceptance request (its request id): the same actor, ticket and the ticket's open,
-- undecided job. Answers: prepared (intentId, replayed) | rejected_state | rejected_closed | rejected_conflict | rejected_invalid.
-- A replay returns the same intent, including one already attached, so a retried save can finish its first answer.
CREATE FUNCTION app.b119_evidence_prepare(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_job uuid,p_request uuid,p_mime text,p_size int) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; i app.b119_evidence_intents; j public.repair_vendor_jobs; t public.maintenance_tickets; u uuid:=gen_random_uuid();
BEGIN
 IF p_org IS NOT NULL AND p_request IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('b119/request/'||p_org::text||'/'||p_request::text,0));
 END IF;
 actor:=app.b119_admit_staff(p_org,p_live,p_env,p_session,p_env_v2,p_ticket,false);
 IF p_request IS NULL OR p_job IS NULL OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png','image/webp')
  OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 5242880 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT * INTO i FROM app.b119_evidence_intents x WHERE x.org_id=p_org AND x.request_id=p_request FOR UPDATE;
 IF FOUND THEN
  IF i.actor_id<>actor OR i.ticket_id<>p_ticket OR i.vendor_job_id<>p_job OR i.mime<>p_mime OR i.size_bytes<>p_size
   OR i.status='discarded' OR (i.status<>'attached' AND i.expires_at<=clock_timestamp())
  THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  RETURN jsonb_build_object('status','prepared','intentId',i.id,'replayed',true);
 END IF;
 -- A request already answered without a file cannot gain one now.
 IF EXISTS(SELECT 1 FROM app.b119_requests r WHERE r.org_id=p_org AND r.request_id=p_request) THEN
  RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 -- As the writer: a closed ticket takes no file (Gemini B2 MINOR 3), so nothing is sealed for a save that must fail.
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.status::text NOT IN ('open','triaged','assigned','in_progress','on_hold','resolved') THEN
  RETURN '{"status":"rejected_closed"}'::jsonb; END IF;
 j:=app.b119_open_job(p_org,p_ticket);
 IF j.id IS NULL OR j.id<>p_job OR EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id)
 THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 INSERT INTO app.b119_evidence_intents(id,org_id,ticket_id,vendor_job_id,actor_id,request_id,mime,size_bytes,storage_path)
 VALUES (u,p_org,p_ticket,j.id,actor,p_request,p_mime,p_size,'org/'||p_org||'/tickets/'||p_ticket||'/proxy-evidence/'||u||'/sealed');
 RETURN jsonb_build_object('status','prepared','intentId',u,'replayed',false);
END $$;
REVOKE ALL ON FUNCTION app.b119_evidence_prepare(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,int) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b119_evidence_prepare(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,int) TO service_role;

-- The bytes step (as app.b086_bytes): with p_hash NULL, the intent's sealed path and declared type/size for the
-- caller to verify against; with the verified hash, claim it (pending → verified). An attached intent answers only
-- when the hash matches (a retried save re-sends the same file). Raises 42501 for anyone but its actor.
CREATE FUNCTION app.b119_evidence_bytes(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_intent uuid,p_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; i app.b119_evidence_intents; ticket uuid;
BEGIN
 SELECT x.ticket_id INTO ticket FROM app.b119_evidence_intents x WHERE x.org_id=p_org AND x.id=p_intent;
 IF ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b119_admit_staff(p_org,p_live,p_env,p_session,p_env_v2,ticket,false);
 SELECT * INTO i FROM app.b119_evidence_intents x WHERE x.org_id=p_org AND x.id=p_intent FOR UPDATE;
 IF i.actor_id<>actor OR i.status='discarded' OR (i.status<>'attached' AND i.expires_at<=clock_timestamp())
  OR EXISTS(SELECT 1 FROM app.handover_gc_tombstones g WHERE g.storage_path=i.storage_path)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_hash IS NOT NULL THEN
  IF p_hash !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'errors.photoStorage'; END IF;
  -- Other bytes for a claimed intent are a terminal conflict, not a retry (Gemini B2 MINOR 4).
  IF i.sha256 IS NOT NULL AND i.sha256<>p_hash THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  IF i.status='pending' THEN UPDATE app.b119_evidence_intents SET status='verified',sha256=p_hash WHERE id=i.id; i.sha256:=p_hash; END IF;
 END IF;
 RETURN jsonb_build_object('status','ready','path',i.storage_path,'mime',i.mime,'size',i.size_bytes,'sha256',i.sha256);
END $$;
REVOKE ALL ON FUNCTION app.b119_evidence_bytes(uuid,uuid,text,uuid,boolean,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b119_evidence_bytes(uuid,uuid,text,uuid,boolean,uuid,text) TO service_role;

-- MGT-152-AC4/AC5/AC6: the B1 command with an optional file. Unchanged except: the payload (and so the replay check)
-- includes the file; a file must be this request's verified, unexpired intent of the same actor, ticket and job, and
-- is claimed (verified → attached) in the same transaction as the event; the audit row names the file.
DROP FUNCTION app.b119_staff_record_acceptance(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,date,text);
CREATE FUNCTION app.b119_staff_record_acceptance(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_job uuid,p_request uuid,p_source text,p_agreed_on date,p_note text,p_evidence uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE actor uuid; payload jsonb; prior app.b119_requests; j public.repair_vendor_jobs; t public.maintenance_tickets;
 event uuid; answer jsonb; note text; i app.b119_evidence_intents;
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
 -- B1 payloads (no file) keep their exact shape, so their replays still match.
 payload:=jsonb_build_object('job',p_job,'source',p_source,'agreedOn',p_agreed_on,'note',note);
 IF p_evidence IS NOT NULL THEN payload:=payload||jsonb_build_object('evidence',p_evidence); END IF;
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
 IF p_agreed_on IS NOT NULL AND t.scheduled_on IS NOT NULL AND p_agreed_on<t.scheduled_on THEN
  RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 IF p_evidence IS NOT NULL THEN
  SELECT * INTO i FROM app.b119_evidence_intents x WHERE x.org_id=p_org AND x.id=p_evidence FOR UPDATE;
  IF i.id IS NULL OR i.actor_id<>actor OR i.ticket_id<>p_ticket OR i.vendor_job_id<>j.id OR i.request_id<>p_request
   OR i.status<>'verified' OR i.expires_at<=clock_timestamp()
   OR EXISTS(SELECT 1 FROM app.handover_gc_tombstones g WHERE g.storage_path=i.storage_path)
  THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 END IF;
 INSERT INTO app.b119_vendor_acceptance_events(org_id,ticket_id,vendor_job_id,vendor_contact_id,kind,actor_user_id,
  source,agreed_completion_on,note,evidence_id,request_id)
 VALUES (p_org,p_ticket,j.id,j.vendor_contact_id,'staff_proxy_accepted',actor,p_source,p_agreed_on,note,p_evidence,p_request)
 RETURNING id INTO event;
 IF p_evidence IS NOT NULL THEN
  UPDATE app.b119_evidence_intents SET status='attached',attached_event_id=event WHERE id=p_evidence;
 END IF;
 INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,agreed_completion_on,request_id,
  acceptance_origin,proxy_event_id)
 VALUES (j.id,p_org,p_ticket,'accepted',p_agreed_on,p_request,'staff_proxy',event);
 answer:=jsonb_build_object('status','recorded','eventId',event,'decision','accepted');
 INSERT INTO app.b119_requests(org_id,request_id,kind,actor_id,ticket_id,vendor_job_id,payload,answer)
 VALUES (p_org,p_request,'proxy_accept',actor,p_ticket,j.id,payload,answer);
 -- MGT-152-AC5 (操作紀錄): the recorder is the actor; the source and whether there is a file (no note text, no names).
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id)
 VALUES (p_org,actor,'staff','maintenance_tickets',p_ticket::text,'update','vendor_acceptance_recorded',NULL,
  jsonb_build_object('eventId',event,'jobId',j.id,'source',p_source,'agreedCompletionOn',p_agreed_on,'evidence',p_evidence IS NOT NULL),
  p_request::text);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b119_staff_record_acceptance(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,date,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b119_staff_record_acceptance(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,date,text,uuid) TO service_role;

-- The file of one recorded acceptance, for admitted staff of that organization (superseded records included).
-- NULL when the event has no file. Raises 42501 when not admitted (the route answers 404 either way).
CREATE FUNCTION app.b119_evidence_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_event uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b119_vendor_acceptance_events; i app.b119_evidence_intents;
BEGIN
 SELECT * INTO e FROM app.b119_vendor_acceptance_events x WHERE x.org_id=p_org AND x.id=p_event AND x.kind='staff_proxy_accepted';
 IF e.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM app.b119_admit_staff(p_org,p_live,p_env,p_session,p_env_v2,e.ticket_id,false);
 IF e.evidence_id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO i FROM app.b119_evidence_intents x WHERE x.org_id=p_org AND x.id=e.evidence_id AND x.status='attached' AND x.attached_event_id=e.id;
 IF i.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('path',i.storage_path,'mime',i.mime,'size',i.size_bytes,'sha256',i.sha256);
END $$;
REVOKE ALL ON FUNCTION app.b119_evidence_read(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b119_evidence_read(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- Operator-only expiry enrollment into the existing storage GC (as app.b086_expire). Never an attached file.
CREATE FUNCTION app.b119_evidence_expire(p_limit int) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE i app.b119_evidence_intents; n int:=0;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'errors.required'; END IF;
 FOR i IN SELECT * FROM app.b119_evidence_intents WHERE status IN ('pending','verified') AND expires_at<=clock_timestamp()
  ORDER BY expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED LOOP
  UPDATE app.b119_evidence_intents SET status='discarded' WHERE id=i.id;
  INSERT INTO app.handover_gc_tombstones(storage_path,reason) VALUES(i.storage_path,'b119_unbound') ON CONFLICT(storage_path) DO NOTHING;
  n:=n+1;
 END LOOP;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION app.b119_evidence_expire(int) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;

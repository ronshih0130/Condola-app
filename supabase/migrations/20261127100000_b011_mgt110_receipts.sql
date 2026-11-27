-- MGT-110-AC1..4/AC6/AC7; Spec-Change: PR-097 (a), design r2.
-- Round 33 MGT-110-AC9/AC10: final dates/states and append-only void.
-- No AC5, backfill, outbound, flag activation or migration application.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE app.deposit_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 event_type text NOT NULL DEFAULT 'receipt' CHECK(event_type IN ('receipt','void')),
 void_reason text,
 CHECK((event_type='receipt' AND void_reason IS NULL) OR (event_type='void' AND supersedes_id IS NOT NULL AND void_reason IS NOT NULL AND void_reason ~ '[^[:space:]]' AND char_length(void_reason) BETWEEN 1 AND 500)),
 receipt_id uuid NOT NULL, revision_no int NOT NULL CHECK(revision_no>0), supersedes_id uuid UNIQUE,
 received_on date NOT NULL CHECK(isfinite(received_on)), amount_minor bigint NOT NULL CHECK(amount_minor BETWEEN 1 AND 1000000000000000),
 currency char(3) NOT NULL REFERENCES public.currencies(code), minor_unit smallint NOT NULL CHECK(minor_unit BETWEEN 0 AND 4),
 method text CHECK(method IN ('bank_transfer','cash','other')), proof_file_id uuid,
 created_by uuid NOT NULL, actor_role text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), request_id uuid NOT NULL,
 UNIQUE(org_id,request_id), UNIQUE(org_id,receipt_id,revision_no), UNIQUE(org_id,lease_id,receipt_id,id),
 CHECK((revision_no=1)=(supersedes_id IS NULL)),
 FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 FOREIGN KEY(org_id,lease_id,receipt_id,supersedes_id) REFERENCES app.deposit_receipts(org_id,lease_id,receipt_id,id)
);
-- A void appends the prior monetary/proof values; only non-void heads contribute.
CREATE TABLE app.deposit_receipt_heads (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, receipt_id uuid NOT NULL, current_revision_id uuid NOT NULL,
 PRIMARY KEY(org_id,lease_id,receipt_id),
 FOREIGN KEY(org_id,lease_id,receipt_id,current_revision_id) REFERENCES app.deposit_receipts(org_id,lease_id,receipt_id,id)
);
CREATE TABLE app.deposit_receipt_state (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, source_revision bigint NOT NULL CHECK(source_revision>0),
 PRIMARY KEY(org_id,lease_id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id)
);
CREATE TABLE app.b011_receipt_proofs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 actor_id uuid NOT NULL, session_id uuid NOT NULL, file_name text NOT NULL CHECK(length(file_name) BETWEEN 1 AND 180),
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
 size_bytes int NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880), sha256 text CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','uploaded','attached')),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
 UNIQUE(org_id,lease_id,id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 CHECK((status='pending')=(sha256 IS NULL))
);
ALTER TABLE app.deposit_receipts ADD FOREIGN KEY(org_id,lease_id,proof_file_id) REFERENCES app.b011_receipt_proofs(org_id,lease_id,id);
ALTER TABLE app.deposit_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.deposit_receipt_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.deposit_receipt_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b011_receipt_proofs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.deposit_receipts,app.deposit_receipt_heads,app.deposit_receipt_state,app.b011_receipt_proofs FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.b011_receipt_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.b011_open'::regproc)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_TABLE_NAME='deposit_receipts' AND TG_OP<>'INSERT') THEN
 RAISE EXCEPTION 'Receipt history is append-only' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='b011_receipt_proofs' AND TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-ARRAY['status','sha256']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','sha256'])
   OR NOT ((OLD.status='pending' AND NEW.status='uploaded') OR (OLD.status='uploaded' AND NEW.status='attached'))
   OR (OLD.sha256 IS NOT NULL AND NEW.sha256 IS DISTINCT FROM OLD.sha256) THEN
   RAISE EXCEPTION 'Immutable receipt proof' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b011_receipt_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_receipts FOR EACH ROW EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_truncate BEFORE TRUNCATE ON app.deposit_receipts FOR EACH STATEMENT EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_receipt_heads FOR EACH ROW EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_truncate BEFORE TRUNCATE ON app.deposit_receipt_heads FOR EACH STATEMENT EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_receipt_state FOR EACH ROW EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_truncate BEFORE TRUNCATE ON app.deposit_receipt_state FOR EACH STATEMENT EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b011_receipt_proofs FOR EACH ROW EXECUTE FUNCTION app.b011_receipt_guard();
CREATE TRIGGER receipt_truncate BEFORE TRUNCATE ON app.b011_receipt_proofs FOR EACH STATEMENT EXECUTE FUNCTION app.b011_receipt_guard();
ALTER TABLE app.deposit_settlement_records ADD COLUMN receipt_source_revision bigint NOT NULL DEFAULT 0;
ALTER TABLE app.deposit_settlement_versions ADD COLUMN receipt_source_revision bigint NOT NULL DEFAULT 0;
ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation,
 ADD CONSTRAINT b011_revision_operation CHECK(operation IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt','refresh_deposit'));
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check,
 ADD CONSTRAINT b011_requests_op_check CHECK(op IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt','refresh_deposit','prepare_receipt_proof'));
CREATE FUNCTION app.b011_receipt_lease_state_allowed(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 -- MGT-110-AC9: fail closed for null and future states.
 SELECT coalesce(p_status IN ('pending_signature','active','ended','terminated'),false)
$$;
CREATE FUNCTION app.b011_receipt_total(p_org uuid,p_lease uuid,OUT amount bigint,OUT revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT sum(r.amount_minor::numeric)::bigint FROM app.deposit_receipt_heads h
 JOIN app.deposit_receipts r ON (r.org_id,r.lease_id,r.receipt_id,r.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
 WHERE h.org_id=p_org AND h.lease_id=p_lease AND r.event_type='receipt'),0),
 coalesce((SELECT source_revision FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease),0)
$$;
REVOKE ALL ON FUNCTION app.b011_receipt_lease_state_allowed(text),app.b011_receipt_total(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.b011_receipt_write(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,
 p_receipt uuid,p_expected int,p_date text,p_amount text,p_method text,p_proof uuid,p_confirm boolean,p_source bigint,p_agreed bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l public.leases; old app.deposit_receipts; h app.deposit_settlement_records; proof app.b011_receipt_proofs;
 total record; candidate numeric; day date; amount bigint; rid uuid; rowid uuid; rn int; op text; payload jsonb; prior jsonb; answer jsonb;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org||'/'||p_request,0)); END IF;
 PERFORM 1 FROM public.platform_settings WHERE key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org||'/'||p_lease,0));
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR UPDATE;
 SELECT * INTO total FROM app.b011_receipt_total(p_org,p_lease);
 SELECT r.* INTO old FROM app.deposit_receipt_heads x JOIN app.deposit_receipts r ON r.id=x.current_revision_id
 WHERE x.org_id=p_org AND x.lease_id=p_lease AND x.receipt_id=p_receipt;
 SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND status<>'void' FOR UPDATE;
 SELECT * INTO proof FROM app.b011_receipt_proofs WHERE org_id=p_org AND lease_id=p_lease AND id=p_proof FOR UPDATE;
 PERFORM 1 FROM public.currencies WHERE code=l.currency FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF l.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 op:=CASE WHEN p_receipt IS NULL THEN 'record_deposit_receipt' ELSE 'correct_deposit_receipt' END;
 payload:=jsonb_build_object('lease',p_lease,'receipt',p_receipt,'expected',p_expected,'date',p_date,'amount',p_amount,'method',p_method,'proof',p_proof,'confirm',p_confirm,'source',p_source,'agreed',p_agreed);
 prior:=app.b011_replay(p_org,p_request,op,a.actor,NULL,payload); IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF p_date IS NULL OR p_date !~ '[^[:space:]]' THEN RETURN '{"status":"invalid","field":"receivedOn","key":"dateRequired"}'; END IF;
 IF p_date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR left(p_date,4)='0000' THEN RETURN '{"status":"invalid","field":"receivedOn","key":"dateInvalid"}'; END IF;
 BEGIN day:=p_date::date; EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN RETURN '{"status":"invalid","field":"receivedOn","key":"dateInvalid"}'; END;
 -- MGT-110-AC9: any valid calendar date, with no lease or current-date bound.
 IF NOT isfinite(day) OR to_char(day,'YYYY-MM-DD')<>p_date THEN RETURN '{"status":"invalid","field":"receivedOn","key":"dateInvalid"}'; END IF;
 IF p_request IS NULL OR p_amount IS NULL OR p_amount !~ '^[1-9][0-9]{0,15}$'
 OR (p_method IS NOT NULL AND p_method NOT IN ('bank_transfer','cash','other')) THEN RETURN '{"status":"invalid"}'; END IF;
 amount:=p_amount::bigint; IF amount>1000000000000000 THEN RETURN '{"status":"invalid"}'; END IF;
 IF NOT app.b011_receipt_lease_state_allowed(l.status::text) THEN RETURN '{"status":"state"}'; END IF;
 IF p_receipt IS NOT NULL AND old.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 IF p_receipt IS NOT NULL AND (old.revision_no IS DISTINCT FROM p_expected OR old.currency<>l.currency) THEN RETURN '{"status":"stale"}'; END IF;
 IF old.event_type='void' THEN RETURN '{"status":"state"}'; END IF;
 IF p_proof IS NOT NULL AND (proof.id IS NULL OR proof.actor_id<>a.actor OR proof.session_id<>p_session OR proof.status<>'uploaded' OR proof.expires_at<=clock_timestamp()) THEN RETURN '{"status":"not_found"}'; END IF;
 candidate:=total.amount::numeric-coalesce(old.amount_minor,0)+amount;
 IF candidate>1000000000000000 THEN RETURN '{"status":"limit"}'; END IF;
 IF candidate>l.deposit_amount_minor AND (p_confirm IS DISTINCT FROM true OR p_source IS DISTINCT FROM total.revision OR p_agreed IS DISTINCT FROM l.deposit_amount_minor) THEN
 RETURN jsonb_build_object('status','over_receipt','excessMinor',(candidate-l.deposit_amount_minor)::text,'sourceRevision',total.revision::text,'agreedMinor',l.deposit_amount_minor::text,'currency',btrim(l.currency)); END IF;
 rid:=coalesce(p_receipt,gen_random_uuid()); rn:=coalesce(old.revision_no,0)+1;
 INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id)
 SELECT p_org,p_lease,rid,rn,old.id,day,amount,l.currency,c.minor_unit,p_method,p_proof,a.actor,a.native_role,p_request FROM public.currencies c WHERE c.code=l.currency RETURNING id INTO rowid;
 INSERT INTO app.deposit_receipt_heads VALUES(p_org,p_lease,rid,rowid) ON CONFLICT(org_id,lease_id,receipt_id) DO UPDATE SET current_revision_id=excluded.current_revision_id;
 INSERT INTO app.deposit_receipt_state VALUES(p_org,p_lease,total.revision+1) ON CONFLICT(org_id,lease_id) DO UPDATE SET source_revision=excluded.source_revision;
 IF p_proof IS NOT NULL THEN UPDATE app.b011_receipt_proofs SET status='attached' WHERE id=p_proof; END IF;
 IF h.draft_version IS NOT NULL THEN
 UPDATE app.deposit_settlement_records SET draft_deposit_minor=candidate::bigint,receipt_source_revision=total.revision+1,document_revision=document_revision+1 WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES(p_org,p_lease,h.id,h.document_revision+1,'refresh_deposit',app.b011_snapshot(h.id,h.draft_version),a.actor,h.draft_version);
 END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
 VALUES(p_org,a.actor,a.native_role,'deposit_receipts',rowid::text,'insert',CASE WHEN old.id IS NULL THEN 'deposit_receipt_recorded' ELSE 'deposit_receipt_corrected' END,
 CASE WHEN old.id IS NOT NULL THEN to_jsonb(old)-'proof_file_id' END,jsonb_build_object('leaseId',p_lease,'receiptId',rid,'revision',rn,'amountMinor',p_amount,'receivedOn',p_date,'method',p_method,'sourceRevision',total.revision+1),p_request::text,clock_timestamp());
 answer:=jsonb_build_object('status','saved','receiptId',rid,'revision',rn,'sourceRevision',(total.revision+1)::text,'amountMinor',candidate::text);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,payload,answer) VALUES(p_org,p_request,op,a.actor,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b011_receipt_write(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text,text,text,uuid,boolean,bigint,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b011_receipt_write(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text,text,text,uuid,boolean,bigint,bigint) TO service_role;
-- MGT-110-AC10: current-head-only terminal event; exact replay precedes head checks.
CREATE FUNCTION app.b011_receipt_void(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,
 p_receipt uuid,p_expected int,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l public.leases; old app.deposit_receipts; h app.deposit_settlement_records;
 total record; candidate bigint; rowid uuid; rn int; payload jsonb; prior jsonb; answer jsonb;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org||'/'||p_request,0)); END IF;
 PERFORM 1 FROM public.platform_settings WHERE key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org||'/'||p_lease,0));
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR UPDATE;
 SELECT * INTO total FROM app.b011_receipt_total(p_org,p_lease);
 SELECT r.* INTO old FROM app.deposit_receipt_heads x JOIN app.deposit_receipts r ON r.id=x.current_revision_id
 WHERE x.org_id=p_org AND x.lease_id=p_lease AND x.receipt_id=p_receipt;
 SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND status<>'void' FOR UPDATE;
 PERFORM 1 FROM public.currencies WHERE code=l.currency FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF l.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 payload:=jsonb_build_object('lease',p_lease,'receipt',p_receipt,'expected',p_expected,'reason',p_reason);
 prior:=app.b011_replay(p_org,p_request,'void_deposit_receipt',a.actor,NULL,payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF p_request IS NULL OR p_receipt IS NULL OR p_expected IS NULL OR p_expected<1 THEN RETURN '{"status":"invalid"}'; END IF;
 IF p_reason IS NULL OR p_reason !~ '[^[:space:]]' OR char_length(p_reason)>500 THEN RETURN '{"status":"invalid","field":"reason"}'; END IF;
 -- MGT-110-AC10 clarification (hub #194): 作廢 works in any lease state; only recording/更正 keep the Q2 rule.
 IF old.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 IF old.revision_no IS DISTINCT FROM p_expected THEN RETURN '{"status":"stale"}'; END IF;
 IF old.event_type='void' THEN RETURN '{"status":"state"}'; END IF;
 candidate:=total.amount-old.amount_minor; rn:=old.revision_no+1;
 INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,event_type,void_reason)
 VALUES(p_org,p_lease,p_receipt,rn,old.id,old.received_on,old.amount_minor,old.currency,old.minor_unit,old.method,old.proof_file_id,a.actor,a.native_role,p_request,'void',p_reason) RETURNING id INTO rowid;
 UPDATE app.deposit_receipt_heads SET current_revision_id=rowid WHERE org_id=p_org AND lease_id=p_lease AND receipt_id=p_receipt;
 UPDATE app.deposit_receipt_state SET source_revision=total.revision+1 WHERE org_id=p_org AND lease_id=p_lease;
 IF h.draft_version IS NOT NULL THEN
 UPDATE app.deposit_settlement_records SET draft_deposit_minor=candidate,receipt_source_revision=total.revision+1,document_revision=document_revision+1 WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES(p_org,p_lease,h.id,h.document_revision+1,'void_deposit_receipt',app.b011_snapshot(h.id,h.draft_version),a.actor,h.draft_version);
 END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
 VALUES(p_org,a.actor,a.native_role,'deposit_receipts',rowid::text,'insert','deposit_receipt_voided',to_jsonb(old)-'proof_file_id',
 jsonb_build_object('leaseId',p_lease,'receiptId',p_receipt,'revision',rn,'reason',p_reason,'sourceRevision',total.revision+1),p_request::text,clock_timestamp());
 answer:=jsonb_build_object('status','saved','receiptId',p_receipt,'revision',rn,'sourceRevision',(total.revision+1)::text,'amountMinor',candidate::text,'eventType','void');
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,payload,answer) VALUES(p_org,p_request,'void_deposit_receipt',a.actor,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b011_receipt_void(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b011_receipt_void(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text) TO service_role;
CREATE OR REPLACE FUNCTION app.b011_open(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l record; unit smallint; existing uuid; sid uuid; payload jsonb; prior jsonb; answer jsonb; source record; legacy app.b011_requests;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Locks (design §6), all before admission.
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 SELECT x.status::text AS status, btrim(x.currency) AS currency INTO l FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT c.minor_unit INTO unit FROM public.currencies c WHERE c.code=l.currency FOR KEY SHARE;
 SELECT r.id INTO existing FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.status<>'void' FOR UPDATE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease);
 SELECT * INTO legacy FROM app.b011_requests WHERE org_id=p_org AND request_id=p_request;
 IF legacy.request_id IS NOT NULL AND legacy.op='open' AND legacy.payload ? 'deposit' THEN
  IF legacy.settlement_id IS NOT NULL OR legacy.actor_user_id<>a.actor OR legacy.payload->>'lease' IS DISTINCT FROM p_lease::text
    OR (p_deposit_minor IS NOT NULL AND legacy.payload->>'deposit' IS DISTINCT FROM p_deposit_minor::text)
  THEN RETURN '{"status":"conflict"}'; END IF;
  RETURN legacy.answer||'{"replayed":true}'::jsonb;
 END IF;
 -- The legacy signature is replay-only when an amount is supplied.
 IF p_deposit_minor IS NOT NULL THEN RETURN '{"status":"invalid"}'; END IF;
 prior := app.b011_replay(p_org, p_request, 'open', a.actor, NULL, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 p_deposit_minor:=source.amount;
 IF l.status IS NULL OR unit IS NULL THEN
  RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF l.status NOT IN ('active','ended','terminated') THEN RETURN '{"status":"state"}'::jsonb; END IF;
 IF existing IS NOT NULL THEN RETURN jsonb_build_object('status','exists','settlementId',existing); END IF;
 INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,
  document_revision,sent_version,draft_version,draft_deposit_minor,minor_unit,receipt_source_revision)
 VALUES (p_org,p_lease,'move_out','draft',p_deposit_minor,l.currency,a.actor,1,0,1,p_deposit_minor,unit,source.revision) RETURNING id INTO sid;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,sid,1,'open',app.b011_snapshot(sid,1),a.actor,1);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_records',sid::text,'insert','deposit_settlement_opened',
  jsonb_build_object('leaseId',p_lease,'depositMinor',p_deposit_minor::text,'currency',l.currency,'revision',1),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',sid,'revision',1,'draftVersion',1);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,'open',a.actor,NULL,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;
CREATE OR REPLACE FUNCTION app.b011_edit_draft(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_op text, p_line uuid, p_category text, p_amount_minor bigint, p_note text,
 p_source_charge uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; ln app.deposit_settlement_lines; src app.deposit_settlement_lines;
 charge_ok boolean := false; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint; cat text; note text; live_count int;
 new_line uuid; next_seq int; event text; old_row jsonb; new_row jsonb; row_table text := 'deposit_settlement_lines'; row_key text; source record;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 IF p_op='begin_correction' AND h.sent_version > 0 THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version ORDER BY x.id FOR KEY SHARE;
  PERFORM 1 FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id IN
   (SELECT x.source_lease_charge_id FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL)
   ORDER BY c.id FOR KEY SHARE;
 END IF;
 IF p_source_charge IS NOT NULL AND p_op='save_line' THEN
  SELECT true INTO charge_ok FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id=p_source_charge FOR KEY SHARE;
 END IF;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL OR p_op IS NULL
   OR p_op NOT IN ('save_line','remove_line','set_deposit','begin_correction') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 cat := btrim(p_category); note := coalesce(btrim(p_note),'');
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'line',p_line,'category',cat,
  'amount',p_amount_minor::text,'note',note,'sourceCharge',p_source_charge,'deposit',p_deposit_minor::text);
 prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 IF p_op='set_deposit' THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF p_expected_revision IS DISTINCT FROM h.document_revision THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 rev := h.document_revision + 1;
 IF p_op='begin_correction' THEN
  IF h.status <> 'confirmed' OR h.draft_version IS NOT NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v := h.sent_version + 1;
  UPDATE app.deposit_settlement_records SET draft_version=v, draft_deposit_minor=source.amount, receipt_source_revision=source.revision, document_revision=rev
   WHERE id=h.id;
  INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
   source_lease_charge_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,
   x.amount_minor,a.actor,v,x.id
  FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL ORDER BY x.seq;
  -- Immutable assets are shared; no pre-lock of assets or handover records.
  INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,version_no,asset_id,kind,handover_attachment_id,created_by,copied_from_evidence_id)
  SELECT l.org_id,l.lease_id,l.settlement_id,l.id,v,e.asset_id,e.kind,e.handover_attachment_id,a.actor,e.id
  FROM app.deposit_settlement_lines l JOIN app.deposit_settlement_evidence e ON e.line_id=l.copied_from_line_id
  WHERE l.settlement_id=h.id AND l.version_no=v ORDER BY l.id,e.id;
  event := 'deposit_settlement_correction_started'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
  new_row := jsonb_build_object('draftVersion',v,'depositMinor',source.amount::text,'revision',rev);
 ELSE
  IF h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v := h.draft_version;
  IF p_op='set_deposit' THEN
   IF p_deposit_minor IS NULL OR p_deposit_minor < 0 OR p_deposit_minor > 1000000000000000 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_records SET draft_deposit_minor=p_deposit_minor, document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_deposit_set'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
   old_row := jsonb_build_object('depositMinor',h.draft_deposit_minor::text);
   new_row := jsonb_build_object('depositMinor',p_deposit_minor::text,'version',v,'revision',rev);
  ELSIF p_op='remove_line' THEN
   SELECT * INTO ln FROM app.deposit_settlement_lines x WHERE x.id=p_line AND x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
   IF ln.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_lines SET removed_at=clock_timestamp() WHERE id=ln.id;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_line_removed'; row_key := ln.id::text;
   old_row := jsonb_build_object('category',ln.item_key,'amountMinor',ln.amount_minor::text);
   new_row := jsonb_build_object('removed',true,'version',v,'revision',rev);
  ELSE -- save_line
   IF cat IS NULL OR char_length(cat) NOT BETWEEN 1 AND 180 OR p_amount_minor IS NULL OR p_amount_minor < 1
     OR p_amount_minor > 1000000000000000 OR char_length(note) > 4000 OR (p_source_charge IS NOT NULL AND NOT coalesce(charge_ok,false)) THEN
    RETURN '{"status":"invalid"}'::jsonb; END IF;
   IF p_line IS NULL THEN
    SELECT count(*) INTO live_count FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
    IF live_count >= 200 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT coalesce(max(x.seq),0)+1 INTO next_seq FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v;
    INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
     source_lease_charge_id,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,a.actor,v) RETURNING id INTO new_line;
    event := 'deposit_settlement_line_saved'; row_key := new_line::text;
    new_row := jsonb_build_object('category',cat,'amountMinor',p_amount_minor::text,'note',note,'version',v,'revision',rev);
   ELSE
    SELECT * INTO ln FROM app.deposit_settlement_lines x WHERE x.id=p_line AND x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
    IF ln.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines SET item_key=cat, amount_minor=p_amount_minor, reason=note, source_lease_charge_id=p_source_charge,
     corrected_at=CASE WHEN src.id IS NOT NULL AND (src.amount_minor<>p_amount_minor OR src.item_key<>cat OR src.reason<>note
       OR src.source_lease_charge_id IS DISTINCT FROM p_source_charge) THEN clock_timestamp() END
    WHERE id=ln.id;
    new_line := ln.id; event := 'deposit_settlement_line_saved'; row_key := ln.id::text;
    old_row := jsonb_build_object('category',ln.item_key,'amountMinor',ln.amount_minor::text,'note',ln.reason);
    new_row := jsonb_build_object('category',cat,'amountMinor',p_amount_minor::text,'note',note,'version',v,'revision',rev);
   END IF;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
  END IF;
 END IF;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,p_op,app.b011_snapshot(h.id,v),a.actor,v);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,row_table,row_key,CASE WHEN old_row IS NULL AND p_op='save_line' THEN 'insert' ELSE 'update' END::public.audit_action,
  event,old_row,new_row,p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'draftVersion',v,'lineId',new_line);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,p_op,a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;
CREATE OR REPLACE FUNCTION app.b011_send(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_expected_deposit_minor bigint, p_expected_total_minor bigint, p_expected_line_count int, p_expected_source_revision bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint;
 d bigint; t numeric; n int; lines jsonb; removed jsonb; source record;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 PERFORM 1 FROM public.currencies c WHERE c.code=btrim(h.currency) FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'deposit',p_expected_deposit_minor::text,
  'total',p_expected_total_minor::text,'lineCount',p_expected_line_count,'receiptSourceRevision',p_expected_source_revision::text);
 prior := app.b011_replay(p_org, p_request, 'send', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
 v := h.draft_version; d := h.draft_deposit_minor;
 SELECT coalesce(sum(x.amount_minor),0), count(*) INTO t, n FROM app.deposit_settlement_lines x
  WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
 IF t > 1000000000000000 THEN RETURN jsonb_build_object('status','invalid','reason','total_cap'); END IF;
 IF p_expected_source_revision IS DISTINCT FROM source.revision OR h.receipt_source_revision IS DISTINCT FROM source.revision OR d IS DISTINCT FROM source.amount OR p_expected_revision IS DISTINCT FROM h.document_revision OR p_expected_deposit_minor IS DISTINCT FROM d
   OR p_expected_total_minor IS DISTINCT FROM t::bigint OR p_expected_line_count IS DISTINCT FROM n THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n);
 END IF;
 rev := h.document_revision + 1;
 lines := app.b011_lines_json(h.id, v, false); removed := app.b011_lines_json(h.id, v, true);
 INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
  refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,removed,request_id,sent_by,receipt_source_revision)
 VALUES (p_org,p_lease,h.id,v,d,t::bigint,greatest(d - t::bigint,0),greatest(t::bigint - d,0),btrim(h.currency),h.minor_unit,n,lines,removed,
  p_request,a.actor,source.revision);
 UPDATE app.deposit_settlement_records SET status='confirmed', sent_version=v, draft_version=NULL, deposit_held_minor=d,
  confirmed_total_deduction_minor=t::bigint, confirmed_at=clock_timestamp(), draft_deposit_minor=NULL, document_revision=rev
 WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'send',app.b011_snapshot(h.id,v),a.actor,v);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_records',h.id::text,'update','deposit_settlement_sent',
  jsonb_build_object('version',v,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n,'revision',rev),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'versionNo',v,'position',app.b011_position(h.id));
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,'send',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;
CREATE OR REPLACE FUNCTION app.b011_send(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,
 p_settlement uuid,p_expected_revision bigint,p_expected_deposit_minor bigint,p_expected_total_minor bigint,p_expected_line_count int)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 RETURN '{"status":"invalid"}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int,bigint) TO service_role;
CREATE OR REPLACE FUNCTION app.b011_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_kind text, p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; staff boolean; h app.deposit_settlement_records; versions jsonb; refunds jsonb; topups jsonb; draft jsonb; agreed bigint;
BEGIN
 PERFORM app.b011_scope(p_org, p_live, p_env); -- scope/pin mismatch stays 42501 (as merged in lpq69); flag checked below
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF actor IS NULL OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR p_lease IS NULL THEN
  RAISE EXCEPTION 'Invalid settlement view' USING ERRCODE='22023'; END IF;
 IF NOT app.b011_enabled(p_org, p_live, p_env) THEN RETURN NULL; END IF;
 staff := p_kind='staff';
 IF staff THEN
  IF app.b056_member_paused(p_org, actor) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM public.b017_authorize(p_org, actor, p_session, 'pay.record', false);
  PERFORM app.b011_recheck(p_live, p_session, actor);
 ELSIF p_kind='tenant' THEN
  IF NOT EXISTS (SELECT 1 FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id=actor AND c.archived_at IS NULL
    AND l.status::text<>'draft') THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSE
  IF NOT EXISTS (SELECT 1 FROM public.leases l
   JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE l.org_id=p_org AND l.id=p_lease
    AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
    AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
    AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)) THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.status<>'void';
 IF h.id IS NULL OR (NOT staff AND h.sent_version = 0) THEN RETURN NULL; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('versionNo',v.version_no,'receiptSourceRevision',v.receipt_source_revision::text,'sentAt',v.sent_at,'depositMinor',v.deposit_held_minor::text,
   'totalMinor',v.total_deduction_minor::text,'refundDueMinor',v.refund_due_minor::text,'topupDueMinor',v.topup_due_minor::text,
   'lines',CASE WHEN staff THEN v.lines ELSE app.b011_portal_evidence_lines(v.lines) END,
   'removed',CASE WHEN staff THEN v.removed ELSE app.b011_portal_evidence_lines(v.removed) END) ORDER BY v.version_no),'[]'::jsonb)
 INTO versions FROM app.deposit_settlement_versions v WHERE v.org_id=p_org AND v.lease_id=p_lease AND v.settlement_id=h.id;
 SELECT coalesce(jsonb_agg(CASE WHEN staff THEN jsonb_build_object('amountMinor',p.amount_minor::text,'paidOn',p.paid_on::text,'method',p.method)
   ELSE jsonb_build_object('amountMinor',p.amount_minor::text,'paidOn',p.paid_on::text) END ORDER BY p.reported_at,p.id),'[]'::jsonb)
 INTO refunds FROM app.deposit_settlement_payments p
 WHERE p.org_id=p_org AND p.lease_id=p_lease AND p.settlement_id=h.id AND p.direction='refund';
 SELECT coalesce(jsonb_agg(jsonb_build_object('amountMinor',t.amount_minor::text,'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;
 IF staff THEN
  SELECT l.deposit_amount_minor INTO agreed FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease;
  IF h.draft_version IS NOT NULL THEN
   draft := jsonb_build_object('versionNo',h.draft_version,'revision',h.document_revision,'receiptSourceRevision',h.receipt_source_revision::text)
    || jsonb_build_object('snapshot',app.b011_snapshot(h.id,h.draft_version));
  END IF;
 END IF;
 -- Money reader's any-party admission is unchanged; photo descriptors use handover's narrower gate.
 IF p_kind='tenant' AND NOT EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id=actor AND c.is_tenant AND c.archived_at IS NULL AND lp.role IN ('primary','co_tenant')) THEN
  SELECT coalesce(jsonb_agg(jsonb_set(v,'{lines}',(SELECT coalesce(jsonb_agg(l-'evidence'),'[]'::jsonb) FROM jsonb_array_elements(v->'lines') l))),'[]'::jsonb)
   INTO versions FROM jsonb_array_elements(versions) v;
 END IF;
 RETURN jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'status',h.status,'currency',btrim(h.currency),'minorUnit',h.minor_unit,
  'sentVersion',h.sent_version,'revision',CASE WHEN staff THEN h.document_revision END,
  'agreedDepositMinor',CASE WHEN staff THEN agreed::text END,'versions',versions,'position',app.b011_position(h.id),
  'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff);
END $$;
CREATE OR REPLACE FUNCTION app.b011_snapshot(p_settlement uuid, p_version int) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.deposit_settlement_records; d bigint; t numeric;
BEGIN
 SELECT * INTO r FROM app.deposit_settlement_records x WHERE x.id=p_settlement;
 d := CASE WHEN r.draft_version = p_version THEN r.draft_deposit_minor ELSE r.deposit_held_minor END;
 SELECT coalesce(sum(l.amount_minor),0) INTO t FROM app.deposit_settlement_lines l
  WHERE l.settlement_id=p_settlement AND l.version_no=p_version AND l.removed_at IS NULL;
 RETURN jsonb_build_object('status',r.status,'sentVersion',r.sent_version,'draftVersion',r.draft_version,
  'depositHeldMinor',r.deposit_held_minor::text,'draftDepositMinor',r.draft_deposit_minor::text,
  'receiptSourceRevision',r.receipt_source_revision::text,'lines',app.b011_lines_json(p_settlement,p_version,false),'removed',app.b011_lines_json(p_settlement,p_version,true),
  'totals',jsonb_build_object('depositMinor',d::text,'totalMinor',t::text,
   'refundDueMinor',greatest(d - t,0)::text,'topupDueMinor',greatest(t - d,0)::text));
END $$;
-- Staff-only reader and receipt-specific private proof intents. Never grants settlement evidence access.
CREATE FUNCTION app.b011_receipt_access(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_op text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l public.leases; i app.b011_receipt_proofs; total record; answer jsonb; prior jsonb; req uuid; proof uuid;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 req:=(p_data->>'requestId')::uuid; proof:=(p_data->>'intentId')::uuid;
 IF req IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org||'/'||req,0)); END IF;
 PERFORM 1 FROM public.platform_settings WHERE key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org||'/'||p_lease,0));
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease FOR KEY SHARE;
 SELECT * INTO i FROM app.b011_receipt_proofs WHERE org_id=p_org AND lease_id=p_lease AND id=proof FOR UPDATE;
 PERFORM 1 FROM public.currencies WHERE code=l.currency FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF l.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 IF p_op='read' THEN
 SELECT * INTO total FROM app.b011_receipt_total(p_org,p_lease);
 RETURN jsonb_build_object('status','ready','amountMinor',total.amount::text,'sourceRevision',total.revision::text,'agreedMinor',l.deposit_amount_minor::text,'currency',btrim(l.currency),
 'receipts',coalesce((SELECT jsonb_agg(jsonb_build_object('receiptId',r.receipt_id,'revision',r.revision_no,'eventType',r.event_type,'voidReason',r.void_reason,'amountMinor',r.amount_minor::text,'receivedOn',r.received_on::text,'method',r.method,'proofId',r.proof_file_id,'createdBy',r.created_by,'createdAt',r.created_at) ORDER BY r.created_at,r.id) FROM app.deposit_receipts r WHERE r.org_id=p_org AND r.lease_id=p_lease),'[]'::jsonb));
 ELSIF p_op='prepare' THEN
 IF req IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 prior:=app.b011_replay(p_org,req,'prepare_receipt_proof',a.actor,NULL,jsonb_build_object('lease',p_lease,'data',p_data));
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF NOT app.b011_receipt_lease_state_allowed(l.status::text) THEN RETURN '{"status":"state"}'; END IF;
 IF p_data->>'mime' IS NULL OR p_data->>'mime' NOT IN ('image/jpeg','image/png','image/webp','application/pdf')
 OR coalesce(p_data->>'size','') !~ '^[0-9]{1,7}$' OR (p_data->>'size')::int NOT BETWEEN 1 AND 5242880
 OR coalesce(length(p_data->>'fileName'),0) NOT BETWEEN 1 AND 180 THEN RETURN '{"status":"invalid"}'; END IF;
 INSERT INTO app.b011_receipt_proofs(org_id,lease_id,actor_id,session_id,file_name,mime,size_bytes)
 VALUES(p_org,p_lease,a.actor,p_session,p_data->>'fileName',p_data->>'mime',(p_data->>'size')::int) RETURNING * INTO i;
 answer:=jsonb_build_object('status','prepared','intentId',i.id);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,payload,answer)
 VALUES(p_org,req,'prepare_receipt_proof',a.actor,jsonb_build_object('lease',p_lease,'data',p_data),answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}'::jsonb;
 ELSIF p_op IN ('bytes','proof') THEN
 IF i.id IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 IF p_op='bytes' THEN
 IF i.actor_id<>a.actor OR i.session_id<>p_session OR i.status='attached' OR i.expires_at<=clock_timestamp() THEN RETURN '{"status":"not_found"}'; END IF;
 IF p_data->>'sha256' IS NOT NULL THEN
 IF p_data->>'sha256' !~ '^[0-9a-f]{64}$' OR (i.sha256 IS NOT NULL AND i.sha256<>p_data->>'sha256') THEN RETURN '{"status":"conflict"}'; END IF;
 IF i.status='pending' THEN UPDATE app.b011_receipt_proofs SET status='uploaded',sha256=p_data->>'sha256' WHERE id=i.id RETURNING * INTO i; END IF;
 END IF;
 ELSE
 IF i.status<>'attached' OR NOT EXISTS(SELECT 1 FROM app.deposit_receipts r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.proof_file_id=i.id) THEN RETURN '{"status":"not_found"}'; END IF;
 END IF;
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN jsonb_build_object('status','ready','path','org/'||p_org||'/receipts/'||p_lease||'/'||i.id||'/sealed','fileName',i.file_name,'mime',i.mime,'size',i.size_bytes,'sha256',i.sha256);
 END IF;
 RETURN '{"status":"invalid"}';
END $$;
REVOKE ALL ON FUNCTION app.b011_receipt_access(uuid,uuid,text,uuid,uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b011_receipt_access(uuid,uuid,text,uuid,uuid,text,jsonb) TO service_role;
COMMIT;

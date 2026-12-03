-- B-135 (c), hub #293 DECISIONS/BUILD-ORDER (Ron 2026-12-01); Tier 2.
-- NULL means unknown/legacy; no default or backfill. The existing append-only receipt guard covers every column.
-- CREATE OR REPLACE preserves both writers' existing owners and ACLs (PUBLIC/anon/authenticated revoked).
BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE app.deposit_receipts ADD COLUMN IF NOT EXISTS deposit_custodian text NULL CHECK (deposit_custodian IN ('owner','company'));

-- b011_receipt_write: rebuilt from 20261127200000_b011_receipt_record_stale.sql
CREATE OR REPLACE FUNCTION app.b011_receipt_write(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,
 p_receipt uuid,p_expected int,p_date text,p_amount text,p_method text,p_proof uuid,p_confirm boolean,p_source bigint,p_agreed bigint,p_expected_source bigint)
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
 payload:=jsonb_build_object('lease',p_lease,'receipt',p_receipt,'expected',p_expected,'date',p_date,'amount',p_amount,'method',p_method,'proof',p_proof,'confirm',p_confirm,'source',p_source,'agreed',p_agreed,'expectedSourceRevision',p_expected_source);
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
 -- MGT-110-AC11: compare the displayed source under the existing lease lock, after exact replay.
 -- MGT-110-AC11: the check applies when the caller sends the revision it displayed (the 押金 page always does); server callers without it keep the merged #363 behaviour.
 IF p_receipt IS NULL AND p_expected_source IS NOT NULL AND p_expected_source IS DISTINCT FROM total.revision THEN RETURN '{"status":"stale"}'; END IF;
 IF old.event_type='void' THEN RETURN '{"status":"state"}'; END IF;
 IF p_proof IS NOT NULL AND (proof.id IS NULL OR proof.actor_id<>a.actor OR proof.session_id<>p_session OR proof.status<>'uploaded' OR proof.expires_at<=clock_timestamp()) THEN RETURN '{"status":"not_found"}'; END IF;
 candidate:=total.amount::numeric-coalesce(old.amount_minor,0)+amount;
 IF candidate>1000000000000000 THEN RETURN '{"status":"limit"}'; END IF;
 IF candidate>l.deposit_amount_minor AND (p_confirm IS DISTINCT FROM true OR p_source IS DISTINCT FROM total.revision OR p_agreed IS DISTINCT FROM l.deposit_amount_minor) THEN
 RETURN jsonb_build_object('status','over_receipt','excessMinor',(candidate-l.deposit_amount_minor)::text,'sourceRevision',total.revision::text,'agreedMinor',l.deposit_amount_minor::text,'currency',btrim(l.currency)); END IF;
 rid:=coalesce(p_receipt,gen_random_uuid()); rn:=coalesce(old.revision_no,0)+1;
 -- B-135 (c): until the custodian setting ships (B-049), stamp owner only on a new receipt.
 INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,deposit_custodian)
 SELECT p_org,p_lease,rid,rn,old.id,day,amount,l.currency,c.minor_unit,p_method,p_proof,a.actor,a.native_role,p_request,
  CASE WHEN old.id IS NULL THEN 'owner' ELSE old.deposit_custodian END FROM public.currencies c WHERE c.code=l.currency RETURNING id INTO rowid;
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

-- b011_receipt_void: rebuilt from 20261127100000_b011_mgt110_receipts.sql
CREATE OR REPLACE FUNCTION app.b011_receipt_void(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,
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
 -- B-135 (c): preserve the previous revision custodian, including legacy NULL.
 INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,event_type,void_reason,deposit_custodian)
 VALUES(p_org,p_lease,p_receipt,rn,old.id,old.received_on,old.amount_minor,old.currency,old.minor_unit,old.method,old.proof_file_id,a.actor,a.native_role,p_request,'void',p_reason,old.deposit_custodian) RETURNING id INTO rowid;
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
COMMIT;

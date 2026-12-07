-- J3.2 C / MGT-169-AC6, MGT-110, MGT-170-AC6; CoS 12/06.
-- No flag data change, historical backfill or outbound.
BEGIN;
SET LOCAL lock_timeout='5s';

-- Reference the immutable occurrence (not the invoice row directly): receipt
-- corrections and voids also hold the B-011 lock, and must not lock invoices.
ALTER TABLE app.j32_full_bill_occurrences ADD UNIQUE(org_id,lease_id,invoice_id,id);
ALTER TABLE app.deposit_receipts
 ADD COLUMN source_invoice_id uuid,
 ADD COLUMN source_occurrence_id uuid,
 ADD CHECK ((source_invoice_id IS NULL)=(source_occurrence_id IS NULL)),
 ADD FOREIGN KEY(org_id,lease_id,source_invoice_id,source_occurrence_id)
 REFERENCES app.j32_full_bill_occurrences(org_id,lease_id,invoice_id,id);
CREATE FUNCTION app.j32_receipt_source() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior app.deposit_receipts;
BEGIN
 IF NEW.supersedes_id IS NOT NULL THEN
  SELECT * INTO STRICT prior FROM app.deposit_receipts r
   WHERE (r.org_id,r.lease_id,r.receipt_id,r.id)=(NEW.org_id,NEW.lease_id,NEW.receipt_id,NEW.supersedes_id);
  IF (NEW.source_invoice_id IS NOT NULL AND NEW.source_invoice_id IS DISTINCT FROM prior.source_invoice_id)
     OR (NEW.source_occurrence_id IS NOT NULL AND NEW.source_occurrence_id IS DISTINCT FROM prior.source_occurrence_id) THEN
   RAISE EXCEPTION 'j32_receipt_source_immutable' USING ERRCODE='23514';
  END IF;
  NEW.source_invoice_id:=prior.source_invoice_id;
  NEW.source_occurrence_id:=prior.source_occurrence_id;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.j32_receipt_source() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER j32_receipt_source BEFORE INSERT ON app.deposit_receipts FOR EACH ROW EXECUTE FUNCTION app.j32_receipt_source();

CREATE TABLE app.j32_first_bill_deposit_decisions (
 org_id uuid NOT NULL,lease_id uuid NOT NULL,invoice_id uuid NOT NULL,occurrence_id uuid NOT NULL,
 decision text NOT NULL CHECK(decision IN ('created','matched','ambiguous')),
 receipt_id uuid,receipt_revision_id uuid,request_id uuid NOT NULL,
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,invoice_id),UNIQUE(org_id,request_id),
 CHECK ((decision='ambiguous')=(receipt_id IS NULL)),
 CHECK ((receipt_id IS NULL)=(receipt_revision_id IS NULL)),
 FOREIGN KEY(org_id,lease_id,invoice_id,occurrence_id) REFERENCES app.j32_full_bill_occurrences(org_id,lease_id,invoice_id,id),
 FOREIGN KEY(org_id,lease_id,receipt_id,receipt_revision_id) REFERENCES app.deposit_receipts(org_id,lease_id,receipt_id,id)
);
ALTER TABLE app.j32_first_bill_deposit_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.j32_first_bill_deposit_decisions FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER j32_deposit_decisions_append_only BEFORE UPDATE OR DELETE ON app.j32_first_bill_deposit_decisions
 FOR EACH ROW EXECUTE FUNCTION app.j32_issue_append_only();
CREATE TRIGGER j32_deposit_decisions_no_truncate BEFORE TRUNCATE ON app.j32_first_bill_deposit_decisions
 FOR EACH STATEMENT EXECUTE FUNCTION app.j32_issue_append_only();

-- The sole qualification predicate. Move-in invoices have no S2a occurrence.
CREATE FUNCTION app.j32_qualifying_deposit(p_org uuid,p_invoice uuid)
RETURNS TABLE(occurrence_id uuid,lease_id uuid,amount_minor bigint,currency char(3))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT o.id,o.lease_id,min(il.amount_minor),i.currency
 FROM app.j32_full_bill_occurrences o
 JOIN public.invoices i ON (i.org_id,i.lease_id,i.id)=(o.org_id,o.lease_id,o.invoice_id)
 JOIN public.invoice_lines il ON (il.org_id,il.invoice_id)=(i.org_id,i.id)
 WHERE o.org_id=p_org AND o.invoice_id=p_invoice AND i.source='recurring' AND o.snapshot->'plan'->'firstBill'='true'::jsonb
 AND il.charge_type='deposit' AND il.amount_minor>0
 GROUP BY o.id,o.lease_id,i.currency HAVING count(*)=1
$$;
REVOKE ALL ON FUNCTION app.j32_qualifying_deposit(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Shared B-011/B-135b receipt write core. Caller holds the lease advisory and
-- validates authority, amount, custodian, head and settlement before entry.
CREATE FUNCTION app.j32_receipt_write_core(p_org uuid,l public.leases,old app.deposit_receipts,h app.deposit_settlement_records,
 p_request uuid,rid uuid,rn int,day date,amount bigint,p_method text,p_proof uuid,p_actor uuid,p_role text,
 p_revision bigint,candidate numeric,v_custodian text,p_invoice uuid,p_occurrence uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE rowid uuid; p_lease uuid:=l.id;
BEGIN
 INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,deposit_custodian,source_invoice_id,source_occurrence_id)
 SELECT p_org,p_lease,rid,rn,old.id,day,amount,l.currency,c.minor_unit,p_method,p_proof,p_actor,p_role,p_request,
  CASE WHEN old.id IS NULL THEN coalesce(v_custodian,'owner') ELSE old.deposit_custodian END,p_invoice,p_occurrence FROM public.currencies c WHERE c.code=l.currency RETURNING id INTO rowid;
 INSERT INTO app.deposit_receipt_heads VALUES(p_org,p_lease,rid,rowid) ON CONFLICT(org_id,lease_id,receipt_id) DO UPDATE SET current_revision_id=excluded.current_revision_id;
 INSERT INTO app.deposit_receipt_state VALUES(p_org,p_lease,p_revision+1) ON CONFLICT(org_id,lease_id) DO UPDATE SET source_revision=excluded.source_revision;
 IF p_proof IS NOT NULL THEN UPDATE app.b011_receipt_proofs SET status='attached' WHERE id=p_proof; END IF;
 IF h.draft_version IS NOT NULL THEN
 UPDATE app.deposit_settlement_records SET draft_deposit_minor=candidate::bigint,receipt_source_revision=p_revision+1,document_revision=document_revision+1 WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES(p_org,p_lease,h.id,h.document_revision+1,'refresh_deposit',app.b011_snapshot(h.id,h.draft_version),p_actor,h.draft_version);
 END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
 VALUES(p_org,p_actor,p_role,'deposit_receipts',rowid::text,'insert',CASE WHEN old.id IS NULL THEN 'deposit_receipt_recorded' ELSE 'deposit_receipt_corrected' END,
 CASE WHEN old.id IS NOT NULL THEN to_jsonb(old)-'proof_file_id' END,jsonb_build_object('leaseId',p_lease,'receiptId',rid,'revision',rn,'amountMinor',amount::text,'receivedOn',to_char(day,'YYYY-MM-DD'),'method',p_method,'sourceRevision',p_revision+1,
 'depositCustodian',CASE WHEN old.id IS NULL THEN coalesce(v_custodian,'owner') ELSE old.deposit_custodian END)
 || CASE WHEN p_invoice IS NOT NULL THEN jsonb_build_object('sourceInvoiceId',p_invoice,'sourceOccurrenceId',p_occurrence) ELSE '{}'::jsonb END,p_request::text,clock_timestamp());
 RETURN rowid;
END $$;
REVOKE ALL ON FUNCTION app.j32_receipt_write_core(uuid,public.leases,app.deposit_receipts,app.deposit_settlement_records,uuid,uuid,int,date,bigint,text,uuid,uuid,text,bigint,numeric,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b011_receipt_write(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,
 p_receipt uuid,p_expected int,p_date text,p_amount text,p_method text,p_proof uuid,p_confirm boolean,p_source bigint,p_agreed bigint,p_expected_source bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l public.leases; old app.deposit_receipts; h app.deposit_settlement_records; proof app.b011_receipt_proofs;
 total record; candidate numeric; day date; amount bigint; rid uuid; rowid uuid; rn int; op text; payload jsonb; prior jsonb; answer jsonb;
 v_custodian text;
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
 -- B-135(b) MGT-83-AC6: with the custodian setting on, a NEW receipt records the custodian in force now.
 -- Same advisory keys as the setting writers (property, then each primary owner in uuid order), so a
 -- concurrent setting change lands wholly before or after this receipt. Nothing resolvable: refuse, write nothing.
 -- Before the over-receipt check, so nobody confirms an over-receipt and is then refused.
 IF old.id IS NULL AND app.b135b_enabled(p_org,p_live,p_env) THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('b135b/property/'||p_org||'/'||l.property_id,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('b135b/owner/'||p_org||'/'||o.owner_contact_id,0))
   FROM (SELECT DISTINCT po.owner_contact_id FROM public.property_owners po
         WHERE po.org_id=p_org AND po.property_id=l.property_id AND po.is_primary ORDER BY po.owner_contact_id) o;
  SELECT r.custodian INTO v_custodian FROM app.b135_resolve_custodian(p_org,l.property_id,clock_timestamp()) r;
  IF v_custodian IS NULL THEN RETURN '{"status":"custodian_missing"}'::jsonb; END IF;
 END IF;
 candidate:=total.amount::numeric-coalesce(old.amount_minor,0)+amount;
 IF candidate>1000000000000000 THEN RETURN '{"status":"limit"}'; END IF;
 IF candidate>l.deposit_amount_minor AND (p_confirm IS DISTINCT FROM true OR p_source IS DISTINCT FROM total.revision OR p_agreed IS DISTINCT FROM l.deposit_amount_minor) THEN
 RETURN jsonb_build_object('status','over_receipt','excessMinor',(candidate-l.deposit_amount_minor)::text,'sourceRevision',total.revision::text,'agreedMinor',l.deposit_amount_minor::text,'currency',btrim(l.currency)); END IF;
 rid:=coalesce(p_receipt,gen_random_uuid()); rn:=coalesce(old.revision_no,0)+1;
 -- B-135 (c)/(b): a new receipt stamps the resolved custodian (flag on) or owner (flag off); a correction keeps its stamp.
 rowid:=app.j32_receipt_write_core(p_org,l,old,h,p_request,rid,rn,day,amount,p_method,p_proof,a.actor,a.native_role,total.revision,candidate,v_custodian,NULL,NULL);
 answer:=jsonb_build_object('status','saved','receiptId',rid,'revision',rn,'sourceRevision',(total.revision+1)::text,'amountMinor',candidate::text);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,payload,answer) VALUES(p_org,p_request,op,a.actor,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;

-- Invoice locks are already held by lockAllocationInvoices. The only
-- caller is the shared allocation helper, inside its existing transaction.
CREATE FUNCTION app.j32_decide_paid_deposits(p_org uuid,p_payment uuid,p_invoices uuid[],p_actor uuid,p_role text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE pay public.payments; q record; l public.leases; old app.deposit_receipts; h app.deposit_settlement_records;
 total record; custodian text; req uuid; rid uuid; rowid uuid; outcome text; history_count int; live_count int; candidates jsonb; method text;
BEGIN
 SELECT * INTO STRICT pay FROM public.payments WHERE org_id=p_org AND id=p_payment AND status='confirmed' AND confirmed_by=p_actor;
 FOR q IN
  SELECT i.id AS invoice_id,d.* FROM public.invoices i
  CROSS JOIN LATERAL app.j32_qualifying_deposit(i.org_id,i.id) d
  WHERE i.org_id=p_org AND i.lease_id=pay.lease_id AND i.id=ANY(p_invoices) AND i.status='paid'
   AND EXISTS(SELECT 1 FROM public.payment_allocations a WHERE a.org_id=p_org AND a.payment_id=p_payment AND a.invoice_id=i.id)
  ORDER BY i.id
 LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org||'/'||q.lease_id,0));
  IF EXISTS(SELECT 1 FROM app.j32_first_bill_deposit_decisions d WHERE d.org_id=p_org AND d.invoice_id=q.invoice_id) THEN CONTINUE; END IF;
  SELECT * INTO STRICT l FROM public.leases WHERE org_id=p_org AND id=q.lease_id FOR SHARE;
  -- Strict B-135b resolution, no dependency on the settings UI flag.
  PERFORM pg_advisory_xact_lock(hashtextextended('b135b/property/'||p_org||'/'||l.property_id,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('b135b/owner/'||p_org||'/'||o.owner_contact_id,0))
   FROM (SELECT DISTINCT po.owner_contact_id FROM public.property_owners po WHERE po.org_id=p_org AND po.property_id=l.property_id AND po.is_primary ORDER BY po.owner_contact_id) o;
  SELECT r.custodian INTO custodian FROM app.b135_resolve_custodian(p_org,l.property_id,clock_timestamp()) r;
  IF custodian IS NULL THEN RAISE EXCEPTION 'j32_first_bill_custodian_missing' USING ERRCODE='J3201'; END IF;

  -- event_type CHECK permits only receipt/void; corrections remain receipt.
  SELECT count(*) FILTER(WHERE r.event_type='receipt'),
   coalesce(jsonb_agg(jsonb_build_object('receiptId',r.receipt_id,'amountMinor',r.amount_minor::text,'currency',r.currency,'eventType',r.event_type) ORDER BY r.receipt_id),'[]'::jsonb)
   INTO live_count,candidates
   FROM app.deposit_receipt_heads x JOIN app.deposit_receipts r ON (r.org_id,r.lease_id,r.receipt_id,r.id)=(x.org_id,x.lease_id,x.receipt_id,x.current_revision_id)
   WHERE x.org_id=p_org AND x.lease_id=q.lease_id;
  SELECT count(*) INTO history_count FROM app.deposit_receipts r WHERE r.org_id=p_org AND r.lease_id=q.lease_id;
  req:=md5('j32/deposit/'||p_org::text||'/'||q.invoice_id::text)::uuid;
  rid:=NULL;rowid:=NULL;
  IF history_count=0 THEN
   SELECT * INTO total FROM app.b011_receipt_total(p_org,q.lease_id);
   SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=q.lease_id AND status<>'void' FOR UPDATE;
   SELECT CASE WHEN count(DISTINCT p.method)=1 AND bool_and(p.method IS NOT NULL AND p.method::text IN ('bank_transfer','cash','other')) THEN pay.method::text END INTO method
    FROM public.payment_allocations a JOIN public.payments p ON (p.org_id,p.id)=(a.org_id,a.payment_id)
    WHERE a.org_id=p_org AND a.invoice_id=q.invoice_id AND p.status='confirmed';
   -- The bill, not the current deposit agreement, is the collected amount.
   l.currency:=q.currency;
   old:=NULL;
   rid:=gen_random_uuid();
   rowid:=app.j32_receipt_write_core(p_org,l,old,h,req,rid,1,pay.paid_on,q.amount_minor,method,NULL,p_actor,p_role,total.revision,q.amount_minor,custodian,q.invoice_id,q.occurrence_id);
   outcome:='created';
  ELSE
   SELECT r.* INTO old FROM app.deposit_receipt_heads x JOIN app.deposit_receipts r ON (r.org_id,r.lease_id,r.receipt_id,r.id)=(x.org_id,x.lease_id,x.receipt_id,x.current_revision_id)
    WHERE x.org_id=p_org AND x.lease_id=q.lease_id AND r.event_type='receipt' AND r.source_invoice_id IS NULL AND r.amount_minor=q.amount_minor AND r.currency=q.currency;
   IF live_count=1 AND old.id IS NOT NULL THEN
    outcome:='matched';rid:=old.receipt_id;rowid:=old.id;
   ELSE
    outcome:='ambiguous';
    INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
     VALUES(p_org,p_actor,p_role,'invoices',q.invoice_id::text,'update','j32_first_bill_deposit_ambiguous',
      jsonb_build_object('leaseId',q.lease_id,'amountMinor',q.amount_minor::text,'currency',q.currency,'candidates',candidates),req::text,clock_timestamp());
   END IF;
  END IF;
  INSERT INTO app.j32_first_bill_deposit_decisions(org_id,lease_id,invoice_id,occurrence_id,decision,receipt_id,receipt_revision_id,request_id)
   VALUES(p_org,q.lease_id,q.invoice_id,q.occurrence_id,outcome,rid,rowid,req);
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.j32_decide_paid_deposits(uuid,uuid,uuid[],uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- Deferred, check-only, no advisory/row lock acquisition. Inspect final
-- invoice state rather than the queued NEW row (several recalcs may occur).
CREATE FUNCTION app.j32_assert_paid_deposit_decision(p_org uuid,p_invoice uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM public.invoices i WHERE i.org_id=p_org AND i.id=p_invoice AND i.status='paid')
  AND EXISTS(SELECT 1 FROM app.j32_qualifying_deposit(p_org,p_invoice))
  AND NOT EXISTS(SELECT 1 FROM app.j32_first_bill_deposit_decisions d WHERE d.org_id=p_org AND d.invoice_id=p_invoice) THEN
  RAISE EXCEPTION 'j32_first_bill_deposit_decision_missing' USING ERRCODE='J3202';
 END IF;
END $$;
REVOKE ALL ON FUNCTION app.j32_assert_paid_deposit_decision(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.j32_paid_deposit_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE state text;
BEGIN
 SELECT i.status::text INTO state FROM public.invoices i WHERE i.org_id=NEW.org_id AND i.id=NEW.id;
 PERFORM app.j32_assert_paid_deposit_decision(NEW.org_id,NEW.id);
 IF TG_OP='UPDATE' AND OLD.status='paid' AND state IN ('open','partially_paid')
  AND EXISTS(SELECT 1 FROM app.deposit_receipt_heads x JOIN app.deposit_receipts r ON (r.org_id,r.lease_id,r.receipt_id,r.id)=(x.org_id,x.lease_id,x.receipt_id,x.current_revision_id)
   WHERE x.org_id=NEW.org_id AND x.lease_id=NEW.lease_id AND r.source_invoice_id=NEW.id AND r.event_type='receipt') THEN
  RAISE EXCEPTION 'j32_first_bill_deposit_reversal_refused' USING ERRCODE='J3203';
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.j32_paid_deposit_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE CONSTRAINT TRIGGER j32_paid_deposit_guard AFTER INSERT OR UPDATE ON public.invoices
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.j32_paid_deposit_guard();

-- Qualification can change without an invoice status write. Check both
-- affected invoice keys, including the former invoice on a moved/deleted line.
CREATE FUNCTION app.j32_paid_deposit_invoice_key_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP<>'DELETE' THEN
  PERFORM app.j32_assert_paid_deposit_decision(NEW.org_id,NEW.invoice_id);
 END IF;
 IF TG_OP='DELETE' THEN
  PERFORM app.j32_assert_paid_deposit_decision(OLD.org_id,OLD.invoice_id);
 ELSIF TG_OP='UPDATE' THEN
  IF (OLD.org_id,OLD.invoice_id) IS DISTINCT FROM (NEW.org_id,NEW.invoice_id) THEN
   PERFORM app.j32_assert_paid_deposit_decision(OLD.org_id,OLD.invoice_id);
  END IF;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.j32_paid_deposit_invoice_key_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE CONSTRAINT TRIGGER j32_paid_deposit_line_guard AFTER INSERT OR UPDATE OR DELETE ON public.invoice_lines
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.j32_paid_deposit_invoice_key_guard();
CREATE CONSTRAINT TRIGGER j32_paid_deposit_occurrence_guard AFTER INSERT OR UPDATE ON app.j32_full_bill_occurrences
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.j32_paid_deposit_invoice_key_guard();

CREATE OR REPLACE FUNCTION app.b011_receipt_access(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_op text,p_data jsonb)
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
 'receipts',coalesce((SELECT jsonb_agg(jsonb_build_object('receiptId',r.receipt_id,'revision',r.revision_no,'eventType',r.event_type,'voidReason',r.void_reason,'amountMinor',r.amount_minor::text,'receivedOn',r.received_on::text,'method',r.method,'proofId',r.proof_file_id,'createdBy',r.created_by,'createdAt',r.created_at) || CASE WHEN r.source_invoice_id IS NOT NULL THEN jsonb_build_object('sourceInvoiceId',r.source_invoice_id) ELSE '{}'::jsonb END ORDER BY r.created_at,r.id) FROM app.deposit_receipts r WHERE r.org_id=p_org AND r.lease_id=p_lease),'[]'::jsonb));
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

-- MGT-170 owns replacement of this private readiness attestation.
CREATE FUNCTION app.j32_mgt170_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT false $$;
REVOKE ALL ON FUNCTION app.j32_mgt170_ready() FROM PUBLIC,anon,authenticated,service_role;

-- Replaced by the PR that mounts MGT-136-AC1 for invoices.
CREATE FUNCTION app.j32_bill_audit_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT false $$;
REVOKE ALL ON FUNCTION app.j32_bill_audit_ready() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.j32_effective_value(p_org uuid, flags jsonb, key text, setting jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(flags->key='true'::jsonb AND setting->'enabled'='true'::jsonb
  AND jsonb_typeof(setting->'allowed_org_ids')='array' AND setting->'allowed_org_ids' @> jsonb_build_array(p_org::text),false)
$$;
REVOKE ALL ON FUNCTION app.j32_effective_value(uuid,jsonb,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.j32_preflight_org(p_org uuid,old_full boolean,new_full boolean,old_dep boolean,new_dep boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF old_full IS NOT DISTINCT FROM new_full AND old_dep IS NOT DISTINCT FROM new_dep THEN RETURN; END IF;
 IF new_full AND NOT old_full THEN
  IF NOT new_dep THEN RAISE EXCEPTION 'j32_preflight_deposit_required' USING ERRCODE='J3211'; END IF;
  IF EXISTS(SELECT 1 FROM public.leases l LEFT JOIN LATERAL app.b135_resolve_custodian(p_org,l.property_id,clock_timestamp()) r ON true
   WHERE l.org_id=p_org AND l.status='active' AND r.custodian IS NULL) THEN
   RAISE EXCEPTION 'j32_preflight_custodian_missing' USING ERRCODE='J3212';
  END IF;
  IF app.j32_mgt170_ready() IS DISTINCT FROM true THEN RAISE EXCEPTION 'j32_preflight_mgt170_not_ready' USING ERRCODE='J3213'; END IF;
  IF app.j32_bill_audit_ready() IS DISTINCT FROM true THEN RAISE EXCEPTION 'j32_preflight_bill_audit_not_ready' USING ERRCODE='J3217'; END IF;
 END IF;
 IF old_full AND NOT new_full AND EXISTS(
  SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org
   AND NOT EXISTS(SELECT 1 FROM public.invoice_lines il WHERE il.org_id=p_org AND il.allocation_line_id=g.allocation_line_id)
   AND NOT EXISTS(SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.org_id=p_org AND w.registration_id=g.id)
 ) THEN RAISE EXCEPTION 'j32_preflight_unbilled_electricity' USING ERRCODE='J3214'; END IF;
 IF old_dep AND NOT new_dep AND new_full THEN RAISE EXCEPTION 'j32_preflight_full_bill_on' USING ERRCODE='J3215'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.j32_preflight_org(uuid,boolean,boolean,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- AFTER STATEMENT transition relations: evaluate the net effect of each
-- multi-row statement, not the intermediate order of platform settings rows.
-- A common transaction lock serializes competing edits across the tables;
-- try-lock avoids a wait cycle with rows already locked by the statement.
CREATE FUNCTION app.j32_flag_preflight() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE old_rows jsonb:='[]'; new_rows jsonb:='[]'; f jsonb; d jsonb; old_f jsonb; old_d jsonb; r record;
BEGIN
 IF TG_TABLE_NAME='platform_settings' THEN
  IF TG_OP<>'INSERT' THEN SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') INTO old_rows FROM old_rows_table x WHERE key IN ('full_bill_v1','deposit_settlement'); END IF;
  IF TG_OP<>'DELETE' THEN SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') INTO new_rows FROM new_rows_table x WHERE key IN ('full_bill_v1','deposit_settlement'); END IF;
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(old_rows||new_rows)) THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(old_rows) o FULL JOIN jsonb_array_elements(new_rows) n ON o->>'key'=n->>'key' WHERE o->'value' IS DISTINCT FROM n->'value') THEN RETURN NULL; END IF;
 ELSE
  IF TG_OP<>'INSERT' THEN SELECT coalesce(jsonb_agg(jsonb_build_object('id',x.id,'flags',x.feature_flags)),'[]') INTO old_rows FROM old_rows_table x; END IF;
  IF TG_OP<>'DELETE' THEN SELECT coalesce(jsonb_agg(jsonb_build_object('id',x.id,'flags',x.feature_flags)),'[]') INTO new_rows FROM new_rows_table x; END IF;
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(old_rows) o FULL JOIN jsonb_array_elements(new_rows) n ON o->>'id'=n->>'id'
      WHERE o->'flags'->'full_bill_v1' IS DISTINCT FROM n->'flags'->'full_bill_v1'
         OR o->'flags'->'deposit_settlement' IS DISTINCT FROM n->'flags'->'deposit_settlement') THEN RETURN NULL; END IF;
 END IF;
 IF current_setting('transaction_isolation') <> 'read committed'
    OR NOT pg_try_advisory_xact_lock(hashtextextended('j32/flag-preflight',0)) THEN
  RAISE EXCEPTION 'j32_preflight_busy' USING ERRCODE='55P03';
 END IF;
 SELECT value INTO f FROM public.platform_settings WHERE key='full_bill_v1';
 SELECT value INTO d FROM public.platform_settings WHERE key='deposit_settlement';
 IF TG_TABLE_NAME='platform_settings' THEN
  old_f:=f;old_d:=d;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(old_rows||new_rows) x WHERE x->>'key'='full_bill_v1') THEN
   SELECT x->'value' INTO old_f FROM jsonb_array_elements(old_rows) x WHERE x->>'key'='full_bill_v1';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(old_rows||new_rows) x WHERE x->>'key'='deposit_settlement') THEN
   SELECT x->'value' INTO old_d FROM jsonb_array_elements(old_rows) x WHERE x->>'key'='deposit_settlement';
  END IF;
  FOR r IN SELECT id,feature_flags FROM public.organizations ORDER BY id LOOP
   PERFORM app.j32_preflight_org(r.id,app.j32_effective_value(r.id,r.feature_flags,'full_bill_v1',old_f),
    app.j32_effective_value(r.id,r.feature_flags,'full_bill_v1',f),
    app.j32_effective_value(r.id,r.feature_flags,'deposit_settlement',old_d),app.j32_effective_value(r.id,r.feature_flags,'deposit_settlement',d));
  END LOOP;
 ELSE
  FOR r IN SELECT coalesce(n->>'id',o->>'id')::uuid id,o->'flags' old_flags,n->'flags' new_flags
   FROM jsonb_array_elements(old_rows) o FULL JOIN jsonb_array_elements(new_rows) n ON o->>'id'=n->>'id' ORDER BY 1 LOOP
   PERFORM app.j32_preflight_org(r.id,app.j32_effective_value(r.id,r.old_flags,'full_bill_v1',f),
    app.j32_effective_value(r.id,r.new_flags,'full_bill_v1',f),
    app.j32_effective_value(r.id,r.old_flags,'deposit_settlement',d),app.j32_effective_value(r.id,r.new_flags,'deposit_settlement',d));
  END LOOP;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.j32_flag_preflight() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER j32_platform_preflight_update AFTER UPDATE ON public.platform_settings REFERENCING OLD TABLE AS old_rows_table NEW TABLE AS new_rows_table FOR EACH STATEMENT EXECUTE FUNCTION app.j32_flag_preflight();
CREATE TRIGGER j32_platform_preflight_insert AFTER INSERT ON public.platform_settings REFERENCING NEW TABLE AS new_rows_table FOR EACH STATEMENT EXECUTE FUNCTION app.j32_flag_preflight();
CREATE TRIGGER j32_platform_preflight_delete AFTER DELETE ON public.platform_settings REFERENCING OLD TABLE AS old_rows_table FOR EACH STATEMENT EXECUTE FUNCTION app.j32_flag_preflight();
CREATE TRIGGER j32_org_preflight_update AFTER UPDATE ON public.organizations REFERENCING OLD TABLE AS old_rows_table NEW TABLE AS new_rows_table FOR EACH STATEMENT EXECUTE FUNCTION app.j32_flag_preflight();
CREATE TRIGGER j32_org_preflight_insert AFTER INSERT ON public.organizations REFERENCING NEW TABLE AS new_rows_table FOR EACH STATEMENT EXECUTE FUNCTION app.j32_flag_preflight();
CREATE TRIGGER j32_org_preflight_delete AFTER DELETE ON public.organizations REFERENCING OLD TABLE AS old_rows_table FOR EACH STATEMENT EXECUTE FUNCTION app.j32_flag_preflight();

-- Serialize new electricity registrations against OFF preflight, including
-- a writer that checked the flag before waiting on its utility-run lock.
CREATE FUNCTION app.j32_registration_preflight() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF current_setting('transaction_isolation') <> 'read committed'
  OR NOT pg_try_advisory_xact_lock_shared(hashtextextended('j32/flag-preflight',0)) THEN
  RAISE EXCEPTION 'j32_preflight_busy' USING ERRCODE='55P03';
 END IF;
 IF NOT app.j32_flag_on(NEW.org_id,'full_bill_v1') THEN
  RAISE EXCEPTION 'j32_preflight_registration_disabled' USING ERRCODE='J3216';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.j32_registration_preflight() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER j32_registration_preflight BEFORE INSERT ON app.j32_electricity_registrations
 FOR EACH ROW EXECUTE FUNCTION app.j32_registration_preflight();
COMMIT;

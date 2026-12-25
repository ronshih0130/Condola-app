-- MGT-157-AC9, AC13 and MGT-168-AC10: a bill still owed after the lease ended can be taken from the deposit in 退租結算. Once the settlement
-- is sent, the whole deduction settles the bill; what the deposit doesn't cover is owed in the settlement alone (租客應補).
-- It is not a payment: no payment, allocation, receipt or ledger entry is written and invoices.paid_minor stays what was received.
-- The part of a bill settled this way has its own column, and the stored balance takes it off, so every reader of the balance knows it.
-- The existing functions are patched from their reviewed text; nothing changes if one of them differs.
-- The changed balance rewrites public.invoices once under an exclusive lock.
-- Undo: scripts/rollback/20261231235850_deposit_settles_bills.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.invoices ADD COLUMN deposit_settled_minor bigint NOT NULL DEFAULT 0
  CONSTRAINT invoices_deposit_settled_minor_check CHECK (deposit_settled_minor >= 0);
ALTER TABLE public.invoices ALTER COLUMN balance_minor SET EXPRESSION AS (total_minor - paid_minor - deposit_settled_minor);
COMMENT ON COLUMN public.invoices.deposit_settled_minor IS 'What the latest sent deposit settlement took for this bill. Not money received. Written by app.b011_settle_bills only.';

-- Which bill a deduction is for: of the same lease, and once in each version.
ALTER TABLE app.deposit_settlement_lines ADD COLUMN source_invoice_id uuid,
  ADD CONSTRAINT b011_line_bill_same_lease_fk FOREIGN KEY (org_id, lease_id, source_invoice_id) REFERENCES public.invoices (org_id, lease_id, id);
CREATE UNIQUE INDEX b011_bill_per_version ON app.deposit_settlement_lines (settlement_id, version_no, source_invoice_id)
  WHERE removed_at IS NULL AND source_invoice_id IS NOT NULL;

ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation;
ALTER TABLE app.deposit_settlement_revisions ADD CONSTRAINT b011_revision_operation CHECK (operation IN ('open','save_line','remove_line','set_deposit',
  'begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt',
  'void_deposit_receipt','refresh_deposit','cancel_correction','detach_evidence','restore_evidence','add_electricity','add_bill'));
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check;
ALTER TABLE app.b011_requests ADD CONSTRAINT b011_requests_op_check CHECK (op IN ('open','save_line','remove_line','set_deposit','begin_correction','send',
  'record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt',
  'refresh_deposit','prepare_receipt_proof','cancel_correction','detach_evidence','restore_evidence','prepare_refund_proof','add_electricity','add_bill'));

-- Only the settlement's own functions write the settled part.
CREATE FUNCTION app.b011_bill_part_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid='app.b011_open'::regproc AND pg_catalog.pg_get_userbyid(p.proowner)=current_user) THEN
  RAISE EXCEPTION 'Deposit settlement write unavailable' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b011_bill_part_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b011_bill_part_new BEFORE INSERT ON public.invoices FOR EACH ROW
 WHEN (NEW.deposit_settled_minor<>0) EXECUTE FUNCTION app.b011_bill_part_guard();
CREATE TRIGGER b011_bill_part_change BEFORE UPDATE ON public.invoices FOR EACH ROW
 WHEN (NEW.deposit_settled_minor IS DISTINCT FROM OLD.deposit_settled_minor) EXECUTE FUNCTION app.b011_bill_part_guard();

-- The most that a deduction may take for a bill: what the sent settlement took for it already, and what is still owed on it once the
-- tenant has moved out (from the move-out day on, by the property's calendar). A stopped bill owes nothing more, and a bill that
-- charges the deposit itself isn't settled from it.
CREATE FUNCTION app.b011_bill_takeable(i public.invoices) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT i.deposit_settled_minor + CASE WHEN i.status IN ('open','partially_paid') AND i.total_minor>0 AND i.balance_minor>0
  AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='deposit' AND il.amount_minor>0)
  AND EXISTS (SELECT 1 FROM public.leases l JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
   WHERE l.org_id=i.org_id AND l.id=i.lease_id AND app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,
    (clock_timestamp() AT TIME ZONE pr.timezone)::date+1)) THEN i.balance_minor ELSE 0 END
$$;
REVOKE ALL ON FUNCTION app.b011_bill_takeable(public.invoices) FROM PUBLIC,anon,authenticated,service_role;

-- MGT-168-AC10: the bill deductions of one version that can't be sent as they stand. 'reported': the tenant reported a payment that nobody
-- has decided yet, and the line takes more than the bill was already settled for.
CREATE FUNCTION app.b011_bill_problems(p_settlement uuid,p_version integer) RETURNS TABLE(line_id uuid,invoice_id uuid,problem text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT x.id,i.id,CASE WHEN x.amount_minor>app.b011_bill_takeable(i) THEN 'changed' ELSE 'reported' END
 FROM app.deposit_settlement_lines x JOIN public.invoices i ON i.org_id=x.org_id AND i.id=x.source_invoice_id
 WHERE x.settlement_id=p_settlement AND x.version_no=p_version AND x.removed_at IS NULL
  AND (x.amount_minor>app.b011_bill_takeable(i) OR (x.amount_minor>i.deposit_settled_minor AND EXISTS (SELECT 1 FROM public.payments p
   WHERE p.org_id=x.org_id AND p.lease_id=x.lease_id AND p.status='submitted')))
$$;
REVOKE ALL ON FUNCTION app.b011_bill_problems(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;

-- Before the settlement's own locks, in the order a payment takes them: the lease's payment reports, the lease, then its bills. An owner who
-- confirms a payment holds the lease and then waits for the bills, so the lease comes first here too. What counts is read after this.
CREATE FUNCTION app.b011_lock_bills(p_org uuid,p_lease uuid,p_settlement uuid,p_bill uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE bills uuid[];
BEGIN
 SELECT array_agg(DISTINCT z.id) INTO bills FROM (
  SELECT x.source_invoice_id AS id FROM app.deposit_settlement_lines x
   WHERE x.org_id=p_org AND x.lease_id=p_lease AND x.settlement_id=p_settlement AND x.source_invoice_id IS NOT NULL
  UNION ALL SELECT p_bill WHERE p_bill IS NOT NULL) z;
 IF bills IS NULL THEN RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b087:'||p_org::text||':'||p_lease::text,0));
 PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM public.invoices i WHERE i.org_id=p_org AND i.lease_id=p_lease AND i.id=ANY(bills) ORDER BY i.id FOR UPDATE;
END $$;
REVOKE ALL ON FUNCTION app.b011_lock_bills(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- After a version was sent: each bill's part is what this version takes for it, never added up. A bill that the version no longer
-- names is owed again. A stopped bill keeps its state.
CREATE FUNCTION app.b011_settle_bills(p_settlement uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 UPDATE public.invoices i SET deposit_settled_minor=w.part,
  status=CASE WHEN i.status NOT IN ('open','partially_paid','paid') THEN i.status
   WHEN i.total_minor>0 AND i.total_minor-i.paid_minor-w.part<=0 THEN 'paid'::public.invoice_status
   WHEN i.paid_minor>0 THEN 'partially_paid'::public.invoice_status ELSE 'open'::public.invoice_status END
 FROM (SELECT b.id,coalesce(x.amount_minor,0) AS part FROM app.deposit_settlement_records h
   JOIN public.invoices b ON b.org_id=h.org_id AND b.lease_id=h.lease_id
   LEFT JOIN app.deposit_settlement_lines x ON x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL AND x.source_invoice_id=b.id
   WHERE h.id=p_settlement) w
 WHERE i.id=w.id AND i.deposit_settled_minor<>w.part
$$;
REVOKE ALL ON FUNCTION app.b011_settle_bills(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The card 「尚未繳清的帳單」, for staff. With a draft open the amount is what a deduction can take; otherwise what is still owed,
-- or what was settled. 'owed' is about the bill as it stands now, whatever a draft says.
CREATE FUNCTION app.b011_bill_rows(p_settlement uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('invoiceId',b.id,'month',to_char(b.on_day,'YYYY-MM'),'dueOn',b.due_date::text,'charge',b.charge,
   'amountMinor',(CASE WHEN h.draft_version IS NOT NULL THEN b.takeable WHEN b.owed>0 THEN b.owed ELSE b.deposit_settled_minor END)::text,
   'owed',b.owed>0,'state',CASE WHEN h.draft_version IS NOT NULL THEN CASE WHEN x.id IS NOT NULL THEN 'added' ELSE 'open' END
    WHEN b.owed>0 THEN 'sent_locked' ELSE 'settled' END,
   'problem',(SELECT q.problem FROM app.b011_bill_problems(h.id,h.draft_version) q WHERE q.line_id=x.id)) ORDER BY b.due_date,b.on_day,b.created_at,b.id),'[]'::jsonb)
 FROM app.deposit_settlement_records h
 CROSS JOIN LATERAL (SELECT i.id,i.due_date,i.created_at,i.deposit_settled_minor,coalesce(i.period_start,i.due_date) AS on_day,
   app.b011_bill_takeable(i) AS takeable,app.b011_bill_takeable(i)-i.deposit_settled_minor AS owed,
   CASE WHEN NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type<>'rent') THEN 'rent'
    WHEN NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type<>'utility') THEN 'utility' ELSE 'bill' END AS charge
  FROM public.invoices i WHERE i.org_id=h.org_id AND i.lease_id=h.lease_id AND btrim(i.currency)=btrim(h.currency)) b
 LEFT JOIN app.deposit_settlement_lines x ON x.settlement_id=h.id AND x.version_no=h.draft_version AND x.removed_at IS NULL AND x.source_invoice_id=b.id
 WHERE h.id=p_settlement AND (b.takeable>0 OR x.id IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION app.b011_bill_rows(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '57c9e350e5285428618978e6680295ad' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$source record; g app.j32_electricity_registrations;
$old$, $new$source record; g app.j32_electricity_registrations; bill public.invoices;
$new$);
  amended := replace(amended, $old$ IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 IF p_op='add_electricity' THEN$old$, $new$ IF p_op IN ('add_bill','begin_correction') THEN PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,CASE WHEN p_op='add_bill' THEN p_line END); END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 IF p_op='add_electricity' THEN$new$);
  amended := replace(amended, $old$'begin_correction','cancel_correction','add_electricity') THEN RETURN$old$, $new$'begin_correction','cancel_correction','add_electricity','add_bill') THEN RETURN$new$);
  amended := replace(amended, $old$ prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
$old$, $new$ IF p_op='add_bill' THEN
  payload:=jsonb_build_object('lease',p_lease,'bill',p_line,'expectedRevision',p_expected_revision::text);
 END IF;
 prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
$new$);
  amended := replace(amended, $old$   source_lease_charge_id,source_electricity_registration_id,$old$, $new$   source_lease_charge_id,source_invoice_id,source_electricity_registration_id,$new$);
  amended := replace(amended, $old$x.source_lease_charge_id,x.source_electricity_registration_id,$old$, $new$x.source_lease_charge_id,x.source_invoice_id,x.source_electricity_registration_id,$new$);
  amended := replace(amended, $old$CASE WHEN p_op='add_electricity' THEN 'invalid' ELSE 'state' END$old$, $new$CASE WHEN p_op IN ('add_electricity','add_bill') THEN 'invalid' ELSE 'state' END$new$);
  amended := replace(amended, $old$'sourceElectricityRegistrationId',ln.source_electricity_registration_id);
   new_row$old$, $new$'sourceElectricityRegistrationId',ln.source_electricity_registration_id)
    || CASE WHEN ln.source_invoice_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sourceInvoiceId',ln.source_invoice_id) END;
   new_row$new$);
  amended := replace(amended, $old$  ELSE -- save_line
$old$, $new$  ELSIF p_op='add_bill' THEN
   -- The bill is locked and read here again: only what is still owed on it, and once per version.
   SELECT i.* INTO bill FROM public.invoices i WHERE i.org_id=p_org AND i.lease_id=p_lease AND i.id=p_line;
   IF bill.id IS NULL OR btrim(bill.currency)<>btrim(h.currency) OR app.b011_bill_takeable(bill)<1
    OR EXISTS(SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v
      AND x.removed_at IS NULL AND x.source_invoice_id=bill.id) THEN RETURN '{"status":"invalid"}'; END IF;
   SELECT count(*) INTO live_count FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
   IF live_count>=200 THEN RETURN '{"status":"invalid"}'; END IF;
   SELECT coalesce(max(x.seq),0)+1 INTO next_seq FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v;
   -- MGT-236-AC3b: a payment goes to the rent first, so only rent is open when it isn't paid up and the bill charges nothing else. A credit
   -- for electricity takes electricity off, as when a payment is counted. The words only: the amount is the bill's.
   SELECT CASE WHEN z.rent>bill.paid_minor AND z.other<=least(z.power,z.credit) THEN '尚未繳清的租金' ELSE '尚未繳清的帳單' END INTO cat
    FROM (SELECT coalesce(sum(il.amount_minor) FILTER (WHERE il.charge_type='rent' AND il.amount_minor>0),0) AS rent,
      coalesce(sum(il.amount_minor) FILTER (WHERE il.charge_type<>'rent' AND il.amount_minor>0),0) AS other,
      coalesce(sum(il.amount_minor) FILTER (WHERE il.charge_type='utility' AND il.amount_minor>0),0) AS power,
      coalesce(-sum(il.amount_minor) FILTER (WHERE il.charge_type='credit' AND il.description LIKE '沖銷電費%'),0) AS credit
     FROM public.invoice_lines il WHERE il.org_id=p_org AND il.invoice_id=bill.id) z;
   note:=to_char(coalesce(bill.period_start,bill.due_date),'FMMM')||' 月';
   INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,source_invoice_id,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,app.b011_bill_takeable(bill),h.currency,note,bill.id,a.actor,v) RETURNING id INTO new_line;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
   event:='deposit_settlement_line_saved'; row_key:=new_line::text;
   new_row:=jsonb_build_object('category',cat,'amountMinor',app.b011_bill_takeable(bill)::text,'note',note,'version',v,'revision',rev,'sourceInvoiceId',bill.id);
  ELSE -- save_line
$new$);
  amended := replace(amended, $old$p_op IN ('save_line','add_electricity') THEN 'insert'$old$, $new$p_op IN ('save_line','add_electricity','add_bill') THEN 'insert'$new$);
  IF md5(amended) <> 'e56e30096701a9aa8154fdc98ad2c449' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '435e84829ea5920c4867af89c3780c2e' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$old$, $new$ PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,NULL);
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$new$);
  amended := replace(amended, $old$ rev := h.document_revision + 1;
 lines :=$old$, $new$ -- MGT-168-AC10: every bill is read again, locked, before anything is written. One that changed stops the sending; the draft stays.
 SELECT jsonb_agg(jsonb_build_object('lineId',b.line_id,'problem',b.problem) ORDER BY b.line_id) INTO answer FROM app.b011_bill_problems(h.id,v) b;
 IF answer IS NOT NULL THEN RETURN jsonb_build_object('status','bills','lines',answer,'revision',h.document_revision); END IF;
 rev := h.document_revision + 1;
 lines :=$new$);
  amended := replace(amended, $old$ INSERT INTO app.deposit_settlement_revisions$old$, $new$ PERFORM app.b011_settle_bills(h.id);
 INSERT INTO app.deposit_settlement_revisions$new$);
  IF md5(amended) <> '7f2e9a9ebebf2974942459d5365da281' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '7d43a6ff88ca290089e2ae1f07330d41' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff) ||$old$, $new$'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff) || CASE WHEN staff THEN
  jsonb_build_object('unpaidBills',app.b011_bill_rows(h.id)) ELSE '{}'::jsonb END ||$new$);
  IF md5(amended) <> '4ecb009aec1d3576e74a18b104a3145c' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_lines_json(uuid,integer,boolean)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f77aec20c858522c1b5344e0848e6bf2' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_lines_json differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'removedAt',l.removed_at,$old$, $new$'removedAt',l.removed_at,'sourceInvoiceId',l.source_invoice_id,$new$);
  amended := replace(amended, $old$'sourceLeaseChargeId',l.source_lease_charge_id,$old$, $new$'sourceLeaseChargeId',l.source_lease_charge_id,'sourceInvoiceId',l.source_invoice_id,$new$);
  IF md5(amended) <> '88aca3c9fb5380848be44c5c9fed506b' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_lines_json was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_portal_evidence_lines(jsonb)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'd3e0d452f0664d0202969f8438eaf485' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_portal_evidence_lines differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$jsonb_set(line-'sourceElectricityRegistrationId',$old$, $new$jsonb_set(line-'sourceElectricityRegistrationId'-'sourceInvoiceId',$new$);
  amended := replace(amended, $old$ELSE line-'sourceElectricityRegistrationId' END$old$, $new$ELSE line-'sourceElectricityRegistrationId'-'sourceInvoiceId' END$new$);
  IF md5(amended) <> '027b230393a6b4de9722e9695285fb00' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_portal_evidence_lines was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b124_stop_bill(uuid,uuid,text,uuid,uuid,uuid,date,text,text,uuid[])'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'ee6bc7afd1ac5152df9bced04ad224a7' THEN RAISE EXCEPTION 'deposit settles bills: app.b124_stop_bill differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$WHERE i.id = ANY(v_ids) AND (i.paid_minor > 0
$old$, $new$WHERE i.id = ANY(v_ids) AND (i.paid_minor > 0 OR i.deposit_settled_minor > 0
$new$);
  IF md5(amended) <> 'b5a4cc4f93756aa84fb7d2c8680e4ca6' THEN RAISE EXCEPTION 'deposit settles bills: app.b124_stop_bill was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.owner_report_unpaid_bills(uuid,uuid[],text,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '00145d2d981a6a9c2847ddc233b2854f' THEN RAISE EXCEPTION 'deposit settles bills: app.owner_report_unpaid_bills differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$SELECT i.org_id, i.id, i.lease_id FROM public.leases le$old$, $new$SELECT i.org_id, i.id, i.lease_id, i.deposit_settled_minor FROM public.leases le$new$);
  amended := replace(amended, $old$(SELECT coalesce(sum(a.amount_minor), 0)::text FROM$old$, $new$(SELECT (coalesce(sum(a.amount_minor), 0) + i.deposit_settled_minor)::text FROM$new$);
  IF md5(amended) <> 'ce2abde1c2bf8f688ba890bf3aff63a9' THEN RAISE EXCEPTION 'deposit settles bills: app.owner_report_unpaid_bills was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b092_owner_unit(uuid,uuid,text,uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'ea93933ef1bbedb565f21399943285ab' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_unit differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$i.total_minor, i.due_date,
   coalesce($old$, $new$i.total_minor, i.due_date, i.deposit_settled_minor settled,
   coalesce($new$);
  amended := replace(amended, $old$sum(least(confirmed, total_minor)) confirmed,
   min(due_date) FILTER (WHERE confirmed < total_minor)$old$, $new$sum(least(confirmed, total_minor)) confirmed, sum(settled) settled,
   min(due_date) FILTER (WHERE confirmed + settled < total_minor)$new$);
  amended := replace(amended, $old$SELECT m, total - confirmed outstanding,
   CASE WHEN confirmed >= total THEN 'paid'$old$, $new$SELECT m, total - confirmed - settled outstanding,
   CASE WHEN confirmed + settled >= total THEN CASE WHEN settled > 0 THEN 'settled' ELSE 'paid' END$new$);
  IF md5(amended) <> '85be340e11386f4ea2de02aed479994f' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_unit was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b092_owner_units(uuid,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a3bde7ca71637e2113d7b2c5e4be0fd0' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_units differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$i.total_minor, i.due_date,
   coalesce($old$, $new$i.total_minor, i.due_date, i.deposit_settled_minor settled,
   coalesce($new$);
  amended := replace(amended, $old$sum(least(confirmed, total_minor)) confirmed,
   min(due_date) FILTER (WHERE confirmed < total_minor)$old$, $new$sum(least(confirmed, total_minor)) confirmed, sum(settled) settled,
   min(due_date) FILTER (WHERE confirmed + settled < total_minor)$new$);
  amended := replace(amended, $old$WHEN b.confirmed >= b.total THEN 'paid'$old$, $new$WHEN b.confirmed + b.settled >= b.total THEN CASE WHEN b.settled > 0 THEN 'settled' ELSE 'paid' END$new$);
  amended := replace(amended, $old$b.total - b.confirmed outstanding$old$, $new$b.total - b.confirmed - b.settled outstanding$new$);
  IF md5(amended) <> '91a80042615a70bf500730e7c35845f0' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_units was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.signer_lease_bill(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '186797c8decfb5b959afd3813f3a5d10' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_lease_bill differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$SELECT CASE WHEN b.balance <= 0 THEN 'paid'$old$, $new$SELECT CASE WHEN b.balance <= 0 THEN CASE WHEN b.settled_month = b.paid_month THEN 'settled' ELSE 'paid' END$new$);
  amended := replace(amended, $old$max(i.ym) FILTER (WHERE i.status = 'paid') AS paid_month,$old$, $new$max(i.ym) FILTER (WHERE i.status = 'paid') AS paid_month,
      max(i.ym) FILTER (WHERE i.status = 'paid' AND i.deposit_settled_minor > 0) AS settled_month,$new$);
  IF md5(amended) <> 'fe4b93a03fe8a91f2e84a6794e0adef9' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_lease_bill was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.signer_reminder_bill(uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '814df88cff675b0487a925e322adfdc1' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_reminder_bill differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$i.balance_minor,i.paid_minor,i.due_date,$old$, $new$i.balance_minor,i.paid_minor,i.deposit_settled_minor,i.due_date,$new$);
  amended := replace(amended, $old$SELECT CASE WHEN n.status='paid' THEN 'paid' WHEN$old$, $new$SELECT CASE WHEN n.status='paid' THEN CASE WHEN n.deposit_settled_minor>0 THEN 'settled' ELSE 'paid' END WHEN$new$);
  IF md5(amended) <> 'f1f9eaedd99a621b8053886a27583c7e' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_reminder_bill was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '8eeb125c1a341d36a458fa4c91ce31e0' THEN RAISE EXCEPTION 'deposit settles bills: app.b076_record_history differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'from',left(r.old_row->>w.col,200),'to',left(r.new_row->>w.col,200)$old$, $new$'from',CASE WHEN r.table_name='invoices' AND w.col='status' AND r.old_row->>'status'='paid' AND coalesce(r.old_row->>'deposit_settled_minor','0')<>'0' THEN 'settled' ELSE left(r.old_row->>w.col,200) END,
      'to',CASE WHEN r.table_name='invoices' AND w.col='status' AND r.new_row->>'status'='paid' AND coalesce(r.new_row->>'deposit_settled_minor','0')<>'0' THEN 'settled' ELSE left(r.new_row->>w.col,200) END$new$);
  IF md5(amended) <> '296b6fe74f5e0e683309e769630e696e' THEN RAISE EXCEPTION 'deposit settles bills: app.b076_record_history was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b117_report_bill_rows(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c1ca6dc693c17bec7ded20a4b1916f3c' THEN RAISE EXCEPTION 'deposit settles bills: app.b117_report_bill_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$i.total_minor, coalesce(a.confirmed, 0) AS confirmed
$old$, $new$i.total_minor, coalesce(a.confirmed, 0) AS confirmed, i.deposit_settled_minor AS settled
$new$);
  amended := replace(amended, $old$sum(confirmed) AS confirmed,
$old$, $new$sum(confirmed) AS confirmed, sum(settled) AS settled,
$new$);
  amended := replace(amended, $old$FILTER (WHERE confirmed < total_minor)$old$, $new$FILTER (WHERE confirmed + settled < total_minor)$new$);
  amended := replace(amended, $old$WHERE b.confirmed < b.total
$old$, $new$WHERE b.confirmed + b.settled < b.total
$new$);
  IF md5(amended) <> '1d9df887a36bbde5dd806d653b437cbf' THEN RAISE EXCEPTION 'deposit settles bills: app.b117_report_bill_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '60846575b8cf282bcfe20c7485d7b521' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_topup_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR p_lease IS NULL THEN$old$, $new$IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR (p_lease IS NULL AND p_kind<>'staff') THEN$new$);
  amended := replace(amended, $old$ SELECT * INTO h FROM app.deposit_settlement_records r
$old$, $new$ IF p_lease IS NULL THEN
  -- MGT-151-AC7: every settlement of the company that the tenant still owes something of, by the version sent last, oldest first.
  RETURN jsonb_build_object('open',coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId',o.lease_id,'currency',o.currency,'minorUnit',o.minor_unit,
    'amountMinor',o.amount::text) ORDER BY o.created_at,o.id) FROM (
   SELECT r.id,r.lease_id,btrim(r.currency) AS currency,r.minor_unit,r.created_at,(app.b011_money(r.id)->>'remainingTopup')::bigint AS amount
   FROM app.deposit_settlement_records r
   WHERE r.org_id=p_org AND r.basis='move_out' AND r.status='confirmed' AND (r.confirmed_total_deduction_minor>r.deposit_held_minor
    OR EXISTS (SELECT 1 FROM app.deposit_settlement_payments p WHERE p.org_id=r.org_id AND p.lease_id=r.lease_id AND p.settlement_id=r.id))
   OFFSET 0) o WHERE o.amount>0),'[]'::jsonb));
 END IF;
 SELECT * INTO h FROM app.deposit_settlement_records r
$new$);
  IF md5(amended) <> '2b9c4ef1b97827d3eec371d92895c725' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_topup_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;

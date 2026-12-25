-- Undo of MGT-157-AC9, AC13 and MGT-168-AC10. Run as migration owner, after the app version that offers bills in 退租結算 is gone.
-- It refuses once a bill was settled from a deposit or a draft holds such a deduction: without the link that bill would be owed again
-- although the tenant paid it with the deposit. Remove the deductions through 「更正」 first, or keep the migration.
-- The two lists of allowed operations keep 'add_bill': rows of the history may name it. It rewrites public.invoices once under an
-- exclusive lock.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE app.deposit_settlement_lines, public.invoices IN ACCESS EXCLUSIVE MODE;
DO $check$
DECLARE settled bigint; linked bigint;
BEGIN
  SELECT count(*) INTO settled FROM public.invoices WHERE deposit_settled_minor<>0;
  SELECT count(*) INTO linked FROM app.deposit_settlement_lines WHERE source_invoice_id IS NOT NULL AND removed_at IS NULL;
  IF settled>0 OR linked>0 THEN
    RAISE EXCEPTION 'deposit settles bills: % bills are settled from a deposit and % settlement lines name a bill; undoing would make those bills owed again', settled, linked;
  END IF;
END $check$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e56e30096701a9aa8154fdc98ad2c449' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$p_op IN ('save_line','add_electricity','add_bill') THEN 'insert'$old$, $new$p_op IN ('save_line','add_electricity') THEN 'insert'$new$);
  amended := replace(amended, $old$  ELSIF p_op='add_bill' THEN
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
$old$, $new$  ELSE -- save_line
$new$);
  amended := replace(amended, $old$'sourceElectricityRegistrationId',ln.source_electricity_registration_id)
    || CASE WHEN ln.source_invoice_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sourceInvoiceId',ln.source_invoice_id) END;
   new_row$old$, $new$'sourceElectricityRegistrationId',ln.source_electricity_registration_id);
   new_row$new$);
  amended := replace(amended, $old$CASE WHEN p_op IN ('add_electricity','add_bill') THEN 'invalid' ELSE 'state' END$old$, $new$CASE WHEN p_op='add_electricity' THEN 'invalid' ELSE 'state' END$new$);
  amended := replace(amended, $old$x.source_lease_charge_id,x.source_invoice_id,x.source_electricity_registration_id,$old$, $new$x.source_lease_charge_id,x.source_electricity_registration_id,$new$);
  amended := replace(amended, $old$   source_lease_charge_id,source_invoice_id,source_electricity_registration_id,$old$, $new$   source_lease_charge_id,source_electricity_registration_id,$new$);
  amended := replace(amended, $old$ IF p_op='add_bill' THEN
  payload:=jsonb_build_object('lease',p_lease,'bill',p_line,'expectedRevision',p_expected_revision::text);
 END IF;
 prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
$old$, $new$ prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
$new$);
  amended := replace(amended, $old$'begin_correction','cancel_correction','add_electricity','add_bill') THEN RETURN$old$, $new$'begin_correction','cancel_correction','add_electricity') THEN RETURN$new$);
  amended := replace(amended, $old$ IF p_op IN ('add_bill','begin_correction') THEN PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,CASE WHEN p_op='add_bill' THEN p_line END); END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 IF p_op='add_electricity' THEN$old$, $new$ IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 IF p_op='add_electricity' THEN$new$);
  amended := replace(amended, $old$source record; g app.j32_electricity_registrations; bill public.invoices;
$old$, $new$source record; g app.j32_electricity_registrations;
$new$);
  IF md5(amended) <> '57c9e350e5285428618978e6680295ad' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '7f2e9a9ebebf2974942459d5365da281' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ PERFORM app.b011_settle_bills(h.id);
 INSERT INTO app.deposit_settlement_revisions$old$, $new$ INSERT INTO app.deposit_settlement_revisions$new$);
  amended := replace(amended, $old$ -- MGT-168-AC10: every bill is read again, locked, before anything is written. One that changed stops the sending; the draft stays.
 SELECT jsonb_agg(jsonb_build_object('lineId',b.line_id,'problem',b.problem) ORDER BY b.line_id) INTO answer FROM app.b011_bill_problems(h.id,v) b;
 IF answer IS NOT NULL THEN RETURN jsonb_build_object('status','bills','lines',answer,'revision',h.document_revision); END IF;
 rev := h.document_revision + 1;
 lines :=$old$, $new$ rev := h.document_revision + 1;
 lines :=$new$);
  amended := replace(amended, $old$ PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,NULL);
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$old$, $new$ IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$new$);
  IF md5(amended) <> '435e84829ea5920c4867af89c3780c2e' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4ecb009aec1d3576e74a18b104a3145c' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff) || CASE WHEN staff THEN
  jsonb_build_object('unpaidBills',app.b011_bill_rows(h.id)) ELSE '{}'::jsonb END ||$old$, $new$'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff) ||$new$);
  IF md5(amended) <> '7d43a6ff88ca290089e2ae1f07330d41' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_lines_json(uuid,integer,boolean)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '88aca3c9fb5380848be44c5c9fed506b' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_lines_json differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'sourceLeaseChargeId',l.source_lease_charge_id,'sourceInvoiceId',l.source_invoice_id,$old$, $new$'sourceLeaseChargeId',l.source_lease_charge_id,$new$);
  amended := replace(amended, $old$'removedAt',l.removed_at,'sourceInvoiceId',l.source_invoice_id,$old$, $new$'removedAt',l.removed_at,$new$);
  IF md5(amended) <> 'f77aec20c858522c1b5344e0848e6bf2' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_lines_json was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_portal_evidence_lines(jsonb)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '027b230393a6b4de9722e9695285fb00' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_portal_evidence_lines differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ELSE line-'sourceElectricityRegistrationId'-'sourceInvoiceId' END$old$, $new$ELSE line-'sourceElectricityRegistrationId' END$new$);
  amended := replace(amended, $old$jsonb_set(line-'sourceElectricityRegistrationId'-'sourceInvoiceId',$old$, $new$jsonb_set(line-'sourceElectricityRegistrationId',$new$);
  IF md5(amended) <> 'd3e0d452f0664d0202969f8438eaf485' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_portal_evidence_lines was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b124_stop_bill(uuid,uuid,text,uuid,uuid,uuid,date,text,text,uuid[])'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'b5a4cc4f93756aa84fb7d2c8680e4ca6' THEN RAISE EXCEPTION 'deposit settles bills: app.b124_stop_bill differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$WHERE i.id = ANY(v_ids) AND (i.paid_minor > 0 OR i.deposit_settled_minor > 0
$old$, $new$WHERE i.id = ANY(v_ids) AND (i.paid_minor > 0
$new$);
  IF md5(amended) <> 'ee6bc7afd1ac5152df9bced04ad224a7' THEN RAISE EXCEPTION 'deposit settles bills: app.b124_stop_bill was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.owner_report_unpaid_bills(uuid,uuid[],text,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'ce2abde1c2bf8f688ba890bf3aff63a9' THEN RAISE EXCEPTION 'deposit settles bills: app.owner_report_unpaid_bills differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$(SELECT (coalesce(sum(a.amount_minor), 0) + i.deposit_settled_minor)::text FROM$old$, $new$(SELECT coalesce(sum(a.amount_minor), 0)::text FROM$new$);
  amended := replace(amended, $old$SELECT i.org_id, i.id, i.lease_id, i.deposit_settled_minor FROM public.leases le$old$, $new$SELECT i.org_id, i.id, i.lease_id FROM public.leases le$new$);
  IF md5(amended) <> '00145d2d981a6a9c2847ddc233b2854f' THEN RAISE EXCEPTION 'deposit settles bills: app.owner_report_unpaid_bills was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b092_owner_unit(uuid,uuid,text,uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '85be340e11386f4ea2de02aed479994f' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_unit differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$SELECT m, total - confirmed - settled outstanding,
   CASE WHEN confirmed + settled >= total THEN CASE WHEN settled > 0 THEN 'settled' ELSE 'paid' END$old$, $new$SELECT m, total - confirmed outstanding,
   CASE WHEN confirmed >= total THEN 'paid'$new$);
  amended := replace(amended, $old$sum(least(confirmed, total_minor)) confirmed, sum(settled) settled,
   min(due_date) FILTER (WHERE confirmed + settled < total_minor)$old$, $new$sum(least(confirmed, total_minor)) confirmed,
   min(due_date) FILTER (WHERE confirmed < total_minor)$new$);
  amended := replace(amended, $old$i.total_minor, i.due_date, i.deposit_settled_minor settled,
   coalesce($old$, $new$i.total_minor, i.due_date,
   coalesce($new$);
  IF md5(amended) <> 'ea93933ef1bbedb565f21399943285ab' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_unit was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b092_owner_units(uuid,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '91a80042615a70bf500730e7c35845f0' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_units differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$b.total - b.confirmed - b.settled outstanding$old$, $new$b.total - b.confirmed outstanding$new$);
  amended := replace(amended, $old$WHEN b.confirmed + b.settled >= b.total THEN CASE WHEN b.settled > 0 THEN 'settled' ELSE 'paid' END$old$, $new$WHEN b.confirmed >= b.total THEN 'paid'$new$);
  amended := replace(amended, $old$sum(least(confirmed, total_minor)) confirmed, sum(settled) settled,
   min(due_date) FILTER (WHERE confirmed + settled < total_minor)$old$, $new$sum(least(confirmed, total_minor)) confirmed,
   min(due_date) FILTER (WHERE confirmed < total_minor)$new$);
  amended := replace(amended, $old$i.total_minor, i.due_date, i.deposit_settled_minor settled,
   coalesce($old$, $new$i.total_minor, i.due_date,
   coalesce($new$);
  IF md5(amended) <> 'a3bde7ca71637e2113d7b2c5e4be0fd0' THEN RAISE EXCEPTION 'deposit settles bills: app.b092_owner_units was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.signer_lease_bill(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'fe4b93a03fe8a91f2e84a6794e0adef9' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_lease_bill differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$max(i.ym) FILTER (WHERE i.status = 'paid') AS paid_month,
      max(i.ym) FILTER (WHERE i.status = 'paid' AND i.deposit_settled_minor > 0) AS settled_month,$old$, $new$max(i.ym) FILTER (WHERE i.status = 'paid') AS paid_month,$new$);
  amended := replace(amended, $old$SELECT CASE WHEN b.balance <= 0 THEN CASE WHEN b.settled_month = b.paid_month THEN 'settled' ELSE 'paid' END$old$, $new$SELECT CASE WHEN b.balance <= 0 THEN 'paid'$new$);
  IF md5(amended) <> '186797c8decfb5b959afd3813f3a5d10' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_lease_bill was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.signer_reminder_bill(uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f1f9eaedd99a621b8053886a27583c7e' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_reminder_bill differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$SELECT CASE WHEN n.status='paid' THEN CASE WHEN n.deposit_settled_minor>0 THEN 'settled' ELSE 'paid' END WHEN$old$, $new$SELECT CASE WHEN n.status='paid' THEN 'paid' WHEN$new$);
  amended := replace(amended, $old$i.balance_minor,i.paid_minor,i.deposit_settled_minor,i.due_date,$old$, $new$i.balance_minor,i.paid_minor,i.due_date,$new$);
  IF md5(amended) <> '814df88cff675b0487a925e322adfdc1' THEN RAISE EXCEPTION 'deposit settles bills: app.signer_reminder_bill was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '296b6fe74f5e0e683309e769630e696e' THEN RAISE EXCEPTION 'deposit settles bills: app.b076_record_history differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'from',CASE WHEN r.table_name='invoices' AND w.col='status' AND r.old_row->>'status'='paid' AND coalesce(r.old_row->>'deposit_settled_minor','0')<>'0' THEN 'settled' ELSE left(r.old_row->>w.col,200) END,
      'to',CASE WHEN r.table_name='invoices' AND w.col='status' AND r.new_row->>'status'='paid' AND coalesce(r.new_row->>'deposit_settled_minor','0')<>'0' THEN 'settled' ELSE left(r.new_row->>w.col,200) END$old$, $new$'from',left(r.old_row->>w.col,200),'to',left(r.new_row->>w.col,200)$new$);
  IF md5(amended) <> '8eeb125c1a341d36a458fa4c91ce31e0' THEN RAISE EXCEPTION 'deposit settles bills: app.b076_record_history was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b117_report_bill_rows(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '1d9df887a36bbde5dd806d653b437cbf' THEN RAISE EXCEPTION 'deposit settles bills: app.b117_report_bill_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$WHERE b.confirmed + b.settled < b.total
$old$, $new$WHERE b.confirmed < b.total
$new$);
  amended := replace(amended, $old$FILTER (WHERE confirmed + settled < total_minor)$old$, $new$FILTER (WHERE confirmed < total_minor)$new$);
  amended := replace(amended, $old$sum(confirmed) AS confirmed, sum(settled) AS settled,
$old$, $new$sum(confirmed) AS confirmed,
$new$);
  amended := replace(amended, $old$i.total_minor, coalesce(a.confirmed, 0) AS confirmed, i.deposit_settled_minor AS settled
$old$, $new$i.total_minor, coalesce(a.confirmed, 0) AS confirmed
$new$);
  IF md5(amended) <> 'c1ca6dc693c17bec7ded20a4b1916f3c' THEN RAISE EXCEPTION 'deposit settles bills: app.b117_report_bill_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2b9c4ef1b97827d3eec371d92895c725' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_topup_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ IF p_lease IS NULL THEN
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
$old$, $new$ SELECT * INTO h FROM app.deposit_settlement_records r
$new$);
  amended := replace(amended, $old$IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR (p_lease IS NULL AND p_kind<>'staff') THEN$old$, $new$IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR p_lease IS NULL THEN$new$);
  IF md5(amended) <> '60846575b8cf282bcfe20c7485d7b521' THEN RAISE EXCEPTION 'deposit settles bills: app.b011_topup_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DROP FUNCTION app.b011_bill_rows(uuid);
DROP FUNCTION app.b011_settle_bills(uuid);
DROP FUNCTION app.b011_lock_bills(uuid,uuid,uuid,uuid);
DROP FUNCTION app.b011_bill_problems(uuid,integer);
DROP FUNCTION app.b011_bill_takeable(public.invoices);
DROP TRIGGER b011_bill_part_change ON public.invoices;
DROP TRIGGER b011_bill_part_new ON public.invoices;
DROP FUNCTION app.b011_bill_part_guard();
DROP INDEX app.b011_bill_per_version;
ALTER TABLE app.deposit_settlement_lines DROP COLUMN source_invoice_id;
ALTER TABLE public.invoices ALTER COLUMN balance_minor SET EXPRESSION AS (total_minor - paid_minor);
ALTER TABLE public.invoices DROP COLUMN deposit_settled_minor;
COMMIT;

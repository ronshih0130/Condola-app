-- Undo of MGT-236. Run as migration owner, after the app version that counts deposit deductions in the owner's report is gone.
-- It refuses once anything has counted: a report may hold it, and without the record the owner would get that money again or lose it.
-- The two lists of allowed operations keep 'set_keeper': rows of the history may name it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE app.deposit_settlement_records, app.deposit_settlement_lines, app.deposit_settlement_versions, app.deposit_settlement_topups, app.deposit_report_entries IN ACCESS EXCLUSIVE MODE;
DO $check$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM app.deposit_report_entries;
  IF n > 0 THEN RAISE EXCEPTION 'deposit in owner report: % entries count for owners; undoing would lose them', n; END IF;
END $check$;

DO $undo$
DECLARE fn regprocedure := 'app.expense_correction_report(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c21b3f75cead33ba1469a4f197bcd452' THEN RAISE EXCEPTION 'deposit in owner report: app.expense_correction_report differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'utility', ((SELECT coalesce(sum(r.utility), 0) FROM jsonb_to_recordset(d.detail->'receipts') r(collector text, utility numeric) WHERE r.collector = 'company')
          + (SELECT coalesce(sum(x.amount_minor), 0) FROM jsonb_to_recordset(d.detail->'settled') x(kind text, collector text, amount_minor numeric) WHERE x.kind = 'utility' AND x.collector = 'company'))::text,
        -- MGT-236-AC2a: money of a move-out settlement that pays the owner's own costs first.
        'settled', (SELECT coalesce(sum(x.amount_minor), 0)::text FROM jsonb_to_recordset(d.detail->'settled') x(kind text, collector text, amount_minor numeric) WHERE x.kind = 'cost' AND x.collector = 'company'),$old$, $new$'utility', (SELECT coalesce(sum(r.utility), 0)::text FROM jsonb_to_recordset(d.detail->'receipts') r(collector text, utility numeric) WHERE r.collector = 'company'),$new$);
  IF md5(amended) <> '5fc7649785e043d278027a8fb6f06fc8' THEN RAISE EXCEPTION 'deposit in owner report: app.expense_correction_report was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e8ac178efc14ae4a123005a598ed9a51' THEN RAISE EXCEPTION 'deposit in owner report: app.statement_document differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$    || CASE WHEN l->>'settled' IN ('rent','utility','other') THEN jsonb_build_object('settled',l->>'settled','month',l->>'month') ELSE '{}'::jsonb END
    || CASE WHEN jsonb_typeof(l->'correction')='object'$old$, $new$    || CASE WHEN jsonb_typeof(l->'correction')='object'$new$);
  amended := replace(amended, $old$  RETURN result || jsonb_build_object('lines',visible_lines) || CASE WHEN jsonb_typeof(d->'settledOpen')='array' THEN jsonb_build_object('settledOpen',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('property',o->>'property','rent',o->>'rent','fee',o->'fee')
      || CASE WHEN o->'taken'='true'::jsonb THEN '{"taken":true}'::jsonb ELSE '{}'::jsonb END ORDER BY n),'[]'::jsonb) FROM jsonb_array_elements(d->'settledOpen') WITH ORDINALITY x(o,n)))
    ELSE '{}'::jsonb END
   -- MGT-236-AC15: the homes where all of a correction is taken back, and what came back of an earlier fee that had other terms.
   || CASE WHEN jsonb_typeof(d->'settledTaken')='array' THEN jsonb_build_object('settledTaken',(SELECT coalesce(jsonb_agg(x.home ORDER BY x.n),'[]'::jsonb)
     FROM jsonb_array_elements_text(d->'settledTaken') WITH ORDINALITY x(home,n))) ELSE '{}'::jsonb END
   || CASE WHEN d->>'feeReturned' ~ '^[0-9]+$' THEN jsonb_build_object('feeReturned',d->>'feeReturned') ELSE '{}'::jsonb END;
$old$, $new$  RETURN result || jsonb_build_object('lines',visible_lines);
$new$);
  amended := replace(amended, $old$       -- MGT-236: rent from a move-out settlement isn't a payment of the tenant. It stands in the report, not in this list.
       AND sum(amount_minor)=(m->>'company_rent_minor')::numeric-coalesce((SELECT sum(x.amount_minor) FROM jsonb_to_recordset(d->'settled') x(kind text,collector text,
        amount_minor numeric) WHERE x.kind='rent' AND x.collector='company'),0);
$old$, $new$       AND sum(amount_minor)=(m->>'company_rent_minor')::numeric;
$new$);
  IF md5(amended) <> '3dc4f1c0bb628503562f528fb2e045c3' THEN RAISE EXCEPTION 'deposit in owner report: app.statement_document was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.check_statement_detail()'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '324db330c4a9d94c5a593c76ceaab4bb' THEN RAISE EXCEPTION 'deposit in owner report: app.check_statement_detail differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$WHERE collector='company'),0)+z.other=(m->>'other_income_minor')::numeric) receipts
  )$old$, $new$WHERE collector='company'),0)=(m->>'other_income_minor')::numeric
  )$new$);
  amended := replace(amended, $old$collector='owner_direct'),0)+z.direct=(m->>'direct_rent_minor')::numeric$old$, $new$collector='owner_direct'),0)=(m->>'direct_rent_minor')::numeric$new$);
  amended := replace(amended, $old$collector='company'),0)+z.rent=(m->>'company_rent_minor')::numeric$old$, $new$collector='company'),0)=(m->>'company_rent_minor')::numeric$new$);
  amended := replace(amended, $old$  ) OR NOT EXISTS (
    -- MGT-236: what the sent settlements add, beside the payments.
    SELECT 1 FROM (SELECT coalesce(sum(x.amount_minor) FILTER (WHERE x.kind='rent' AND x.collector='company'),0) AS rent,
       coalesce(sum(x.amount_minor) FILTER (WHERE x.kind='rent' AND x.collector='owner'),0) AS direct,
       coalesce(sum(x.amount_minor) FILTER (WHERE x.kind<>'rent' AND x.collector='company'),0) AS other
      FROM jsonb_to_recordset(coalesce(NEW.detail->'settled','[]'::jsonb)) x(kind text,collector text,amount_minor numeric)) z
    CROSS JOIN LATERAL (SELECT 1 FROM jsonb_to_recordset(NEW.detail->'receipts')
$old$, $new$  ) OR NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(NEW.detail->'receipts')
$new$);
  IF md5(amended) <> 'a987a203ea1f7c15329a779cf2499f59' THEN RAISE EXCEPTION 'deposit in owner report: app.check_statement_detail was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_portal_evidence_lines(jsonb)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '0bad9b95f5a96a0529fd66ecfc858cb6' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_portal_evidence_lines differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ELSE line-'sourceElectricityRegistrationId'-'sourceInvoiceId'-'ownerPart' END$old$, $new$ELSE line-'sourceElectricityRegistrationId'-'sourceInvoiceId' END$new$);
  amended := replace(amended, $old$jsonb_set(line-'sourceElectricityRegistrationId'-'sourceInvoiceId'-'ownerPart',$old$, $new$jsonb_set(line-'sourceElectricityRegistrationId'-'sourceInvoiceId',$new$);
  IF md5(amended) <> '027b230393a6b4de9722e9695285fb00' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_portal_evidence_lines was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_lines_json(uuid,integer,boolean)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '211a8f3d932c68044579d9f8ed060883' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_lines_json differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'evidence',app.b011_evidence_json(l.id))
   || CASE WHEN l.owner_part IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('ownerPart',l.owner_part) END
$old$, $new$'evidence',app.b011_evidence_json(l.id))
$new$);
  IF md5(amended) <> '88aca3c9fb5380848be44c5c9fed506b' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_lines_json was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2b310e697827f6a492d89a3e7f5e59f8' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  jsonb_build_object('unpaidBills',app.b011_bill_rows(h.id),'ownerReport',app.b011_owner_view(h.id)) ELSE$old$, $new$  jsonb_build_object('unpaidBills',app.b011_bill_rows(h.id)) ELSE$new$);
  IF md5(amended) <> '4ecb009aec1d3576e74a18b104a3145c' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '58d3269b7065009b000d4724afed1fd2' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_topup_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'canRecord',staff AND (m->>'remainingTopup')::bigint > 0)
  || CASE WHEN staff THEN jsonb_build_object('collector',app.b011_topup_collector(p_org,p_lease)) ELSE '{}'::jsonb END;$old$, $new$'canRecord',staff AND (m->>'remainingTopup')::bigint > 0);$new$);
  IF md5(amended) <> '2b9c4ef1b97827d3eec371d92895c725' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_topup_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_record_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'd2132a4e846a50dbd4bc4e3769e09ed4' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_record_topup differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$received_on,note,request_id,recorded_by,collector)
 VALUES (p_org,p_lease,h.id,p_amount_minor,btrim(h.currency),h.minor_unit,p_received_on,note,p_request,a.actor,app.b011_topup_collector(p_org,p_lease)) RETURNING id INTO tid;
 PERFORM app.b011_count_for_owner(h.id,tid);
$old$, $new$received_on,note,request_id,recorded_by)
 VALUES (p_org,p_lease,h.id,p_amount_minor,btrim(h.currency),h.minor_unit,p_received_on,note,p_request,a.actor) RETURNING id INTO tid;
$new$);
  amended := replace(amended, $old$ PERFORM app.lock_owner_months(p_org); -- as a payment does, before anything else of the lease
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$old$, $new$ IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$new$);
  IF md5(amended) <> '909e624d912c4d34636849d9f508f055' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_record_topup was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '9388191e7a95b7c0087bea2cf492d45c' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ PERFORM app.b011_settle_bills(h.id);
 PERFORM app.b011_count_for_owner(h.id,NULL);
$old$, $new$ PERFORM app.b011_settle_bills(h.id);
$new$);
  amended := replace(amended, $old$  p_request,a.actor,source.revision,facts->>'keeper',facts->>'answer',facts IS NOT NULL);
$old$, $new$  p_request,a.actor,source.revision);
$new$);
  amended := replace(amended, $old$lines,removed,request_id,sent_by,receipt_source_revision,keeper,keeper_answer,owner_known)$old$, $new$lines,removed,request_id,sent_by,receipt_source_revision)$new$);
  amended := replace(amended, $old$ -- MGT-236-AC3, AC10, AC11: what counts for the owner must be answered. The app before this release doesn't ask, and its version counts nothing.
 IF current_setting('app.deposit_owner_answers',true)='1' THEN
  BEGIN facts := app.b011_owner_check(h.id); EXCEPTION WHEN OTHERS THEN facts := NULL; END;
  IF facts IS NULL OR facts->>'keeper' IS NULL OR jsonb_array_length(facts->'lines')>0 THEN
   RETURN jsonb_build_object('status','owner_report','problem',CASE WHEN facts IS NULL THEN 'unread' WHEN facts->>'keeper' IS NULL THEN 'keeper' ELSE 'lines' END,
    'lines',coalesce(facts->'lines','[]'::jsonb),'revision',h.document_revision);
  END IF;
 END IF;
 UPDATE app.deposit_settlement_lines x SET owner_share=app.b011_bill_share(x) WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL AND x.source_invoice_id IS NOT NULL;
 rev := h.document_revision + 1;
 lines := app.b011_lines_json$old$, $new$ rev := h.document_revision + 1;
 lines := app.b011_lines_json$new$);
  amended := replace(amended, $old$ PERFORM app.lock_owner_months(p_org); -- as a payment does, before anything else of the lease
 PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,NULL);
$old$, $new$ PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,NULL);
$new$);
  amended := replace(amended, $old$source record; run uuid; facts jsonb;
$old$, $new$source record; run uuid;
$new$);
  IF md5(amended) <> '7f2e9a9ebebf2974942459d5365da281' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '6a3c3915b4f4a7516c162299023e66af' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$    IF belongs IS NOT NULL AND (ln.source_invoice_id IS NOT NULL OR ln.source_electricity_registration_id IS NOT NULL) THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines l SET owner_part=coalesce(belongs,l.owner_part), item_key=cat,$old$, $new$    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines SET item_key=cat,$new$);
  amended := replace(amended, $old$     source_lease_charge_id,owner_part,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,belongs,a.actor,v) RETURNING id INTO new_line;$old$, $new$     source_lease_charge_id,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,a.actor,v) RETURNING id INTO new_line;$new$);
  amended := replace(amended, $old$  ELSIF p_op='set_keeper' THEN
   -- MGT-236-AC11: only while the receipts don't say who holds the deposit.
   IF cat IS NULL OR cat NOT IN ('company','owner') OR (SELECT k.ask FROM app.b011_keeper(p_org,p_lease,NULL) k) IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_records SET keeper_answer=cat, document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_keeper_set'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
   old_row := jsonb_build_object('keeper',h.keeper_answer);
   new_row := jsonb_build_object('keeper',cat,'version',v,'revision',rev);
  ELSIF p_op='remove_line' THEN
$old$, $new$  ELSIF p_op='remove_line' THEN
$new$);
  amended := replace(amended, $old$x.source_electricity_registration_id,x.amount_by_hand,x.owner_part,
$old$, $new$x.source_electricity_registration_id,x.amount_by_hand,
$new$);
  amended := replace(amended, $old$amount_by_hand,owner_part,prior_amount_minor,created_by,version_no,copied_from_line_id)$old$, $new$amount_by_hand,prior_amount_minor,created_by,version_no,copied_from_line_id)$new$);
  amended := replace(amended, $old$SET draft_version=NULL,draft_deposit_minor=NULL,document_revision=rev,
   keeper_answer=(SELECT x.keeper_answer FROM app.deposit_settlement_versions x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version) WHERE id=h.id;$old$, $new$SET draft_version=NULL,draft_deposit_minor=NULL,document_revision=rev WHERE id=h.id;$new$);
  amended := replace(amended, $old$ IF belongs IS NOT NULL THEN
  IF belongs NOT IN ('rent','owner','company') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  payload:=payload||jsonb_build_object('ownerPart',belongs);
 END IF;
 IF p_op='add_electricity' THEN
  payload:=$old$, $new$ IF p_op='add_electricity' THEN
  payload:=$new$);
  amended := replace(amended, $old$'add_electricity','add_bill','set_keeper') THEN RETURN$old$, $new$'add_electricity','add_bill') THEN RETURN$new$);
  amended := replace(amended, $old$bill public.invoices;
 belongs text := CASE WHEN p_op='save_line' THEN nullif(current_setting('app.deposit_owner_part',true),'') END;
$old$, $new$bill public.invoices;
$new$);
  IF md5(amended) <> 'e56e30096701a9aa8154fdc98ad2c449' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DROP FUNCTION app.deposit_report_months(uuid,date);
DROP FUNCTION app.deposit_counts_in(uuid,uuid,uuid,date);
DROP FUNCTION app.deposit_settled_before(uuid,uuid,timestamptz);
DROP FUNCTION app.deposit_report_reader(uuid);
DROP FUNCTION app.collect_deposit_report(uuid,uuid,uuid,bigint,date,text,uuid);
DROP FUNCTION app.b011_owner_view(uuid);
DROP FUNCTION app.deposit_report_open(uuid,uuid,uuid);
DROP FUNCTION app.deposit_report_facts(uuid,uuid,text,date);
DROP FUNCTION app.deposit_report_back(uuid,uuid,uuid);
DROP FUNCTION app.deposit_report_month(app.deposit_report_entries);
DROP FUNCTION app.b011_owner_check(uuid);
DROP FUNCTION app.b011_open_rent(uuid,integer);
DROP FUNCTION app.b011_count_for_owner(uuid,uuid);
DROP FUNCTION app.deposit_report_fee(jsonb,numeric);
DROP FUNCTION app.deposit_report_turn(uuid,uuid,text,date);
DROP FUNCTION app.deposit_report_done(uuid,uuid,uuid,uuid);
DROP FUNCTION app.deposit_report_held(uuid,uuid,uuid);
DROP FUNCTION app.b011_owner_month(uuid,uuid[],text,date);
DROP FUNCTION app.b011_topup_collector(uuid,uuid);
DROP FUNCTION app.b011_keeper(uuid,uuid,text);
DROP FUNCTION app.b011_owner_target(uuid,integer,bigint,text);
DROP FUNCTION app.b011_money_left(uuid,bigint);
DROP FUNCTION app.b011_owner_parts(uuid,integer);
DROP FUNCTION app.b011_bill_share(app.deposit_settlement_lines);
DROP FUNCTION app.b011_bill_parts(uuid,uuid,bigint,bigint);
DROP TABLE app.deposit_report_collections;
DROP TABLE app.deposit_report_offsets;
DROP TABLE app.deposit_report_entries;
ALTER TABLE app.owner_statement_offsets DROP CONSTRAINT owner_statement_offsets_check;
ALTER TABLE app.owner_statement_offsets ADD CONSTRAINT owner_statement_offsets_check CHECK ((assessed_minor >= 0 AND applied_minor BETWEEN 0 AND assessed_minor)
  OR (expense_id IS NOT NULL AND assessed_minor < 0 AND applied_minor = assessed_minor));
ALTER TABLE app.deposit_settlement_topups DROP COLUMN collector;
ALTER TABLE app.deposit_settlement_versions DROP COLUMN owner_known, DROP COLUMN keeper_answer, DROP COLUMN keeper;
ALTER TABLE app.deposit_settlement_records DROP COLUMN keeper_answer;
ALTER TABLE app.deposit_settlement_lines DROP COLUMN owner_share, DROP COLUMN owner_part;
COMMIT;

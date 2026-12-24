-- MGT-170-AC8 undo: electricity in whose period the next lease starts isn't listed in 退租結算 again. Run as migration owner, after the app
-- version that adds such lines is gone. Sent settlements and their amounts stay. Which amounts staff entered is lost, and a draft with
-- such a line can be sent only after the line is removed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a48177e6faa1e84a3f204d6261a389e6' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 LEFT JOIN app.deposit_settlement_lines x ON x.org_id=p_org AND x.settlement_id=p_settlement
  AND x.version_no=coalesce(p_draft,p_sent) AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_open(g,lease_end,true) OR$old$, $new$ JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_offerable(g,lease_end) OR$new$);
  amended := replace(amended, $old$  'byHand',NOT app.j32_postlease_offerable(g,lease_end) AND (x.id IS NULL OR x.amount_by_hand OR NOT app.j32_electricity_deducted(g.org_id,g.id)),
  'allocationLineId',g.allocation_line_id,
  'deductedMinor',(SELECT sent.amount_minor::text FROM app.deposit_settlement_lines sent WHERE sent.org_id=p_org AND sent.settlement_id=p_settlement
   AND sent.version_no=p_sent AND sent.removed_at IS NULL AND sent.source_electricity_registration_id=g.id),
  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN x.id IS NOT NULL AND (x.amount_by_hand OR app.j32_postlease_offerable(g,lease_end) OR app.j32_electricity_deducted(g.org_id,g.id)) THEN 'added'
     ELSE 'unbilled' END$old$, $new$  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN EXISTS(SELECT 1 FROM app.deposit_settlement_lines x WHERE x.org_id=p_org AND x.settlement_id=p_settlement
     AND x.version_no=p_draft AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id) THEN 'added'
     ELSE 'unbilled' END$new$);
  IF md5(amended) <> '42d99852c29d748a09a6c2489eda1fb7' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'b694fd2af6b61746985c69e100549695' THEN RAISE EXCEPTION 'electricity by hand: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$reason=note, source_lease_charge_id=p_source_charge,
     amount_by_hand=ln.amount_by_hand OR (ln.source_electricity_registration_id IS NOT NULL AND ln.amount_minor<>p_amount_minor),
$old$, $new$reason=note, source_lease_charge_id=p_source_charge,
$new$);
  amended := replace(amended, $old$'amountMinor',coalesce(p_amount_minor,g.amount_minor)::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);$old$, $new$'amountMinor',g.amount_minor::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);$new$);
  amended := replace(amended, $old$    source_electricity_registration_id,amount_by_hand,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,coalesce(p_amount_minor,g.amount_minor),h.currency,note,g.id,p_amount_minor IS NOT NULL,a.actor,v)$old$, $new$    source_electricity_registration_id,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,g.amount_minor,h.currency,note,g.id,a.actor,v)$new$);
  amended := replace(amended, $old$AND al.id=g.allocation_line_id))||' 度' END;
   END IF;
$old$, $new$AND al.id=g.allocation_line_id))||' 度' END;
$new$);
  amended := replace(amended, $old$   IF p_amount_minor IS NULL THEN
   cat:='電費';
   note:=to_char($old$, $new$   cat:='電費';
   note:=to_char($new$);
  amended := replace(amended, $old$   IF g.id IS NULL OR g.amount_minor<=0
    OR (p_amount_minor IS NOT NULL AND (p_amount_minor NOT BETWEEN 1 AND 1000000000000000 OR cat IS NULL
     OR char_length(cat) NOT BETWEEN 1 AND 180 OR char_length(note)>4000))
    OR NOT coalesce(app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)),p_amount_minor IS NOT NULL),false)$old$, $new$   IF g.id IS NULL OR g.amount_minor<=0
    OR NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)$new$);
  amended := replace(amended, $old$   source_lease_charge_id,source_electricity_registration_id,amount_by_hand,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,x.amount_by_hand,$old$, $new$   source_lease_charge_id,source_electricity_registration_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,$new$);
  amended := replace(amended, $old$'registration',p_line,'expectedRevision',p_expected_revision::text)
   || CASE WHEN p_amount_minor IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('category',cat,'amount',p_amount_minor::text,'note',note) END;$old$, $new$'registration',p_line,'expectedRevision',p_expected_revision::text);$new$);
  IF md5(amended) <> '5b15f6a11ee83c5442f7e31cffc929b8' THEN RAISE EXCEPTION 'electricity by hand: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '83fa9626249830246cb8cda29786d712' THEN RAISE EXCEPTION 'electricity by hand: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$NOT coalesce(app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)),x.amount_by_hand),false)$old$, $new$NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)$new$);
  IF md5(amended) <> '48f1349883b8e2df5acf8d186141b07b' THEN RAISE EXCEPTION 'electricity by hand: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DROP FUNCTION app.j32_postlease_open(app.j32_electricity_registrations,date,boolean);
ALTER TABLE app.deposit_settlement_lines DROP COLUMN amount_by_hand;

COMMIT;

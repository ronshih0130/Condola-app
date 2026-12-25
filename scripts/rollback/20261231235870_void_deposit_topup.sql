-- Undo of MGT-236-AC14. Run as migration owner, after the app version that voids entries is gone.
-- It refuses once an entry was voided: without the mark the mistake would count again, for the tenant and in the owner's report.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE app.deposit_settlement_records, app.deposit_settlement_topup_voids IN ACCESS EXCLUSIVE MODE;
DO $check$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM app.deposit_settlement_topup_voids;
  IF n > 0 THEN RAISE EXCEPTION 'void a top-up: % voided entries; undoing would count them again', n; END IF;
END $check$;
DROP FUNCTION app.b011_void_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text);

DO $undo$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e2c890222950e41db86acd31e55c1b9c' THEN RAISE EXCEPTION 'void a top-up: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'receivedOn',t.received_on::text)
   || CASE WHEN z.id IS NULL THEN '{}'::jsonb ELSE '{"voided":true}'::jsonb END
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t LEFT JOIN app.deposit_settlement_topup_voids z ON z.topup_id=t.id
 WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id AND (z.id IS NULL OR asked);$old$, $new$'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;$new$);
  amended := replace(amended, $old$draft jsonb; agreed bigint;
 asked boolean := coalesce(current_setting('app.deposit_voided_entries',true),'')='1';
BEGIN
$old$, $new$draft jsonb; agreed bigint;
BEGIN
$new$);
  IF md5(amended) <> '2b310e697827f6a492d89a3e7f5e59f8' THEN RAISE EXCEPTION 'void a top-up: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'b172ee4bef95f6d75999996a2c14a83e' THEN RAISE EXCEPTION 'void a top-up: app.b011_topup_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'receivedOn',t.received_on::text)
   || CASE WHEN NOT asked THEN '{}'::jsonb
    WHEN z.id IS NOT NULL AND staff THEN jsonb_build_object('voided',jsonb_build_object('reason',z.reason,
     'by',coalesce((SELECT btrim(q.display_name) FROM public.profiles q WHERE q.id=z.voided_by),''),
     'on',(z.created_at AT TIME ZONE (SELECT o.timezone FROM public.organizations o WHERE o.id=p_org))::date::text))
    WHEN z.id IS NOT NULL THEN '{"voided":true}'::jsonb
    WHEN staff THEN jsonb_build_object('counted',app.b011_topup_counted(h.id,t.id)) ELSE '{}'::jsonb END
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO entries FROM app.deposit_settlement_topups t LEFT JOIN app.deposit_settlement_topup_voids z ON z.topup_id=t.id
 WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id AND (z.id IS NULL OR asked);$old$, $new$'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO entries FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;$new$);
  amended := replace(amended, $old$ IF owed = 0 AND paid = 0 AND NOT (asked AND EXISTS (SELECT 1 FROM app.deposit_settlement_topup_voids z WHERE z.settlement_id=h.id)) THEN RETURN NULL; END IF;
$old$, $new$ IF owed = 0 AND paid = 0 THEN RETURN NULL; END IF;
$new$);
  amended := replace(amended, $old$owed bigint; paid bigint;
 asked boolean := coalesce(current_setting('app.deposit_voided_entries',true),'')='1';
BEGIN
$old$, $new$owed bigint; paid bigint;
BEGIN
$new$);
  IF md5(amended) <> '58d3269b7065009b000d4724afed1fd2' THEN RAISE EXCEPTION 'void a top-up: app.b011_topup_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_money_left(uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4dd2f769c95fc8396465cb99d37e0da6' THEN RAISE EXCEPTION 'void a top-up: app.b011_money_left differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  IF e.arrived IS NULL THEN
   -- Voided: what is left of it is gone, and so are the refunds that were paid out of it.
   rest[array_position(ids,e.id)]:=0;
  ELSIF e.arrived THEN
$old$, $new$  IF e.arrived THEN
$new$);
  amended := replace(amended, $old$  ORDER BY x.created_at,x.arrived DESC NULLS FIRST,x.id
$old$, $new$  ORDER BY x.created_at,x.arrived DESC,x.id
$new$);
  amended := replace(amended, $old$UNION ALL SELECT p.id,false,NULL,p.amount_minor,greatest(p.reported_at,(SELECT max(z.created_at) FROM app.deposit_settlement_topup_voids z WHERE z.settlement_id=p_settlement AND NOT p.id=ANY(z.refund_ids)))
    FROM app.deposit_settlement_payments p WHERE p.settlement_id=p_settlement AND p.direction='refund'
   UNION ALL SELECT z.topup_id,NULL,NULL,0,z.created_at FROM app.deposit_settlement_topup_voids z WHERE z.settlement_id=p_settlement) x
$old$, $new$UNION ALL SELECT p.id,false,NULL,p.amount_minor,p.reported_at FROM app.deposit_settlement_payments p WHERE p.settlement_id=p_settlement AND p.direction='refund') x
$new$);
  IF md5(amended) <> '067024e1c20f04bfcc7e4a84e3c65600' THEN RAISE EXCEPTION 'void a top-up: app.b011_money_left was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_position(uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '666a8e35454acbdf814a3cc2a0220c05' THEN RAISE EXCEPTION 'void a top-up: app.b011_position differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  WHERE t.org_id=r.org_id AND t.lease_id=r.lease_id AND t.settlement_id=r.id
   AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_topup_voids z WHERE z.topup_id=t.id);$old$, $new$  WHERE t.org_id=r.org_id AND t.lease_id=r.lease_id AND t.settlement_id=r.id;$new$);
  IF md5(amended) <> '4dbf0044859c468a08dd520ff545a2e5' THEN RAISE EXCEPTION 'void a top-up: app.b011_position was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.b011_money(uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '19112877a769d74926332bd32e8293c0' THEN RAISE EXCEPTION 'void a top-up: app.b011_money differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$SELECT coalesce(sum(CASE WHEN z.id IS NULL THEN t.amount_minor END),0), count(*) INTO topped, nt FROM app.deposit_settlement_topups t
  LEFT JOIN app.deposit_settlement_topup_voids z ON z.topup_id=t.id
$old$, $new$SELECT coalesce(sum(t.amount_minor),0), count(*) INTO topped, nt FROM app.deposit_settlement_topups t
$new$);
  IF md5(amended) <> '06795ca827d37c162830bff7a057d5fb' THEN RAISE EXCEPTION 'void a top-up: app.b011_money was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DROP FUNCTION app.b011_topup_counted(uuid,uuid);
DROP TABLE app.deposit_settlement_topup_voids;
ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation;
ALTER TABLE app.deposit_settlement_revisions ADD CONSTRAINT b011_revision_operation CHECK (operation IN ('open','save_line','remove_line','set_deposit',
  'begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt',
  'void_deposit_receipt','refresh_deposit','cancel_correction','detach_evidence','restore_evidence','add_electricity','add_bill','set_keeper'));
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check;
ALTER TABLE app.b011_requests ADD CONSTRAINT b011_requests_op_check CHECK (op IN ('open','save_line','remove_line','set_deposit','begin_correction','send',
  'record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt',
  'refresh_deposit','prepare_receipt_proof','cancel_correction','detach_evidence','restore_evidence','prepare_refund_proof','add_electricity','add_bill',
  'set_keeper'));
COMMIT;

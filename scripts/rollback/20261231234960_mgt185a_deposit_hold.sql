-- MGT-185a emergency undo. Quiesce writers, revert the Worker and run as
-- migration owner. Do not resume writes between undo and reapply testing.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE public.leases IN ACCESS EXCLUSIVE MODE;

-- Reverse only our edits. Reject any other body change before executing it.
-- pg_get_functiondef preserves signatures, security settings and ownership.
DO $undo$
DECLARE fn regprocedure; body text; restored text;
BEGIN
  fn := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='38468292600c8bfced8615e49d45eb18' THEN RAISE EXCEPTION 'scalar planner drift'; END IF;
  restored := replace(body, 'ELSIF v_receipt_rows = 0 AND (l.deposit_hold IS NULL OR NOT app.mgt185a_enabled(p_org)) THEN',
    'ELSIF v_receipt_rows = 0 THEN');
  IF restored=body OR md5(restored)!='c2f3fe6088c9efd4929588c3e1af065b' THEN RAISE EXCEPTION 'scalar planner drift'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);

  fn := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='6f4c2b06fde2ec6567800bcba711ee36' THEN RAISE EXCEPTION 'batch planner drift'; END IF;
  restored := replace(body, 'WHEN rh.lease_id IS NULL AND NOT EXISTS (SELECT FROM public.leases x
                  WHERE x.org_id=l.org_id AND x.id=l.id AND x.deposit_hold IS NOT NULL AND app.mgt185a_enabled(p_org)) THEN ''charge_deposit''',
    'WHEN rh.lease_id IS NULL THEN ''charge_deposit''');
  IF restored=body OR md5(restored)!='1819d4ea9fbbd5764584758d69c59799' THEN RAISE EXCEPTION 'batch planner drift'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);

  fn := 'app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='82c75e14116e3fbe6ead5c1806f511a2' THEN RAISE EXCEPTION 'issue writer drift'; END IF;
  restored := replace(body, $sql$  v_hold_unit uuid; v_actor uuid;$sql$, $sql$  v_actor uuid;$sql$);
  restored := replace(restored, $sql$  -- MGT-185a: same unit key as signing, before run, utility and series waits.
  SELECT unit_id INTO v_hold_unit FROM public.leases WHERE org_id=p_org AND id=p_lease;
  IF NOT FOUND THEN RETURN '{"status":"unsupported"}'::jsonb; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mgt185a:'||v_hold_unit::text,0));
  FOR v_run IN SELECT DISTINCT g.run_id$sql$, $sql$  FOR v_run IN SELECT DISTINCT g.run_id$sql$);
  restored := replace(restored, $sql$  -- MGT-185a: do not wait for a signer who may need the unit or series.
  PERFORM 1 FROM public.leases WHERE org_id=p_org AND id=p_lease AND unit_id=v_hold_unit
    FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  UPDATE public.leases l SET deposit_hold=NULL
    WHERE l.org_id=p_org AND l.id=p_lease AND l.deposit_hold IS NULL AND app.mgt185a_due(l);
  v_plan := app.j32_full_bill_plan(p_org, p_lease, p_month, v_today);$sql$, $sql$  v_plan := app.j32_full_bill_plan(p_org, p_lease, p_month, v_today);$sql$);
  IF md5(restored)!='0b27abfcf75a52a8cc88e7451a82ab02' THEN RAISE EXCEPTION 'issue writer patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);

  fn := 'app.j32_plan_row(uuid,date,uuid,uuid,text,text,text,text,text,date,date,boolean,date,date,jsonb,numeric,uuid[],boolean,uuid,date,text)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='29b2cc4ee8a98c184df730726a3fb965' THEN RAISE EXCEPTION 'plan row drift'; END IF;
  restored := replace(body, $hold$  -- Bind even a zero or covered hold to the digest. Ordinary JSON stays byte-identical.
  IF p_state='ready' AND EXISTS (SELECT FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.deposit_hold IS NOT NULL AND app.mgt185a_enabled(p_org)) THEN
    body := body || jsonb_build_object('depositHeld', true);
  END IF;
$hold$, '');
  IF md5(restored)!='45af54890812eaec2edf80f532c5411f' THEN RAISE EXCEPTION 'plan row restore failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);
  EXECUTE format('ALTER FUNCTION %s IMMUTABLE', fn);
END $undo$;

DROP TRIGGER mgt185a_signing ON public.esign_versions;
DROP TRIGGER mgt185a_invoice ON public.invoices;
DROP TRIGGER mgt185a_line ON public.invoice_lines;
DROP TRIGGER mgt185a_lines ON public.invoice_lines;
DROP TRIGGER mgt185a_issued ON public.invoices;
DROP TRIGGER mgt185a_receipt ON app.deposit_receipt_heads;
DROP TRIGGER mgt185a_party ON public.lease_parties;
DROP TRIGGER mgt185a_paper ON app.lease_paper_contracts;
DROP TRIGGER mgt185a_pdf ON public.lease_signed_pdfs;
DROP TRIGGER mgt185a_lease ON public.leases;
DROP TRIGGER zz_mgt185a_stamp ON public.leases;
DROP INDEX public.mgt185a_unit_history;
DROP FUNCTION app.mgt185a_evidence(), app.mgt185a_signing(), app.mgt185a_guard_bill(), app.mgt185a_refresh(), app.mgt185a_stamp();
DROP FUNCTION app.mgt185a_due(public.leases), app.mgt185a_unanswered(public.leases,boolean), app.mgt185a_coverage(public.leases), app.mgt185a_bill(public.leases),
  app.mgt185a_renewal(public.leases), app.mgt185a_enabled(uuid);
-- Part 1 stores no user answers. Do not leave a writable, unmaintained
-- classification behind. Reapply reconstructs it from leases and financial history.
ALTER TABLE public.leases DROP COLUMN deposit_hold;
COMMIT;

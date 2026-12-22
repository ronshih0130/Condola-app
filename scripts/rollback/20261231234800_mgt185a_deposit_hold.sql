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
  restored := replace(body, 'ELSIF v_receipt_rows = 0 AND (l.deposit_hold IS NULL OR NOT app.mgt185a_enabled(p_org)) THEN',
    'ELSIF v_receipt_rows = 0 THEN');
  IF restored=body OR md5(restored)!='c2f3fe6088c9efd4929588c3e1af065b' THEN RAISE EXCEPTION 'scalar planner drift'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);

  fn := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  restored := replace(body, 'WHEN rh.lease_id IS NULL AND NOT EXISTS (SELECT FROM public.leases x
                  WHERE x.org_id=l.org_id AND x.id=l.id AND x.deposit_hold IS NOT NULL AND app.mgt185a_enabled(p_org)) THEN ''charge_deposit''',
    'WHEN rh.lease_id IS NULL THEN ''charge_deposit''');
  IF restored=body OR md5(restored)!='1819d4ea9fbbd5764584758d69c59799' THEN RAISE EXCEPTION 'batch planner drift'; END IF;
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
DROP TRIGGER mgt185a_stamp ON public.leases;
DROP FUNCTION app.mgt185a_signing(), app.mgt185a_guard_bill(), app.mgt185a_refresh(), app.mgt185a_stamp();
DROP FUNCTION app.mgt185a_unanswered(public.leases,boolean), app.mgt185a_coverage(public.leases), app.mgt185a_bill(public.leases),
  app.mgt185a_renewal(public.leases), app.mgt185a_enabled(uuid);
-- Part 1 stores no user answers. Do not leave a writable, unmaintained
-- classification behind. Reapply reconstructs it from leases and financial history.
ALTER TABLE public.leases DROP COLUMN deposit_hold;
COMMIT;

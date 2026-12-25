-- PLT-55-AC8/AC15 undo: a payment for a bill with more than rent on it sends no LINE reminder again. Run as migration owner.
-- The app may stay: for such a bill it gets no answer to write from, as before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE fn regprocedure := 'app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '7be18a139e5e6d304360cfe130ef22fd' THEN RAISE EXCEPTION 'owner reminder drift'; END IF;
  amended := body;
  amended := replace(amended, $old$  -- An app version that knows only 'month' sends nothing for a range, and none without 'bills' calls these bills rent.
  ||CASE WHEN non_rent_bills<>0 THEN jsonb_build_object('bills',jsonb_build_object(
    'from',to_char(bill_month,'YYYY-MM'),'to',to_char(last_month,'YYYY-MM'),'charges',charges))
   WHEN month_count=1 THEN jsonb_build_object('month',extract(month FROM bill_month)::int)
   ELSE jsonb$old$,
    $new$  -- An app version that knows only 'month' sends nothing for a range.
  ||CASE month_count WHEN 1 THEN jsonb_build_object('month',extract(month FROM bill_month)::int)
   ELSE jsonb$new$);
  amended := replace(amended, $old$ IF non_rent_bills<>0 THEN
  SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('chargeType',il.charge_type,'sign',sign(il.amount_minor)::int)),'[]'::jsonb)
  INTO charges FROM public.invoice_lines il WHERE il.org_id=p_org AND il.invoice_id=ANY(touched);
 END IF;
 RETURN jsonb_build_object('status','ready','contactId',$old$,
    $new$ RETURN jsonb_build_object('status','ready','contactId',$new$);
  amended := replace(amended, $old$missing_periods<>0 OR balance$old$,
    $new$missing_periods<>0 OR non_rent_bills<>0 OR balance$new$);
  amended := replace(amended, $old$bill_month,last_month,balance,touched
$old$,
    $new$bill_month,last_month,balance
$new$);
  amended := replace(amended, $old$,coalesce(sum(balance_minor),0),array_agg(id)
$old$,
    $new$,coalesce(sum(balance_minor),0)
$new$);
  amended := replace(amended, $old$ -- Allocations are invoice-level: a payment for a bill with more than rent on it
 -- isn't rent alone. The app decides what to call it, from the bill's lines.
$old$,
    $new$ -- Allocations are invoice-level, so every touched invoice must have rent
 -- lines exclusively. A mixed invoice cannot prove that this payment is rent.
$new$);
  amended := replace(amended, $old$ bill_month date; last_month date; touched uuid[]; charges jsonb;$old$,
    $new$ bill_month date; last_month date;$new$);
  amended := replace(amended, $old$ AND (il.charge_type<>'rent' OR il.amount_minor<0))),
$old$,
    $new$ AND il.charge_type<>'rent')),
$new$);
  IF md5(amended) <> '266944689474962ecd169d66750fadd1' THEN RAISE EXCEPTION 'owner reminder patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

COMMIT;

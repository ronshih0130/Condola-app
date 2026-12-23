-- MGT-203-AC1: a monthly bill issued after its payment day is due 7 days after the day it is issued. On or before the
-- payment day nothing changes, and a bill that already exists keeps the date it was issued with. The bill still belongs
-- to the month of its rent: only due_date moves, never period_start.
-- Both planners get the same line. p_today is the day the writer stores as the issue date, and the due date is part of
-- the digest, so a preview made on an earlier day is refused and shown again with the new date.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
  fn := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '38468292600c8bfced8615e49d45eb18' THEN RAISE EXCEPTION 'scalar planner drift'; END IF;
  amended := replace(body, $sql$  IF v_reason IS NULL AND v_due IS NULL THEN v_reason := 'due_day_unavailable'; END IF;$sql$,
    $sql$  IF v_reason IS NULL AND v_due IS NULL THEN v_reason := 'due_day_unavailable'; END IF;
  -- MGT-203-AC1: issued after the payment day.
  IF p_today > v_due THEN v_due := p_today + 7; END IF;$sql$);
  IF md5(amended) <> '14151869592e049bf579a6febebbd303' THEN RAISE EXCEPTION 'scalar planner patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);

  fn := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '6f4c2b06fde2ec6567800bcba711ee36' THEN RAISE EXCEPTION 'batch planner drift'; END IF;
  amended := replace(body, 'THEN l.due END,', 'THEN CASE WHEN p_today > l.due THEN p_today + 7 ELSE l.due END END,');
  IF md5(amended) <> 'c2fbabf0a85693c4df026111eea0ee21' THEN RAISE EXCEPTION 'batch planner patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);

  -- Two late bills issued on one day share a due date, so a payment settles the older rent month first. The owner's
  -- reminder names the month by the same order as lockAllocationInvoices.
  fn := 'app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  amended := replace(body, 'ORDER BY i.due_date,i.created_at,i.id', 'ORDER BY i.due_date,i.period_start,i.created_at,i.id');
  IF length(amended) <> length(body) + length('i.period_start,') THEN RAISE EXCEPTION 'owner reminder drift'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;

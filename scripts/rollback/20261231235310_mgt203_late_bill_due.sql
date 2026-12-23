-- MGT-203-AC1 undo. Revert the Worker first, then run as migration owner.
-- Bills already issued keep the due date they were issued with.
-- Undoing MGT-185a needs this one first: it accepts only its own planners.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE fn regprocedure; body text; restored text;
BEGIN
  fn := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '14151869592e049bf579a6febebbd303' THEN RAISE EXCEPTION 'scalar planner drift'; END IF;
  restored := replace(body, $sql$
  -- MGT-203-AC1: issued after the payment day.
  IF p_today > v_due THEN v_due := p_today + 7; END IF;$sql$, '');
  IF md5(restored) <> '38468292600c8bfced8615e49d45eb18' THEN RAISE EXCEPTION 'scalar planner restore failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);

  fn := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c2fbabf0a85693c4df026111eea0ee21' THEN RAISE EXCEPTION 'batch planner drift'; END IF;
  restored := replace(body, 'THEN CASE WHEN p_today > l.due THEN p_today + 7 ELSE l.due END END,', 'THEN l.due END,');
  IF md5(restored) <> '6f4c2b06fde2ec6567800bcba711ee36' THEN RAISE EXCEPTION 'batch planner restore failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);

  fn := 'app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  restored := replace(body, 'ORDER BY i.due_date,i.period_start,i.created_at,i.id', 'ORDER BY i.due_date,i.created_at,i.id');
  IF length(restored) <> length(body) - length('i.period_start,') THEN RAISE EXCEPTION 'owner reminder drift'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, restored);
END $undo$;

COMMIT;

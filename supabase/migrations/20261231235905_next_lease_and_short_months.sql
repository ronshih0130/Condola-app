-- Two corrections in both planners, the one of all leases (preview) and the one of a single lease (issuing).
-- 1. MGT-169 item 9: a lease that ended before the month, without a recorded or announced move-out day, gets no bill once the next lease
--    of the same room, unit or the unit around it has started by the month's last day. The next lease is active, signed by everybody,
--    or over by now after days of its own. A draft, one that waits for signatures, a cancelled one and one that was left on its first day
--    (made by mistake) change nothing. The month in
--    which the lease ends is billed as before, and a bill that is already made stays.
-- 2. A payment day that a month doesn't have (29, 30, 31) is the month's last day, as 31 was already.
-- Bills already issued keep their due date. No data changes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '27d814769bd08c1a1efd702df88a5b52' THEN RAISE EXCEPTION 'next lease and due day: app.j32_full_bill_plans differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$           l.end_date IS NOT NULL AND l.end_date < l.last_day AS past_end
  FROM end_evidence l
$old$, $new$           l.end_date IS NOT NULL AND l.end_date < l.last_day AS past_end,
         -- MGT-169 item 9: ended before this month, no day recorded, and the next lease of the same home has started.
         l.status = 'active' AND (l.effective_end IS NULL OR l.effective_end < l.start_date) AND l.end_date < p_month
           AND EXISTS (SELECT 1 FROM public.leases n
             WHERE n.org_id = l.org_id AND n.unit_id = l.unit_id AND n.id <> l.id
               AND (n.target_room_id = l.target_room_id OR n.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)
               AND n.start_date > l.end_date AND n.start_date <= l.last_day
               AND (n.status IN ('active', 'ended', 'terminated') OR n.status = 'pending_signature' AND (n.signed_at IS NOT NULL OR n.esign_status = 'fully_signed'))
               -- Left on its first day or before: nobody lived there. The way back for a lease made by mistake.
               AND coalesce(n.moved_out_on, n.terminated_on, CASE WHEN n.status IN ('ended', 'terminated') THEN n.end_date END, 'infinity'::date) > n.start_date) AS next_lease
  FROM end_evidence l
$new$);
  amended := replace(amended, $old$         coalesce(l.end_reason, CASE WHEN p.payer_count IS NULL THEN 'payer_missing'
$old$, $new$         coalesce(l.end_reason, CASE WHEN l.next_lease THEN CASE WHEN l.target_unit_id IS NULL THEN 'next_lease_room' ELSE 'next_lease_unit' END
              WHEN p.payer_count IS NULL THEN 'payer_missing'
$new$);
  amended := replace(amended, $old$         CASE WHEN l.due_day = 31 THEN l.last_day
              WHEN l.due_day BETWEEN 1 AND extract(day FROM l.last_day) THEN p_month + (l.due_day - 1) END AS due
$old$, $new$         -- A month without the payment day: its last day.
         CASE WHEN l.due_day BETWEEN 1 AND 31 THEN least(l.last_day, p_month + (l.due_day - 1)) END AS due
$new$);
  IF md5(amended) <> '1c7b369de66a59f89354b1c09dcdd88a' THEN RAISE EXCEPTION 'next lease and due day: app.j32_full_bill_plans was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e9a2c18a84018f9082224fea6db3e82b' THEN RAISE EXCEPTION 'next lease and due day: app.j32_full_bill_plan differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  v_past_end := l.status::text = 'active' AND v_end IS NULL AND l.end_date IS NOT NULL AND l.end_date < v_month_end;
$old$, $new$  v_past_end := l.status::text = 'active' AND v_end IS NULL AND l.end_date IS NOT NULL AND l.end_date < v_month_end;
  -- MGT-169 item 9: ended before this month, no day recorded, and the next lease of the same home has started.
  IF v_reason IS NULL AND v_past_end AND l.end_date < p_month AND EXISTS (SELECT 1 FROM public.leases n
       WHERE n.org_id = l.org_id AND n.unit_id = l.unit_id AND n.id <> l.id
         AND (n.target_room_id = l.target_room_id OR n.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)
         AND n.start_date > l.end_date AND n.start_date <= v_month_end
         AND (n.status IN ('active', 'ended', 'terminated') OR n.status = 'pending_signature' AND (n.signed_at IS NOT NULL OR n.esign_status = 'fully_signed'))
         -- Left on its first day or before: nobody lived there. The way back for a lease made by mistake.
         AND coalesce(n.moved_out_on, n.terminated_on, CASE WHEN n.status IN ('ended', 'terminated') THEN n.end_date END, 'infinity'::date) > n.start_date) THEN
    v_reason := CASE WHEN l.target_unit_id IS NULL THEN 'next_lease_room' ELSE 'next_lease_unit' END;
  END IF;
$new$);
  amended := replace(amended, $old$  v_day := CASE WHEN l.due_day = 31 THEN v_max ELSE l.due_day END;
$old$, $new$  v_day := CASE WHEN l.due_day BETWEEN 1 AND 31 THEN least(l.due_day, v_max) END;  -- a month without the payment day: its last day
$new$);
  IF md5(amended) <> '120cedfc144b09480d3a6a2453e2f2b6' THEN RAISE EXCEPTION 'next lease and due day: app.j32_full_bill_plan was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;

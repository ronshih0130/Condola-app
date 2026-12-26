-- Two corrections in both planners, the one of all leases (preview) and the one of a single lease (issuing).
-- 1. MGT-169 item 9: a lease that ended before the month, without a recorded or announced move-out day, gets no bill once the next lease
--    of the same room, unit or the unit around it has started by the month's last day. The next lease is active, signed by everybody,
--    or over by now after days of its own. A draft, one that waits for signatures, a cancelled one and one that was left on its first day
--    (made by mistake) change nothing. The month in which the lease ends is billed as before, and a bill that is already made stays.
--    The row names registered electricity that is on no bill; it goes to 退租結算 once the move-out day is recorded.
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
  amended := replace(amended, $old$         effective_end, true, no_departure FROM occupancy WHERE late
$old$, $new$         effective_end, true, no_departure FROM occupancy WHERE late
  UNION ALL
  -- The next lease has started: this one gets no bill any more, so its row names the electricity that is on none.
  SELECT org_id, id, currency, unit_id, target_room_id, target_unit_id, start_date,
         NULL, true, false FROM monthly_resolution WHERE NOT generated AND reason IN ('next_lease_room', 'next_lease_unit')
$new$);
  amended := replace(amended, $old$           'reasonCode', CASE WHEN g.deducted THEN 'deducted_from_deposit' WHEN g.no_departure THEN 'move_out_unconfirmed'
$old$, $new$           'reasonCode', CASE WHEN g.deducted THEN 'deducted_from_deposit' WHEN g.no_departure THEN 'move_out_unconfirmed'
                              -- No move-out day yet (the next lease has started): what 退租結算 wouldn't list once there is one.
                              WHEN g.effective_end IS NULL AND NOT (g.current_registration AND btrim(g.currency) = btrim(g.lease_currency)) THEN 'electricity_changed'
$new$);
  amended := replace(amended, $old$  WHERE g.late AND CASE WHEN g.no_departure THEN$old$, $new$  WHERE g.late AND (g.effective_end IS NOT NULL OR g.amount_minor > 0) AND CASE WHEN g.no_departure THEN$new$);
  amended := replace(amended, $old$         l.first_bill, l.move_out, NULL, '[]'::jsonb, NULL, NULL, l.past_end, l.payer, l.move_in, l.environment
  FROM monthly_resolution l WHERE NOT l.generated AND l.reason IS NOT NULL
$old$, $new$         l.first_bill, l.move_out, NULL, coalesce(e.parts, '[]'::jsonb), NULL, NULL, l.past_end, l.payer, l.move_in, l.environment
  FROM monthly_resolution l LEFT JOIN late_parts e ON e.org_id = l.org_id AND e.lease_id = l.id
  WHERE NOT l.generated AND l.reason IS NOT NULL
$new$);
  IF md5(amended) <> 'e76ed7e044de47242bdf068869b5869d' THEN RAISE EXCEPTION 'next lease and due day: app.j32_full_bill_plans was not changed as reviewed'; END IF;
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
  amended := replace(amended, $old$  IF p_today > v_due THEN v_due := p_today + 7; END IF;
  IF v_reason IS NOT NULL THEN
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', v_reason, l.currency, v_start, v_pend,
      v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, NULL, '[]'::jsonb, NULL$old$, $new$  IF p_today > v_due THEN v_due := p_today + 7; END IF;
  IF v_reason IN ('next_lease_room', 'next_lease_unit') THEN
    -- The next lease has started: this one gets no bill any more, so its row names the electricity that is on none.
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', 'electricity', 'state', CASE WHEN x.deducted THEN 'deducted_from_deposit' ELSE 'pending_confirmation' END, 'amountMinor', NULL,
        'sourceId', x.id, 'periodStart', x.period_start, 'periodEnd', x.period_end,
        'reasonCode', CASE WHEN x.deducted THEN 'deducted_from_deposit' WHEN x.offered THEN 'electricity_after_lease_end' ELSE 'electricity_changed' END, 'calculation', NULL) ORDER BY x.period_start, x.id), '[]'::jsonb)
      INTO v_parts
      FROM (SELECT g.id, g.period_start, g.period_end, app.j32_registration_unbilled(g) AS unbilled, app.j32_allocation_deducted(g.org_id, g.allocation_line_id) AS deducted,
                   app.j32_registration_current(g) AND pg_catalog.btrim(g.currency) = pg_catalog.btrim(l.currency) AS offered  -- by 退租結算, once there is a move-out day
              FROM app.j32_electricity_registrations g WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month AND g.amount_minor > 0) x
     WHERE x.unbilled OR x.deducted;
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', v_reason, l.currency, v_start, v_pend,
      v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, NULL, v_parts, NULL$new$);
  IF md5(amended) <> '2856c83f1437b51ea55527842d0f8d54' THEN RAISE EXCEPTION 'next lease and due day: app.j32_full_bill_plan was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;

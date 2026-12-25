-- MGT-208 undo: registrations have the days of the whole bill again. Run as migration owner, after the app version that splits by days is
-- gone. Bills, settlements and registrations stay. A registration with a tenant's own days that isn't on a bill yet is then no longer
-- current: its electricity shows as changed until the month is corrected and registered again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4b3507c92fc5bded2d9fd34aa3d8e54d' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  'byDays',g.calculation ? 'days','unsignedNext',app.j32_even_unsigned_next(g),
  'state',CASE WHEN p_draft IS NOT NULL THEN
$old$, $new$  'state',CASE WHEN p_draft IS NOT NULL THEN
$new$);
  amended := replace(amended, $old$FROM app.j32_changed_days(g) c WHERE CASE WHEN g.calculation ? 'days' THEN c.lease_id=g.lease_id ELSE c.with_others END)$old$, $new$FROM app.j32_changed_days(g) c WHERE c.with_others)$new$);
  IF md5(amended) <> '59e7654221b4aedabe687ea5c754b72b' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DROP FUNCTION app.j32_even_unsigned_next(app.j32_electricity_registrations);

DO $undo$
DECLARE fn regprocedure := 'app.j32_other_share_settled(app.j32_electricity_registrations)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f0e53d4f0031ca27428dbe0290a59a19' THEN RAISE EXCEPTION 'even split by days: app.j32_other_share_settled differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$part.lease_id<>own.lease_id
   AND (NOT g.calculation ? 'days' OR EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE c.lease_id=part.lease_id))
$old$, $new$part.lease_id<>own.lease_id
$new$);
  IF md5(amended) <> 'c29977b3c8cd2e022a047f659aeb092d' THEN RAISE EXCEPTION 'even split by days: app.j32_other_share_settled was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.j32_postlease_offerable(app.j32_electricity_registrations,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '5345a9896b27597e199804f60a80cc64' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_offerable differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$THEN g.period_end<=p_end
   AND NOT (g.calculation ? 'days' AND EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE c.lease_id=g.lease_id))
$old$, $new$THEN g.period_end<=p_end
$new$);
  IF md5(amended) <> '64d7e7e2a45cf50fde3c86d6a1474407' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_offerable was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '8245a425ec8d2fe403557c5e0928102e' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_issue differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$posted_description = v_text$old$, $new$posted_description = '電費'$new$);
  amended := replace(amended, $old$v_currency, v_today, v_text, 'utility_allocation_lines'$old$, $new$v_currency, v_today, '電費', 'utility_allocation_lines'$new$);
  amended := replace(amended, $old$v_line_no, 'utility', v_text, 1,$old$, $new$v_line_no, 'utility', '電費', 1,$new$);
  amended := replace(amended, $old$      v_etx := pg_catalog.gen_random_uuid();
      -- MGT-208-AC4: a tenant who pays for fewer days than the bill has reads their own days. src/server/utility-post.ts has the same text.
      v_text := CASE WHEN v_part -> 'calculation' ? 'days' AND (SELECT r.period_end - r.period_start + 1 FROM public.utility_allocation_runs r
          WHERE r.org_id = p_org AND r.id = (v_part -> 'calculation' ->> 'runId')::uuid) > (v_part -> 'calculation' ->> 'days')::integer
        THEN '電費（平均分攤，' || pg_catalog.to_char((v_part ->> 'periodStart')::date, 'FMMM/FMDD') || ' 至 '
          || pg_catalog.to_char((v_part ->> 'periodEnd')::date, 'FMMM/FMDD') || '，共 ' || (v_part -> 'calculation' ->> 'days') || ' 天）'
        ELSE '電費' END;
$old$, $new$      v_etx := pg_catalog.gen_random_uuid();
$new$);
  amended := replace(amended, $old$  v_text text; v_hold_unit uuid; v_actor uuid;$old$, $new$  v_hold_unit uuid; v_actor uuid;$new$);
  IF md5(amended) <> '82c75e14116e3fbe6ead5c1806f511a2' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_issue was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e9a2c18a84018f9082224fea6db3e82b' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plan differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$      CONTINUE;
    END IF;
    -- MGT-208-AC9: a share that 更正 would change waits for it.
    v_share := app.j32_electricity_on_bill(e.org_id, e.id);
    IF v_share <> 'electricity_as_registered' THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'pending_confirmation', 'amountMinor', NULL, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', v_share, 'calculation', pg_catalog.jsonb_build_object('runId', e.run_id));
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'ready', 'amountMinor', e.amount_minor::text, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', v_share,$old$, $new$    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'ready', 'amountMinor', e.amount_minor::text, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', NULL,$new$);
  amended := replace(amended, $old$  v_past_end boolean; v_late boolean := false; v_share text;
$old$, $new$  v_past_end boolean; v_late boolean := false;
$new$);
  amended := replace(amended, $old$  -- A share kept off since an earlier month doesn't hide that the last one isn't registered yet.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'electricity'
      AND NOT (p ->> 'state' = 'pending_confirmation' AND p ->> 'reasonCode' <> 'electricity_changed'
        AND (p ->> 'periodEnd')::date < (p_month - interval '1 month')::date)) THEN
$old$, $new$  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'electricity') THEN
$new$);
  IF md5(amended) <> '0fda9fdd17f2b89674527626883f2fb8' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plan was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '27d814769bd08c1a1efd702df88a5b52' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plans differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$AND g.own_start = g.period_start AND g.own_end = g.period_end
$old$, $new$AND g.run_start = g.period_start AND g.run_end = g.period_end
$new$);
  amended := replace(amended, $old$         ru.period_start AS run_start, ru.period_end AS run_end,
         coalesce((al.explanation->>'from')::date, ru.period_start) AS own_start,
         coalesce((al.explanation->>'to')::date, ru.period_end) AS own_end, $old$, $new$         ru.period_start AS run_start, ru.period_end AS run_end, $new$);
  amended := replace(amended, $old$jsonb_build_object('allocationLineId', g.allocation_line_id, 'runId', g.run_id)
                               WHEN g.sound THEN jsonb_build_object('runId', g.run_id) END)
$old$, $new$jsonb_build_object('allocationLineId', g.allocation_line_id, 'runId', g.run_id) END)
$new$);
  amended := replace(amended, $old$WHEN NOT g.sound THEN 'electricity_changed' ELSE g.share END,$old$, $new$WHEN NOT g.billable THEN 'electricity_changed' END,$new$);
  amended := replace(amended, $old$         m.utility, m.unit_id AS meter_unit, al.room_id AS allocation_room, CASE WHEN u.id IS NOT NULL$old$, $new$         m.utility, CASE WHEN u.id IS NOT NULL$new$);
  amended := replace(amended, $old$), month_shares AS MATERIALIZED (
  SELECT f.*, NOT f.deducted AND f.current_registration AND btrim(f.currency) = btrim(f.lease_currency) AS sound
  FROM registration_facts f WHERE NOT f.late AND f.unbilled
), counted_days AS MATERIALIZED (
  -- What each run counted. 平均分攤 from before the days counted and a run without stored days have nothing to compare, as in app.j32_electricity_on_bill.
  SELECT c.*, al.lease_id, al.days_occupied AS days, bool_and(al.days_occupied IS NOT NULL) OVER (PARTITION BY c.run_id, c.room_id) AS complete
  FROM (SELECT DISTINCT g.run_id, g.allocation_room AS room_id, g.meter_unit AS unit_id, g.run_start, g.run_end FROM month_shares g
        WHERE g.sound AND (g.calculation ? 'days' OR NOT coalesce(g.calculation->>'shared' = 'true', g.calculation->>'method' = 'even', false))) c
  JOIN public.utility_allocation_lines al ON al.org_id = p_org AND al.run_id = c.run_id AND al.room_id IS NOT DISTINCT FROM c.room_id
  WHERE al.bearer = 'tenant' AND al.lease_id IS NOT NULL
), counted_spaces AS MATERIALIZED (
  SELECT DISTINCT c.run_id, c.room_id, c.unit_id, c.run_start, c.run_end FROM counted_days c WHERE c.complete
), stays AS MATERIALIZED (
  -- The days of all these spaces are read once. Outside a run's own period nothing of them counts, so one call covers every period.
  SELECT s.unit_id, s.room_id, s.lease_id, s.first_day, s.last_day
  FROM (SELECT array_agg(DISTINCT c.unit_id) AS units, min(c.run_start) AS from_day, max(c.run_end) AS to_day FROM counted_spaces c HAVING count(*) > 0) a
  CROSS JOIN LATERAL app.electricity_stays(p_org, a.units, a.from_day, a.to_day) s
  -- Counted, not EXISTS: PostgreSQL would read the whole table for that.
  WHERE (SELECT count(*) FROM public.lease_parties p WHERE p.org_id = p_org AND p.lease_id = s.lease_id AND p.role = 'primary') > 0
), changed_runs AS MATERIALIZED (
  -- The rule of app.j32_changed_days for all runs at once: a lease has other days than the run counted. app.j32_electricity_on_bill decides.
  SELECT DISTINCT d.run_id FROM (
    SELECT c.run_id, c.room_id, c.lease_id, c.days AS counted, NULL::integer AS today FROM counted_days c WHERE c.complete
    UNION ALL
    SELECT c.run_id, c.room_id, s.lease_id, NULL, least(s.last_day, c.run_end) - greatest(s.first_day, c.run_start) + 1
    FROM counted_spaces c JOIN stays s ON s.unit_id = c.unit_id AND s.room_id IS NOT DISTINCT FROM c.room_id
    WHERE least(s.last_day, c.run_end) >= greatest(s.first_day, c.run_start)
  ) d GROUP BY d.run_id, d.room_id, d.lease_id HAVING max(d.counted) IS DISTINCT FROM max(d.today)
), monthly_registrations AS MATERIALIZED (
$old$, $new$), monthly_registrations AS (
$new$);
  amended := replace(amended, $old$  -- A share kept off since an earlier month doesn't hide that the last one isn't registered yet.
  WHERE NOT EXISTS (SELECT 1 FROM monthly_registrations g WHERE g.org_id = l.org_id AND g.lease_id = l.id
    AND NOT (g.sound AND NOT g.billable AND g.period_end < (p_month - interval '1 month')::date))
$old$, $new$  WHERE NOT EXISTS (SELECT 1 FROM monthly_registrations g WHERE g.org_id = l.org_id AND g.lease_id = l.id)
$new$);
  amended := replace(amended, $old$  -- MGT-208-AC9: a share that 更正 would change waits for it. MATERIALIZED: asked once for each registration, and only where a day changed.
  SELECT s.*, s.sound AND coalesce(s.share = 'electricity_as_registered', true) AS billable
  FROM (SELECT g.*, CASE WHEN g.sound AND g.run_id IN (SELECT c.run_id FROM changed_runs c) THEN app.j32_electricity_on_bill(g.org_id, g.id) END AS share
        FROM month_shares g) s
$old$, $new$  SELECT g.*, NOT g.deducted AND g.current_registration AND btrim(g.currency) = btrim(g.lease_currency) AS billable
  FROM registration_facts g WHERE NOT g.late AND g.unbilled
$new$);
  IF md5(amended) <> 'a297823b8b25b1a0827a017f5de4297e' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plans was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DROP FUNCTION app.j32_electricity_on_bill(uuid,uuid);

DO $check$
BEGIN
  IF md5((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'app.j32_registration_current(app.j32_electricity_registrations)'::regprocedure)) <> '2a9504e9b9cf0dcb38b48ac9e363793f' THEN
    RAISE EXCEPTION 'even split by days: app.j32_registration_current differs from the reviewed text';
  END IF;
END $check$;
CREATE OR REPLACE FUNCTION app.j32_registration_current(g app.j32_electricity_registrations) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.utility_allocation_runs ru
  JOIN public.utility_allocation_lines al ON al.org_id=ru.org_id AND al.run_id=ru.id
  JOIN public.meters m ON m.org_id=ru.org_id AND m.id=ru.meter_id
  JOIN public.units u ON u.org_id=m.org_id AND u.id=m.unit_id
  LEFT JOIN public.rooms r ON r.org_id=al.org_id AND r.id=al.room_id
  WHERE ru.org_id=g.org_id AND ru.id=g.run_id AND al.id=g.allocation_line_id
   AND ru.status IN ('approved','posted') AND al.lease_id=g.lease_id AND al.bearer='tenant'
   AND m.utility='electricity' AND coalesce(r.electricity_method,u.electricity_method) IN ('submeter','by_reading','even')
   AND al.amount_minor=g.amount_minor AND ru.period_start=g.period_start AND ru.period_end=g.period_end
   AND btrim(ru.currency)=btrim(g.currency)
   AND al.posted_invoice_id IS NULL AND al.posted_invoice_line_id IS NULL
   AND al.posted_ledger_transaction_id IS NULL AND al.posted_amount_minor IS NULL
 )
$$;
REVOKE ALL ON FUNCTION app.j32_registration_current(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

DO $undo$
DECLARE fn regprocedure := 'app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f7545de434a50d8f57e8acb3f30d129b' THEN RAISE EXCEPTION 'even split by days: app.j32_electricity_sync differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$VALUES (p_org, l.lease_id, p_run, l.id, l.own_from, l.own_to, l.amount_minor$old$, $new$VALUES (p_org, l.lease_id, p_run, l.id, v_run.period_start, v_run.period_end, l.amount_minor$new$);
  amended := replace(amended, $old$    IF l.own_days THEN v_calc := v_calc || pg_catalog.jsonb_build_object('days', l.own_to - l.own_from + 1); END IF;
    INSERT INTO app.j32_electricity_registrations($old$, $new$    INSERT INTO app.j32_electricity_registrations($new$);
  amended := replace(amended, $old$AND g.amount_minor = l.amount_minor AND g.period_start = l.own_from
       AND g.period_end = l.own_to AND g.calculation ? 'days' = l.own_days AND pg_catalog.btrim$old$, $new$AND g.amount_minor = l.amount_minor AND g.period_start = v_run.period_start
       AND g.period_end = v_run.period_end AND pg_catalog.btrim$new$);
  amended := replace(amended, $old$    SELECT al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer, al.allocated_usage, al.posted_amount_minor,
           -- MGT-208: a part of 平均分攤 is registered with the tenant's own days. Any other line has the days of the run.
           coalesce(al.explanation ? 'from', false) AS own_days, coalesce((al.explanation ->> 'from')::date, r.period_start) AS own_from,
           coalesce((al.explanation ->> 'to')::date, r.period_end) AS own_to,
$old$, $new$    SELECT al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer, al.allocated_usage, al.posted_amount_minor,
$new$);
  IF md5(amended) <> '7ef67290c2d9c9afe1cb578a4b703cf5' THEN RAISE EXCEPTION 'even split by days: app.j32_electricity_sync was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

COMMIT;

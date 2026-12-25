-- MGT-208: 平均分攤 is split by the days each tenant lived there. A tenant's part is registered for the next bill or for 退租結算 with
-- their own days: period_start and period_end are those days and calculation has 'days'. A registration without 'days' covers the whole
-- period of the bill, as every registration made before. The app writes the days into the allocation line's explanation (from, to).
-- Signatures, rights, tables and stored rows stay. The existing functions are changed from their reviewed text, and nothing changes if
-- one of them differs. Undo: scripts/rollback/20261231235855_even_split_by_days.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Registers a tenant's own days.
DO $patch$
DECLARE fn regprocedure := 'app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '7ef67290c2d9c9afe1cb578a4b703cf5' THEN RAISE EXCEPTION 'even split by days: app.j32_electricity_sync differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$    SELECT al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer, al.allocated_usage, al.posted_amount_minor,
$old$, $new$    SELECT al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer, al.allocated_usage, al.posted_amount_minor,
           -- MGT-208: a part of 平均分攤 is registered with the tenant's own days. Any other line has the days of the run.
           coalesce(al.explanation ? 'from', false) AS own_days, coalesce((al.explanation ->> 'from')::date, r.period_start) AS own_from,
           coalesce((al.explanation ->> 'to')::date, r.period_end) AS own_to,
$new$);
  amended := replace(amended, $old$AND g.amount_minor = l.amount_minor AND g.period_start = v_run.period_start
       AND g.period_end = v_run.period_end AND pg_catalog.btrim$old$, $new$AND g.amount_minor = l.amount_minor AND g.period_start = l.own_from
       AND g.period_end = l.own_to AND g.calculation ? 'days' = l.own_days AND pg_catalog.btrim$new$);
  amended := replace(amended, $old$    INSERT INTO app.j32_electricity_registrations($old$, $new$    IF l.own_days THEN v_calc := v_calc || pg_catalog.jsonb_build_object('days', l.own_to - l.own_from + 1); END IF;
    INSERT INTO app.j32_electricity_registrations($new$);
  amended := replace(amended, $old$VALUES (p_org, l.lease_id, p_run, l.id, v_run.period_start, v_run.period_end, l.amount_minor$old$, $new$VALUES (p_org, l.lease_id, p_run, l.id, l.own_from, l.own_to, l.amount_minor$new$);
  IF md5(amended) <> 'f7545de434a50d8f57e8acb3f30d129b' THEN RAISE EXCEPTION 'even split by days: app.j32_electricity_sync was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- A registration is current when it has the days of its allocation line.
DO $check$
BEGIN
  IF md5((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'app.j32_registration_current(app.j32_electricity_registrations)'::regprocedure)) <> '732b3882b8cc4bef3f5c58c54738e13f' THEN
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
   AND al.amount_minor=g.amount_minor
   AND coalesce((al.explanation->>'from')::date,ru.period_start)=g.period_start
   AND coalesce((al.explanation->>'to')::date,ru.period_end)=g.period_end
   AND btrim(ru.currency)=btrim(g.currency)
   AND al.posted_invoice_id IS NULL AND al.posted_invoice_line_id IS NULL
   AND al.posted_ledger_transaction_id IS NULL AND al.posted_amount_minor IS NULL
 )
$$;
REVOKE ALL ON FUNCTION app.j32_registration_current(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

-- The same comparison in the planner of all leases.
DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a297823b8b25b1a0827a017f5de4297e' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plans differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$         ru.period_start AS run_start, ru.period_end AS run_end, $old$, $new$         ru.period_start AS run_start, ru.period_end AS run_end,
         coalesce((al.explanation->>'from')::date, ru.period_start) AS own_start,
         coalesce((al.explanation->>'to')::date, ru.period_end) AS own_end, $new$);
  amended := replace(amended, $old$AND g.run_start = g.period_start AND g.run_end = g.period_end
$old$, $new$AND g.own_start = g.period_start AND g.own_end = g.period_end
$new$);
  IF md5(amended) <> '32d77e712c5ce27b9e7f612fae0d87b7' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plans was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- The bill's line names the tenant's own days.
DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '82c75e14116e3fbe6ead5c1806f511a2' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_issue differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  v_hold_unit uuid; v_actor uuid;$old$, $new$  v_text text; v_hold_unit uuid; v_actor uuid;$new$);
  amended := replace(amended, $old$      v_etx := pg_catalog.gen_random_uuid();
$old$, $new$      v_etx := pg_catalog.gen_random_uuid();
      -- MGT-208-AC4: a tenant who pays for fewer days than the bill has reads their own days. src/server/utility-post.ts has the same text.
      v_text := CASE WHEN v_part -> 'calculation' ? 'days' AND (SELECT r.period_end - r.period_start + 1 FROM public.utility_allocation_runs r
          WHERE r.org_id = p_org AND r.id = (v_part -> 'calculation' ->> 'runId')::uuid) > (v_part -> 'calculation' ->> 'days')::integer
        THEN '電費（平均分攤，' || pg_catalog.to_char((v_part ->> 'periodStart')::date, 'FMMM/FMDD') || ' 至 '
          || pg_catalog.to_char((v_part ->> 'periodEnd')::date, 'FMMM/FMDD') || '，共 ' || (v_part -> 'calculation' ->> 'days') || ' 天）'
        ELSE '電費' END;
$new$);
  amended := replace(amended, $old$v_line_no, 'utility', '電費', 1,$old$, $new$v_line_no, 'utility', v_text, 1,$new$);
  amended := replace(amended, $old$v_currency, v_today, '電費', 'utility_allocation_lines'$old$, $new$v_currency, v_today, v_text, 'utility_allocation_lines'$new$);
  amended := replace(amended, $old$posted_description = '電費'$old$, $new$posted_description = v_text$new$);
  IF md5(amended) <> '8245a425ec8d2fe403557c5e0928102e' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_issue was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- A share worked out from the tenant's own days is taken with one press only while 更正 would give the same days. Sending asks it again.
DO $patch$
DECLARE fn regprocedure := 'app.j32_postlease_offerable(app.j32_electricity_registrations,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '64d7e7e2a45cf50fde3c86d6a1474407' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_offerable differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$THEN g.period_end<=p_end
$old$, $new$THEN g.period_end<=p_end
   AND NOT (g.calculation ? 'days' AND EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE c.lease_id=g.lease_id))
$new$);
  IF md5(amended) <> '5345a9896b27597e199804f60a80cc64' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_offerable was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- 更正 changes a part of 平均分攤 only if that tenant's own days changed, so only then a billed or deducted one stands in its way.
DO $patch$
DECLARE fn regprocedure := 'app.j32_other_share_settled(app.j32_electricity_registrations)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c29977b3c8cd2e022a047f659aeb092d' THEN RAISE EXCEPTION 'even split by days: app.j32_other_share_settled differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$part.lease_id<>own.lease_id
$old$, $new$part.lease_id<>own.lease_id
   AND (NOT g.calculation ? 'days' OR EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE c.lease_id=part.lease_id))
$new$);
  IF md5(amended) <> 'f0e53d4f0031ca27428dbe0290a59a19' THEN RAISE EXCEPTION 'even split by days: app.j32_other_share_settled was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- The next lease of the same space that not everybody has signed yet, and its days in the period of the bill: until it is signed and the
-- registration corrected, the owner bears them. Only for a part that was worked out from the tenant's own days.
CREATE FUNCTION app.j32_even_unsigned_next(g app.j32_electricity_registrations) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('start',next.start_date,'end',least(next.end_date,ru.period_end),'space',coalesce(rm.label,un.label))
 FROM public.utility_allocation_runs ru JOIN public.leases old ON old.org_id=ru.org_id AND old.id=g.lease_id
 JOIN public.leases next ON next.org_id=old.org_id AND next.unit_id=old.unit_id AND next.id<>old.id
  AND (next.target_room_id=old.target_room_id OR next.target_unit_id IS NOT NULL OR old.target_unit_id IS NOT NULL)
 JOIN public.units un ON un.org_id=old.org_id AND un.id=old.unit_id
 LEFT JOIN public.rooms rm ON rm.org_id=old.org_id AND rm.id=old.target_room_id
 WHERE ru.org_id=g.org_id AND ru.id=g.run_id AND g.calculation ? 'days' AND next.status='pending_signature'
  AND next.start_date>g.period_end AND next.start_date<=ru.period_end
 ORDER BY next.start_date,next.id LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.j32_even_unsigned_next(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

-- 退租結算 says whether 更正 can divide the period by days, and who hasn't signed yet.
DO $patch$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '59e7654221b4aedabe687ea5c754b72b' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$FROM app.j32_changed_days(g) c WHERE c.with_others)$old$, $new$FROM app.j32_changed_days(g) c WHERE CASE WHEN g.calculation ? 'days' THEN c.lease_id=g.lease_id ELSE c.with_others END)$new$);
  amended := replace(amended, $old$  'state',CASE WHEN p_draft IS NOT NULL THEN
$old$, $new$  'byDays',g.calculation ? 'days','unsignedNext',app.j32_even_unsigned_next(g),
  'state',CASE WHEN p_draft IS NOT NULL THEN
$new$);
  IF md5(amended) <> '4b3507c92fc5bded2d9fd34aa3d8e54d' THEN RAISE EXCEPTION 'even split by days: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;

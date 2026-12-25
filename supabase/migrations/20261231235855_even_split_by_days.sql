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

-- MGT-208-AC9: whether a registered share may go on the tenant's bill. NULL: yes, nothing changed. Otherwise a reason: 'electricity_correct_first'
-- (off the bill: 更正 would give another share and is still possible), 'electricity_as_registered' (on the bill, although 更正 would give another
-- share: another tenant's part that would change is on a bill or taken from a deposit, so 更正 is refused), 'electricity_held_billed' and
-- 'electricity_held_deducted' (off the bill for the same cause, because the tenants together would pay too much; billed wins, nothing undoes it).
-- Both planners ask here. app.j32_changed_days decides whether anything changed; the shares are compared as own days of all days.
CREATE FUNCTION app.j32_electricity_on_bill(p_org uuid,p_registration uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.j32_electricity_registrations; own record; even boolean; answer text;
BEGIN
 SELECT * INTO g FROM app.j32_electricity_registrations x WHERE x.org_id=p_org AND x.id=p_registration;
 even := coalesce(g.calculation->>'shared'='true',g.calculation->>'method'='even',false);
 -- 平均分攤 from before the days counted: 更正 leaves it as it is.
 IF g.id IS NULL OR even AND NOT g.calculation ? 'days' THEN RETURN NULL; END IF;
 SELECT al.run_id,al.room_id,m.unit_id,ru.period_start,ru.period_end INTO own FROM public.utility_allocation_lines al
  JOIN public.utility_allocation_runs ru ON ru.org_id=al.org_id AND ru.id=al.run_id JOIN public.meters m ON m.org_id=ru.org_id AND m.id=ru.meter_id
  WHERE al.org_id=p_org AND al.id=g.allocation_line_id;
 -- Without stored days there is nothing to compare.
 IF own.run_id IS NULL OR EXISTS (SELECT 1 FROM public.utility_allocation_lines part WHERE part.org_id=p_org AND part.run_id=own.run_id
   AND part.room_id IS NOT DISTINCT FROM own.room_id AND part.bearer='tenant' AND part.lease_id IS NOT NULL AND part.days_occupied IS NULL) THEN RETURN NULL; END IF;
 IF NOT EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE CASE WHEN even THEN c.lease_id=g.lease_id ELSE c.with_others END) THEN RETURN NULL; END IF;
 WITH part AS (
  SELECT al.id,al.lease_id,al.amount_minor,al.days_occupied AS days,
   (SELECT sum(il.amount_minor) FROM public.invoice_lines il JOIN public.invoices i ON i.org_id=il.org_id AND i.id=il.invoice_id
     WHERE il.org_id=p_org AND il.allocation_line_id=al.id AND i.status IN ('draft','open','partially_paid','paid','written_off')) AS on_bill,
   EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=p_org AND il.allocation_line_id=al.id) AS billed,
   app.j32_allocation_deducted(p_org,al.id) AS deducted,
   (SELECT sum(x.amount_minor) FROM app.j32_electricity_registrations r JOIN app.deposit_settlement_lines x ON x.org_id=r.org_id
      AND x.source_electricity_registration_id=r.id AND x.removed_at IS NULL JOIN app.deposit_settlement_records h ON h.org_id=x.org_id
      AND h.id=x.settlement_id AND h.sent_version=x.version_no AND h.status='confirmed'
     WHERE r.org_id=p_org AND r.lease_id=al.lease_id AND app.j32_same_electricity_period(r,al.id)) AS from_deposit
  FROM public.utility_allocation_lines al WHERE al.org_id=p_org AND al.run_id=own.run_id AND al.room_id IS NOT DISTINCT FROM own.room_id
   AND al.bearer='tenant' AND al.lease_id IS NOT NULL
 ), today AS (
  SELECT s.lease_id,least(s.last_day,own.period_end)-greatest(s.first_day,own.period_start)+1 AS days
  FROM app.electricity_stays(p_org,ARRAY[own.unit_id],own.period_start,own.period_end) s
  WHERE s.room_id IS NOT DISTINCT FROM own.room_id AND least(s.last_day,own.period_end)>=greatest(s.first_day,own.period_start)
   AND EXISTS (SELECT 1 FROM public.lease_parties p WHERE p.lease_id=s.lease_id AND p.role='primary')
 ), days AS (
  -- 平均分攤 divides by the days of the bill, a meter of its own by the days lived in the space.
  SELECT p.*,coalesce(p.days,0)::numeric AS was,coalesce(t.days,0)::numeric AS now,
   CASE WHEN even THEN own.period_end-own.period_start+1 ELSE sum(p.days) OVER () END AS was_all,
   CASE WHEN even THEN own.period_end-own.period_start+1 ELSE greatest(sum(t.days) OVER (),1) END AS now_all
  FROM part p FULL JOIN today t ON t.lease_id=p.lease_id
 ), share AS (
  SELECT d.*,sign(d.now*d.was_all-d.was*d.now_all) AS moved,d.id=g.allocation_line_id AS mine,d.billed OR d.deducted AS settled FROM days d WHERE d.id IS NOT NULL
 ), judged AS (
  SELECT max(s.moved) FILTER (WHERE s.mine) AS moved,
   coalesce(bool_or(s.settled AND s.moved<>0) FILTER (WHERE NOT s.mine),false) AS refused,
   coalesce(bool_or(s.billed AND s.moved<>0) FILTER (WHERE NOT s.mine),false) AS other_billed,
   sum(s.amount_minor) AS registered,
   -- What tenants pay with this share: what is really on a bill or taken from a deposit, and what still waits as it is registered. It may be
   -- one dollar more than the tenants' registered shares, as the rounding of a meter of its own allows.
   sum(CASE WHEN s.mine OR NOT s.settled THEN s.amount_minor ELSE coalesce(s.on_bill,0)+coalesce(s.from_deposit,0) END) AS charged
  FROM share s
 )
 SELECT CASE WHEN j.moved=0 THEN NULL WHEN NOT j.refused THEN 'electricity_correct_first'
  WHEN j.moved>0 AND j.charged<=j.registered+100 THEN 'electricity_as_registered'
  WHEN j.other_billed THEN 'electricity_held_billed' ELSE 'electricity_held_deducted' END INTO answer FROM judged j;
 RETURN answer;
END $$;
REVOKE ALL ON FUNCTION app.j32_electricity_on_bill(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The planner of all leases: the same comparison of days, and what may go on the bill.
DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a297823b8b25b1a0827a017f5de4297e' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plans differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  SELECT g.*, NOT g.deducted AND g.current_registration AND btrim(g.currency) = btrim(g.lease_currency) AS billable
  FROM registration_facts g WHERE NOT g.late AND g.unbilled
$old$, $new$  -- MGT-208-AC9: a share that 更正 would change waits for it. MATERIALIZED: asked once for each registration, and only where a day changed.
  SELECT s.*, s.sound AND coalesce(s.share = 'electricity_as_registered', true) AS billable
  FROM (SELECT g.*, CASE WHEN g.sound AND g.run_id IN (SELECT c.run_id FROM changed_runs c) THEN app.j32_electricity_on_bill(g.org_id, g.id) END AS share
        FROM month_shares g) s
$new$);
  amended := replace(amended, $old$  WHERE NOT EXISTS (SELECT 1 FROM monthly_registrations g WHERE g.org_id = l.org_id AND g.lease_id = l.id)
$old$, $new$  -- A share kept off since an earlier month doesn't hide that the last one isn't registered yet.
  WHERE NOT EXISTS (SELECT 1 FROM monthly_registrations g WHERE g.org_id = l.org_id AND g.lease_id = l.id
    AND NOT (g.sound AND NOT g.billable AND g.period_end < (p_month - interval '1 month')::date))
$new$);
  amended := replace(amended, $old$), monthly_registrations AS (
$old$, $new$), month_shares AS MATERIALIZED (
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
$new$);
  amended := replace(amended, $old$         m.utility, CASE WHEN u.id IS NOT NULL$old$, $new$         m.utility, m.unit_id AS meter_unit, al.room_id AS allocation_room, CASE WHEN u.id IS NOT NULL$new$);
  amended := replace(amended, $old$WHEN NOT g.billable THEN 'electricity_changed' END,$old$, $new$WHEN NOT g.sound THEN 'electricity_changed' ELSE g.share END,$new$);
  amended := replace(amended, $old$jsonb_build_object('allocationLineId', g.allocation_line_id, 'runId', g.run_id) END)
$old$, $new$jsonb_build_object('allocationLineId', g.allocation_line_id, 'runId', g.run_id)
                               WHEN g.sound THEN jsonb_build_object('runId', g.run_id) END)
$new$);
  amended := replace(amended, $old$         ru.period_start AS run_start, ru.period_end AS run_end, $old$, $new$         ru.period_start AS run_start, ru.period_end AS run_end,
         coalesce((al.explanation->>'from')::date, ru.period_start) AS own_start,
         coalesce((al.explanation->>'to')::date, ru.period_end) AS own_end, $new$);
  amended := replace(amended, $old$AND g.run_start = g.period_start AND g.run_end = g.period_end
$old$, $new$AND g.own_start = g.period_start AND g.own_end = g.period_end
$new$);
  IF md5(amended) <> '27d814769bd08c1a1efd702df88a5b52' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plans was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- The planner of one lease, which issuing asks.
DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '0fda9fdd17f2b89674527626883f2fb8' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plan differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'electricity') THEN
$old$, $new$  -- A share kept off since an earlier month doesn't hide that the last one isn't registered yet.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'electricity'
      AND NOT (p ->> 'state' = 'pending_confirmation' AND p ->> 'reasonCode' <> 'electricity_changed'
        AND (p ->> 'periodEnd')::date < (p_month - interval '1 month')::date)) THEN
$new$);
  amended := replace(amended, $old$  v_past_end boolean; v_late boolean := false;
$old$, $new$  v_past_end boolean; v_late boolean := false; v_share text;
$new$);
  amended := replace(amended, $old$    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'ready', 'amountMinor', e.amount_minor::text, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', NULL,$old$, $new$      CONTINUE;
    END IF;
    -- MGT-208-AC9: a share that 更正 would change waits for it.
    v_share := app.j32_electricity_on_bill(e.org_id, e.id);
    IF v_share <> 'electricity_as_registered' THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'pending_confirmation', 'amountMinor', NULL, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', v_share, 'calculation', pg_catalog.jsonb_build_object('runId', e.run_id));
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'ready', 'amountMinor', e.amount_minor::text, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', v_share,$new$);
  IF md5(amended) <> 'e9a2c18a84018f9082224fea6db3e82b' THEN RAISE EXCEPTION 'even split by days: app.j32_full_bill_plan was not changed as reviewed'; END IF;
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

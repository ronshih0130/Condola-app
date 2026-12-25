-- MGT-170-AC8: a deduction settles the share of its own lease and no other. Whoever is billed or deducted first, the other tenant's share
-- of the same period stays open: on their bill, or in their 退租結算. A share that the registration worked out for its tenant is taken over
-- with its amount. When a period was put on the tenant who left as a whole and part of it isn't theirs, it stays listed and staff add the
-- tenant's part by hand. The line keeps its link to the registration, so one share is deducted once.
-- Signatures and rights stay as they are, and nothing already sent or issued changes. The existing functions are patched
-- from their reviewed text and nothing changes if one of them differs. Undo: scripts/rollback/20261231235845_settlement_electricity_by_hand.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The amount of a linked line was entered by staff, not taken from what it is linked to. Not only for electricity.
ALTER TABLE app.deposit_settlement_lines ADD COLUMN amount_by_hand boolean NOT NULL DEFAULT false;

DO $patch$
DECLARE fn regprocedure := 'app.j32_allocation_deducted(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'b389cd7c36e4c8b32bfe0d4be446220f' THEN RAISE EXCEPTION 'electricity by hand: app.j32_allocation_deducted differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$app.j32_same_electricity_period(g,p_allocation)$old$, $new$g.allocation_line_id=p_allocation$new$);
  IF md5(amended) <> 'c21ff654e028de3971e17d89cbc768de' THEN RAISE EXCEPTION 'electricity by hand: app.j32_allocation_deducted was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- The day on which the next lease of the same space starts in this period, signed or not; a draft or a cancelled one doesn't count. The condition is the one
-- that app.j32_postlease_offerable had. With p_signed only leases that 電費登記 divides a period among.
CREATE FUNCTION app.j32_next_lease_in_period(g app.j32_electricity_registrations,p_signed boolean) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT min(next.start_date) FROM public.leases old JOIN public.leases next ON next.org_id=old.org_id
  AND next.unit_id=old.unit_id AND (next.target_room_id=old.target_room_id OR next.target_unit_id IS NOT NULL OR old.target_unit_id IS NOT NULL)
  WHERE old.org_id=g.org_id AND old.id=g.lease_id AND next.id<>old.id
   AND (next.status::text IN ('active','ended','terminated') OR NOT p_signed AND next.status::text='pending_signature')
   AND next.start_date>=old.start_date AND next.start_date BETWEEN g.period_start AND g.period_end
$$;
REVOKE ALL ON FUNCTION app.j32_next_lease_in_period(app.j32_electricity_registrations,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- Whether the registration holds a share of this lease's own: it also gave one to another lease of the same space, or it worked this one out
-- from the tenant's own days (calculation has "days").
CREATE FUNCTION app.j32_own_share(g app.j32_electricity_registrations) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT g.calculation ? 'days' OR EXISTS (SELECT 1 FROM public.utility_allocation_lines own
  JOIN public.utility_allocation_lines part ON part.org_id=own.org_id AND part.run_id=own.run_id AND part.room_id IS NOT DISTINCT FROM own.room_id
  WHERE own.org_id=g.org_id AND own.id=g.allocation_line_id AND part.lease_id<>own.lease_id AND part.amount_minor>0)
$$;
REVOKE ALL ON FUNCTION app.j32_own_share(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

-- The leases whose days in this period differ between the registration and today: other days, a lease that came later, or one that has none any
-- more. Each is compared, not the sum. Lines without a lease (days that stay with the owner) don't count. The app stores the days with every
-- registration; if a line has none, nothing is compared. with_others: more than one lease lived in the space in this period. A meter's reading
-- is divided among all of them, so there any difference counts, but only then: alone, the whole reading stays with the tenant.
CREATE FUNCTION app.j32_changed_days(g app.j32_electricity_registrations) RETURNS TABLE(lease_id uuid,with_others boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH own AS (
  SELECT al.run_id,al.room_id,m.unit_id,ru.period_start,ru.period_end FROM public.utility_allocation_lines al
  JOIN public.utility_allocation_runs ru ON ru.org_id=al.org_id AND ru.id=al.run_id JOIN public.meters m ON m.org_id=ru.org_id AND m.id=ru.meter_id
  WHERE al.org_id=g.org_id AND al.id=g.allocation_line_id
 ), counted AS (
  SELECT part.lease_id,part.days_occupied AS days FROM own JOIN public.utility_allocation_lines part ON part.org_id=g.org_id
   AND part.run_id=own.run_id AND part.room_id IS NOT DISTINCT FROM own.room_id WHERE part.bearer='tenant' AND part.lease_id IS NOT NULL
 ), today AS (
  SELECT s.lease_id,least(s.last_day,own.period_end)-greatest(s.first_day,own.period_start)+1 AS days
  FROM own CROSS JOIN LATERAL app.electricity_stays(g.org_id,ARRAY[own.unit_id],own.period_start,own.period_end) s
  WHERE s.room_id IS NOT DISTINCT FROM own.room_id AND least(s.last_day,own.period_end)>=greatest(s.first_day,own.period_start)
   AND EXISTS (SELECT 1 FROM public.lease_parties p WHERE p.lease_id=s.lease_id AND p.role='primary')
 )
 SELECT d.lease_id,d.with_others FROM (SELECT coalesce(c.lease_id,t.lease_id) AS lease_id,count(*) OVER ()>1 AS with_others,
   c.lease_id IS NULL OR t.lease_id IS NULL OR c.days<>t.days AS differs FROM counted c FULL JOIN today t ON t.lease_id=c.lease_id) d
 WHERE d.differs AND NOT EXISTS (SELECT 1 FROM counted n WHERE n.days IS NULL)
$$;
REVOKE ALL ON FUNCTION app.j32_changed_days(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

-- Whether the share of another lease of the same space is already billed or deducted, so that 更正 may not change it.
CREATE FUNCTION app.j32_other_share_settled(g app.j32_electricity_registrations) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.utility_allocation_lines own
  JOIN public.utility_allocation_lines part ON part.org_id=own.org_id AND part.run_id=own.run_id AND part.room_id IS NOT DISTINCT FROM own.room_id
  WHERE own.org_id=g.org_id AND own.id=g.allocation_line_id AND part.lease_id<>own.lease_id
   AND (EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=part.org_id AND il.allocation_line_id=part.id) OR app.j32_allocation_deducted(part.org_id,part.id)))
$$;
REVOKE ALL ON FUNCTION app.j32_other_share_settled(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

-- The only place that decides between one press and by hand; adding and sending ask it again. One press takes a share of this lease's own, and
-- from a meter of its own only while the days of the space are those of the registration. A period put on the tenant as a whole is taken only if no next
-- lease starts in it. Electricity split evenly is never taken for days after the tenant left; a meter of its own counted what this tenant used.
DO $patch$
DECLARE fn regprocedure := 'app.j32_postlease_offerable(app.j32_electricity_registrations,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '36912f43fc1e39ee892ef2241e7bbc26' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_offerable differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_registrations prior WHERE prior.org_id=g.org_id AND prior.id<>g.id
  AND app.j32_same_electricity_period(prior,g.allocation_line_id) AND app.j32_electricity_deducted(prior.org_id,prior.id))
 AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=g.org_id
  AND il.allocation_line_id IS NOT NULL AND app.j32_same_electricity_period(g,il.allocation_line_id))
 AND NOT EXISTS (SELECT 1 FROM public.leases old JOIN public.leases next ON next.org_id=old.org_id
  AND next.unit_id=old.unit_id AND (next.target_room_id=old.target_room_id OR next.target_unit_id IS NOT NULL OR old.target_unit_id IS NOT NULL)
  WHERE old.org_id=g.org_id AND old.id=g.lease_id AND next.id<>old.id
   AND next.status::text IN ('active','ended','terminated','pending_signature')
   AND next.start_date>=old.start_date AND next.start_date BETWEEN g.period_start AND g.period_end)$old$, $new$ AND CASE WHEN coalesce(g.calculation->>'shared'='true',g.calculation->>'method'='even',false) THEN g.period_end<=p_end
  ELSE NOT EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE c.with_others) END
 AND (app.j32_own_share(g) OR app.j32_next_lease_in_period(g,false) IS NULL)$new$);
  IF md5(amended) <> '64d7e7e2a45cf50fde3c86d6a1474407' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_offerable was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- The batch planner behind the page has its own text: a deduction settles the share of its own lease, and what is left after a tenant moved
-- out waits for 退租結算, whether it is taken with one press or entered by hand. It reads the deductions of the leases it plans, no longer the
-- whole company's.
DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c2fbabf0a85693c4df026111eea0ee21' THEN RAISE EXCEPTION 'electricity by hand: app.j32_full_bill_plans differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  SELECT DISTINCT g.org_id, g.id, g.allocation_line_id, g.lease_id, g.period_start, g.period_end,
         old.unit_id, old.target_unit_id, old.target_room_id
$old$, $new$  SELECT DISTINCT g.org_id, g.allocation_line_id
$new$);
  amended := replace(amended, $old$ AND g.id = x.source_electricity_registration_id
  LEFT JOIN public.leases old ON old.org_id = g.org_id AND old.id = g.lease_id
$old$, $new$ AND g.id = x.source_electricity_registration_id
$new$);
  amended := replace(amended, $old$ WHERE x.org_id = p_org AND x.removed_at IS NULL AND EXISTS (SELECT 1 FROM registrations r WHERE r.org_id = x.org_id)$old$, $new$ WHERE x.org_id = p_org AND x.removed_at IS NULL AND x.lease_id = ANY (ARRAY(SELECT DISTINCT r.lease_id FROM registrations r))$new$);
  amended := replace(amended, $old$), deductions AS (
  SELECT g.org_id, g.id
  FROM registrations g JOIN sent_deductions d ON d.org_id = g.org_id AND d.allocation_line_id = g.allocation_line_id
  UNION
  -- Match the candidate allocation against sent registrations from any lease in the organization.
  SELECT g.org_id, g.id
  FROM registrations g
  JOIN public.leases next ON next.org_id = g.org_id AND next.id = g.allocation_lease
  JOIN sent_deductions d ON d.org_id = next.org_id AND d.unit_id = next.unit_id AND d.lease_id <> next.id
      AND (d.target_room_id = next.target_room_id OR d.target_unit_id IS NOT NULL OR next.target_unit_id IS NOT NULL)
      AND d.period_start = g.run_start AND d.period_end = g.run_end
  WHERE g.bearer = 'tenant' AND g.allocation_amount > 0 AND g.utility = 'electricity' AND g.method IN ('submeter', 'by_reading', 'even')
), registration_facts AS MATERIALIZED (
  SELECT g.*, d.id IS NOT NULL AS deducted,$old$, $new$), registration_facts AS MATERIALIZED (
  SELECT g.*, d.allocation_line_id IS NOT NULL AS deducted,$new$);
  amended := replace(amended, $old$  LEFT JOIN deductions d ON d.org_id = g.org_id AND d.id = g.id
$old$, $new$  LEFT JOIN sent_deductions d ON d.org_id = g.org_id AND d.allocation_line_id = g.allocation_line_id
$new$);
  amended := replace(amended, $old$), late_offers AS (
  -- An undeducted current registration still needs both successor checks.
  -- Compare physical lease targets, using the invoice allocation's room only for its metering method.
  SELECT g.org_id, g.id
  FROM registration_facts g
  WHERE g.late AND NOT g.no_departure AND g.unbilled AND NOT g.deducted AND g.current_registration
    AND g.period_start <= g.effective_end AND g.amount_minor > 0 AND btrim(g.currency) = btrim(g.lease_currency)
    AND NOT EXISTS (
      SELECT 1 FROM public.leases next
      WHERE next.org_id = g.org_id AND next.unit_id = g.lease_unit AND next.id <> g.lease_id
        AND (g.target_room_id = next.target_room_id OR g.target_unit_id IS NOT NULL OR next.target_unit_id IS NOT NULL)
        AND next.status IN ('active', 'ended', 'terminated', 'pending_signature')
        AND next.start_date >= g.lease_start AND next.start_date BETWEEN g.period_start AND g.period_end
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.leases next
      JOIN public.utility_allocation_lines al ON al.org_id = next.org_id AND al.lease_id = next.id
      JOIN public.utility_allocation_runs ru ON ru.org_id = al.org_id AND ru.id = al.run_id
      JOIN public.meters m ON m.org_id = ru.org_id AND m.id = ru.meter_id
      JOIN public.units u ON u.org_id = m.org_id AND u.id = m.unit_id
      LEFT JOIN public.rooms r ON r.org_id = al.org_id AND r.id = al.room_id
      JOIN public.invoice_lines il ON il.org_id = al.org_id AND il.allocation_line_id = al.id
      WHERE next.org_id = g.org_id AND next.unit_id = g.lease_unit AND next.id <> g.lease_id
        AND (g.target_room_id = next.target_room_id OR g.target_unit_id IS NOT NULL OR next.target_unit_id IS NOT NULL)
        AND al.bearer = 'tenant' AND al.amount_minor > 0 AND m.utility = 'electricity'
        AND coalesce(r.electricity_method, u.electricity_method) IN ('submeter', 'by_reading', 'even')
        AND ru.period_start = g.period_start AND ru.period_end = g.period_end
    )
), late_parts AS (
  SELECT g.org_id, g.lease_id, bool_or(o.id IS NOT NULL) AS offerable,$old$, $new$), late_parts AS (
  -- offerable: what app.j32_postlease_open lists in 退租結算, also when staff enter the tenant's part by hand.
  SELECT g.org_id, g.lease_id, bool_or((NOT g.no_departure AND g.unbilled AND NOT g.deducted AND g.current_registration
           AND g.period_start <= g.effective_end AND g.amount_minor > 0 AND btrim(g.currency) = btrim(g.lease_currency)) IS TRUE) AS offerable,$new$);
  amended := replace(amended, $old$  FROM registration_facts g LEFT JOIN late_offers o ON o.org_id = g.org_id AND o.id = g.id
  WHERE g.late AND CASE$old$, $new$  FROM registration_facts g
  WHERE g.late AND CASE$new$);
  IF md5(amended) <> 'a297823b8b25b1a0827a017f5de4297e' THEN RAISE EXCEPTION 'electricity by hand: app.j32_full_bill_plans was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- What app.j32_postlease_offerable asks, and with p_by_hand also a period that was put on this lease as a whole although the next one starts in it.
CREATE FUNCTION app.j32_postlease_open(g app.j32_electricity_registrations,p_end date,p_by_hand boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN NOT p_by_hand THEN app.j32_postlease_offerable(g,p_end)
 ELSE p_end IS NOT NULL AND g.period_start<=p_end AND g.amount_minor>0
 AND app.j32_registration_current(g) AND app.j32_registration_unbilled(g) END
$$;
REVOKE ALL ON FUNCTION app.j32_postlease_open(app.j32_electricity_registrations,date,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- A line of this draft for a registration that was corrected since, entered by hand or taken with one press. This one took its place, so the
-- two must not stand side by side: staff remove the line first.
CREATE FUNCTION app.j32_replaced_line(g app.j32_electricity_registrations,p_settlement uuid,p_version integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('lineId',x.id,'byHand',x.amount_by_hand,'periodStart',w.registration->>'period_start','periodEnd',w.registration->>'period_end')
 FROM app.deposit_settlement_lines x
 JOIN app.j32_electricity_withdrawals w ON w.org_id=x.org_id AND w.registration_id=x.source_electricity_registration_id
 WHERE x.org_id=g.org_id AND x.lease_id=g.lease_id AND x.settlement_id=p_settlement AND x.version_no=p_version AND x.removed_at IS NULL
  AND (w.registration->>'period_start')::date<=g.period_end AND (w.registration->>'period_end')::date>=g.period_start
 ORDER BY x.seq LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.j32_replaced_line(app.j32_electricity_registrations,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;

-- The same lines when the corrected registration leaves nothing for this lease to take, so no row can name them.
CREATE FUNCTION app.j32_replaced_left(p_org uuid,p_lease uuid,p_settlement uuid,p_version integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('lineId',x.id,'byHand',x.amount_by_hand,'periodStart',w.registration->>'period_start','periodEnd',w.registration->>'period_end')
  ORDER BY x.seq),'[]'::jsonb)
 FROM app.deposit_settlement_lines x
 JOIN app.j32_electricity_withdrawals w ON w.org_id=x.org_id AND w.registration_id=x.source_electricity_registration_id
 JOIN public.organizations o ON o.id=x.org_id
 WHERE x.org_id=p_org AND x.lease_id=p_lease AND x.settlement_id=p_settlement AND x.version_no=p_version AND x.removed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org AND g.lease_id=p_lease
   AND (w.registration->>'period_start')::date<=g.period_end AND (w.registration->>'period_end')::date>=g.period_start
   AND app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,(clock_timestamp() AT TIME ZONE o.timezone)::date),true))
$$;
REVOKE ALL ON FUNCTION app.j32_replaced_left(uuid,uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;

-- The single planner: what is listed in 退租結算 says so on the billing page, also when staff enter the part by hand.
DO $patch$
DECLARE fn regprocedure := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '14151869592e049bf579a6febebbd303' THEN RAISE EXCEPTION 'electricity by hand: app.j32_full_bill_plan differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,p_today))$old$, $new$app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,p_today),true)$new$);
  IF md5(amended) <> '0fda9fdd17f2b89674527626883f2fb8' THEN RAISE EXCEPTION 'electricity by hand: app.j32_full_bill_plan was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '42d99852c29d748a09a6c2489eda1fb7' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN EXISTS(SELECT 1 FROM app.deposit_settlement_lines x WHERE x.org_id=p_org AND x.settlement_id=p_settlement
     AND x.version_no=p_draft AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id) THEN 'added'
     ELSE 'unbilled' END$old$, $new$  'byHand',NOT app.j32_postlease_offerable(g,lease_end) AND (x.id IS NULL OR x.amount_by_hand OR NOT app.j32_electricity_deducted(g.org_id,g.id)),
  'nextLease',CASE WHEN app.j32_next_lease_in_period(g,true) IS NOT NULL THEN 'signed' WHEN app.j32_next_lease_in_period(g,false) IS NOT NULL THEN 'unsigned' END,
  'nextLeaseStart',app.j32_next_lease_in_period(g,false),
  'space',(SELECT coalesce(rm.label,un.label) FROM public.leases le JOIN public.units un ON un.org_id=le.org_id AND un.id=le.unit_id
   LEFT JOIN public.rooms rm ON rm.org_id=le.org_id AND rm.id=le.target_room_id WHERE le.org_id=g.org_id AND le.id=g.lease_id),
  'ownShare',app.j32_own_share(g),'daysChanged',EXISTS (SELECT 1 FROM app.j32_changed_days(g) c WHERE c.with_others),'otherSettled',app.j32_other_share_settled(g),
  'runId',CASE WHEN NOT app.j32_electricity_deducted(g.org_id,g.id) AND NOT app.j32_other_share_settled(g) THEN g.run_id END,'replaced',app.j32_replaced_line(g,p_settlement,p_draft),
  'allocationLineId',g.allocation_line_id,
  'deductedMinor',(SELECT sent.amount_minor::text FROM app.deposit_settlement_lines sent WHERE sent.org_id=p_org AND sent.settlement_id=p_settlement
   AND sent.version_no=p_sent AND sent.removed_at IS NULL AND sent.source_electricity_registration_id=g.id),
  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN x.id IS NOT NULL AND (x.amount_by_hand OR app.j32_postlease_offerable(g,lease_end) OR app.j32_electricity_deducted(g.org_id,g.id)) THEN 'added'
     ELSE 'unbilled' END$new$);
  amended := replace(amended, $old$ JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_offerable(g,lease_end) OR$old$, $new$ JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 LEFT JOIN app.deposit_settlement_lines x ON x.org_id=p_org AND x.settlement_id=p_settlement
  AND x.version_no=coalesce(p_draft,p_sent) AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_open(g,lease_end,true) OR$new$);
  IF md5(amended) <> '59e7654221b4aedabe687ea5c754b72b' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '5b15f6a11ee83c5442f7e31cffc929b8' THEN RAISE EXCEPTION 'electricity by hand: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'registration',p_line,'expectedRevision',p_expected_revision::text);$old$, $new$'registration',p_line,'expectedRevision',p_expected_revision::text)
   || CASE WHEN p_amount_minor IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('category',cat,'amount',p_amount_minor::text,'note',note) END;$new$);
  amended := replace(amended, $old$   source_lease_charge_id,source_electricity_registration_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,$old$, $new$   source_lease_charge_id,source_electricity_registration_id,amount_by_hand,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,x.amount_by_hand,$new$);
  amended := replace(amended, $old$   IF g.id IS NULL OR g.amount_minor<=0
    OR NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)$old$, $new$   IF g.id IS NULL OR g.amount_minor<=0
    OR (p_amount_minor IS NOT NULL AND (p_amount_minor NOT BETWEEN 1 AND 1000000000000000 OR cat IS NULL
     OR char_length(cat) NOT BETWEEN 1 AND 180 OR char_length(note)>4000))
    OR NOT coalesce(app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)),p_amount_minor IS NOT NULL),false)$new$);
  amended := replace(amended, $old$x.source_electricity_registration_id=g.id) THEN RETURN '{"status":"invalid"}'; END IF;
$old$, $new$x.source_electricity_registration_id=g.id) THEN RETURN '{"status":"invalid"}'; END IF;
   IF app.j32_replaced_line(g,h.id,v) IS NOT NULL THEN RETURN '{"status":"electricity_replaced"}'; END IF;
$new$);
  amended := replace(amended, $old$   cat:='電費';
   note:=to_char($old$, $new$   IF p_amount_minor IS NULL THEN
   cat:='電費';
   note:=to_char($new$);
  amended := replace(amended, $old$AND al.id=g.allocation_line_id))||' 度' END;
$old$, $new$AND al.id=g.allocation_line_id))||' 度' END;
   END IF;
$new$);
  amended := replace(amended, $old$    source_electricity_registration_id,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,g.amount_minor,h.currency,note,g.id,a.actor,v)$old$, $new$    source_electricity_registration_id,amount_by_hand,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,coalesce(p_amount_minor,g.amount_minor),h.currency,note,g.id,p_amount_minor IS NOT NULL,a.actor,v)$new$);
  amended := replace(amended, $old$'amountMinor',g.amount_minor::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);$old$, $new$'amountMinor',coalesce(p_amount_minor,g.amount_minor)::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);$new$);
  amended := replace(amended, $old$reason=note, source_lease_charge_id=p_source_charge,
$old$, $new$reason=note, source_lease_charge_id=p_source_charge,
     amount_by_hand=ln.amount_by_hand OR (ln.source_electricity_registration_id IS NOT NULL AND ln.amount_minor<>p_amount_minor),
$new$);
  IF md5(amended) <> '57c9e350e5285428618978e6680295ad' THEN RAISE EXCEPTION 'electricity by hand: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '48f1349883b8e2df5acf8d186141b07b' THEN RAISE EXCEPTION 'electricity by hand: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
$old$, $new$ PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 -- One press depends on who lived here and when. The key that a move-out day and a new lease take for the unit: one being saved is waited for.
 PERFORM app.mgt202_space_lock(l.unit_id) FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease
  AND EXISTS (SELECT 1 FROM app.deposit_settlement_records r JOIN app.deposit_settlement_lines x ON x.settlement_id=r.id AND x.version_no=r.draft_version
   WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement AND x.removed_at IS NULL
    AND x.source_electricity_registration_id IS NOT NULL AND NOT x.amount_by_hand);
$new$);
  amended := replace(amended, $old$NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)$old$, $new$NOT coalesce(app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)),x.amount_by_hand),false)$new$);
  IF md5(amended) <> '435e84829ea5920c4867af89c3780c2e' THEN RAISE EXCEPTION 'electricity by hand: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '04d24027efb29f596ba94b4b891db3e2' THEN RAISE EXCEPTION 'electricity by hand: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$app.j32_postlease_rows(p_org,p_lease,h.id,h.draft_version,h.sent_version))$old$, $new$app.j32_postlease_rows(p_org,p_lease,h.id,h.draft_version,h.sent_version),
   'replacedElectricity',app.j32_replaced_left(p_org,p_lease,h.id,h.draft_version))$new$);
  IF md5(amended) <> '7d43a6ff88ca290089e2ae1f07330d41' THEN RAISE EXCEPTION 'electricity by hand: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;

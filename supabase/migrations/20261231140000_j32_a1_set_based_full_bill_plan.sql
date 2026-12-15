-- MGT-169-AC6 / MGT-170: batch the read-only preview. The issuer still verifies
-- the resulting digest against the scalar planner after taking its existing locks.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app.j32_full_bill_plans(p_org uuid, p_leases uuid[], p_month date, p_today date)
RETURNS TABLE(lease_id uuid, plan jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_org IS NULL OR p_month IS NULL OR p_today IS NULL OR NOT pg_catalog.isfinite(p_month) OR extract(day FROM p_month) <> 1 THEN
    RAISE EXCEPTION 'invalid plan input' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
WITH month AS MATERIALIZED (
  SELECT (p_month + interval '1 month')::date - 1 AS last_day,
         daterange(p_month, (p_month + interval '1 month')::date, '[)') AS period
), candidates AS MATERIALIZED (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.status,
         l.start_date, l.end_date, l.moved_out_on, l.terminated_on, l.currency, l.rent_frequency,
         l.rent_amount_minor, l.prorate_first_period, l.first_period_basis, l.due_day, l.deposit_amount_minor, l.deposit_months,
         o.environment::text AS environment, pr.currency AS property_currency,
         pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place,
         coalesce(r.electricity_method, u.electricity_method) AS elec_method,
         m.last_day, m.period AS month_period
  FROM (SELECT DISTINCT id FROM unnest(p_leases) AS ids(id)) ids
  JOIN public.leases l ON l.id = ids.id AND l.org_id = p_org
  JOIN public.organizations o ON o.id = l.org_id
  JOIN public.properties pr ON pr.org_id = l.org_id AND pr.id = l.property_id
  JOIN public.units u ON u.org_id = l.org_id AND u.id = l.unit_id
  LEFT JOIN public.rooms r ON r.org_id = l.org_id AND r.id = l.target_room_id
  CROSS JOIN month m
  WHERE pr.archived_at IS NULL AND l.status IN ('active', 'ended', 'terminated') AND l.start_date <= m.last_day
), notices AS (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.status,
         l.start_date, l.end_date, l.moved_out_on, l.terminated_on, l.currency, l.rent_frequency,
         l.rent_amount_minor, l.prorate_first_period, l.first_period_basis, l.due_day, l.deposit_amount_minor, l.deposit_months,
         l.environment, l.property_currency, l.place, l.elec_method, l.last_day, l.month_period,
         CASE WHEN h.lease_id IS NOT NULL THEN CASE WHEN v.status = 'active' THEN v.planned_move_out_on END
              WHEN l.moved_out_on > p_today THEN l.moved_out_on END AS planned
  FROM candidates l
  LEFT JOIN app.lease_move_out_notices h ON h.org_id = l.org_id AND h.lease_id = l.id
  LEFT JOIN app.lease_move_out_notice_versions v ON v.org_id = h.org_id AND v.lease_id = h.lease_id AND v.revision = h.current_revision
), end_evidence AS (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.status,
         l.start_date, l.end_date, l.moved_out_on, l.terminated_on, l.currency, l.rent_frequency,
         l.rent_amount_minor, l.prorate_first_period, l.first_period_basis, l.due_day, l.deposit_amount_minor, l.deposit_months,
         l.environment, l.property_currency, l.place, l.elec_method, l.last_day, l.month_period,
         coalesce(l.moved_out_on, l.terminated_on, l.planned, CASE WHEN l.status = 'ended' THEN l.end_date END) AS effective_end
  FROM notices l
), occupancy AS MATERIALIZED (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.start_date,
         l.currency, l.rent_frequency, l.rent_amount_minor, l.prorate_first_period, l.first_period_basis, l.due_day,
         l.deposit_amount_minor, l.deposit_months, l.environment, l.property_currency, l.place, l.elec_method,
         l.last_day, l.month_period, l.effective_end,
         CASE WHEN l.status IN ('ended', 'terminated') AND l.effective_end IS NULL THEN 'end_unknown'
              WHEN l.effective_end < l.start_date THEN 'date_conflict' END AS end_reason,
         coalesce(l.effective_end >= l.start_date AND l.effective_end < p_month, false) AS late,
         l.status = 'active' AND l.moved_out_on IS NULL AND l.terminated_on IS NULL AS no_departure,
         greatest(p_month, l.start_date) AS occupied_start,
         CASE WHEN l.effective_end < l.start_date THEN l.last_day ELSE least(l.last_day, l.effective_end) END AS occupied_end,
         CASE WHEN l.effective_end BETWEEN l.start_date AND l.last_day THEN l.effective_end END AS move_out,
         CASE WHEN l.start_date >= p_month THEN l.start_date END AS move_in,
         l.status = 'active' AND (l.effective_end IS NULL OR l.effective_end < l.start_date) AND
           l.end_date IS NOT NULL AND l.end_date < l.last_day AS past_end
  FROM end_evidence l
), payers AS (
  SELECT l.org_id, l.id AS lease_id, count(*) AS payer_count, min(c.display_name) AS tenant,
         (array_agg(c.id ORDER BY lp.id))[1] AS payer,
         bool_or(c.is_tenant AND c.archived_at IS NULL AND btrim(c.display_name) <> '') AS usable
  FROM occupancy l
  JOIN public.lease_parties lp ON lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary'
  LEFT JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
  GROUP BY l.org_id, l.id
), monthly_leases AS MATERIALIZED (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.start_date,
         l.currency, l.rent_frequency, l.rent_amount_minor, l.prorate_first_period, l.first_period_basis, l.due_day,
         l.deposit_amount_minor, l.deposit_months, l.environment, l.property_currency, l.place, l.elec_method,
         l.last_day, l.month_period, l.occupied_start, l.occupied_end, l.move_out, l.move_in, l.past_end, p.tenant, p.payer,
         coalesce(l.end_reason, CASE WHEN p.payer_count IS NULL THEN 'payer_missing'
              WHEN p.payer_count <> 1 THEN 'payer_ambiguous'
              WHEN p.usable IS NOT TRUE THEN 'payer_unusable' END) AS initial_reason
  FROM occupancy l
  LEFT JOIN payers p ON p.org_id = l.org_id AND p.lease_id = l.id
  WHERE NOT l.late
), history AS MATERIALIZED (
  SELECT l.org_id, l.id AS lease_id, i.id AS invoice_id, i.status, i.currency, i.source,
         il.charge_type, il.service_period,
         CASE WHEN il.service_period IS NULL OR isempty(il.service_period)
              THEN CASE WHEN i.source = 'move_in' THEN daterange(date_trunc('month', l.start_date)::date,
                    (date_trunc('month', l.start_date) + interval '1 month')::date, '[)') END
              ELSE il.service_period END AS rent_period
  FROM monthly_leases l
  JOIN public.invoices i ON i.org_id = l.org_id AND i.lease_id = l.id
  JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id AND il.charge_type IN ('rent', 'deposit')
), invoice_facts AS (
  SELECT l.org_id, l.id AS lease_id,
         bool_or(h.status IN ('void', 'written_off')) AS terminal_history,
         bool_or(h.status NOT IN ('void', 'written_off')) AS nonterminal_history,
         bool_or(h.charge_type = 'rent' AND (h.service_period IS NULL OR isempty(h.service_period)) AND h.source <> 'move_in') AS unknown_history,
         bool_or(h.charge_type = 'rent' AND h.status NOT IN ('void', 'written_off') AND
           (h.service_period && l.month_period OR (h.source = 'move_in' AND (h.service_period IS NULL OR isempty(h.service_period)) AND l.move_in IS NOT NULL))) AS coverage_conflict
  FROM monthly_leases l JOIN history h ON h.org_id = l.org_id AND h.lease_id = l.id
  GROUP BY l.org_id, l.id
), rent_coverage AS (
  SELECT l.org_id, l.id AS lease_id,
         range_agg(h.rent_period * l.month_period) FILTER (WHERE h.status IN ('open', 'partially_paid', 'paid'))
           @> daterange(l.occupied_start, l.occupied_end, '[]') AS live_cover,
         bool_or(h.status IN ('void', 'written_off')) AS dead_month,
         array_agg(DISTINCT h.invoice_id ORDER BY h.invoice_id) FILTER (WHERE h.status IN ('open', 'partially_paid', 'paid')) AS invoices,
         bool_or(btrim(h.currency) <> btrim(l.currency)) FILTER (WHERE h.status IN ('open', 'partially_paid', 'paid')) AS currency_mismatch
  FROM monthly_leases l JOIN history h ON h.org_id = l.org_id AND h.lease_id = l.id
      AND h.charge_type = 'rent' AND h.rent_period && l.month_period
  GROUP BY l.org_id, l.id, l.occupied_start, l.occupied_end
), occurrences AS (
  SELECT l.org_id, l.id AS lease_id, bool_or(o.month_start = p_month) AS in_month
  FROM monthly_leases l
  JOIN app.b008_monthly_rent_occurrences o ON o.org_id = l.org_id AND o.lease_id = l.id
  GROUP BY l.org_id, l.id
), monthly_facts AS (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.start_date,
         l.currency, l.rent_frequency, l.rent_amount_minor, l.prorate_first_period, l.first_period_basis,
         l.deposit_amount_minor, l.deposit_months, l.environment, l.property_currency, l.place, l.elec_method,
         l.last_day, l.occupied_start, l.occupied_end, l.move_out, l.move_in, l.past_end, l.tenant, l.payer, l.month_period,
         f.lease_id IS NULL AND o.lease_id IS NULL AS first_bill,
         f.terminal_history, f.nonterminal_history, f.unknown_history, f.coverage_conflict,
         rc.dead_month, rc.invoices, rc.live_cover AND NOT rc.currency_mismatch AS live_cover,
         coalesce(l.initial_reason, CASE WHEN rc.live_cover AND rc.currency_mismatch THEN 'currency_mismatch' END) AS history_reason,
         EXISTS (SELECT 1 FROM app.b124_invoice_stops s WHERE s.org_id = l.org_id AND s.lease_id = l.id
           AND s.bill_month = p_month) AS stopped, o.in_month AS occurrence_in_month,
         CASE WHEN l.due_day = 31 THEN l.last_day
              WHEN l.due_day BETWEEN 1 AND extract(day FROM l.last_day) THEN p_month + (l.due_day - 1) END AS due
  FROM monthly_leases l
  LEFT JOIN invoice_facts f ON f.org_id = l.org_id AND f.lease_id = l.id
  LEFT JOIN rent_coverage rc ON rc.org_id = l.org_id AND rc.lease_id = l.id
  LEFT JOIN occurrences o ON o.org_id = l.org_id AND o.lease_id = l.id
), monthly_resolution AS MATERIALIZED (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.start_date,
         l.currency, l.rent_amount_minor, l.prorate_first_period, l.deposit_amount_minor, l.deposit_months,
         l.environment, l.place, l.elec_method, l.last_day, l.occupied_start, l.occupied_end, l.move_out, l.move_in, l.past_end,
         l.tenant, l.payer, l.month_period, l.first_bill, l.terminal_history, l.nonterminal_history, l.invoices, l.due,
         (l.live_cover AND btrim(l.currency) = 'TWD' AND NOT l.stopped AND NOT l.dead_month
           AND cardinality(l.invoices) = 1 AND l.history_reason IS DISTINCT FROM 'date_conflict') IS TRUE AS generated,
         coalesce(l.history_reason, CASE
           WHEN l.stopped OR l.occurrence_in_month OR l.dead_month THEN 'voided_month'
           WHEN l.unknown_history THEN 'historical_period_unknown'
           WHEN l.coverage_conflict THEN 'coverage_conflict'
           WHEN btrim(l.property_currency) <> btrim(l.currency) THEN 'currency_mismatch'
           WHEN l.rent_frequency <> 'monthly' THEN 'unsupported_frequency'
           WHEN btrim(l.currency) <> 'TWD' THEN 'unsupported_currency'
           WHEN cc.code IS NULL THEN 'invalid_currency_config'
           WHEN l.rent_amount_minor = 0 THEN 'zero_rent'
           WHEN l.rent_amount_minor % 100 <> 0 THEN 'invalid_rent'
           WHEN l.move_in IS NOT NULL AND l.first_period_basis IS NOT NULL AND NOT coalesce((
             jsonb_typeof(l.first_period_basis) = 'object' AND l.first_period_basis ->> 'version' = 'monthly-30-v1'
             AND l.first_period_basis -> 'monthlyRentMinor' = to_jsonb(l.rent_amount_minor)
             AND l.first_period_basis ->> 'currency' = btrim(l.currency) AND l.first_period_basis ->> 'startDate' = l.start_date::text
             AND l.first_period_basis ->> 'rentFrequency' = 'monthly'
             AND l.first_period_basis -> 'prorateFirstPeriod' = to_jsonb(l.prorate_first_period)), false) THEN 'stale_basis'
           WHEN l.due IS NULL THEN 'due_day_unavailable' END) AS reason
  FROM monthly_facts l
  LEFT JOIN public.currencies cc ON cc.code = l.currency AND cc.minor_unit = 2 AND cc.display_decimals = 0
), ready AS MATERIALIZED (
  SELECT l.org_id, l.id, l.property_id, l.unit_id, l.target_unit_id, l.target_room_id, l.start_date,
         l.currency, l.rent_amount_minor, l.deposit_amount_minor, l.deposit_months, l.environment, l.place, l.elec_method,
         l.last_day, l.occupied_start, l.occupied_end, l.move_out, l.move_in, l.past_end, l.tenant, l.payer, l.month_period,
         l.first_bill, l.terminal_history, l.nonterminal_history, l.due, l.occupied_end - l.occupied_start + 1 AS days,
         CASE WHEN l.occupied_start = p_month AND l.occupied_end = l.last_day THEN 'full_month'
              WHEN l.occupied_end = l.last_day AND NOT l.prorate_first_period THEN 'first_period_full' ELSE 'prorated' END AS rent_basis
  FROM monthly_resolution l WHERE NOT l.generated AND l.reason IS NULL
), generated AS MATERIALIZED (
  SELECT l.org_id, l.id, l.property_id, l.place, l.tenant, l.occupied_start, l.occupied_end, l.move_out, l.move_in,
         l.past_end, l.environment, l.invoices, l.elec_method,
         i.currency AS bill_currency, i.bill_to_contact_id AS bill_payer, i.due_date AS bill_due, i.source AS bill_source
  FROM monthly_resolution l
  JOIN public.invoices i ON i.org_id = l.org_id AND i.lease_id = l.id AND i.id = l.invoices[1]
  WHERE l.generated
), stored_amounts AS (
  SELECT l.org_id, l.id AS lease_id, l.invoices[1] AS invoice_id,
         CASE il.charge_type WHEN 'rent' THEN 1 WHEN 'utility' THEN 2 WHEN 'deposit' THEN 3 ELSE 4 END AS ord,
         sum(il.amount_minor::numeric) AS amount
  FROM generated l JOIN public.invoice_lines il ON il.org_id = l.org_id AND il.invoice_id = l.invoices[1]
  GROUP BY 1, 2, 3, 4
), generated_parts AS (
  SELECT a.org_id, a.lease_id, ord, amount,
         jsonb_build_object('kind', (ARRAY['rent','electricity','deposit','other'])[ord], 'state', 'already_issued',
           'amountMinor', amount::text, 'sourceId', invoice_id, 'periodStart', NULL, 'periodEnd', NULL,
           'reasonCode', NULL, 'calculation', NULL) AS part
  FROM stored_amounts a
  UNION ALL
  SELECT l.org_id, l.id, k.ord + 4, NULL,
         jsonb_build_object('kind', k.kind, 'state', CASE WHEN k.ord = 2 AND l.move_in IS NULL
           AND l.elec_method IN ('submeter', 'by_reading', 'even') THEN 'deferred' ELSE 'not_applicable' END,
           'amountMinor', NULL, 'sourceId', NULL, 'periodStart', NULL, 'periodEnd', NULL, 'calculation', NULL,
           'reasonCode', CASE WHEN k.ord = 2 AND l.move_in IS NULL
           AND l.elec_method IN ('submeter', 'by_reading', 'even') THEN 'bill_already_issued' END)
  FROM generated l CROSS JOIN (VALUES (2, 'electricity'), (3, 'deposit'), (4, 'other')) k(ord, kind)
  LEFT JOIN stored_amounts a ON a.org_id = l.org_id AND a.lease_id = l.id AND a.ord = k.ord
  WHERE a.ord IS NULL
), generated_totals AS (
  SELECT g.org_id, g.lease_id, coalesce(sum(amount), 0) AS total, jsonb_agg(part ORDER BY ord) AS parts
  FROM generated_parts g GROUP BY g.org_id, g.lease_id
),
registration_leases AS (
  SELECT org_id, id AS lease_id, currency, unit_id, target_room_id, target_unit_id, start_date,
         NULL::date AS effective_end, false AS late, false AS no_departure FROM ready
  UNION ALL
  SELECT org_id, id, currency, unit_id, target_room_id, target_unit_id, start_date,
         effective_end, true, no_departure FROM occupancy WHERE late
), registrations AS MATERIALIZED (
  SELECT g.*, l.currency AS lease_currency, l.unit_id AS lease_unit, l.target_room_id, l.target_unit_id,
         l.start_date AS lease_start, l.effective_end, l.late, l.no_departure,
         EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id) AS billed,
         w.registration_id IS NOT NULL AS withdrawn,
         al.lease_id AS allocation_lease, al.run_id AS allocation_run, al.amount_minor AS allocation_amount, al.bearer,
         ru.period_start AS run_start, ru.period_end AS run_end, ru.status AS run_status, ru.currency AS run_currency,
         m.utility, CASE WHEN u.id IS NOT NULL THEN coalesce(r.electricity_method, u.electricity_method) END AS method,
         al.posted_invoice_id IS NULL AND al.posted_invoice_line_id IS NULL AND al.posted_ledger_transaction_id IS NULL
           AND al.posted_amount_minor IS NULL AS not_posted
  FROM registration_leases l
  JOIN app.j32_electricity_registrations g ON g.org_id = l.org_id AND g.lease_id = l.lease_id AND g.period_end < p_month
  LEFT JOIN app.j32_electricity_withdrawals w ON w.org_id = g.org_id AND w.registration_id = g.id
  LEFT JOIN public.utility_allocation_lines al ON al.org_id = g.org_id AND al.id = g.allocation_line_id
  LEFT JOIN public.utility_allocation_runs ru ON ru.org_id = al.org_id AND ru.id = al.run_id
  LEFT JOIN public.meters m ON m.org_id = ru.org_id AND m.id = ru.meter_id
  LEFT JOIN public.units u ON u.org_id = m.org_id AND u.id = m.unit_id
  LEFT JOIN public.rooms r ON r.org_id = al.org_id AND r.id = al.room_id
), sent_deductions AS MATERIALIZED (
  -- Settlement status, independent of invoice status. Use the sent version even during a correction.
  SELECT DISTINCT g.org_id, g.id, g.allocation_line_id, g.lease_id, g.period_start, g.period_end,
         old.unit_id, old.target_unit_id, old.target_room_id
  FROM app.deposit_settlement_lines x
  JOIN app.deposit_settlement_records h ON h.org_id = x.org_id AND h.id = x.settlement_id
      AND h.sent_version = x.version_no AND h.status <> 'void'
  JOIN app.j32_electricity_registrations g ON g.org_id = x.org_id AND g.id = x.source_electricity_registration_id
  LEFT JOIN public.leases old ON old.org_id = g.org_id AND old.id = g.lease_id
  WHERE x.org_id = p_org AND x.removed_at IS NULL AND EXISTS (SELECT 1 FROM registrations r WHERE r.org_id = x.org_id)
), deductions AS (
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
  SELECT g.*, d.id IS NOT NULL AS deducted, NOT g.billed AND NOT g.withdrawn AS unbilled,
         (g.allocation_run = g.run_id AND g.run_status IN ('approved', 'posted') AND g.allocation_lease = g.lease_id
          AND g.bearer = 'tenant' AND g.utility = 'electricity' AND g.method IN ('submeter', 'by_reading', 'even')
          AND g.allocation_amount = g.amount_minor AND g.run_start = g.period_start AND g.run_end = g.period_end
          AND btrim(g.run_currency) = btrim(g.currency) AND g.not_posted) IS TRUE AS current_registration
  FROM registrations g
  LEFT JOIN deductions d ON d.org_id = g.org_id AND d.id = g.id
), late_offers AS (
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
  SELECT g.org_id, g.lease_id, bool_or(o.id IS NOT NULL) AS offerable, bool_or(g.unbilled AND NOT g.deducted) AS unresolved,
         jsonb_agg(jsonb_build_object('kind', 'electricity',
           'state', CASE WHEN g.deducted THEN 'deducted_from_deposit' ELSE 'pending_confirmation' END,
           'amountMinor', NULL, 'sourceId', g.id, 'periodStart', g.period_start, 'periodEnd', g.period_end,
           'reasonCode', CASE WHEN g.deducted THEN 'deducted_from_deposit' WHEN g.no_departure THEN 'move_out_unconfirmed'
                              ELSE 'electricity_after_lease_end' END, 'calculation', NULL) ORDER BY g.period_start, g.id) AS parts
  FROM registration_facts g LEFT JOIN late_offers o ON o.org_id = g.org_id AND o.id = g.id
  WHERE g.late AND CASE WHEN g.no_departure THEN NOT g.billed ELSE g.unbilled OR g.deducted END
  GROUP BY g.org_id, g.lease_id
), monthly_registrations AS (
  SELECT g.*, NOT g.deducted AND g.current_registration AND btrim(g.currency) = btrim(g.lease_currency) AS billable
  FROM registration_facts g WHERE NOT g.late AND g.unbilled
), meter_facts AS (
  SELECT l.org_id, l.id AS lease_id, bool_or(m.payer = 'tenant') AS tenant_meter
  FROM ready l
  JOIN public.meters m ON m.org_id = l.org_id AND m.unit_id = l.unit_id
      AND (m.room_id IS NULL OR m.room_id = l.target_room_id) AND m.utility = 'electricity' AND m.archived_at IS NULL
  GROUP BY l.org_id, l.id
), electricity_placeholders AS (
  SELECT l.org_id, l.id AS lease_id, l.move_in,
         coalesce(l.elec_method IN ('submeter', 'by_reading', 'even') AND coalesce(m.tenant_meter, true), false) AS applicable
  FROM ready l LEFT JOIN meter_facts m ON m.org_id = l.org_id AND m.lease_id = l.id
  WHERE NOT EXISTS (SELECT 1 FROM monthly_registrations g WHERE g.org_id = l.org_id AND g.lease_id = l.id)
), receipt_history AS (
  SELECT l.org_id, l.id AS lease_id
  FROM ready l JOIN app.deposit_receipts r ON r.org_id = l.org_id AND r.lease_id = l.id
  WHERE l.deposit_amount_minor > 0
  GROUP BY l.org_id, l.id
), receipt_heads AS MATERIALIZED (
  SELECT l.org_id, l.id AS lease_id, sum(r.amount_minor::numeric)::bigint AS amount,
         bool_or(btrim(r.currency) <> btrim(l.currency) OR r.minor_unit <> 2) AS mismatch
  FROM ready l
  JOIN app.deposit_receipt_heads h ON h.org_id = l.org_id AND h.lease_id = l.id
  JOIN app.deposit_receipts r ON (r.org_id, r.lease_id, r.receipt_id, r.id) = (h.org_id, h.lease_id, h.receipt_id, h.current_revision_id)
      AND r.event_type = 'receipt'
  WHERE l.first_bill AND l.deposit_amount_minor > 0
  GROUP BY l.org_id, l.id
), deposit_facts AS (
  SELECT l.org_id, l.id AS lease_id, l.deposit_amount_minor AS agreed, coalesce(s.source_revision, 0) AS revision,
         CASE WHEN l.deposit_months > 0 AND l.deposit_months = trunc(l.deposit_months)
                    AND l.rent_amount_minor::numeric * l.deposit_months = l.deposit_amount_minor THEN l.deposit_months::integer END AS months,
         CASE WHEN l.first_bill AND l.deposit_amount_minor > 0 THEN CASE
                WHEN h.mismatch THEN 'deposit_receipts_exist'
                WHEN rh.lease_id IS NULL THEN 'charge_deposit'
                WHEN coalesce(h.amount, 0) >= l.deposit_amount_minor THEN 'deposit_received' ELSE 'deposit_receipts_exist' END
              WHEN NOT l.first_bill AND l.deposit_amount_minor > 0 AND l.terminal_history
                AND NOT l.nonterminal_history AND rh.lease_id IS NULL THEN 'first_bill_voided'
              WHEN l.first_bill THEN 'no_deposit' ELSE 'not_first_bill' END AS deposit_case
  FROM ready l
  LEFT JOIN receipt_history rh ON rh.org_id = l.org_id AND rh.lease_id = l.id
  LEFT JOIN receipt_heads h ON h.org_id = l.org_id AND h.lease_id = l.id
  LEFT JOIN app.deposit_receipt_state s ON s.org_id = l.org_id AND s.lease_id = l.id
), charge_facts AS MATERIALIZED (
  SELECT l.org_id, l.id AS lease_id, ch.id, ch.start_date, ch.frequency::text AS frequency,
         l.occupied_start, l.occupied_end, f.fixed_amount_minor AS amount, ch.fee_rule_id,
         coalesce(nullif(btrim(ch.description), ''), f.name) AS label,
         NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = ch.org_id AND il.lease_charge_id = ch.id
           AND (il.service_period IS NULL OR isempty(il.service_period)))
         AND ch.frequency IN ('monthly', 'one_time') AND ch.fee_rule_id IS NOT NULL AND ch.meter_id IS NULL
         AND f.purpose = 'add_on' AND f.kind = 'fixed' AND f.archived_at IS NULL AND btrim(f.currency) = btrim(l.currency)
         AND f.fixed_amount_minor IS NOT NULL AND f.minimum_minor IS NULL AND f.maximum_minor IS NULL
         AND (ch.frequency = 'one_time' OR (ch.start_date <= l.occupied_start AND (ch.end_date IS NULL OR ch.end_date >= l.occupied_end)
              AND l.occupied_start = p_month AND l.occupied_end = l.last_day)) AS billable
  FROM ready l
  JOIN public.lease_charges ch ON ch.org_id = l.org_id AND ch.lease_id = l.id AND ch.charge_type = 'add_on'
      AND ch.start_date <= l.occupied_end AND (ch.end_date IS NULL OR ch.end_date >= l.occupied_start)
  LEFT JOIN public.fee_rules f ON f.org_id = ch.org_id AND f.id = ch.fee_rule_id
  WHERE NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = ch.org_id AND il.lease_charge_id = ch.id
                     AND (ch.frequency = 'one_time' OR il.service_period && l.month_period))
),
rent_amounts AS (
  SELECT l.org_id, l.id, l.occupied_start, l.occupied_end, l.rent_basis, l.rent_amount_minor, l.days,
         CASE WHEN l.rent_basis = 'prorated'
         THEN (div(l.rent_amount_minor::numeric * l.days + 1500, 3000) * 100)::bigint ELSE l.rent_amount_minor END AS amount
  FROM ready l
), parts AS (
  SELECT l.org_id, l.id AS lease_id, 1 AS ord, NULL::date AS sort_date, l.id AS sort_id, l.amount AS amount,
         jsonb_build_object('kind', 'rent', 'state', 'ready', 'amountMinor', l.amount::text, 'sourceId', l.id,
           'periodStart', l.occupied_start, 'periodEnd', l.occupied_end, 'reasonCode', NULL,
           'calculation', jsonb_build_object('basis', l.rent_basis, 'monthlyMinor', l.rent_amount_minor::text, 'days', l.days, 'denominator', 30)) AS part
  FROM rent_amounts l
  UNION ALL
  SELECT g.org_id, g.lease_id, 2, g.period_start, g.id, CASE WHEN g.billable THEN g.amount_minor END,
         jsonb_build_object('kind', 'electricity', 'state', CASE WHEN g.deducted THEN 'deducted_from_deposit'
           WHEN g.billable THEN 'ready' ELSE 'pending_confirmation' END, 'amountMinor', CASE WHEN g.billable THEN g.amount_minor::text END,
           'sourceId', g.id, 'periodStart', g.period_start, 'periodEnd', g.period_end,
           'reasonCode', CASE WHEN g.deducted THEN 'deducted_from_deposit' WHEN NOT g.billable THEN 'electricity_changed' END,
           'calculation', CASE WHEN g.billable THEN g.calculation || jsonb_build_object('allocationLineId', g.allocation_line_id, 'runId', g.run_id) END)
  FROM monthly_registrations g
  UNION ALL
  SELECT e.org_id, e.lease_id, 2, NULL, NULL, NULL,
         jsonb_build_object('kind', 'electricity', 'state', CASE WHEN e.move_in IS NOT NULL OR NOT e.applicable THEN 'not_applicable' ELSE 'deferred' END,
           'amountMinor', NULL, 'sourceId', NULL, 'periodStart', NULL, 'periodEnd', NULL,
           'reasonCode', CASE WHEN e.move_in IS NOT NULL THEN 'moved_in_this_month' WHEN NOT e.applicable THEN 'not_tenant_metered'
                              ELSE 'not_registered' END, 'calculation', NULL)
  FROM electricity_placeholders e
  UNION ALL
  SELECT d.org_id, d.lease_id, 3, NULL, NULL, CASE WHEN d.deposit_case = 'charge_deposit' THEN d.agreed END,
         jsonb_build_object('kind', 'deposit', 'state', CASE WHEN d.deposit_case = 'charge_deposit' THEN 'ready'
           WHEN d.deposit_case IN ('deposit_receipts_exist', 'first_bill_voided') THEN 'pending_confirmation' ELSE 'not_applicable' END,
           'amountMinor', CASE WHEN d.deposit_case = 'charge_deposit' THEN d.agreed::text END,
           'sourceId', CASE WHEN d.deposit_case NOT IN ('no_deposit', 'not_first_bill') THEN d.lease_id END,
           'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', nullif(d.deposit_case, 'charge_deposit'),
           'calculation', CASE WHEN d.deposit_case = 'charge_deposit' THEN
             jsonb_build_object('agreedMinor', d.agreed::text, 'months', d.months, 'receiptRevision', d.revision)
             WHEN d.deposit_case IN ('deposit_received', 'deposit_receipts_exist') THEN jsonb_build_object('receiptRevision', d.revision) END)
  FROM deposit_facts d
  UNION ALL
  SELECT c.org_id, c.lease_id, 4, c.start_date, c.id, CASE WHEN c.billable THEN c.amount END,
         jsonb_build_object('kind', 'other', 'state', CASE WHEN c.billable THEN 'ready' ELSE 'pending_confirmation' END,
           'amountMinor', CASE WHEN c.billable THEN c.amount::text END, 'sourceId', c.id,
           'periodStart', CASE WHEN c.billable AND c.frequency = 'monthly' THEN c.occupied_start END,
           'periodEnd', CASE WHEN c.billable AND c.frequency = 'monthly' THEN c.occupied_end END,
           'reasonCode', CASE WHEN c.billable IS NOT TRUE THEN 'charge_unverified' END,
           'calculation', CASE WHEN c.billable THEN jsonb_build_object('label', c.label, 'frequency', c.frequency, 'ruleId', c.fee_rule_id)
                               ELSE jsonb_build_object('label', c.label) END)
  FROM charge_facts c
  UNION ALL
  SELECT l.org_id, l.id, 4, NULL, NULL, NULL,
         jsonb_build_object('kind', 'other', 'state', 'not_applicable', 'amountMinor', NULL, 'sourceId', NULL,
           'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL, 'calculation', NULL)
  FROM ready l
  WHERE NOT EXISTS (SELECT 1 FROM charge_facts c WHERE c.org_id = l.org_id AND c.lease_id = l.id)
), ready_totals AS (
  SELECT p.org_id, p.lease_id, sum(amount::numeric) AS total, jsonb_agg(part ORDER BY ord, sort_date, sort_id) AS parts
  FROM parts p GROUP BY p.org_id, p.lease_id
), resolved AS (
  SELECT l.org_id, l.id, l.property_id, l.place, p.tenant,
         'unsupported' AS state,
         CASE WHEN l.no_departure THEN 'move_out_unconfirmed' WHEN e.offerable THEN 'electricity_after_lease_end'
              WHEN e.unresolved THEN 'electricity_changed' ELSE 'deducted_from_deposit' END AS reason,
         l.currency, NULL::date AS occupied_start, NULL::date AS occupied_end, false AS first_bill,
         l.effective_end AS move_out, NULL::date AS due, coalesce(e.parts, '[]'::jsonb) AS parts,
         NULL::numeric AS total, NULL::uuid[] AS invoices, false AS past_end, p.payer, NULL::date AS move_in, l.environment
  FROM occupancy l
  LEFT JOIN payers p ON p.org_id = l.org_id AND p.lease_id = l.id
  LEFT JOIN late_parts e ON e.org_id = l.org_id AND e.lease_id = l.id
  WHERE l.late AND (l.no_departure OR e.lease_id IS NOT NULL)
  UNION ALL
  SELECT l.org_id, l.id, l.property_id, l.place, l.tenant, 'generated', NULL, l.bill_currency, l.occupied_start, l.occupied_end,
         l.bill_source = 'move_in' OR l.move_in IS NOT NULL, l.move_out, l.bill_due, t.parts, t.total, l.invoices,
         l.past_end, l.bill_payer, l.move_in, l.environment
  FROM generated l JOIN generated_totals t ON t.org_id = l.org_id AND t.lease_id = l.id
  UNION ALL
  SELECT l.org_id, l.id, l.property_id, l.place, l.tenant, 'unsupported', l.reason, l.currency, l.occupied_start, l.occupied_end,
         l.first_bill, l.move_out, NULL, '[]'::jsonb, NULL, NULL, l.past_end, l.payer, l.move_in, l.environment
  FROM monthly_resolution l WHERE NOT l.generated AND l.reason IS NOT NULL
  UNION ALL
  SELECT l.org_id, l.id, l.property_id, l.place, l.tenant,
         CASE WHEN t.total > 9223372036854775807::numeric THEN 'unsupported' ELSE 'ready' END,
         CASE WHEN t.total > 9223372036854775807::numeric THEN 'amount_out_of_range' END,
         l.currency, l.occupied_start, l.occupied_end, l.first_bill, l.move_out,
         CASE WHEN t.total <= 9223372036854775807::numeric THEN l.due END,
         CASE WHEN t.total > 9223372036854775807::numeric THEN '[]'::jsonb ELSE t.parts END,
         t.total, NULL, l.past_end, l.payer, l.move_in, l.environment
  FROM ready l JOIN ready_totals t ON t.org_id = l.org_id AND t.lease_id = l.id
), plans AS MATERIALIZED (
  SELECT l.id, app.j32_plan_row(l.org_id, p_month, l.id, l.property_id, l.place, l.tenant, l.state, l.reason, l.currency,
      l.occupied_start, l.occupied_end, l.first_bill, l.move_out, l.due, l.parts, l.total, l.invoices, l.past_end, l.payer,
      l.move_in, l.environment) AS plan
  FROM resolved l
)
SELECT p.id, p.plan FROM plans p;
END $$;

-- The scalar planner and preview were created by the migration role in S1.
ALTER FUNCTION app.j32_full_bill_plans(uuid, uuid[], date, date) OWNER TO CURRENT_USER;
REVOKE EXECUTE ON FUNCTION app.j32_full_bill_plans(uuid, uuid[], date, date) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.j32_full_bill_preview(p_org uuid, p_live uuid, p_env text, p_session uuid, p_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor uuid; v_role text; v_today date; v_rows jsonb; v_candidates uuid[]; v_tz text;
BEGIN
  PERFORM app.b011_scope(p_org, p_live, p_env);
  SELECT s.user_id INTO v_actor FROM public.auth_sessions s WHERE s.id = p_session;
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org, v_actor) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  v_role := app.b011_recheck(p_live, p_session, v_actor);
  IF v_role IS NULL OR v_role NOT IN ('admin', 'accountant') OR NOT coalesce('stmt.generate' = ANY(app.b017_effective(p_live, v_actor)), false) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT (app.j32_flag_on(p_org, 'billing_previews') AND app.j32_flag_on(p_org, 'full_bill_v1')) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF p_month IS NULL OR NOT pg_catalog.isfinite(p_month) OR extract(day FROM p_month) <> 1 OR p_month < DATE '2000-01-01' OR p_month > DATE '2999-12-01' THEN
    RETURN '{"status":"invalid"}'::jsonb;
  END IF;
  SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id = p_org;
  IF v_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_tz) THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
  v_today := (pg_catalog.clock_timestamp() AT TIME ZONE v_tz)::date;
  -- Count candidate leases to plan, not returned rows (some historical leases will yield NULL).
  -- Materialize the same bounded candidate set for the cap and row generation; only the planner interprets end evidence.
  v_candidates := ARRAY(
    SELECT x.id FROM public.leases x JOIN public.properties pr ON pr.org_id = x.org_id AND pr.id = x.property_id AND pr.archived_at IS NULL
     WHERE x.org_id = p_org AND x.status::text IN ('active', 'ended', 'terminated')
       AND x.start_date < (p_month + interval '1 month')::date
     LIMIT 2001
  );
  IF pg_catalog.cardinality(v_candidates) > 2000 THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(p.plan ORDER BY p.plan ->> 'place', p.plan ->> 'leaseId'), '[]'::jsonb) INTO v_rows
    FROM app.j32_full_bill_plans(p_org, v_candidates, p_month, v_today) p
   WHERE p.plan IS NOT NULL;
  RETURN pg_catalog.jsonb_build_object('status', 'ready', 'planVersion', 'full-bill-v1', 'month', p_month, 'today', v_today, 'rows', v_rows);
END $$;

COMMIT;

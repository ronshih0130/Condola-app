-- J3 step 2 S1 (MGT-169-AC6 amended, R36-BILL-FULL / R36-BILL-FULL-390): the complete monthly bill, read-only preview.
-- One authoritative SQL planner (app.j32_full_bill_plan) that the S2 writer will reuse unchanged; a service-only read
-- gateway (app.j32_full_bill_preview). Behind billing_previews AND the new full_bill_v1 (seeded OFF).
-- Approved rules (Ron 2026-12-06, Q1–Q11): the move-out day is charged; a part month is monthly rent ÷ 30 × days (both
-- end days counted), rounded once to the currency unit; an electricity period goes in full on the first monthly bill
-- after it ends; an unregistered period is 下期列入 with no amount; 待確認 parts are excluded from totals; the first bill
-- may carry the deposit once per lease; one bill per lease per month (plan §9 Q12 default); a voided month is never
-- regenerated. Missing amounts are NULL, never 0.
-- Q1 edge cases: preview candidates must include every lease for which the planner returns a row, including
-- terminated leases with unknown departure dates and leases whose effective notice extends beyond the contractual end.
-- Q6 edge case: a terminal first bill with no live rent/deposit invoice or deposit receipt leaves the deposit
-- pending confirmation, even if the original month's durable B-008 occurrence still exists.
-- Electricity: legacy run/line state is mutable and `posted` can mean billed, so the planner reads only the new
-- append-only registration snapshot below. Its writer is the S2 Q7 transition; until then nothing writes it.
-- No existing object, grant, policy or data changes. No outbound.

INSERT INTO public.platform_settings(key, value, description)
VALUES ('full_bill_v1', '{"enabled":false,"allowed_org_ids":[]}'::jsonb,
        'J3 step 2 complete monthly bill (rent, electricity, deposit, other charges); default off')
ON CONFLICT (key) DO NOTHING;

-- A confirmed, immutable electricity amount registered for one lease and not yet billed (Q3, Q7, Q14).
CREATE TABLE app.j32_electricity_registrations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  run_id uuid NOT NULL,
  allocation_line_id uuid NOT NULL,
  period_start date NOT NULL CHECK (pg_catalog.isfinite(period_start)),
  period_end date NOT NULL CHECK (pg_catalog.isfinite(period_end)),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 0 AND 1000000000000000),
  currency char(3) NOT NULL REFERENCES public.currencies(code),
  calculation jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(calculation) = 'object'),
  registered_by uuid NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp() CHECK (pg_catalog.isfinite(registered_at)),
  CHECK (period_end >= period_start),
  CONSTRAINT j32_elec_reg_org_id_key UNIQUE (org_id, id),
  CONSTRAINT j32_elec_reg_line_key UNIQUE (org_id, allocation_line_id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id),
  FOREIGN KEY (org_id, run_id) REFERENCES public.utility_allocation_runs(org_id, id),
  FOREIGN KEY (org_id, allocation_line_id) REFERENCES public.utility_allocation_lines(org_id, id)
);
CREATE INDEX j32_elec_reg_lease_idx ON app.j32_electricity_registrations (org_id, lease_id, period_end);
ALTER TABLE app.j32_electricity_registrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.j32_electricity_registrations FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.j32_registration_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'electricity registrations are append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER j32_electricity_registrations_append_only BEFORE UPDATE OR DELETE ON app.j32_electricity_registrations
  FOR EACH ROW EXECUTE FUNCTION app.j32_registration_append_only();
CREATE TRIGGER j32_electricity_registrations_no_truncate BEFORE TRUNCATE ON app.j32_electricity_registrations
  FOR EACH STATEMENT EXECUTE FUNCTION app.j32_registration_append_only();
REVOKE ALL ON FUNCTION app.j32_registration_append_only() FROM PUBLIC, anon, authenticated, service_role;

-- The strict existing flag predicate (b057 DAILY_OPS_FLAG_SQL): org override, global enabled and allowlist, all JSON true.
CREATE FUNCTION app.j32_flag_on(p_org uuid, p_key text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key = p_key
   WHERE o.id = p_org AND o.feature_flags -> p_key = 'true'::jsonb
     AND f.value -> 'enabled' = 'true'::jsonb AND pg_catalog.jsonb_typeof(f.value -> 'allowed_org_ids') = 'array'
     AND f.value -> 'allowed_org_ids' @> pg_catalog.jsonb_build_array(o.id::text))
$$;

/*
 * The plan for one lease and month, or NULL when out of scope (except visible unresolved late electricity).
 * Read only: no insert, update, delete, lock, number or receipt. p_today is the organization's date (move-out notices).
 * Row state: generated (this month's rent is already on a live bill: its stored lines are shown, never re-planned),
 * unsupported (reason; nothing can be generated), ready (parts with state ready make the total).
 */
CREATE FUNCTION app.j32_full_bill_plan(p_org uuid, p_lease uuid, p_month date, p_today date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  l record; v_month_end date; v_end date; v_start date; v_pend date; v_days integer; v_planned date; v_existing record; v_missing_kind text;
  v_place text; v_tenant text; v_payer uuid; v_payers integer; v_reason text; v_due date; v_max integer; v_day integer;
  v_rent bigint; v_rent_basis text; v_live_cover boolean; v_any_dead boolean; v_stop boolean; v_occurrence boolean;
  v_unknown boolean; v_invoices uuid[]; v_parts jsonb := '[]'::jsonb; v_total numeric := 0; v_first boolean;
  v_method text; v_receipt record; v_receipt_rows integer; c record; e record;
  v_past_end boolean; v_late boolean := false;
BEGIN
  IF p_org IS NULL OR p_lease IS NULL OR p_month IS NULL OR p_today IS NULL OR NOT pg_catalog.isfinite(p_month) OR extract(day FROM p_month) <> 1 THEN
    RAISE EXCEPTION 'invalid plan input' USING ERRCODE = '22023';
  END IF;
  v_month_end := (p_month + interval '1 month')::date - 1;
  SELECT x.*, pr.name AS property_name, pr.archived_at AS property_archived, pr.currency AS property_currency, o.environment::text AS environment, u.label AS unit_label, r.label AS room_label,
         coalesce(r.electricity_method, u.electricity_method) AS elec_method
    INTO l
    FROM public.leases x
    JOIN public.organizations o ON o.id = x.org_id
    JOIN public.properties pr ON pr.org_id = x.org_id AND pr.id = x.property_id
    JOIN public.units u ON u.org_id = x.org_id AND u.id = x.unit_id
    LEFT JOIN public.rooms r ON r.org_id = x.org_id AND r.id = x.target_room_id
   WHERE x.org_id = p_org AND x.id = p_lease;
  IF NOT FOUND OR l.property_archived IS NOT NULL OR l.status::text NOT IN ('active', 'ended', 'terminated') OR l.start_date > v_month_end THEN RETURN NULL; END IF;

  -- End evidence (plan §9 Q1 default): the actual move-out, the termination date, the tenant's planned move-out, and
  -- for an ended lease its end date. An active lease past its contractual end with none of these keeps full months.
  SELECT n.planned_on INTO v_planned FROM app.read_effective_move_out_notice(p_org, p_lease, p_today) n;
  v_end := coalesce(l.moved_out_on, l.terminated_on, v_planned, CASE WHEN l.status::text = 'ended' THEN l.end_date END);
  IF l.status::text IN ('ended', 'terminated') AND v_end IS NULL THEN v_reason := 'end_unknown';
  ELSIF v_end IS NOT NULL AND v_end < l.start_date THEN v_reason := 'date_conflict';
  END IF;
  IF v_reason IS NULL AND v_end IS NOT NULL AND v_end < p_month THEN
    IF l.status::text = 'active' AND l.moved_out_on IS NULL AND l.terminated_on IS NULL THEN
      -- An overdue planned move-out is not recorded departure evidence. Never silently omit the active lease.
      v_reason := 'move_out_unconfirmed';
    ELSE
      -- Preserve unresolved registrations after occupancy ends, but never invoice them here.
      IF NOT EXISTS (SELECT 1 FROM app.j32_electricity_registrations g
        WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
          AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)) THEN RETURN NULL; END IF;
      v_reason := 'electricity_after_lease_end';
    END IF;
    v_late := true;
  END IF;
  IF v_reason IS NOT NULL AND NOT v_late THEN v_end := NULL; END IF;  -- unusable end evidence: the row is unsupported; ranges use the month
  -- CoS 2026-12-06 Q1: an active lease past its contractual end with no end evidence keeps full months, and its row says so.
  v_past_end := l.status::text = 'active' AND v_end IS NULL AND l.end_date IS NOT NULL AND l.end_date < v_month_end;
  v_start := greatest(p_month, l.start_date);
  v_pend := CASE WHEN v_end IS NULL THEN v_month_end ELSE least(v_month_end, v_end) END;
  v_days := v_pend - v_start + 1;

  v_place := l.property_name || ' ' || l.unit_label || coalesce(' ' || l.room_label, '');
  SELECT pg_catalog.count(*)::integer, pg_catalog.min(c2.display_name), (pg_catalog.array_agg(c2.id ORDER BY lp.id))[1]
    INTO v_payers, v_tenant, v_payer
    FROM public.lease_parties lp LEFT JOIN public.contacts c2 ON c2.org_id = lp.org_id AND c2.id = lp.contact_id
   WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role = 'primary';
  IF v_payers = 1 AND NOT EXISTS (SELECT 1 FROM public.contacts c3 WHERE c3.org_id = p_org AND c3.id = v_payer
      AND c3.is_tenant AND c3.archived_at IS NULL AND pg_catalog.btrim(c3.display_name) <> '') THEN v_reason := coalesce(v_reason, 'payer_unusable'); END IF;
  IF v_payers <> 1 THEN v_reason := coalesce(v_reason, CASE WHEN v_payers = 0 THEN 'payer_missing' ELSE 'payer_ambiguous' END); v_tenant := CASE WHEN v_payers = 0 THEN NULL ELSE v_tenant END; END IF;

  v_first := NOT EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
                          WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type IN ('rent', 'deposit'))
         AND NOT EXISTS (SELECT 1 FROM app.b008_monthly_rent_occurrences o WHERE o.org_id = p_org AND o.lease_id = p_lease);
  IF v_late THEN
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'pending_confirmation', 'amountMinor', NULL,
      'sourceId', g.id, 'periodStart', g.period_start, 'periodEnd', g.period_end,
      'reasonCode', v_reason, 'calculation', NULL) ORDER BY g.period_start, g.id), '[]'::jsonb)
      INTO v_parts FROM app.j32_electricity_registrations g
      WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
        AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id);
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', v_reason, l.currency, NULL, NULL,
      false, v_end, NULL, v_parts, NULL, NULL, false, v_payer, NULL, l.environment);
  END IF;

  -- Existing rent coverage for the occupied days of this month (Q8, Q11). A move-in rent line without a period covers
  -- the move-in month; any other rent line without a period makes the history unknown.
  v_unknown := EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
     WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type = 'rent'
       AND (il.service_period IS NULL OR pg_catalog.isempty(il.service_period)) AND i.source <> 'move_in');
  WITH rent AS (
    SELECT i.id, i.status::text AS status,
           CASE WHEN il.service_period IS NULL OR pg_catalog.isempty(il.service_period)
                THEN pg_catalog.daterange(pg_catalog.date_trunc('month', l.start_date)::date, ((pg_catalog.date_trunc('month', l.start_date) + interval '1 month')::date), '[)')
                ELSE il.service_period END AS period
      FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
     WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type = 'rent'
       AND (il.service_period IS NOT NULL AND NOT pg_catalog.isempty(il.service_period) OR i.source = 'move_in'))
  SELECT coalesce(pg_catalog.range_agg(period * pg_catalog.daterange(p_month, v_month_end, '[]')) FILTER (WHERE status IN ('open', 'partially_paid', 'paid'))
                  @> pg_catalog.daterange(v_start, v_pend, '[]'), false),
         coalesce(pg_catalog.bool_or(status IN ('void', 'written_off')), false),
         pg_catalog.array_agg(DISTINCT id ORDER BY id) FILTER (WHERE status IN ('open', 'partially_paid', 'paid'))
    INTO v_live_cover, v_any_dead, v_invoices
    FROM rent WHERE period && pg_catalog.daterange(p_month, v_month_end, '[]');
  v_stop := EXISTS (SELECT 1 FROM app.b124_invoice_stops s WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.bill_month = p_month);
  v_occurrence := EXISTS (SELECT 1 FROM app.b008_monthly_rent_occurrences o WHERE o.org_id = p_org AND o.lease_id = p_lease AND o.month_start = p_month);

  -- Historical live coverage in another currency is not a TWD complete bill.
  IF v_live_cover AND EXISTS (SELECT 1 FROM public.invoices i WHERE i.org_id = p_org AND i.id = ANY(v_invoices)
      AND pg_catalog.btrim(i.currency) <> pg_catalog.btrim(l.currency)) THEN
    v_reason := coalesce(v_reason, 'currency_mismatch');
    v_live_cover := false;
  END IF;
  IF v_live_cover AND pg_catalog.btrim(l.currency) = 'TWD' AND NOT v_stop AND NOT v_any_dead AND pg_catalog.cardinality(v_invoices) = 1 AND v_reason IS DISTINCT FROM 'date_conflict' THEN  -- a live bill already carries this month's rent: show it whatever else changed since
    SELECT i.bill_to_contact_id, i.currency, i.due_date, i.source INTO v_existing
      FROM public.invoices i WHERE i.org_id = p_org AND i.id = v_invoices[1];
    -- generated: the stored lines of the live bills carrying this month's rent, grouped into the four columns.
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', k.kind, 'state', 'already_issued', 'amountMinor', k.amount::text, 'sourceId', v_invoices[1], 'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL, 'calculation', NULL) ORDER BY k.ord), '[]'::jsonb),
           coalesce(pg_catalog.sum(k.amount), 0)
      INTO v_parts, v_total
      FROM (SELECT CASE il.charge_type::text WHEN 'rent' THEN 'rent' WHEN 'utility' THEN 'electricity' WHEN 'deposit' THEN 'deposit' ELSE 'other' END AS kind,
                   pg_catalog.min(CASE il.charge_type::text WHEN 'rent' THEN 1 WHEN 'utility' THEN 2 WHEN 'deposit' THEN 3 ELSE 4 END) AS ord,
                   pg_catalog.sum(il.amount_minor::numeric) AS amount
              FROM public.invoice_lines il WHERE il.org_id = p_org AND il.invoice_id = ANY(v_invoices)
             GROUP BY 1) k;
    -- Missing columns stay null. A pilot rent-only invoice never receives a supplement.
    FOREACH v_missing_kind IN ARRAY ARRAY['electricity', 'deposit', 'other'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = v_missing_kind) THEN
        v_parts := v_parts || pg_catalog.jsonb_build_object('kind', v_missing_kind,
          'state', CASE WHEN v_missing_kind = 'electricity' AND l.start_date < p_month
            AND l.elec_method IN ('submeter', 'by_reading', 'even') THEN 'deferred' ELSE 'not_applicable' END,
          'amountMinor', NULL, 'sourceId', NULL, 'periodStart', NULL, 'periodEnd', NULL,
          'reasonCode', CASE WHEN v_missing_kind = 'electricity' AND l.start_date < p_month
            AND l.elec_method IN ('submeter', 'by_reading', 'even') THEN 'bill_already_issued' END,
          'calculation', NULL);
      END IF;
    END LOOP;
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'generated', NULL, v_existing.currency, v_start, v_pend,
      v_existing.source = 'move_in' OR l.start_date >= p_month, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, v_existing.due_date, v_parts, v_total, v_invoices, v_past_end, v_existing.bill_to_contact_id, CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
  END IF;
  IF v_reason IS NULL AND (v_stop OR v_occurrence OR v_any_dead) THEN v_reason := 'voided_month'; END IF;
  IF v_reason IS NULL AND v_unknown THEN v_reason := 'historical_period_unknown'; END IF;
  IF v_reason IS NULL AND EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
       WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type = 'rent' AND i.status::text NOT IN ('void', 'written_off')
         AND (il.service_period && pg_catalog.daterange(p_month, v_month_end, '[]') OR (i.source = 'move_in' AND (il.service_period IS NULL OR pg_catalog.isempty(il.service_period)) AND l.start_date >= p_month))) THEN v_reason := 'coverage_conflict'; END IF;
  IF v_reason IS NULL AND pg_catalog.btrim(l.property_currency) <> pg_catalog.btrim(l.currency) THEN v_reason := 'currency_mismatch'; END IF;
  IF v_reason IS NULL AND l.rent_frequency::text <> 'monthly' THEN v_reason := 'unsupported_frequency'; END IF;
  IF v_reason IS NULL AND pg_catalog.btrim(l.currency) <> 'TWD' THEN v_reason := 'unsupported_currency'; END IF;
  IF v_reason IS NULL AND NOT EXISTS (SELECT 1 FROM public.currencies cc WHERE cc.code = l.currency AND cc.minor_unit = 2 AND cc.display_decimals = 0) THEN
    v_reason := 'invalid_currency_config';
  END IF;
  IF v_reason IS NULL AND l.rent_amount_minor = 0 THEN v_reason := 'zero_rent'; END IF;
  IF v_reason IS NULL AND l.rent_amount_minor % 100 <> 0 THEN v_reason := 'invalid_rent'; END IF;
  IF v_reason IS NULL AND l.start_date >= p_month AND l.first_period_basis IS NOT NULL AND NOT coalesce((
       pg_catalog.jsonb_typeof(l.first_period_basis) = 'object' AND l.first_period_basis ->> 'version' = 'monthly-30-v1'
       AND l.first_period_basis -> 'monthlyRentMinor' = pg_catalog.to_jsonb(l.rent_amount_minor)
       AND l.first_period_basis ->> 'currency' = pg_catalog.btrim(l.currency) AND l.first_period_basis ->> 'startDate' = l.start_date::text
       AND l.first_period_basis ->> 'rentFrequency' = 'monthly'
       AND l.first_period_basis -> 'prorateFirstPeriod' = pg_catalog.to_jsonb(l.prorate_first_period)), false) THEN v_reason := 'stale_basis'; END IF;
  v_max := extract(day FROM v_month_end)::integer;
  v_day := CASE WHEN l.due_day = 31 THEN v_max ELSE l.due_day END;
  v_due := CASE WHEN v_day BETWEEN 1 AND v_max THEN p_month + (v_day - 1) END;
  IF v_reason IS NULL AND v_due IS NULL THEN v_reason := 'due_day_unavailable'; END IF;
  IF v_reason IS NOT NULL THEN
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', v_reason, l.currency, v_start, v_pend,
      v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, NULL, '[]'::jsonb, NULL, NULL, v_past_end, v_payer, CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
  END IF;

  -- Rent (Q1, Q2): a full calendar month is the contractual rent; a part month is rent ÷ 30 × days rounded once to the
  -- whole dollar. A first part month without proration keeps the contractual rent (existing first-period setting).
  IF v_start = p_month AND v_pend = v_month_end THEN v_rent := l.rent_amount_minor; v_rent_basis := 'full_month';
  ELSIF v_pend = v_month_end AND NOT l.prorate_first_period THEN v_rent := l.rent_amount_minor; v_rent_basis := 'first_period_full';
  ELSE v_rent := (pg_catalog.div(l.rent_amount_minor::numeric * v_days + 1500, 3000) * 100)::bigint; v_rent_basis := 'prorated';
  END IF;
  v_parts := pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('kind', 'rent', 'state', 'ready', 'amountMinor', v_rent::text, 'sourceId', l.id,
    'periodStart', v_start, 'periodEnd', v_pend, 'reasonCode', NULL,
    'calculation', pg_catalog.jsonb_build_object('basis', v_rent_basis, 'monthlyMinor', l.rent_amount_minor::text, 'days', v_days, 'denominator', 30)));
  v_total := v_rent;

  -- Electricity (Q3, Q4, Q7, Q14): every confirmed registration whose period ended before this month and that no bill
  -- line has consumed (whatever that bill's status: a voided month is never regenerated), at its registered amount.
  FOR e IN SELECT g.*, ru.status::text AS run_status, al.lease_id AS line_lease, al.run_id AS line_run,
      al.amount_minor AS line_amount, al.bearer::text AS line_bearer, al.posted_invoice_id, al.posted_invoice_line_id,
      al.posted_ledger_transaction_id, al.posted_amount_minor, ru.period_start AS run_start, ru.period_end AS run_end,
      ru.currency AS run_currency, m.utility::text AS utility,
      coalesce(ar.electricity_method, mu.electricity_method) AS line_method FROM app.j32_electricity_registrations g
      JOIN public.utility_allocation_runs ru ON ru.org_id = g.org_id AND ru.id = g.run_id
      JOIN public.utility_allocation_lines al ON al.org_id = g.org_id AND al.id = g.allocation_line_id
      JOIN public.meters m ON m.org_id = ru.org_id AND m.id = ru.meter_id
      JOIN public.units mu ON mu.org_id = m.org_id AND mu.id = m.unit_id
      LEFT JOIN public.rooms ar ON ar.org_id = al.org_id AND ar.id = al.room_id
     WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
       AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)
     ORDER BY g.period_start, g.id
  LOOP
    IF e.run_status NOT IN ('approved', 'posted') OR e.line_lease IS DISTINCT FROM p_lease OR e.run_id <> e.line_run
       OR e.line_bearer <> 'tenant' OR e.utility <> 'electricity'
       OR NOT coalesce(e.line_method IN ('submeter', 'by_reading', 'even'), false)
       OR e.line_amount <> e.amount_minor OR e.period_start <> e.run_start OR e.period_end <> e.run_end
       OR pg_catalog.btrim(e.currency) <> pg_catalog.btrim(l.currency) OR pg_catalog.btrim(e.run_currency) <> pg_catalog.btrim(e.currency)
       OR e.posted_invoice_id IS NOT NULL OR e.posted_invoice_line_id IS NOT NULL
       OR e.posted_ledger_transaction_id IS NOT NULL OR e.posted_amount_minor IS NOT NULL THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'pending_confirmation', 'amountMinor', NULL, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', 'electricity_changed', 'calculation', NULL);
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'ready', 'amountMinor', e.amount_minor::text, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', NULL, 'calculation', e.calculation || pg_catalog.jsonb_build_object('allocationLineId', e.allocation_line_id, 'runId', e.run_id));
      v_total := v_total + e.amount_minor;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'electricity') THEN
    v_method := l.elec_method;
    IF EXISTS (SELECT 1 FROM public.meters m WHERE m.org_id = p_org AND m.unit_id = l.unit_id
        AND (m.room_id IS NULL OR m.room_id = l.target_room_id) AND m.utility = 'electricity' AND m.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.meters m WHERE m.org_id = p_org AND m.unit_id = l.unit_id
        AND (m.room_id IS NULL OR m.room_id = l.target_room_id) AND m.utility = 'electricity' AND m.archived_at IS NULL AND m.payer = 'tenant')
    THEN v_method := NULL; END IF;
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity',
      'state', CASE WHEN l.start_date >= p_month OR v_method IS NULL OR v_method NOT IN ('submeter', 'by_reading', 'even') THEN 'not_applicable' ELSE 'deferred' END,
      'amountMinor', NULL, 'sourceId', NULL, 'periodStart', NULL, 'periodEnd', NULL,
      'reasonCode', CASE WHEN l.start_date >= p_month THEN 'moved_in_this_month'
                         WHEN v_method IS NULL OR v_method NOT IN ('submeter', 'by_reading', 'even') THEN 'not_tenant_metered'
                         ELSE 'not_registered' END, 'calculation', NULL);
  END IF;

  -- Deposit (Q6): only on the lease's first bill, once, and never when money was already received for it.
  IF v_first AND l.deposit_amount_minor > 0 THEN
    SELECT * INTO v_receipt FROM app.b011_receipt_total(p_org, p_lease);
    SELECT pg_catalog.count(*)::integer INTO v_receipt_rows FROM app.deposit_receipts dr WHERE dr.org_id = p_org AND dr.lease_id = p_lease;
    IF EXISTS (SELECT 1 FROM app.deposit_receipt_heads h JOIN app.deposit_receipts dr
      ON (dr.org_id, dr.lease_id, dr.receipt_id, dr.id) = (h.org_id, h.lease_id, h.receipt_id, h.current_revision_id)
      WHERE h.org_id = p_org AND h.lease_id = p_lease AND dr.event_type = 'receipt'
        AND (pg_catalog.btrim(dr.currency) <> pg_catalog.btrim(l.currency) OR dr.minor_unit <> 2)) THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'pending_confirmation', 'amountMinor', NULL,
        'sourceId', l.id, 'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', 'deposit_receipts_exist',
        'calculation', pg_catalog.jsonb_build_object('receiptRevision', v_receipt.revision));
    ELSIF v_receipt_rows = 0 THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'ready', 'amountMinor', l.deposit_amount_minor::text, 'sourceId', l.id,
        'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL,
        'calculation', pg_catalog.jsonb_build_object('agreedMinor', l.deposit_amount_minor::text,
          'months', CASE WHEN l.deposit_months IS NOT NULL AND l.deposit_months > 0 AND l.deposit_months = pg_catalog.trunc(l.deposit_months)
                              AND l.rent_amount_minor::numeric * l.deposit_months = l.deposit_amount_minor THEN l.deposit_months::integer END,
          'receiptRevision', v_receipt.revision));
      v_total := v_total + l.deposit_amount_minor;
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit',
        'state', CASE WHEN v_receipt.amount >= l.deposit_amount_minor THEN 'not_applicable' ELSE 'pending_confirmation' END,
        'amountMinor', NULL, 'sourceId', l.id, 'periodStart', NULL, 'periodEnd', NULL,
        'reasonCode', CASE WHEN v_receipt.amount >= l.deposit_amount_minor THEN 'deposit_received' ELSE 'deposit_receipts_exist' END,
        'calculation', pg_catalog.jsonb_build_object('receiptRevision', v_receipt.revision));
    END IF;
  ELSIF NOT v_first AND l.deposit_amount_minor > 0
    AND EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
      WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type IN ('rent', 'deposit') AND i.status::text IN ('void', 'written_off'))
    AND NOT EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
      WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type IN ('rent', 'deposit') AND i.status::text NOT IN ('void', 'written_off'))
    AND NOT EXISTS (SELECT 1 FROM app.deposit_receipts dr WHERE dr.org_id = p_org AND dr.lease_id = p_lease) THEN
    -- Only terminal rent/deposit history and no receipt: flag the unresolved deposit even if a B-008 occurrence
    -- survives the void. Never charge it automatically.
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'pending_confirmation', 'amountMinor', NULL,
      'sourceId', l.id, 'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', 'first_bill_voided', 'calculation', NULL);
  ELSE
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'not_applicable', 'amountMinor', NULL, 'sourceId', NULL,
      'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', CASE WHEN v_first THEN 'no_deposit' ELSE 'not_first_bill' END, 'calculation', NULL);
  END IF;

  -- Other charges (Q5): a tenant add-on with a fixed, unarchived add-on rule in the lease currency, monthly or one time,
  -- for a full month. Anything else the planner cannot price is 待確認 (excluded from the total), never a guess.
  FOR c IN SELECT ch.*, f.purpose::text AS f_purpose, f.kind::text AS f_kind, f.currency AS f_currency, f.fixed_amount_minor,
             f.minimum_minor, f.maximum_minor, f.archived_at AS f_archived, f.name AS f_name
             FROM public.lease_charges ch LEFT JOIN public.fee_rules f ON f.org_id = ch.org_id AND f.id = ch.fee_rule_id
            WHERE ch.org_id = p_org AND ch.lease_id = p_lease AND ch.charge_type = 'add_on'
              AND ch.start_date <= v_pend AND (ch.end_date IS NULL OR ch.end_date >= v_start)
            ORDER BY ch.start_date, ch.id
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = p_org AND il.lease_charge_id = c.id
                           AND (c.frequency::text = 'one_time' OR il.service_period && pg_catalog.daterange(p_month, v_month_end, '[]')));
    IF NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = p_org AND il.lease_charge_id = c.id
        AND (il.service_period IS NULL OR pg_catalog.isempty(il.service_period)))
       AND c.frequency::text IN ('monthly', 'one_time') AND c.fee_rule_id IS NOT NULL AND c.meter_id IS NULL
       AND c.f_purpose = 'add_on' AND c.f_kind = 'fixed' AND c.f_archived IS NULL AND pg_catalog.btrim(c.f_currency) = pg_catalog.btrim(l.currency)
       AND c.fixed_amount_minor IS NOT NULL AND c.minimum_minor IS NULL AND c.maximum_minor IS NULL
       AND (c.frequency::text = 'one_time' OR (c.start_date <= v_start AND (c.end_date IS NULL OR c.end_date >= v_pend)
            AND v_start = p_month AND v_pend = v_month_end)) THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'other', 'state', 'ready', 'amountMinor', c.fixed_amount_minor::text, 'sourceId', c.id,
        'periodStart', CASE WHEN c.frequency::text = 'monthly' THEN v_start END, 'periodEnd', CASE WHEN c.frequency::text = 'monthly' THEN v_pend END,
        'reasonCode', NULL, 'calculation', pg_catalog.jsonb_build_object('label', coalesce(nullif(pg_catalog.btrim(c.description), ''), c.f_name), 'frequency', c.frequency::text,
          'ruleId', c.fee_rule_id));
      v_total := v_total + c.fixed_amount_minor;
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'other', 'state', 'pending_confirmation', 'amountMinor', NULL, 'sourceId', c.id,
        'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', 'charge_unverified',
        'calculation', pg_catalog.jsonb_build_object('label', coalesce(nullif(pg_catalog.btrim(c.description), ''), c.f_name)));
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'other') THEN
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'other', 'state', 'not_applicable', 'amountMinor', NULL, 'sourceId', NULL,
      'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL, 'calculation', NULL);
  END IF;
  IF v_total > 9223372036854775807::numeric THEN
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', 'amount_out_of_range', l.currency, v_start, v_pend,
      v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, NULL, '[]'::jsonb, NULL, NULL, v_past_end, v_payer,
      CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
  END IF;
  RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'ready', NULL, l.currency, v_start, v_pend,
    v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, v_due, v_parts, v_total, NULL, v_past_end, v_payer, CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
END $$;

-- The versioned row and its digest: sha256 over the canonical jsonb text of everything material (no timestamps).
CREATE FUNCTION app.j32_plan_row(p_org uuid, p_month date, p_lease uuid, p_property uuid, p_place text, p_tenant text, p_state text,
  p_reason text, p_currency text, p_start date, p_end date, p_first boolean, p_move_out date, p_due date, p_parts jsonb,
  p_total numeric, p_invoices uuid[], p_past_end boolean, p_payer uuid, p_move_in date, p_env text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE body jsonb;
BEGIN
  body := pg_catalog.jsonb_build_object('planVersion', 'full-bill-v1', 'orgId', p_org, 'environment', p_env, 'month', p_month, 'leaseId', p_lease, 'propertyId', p_property,
    'place', p_place, 'tenant', p_tenant, 'payerId', p_payer, 'state', p_state, 'reason', p_reason, 'currency', pg_catalog.btrim(p_currency),
    'periodStart', p_start, 'periodEnd', p_end, 'firstBill', p_first, 'moveInDate', p_move_in,
    'moveOutDate', p_move_out, 'dueDate', p_due, 'pastEndDate', p_past_end, 'parts', p_parts,
    'totalMinor', CASE WHEN p_state = 'unsupported' OR p_total IS NULL THEN NULL ELSE p_total::text END,
    'existingInvoiceIds', CASE WHEN p_invoices IS NULL THEN '[]'::jsonb ELSE pg_catalog.to_jsonb(p_invoices) END);
  RETURN body || pg_catalog.jsonb_build_object('digest', CASE WHEN p_state = 'ready'
    THEN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(body::text, 'UTF8')), 'hex') END);
END $$;

/*
 * 帳單預覽 (complete): P-ADM / P-ACC with effective stmt.generate, pinned org and env, the env/live tuple, a live
 * session that is the signed-in user, an active unpaused member; then billing_previews AND full_bill_v1. Read only,
 * no row locks: one snapshot for every lease (the caller runs it REPEATABLE READ READ ONLY).
 */
CREATE FUNCTION app.j32_full_bill_preview(p_org uuid, p_live uuid, p_env text, p_session uuid, p_month date) RETURNS jsonb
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
    FROM (SELECT app.j32_full_bill_plan(p_org, x.id, p_month, v_today) AS plan
            FROM pg_catalog.unnest(v_candidates) AS x(id)) p
   WHERE p.plan IS NOT NULL;
  RETURN pg_catalog.jsonb_build_object('status', 'ready', 'planVersion', 'full-bill-v1', 'month', p_month, 'today', v_today, 'rows', v_rows);
END $$;

REVOKE ALL ON FUNCTION app.j32_flag_on(uuid, text), app.j32_full_bill_plan(uuid, uuid, date, date),
  app.j32_plan_row(uuid, date, uuid, uuid, text, text, text, text, text, date, date, boolean, date, date, jsonb, numeric, uuid[], boolean, uuid, date, text),
  app.j32_full_bill_preview(uuid, uuid, text, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.j32_full_bill_preview(uuid, uuid, text, uuid, date) TO service_role;

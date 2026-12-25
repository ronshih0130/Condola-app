-- MGT-228 (CoS 2026-12-23): what an issued owner report couldn't deduct, cost by cost, for the company's staff. It only reads. No amount, balance
-- or stored report changes. The app works out what is left after a correction (src/server/report-left-over-rules.ts), like for the correction itself.
-- An older app calls none of this.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One row for each issued report: of a month, one report, or those that hold one of these expenses. `older`: the report didn't keep what it
-- deducted. `report`: only when one of its expenses was corrected. For expenses only what the caller needs: of a report without a correction
-- just their own lines, and only those that have something left.
CREATE FUNCTION app.owner_report_left_over(p_org uuid, p_month date, p_statement uuid, p_expenses uuid[]) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.view');
  IF num_nonnulls(p_month, p_statement, p_expenses) <> 1 THEN RAISE EXCEPTION 'One of month, report or expenses' USING ERRCODE = '22023'; END IF;
  RETURN QUERY
    -- The reports first, once: everything below runs per report, whatever the planner knows about the tables.
    WITH picked AS MATERIALIZED (
      SELECT s.id FROM public.owner_statements s WHERE s.org_id = p_org AND s.status = 'issued' AND p_expenses IS NULL AND (s.id = p_statement OR s.period_start = p_month)
      UNION SELECT o.statement_id FROM app.owner_statement_offsets o WHERE o.org_id = p_org AND o.expense_id = ANY (p_expenses)
      UNION SELECT d.statement_id FROM app.expense_corrections c JOIN app.expense_correction_differences d ON d.org_id = c.org_id AND d.correction_id = c.id
        WHERE c.org_id = p_org AND c.expense_id = ANY (p_expenses)
      UNION SELECT l.statement_id FROM public.owner_statement_lines l WHERE l.org_id = p_org AND l.expense_id = ANY (p_expenses))
    SELECT jsonb_build_object('id', st.id, 'month', to_char(st.period_start, 'YYYY-MM'), 'ownerId', st.owner_contact_id, 'currency', btrim(st.currency::text),
      'older', kept.older, 'held', to_jsonb(held.ids), 'lines', coalesce(line.items, '[]'::jsonb),
      'report', CASE WHEN fixed.any THEN (SELECT jsonb_build_object('month', r->'month', 'right', r->'right', 'deducted', r->'deducted', 'waiting', r->'waiting',
          -- What the corrections since couldn't take on the report they stand on, the latest first.
          'short', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.expense_id, 'amount', (d.amount_minor - coalesce(z.amount_minor, 0) - h.applied_minor)::text) ORDER BY d.seq DESC), '[]'::jsonb)
             FROM app.expense_correction_differences d JOIN app.expense_corrections c ON c.org_id = d.org_id AND c.id = d.correction_id
             JOIN LATERAL app.expense_correction_on_report(d.org_id, d.id) h ON h.statement_id IS NOT NULL
             LEFT JOIN app.expense_correction_settlements z ON z.org_id = d.org_id AND z.difference_id = d.id
            WHERE d.org_id = st.org_id AND d.statement_id = st.id AND d.amount_minor - coalesce(z.amount_minor, 0) > h.applied_minor))
        FROM app.expense_correction_report(p_org, st.id) r) END)
    FROM picked JOIN public.owner_statements st ON st.org_id = p_org AND st.id = picked.id
    LEFT JOIN LATERAL (SELECT v.id, v.created_at FROM app.b014_statement_versions v WHERE v.org_id = st.org_id AND v.statement_id = st.id
      ORDER BY v.version_no DESC LIMIT 1) latest ON true
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM app.expense_correction_differences d WHERE d.org_id = st.org_id AND d.statement_id = st.id) AS any) fixed
    CROSS JOIN LATERAL (SELECT NOT EXISTS (SELECT 1 FROM app.owner_statement_offsets f WHERE f.org_id = st.org_id AND f.statement_id = st.id
      AND f.version_id IS NOT DISTINCT FROM latest.id AND f.expense_id IS NULL) AS older) kept
    CROSS JOIN LATERAL (SELECT ARRAY(
      SELECT o.expense_id FROM app.owner_statement_offsets o WHERE o.org_id = st.org_id AND o.statement_id = st.id AND o.version_id IS NOT DISTINCT FROM latest.id AND o.expense_id = ANY (p_expenses)
      UNION SELECT c.expense_id FROM app.expense_correction_differences d JOIN app.expense_corrections c ON c.org_id = d.org_id AND c.id = d.correction_id
        WHERE fixed.any AND d.org_id = st.org_id AND d.statement_id = st.id AND c.expense_id = ANY (p_expenses)
      UNION SELECT l.expense_id FROM public.owner_statement_lines l WHERE kept.older AND l.org_id = st.org_id AND l.statement_id = st.id AND l.expense_id = ANY (p_expenses)) AS ids) held
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('expenseId', x.expense_id, 'property', coalesce(pr.name, ''), 'unit', u.label, 'name', coalesce(nullif(btrim(e.description), ''), e.category, ''),
          'date', e.incurred_on, 'bill', e.period_end IS NOT NULL, 'utility', coalesce(cat.name = 'utility', false), 'assessed', x.assessed::text, 'applied', x.applied::text)
          -- The order of the deductions: the fee, utilities, the others, and each by date (statement-offsets.ts).
          ORDER BY x.expense_id IS NOT NULL, cat.name IS DISTINCT FROM 'utility', e.incurred_on, x.expense_id) AS items
        FROM (SELECT o.expense_id, o.assessed_minor AS assessed, o.applied_minor AS applied FROM app.owner_statement_offsets o
               WHERE o.org_id = st.org_id AND o.statement_id = st.id AND o.version_id IS NOT DISTINCT FROM latest.id
                 AND (p_expenses IS NULL OR fixed.any OR o.expense_id = ANY (p_expenses) AND o.assessed_minor > o.applied_minor)
              -- An expense that a correction put on this report without it having been there.
              UNION ALL SELECT DISTINCT c.expense_id, 0::bigint, 0::bigint FROM app.expense_correction_differences d
                JOIN app.expense_corrections c ON c.org_id = d.org_id AND c.id = d.correction_id
               WHERE fixed.any AND d.org_id = st.org_id AND d.statement_id = st.id AND NOT EXISTS (SELECT 1 FROM app.owner_statement_offsets o WHERE o.org_id = st.org_id
                 AND o.statement_id = st.id AND o.version_id IS NOT DISTINCT FROM latest.id AND o.expense_id = c.expense_id)) x
        LEFT JOIN public.expenses e ON e.org_id = st.org_id AND e.id = x.expense_id
        LEFT JOIN public.properties pr ON pr.org_id = e.org_id AND pr.id = e.property_id
        LEFT JOIN public.units u ON u.org_id = e.org_id AND u.id = e.unit_id
        LEFT JOIN LATERAL (SELECT app.expense_correction_category(e.org_id, e.id, coalesce(latest.created_at, st.issued_at)) AS name WHERE e.id IS NOT NULL) cat ON true) line ON NOT kept.older
   WHERE st.status = 'issued' AND (p_expenses IS NULL OR cardinality(held.ids) > 0 AND (kept.older OR fixed.any OR line.items IS NOT NULL))
   ORDER BY st.period_start, st.id;
END $$;
REVOKE ALL ON FUNCTION app.owner_report_left_over(uuid, date, uuid, uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owner_report_left_over(uuid, date, uuid, uuid[]) TO authenticated;

-- MGT-228-AC8, for the preview: the bills of these homes that the company collects, due by this day and not confirmed as paid in full. A payment
-- that a tenant reported counts only once it is confirmed, and a deposit never pays a bill.
CREATE FUNCTION app.owner_report_unpaid_bills(p_org uuid, p_properties uuid[], p_currency text, p_until date) RETURNS TABLE (lines jsonb, paid text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.view');
  RETURN QUERY
    -- The open bills first, then who collects: once per lease.
    WITH open_bills AS MATERIALIZED (
      SELECT i.org_id, i.id, i.lease_id FROM public.leases le JOIN public.invoices i ON i.org_id = le.org_id AND i.lease_id = le.id
       WHERE le.org_id = p_org AND le.property_id = ANY (p_properties) AND i.currency::text = p_currency AND i.status IN ('open','partially_paid') AND i.due_date <= p_until),
    collected AS MATERIALIZED (
      SELECT b.lease_id FROM (SELECT DISTINCT o.lease_id FROM open_bills o) b
       WHERE coalesce((SELECT c.collector FROM app.m176_lease_collector(p_org, b.lease_id) c LIMIT 1), 'management') <> 'owner')
    SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('charge_type', l.charge_type, 'amount_minor', l.amount_minor::text, 'description', l.description) ORDER BY l.line_no, l.id), '[]'::jsonb)
              FROM public.invoice_lines l WHERE l.org_id = i.org_id AND l.invoice_id = i.id),
           (SELECT coalesce(sum(a.amount_minor), 0)::text FROM public.payment_allocations a JOIN public.payments p ON p.org_id = a.org_id AND p.id = a.payment_id
             WHERE a.org_id = i.org_id AND a.invoice_id = i.id AND p.status = 'confirmed' AND NOT p.is_deposit)
      FROM open_bills i JOIN collected c ON c.lease_id = i.lease_id;
END $$;
REVOKE ALL ON FUNCTION app.owner_report_unpaid_bills(uuid, uuid[], text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owner_report_unpaid_bills(uuid, uuid[], text, date) TO authenticated;
COMMIT;

-- MGT-182-AC6/AC9 (CoS and Design, 2026-12-23): before a month is closed, find the owner reports that no longer match the books.
-- Example: the November report counts a payment that was reversed in December. The month waits until that report is corrected.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The reports nobody could read when the month was closed, which the person who closed it confirmed: [{"owner": id, "month": "YYYY-MM"}].
-- And the reports of that month nobody could make, because the one before can't be corrected: [{"owner": id, "name": the owner's name then,
-- "month": "YYYY-MM", "before": "YYYY-MM"}]. Who and when are closed_by and created_at of the same row. Both are empty for every other close.
ALTER TABLE public.month_closes ADD COLUMN unread_reports jsonb, ADD COLUMN missing_reports jsonb,
  ADD CONSTRAINT month_closes_missing_reports_check CHECK (missing_reports IS NULL OR (jsonb_typeof(missing_reports) = 'array' AND missing_reports <> '[]'::jsonb)),
  ADD CONSTRAINT month_closes_unread_reports_check CHECK (unread_reports IS NULL OR (jsonb_typeof(unread_reports) = 'array' AND unread_reports <> '[]'::jsonb));

-- One row per issued report up to month p_through that needs a look, and nothing for the others. It changes nothing.
--   unreadable  its stored figures can't be read, so nobody knows whether it still fits
--   payment     it counts a payment that has been reversed
--   transfer    the transfers to the owner in that month add up to another amount now
--   opening     the report before it was corrected, or made later, and closes with another amount
--   recheck     a bill it counts a payment for has another payment that was reversed, so its own payment may pay for something else now. Only the
--               calculation can tell; `receipts` holds what the report says, for that comparison. Null for the others.
-- corrected: the report has a corrected version. Only such a report can be corrected again while it can't be read (MGT-27).
-- Reports from before their details were kept are compared by their opening balance only.
CREATE FUNCTION app.owner_report_changes(p_org uuid, p_through date)
RETURNS TABLE (statement_id uuid, owner_contact_id uuid, currency text, period_start date, problem text, corrected boolean, receipts jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT coalesce(current_setting('app.active_org_id', true) = p_org::text
      AND app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[])
      AND 'stmt.view' = ANY (app.b017_effective((SELECT coalesce(o.live_org_id, o.id) FROM public.organizations o WHERE o.id = p_org), auth.uid())), false)
    OR row_security_active('public.owner_statements'::regclass)
    OR row_security_active('app.b014_statement_versions'::regclass)
    OR row_security_active('app.owner_statement_details'::regclass)
    OR row_security_active('public.payments'::regclass)
    OR row_security_active('public.payment_allocations'::regclass)
    OR row_security_active('public.ledger_entries'::regclass)
    OR row_security_active('public.ledger_transactions'::regclass) THEN
    RAISE EXCEPTION 'Owner reports unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH reports AS MATERIALIZED (
    -- What each report says now, read like app.statement_document: its latest version, else the original.
    SELECT s.id, s.owner_contact_id, s.currency, s.period_start, s.period_end, d.detail, v.id IS NOT NULL AS corrected,
           CASE WHEN d.detail IS NOT NULL THEN d.detail->'snapshot'
             ELSE jsonb_build_object('opening_minor', s.opening_balance_minor::text, 'closing_minor', s.closing_balance_minor::text) END AS says,
           CASE WHEN d.detail IS NULL THEN v.id IS NULL
             ELSE (d.detail->>'owner_contact_id' = s.owner_contact_id::text AND d.detail->'snapshot'->>'statement_id' = s.id::text
               AND d.detail->'snapshot'->>'currency' = s.currency::text AND d.detail->'snapshot'->>'period_start' = s.period_start::text
               AND d.detail->'snapshot'->>'period_end' = s.period_end::text AND (v.id IS NULL OR d.detail->'snapshot' = v.snapshot)) IS TRUE END AS readable
      FROM public.owner_statements s
      LEFT JOIN LATERAL (SELECT x.id, x.snapshot FROM app.b014_statement_versions x WHERE x.org_id = s.org_id AND x.statement_id = s.id
        ORDER BY x.version_no DESC LIMIT 1) v ON true
      LEFT JOIN app.owner_statement_details d ON d.org_id = s.org_id AND d.statement_id = s.id AND d.version_id IS NOT DISTINCT FROM v.id
     WHERE s.org_id = p_org AND s.status = 'issued' AND s.period_start <= p_through
  ), chained AS (
    SELECT r.*, lag(r.readable) OVER earlier AS prior_readable, lag(r.says->>'closing_minor') OVER earlier AS prior_closing
      FROM reports r WINDOW earlier AS (PARTITION BY r.owner_contact_id, r.currency ORDER BY r.period_end, r.id)
  ), checked AS (
    SELECT c.id, c.owner_contact_id, c.currency::text AS currency, c.period_start, c.corrected, c.detail, CASE
        WHEN NOT c.readable THEN 'unreadable'
        WHEN c.detail IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.detail->'receipts') r
          JOIN public.payments p ON p.org_id = p_org AND p.id = (r->>'payment_id')::uuid AND p.status = 'reversed') THEN 'payment'
        WHEN c.detail IS NOT NULL AND (c.says->>'payouts_minor')::numeric <> (
          SELECT coalesce(sum(e.amount_minor), 0) FROM public.ledger_transactions t
            JOIN public.ledger_entries e ON e.org_id = t.org_id AND e.transaction_id = t.id
           WHERE t.org_id = p_org AND t.source_table = 'b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')
             AND t.currency = c.currency AND e.currency = t.currency AND e.account = 'owner_payable' AND e.contact_id = c.owner_contact_id
             AND t.effective_date BETWEEN c.period_start AND c.period_end) THEN 'transfer'
        WHEN c.prior_readable AND c.prior_closing::numeric <> (c.says->>'opening_minor')::numeric THEN 'opening'
        WHEN c.detail IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.detail->'receipts') r
          JOIN public.payment_allocations a ON a.org_id = p_org AND a.invoice_id = (r->>'invoice_id')::uuid
          JOIN public.payments p ON p.org_id = p_org AND p.id = a.payment_id AND p.status = 'reversed') THEN 'recheck' END AS problem
      FROM chained c
  )
  SELECT k.id, k.owner_contact_id, k.currency, k.period_start, k.problem, k.corrected, CASE WHEN k.problem = 'recheck' THEN k.detail->'receipts' END
    FROM checked k WHERE k.problem IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION app.owner_report_changes(uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owner_report_changes(uuid, date) TO authenticated;
COMMIT;

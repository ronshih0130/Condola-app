/** The three statements of 月結 as they were before each read only the rows it needs: the month's money, the state of the month with the
 * earliest month that is still open, and the month the page opens. For comparison in month-close-own-bills.integration.test.ts only. */
export const MONTH_CLOSE_BEFORE = {
  totals: `WITH selected AS (
  SELECT i.id,i.invoice_number,i.lease_id,i.currency,i.status,i.total_minor,i.paid_minor,i.balance_minor
    FROM public.invoices i
   WHERE i.org_id=$1 AND i.period_start >= $2::date AND i.period_start < $2::date + interval '1 month'
), bills AS (
  SELECT * FROM selected WHERE status IN ('open','partially_paid','paid') OR $3::boolean AND status='written_off'
), allocated AS (
  SELECT a.invoice_id,sum(a.amount_minor) AS confirmed,
         bool_or(p.currency<>i.currency OR p.lease_id<>i.lease_id) AS invalid
    FROM bills i JOIN public.payment_allocations a ON a.org_id=$1 AND a.invoice_id=i.id
    JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.status='confirmed'
   GROUP BY a.invoice_id
), reviewed AS (
  -- MGT-157-AC15, $3 lease_end_invoices: of a written-off bill, what was received before stays in its month, as billed and as confirmed.
  SELECT i.currency, CASE WHEN i.status='written_off' THEN a.confirmed ELSE i.total_minor END AS billed, coalesce(a.confirmed,0) AS confirmed,
       CASE WHEN i.status IN ('open','partially_paid') THEN i.balance_minor ELSE 0 END AS outstanding,
       CASE WHEN i.status<>'written_off' AND (a.invalid
         OR i.paid_minor<>coalesce(a.confirmed,0) OR i.balance_minor<0
         OR (i.status='paid' AND (i.balance_minor<>0 OR i.total_minor<=0))
         OR (i.status='open' AND i.paid_minor<>0)
         OR (i.status='partially_paid' AND (i.paid_minor=0 OR i.balance_minor=0)))
         THEN i.invoice_number END AS issue
  FROM bills i LEFT JOIN allocated a ON a.invoice_id=i.id
  WHERE i.status<>'written_off' OR a.confirmed>0
  UNION ALL
  -- Drafts require review. B-124 written_off and void are terminal: neither holds up a close.
  SELECT currency,0,0,0,invoice_number FROM selected
   WHERE status = 'draft'
)
SELECT currency::text, sum(billed)::text AS billed, sum(confirmed)::text AS confirmed,
       sum(outstanding)::text AS open,
       coalesce(array_agg(issue ORDER BY issue) FILTER (WHERE issue IS NOT NULL), '{}'::text[]) AS issues
  FROM reviewed GROUP BY currency ORDER BY currency`,
  state: `SELECT to_char((SELECT min(created_at) FROM public.month_closes
                       WHERE org_id=o.id AND period_month >= $2::date)
                    AT TIME ZONE o.timezone, 'YYYY-MM-DD HH24:MI') AS "closedAt",
            ($2::date + interval '1 month')::date > (CURRENT_TIMESTAMP AT TIME ZONE o.timezone)::date AS "notEnded",
            (SELECT to_char(min(m.period), 'YYYY-MM') FROM (SELECT date_trunc('month', i.period_start)::date AS period
    FROM public.invoices i WHERE i.org_id=o.id AND i.status NOT IN ('void','written_off') AND i.period_start IS NOT NULL
  UNION SELECT date_trunc('month', coalesce(e.report_month, e.incurred_on))::date
    FROM public.expenses e WHERE e.org_id=o.id AND e.status NOT IN ('void','rejected')
  UNION SELECT date_trunc('month', coalesce(p.report_month, p.paid_on))::date
    FROM public.payments p WHERE p.org_id=o.id AND p.status='confirmed' AND NOT p.is_deposit AND p.paid_on IS NOT NULL
  UNION SELECT date_trunc('month', t.effective_date)::date
    FROM public.ledger_transactions t WHERE t.org_id=o.id AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')) m
              WHERE m.period < $2::date AND NOT EXISTS (SELECT 1 FROM public.month_closes mc WHERE mc.org_id=o.id AND mc.period_month >= m.period)) AS earlier
       FROM public.organizations o WHERE o.id=$1`,
  first: `WITH cal AS (
    SELECT date_trunc('month', (coalesce($2::timestamptz, CURRENT_TIMESTAMP) AT TIME ZONE o.timezone)::date)::date AS this_month
      FROM public.organizations o WHERE o.id=$1::uuid
  ), money AS (SELECT m.period FROM (SELECT date_trunc('month', i.period_start)::date AS period
    FROM public.invoices i WHERE i.org_id=$1::uuid AND i.status NOT IN ('void','written_off') AND i.period_start IS NOT NULL
  UNION SELECT date_trunc('month', coalesce(e.report_month, e.incurred_on))::date
    FROM public.expenses e WHERE e.org_id=$1::uuid AND e.status NOT IN ('void','rejected')
  UNION SELECT date_trunc('month', coalesce(p.report_month, p.paid_on))::date
    FROM public.payments p WHERE p.org_id=$1::uuid AND p.status='confirmed' AND NOT p.is_deposit AND p.paid_on IS NOT NULL
  UNION SELECT date_trunc('month', t.effective_date)::date
    FROM public.ledger_transactions t WHERE t.org_id=$1::uuid AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')) m, cal WHERE m.period < cal.this_month)
  SELECT to_char(coalesce(
    (SELECT min(money.period) FROM money WHERE NOT EXISTS (SELECT 1 FROM public.month_closes mc WHERE mc.org_id=$1::uuid AND mc.period_month >= money.period)),
    CASE WHEN EXISTS (SELECT 1 FROM money)
           OR EXISTS (SELECT 1 FROM public.month_closes mc WHERE mc.org_id=$1::uuid AND mc.period_month < cal.this_month)
      THEN cal.this_month - interval '1 month' END), 'YYYY-MM') AS month
  FROM cal`,
};

/** Which owner reports are due and not made, as the statement was before it read step by step (owner-report-check.ts). For comparison in
 * owner-reports-missing.integration.test.ts only. */
export const REPORTS_MISSING_BEFORE = `WITH money AS MATERIALIZED (
    SELECT p.property_id, p.currency, date_trunc('month', p.paid_on::timestamp)::date AS period, NULL::date AS day FROM public.payments p
     WHERE p.org_id=$1 AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month IS NULL AND p.paid_on < $2::date
       AND EXISTS (SELECT 1 FROM public.payment_allocations a WHERE a.org_id=p.org_id AND a.payment_id=p.id AND a.amount_minor>0)
    UNION SELECT p.property_id, p.currency, p.report_month, p.paid_on FROM public.payments p
     WHERE p.org_id=$1 AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month < $2::date
       AND EXISTS (SELECT 1 FROM public.payment_allocations a WHERE a.org_id=p.org_id AND a.payment_id=p.id AND a.amount_minor>0)
    UNION SELECT property_id, currency, date_trunc('month', incurred_on::timestamp)::date, NULL::date FROM public.expenses
     WHERE org_id=$1 AND status IN ('approved','posted') AND bill_to = 'owner' AND report_month IS NULL AND incurred_on < $2::date
    UNION SELECT property_id, currency, report_month, incurred_on FROM public.expenses
     WHERE org_id=$1 AND status IN ('approved','posted') AND bill_to = 'owner' AND report_month < $2::date
  ), due AS (
    SELECT po.owner_contact_id AS owner, m.currency, m.period FROM money m
      JOIN public.property_owners po ON po.org_id=$1 AND po.property_id=m.property_id
     WHERE CASE WHEN m.day IS NULL THEN app.owned_in_month(po.effective_from, po.effective_to, m.period)
       ELSE po.owner_contact_id IN (SELECT app.property_owners_on($1, m.property_id, m.day)) END
    UNION SELECT moved.owner, moved.currency, moved.period FROM (
      SELECT e.contact_id AS owner, t.currency, date_trunc('month', t.effective_date::timestamp)::date AS period
        FROM public.ledger_transactions t JOIN public.ledger_entries e ON e.org_id=t.org_id AND e.transaction_id=t.id
       WHERE t.org_id=$1 AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal') AND t.effective_date < $2::date
         AND e.account='owner_payable' AND e.currency=t.currency GROUP BY 1,2,3 HAVING sum(e.amount_minor)<>0) moved
     WHERE EXISTS (SELECT 1 FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.currency=moved.currency
       WHERE po.org_id=$1 AND po.owner_contact_id=moved.owner AND app.owned_in_month(po.effective_from, po.effective_to, moved.period))
    UNION SELECT po.owner_contact_id, p.currency, $2::date FROM public.property_owners po
      JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
     WHERE po.org_id=$1 AND (app.owned_in_month(po.effective_from, po.effective_to, $2::date) OR EXISTS (SELECT 1 FROM (
    SELECT p.org_id, p.property_id, p.paid_on AS day FROM public.payments p WHERE p.report_month=$2::date AND p.status='confirmed'
    UNION ALL SELECT e.org_id, e.property_id, e.incurred_on FROM public.expenses e WHERE e.report_month=$2::date AND e.status IN ('approved','posted') AND e.bill_to='owner'
  ) late WHERE late.org_id=po.org_id AND late.property_id=po.property_id
    AND po.owner_contact_id IN (SELECT app.property_owners_on(late.org_id, late.property_id, late.day))))
  )
  SELECT c.id::text AS "ownerId", c.display_name AS owner, to_char(d.period,'YYYY-MM') AS month, d.currency,
         -- The report takes every property of that month at once, so two currencies refuse it.
         (SELECT count(DISTINCT p.currency) FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
           WHERE po.org_id=$1 AND po.owner_contact_id=c.id
             AND (po.effective_to IS NULL OR po.effective_to > d.period OR EXISTS (SELECT 1 FROM (
    SELECT p.org_id, p.property_id, p.paid_on AS day FROM public.payments p WHERE p.report_month=d.period AND p.status='confirmed'
    UNION ALL SELECT e.org_id, e.property_id, e.incurred_on FROM public.expenses e WHERE e.report_month=d.period AND e.status IN ('approved','posted') AND e.bill_to='owner'
  ) late WHERE late.org_id=po.org_id AND late.property_id=po.property_id
    AND po.owner_contact_id IN (SELECT app.property_owners_on(late.org_id, late.property_id, late.day))))) > 1 AS mixed,
         EXISTS (SELECT 1 FROM management_agreements ma
  JOIN fee_rules fr ON fr.org_id=ma.org_id AND fr.id=ma.fee_rule_id
 WHERE ma.org_id=$1 AND ma.owner_contact_id=c.id
   AND ma.effective_from <= (d.period + interval '1 month - 1 day')::date AND (ma.effective_to IS NULL OR ma.effective_to > (d.period + interval '1 month - 1 day')::date)
   AND (ma.property_id IS NULL OR EXISTS (SELECT 1 FROM property_owners held WHERE held.org_id=ma.org_id AND held.owner_contact_id=ma.owner_contact_id
     AND held.property_id=ma.property_id AND (held.effective_to IS NULL OR held.effective_to >= date_trunc('month', (d.period + interval '1 month - 1 day')::date)::date)))
   AND (fr.currency=d.currency OR fr.kind='percent' OR (coalesce(fr.fixed_amount_minor,0)=0 AND coalesce(fr.minimum_minor,0)=0))
 ORDER BY ma.property_id NULLS LAST LIMIT 1) AS fee,
         -- The report it starts from, chosen like selectStatementOpening does.
         (SELECT s.id::text FROM public.owner_statements s WHERE s.org_id=$1 AND s.owner_contact_id=c.id AND s.currency=d.currency
           AND s.status='issued' AND s.period_end<d.period ORDER BY s.period_end DESC, s.id DESC LIMIT 1) AS previous
    FROM due d JOIN public.contacts c ON c.org_id=$1 AND c.id=d.owner AND c.is_owner AND c.archived_at IS NULL
   WHERE ($3::uuid IS NULL OR c.id=$3::uuid)
     AND NOT EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id=$1 AND s.owner_contact_id=c.id AND s.currency=d.currency
       AND s.period_start=d.period AND s.status IN ('draft','issued'))
   ORDER BY d.period, c.display_name, c.id`;

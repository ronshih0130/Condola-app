/** The statements of 今天 about reports and overdue bills as they were before pr-today-reports-once, word for word. If a rule itself changes later
 * (PLT-53, MGT-226, T-ROWS), this copy has to change with it: then it is the rule in its plain form, and the comparison still holds. */
const MATTERS = `
WITH open_leases AS (
  SELECT i.lease_id
    FROM invoices i
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid')
   GROUP BY i.lease_id
  HAVING sum(i.balance_minor) > 0
), p2 AS (
  SELECT latest.id
    FROM open_leases ol
   CROSS JOIN LATERAL (
     SELECT p.id
       FROM payments p
      WHERE p.org_id = $1 AND p.lease_id = ol.lease_id AND p.source = 'tenant_portal' AND p.status = 'rejected'
      ORDER BY p.submitted_at DESC, p.id DESC
      LIMIT 1
   ) latest
   WHERE NOT app.staff_report_same($1, latest.id) -- MGT-226: that money was already recorded; nobody has to report again.
     AND NOT EXISTS (
     SELECT 1 FROM payments s
      WHERE s.org_id = $1 AND s.lease_id = ol.lease_id AND s.source = 'tenant_portal' AND s.status = 'submitted')
), matters AS (
  SELECT p.id, 'P1'::text AS rule, 'manager'::text AS holder, 'confirm_payment'::text AS step,
         p.submitted_at AS since, true AS since_exact
    FROM payments p
   WHERE p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'submitted'
  UNION ALL
  SELECT p.id, 'P2', 'tenant', 're_report', p.updated_at, false
    FROM payments p JOIN p2 ON p2.id = p.id
   WHERE p.org_id = $1
)`, OVERDUE = `${MATTERS}, matter_leases AS MATERIALIZED (
  SELECT DISTINCT p.lease_id FROM matters m JOIN payments p ON p.id = m.id AND p.org_id = $1
), overdue_invoices AS (
  SELECT i.id, i.lease_id, i.currency, i.balance_minor, i.due_date, i.period_start,
         ($2::timestamptz AT TIME ZONE pr.timezone)::date AS today
    FROM invoices i
    JOIN leases l ON l.id = i.lease_id AND l.org_id = $1
    JOIN properties pr ON pr.id = l.property_id AND pr.org_id = $1 AND i.property_id = pr.id
    JOIN units u ON u.id = l.unit_id AND u.org_id = $1
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid') AND i.balance_minor > 0
     AND i.due_date < ($2::timestamptz AT TIME ZONE pr.timezone)::date
     AND NOT EXISTS (SELECT 1 FROM matter_leases ml WHERE ml.lease_id = i.lease_id)
     AND ($3::text = 'sandbox' OR NOT EXISTS (
       SELECT 1 FROM sample_marks sm WHERE sm.org_id = $1
         AND ((sm.entity_table = 'invoices' AND sm.entity_id = i.id)
           OR (sm.entity_table = 'leases' AND sm.entity_id = l.id)
           OR (sm.entity_table = 'properties' AND sm.entity_id = pr.id)
           OR (sm.entity_table = 'units' AND sm.entity_id = u.id)
           OR (sm.entity_table = 'rooms' AND sm.entity_id = r.id))))
), overdue AS (
  SELECT lease_id, currency, sum(balance_minor)::text AS amount_minor,
         min(due_date) AS oldest_due_date,
         (array_agg(extract(month FROM period_start)::int ORDER BY due_date, period_start, id))[1] AS oldest_month,
         (array_agg(to_char(period_start, 'YYYY-MM') ORDER BY due_date, period_start, id))[1] AS oldest_period,
         today - min(due_date) AS day_number,
         count(*)::int AS invoice_count,
         -- Subline choice (hub screens.md T-ROWS, PR #15): exactly one invoice with rent lines only.
         bool_and(NOT EXISTS (SELECT 1 FROM invoice_lines il
                               WHERE il.org_id = $1 AND il.invoice_id = overdue_invoices.id AND il.charge_type <> 'rent')) AS rent_only
    FROM overdue_invoices
   GROUP BY lease_id, currency, today
)`;
export const TODAY_REPORTS_BEFORE = {
  reports: { matters: MATTERS, counts: `SELECT holder, step, count(*)::int AS count FROM matters GROUP BY holder, step ORDER BY holder, step`, rows: `SELECT m.id::text, m.rule, m.holder, m.step,
       to_char(m.since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS since, m.since_exact,
       pr.timezone, p.amount_minor::text AS amount, p.currency::text AS currency, p.paid_on::text AS paid_on,
       p.lease_id::text AS lease_id, pr.name || coalesce(' ' || r.label, '') AS place, c.display_name AS tenant
  FROM (SELECT x.*, row_number() OVER (PARTITION BY x.holder ORDER BY x.since, x.id) AS rn FROM matters x) m
  JOIN payments p ON p.id = m.id AND p.org_id = $1
  JOIN leases l ON l.id = p.lease_id
  JOIN properties pr ON pr.id = l.property_id
  LEFT JOIN rooms r ON r.id = l.target_room_id
  LEFT JOIN contacts c ON c.id = p.payer_contact_id
 WHERE m.rn <= $2
 ORDER BY m.holder, m.since, m.id` },
  overdue: { matters: OVERDUE, counts: "SELECT count(*)::int AS count FROM overdue", rows: `SELECT m.lease_id::text, m.currency::text, m.amount_minor, m.oldest_due_date::text,
       m.oldest_month, m.oldest_period, m.day_number, (m.invoice_count = 1 AND m.rent_only) AS single_rent_invoice, tenant.display_name AS tenant_name,
       pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place
  FROM (SELECT * FROM overdue ORDER BY oldest_due_date, lease_id, currency LIMIT $4) m
  JOIN leases l ON l.id = m.lease_id AND l.org_id = $1
  JOIN properties pr ON pr.id = l.property_id AND pr.org_id = $1
  JOIN units u ON u.id = l.unit_id AND u.org_id = $1
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
  LEFT JOIN LATERAL (
    SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = $1
     WHERE lp.org_id = $1 AND lp.lease_id = m.lease_id AND lp.role = 'primary' AND c.archived_at IS NULL
       AND ($3::text = 'sandbox' OR NOT EXISTS (
         SELECT 1 FROM sample_marks sm WHERE sm.org_id = $1 AND sm.entity_table = 'contacts' AND sm.entity_id = c.id))
     ORDER BY lp.id LIMIT 1
  ) tenant ON true
 ORDER BY m.oldest_due_date, m.lease_id, m.currency` },
};

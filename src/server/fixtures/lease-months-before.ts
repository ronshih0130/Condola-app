// The statement of one lease's bills as it was before it was read step by step, word for word: the rule in its plain form, without and
// with ended leases (lease_end_invoices). If the rule itself changes later, this copy has to change with it; the comparison then still
// shows that both forms say the same.
// It has changed once, with lease_end_invoices on: what was received before a bill was written off counts in its month (MGT-157-AC15). The parts
// b124_* stand here as the money page has them, and this plain form does not read them: it adds up the stopped bills by itself.
// Since a bill can be settled from the deposit (MGT-157-AC9) both forms take that part off what is owed; it isn't received.
/** $1 organization, $2 any first day of a month, $3 instant, $4 the lease. */
const OFF = `
WITH calendar AS (
  SELECT timezone, ($3::timestamptz AT TIME ZONE timezone)::date AS today
    FROM organizations WHERE id = $1
), confirmed_allocations AS MATERIALIZED (
  SELECT pa.invoice_id, sum(pa.amount_minor) AS confirmed
    FROM payment_allocations pa
    JOIN payments p ON p.id = pa.payment_id AND p.org_id = $1 AND p.status = 'confirmed'
   WHERE pa.org_id = $1 GROUP BY pa.invoice_id
), lease_targets AS MATERIALIZED (
  -- The rent roll's eligibility, resolved once per lease: a room-targeted lease counts on a non-archived
  -- room of a by-room unit; a unit-targeted lease counts on a whole unit, or on a by-room unit that has no
  -- non-archived room. Each step is materialized so a fresh table without planner statistics cannot turn
  -- this into a rescanned units x leases loop (measured: 2 s in CI with 58 invoices; spaces x OR join: 4.4 s).
  SELECT l.id AS lease_id, l.property_id AS lease_property_id, r.id AS room_id, r.label AS room_label,
         CASE WHEN r.id IS NOT NULL THEN r.unit_id ELSE l.target_unit_id END AS unit_id
    FROM leases l
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
   WHERE l.org_id = $1 AND l.id = $4::uuid AND l.status IN ('pending_signature','active','ended','terminated','cancelled')
), eligible_leases AS MATERIALIZED (
  SELECT t.lease_id, pr.name || ' ' || u.label || coalesce(' ' || t.room_label, '') AS place,
         ($3::timestamptz AT TIME ZONE lp.timezone)::date AS property_today
    FROM lease_targets t
    JOIN units u ON u.org_id = $1 AND u.id = t.unit_id
    JOIN properties pr ON pr.id = u.property_id AND pr.org_id = $1
    -- PLT-54: the lease's own property calendar (the one 今天 uses); one date per lease.
    JOIN properties lp ON lp.id = t.lease_property_id AND lp.org_id = $1
), eligible_invoices AS MATERIALIZED (
  -- Driven from the invoice (one row per invoice) joined to its eligible lease.
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month,
         i.currency::text AS currency, i.due_date, i.total_minor,
         coalesce(a.confirmed, 0) AS confirmed, i.deposit_settled_minor AS settled, e.place, e.property_today
    FROM invoices i
    JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1
     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
), bill_rows AS (
  SELECT lease_id, month, min(currency) AS currency, count(DISTINCT currency)::int AS currency_count,
         min(place) AS place, sum(total_minor) AS total, sum(confirmed) AS confirmed, sum(settled) AS settled,
         greatest(sum(total_minor) - sum(confirmed) - sum(settled), 0) AS remaining,
         coalesce(min(due_date) FILTER (WHERE confirmed + settled < total_minor), min(due_date)) AS due_date,
         property_today
    FROM eligible_invoices GROUP BY lease_id, month, property_today
), pending_reports AS (
  SELECT p.* FROM payments p WHERE p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'submitted'
), explicit_targets AS (
  SELECT DISTINCT p.id AS report_id, i.lease_id, i.month, 'allocation'::text AS attachment
    FROM pending_reports p JOIN payment_allocations pa ON pa.payment_id = p.id AND pa.org_id = $1
    JOIN eligible_invoices i ON i.id = pa.invoice_id
), attachments AS (
  SELECT * FROM explicit_targets
  UNION ALL
  SELECT p.id, b.lease_id, b.month, 'oldest_unpaid'
    FROM pending_reports p
    CROSS JOIN LATERAL (
      SELECT b.lease_id, b.month FROM bill_rows b
       WHERE b.lease_id = p.lease_id AND b.currency = p.currency AND b.confirmed + b.settled < b.total
       ORDER BY b.due_date, b.month, b.lease_id LIMIT 1
    ) b
   WHERE NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.payment_id = p.id)
), selected_bill_facts AS (
  SELECT b.*, EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report
    FROM bill_rows b WHERE b.month = $2::date
), selected_bill_states AS (
  SELECT b.*, CASE
           WHEN b.confirmed >= b.total THEN 'paid'
           WHEN b.confirmed + b.settled >= b.total THEN CASE WHEN b.confirmed > 0 THEN 'paid' ELSE 'settled' END
           WHEN b.has_pending_report THEN 'reported'
           WHEN b.due_date < b.property_today THEN 'overdue'
           WHEN b.confirmed > 0 AND b.confirmed < b.total THEN 'partial'
           WHEN b.due_date = b.property_today THEN 'due_today'
           ELSE 'future' END AS status
    FROM selected_bill_facts b
), selected_bills AS (
  -- Keep five filter buckets: partial before due is future; on due is due_today
  -- (no dedicated due_today tab). Pending reports still belong to reported.
  SELECT b.*, CASE WHEN b.status = 'partial'
                  THEN CASE WHEN b.due_date = b.property_today THEN 'due_today' ELSE 'future' END
                  ELSE b.status END AS filter_status
    FROM selected_bill_states b
), selected_reports AS (
  SELECT p.*, CASE WHEN EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id) THEN 1 ELSE 0 END AS group_order
    FROM pending_reports p
   WHERE EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id AND a.month = $2::date)
      OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id)
)
SELECT b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.currency, b.currency_count,
       b.due_date::text AS "dueDate", b.total::text AS "totalMinor", b.confirmed::text AS "confirmedMinor",
       b.remaining::text AS "remainingMinor", b.property_today::text AS "propertyToday",
       EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report,
       true AS counted, to_char(date_trunc('month', c.today), 'YYYY-MM') AS "currentMonth", false AS "leaseEnded", NULL::text AS "leaseEndDate", NULL::text AS "stopKind",
       NULL::int AS "stopCount", NULL::text AS "stopAmount", NULL::jsonb AS "stopItems", (SELECT a.report_id::text FROM attachments a JOIN pending_reports pr ON pr.id = a.report_id
          WHERE a.lease_id = b.lease_id AND a.month = b.month ORDER BY pr.created_at, pr.id LIMIT 1) AS "reportId"
  FROM bill_rows b CROSS JOIN calendar c
 WHERE b.lease_id = $4::uuid
 ORDER BY 2 DESC`;
const ON = `
WITH calendar AS (
  SELECT timezone, ($3::timestamptz AT TIME ZONE timezone)::date AS today
    FROM organizations WHERE id = $1
), confirmed_allocations AS MATERIALIZED (
  SELECT pa.invoice_id, sum(pa.amount_minor) AS confirmed
    FROM payment_allocations pa
    JOIN payments p ON p.id = pa.payment_id AND p.org_id = $1 AND p.status = 'confirmed'
   WHERE pa.org_id = $1 GROUP BY pa.invoice_id
), lease_targets AS MATERIALIZED (
  -- The rent roll's eligibility, resolved once per lease: a room-targeted lease counts on a non-archived
  -- room of a by-room unit; a unit-targeted lease counts on a whole unit, or on a by-room unit that has no
  -- non-archived room. Each step is materialized so a fresh table without planner statistics cannot turn
  -- this into a rescanned units x leases loop (measured: 2 s in CI with 58 invoices; spaces x OR join: 4.4 s).
  SELECT l.id AS lease_id, l.property_id AS lease_property_id, r.id AS room_id, r.label AS room_label,
         l.status::text AS lease_status, l.terminated_on, l.moved_out_on, l.end_date AS lease_end_on,
         CASE WHEN r.id IS NOT NULL THEN r.unit_id ELSE l.target_unit_id END AS unit_id
    FROM leases l
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
   WHERE l.org_id = $1 AND l.id = $4::uuid AND l.status IN ('pending_signature','active','ended','terminated','cancelled')
), eligible_leases AS MATERIALIZED (
  SELECT t.lease_id, t.lease_status,
         app.b124_lease_ended(t.lease_status, t.terminated_on, t.moved_out_on, (SELECT c.today FROM calendar c)) AS lease_ended,
         coalesce(t.moved_out_on, t.terminated_on, t.lease_end_on) AS lease_end_date,
         pr.name || ' ' || u.label || coalesce(' ' || t.room_label, '') AS place,
         ($3::timestamptz AT TIME ZONE lp.timezone)::date AS property_today
    FROM lease_targets t
    JOIN units u ON u.org_id = $1 AND u.id = t.unit_id
    JOIN properties pr ON pr.id = u.property_id AND pr.org_id = $1
    -- PLT-54: the lease's own property calendar (the one 今天 uses); one date per lease.
    JOIN properties lp ON lp.id = t.lease_property_id AND lp.org_id = $1
), eligible_invoices AS MATERIALIZED (
  -- Driven from the invoice (one row per invoice) joined to its eligible lease.
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month,
         i.currency::text AS currency, i.due_date, i.total_minor,
         coalesce(a.confirmed, 0) AS confirmed, i.deposit_settled_minor AS settled, e.place, e.property_today
    FROM invoices i
    JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1
     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
), bill_rows AS (
  SELECT lease_id, month, min(currency) AS currency, count(DISTINCT currency)::int AS currency_count,
         min(place) AS place, sum(total_minor) AS total, sum(confirmed) AS confirmed, sum(settled) AS settled,
         greatest(sum(total_minor) - sum(confirmed) - sum(settled), 0) AS remaining,
         coalesce(min(due_date) FILTER (WHERE confirmed + settled < total_minor), min(due_date)) AS due_date,
         property_today
    FROM eligible_invoices GROUP BY lease_id, month, property_today
), pending_reports AS (
  SELECT p.* FROM payments p WHERE p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'submitted'
), explicit_targets AS (
  SELECT DISTINCT p.id AS report_id, i.lease_id, i.month, 'allocation'::text AS attachment
    FROM pending_reports p JOIN payment_allocations pa ON pa.payment_id = p.id AND pa.org_id = $1
    JOIN eligible_invoices i ON i.id = pa.invoice_id
), attachments AS (
  SELECT * FROM explicit_targets
  UNION ALL
  SELECT p.id, b.lease_id, b.month, 'oldest_unpaid'
    FROM pending_reports p
    CROSS JOIN LATERAL (
      SELECT b.lease_id, b.month FROM bill_rows b
       WHERE b.lease_id = p.lease_id AND b.currency = p.currency AND b.confirmed + b.settled < b.total
       ORDER BY b.due_date, b.month, b.lease_id LIMIT 1
    ) b
   WHERE NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.payment_id = p.id)
), selected_bill_facts AS (
  SELECT b.*, EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report
    FROM bill_rows b WHERE b.month = $2::date
), selected_bill_states AS (
  SELECT b.*, CASE
           WHEN b.confirmed >= b.total THEN 'paid'
           WHEN b.confirmed + b.settled >= b.total THEN CASE WHEN b.confirmed > 0 THEN 'paid' ELSE 'settled' END
           WHEN b.has_pending_report THEN 'reported'
           WHEN b.due_date < b.property_today THEN 'overdue'
           WHEN b.confirmed > 0 AND b.confirmed < b.total THEN 'partial'
           WHEN b.due_date = b.property_today THEN 'due_today'
           ELSE 'future' END AS status
    FROM selected_bill_facts b
), selected_bills AS (
  -- Keep five filter buckets: partial before due is future; on due is due_today
  -- (no dedicated due_today tab). Pending reports still belong to reported.
  SELECT b.*, CASE WHEN b.status = 'partial'
                  THEN CASE WHEN b.due_date = b.property_today THEN 'due_today' ELSE 'future' END
                  ELSE b.status END AS filter_status
    FROM selected_bill_states b
), selected_reports AS (
  SELECT p.*, CASE WHEN EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id) THEN 1 ELSE 0 END AS group_order
    FROM pending_reports p
   WHERE EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id AND a.month = $2::date)
      OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id)
), b124_stop_invoices AS (
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month, i.currency::text AS currency, i.due_date,
         i.balance_minor, i.status::text AS status, i.updated_at, e.place, e.property_today,
         CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END AS received, i.deposit_settled_minor AS settled
    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1 AND i.status IN ('void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
     AND date_trunc('month', i.period_start)::date = $2::date
), b124_stop_parts AS (
  SELECT s.lease_id, s.month, min(s.currency) AS currency, count(DISTINCT s.currency)::int AS currency_count, min(s.place) AS place,
         count(*)::int AS stop_count, sum(s.balance_minor) AS stop_amount, sum(s.received) AS received, sum(s.settled) AS settled,
         (array_agg(s.status ORDER BY s.updated_at DESC, s.id DESC))[1] AS stop_kind, min(s.due_date) AS due_date, s.property_today,
         -- R11-ROW-MIXED: 「{帳單} 已作廢／已轉呆帳」 per stopped bill, oldest due first.
         jsonb_agg(jsonb_build_object('charge', CASE WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = s.id AND il.charge_type <> 'rent') THEN 'rent'
              WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = s.id AND il.charge_type <> 'utility') THEN 'utility' ELSE 'bill' END, 'kind', s.status) ORDER BY s.due_date, s.id) AS stop_items
    FROM b124_stop_invoices s GROUP BY s.lease_id, s.month, s.property_today
), b124_targets AS (
  SELECT i.lease_id, bool_or(i.einvoice_status IN ('issued','allowance_issued')) AS einvoice,
         bool_or(i.paid_minor > 0 OR i.deposit_settled_minor > 0 OR EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.invoice_id = i.id)) AS paid,
         -- MGT-157-AC8 amended (Ron Q13 = A): the dialog's checkboxes, one per collectible bill, oldest due first.
         jsonb_agg(jsonb_build_object('id', i.id::text, 'charge', CASE WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'rent') THEN 'rent'
              WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'utility') THEN 'utility' ELSE 'bill' END,
           'amountMinor', i.balance_minor::text,
           'paid', i.paid_minor > 0 OR i.deposit_settled_minor > 0 OR EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.invoice_id = i.id))
           ORDER BY i.due_date, i.id) AS bills
    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid') AND i.balance_minor > 0 AND i.total_minor > 0
     AND i.period_start IS NOT NULL AND date_trunc('month', i.period_start)::date = $2::date
   GROUP BY i.lease_id
), b124_rows AS (
  SELECT b.lease_id, b.month, b.currency, CASE WHEN s.received + s.settled > 0 AND s.currency <> b.currency THEN 2 ELSE b.currency_count END AS currency_count, b.place,
         b.total + coalesce(s.received + s.settled, 0) AS total, b.confirmed + coalesce(s.received, 0) AS confirmed,
         b.settled + coalesce(s.settled, 0) AS settled, b.remaining, b.due_date,
         b.property_today, b.has_pending_report,
         CASE WHEN b.filter_status = 'settled' AND s.received > 0 THEN 'paid' ELSE b.filter_status END AS filter_status, true AS counted, s.stop_count, s.stop_amount, s.stop_kind, s.stop_items
    FROM selected_bills b LEFT JOIN b124_stop_parts s ON s.lease_id = b.lease_id AND s.month = b.month
  UNION ALL
  SELECT s.lease_id, s.month, s.currency, s.currency_count, s.place, s.received + s.settled, s.received, s.settled, 0, s.due_date,
         s.property_today, false, CASE WHEN s.received > 0 THEN 'paid' WHEN s.settled > 0 THEN 'settled' ELSE 'stopped' END, false, s.stop_count, s.stop_amount, s.stop_kind, s.stop_items
    FROM b124_stop_parts s
   WHERE NOT EXISTS (SELECT 1 FROM selected_bills b WHERE b.lease_id = s.lease_id AND b.month = s.month)
), b124_counted AS (
  SELECT * FROM b124_rows WHERE filter_status NOT IN ('stopped', 'settled')
), mgt180_lease_stops AS (
  SELECT i.lease_id, date_trunc('month', i.period_start)::date AS month, min(i.currency::text) AS currency,
         count(DISTINCT i.currency)::int AS currency_count, min(i.due_date) AS due_date, e.property_today, e.lease_ended,
         (array_agg(i.status::text ORDER BY i.updated_at DESC, i.id DESC))[1] AS stop_kind,
         count(*)::int AS stop_count, sum(i.balance_minor)::text AS stop_amount,
         sum(CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END) AS received, sum(i.deposit_settled_minor) AS settled,
         -- R11-ROW-MIXED: 「{帳單} 已作廢／已轉呆帳」 per stopped bill, oldest due first (as b124_stop_parts).
         jsonb_agg(jsonb_build_object('charge', CASE WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'rent') THEN 'rent'
              WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'utility') THEN 'utility' ELSE 'bill' END, 'kind', i.status::text) ORDER BY i.due_date, i.id) AS stop_items
    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1 AND i.lease_id = $4::uuid AND i.status IN ('void','written_off') AND i.total_minor > 0
     AND i.period_start IS NOT NULL
   GROUP BY i.lease_id, date_trunc('month', i.period_start), e.property_today, e.lease_ended
)
SELECT b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.currency, CASE WHEN s.received + s.settled > 0 AND s.currency <> b.currency THEN 2 ELSE b.currency_count END AS currency_count,
       b.due_date::text AS "dueDate", (b.total + coalesce(s.received + s.settled, 0))::text AS "totalMinor", (b.confirmed + coalesce(s.received, 0))::text AS "confirmedMinor",
       b.remaining::text AS "remainingMinor", b.property_today::text AS "propertyToday",
       EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report,
       true AS counted, to_char(date_trunc('month', c.today), 'YYYY-MM') AS "currentMonth", e.lease_ended AS "leaseEnded", e.lease_end_date::text AS "leaseEndDate", s.stop_kind AS "stopKind",
       s.stop_count AS "stopCount", s.stop_amount AS "stopAmount", s.stop_items AS "stopItems", (SELECT a.report_id::text FROM attachments a JOIN pending_reports pr ON pr.id = a.report_id
          WHERE a.lease_id = b.lease_id AND a.month = b.month ORDER BY pr.created_at, pr.id LIMIT 1) AS "reportId"
  FROM bill_rows b CROSS JOIN calendar c
  JOIN eligible_leases e ON e.lease_id = b.lease_id
  LEFT JOIN mgt180_lease_stops s ON s.lease_id = b.lease_id AND s.month = b.month
 WHERE b.lease_id = $4::uuid
UNION ALL
SELECT s.lease_id::text, to_char(s.month, 'YYYY-MM'), s.currency, s.currency_count, s.due_date::text, (s.received + s.settled)::text, s.received::text, '0',
       s.property_today::text, false, false, to_char(date_trunc('month', c.today), 'YYYY-MM'), s.lease_ended, e.lease_end_date::text, s.stop_kind,
       s.stop_count, s.stop_amount, s.stop_items, NULL::text
  FROM mgt180_lease_stops s CROSS JOIN calendar c JOIN eligible_leases e ON e.lease_id = s.lease_id
 WHERE NOT EXISTS (SELECT 1 FROM bill_rows b WHERE b.lease_id = s.lease_id AND b.month = s.month)
 ORDER BY 2 DESC`;
export const LEASE_MONTHS_BEFORE = { off: OFF, on: ON };

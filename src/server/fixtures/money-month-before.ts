// The statements of the money page's month as they were written before they were read step by step, word for word: the rule in its plain
// form. If the rule itself changes later, this copy has to change with it; the comparison then still shows that both forms say the same.
// It has changed once: money received stays in its month when the lease is over (MGT-157-AC15).
/** Rent roll, bills and pending reports. $1 organization, $2 first day of the month, $3 instant. */
const POPULATION = `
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
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1 AND r.archived_at IS NULL
   WHERE l.org_id = $1 AND l.status IN ('pending_signature','active')
), eligible_leases AS MATERIALIZED (
  SELECT t.lease_id, pr.name || ' ' || u.label || coalesce(' ' || t.room_label, '') AS place,
         ($3::timestamptz AT TIME ZONE lp.timezone)::date AS property_today
    FROM lease_targets t
    JOIN units u ON u.org_id = $1 AND u.id = t.unit_id
    JOIN properties pr ON pr.id = u.property_id AND pr.org_id = $1 AND pr.archived_at IS NULL
    -- PLT-54: the lease's own property calendar (the one 今天 uses); one date per lease.
    JOIN properties lp ON lp.id = t.lease_property_id AND lp.org_id = $1
   WHERE (t.room_id IS NOT NULL AND u.rental_mode = 'by_room')
      OR (t.room_id IS NULL AND (u.rental_mode = 'whole_unit' OR NOT EXISTS (
            SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.org_id = $1 AND rx.archived_at IS NULL)))
), eligible_invoices AS MATERIALIZED (
  -- Driven from the invoice (one row per invoice) joined to its eligible lease.
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month,
         i.currency::text AS currency, i.due_date, i.total_minor,
         coalesce(a.confirmed, 0) AS confirmed, e.place, e.property_today
    FROM invoices i
    JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1
     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
), bill_rows AS (
  SELECT lease_id, month, min(currency) AS currency, count(DISTINCT currency)::int AS currency_count,
         min(place) AS place, sum(total_minor) AS total, sum(confirmed) AS confirmed,
         greatest(sum(total_minor) - sum(confirmed), 0) AS remaining,
         coalesce(min(due_date) FILTER (WHERE confirmed < total_minor), min(due_date)) AS due_date,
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
       WHERE b.lease_id = p.lease_id AND b.currency = p.currency AND b.confirmed < b.total
       ORDER BY b.due_date, b.month, b.lease_id LIMIT 1
    ) b
   WHERE NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.payment_id = p.id)
), selected_bill_facts AS (
  SELECT b.*, EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report
    FROM bill_rows b WHERE b.month = $2::date
), selected_bill_states AS (
  SELECT b.*, CASE
           WHEN b.confirmed >= b.total THEN 'paid'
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
)`;
/** The bills of the month without lease_end_invoices: a lease that is over counts what was received (MGT-157-AC15). */
const RECEIVED = `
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
  SELECT l.id AS lease_id, l.property_id AS lease_property_id, r.id AS room_id, r.label AS room_label, l.status::text AS lease_status,
         CASE WHEN r.id IS NOT NULL THEN r.unit_id ELSE l.target_unit_id END AS unit_id
    FROM leases l
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1 AND (r.archived_at IS NULL OR l.status IN ('ended','terminated','cancelled'))
   WHERE l.org_id = $1 AND l.status IN ('pending_signature','active','ended','terminated','cancelled')
), eligible_leases AS MATERIALIZED (
  SELECT t.lease_id, t.lease_status, pr.name || ' ' || u.label || coalesce(' ' || t.room_label, '') AS place,
         ($3::timestamptz AT TIME ZONE lp.timezone)::date AS property_today
    FROM lease_targets t
    JOIN units u ON u.org_id = $1 AND u.id = t.unit_id
    JOIN properties pr ON pr.id = u.property_id AND pr.org_id = $1 AND (pr.archived_at IS NULL OR t.lease_status IN ('ended','terminated','cancelled'))
    -- PLT-54: the lease's own property calendar (the one 今天 uses); one date per lease.
    JOIN properties lp ON lp.id = t.lease_property_id AND lp.org_id = $1
   WHERE t.lease_status IN ('ended','terminated','cancelled')
      OR (t.room_id IS NOT NULL AND u.rental_mode = 'by_room')
      OR (t.room_id IS NULL AND (u.rental_mode = 'whole_unit' OR NOT EXISTS (
            SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.org_id = $1 AND rx.archived_at IS NULL)))
), eligible_invoices AS MATERIALIZED (
  -- Driven from the invoice (one row per invoice) joined to its eligible lease.
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month,
         i.currency::text AS currency, i.due_date,
         CASE WHEN i.status = 'written_off' OR e.lease_status IN ('ended','terminated','cancelled') THEN coalesce(a.confirmed, 0) ELSE i.total_minor END AS total_minor,
         coalesce(a.confirmed, 0) AS confirmed, e.place, e.property_today
    FROM invoices i
    JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1
     AND i.status IN ('open','partially_paid','paid','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
     AND (coalesce(a.confirmed, 0) > 0 OR i.status <> 'written_off' AND e.lease_status NOT IN ('ended','terminated','cancelled'))
), bill_rows AS (
  SELECT lease_id, month, min(currency) AS currency, count(DISTINCT currency)::int AS currency_count,
         min(place) AS place, sum(total_minor) AS total, sum(confirmed) AS confirmed,
         greatest(sum(total_minor) - sum(confirmed), 0) AS remaining,
         coalesce(min(due_date) FILTER (WHERE confirmed < total_minor), min(due_date)) AS due_date,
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
       WHERE b.lease_id = p.lease_id AND b.currency = p.currency AND b.confirmed < b.total
       ORDER BY b.due_date, b.month, b.lease_id LIMIT 1
    ) b
   WHERE NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.payment_id = p.id)
), selected_bill_facts AS (
  SELECT b.*, EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report
    FROM bill_rows b WHERE b.month = $2::date
), selected_bill_states AS (
  SELECT b.*, CASE
           WHEN b.confirmed >= b.total THEN 'paid'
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
)`;
/** The same with ended leases and stopped bills (lease_end_invoices). */
const WITH_ENDED = `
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
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1 AND (r.archived_at IS NULL OR l.status IN ('ended','terminated','cancelled'))
   WHERE l.org_id = $1 AND l.status IN ('pending_signature','active','ended','terminated','cancelled')
), eligible_leases AS MATERIALIZED (
  SELECT t.lease_id, t.lease_status,
         app.b124_lease_ended(t.lease_status, t.terminated_on, t.moved_out_on, (SELECT c.today FROM calendar c)) AS lease_ended,
         coalesce(t.moved_out_on, t.terminated_on, t.lease_end_on) AS lease_end_date,
         pr.name || ' ' || u.label || coalesce(' ' || t.room_label, '') AS place,
         ($3::timestamptz AT TIME ZONE lp.timezone)::date AS property_today
    FROM lease_targets t
    JOIN units u ON u.org_id = $1 AND u.id = t.unit_id
    JOIN properties pr ON pr.id = u.property_id AND pr.org_id = $1 AND (pr.archived_at IS NULL OR t.lease_status IN ('ended','terminated','cancelled'))
    -- PLT-54: the lease's own property calendar (the one 今天 uses); one date per lease.
    JOIN properties lp ON lp.id = t.lease_property_id AND lp.org_id = $1
   WHERE t.lease_status IN ('ended','terminated','cancelled')
      OR (t.room_id IS NOT NULL AND u.rental_mode = 'by_room')
      OR (t.room_id IS NULL AND (u.rental_mode = 'whole_unit' OR NOT EXISTS (
            SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.org_id = $1 AND rx.archived_at IS NULL)))
), eligible_invoices AS MATERIALIZED (
  -- Driven from the invoice (one row per invoice) joined to its eligible lease.
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month,
         i.currency::text AS currency, i.due_date, i.total_minor,
         coalesce(a.confirmed, 0) AS confirmed, e.place, e.property_today
    FROM invoices i
    JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1
     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
     AND (e.lease_status IN ('pending_signature','active') OR EXISTS (SELECT 1 FROM invoices x WHERE x.org_id = $1 AND x.lease_id = i.lease_id
       AND x.period_start IS NOT NULL AND date_trunc('month', x.period_start) = date_trunc('month', i.period_start)
       AND (x.status IN ('void','written_off') OR (x.status IN ('open','partially_paid') AND x.balance_minor > 0))) OR coalesce(a.confirmed, 0) > 0)
), bill_rows AS (
  SELECT lease_id, month, min(currency) AS currency, count(DISTINCT currency)::int AS currency_count,
         min(place) AS place, sum(total_minor) AS total, sum(confirmed) AS confirmed,
         greatest(sum(total_minor) - sum(confirmed), 0) AS remaining,
         coalesce(min(due_date) FILTER (WHERE confirmed < total_minor), min(due_date)) AS due_date,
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
       WHERE b.lease_id = p.lease_id AND b.currency = p.currency AND b.confirmed < b.total
       ORDER BY b.due_date, b.month, b.lease_id LIMIT 1
    ) b
   WHERE NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.payment_id = p.id)
), selected_bill_facts AS (
  SELECT b.*, EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report
    FROM bill_rows b WHERE b.month = $2::date
), selected_bill_states AS (
  SELECT b.*, CASE
           WHEN b.confirmed >= b.total THEN 'paid'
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
         CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END AS received
    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = $1 AND i.status IN ('void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
     AND date_trunc('month', i.period_start)::date = $2::date
), b124_stop_parts AS (
  SELECT s.lease_id, s.month, min(s.currency) AS currency, count(DISTINCT s.currency)::int AS currency_count, min(s.place) AS place,
         count(*)::int AS stop_count, sum(s.balance_minor) AS stop_amount, sum(s.received) AS received,
         (array_agg(s.status ORDER BY s.updated_at DESC, s.id DESC))[1] AS stop_kind, min(s.due_date) AS due_date, s.property_today,
         -- R11-ROW-MIXED: 「{帳單} 已作廢／已轉呆帳」 per stopped bill, oldest due first.
         jsonb_agg(jsonb_build_object('charge', CASE WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = s.id AND il.charge_type <> 'rent') THEN 'rent'
              WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = s.id AND il.charge_type <> 'utility') THEN 'utility' ELSE 'bill' END, 'kind', s.status) ORDER BY s.due_date, s.id) AS stop_items
    FROM b124_stop_invoices s GROUP BY s.lease_id, s.month, s.property_today
), b124_targets AS (
  SELECT i.lease_id, bool_or(i.einvoice_status IN ('issued','allowance_issued')) AS einvoice,
         bool_or(i.paid_minor > 0 OR EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.invoice_id = i.id)) AS paid,
         -- MGT-157-AC8 amended (Ron Q13 = A): the dialog's checkboxes, one per collectible bill, oldest due first.
         jsonb_agg(jsonb_build_object('id', i.id::text, 'charge', CASE WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'rent') THEN 'rent'
              WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'utility') THEN 'utility' ELSE 'bill' END,
           'amountMinor', i.balance_minor::text,
           'paid', i.paid_minor > 0 OR EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.invoice_id = i.id))
           ORDER BY i.due_date, i.id) AS bills
    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid') AND i.balance_minor > 0 AND i.total_minor > 0
     AND i.period_start IS NOT NULL AND date_trunc('month', i.period_start)::date = $2::date
   GROUP BY i.lease_id
), b124_rows AS (
  SELECT b.lease_id, b.month, b.currency, CASE WHEN s.received > 0 AND s.currency <> b.currency THEN 2 ELSE b.currency_count END AS currency_count, b.place,
         b.total + coalesce(s.received, 0) AS total, b.confirmed + coalesce(s.received, 0) AS confirmed, b.remaining, b.due_date,
         b.property_today, b.has_pending_report, b.filter_status, true AS counted, s.stop_count, s.stop_amount, s.stop_kind, s.stop_items
    FROM selected_bills b LEFT JOIN b124_stop_parts s ON s.lease_id = b.lease_id AND s.month = b.month
  UNION ALL
  SELECT s.lease_id, s.month, s.currency, s.currency_count, s.place, s.received, s.received, 0, s.due_date,
         s.property_today, false, CASE WHEN s.received > 0 THEN 'paid' ELSE 'stopped' END, false, s.stop_count, s.stop_amount, s.stop_kind, s.stop_items
    FROM b124_stop_parts s
   WHERE NOT EXISTS (SELECT 1 FROM selected_bills b WHERE b.lease_id = s.lease_id AND b.month = s.month)
), b124_counted AS (
  SELECT * FROM b124_rows WHERE filter_status <> 'stopped'
)`;
const SUMS = `
SELECT c.today::text, c.timezone,
       (SELECT count(*)::int FROM selected_bills WHERE currency_count <> 1) AS invalid_currencies,
       (SELECT count(*)::int FROM selected_bills) AS all_count,
       (SELECT coalesce(jsonb_object_agg(status, n), '{}'::jsonb) FROM
         (SELECT filter_status AS status, count(*)::int AS n FROM selected_bills GROUP BY filter_status) s) AS counts,
       (SELECT coalesce(jsonb_agg(t ORDER BY t.currency), '[]'::jsonb) FROM (
         SELECT currency, sum(total)::text AS "totalMinor", sum(confirmed)::text AS "confirmedMinor",
                count(*)::int AS "billedRows", count(*) FILTER (WHERE filter_status = 'paid')::int AS "paidRows"
           FROM selected_bills GROUP BY currency) t) AS totals,
       (SELECT coalesce(jsonb_agg(o ORDER BY o.currency), '[]'::jsonb) FROM (
         SELECT currency, sum(remaining)::text AS "amountMinor"
           FROM selected_bills WHERE filter_status = 'overdue' GROUP BY currency) o) AS overdue,
       (SELECT coalesce(jsonb_agg(f ORDER BY f.status, f.currency), '[]'::jsonb) FROM (
         SELECT filter_status AS status, currency, count(*)::int AS count,
                sum(total)::text AS "totalMinor", sum(confirmed)::text AS "confirmedMinor",
                sum(remaining)::text AS "remainingMinor"
           FROM selected_bills GROUP BY filter_status, currency) f) AS filtered_totals,
       (SELECT count(DISTINCT lease_id)::int FROM invoices WHERE org_id = $1
          AND status IN ('open','partially_paid') AND balance_minor > 0) AS owing,
       (SELECT coalesce(jsonb_agg(o ORDER BY o.currency), '[]'::jsonb) FROM (
         SELECT currency::text, sum(balance_minor)::text AS "amountMinor",
                count(DISTINCT lease_id) FILTER (WHERE balance_minor > 0)::int AS "leaseCount"
           FROM invoices WHERE org_id = $1 AND status IN ('open','partially_paid') GROUP BY currency) o) AS outstanding
  FROM calendar c`;
const LIST = `
SELECT b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.place,
       tenant.display_name AS "tenantName", b.currency, b.due_date::text AS "dueDate",
       b.total::text AS "totalMinor", b.confirmed::text AS "confirmedMinor", b.remaining::text AS "remainingMinor",
       b.property_today::text AS "propertyToday", b.has_pending_report,
       (SELECT CASE WHEN count(*) = 1 THEN min(i.id::text) ELSE NULL END
         FROM public.invoices i WHERE i.org_id = $1 AND i.lease_id = b.lease_id
           AND i.period_start >= b.month AND i.period_start < b.month + interval '1 month'
           AND i.source = 'recurring' AND i.status <> 'void') AS "billInvoiceId"
  FROM selected_bills b
  LEFT JOIN LATERAL (
    SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = $1
     WHERE lp.org_id = $1 AND lp.lease_id = b.lease_id AND lp.role = 'primary' ORDER BY lp.id LIMIT 1
  ) tenant ON true
 WHERE ($4::text IS NULL OR b.filter_status = $4)
   AND ($5::date IS NULL OR (b.due_date, b.lease_id) > ($5::date, $6::uuid))
 ORDER BY b.due_date, b.lease_id LIMIT $7`;
const LIST_WITH_ENDED = `
SELECT b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.place,
       tenant.display_name AS "tenantName", b.currency, b.due_date::text AS "dueDate",
       b.total::text AS "totalMinor", b.confirmed::text AS "confirmedMinor", b.remaining::text AS "remainingMinor",
       b.property_today::text AS "propertyToday", b.has_pending_report, b.counted, b.currency_count,
       e.lease_ended, e.lease_end_date::text AS lease_end_date,
       b.stop_count, b.stop_amount::text AS stop_amount, b.stop_kind, b.stop_items, coalesce(t.bills, '[]'::jsonb) AS bills,
       coalesce(e.lease_ended AND t.lease_id IS NOT NULL AND NOT t.einvoice AND NOT EXISTS (
         SELECT 1 FROM payments sp WHERE sp.org_id = $1 AND sp.lease_id = b.lease_id AND sp.status = 'submitted'), false) AS can_stop,
       coalesce(NOT t.paid, false) AS can_void,
       (SELECT CASE WHEN count(*) = 1 THEN min(i.id::text) ELSE NULL END
         FROM public.invoices i WHERE i.org_id = $1 AND i.lease_id = b.lease_id
           AND i.period_start >= b.month AND i.period_start < b.month + interval '1 month'
           AND i.source = 'recurring' AND i.status <> 'void') AS "billInvoiceId"
  FROM b124_rows b
  JOIN eligible_leases e ON e.lease_id = b.lease_id
  LEFT JOIN b124_targets t ON t.lease_id = b.lease_id
  LEFT JOIN LATERAL (
    SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = $1
     WHERE lp.org_id = $1 AND lp.lease_id = b.lease_id AND lp.role = 'primary' ORDER BY lp.id LIMIT 1
  ) tenant ON true
 WHERE ($4::text IS NULL OR b.filter_status = $4)
   AND ($5::date IS NULL OR (b.due_date, b.lease_id) > ($5::date, $6::uuid))
 ORDER BY b.due_date, b.lease_id LIMIT $7`;
const REPORT_SUMS = `
SELECT c.today::text, c.timezone, summary.*
  FROM (SELECT count(*)::int AS count,
       count(*) FILTER (WHERE group_order = 1)::int AS attached,
       count(*) FILTER (WHERE group_order = 0)::int AS other,
       (SELECT count(*)::int FROM bill_rows WHERE currency_count <> 1) AS invalid_currencies
  FROM selected_reports) summary CROSS JOIN calendar c`;
const REPORT_LIST = `
SELECT p.id::text, p.lease_id::text AS "leaseId", p.amount_minor::text AS "amountMinor", p.currency::text,
       p.paid_on::text AS "paidOn", to_char(p.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAt",
       p.source, p.bank_transaction_id::text AS "bankTransactionId", p.proof_file_id::text AS "proofFileId",
       pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place, c.display_name AS "tenantName",
       coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', a.lease_id::text, 'month', to_char(a.month, 'YYYY-MM'))
           ORDER BY a.month, a.lease_id) FROM attachments a WHERE a.report_id = p.id), '[]'::jsonb) AS "billRows",
       coalesce((SELECT min(a.attachment) FROM attachments a WHERE a.report_id = p.id), 'other') AS attachment
  FROM selected_reports p
  JOIN leases l ON l.id = p.lease_id AND l.org_id = $1
  JOIN properties pr ON pr.id = l.property_id AND pr.org_id = $1
  JOIN units u ON u.id = l.unit_id AND u.org_id = $1
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
  LEFT JOIN contacts c ON c.id = p.payer_contact_id AND c.org_id = $1
 WHERE ($4::int IS NULL OR (p.group_order, p.submitted_at, p.id) > ($4::int, $5::timestamptz, $6::uuid))
 ORDER BY p.group_order, p.submitted_at, p.id LIMIT $7`;
const PLACE = `
, target AS (SELECT b.due_date, b.lease_id FROM selected_bills b WHERE b.lease_id = $4::uuid)
SELECT EXISTS (SELECT 1 FROM target) AS found,
       (SELECT to_char(p.due_date, 'YYYY-MM-DD') FROM selected_bills p, target t
         WHERE (p.due_date, p.lease_id) < (t.due_date, t.lease_id) ORDER BY p.due_date DESC, p.lease_id DESC LIMIT 1) AS before_date,
       (SELECT p.lease_id::text FROM selected_bills p, target t
         WHERE (p.due_date, p.lease_id) < (t.due_date, t.lease_id) ORDER BY p.due_date DESC, p.lease_id DESC LIMIT 1) AS before_id`;
const statements = (population: string, list: string, rows: string, counted: string, reports: string) => ({ sums: population + SUMS.replaceAll("FROM selected_bills", `FROM ${counted}`), list: population + list,
  reportSums: reports + REPORT_SUMS, reportList: reports + REPORT_LIST, place: population + PLACE.replaceAll("FROM selected_bills ", `FROM ${rows} `) });
export type MonthStatement = keyof ReturnType<typeof statements>;
export const MONEY_MONTH_BEFORE = { off: statements(RECEIVED, LIST, "selected_bills", "selected_bills", POPULATION), on: statements(WITH_ENDED, LIST_WITH_ENDED, "b124_rows", "b124_counted", WITH_ENDED) };

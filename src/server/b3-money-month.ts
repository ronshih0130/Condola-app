import { ALLOCATION_BILLS_SQL, planPaymentAllocation, type AllocationInvoice } from "./payment-allocation";
import type { Client } from "pg";
import { brandV3ReadForOrg } from "./brand-v3";
import { leaseEndEnabledForOrg, type MoneyLeaseEnd, type MoneyStopBill, type MoneyStoppedBill, type StopKind } from "./b124-lease-end";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { PENDING_TENANT_REPORT_SQL } from "./b3-payment-eligibility";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

// Brand 3.0 phase 3 §3.1, accepted §4 rules 1–9. Read projections only.
// brand_v3 (including its v2 prerequisite) is the only item gate for this page.
export const MONEY_MONTH_LIST_LIMIT = 50;
export const MONEY_MONTH_FILTER_STATUSES = ["paid", "reported", "overdue", "due_today", "future"] as const;
export type MoneyMonthFilterStatus = typeof MONEY_MONTH_FILTER_STATUSES[number];
export const MONEY_MONTH_STATUSES = [...MONEY_MONTH_FILTER_STATUSES, "partial"] as const;
/** B-124 (R11-STOPPED-ROW): a month whose every bill was stopped. Display only: no tab, never counted.
 * MGT-157-AC9: `settled`, nothing is owed because a sent 退租結算 took it from the deposit. Billed, but not received; no tab either. */
export type MoneyMonthRowStatus = MoneyMonthStatus | "stopped" | "settled";
export type MoneyMonthStatus = typeof MONEY_MONTH_STATUSES[number];
export type MoneyMonthBill = {
  leaseId: string; month: string; place: string; tenantName: string | null; currency: string;
  dueDate: string; totalMinor: string; confirmedMinor: string; remainingMinor: string; status: MoneyMonthRowStatus;
  /** PLT-54: the lease property's local date at the captured instant; due/overdue are judged against it.
   * Classification input only, never rendered (PLT-54-AC2: no time zone shown). */
  propertyToday: string;
  /** B-124 (lease_end_invoices ON only): lease-end and stop facts for this row. Absent while the flag is OFF. */
  leaseEnd?: MoneyLeaseEnd;
  /** MGT-136-AC1: unique non-void recurring invoice for this lease/month; null if none or ambiguous. */
  billInvoiceId?: string | null;
};
export type MoneyFilteredTotal = {
  status: MoneyMonthFilterStatus | "settled"; currency: string; count: number; totalMinor: string; confirmedMinor: string; remainingMinor: string;
};
export type MoneyMonthCurrencyTotal = {
  currency: string; totalMinor: string; confirmedMinor: string; billedRows: number; paidRows: number;
};
export type MoneyMonthBills = { state: "off" } | { state: "unavailable" } | {
  /** Organization calendar: default-month selection and report dates only. PLT-54: due/overdue use each
   * row's propertyToday, never this value. */
  state: "ready"; month: string; today: string; timezone: string;
  /** No separately reviewed ended/archive expansion exists in rule 8. */
  population: "rent_roll_active_unarchived";
  /** Counts retain the underlying due-state buckets; partial is a display status, not a new tab. */
  counts: Record<MoneyMonthFilterStatus, number> & { all: number }; filteredCount: number;
  totals: MoneyMonthCurrencyTotal[];
  /** MGT-166-AC3: all filtered rows, before keyset pagination. */
  filteredTotals?: MoneyFilteredTotal[];
  /** MGT-165: selected month's overdue remaining amounts, before status/cursor pagination.
   * Optional for older injected snapshots; absence must never be presented as zero. */
  overdue?: { currency: string; amountMinor: string }[];
  /** All periods, including ended/archived debt, just like dashboard. Count is leases, not people. */
  outstanding: { leaseCount: number; currencies: { currency: string; amountMinor: string; leaseCount: number }[] };
  rows: MoneyMonthBill[]; nextCursor: string | null;
};
export type MoneyMonthReport = {
  id: string; leaseId: string; place: string; tenantName: string | null;
  amountMinor: string; currency: string; paidOn: string; submittedAt: string;
  source: "tenant_portal"; bankTransactionId: string | null; proofFileId: string | null;
  /** Allocation can span months/leases. Each target appears once; each report is counted once. */
  billRows: { leaseId: string; month: string }[];
  attachment: "allocation" | "oldest_unpaid" | "other";
};
export type MoneyMonthReports = { state: "off" } | { state: "unavailable" } | {
  state: "ready"; month: string; today: string; timezone: string; yourTurn: number; attachedCount: number; otherCount: number;
  /** Unmatched pending reports are month-independent, never assigned by paid/submitted date. */
  otherScope: "all_pending";
  attached: MoneyMonthReport[]; other: MoneyMonthReport[]; nextCursor: string | null;
};
type Deps = { v3?: (orgId: string) => Promise<boolean>; transaction?: typeof tx; now?: () => Date;
  /** B-124 item flag (lease_end_invoices); a failed lookup is OFF. */
  leaseEnd?: (orgId: string) => Promise<boolean> };
/** `leaseIds`: only these leases, for the pages of one home. All their bills then come at once, however many they are. */
type BillsInput = { month: string; status?: MoneyMonthFilterStatus; cursor?: string; leaseIds?: readonly string[] };
type ReportsInput = { month: string; cursor?: string; leaseIds?: readonly string[] };

/** MGT-141 round 6 supersedes screens.md month-page B.2 / phase-3 spec §3.1's
 * five-display-status restriction. Wording approved by Ron 2026-11-15 11:42 PT (PENDING-RON PR-018).
 * Paid > reported > overdue > partial (before/on due) > due today > future.
 * Only confirmed allocations determine partial/paid; invoice status/balance cannot override them.
 * The SQL CASE mirrors this projection, with separate due-state filter buckets. */
export function moneyMonthStatus(total: string, confirmed: string, pending: boolean, dueDate: string, today: string, remaining?: string): MoneyMonthStatus | "settled" {
  if (BigInt(total) > BigInt(0) && BigInt(confirmed) >= BigInt(total)) return "paid";
  // Nothing is owed although less was received: the rest was taken from the deposit.
  if (BigInt(total) > BigInt(0) && remaining === "0") return "settled";
  if (pending) return "reported";
  if (dueDate < today) return "overdue";
  if (BigInt(confirmed) > BigInt(0) && BigInt(confirmed) < BigInt(total)) return "partial";
  return dueDate === today ? "due_today" : "future";
}

/** $1 org, $2 first day of selected month, $3 one captured instant.
 * PLT-54 (Ron 2026-11-15, B-103) supersedes PR-011's organization-calendar due/overdue: each bill row is
 * judged against its lease property's local date, the exact 今天 overdue expression (b3-overdue-turns:
 * ($2::timestamptz AT TIME ZONE pr.timezone)::date on l.property_id; properties.timezone is NOT NULL, so
 * neither reader has a fallback). Month grouping stays by invoice period; the organization calendar
 * remains only for the default month and report dates.
 * Build ALL eligible months before attaching reports; navigation must not retarget a report.
 * Rent-roll space join preserved, including its whole-unit/by-room fallback and its lack of
 * a unit archived_at predicate. Rule 8 does not yet specify expansion to ended/archive rows.
 * Draft, void and written-off (B-124: a stopped bill is never receivable) and nonpositive invoices are not bills. Every charge on an eligible invoice is
 * in total_minor. Confirmed allocations (not cash dates, pending payments or status alone)
 * determine the confirmed amount. No planner hint without a measured RLS plan.
 */
const POPULATION_SQL = `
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
  SELECT p.* FROM payments p WHERE ${PENDING_TENANT_REPORT_SQL}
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
           WHEN b.confirmed + b.settled >= b.total THEN 'settled'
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
                  -- MGT-157-AC9: a part was received and the deposit settled the rest: that part stays in the month, as paid. moneyBillMatchesTab has the same rule.
                  WHEN b.status = 'settled' AND b.confirmed > 0 THEN 'paid'
                  ELSE b.status END AS filter_status
    FROM selected_bill_states b
), selected_reports AS (
  SELECT p.*, CASE WHEN EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id) THEN 1 ELSE 0 END AS group_order
    FROM pending_reports p
   WHERE EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id AND a.month = $2::date)
      OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.report_id = p.id)
)`;

/** Replaces the one place where a statement says `from`; a missing or repeated place fails at load. */
function anchored(sql: string, from: string, to: string) {
  if (sql.split(from).length !== 2) throw new Error(`money-month anchor missing: ${from.slice(0, 48)}`);
  return sql.replace(from, () => to);
}

const edited = (sql: string, edits: [from: string, to: string][]) => edits.reduce((out, [from, to]) => anchored(out, from, to), sql);

/**
 * The money page's own form of the population: the same rows and sums, read step by step, so that the time does not depend on
 * what the planner knows about the tables (right after an import it knows next to nothing). Joined in one go, a row was looked
 * up by its organization, that is by reading all of the organization's rows again, each with its row security. Here each row
 * is read by its own key alone, in a LATERAL subquery that OFFSET 0 keeps the planner from merging, and the organization is
 * compared outside it. The lease page has its own form of these steps, further down; the other readers of the population keep its text as it is.
 */
/** Ends a subquery that the planner may not merge into the statement around it. */
const APART = "OFFSET 0)";
const SHARE_LEASES = `JOIN LATERAL (SELECT pa.org_id, pa.invoice_id FROM payment_allocations pa WHERE pa.payment_id = p.id ${APART} pa ON pa.org_id = $1`;
const PENDING_REPORTS = `  SELECT p.* FROM payments p WHERE ${PENDING_TENANT_REPORT_SQL}\n`;
/** The month $2 of an invoice, for a subquery that reads the invoices of one lease. */
const IN_MONTH = "i.period_start >= $2::date AND i.period_start < ($2::date + interval '1 month')::date";
const LEASE_BILLS = "WHERE i.lease_id = e.lease_id";
const CONFIRMED_OF_BILL = `    LEFT JOIN LATERAL (
      SELECT sum(pa.amount_minor) AS confirmed
        FROM (SELECT pa.payment_id, pa.amount_minor FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.invoice_id = i.id ${APART} pa
        JOIN LATERAL (SELECT p.org_id, p.status FROM payments p WHERE p.id = pa.payment_id ${APART} p ON p.org_id = $1 AND p.status = 'confirmed'
    ) a ON true\n`;
// The leases of the pending reports, and of the bills they are allocated to: a report belongs to its lease's oldest unpaid
// bill, which can be in any month.
const REPORT_LEASES = `  SELECT p.lease_id FROM pending_reports p
  UNION
  SELECT i.lease_id FROM pending_reports p
    ${SHARE_LEASES}
    JOIN LATERAL (SELECT i.org_id, i.lease_id FROM invoices i WHERE i.id = pa.invoice_id ${APART} i ON i.org_id = $1
`;
const STEPS: [from: string, to: string][] = [
  // The payments that paid a bill are read with that bill, further down.
  ["), confirmed_allocations AS MATERIALIZED (\n" +
   "  SELECT pa.invoice_id, sum(pa.amount_minor) AS confirmed\n" +
   "    FROM payment_allocations pa\n" +
   "    JOIN payments p ON p.id = pa.payment_id AND p.org_id = $1 AND p.status = 'confirmed'\n" +
   "   WHERE pa.org_id = $1 GROUP BY pa.invoice_id\n",
   `), pending_reports AS MATERIALIZED (\n${PENDING_REPORTS}), report_leases AS MATERIALIZED (\n${REPORT_LEASES}`],
  [`), pending_reports AS (\n${PENDING_REPORTS}`, ""],
  ["    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1 AND r.archived_at IS NULL\n",
   `    LEFT JOIN LATERAL (SELECT r.id, r.org_id, r.unit_id, r.label, r.archived_at FROM rooms r WHERE r.id = l.target_room_id ${APART} r
      ON r.org_id = $1 AND r.archived_at IS NULL\n`],
  ["    JOIN units u ON u.org_id = $1 AND u.id = t.unit_id\n",
   `    JOIN LATERAL (SELECT u.id, u.org_id, u.property_id, u.label, u.rental_mode FROM units u WHERE u.id = t.unit_id ${APART} u ON u.org_id = $1\n`],
  ["    JOIN properties pr ON pr.id = u.property_id AND pr.org_id = $1 AND pr.archived_at IS NULL\n",
   `    JOIN LATERAL (SELECT pr.id, pr.org_id, pr.name, pr.timezone, pr.archived_at FROM properties pr WHERE pr.id = u.property_id ${APART} pr
      ON pr.org_id = $1 AND pr.archived_at IS NULL\n`],
  // The lease's property is the unit's; it is read by itself only if the two should differ.
  ["AT TIME ZONE lp.timezone)::date AS property_today\n", "AT TIME ZONE CASE WHEN t.lease_property_id = pr.id THEN pr.timezone ELSE lp.timezone END)::date AS property_today\n"],
  ["    JOIN properties lp ON lp.id = t.lease_property_id AND lp.org_id = $1\n" +
   "   WHERE (t.room_id IS NOT NULL AND u.rental_mode = 'by_room')\n",
   `    LEFT JOIN LATERAL (SELECT lp.org_id, lp.timezone FROM properties lp WHERE lp.id = t.lease_property_id AND t.lease_property_id <> pr.id ${APART} lp
      ON lp.org_id = $1
   WHERE (t.lease_property_id = pr.id OR lp.org_id = $1)
     AND ((t.room_id IS NOT NULL AND u.rental_mode = 'by_room')\n`],
  ["SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.org_id = $1 AND rx.archived_at IS NULL)))\n",
   `SELECT 1 FROM (SELECT rx.org_id, rx.archived_at FROM rooms rx WHERE rx.unit_id = u.id ${APART} rx WHERE rx.org_id = $1 AND rx.archived_at IS NULL))))\n`],
  ["    FROM invoices i\n" +
   "    JOIN eligible_leases e ON e.lease_id = i.lease_id\n" +
   "    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id\n",
   `    FROM eligible_leases e
    JOIN LATERAL (SELECT i.id, i.org_id, i.lease_id, i.period_start, i.currency, i.due_date, i.total_minor, i.deposit_settled_minor, i.status FROM invoices i
      ${LEASE_BILLS} ${APART} i ON i.org_id = $1
${CONFIRMED_OF_BILL}`],
  ["JOIN payment_allocations pa ON pa.payment_id = p.id AND pa.org_id = $1\n", `${SHARE_LEASES}\n`],
  ["SELECT 1 FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.payment_id = p.id)\n",
   `SELECT 1 FROM (SELECT pa.org_id FROM payment_allocations pa WHERE pa.payment_id = p.id ${APART} pa WHERE pa.org_id = $1)\n`],
];
const inSteps = (sql: string, more: [from: string, to: string][] = []) => edited(sql, [...STEPS, ...more]);
/** For the bills of the month $2: that month of every lease, and all months of the leases with a pending report. */
const billsOnly = (sql: string, month = IN_MONTH) => anchored(sql, `i.status FROM invoices i\n      ${LEASE_BILLS} ${APART}`,
  `i.status FROM invoices i\n      ${LEASE_BILLS} AND (${month}\n        OR i.lease_id = ANY(ARRAY(SELECT r.lease_id FROM report_leases r))) ${APART}`);
/** For the pending reports: their leases only. A month of ANY lease with bills in two currencies makes the reports unavailable;
 * such a month has a bill in another currency than its lease, so those few leases are read as well. */
const reportsOnly = (sql: string) => anchored(anchored(sql, REPORT_LEASES, `${REPORT_LEASES}  UNION
  SELECT l.id FROM leases l
    JOIN LATERAL (SELECT i.org_id FROM invoices i WHERE i.lease_id = l.id AND i.currency <> l.currency ${APART} i ON i.org_id = $1
   WHERE l.org_id = $1\n`),
  "   WHERE l.org_id = $1 AND l.status IN (", "   WHERE l.org_id = $1 AND l.id = ANY(ARRAY(SELECT r.lease_id FROM report_leases r)) AND l.status IN (");

/**
 * MGT-157-AC15 (lease_end_invoices ON): money received stays in its month, also when the lease is over. Each edit fits the plain text and
 * the step by step form.
 * The rent roll's homes (not archived, not let in another way since) decide who rents now, not which money came in: a lease that is over
 * keeps its months whatever became of its home.
 */
const LEASE_OVER = "('ended','terminated','cancelled')";
const HOMES_OF_ENDED: [from: string, to: string][] = [
  ["r.org_id = $1 AND r.archived_at IS NULL\n", `r.org_id = $1 AND (r.archived_at IS NULL OR l.status IN ${LEASE_OVER})\n`],
  ["pr.org_id = $1 AND pr.archived_at IS NULL\n", `pr.org_id = $1 AND (pr.archived_at IS NULL OR t.lease_status IN ${LEASE_OVER})\n`],
  ["(t.room_id IS NOT NULL AND u.rental_mode = 'by_room')\n", `(t.lease_status IN ${LEASE_OVER} OR t.room_id IS NOT NULL AND u.rental_mode = 'by_room')\n`],
];
const BILLS_POPULATION_SQL = billsOnly(inSteps(POPULATION_SQL)), REPORTS_POPULATION_SQL = reportsOnly(inSteps(POPULATION_SQL));

/** With ended leases a month whose bills were all stopped counts as paid when money was received for it; it has no status of its own.
 * MGT-157-AC9: what was taken from the deposit isn't due, and a month settled without any payment is in no count, as with a write-off.
 * filtered_totals is the last row of the wide table: it adds up what its rows show, so whole bills and settled months too. A stopped month
 * shows only what was received. */
const billsSummarySql = (population: string, rows: "selected_bills" | "b124_counted") => `${population}, counted_bills AS (
  SELECT * FROM ${rows} WHERE filter_status <> 'settled'
)
SELECT c.today::text, c.timezone,
       (SELECT count(*)::int FROM ${rows} WHERE currency_count <> 1) AS invalid_currencies,
       (SELECT count(*)::int FROM counted_bills) AS all_count,
       (SELECT coalesce(jsonb_object_agg(status, n), '{}'::jsonb) FROM
         (SELECT filter_status AS status, count(*)::int AS n FROM counted_bills GROUP BY filter_status) s) AS counts,
       (SELECT coalesce(jsonb_agg(t ORDER BY t.currency), '[]'::jsonb) FROM (
         SELECT currency, sum(total - settled)::text AS "totalMinor", sum(confirmed)::text AS "confirmedMinor",
                count(*)::int AS "billedRows", count(*) FILTER (WHERE filter_status = 'paid')::int AS "paidRows"
           FROM counted_bills GROUP BY currency) t) AS totals,
       (SELECT coalesce(jsonb_agg(o ORDER BY o.currency), '[]'::jsonb) FROM (
         SELECT currency, sum(remaining)::text AS "amountMinor"
           FROM ${rows} WHERE filter_status = 'overdue' GROUP BY currency) o) AS overdue,
       (SELECT coalesce(jsonb_agg(f ORDER BY f.status, f.currency), '[]'::jsonb) FROM (
         SELECT filter_status AS status, currency, count(*)::int AS count,
                sum(${rows === "b124_counted" ? "CASE WHEN counted THEN total ELSE confirmed END" : "total"})::text AS "totalMinor", sum(confirmed)::text AS "confirmedMinor",
                sum(remaining)::text AS "remainingMinor"
           FROM ${rows} GROUP BY filter_status, currency) f) AS filtered_totals,
       (SELECT count(DISTINCT lease_id)::int FROM invoices WHERE org_id = $1
          AND status IN ('open','partially_paid') AND balance_minor > 0) AS owing,
       (SELECT coalesce(jsonb_agg(o ORDER BY o.currency), '[]'::jsonb) FROM (
         SELECT currency::text, sum(balance_minor)::text AS "amountMinor",
                count(DISTINCT lease_id) FILTER (WHERE balance_minor > 0)::int AS "leaseCount"
           FROM invoices WHERE org_id = $1 AND status IN ('open','partially_paid') GROUP BY currency) o) AS outstanding
  FROM calendar c`;
export const BILLS_SUMMARY_SQL_FOR_TEST = billsSummarySql(BILLS_POPULATION_SQL, "selected_bills");

/**
 * MGT-169-AC3 (daily_ops_pay_confirm ON only): the month row a rejected tenant report belongs to is the one stored with
 * the rejection (payments.rejected_row_invoice_id, written by the 3.0 quiet rejection; migration 20261130130000). It is
 * read, never recomputed, so voiding or writing off that bill later cannot move it. A rejection without a stored bill
 * (an older one, or the legacy path) belongs to no row and is shown nowhere. $1 is the organization; `leaseFilter`
 * narrows the reports (a fixed SQL fragment, never input). updated_at is the rejection time (rejected is terminal).
 */
export const rejectedTargetsCte = (leaseFilter = "") => `rejected_all AS (
  SELECT p.id, p.lease_id, p.updated_at, p.rejected_row_invoice_id FROM payments p
   WHERE p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'rejected' AND p.rejected_row_invoice_id IS NOT NULL${leaseFilter}
), rejected_targets AS (
  SELECT r.id, r.lease_id AS report_lease, r.updated_at, i.lease_id, date_trunc('month', i.period_start)::date AS month
    FROM rejected_all r JOIN invoices i ON i.org_id = $1 AND i.id = r.rejected_row_invoice_id AND i.period_start IS NOT NULL
)`;

/** R35-REJ-DONE 「回報未通過・{日期}」 (temporary): per row of the selected month, the lease's latest rejected report if it
 * belongs to that row, until a newer report or payment arrives on the lease. $1 org, $2 first day of the month. */
export const REJECTED_LINES_SQL = `WITH ${rejectedTargetsCte()}, latest AS (
  SELECT DISTINCT ON (r.lease_id) r.id, r.lease_id, r.updated_at FROM rejected_all r ORDER BY r.lease_id, r.updated_at DESC, r.id DESC
)
SELECT DISTINCT ON (t.lease_id) t.lease_id::text AS lease_id, to_char(l.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
  FROM latest l JOIN rejected_targets t ON t.id = l.id
 WHERE t.month = $2::date
   AND NOT EXISTS (SELECT 1 FROM payments q WHERE q.org_id = $1 AND q.lease_id = l.lease_id AND q.id <> l.id AND q.created_at > l.updated_at)
 ORDER BY t.lease_id, l.updated_at DESC`;

/** MGT-169-AC3 看紀錄 (stays): rows of the selected month that own at least one rejected report, whatever came after.
 * $1 org, $2 first day of the month. */
export const REJECTED_LOG_LEASES_SQL = `WITH ${rejectedTargetsCte()}
SELECT DISTINCT t.lease_id::text AS lease_id FROM rejected_targets t WHERE t.month = $2::date`;

/** MGT-226-AC5: the same 看紀錄 also keeps the reports closed as a payment that was already recorded, on the row of each month that
 * this payment paid. Read by the server role. $1 org, $2 first day of the month. */
export const SAME_LOG_LEASES_SQL = `SELECT DISTINCT s.lease_id::text AS lease_id FROM app.payment_report_same s
  JOIN payment_allocations a ON a.org_id = s.org_id AND a.payment_id = s.payment_id
  JOIN invoices i ON i.org_id = a.org_id AND i.id = a.invoice_id
 WHERE s.org_id = $1 AND date_trunc('month', i.period_start) = $2::date`;

// MGT-136-AC1: count all RLS-visible recurring invoices for the row, not only receivable invoices.
const BILL_INVOICE_ID_SQL = `(SELECT CASE WHEN count(*) = 1 THEN min(i.id::text) ELSE NULL END
         FROM (SELECT i.id, i.org_id, i.period_start, i.source, i.status FROM public.invoices i WHERE i.lease_id = b.lease_id ${APART} i
         WHERE i.org_id = $1
           AND i.period_start >= b.month AND i.period_start < b.month + interval '1 month'
           AND i.source = 'recurring' AND i.status <> 'void') AS "billInvoiceId"`;

// The rows of the page are chosen first; names and details are read for them only.
const pageOf = (rows: "selected_bills" | "b124_rows") => `, page AS MATERIALIZED (
  SELECT b.* FROM ${rows} b
   WHERE ($4::text IS NULL OR b.filter_status = $4)
     AND ($5::date IS NULL OR (b.due_date, b.lease_id) > ($5::date, $6::uuid))
   ORDER BY b.due_date, b.lease_id LIMIT $7
)`;
const TENANT_NAME_JOIN = `LEFT JOIN LATERAL (
    SELECT c.display_name FROM (SELECT lp.id, lp.org_id, lp.contact_id, lp.role FROM lease_parties lp WHERE lp.lease_id = b.lease_id ${APART} lp
      JOIN LATERAL (SELECT c.org_id, c.display_name FROM contacts c WHERE c.id = lp.contact_id ${APART} c ON c.org_id = $1
     WHERE lp.org_id = $1 AND lp.role = 'primary' ORDER BY lp.id LIMIT 1
  ) tenant ON true`;
// $4 status, $5 last due date, $6 last lease id, $7 lookahead limit.
export const BILLS_LIST_SQL_FOR_TEST = `${BILLS_POPULATION_SQL}${pageOf("selected_bills")}
SELECT b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.place,
       tenant.display_name AS "tenantName", b.currency, b.due_date::text AS "dueDate",
       b.total::text AS "totalMinor", b.confirmed::text AS "confirmedMinor", b.remaining::text AS "remainingMinor",
       b.property_today::text AS "propertyToday", b.has_pending_report,
       ${BILL_INVOICE_ID_SQL}
  FROM page b
  ${TENANT_NAME_JOIN}
 ORDER BY b.due_date, b.lease_id`;

/**
 * B-124 S2a (lease_end_invoices ON; MGT-157-AC7/AC8, R11-PAY-LEASEEND, R11-STOPPED-ROW; design note r2 §3.2).
 * Built from POPULATION_SQL by exact anchors (a missing anchor fails at load), so the OFF text stays the base text:
 *  - leases that ended (ended / terminated / cancelled) join the population, but only for months that hold a
 *    collectible or a stopped bill, and for the bills that money was received for (MGT-157-AC15), whatever became of the home;
 *  - each lease carries app.b124_lease_ended (the complement of B-124 S1's dunning rule, on the organization date);
 *  - stopped invoices of the month (void / written_off) form a separate part: a month with any stop always yields a row
 *    carrying the stop facts (paid + stopped included). What was received before a bill was written off counts as due and as
 *    received (AC15); a stopped month without it is in no count and in no total;
 *  - can_stop / can_void mirror app.b124_stop_bill's eligibility (lease-ended, a collectible bill, no submitted
 *    payment on the lease, no issued e-invoice; void only with no money against the bill: B-124 DEFAULT (OQ-2)).
 */
// The money page's month rule for ended leases: months that still hold a collectible or a stopped bill, and every bill that money
// was received for (AC15: by its confirmed payments, so a bill that is only marked as paid is no new debt). Named so the
// lease page (MGT-180-AC4), which lists every bill of its one lease, can drop exactly this clause.
const B124_COLLECTIBLE_MONTH =
    "     AND (e.lease_status IN ('pending_signature','active') OR EXISTS (SELECT 1 FROM invoices x WHERE x.org_id = $1 AND x.lease_id = i.lease_id\n" +
    "       AND x.period_start IS NOT NULL AND date_trunc('month', x.period_start) = date_trunc('month', i.period_start)\n" +
    "       AND (x.status IN ('void','written_off') OR (x.status IN ('open','partially_paid') AND x.balance_minor > 0))) OR coalesce(a.confirmed, 0) + i.deposit_settled_minor > 0)\n";
const B124_TARGETS = `  SELECT i.lease_id, bool_or(i.einvoice_status IN ('issued','allowance_issued')) AS einvoice,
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
`;
const B124_RENT_ROLL_SQL = [
  ["r.id AS room_id, r.label AS room_label,\n",
    "r.id AS room_id, r.label AS room_label,\n         l.status::text AS lease_status, l.terminated_on, l.moved_out_on, l.end_date AS lease_end_on,\n"],
  ["WHERE l.org_id = $1 AND l.status IN ('pending_signature','active')\n",
    "WHERE l.org_id = $1 AND l.status IN ('pending_signature','active','ended','terminated','cancelled')\n"],
  ["SELECT t.lease_id, pr.name || ' ' || u.label",
    "SELECT t.lease_id, t.lease_status,\n         app.b124_lease_ended(t.lease_status, t.terminated_on, t.moved_out_on, (SELECT c.today FROM calendar c)) AS lease_ended,\n" +
    "         coalesce(t.moved_out_on, t.terminated_on, t.lease_end_on) AS lease_end_date,\n         pr.name || ' ' || u.label"],
  ["     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL\n",
    "     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL\n" + B124_COLLECTIBLE_MONTH],
].reduce((sql, [from, to]) => anchored(sql, from, to), POPULATION_SQL) + `, b124_stop_invoices AS (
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
${B124_TARGETS}), b124_rows AS (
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
  SELECT * FROM b124_rows WHERE counted OR filter_status = 'paid'
)`;
const B124_POPULATION_SQL = edited(B124_RENT_ROLL_SQL, HOMES_OF_ENDED);

// The same steps for the parts that lease_end_invoices adds.
const STOP_LINES = "SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = s.id AND", BILL_LINES = STOP_LINES.replace("= s.id", "= i.id");
const ownLines = (sql: string, from: string) => sql.replaceAll(from, from.replace("invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = ",
  "(SELECT il.org_id, il.charge_type FROM invoice_lines il WHERE il.invoice_id = ").replace(".id AND", `.id ${APART} il WHERE il.org_id = $1 AND`));
const ENDED_MONTH_STEP: [from: string, to: string] = ["(SELECT 1 FROM invoices x WHERE x.org_id = $1 AND x.lease_id = i.lease_id\n",
  `(SELECT 1 FROM (SELECT x.org_id, x.period_start, x.status, x.balance_minor FROM invoices x WHERE x.lease_id = i.lease_id ${APART} x WHERE x.org_id = $1\n`];
/** Still with the rent roll's homes: the money page adds the homes of ended leases, the lease page drops the condition altogether. */
const B124_RENT_ROLL_STEPS = ownLines(inSteps(B124_RENT_ROLL_SQL, [
  ENDED_MONTH_STEP,
  ["    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id\n" +
   "    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id\n" +
   "   WHERE i.org_id = $1 AND i.status IN ('void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL\n" +
   "     AND date_trunc('month', i.period_start)::date = $2::date\n",
   `    FROM eligible_leases e
    JOIN LATERAL (SELECT i.id, i.org_id, i.period_start, i.currency, i.due_date, i.balance_minor, i.total_minor, i.deposit_settled_minor, i.status, i.updated_at FROM invoices i
      ${LEASE_BILLS} AND ${IN_MONTH} ${APART} i ON i.org_id = $1
${CONFIRMED_OF_BILL}   WHERE i.status IN ('void','written_off') AND i.total_minor > 0\n`],
  // Read by the list for the rows of its page, below.
  [`), b124_targets AS (\n${B124_TARGETS}`, ""],
]), STOP_LINES), B124_STEPS = edited(B124_RENT_ROLL_STEPS, HOMES_OF_ENDED);
/** What can still be collected on the lease of row b in the month; no row when nothing can. */
const TARGETS_OF_ROW = ownLines([
  ["  SELECT i.lease_id, bool_or(", "  SELECT bool_or("],
  ["    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id\n",
   `    FROM (SELECT i.id, i.org_id, i.period_start, i.due_date, i.balance_minor, i.total_minor, i.paid_minor, i.deposit_settled_minor, i.status, i.einvoice_status FROM invoices i
      WHERE i.lease_id = b.lease_id AND ${IN_MONTH} ${APART} i\n`],
  ["   GROUP BY i.lease_id\n", "  HAVING count(*) > 0\n"],
].reduce((sql, [from, to]) => anchored(sql, from, to), B124_TARGETS), BILL_LINES);
const B124_BILLS_POPULATION_SQL = billsOnly(B124_STEPS), B124_REPORTS_POPULATION_SQL = reportsOnly(B124_STEPS);

export const B124_BILLS_SUMMARY_SQL_FOR_TEST = billsSummarySql(B124_BILLS_POPULATION_SQL, "b124_counted");

/**
 * B-079 S1 (MGT-140-AC1 繳款, MGT-140-AC6, MGT-145-AC1 rent chip): one tenant's month rows for the six organization
 * months up to this one, and every later month that already has a bill (a first bill can be next month's), from the
 * SAME effective population as the money month page, so the overview line, the 訊息 chip and the month page row agree. The caller picks the text by the same B-124 item flag as moneyMonthBills
 * (lease_end_invoices; a failed lookup is OFF) and applies moneyMonthStatus to counted rows; a month whose every bill
 * was stopped is `stopped` (R11-STOPPED-ROW), exactly as the month page shows it. $1 org, $2 any first-of-month (the
 * selected-month parts are unused), $3 one captured instant, $4 the tenant's lease ids.
 */
const TENANT_MONTHS_START = `date_trunc('month', c.today)::date - interval '5 months'`;
const TENANT_MONTHS_COLUMNS = `b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.currency, b.currency_count,
       b.due_date::text AS "dueDate", b.total::text AS "totalMinor", b.confirmed::text AS "confirmedMinor",
       b.remaining::text AS "remainingMinor", b.property_today::text AS "propertyToday",
       EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id = b.lease_id AND a.month = b.month) AS has_pending_report,
       true AS counted, to_char(date_trunc('month', c.today), 'YYYY-MM') AS "currentMonth"`;
export const TENANT_MONTHS_SQL_FOR_TEST = `${POPULATION_SQL}
SELECT ${TENANT_MONTHS_COLUMNS}
  FROM bill_rows b CROSS JOIN calendar c
 WHERE b.lease_id = ANY($4::uuid[]) AND b.month >= ${TENANT_MONTHS_START}
 ORDER BY 2 DESC, 1`;
/** The population of the leases `ids` alone, this month by the organization's calendar ($2 isn't asked): from each of them to its own bills, so that
 * the rows read follow the leases shown and neither the company nor its ended leases. An ended lease counts only if it is one of `ids`. */
const THIS_MONTH = IN_MONTH.replaceAll("$2::date", "(SELECT date_trunc('month', c.today)::date FROM calendar c)");
const shownLeases = (ids: string) => anchored(billsOnly(B124_STEPS, THIS_MONTH), "   WHERE l.org_id = $1 AND l.status IN (",
  `   WHERE l.org_id = $1 AND l.id = ANY(${ids}) AND l.status IN (`);
/** MGT-175: batch the current month and its exact attached report for list rows.
 * This is the same rent status source as the record pages, not another ledger. */
export const mgt175CurrentMonthSql = (ids: string, reports: boolean) => listMonthsSql(shownLeases(ids), ids, reports, false);
/** The same for the lease list: of each lease the oldest month that is overdue or reported. */
export const mgt175OpenMonthsSql = (leaseEnd: boolean, ids: string, reports: boolean) => listMonthsSql(leaseEnd ? B124_POPULATION_SQL : POPULATION_SQL, ids, reports, true);
function listMonthsSql(source: string, ids: string, reports: boolean, allOpen: boolean) {
  const attached = "EXISTS (SELECT 1 FROM attachments a WHERE a.lease_id=b.lease_id AND a.month=b.month)";
  return `${source}
    SELECT ${allOpen?"DISTINCT ON (b.lease_id)":""} ${TENANT_MONTHS_COLUMNS},
      ${reports ? "(SELECT a.report_id::text FROM attachments a JOIN pending_reports pr ON pr.id=a.report_id WHERE a.lease_id=b.lease_id AND a.month=b.month ORDER BY pr.created_at,pr.id LIMIT 1)" : "NULL::text"} AS "reportId"
    FROM bill_rows b CROSS JOIN calendar c WHERE b.lease_id = ANY(${ids})
    ${allOpen ? `AND b.confirmed+b.settled<b.total AND (b.due_date<b.property_today ${reports?`OR ${attached}`:""})
      ORDER BY b.lease_id,${reports?`CASE WHEN ${attached} THEN 0 ELSE 1 END,`:""} b.due_date,b.month` : "AND b.month=date_trunc('month',c.today)::date"}`;
}
/** lease_end_invoices ON: the B-124 population (ended leases with a collectible or stopped bill that month) plus the
 * stopped-only months, as B124_BILLS_LIST_SQL_FOR_TEST builds them for one selected month. */
export const B124_TENANT_MONTHS_SQL_FOR_TEST = `${B124_POPULATION_SQL}, b079_tenant_stops AS (
  SELECT i.lease_id, date_trunc('month', i.period_start)::date AS month, min(i.currency::text) AS currency,
         count(DISTINCT i.currency)::int AS currency_count, min(i.due_date) AS due_date, e.property_today
    FROM invoices i JOIN eligible_leases e ON e.lease_id = i.lease_id
   WHERE i.org_id = $1 AND i.lease_id = ANY($4::uuid[]) AND i.status IN ('void','written_off') AND i.total_minor > 0
     AND i.period_start IS NOT NULL
   GROUP BY i.lease_id, date_trunc('month', i.period_start), e.property_today
)
SELECT ${TENANT_MONTHS_COLUMNS}
  FROM bill_rows b CROSS JOIN calendar c
 WHERE b.lease_id = ANY($4::uuid[]) AND b.month >= ${TENANT_MONTHS_START}
UNION ALL
SELECT s.lease_id::text, to_char(s.month, 'YYYY-MM'), s.currency, s.currency_count, s.due_date::text, '0', '0', '0',
       s.property_today::text, false, false, to_char(date_trunc('month', c.today), 'YYYY-MM')
  FROM b079_tenant_stops s CROSS JOIN calendar c
 WHERE s.month >= ${TENANT_MONTHS_START}
   AND NOT EXISTS (SELECT 1 FROM bill_rows b WHERE b.lease_id = s.lease_id AND b.month = s.month)
 ORDER BY 2 DESC, 1`;

// $4 status, $5 last due date, $6 last lease id, $7 lookahead limit. Stopped-only rows carry filter_status 'stopped'.
export const B124_BILLS_LIST_SQL_FOR_TEST = `${B124_BILLS_POPULATION_SQL}${pageOf("b124_rows")}
SELECT b.lease_id::text AS "leaseId", to_char(b.month, 'YYYY-MM') AS month, b.place,
       tenant.display_name AS "tenantName", b.currency, b.due_date::text AS "dueDate",
       b.total::text AS "totalMinor", b.confirmed::text AS "confirmedMinor", b.remaining::text AS "remainingMinor",
       b.property_today::text AS "propertyToday", b.has_pending_report, b.counted, b.currency_count,
       e.lease_ended, e.lease_end_date::text AS lease_end_date,
       b.stop_count, b.stop_amount::text AS stop_amount, b.stop_kind, b.stop_items, coalesce(t.bills, '[]'::jsonb) AS bills,
       coalesce(e.lease_ended AND t.bills IS NOT NULL AND NOT t.einvoice AND NOT EXISTS (
         SELECT 1 FROM (SELECT sp.org_id, sp.status FROM payments sp WHERE sp.lease_id = b.lease_id ${APART} sp WHERE sp.org_id = $1 AND sp.status = 'submitted'), false) AS can_stop,
       coalesce(NOT t.paid, false) AS can_void,
       ${BILL_INVOICE_ID_SQL}
  FROM page b
  JOIN eligible_leases e ON e.lease_id = b.lease_id
  LEFT JOIN LATERAL (
${TARGETS_OF_ROW}  ) t ON true
  ${TENANT_NAME_JOIN}
 ORDER BY b.due_date, b.lease_id`;

export const REPORTS_SUMMARY_SQL_FOR_TEST = `${REPORTS_POPULATION_SQL}
SELECT c.today::text, c.timezone, summary.*
  FROM (SELECT count(*)::int AS count,
       count(*) FILTER (WHERE group_order = 1)::int AS attached,
       count(*) FILTER (WHERE group_order = 0)::int AS other,
       (SELECT count(*)::int FROM bill_rows WHERE currency_count <> 1) AS invalid_currencies
  FROM selected_reports) summary CROSS JOIN calendar c`;

// $4 group (other first), $5 submitted timestamp (full microseconds), $6 id, $7 lookahead.
export const REPORTS_LIST_SQL_FOR_TEST = `${REPORTS_POPULATION_SQL}
SELECT p.id::text, p.lease_id::text AS "leaseId", p.amount_minor::text AS "amountMinor", p.currency::text,
       p.paid_on::text AS "paidOn", to_char(p.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAt",
       p.source, p.bank_transaction_id::text AS "bankTransactionId", p.proof_file_id::text AS "proofFileId",
       pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place, c.display_name AS "tenantName",
       coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', a.lease_id::text, 'month', to_char(a.month, 'YYYY-MM'))
           ORDER BY a.month, a.lease_id) FROM attachments a WHERE a.report_id = p.id), '[]'::jsonb) AS "billRows",
       coalesce((SELECT min(a.attachment) FROM attachments a WHERE a.report_id = p.id), 'other') AS attachment
  FROM selected_reports p
  JOIN LATERAL (SELECT l.org_id, l.property_id, l.unit_id, l.target_room_id FROM leases l WHERE l.id = p.lease_id ${APART} l ON l.org_id = $1
  JOIN LATERAL (SELECT pr.org_id, pr.name FROM properties pr WHERE pr.id = l.property_id ${APART} pr ON pr.org_id = $1
  JOIN LATERAL (SELECT u.org_id, u.label FROM units u WHERE u.id = l.unit_id ${APART} u ON u.org_id = $1
  LEFT JOIN LATERAL (SELECT r.org_id, r.label FROM rooms r WHERE r.id = l.target_room_id ${APART} r ON r.org_id = $1
  LEFT JOIN LATERAL (SELECT c.org_id, c.display_name FROM contacts c WHERE c.id = p.payer_contact_id ${APART} c ON c.org_id = $1
 WHERE ($4::int IS NULL OR (p.group_order, p.submitted_at, p.id) > ($4::int, $5::timestamptz, $6::uuid))
 ORDER BY p.group_order, p.submitted_at, p.id LIMIT $7`;

// B-124 (lease_end_invoices ON; Codex code r1 BLOCKING 2): the report attachment queries use the same population as
// the bills, so a pending report on an ended lease attaches to its lease-end bill (no reported-without-report row).
export const B124_REPORTS_SUMMARY_SQL_FOR_TEST = anchored(REPORTS_SUMMARY_SQL_FOR_TEST, REPORTS_POPULATION_SQL, B124_REPORTS_POPULATION_SQL);
export const B124_REPORTS_LIST_SQL_FOR_TEST = anchored(REPORTS_LIST_SQL_FOR_TEST, REPORTS_POPULATION_SQL, B124_REPORTS_POPULATION_SQL);

/** The bills of some leases only, whose ids are in $n, and the reports that are of one of these leases or name one of their bills. A report that names
 * a bill of a lease outside the list is there without that bill. */
const forLeases = (sql: string, n: number) => anchored(anchored(sql, " AND l.status IN (", ` AND l.id = ANY($${n}::uuid[]) AND l.status IN (`), PENDING_REPORTS,
  `${PENDING_REPORTS}     AND (p.lease_id = ANY($${n}::uuid[]) OR EXISTS (SELECT 1 FROM (SELECT pa.org_id, pa.invoice_id FROM payment_allocations pa WHERE pa.payment_id = p.id ${APART} pa
       JOIN invoices i ON i.id = pa.invoice_id AND i.org_id = $1 WHERE pa.org_id = $1 AND i.lease_id = ANY($${n}::uuid[])))\n`);
/** Without a lease list the statement is the money page's own text, unchanged. */
const scopedSql = (sql: string, n: number, ids?: readonly string[]) => ids ? forLeases(sql, n) : sql;

type Cursor = { v: 1; kind: "bills" | "reports"; org: string; month: string; status: MoneyMonthStatus | null; date: string; id: string; group?: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}
function inputMonth(month: string): string {
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Invalid month");
  return `${month}-01`;
}
function readCursor(value: string | undefined, expected: Pick<Cursor, "kind" | "org" | "month" | "status">): Cursor | null {
  if (value === undefined) return null;
  if (!value || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid cursor");
  const c = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
  if (!c || c.v !== 1 || c.kind !== expected.kind || c.org !== expected.org || c.month !== expected.month || c.status !== expected.status
      || typeof c.id !== "string" || !uuid.test(c.id) || typeof c.date !== "string") throw new Error("Invalid cursor scope");
  if (c.kind === "bills" ? !validDate(c.date) :
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(c.date) || !Number.isFinite(Date.parse(c.date))
      || new Date(c.date).toISOString().slice(0, 19) !== c.date.slice(0, 19) || ![0, 1].includes(c.group!)) {
    throw new Error("Invalid cursor position");
  }
  return c;
}
const cursorFor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");

type BillsSummary = {
  today: string; timezone: string; invalid_currencies: number; all_count: number;
  counts: Partial<Record<MoneyMonthFilterStatus, number>>; totals: MoneyMonthCurrencyTotal[];
  overdue?: { currency: string; amountMinor: string }[];
  filtered_totals?: MoneyFilteredTotal[];
  owing: number; outstanding: { currency: string; amountMinor: string; leaseCount: number }[];
};
type ReportsSummary = { today: string; timezone: string; count: number; attached: number; other: number; invalid_currencies: number };
type BillRow = Omit<MoneyMonthBill, "status" | "leaseEnd"> & { has_pending_report: boolean } & Partial<{
  counted: boolean; currency_count: number; lease_ended: boolean | null; lease_end_date: string | null;
  stop_count: number | null; stop_amount: string | null; stop_kind: string | null; stop_items: unknown; bills: unknown;
  can_stop: boolean; can_void: boolean }>;

/** B-124: the lease-end and stop facts of one ON row; strict, so an unexpected shape is a read failure. */
const CHARGES = ["rent", "utility", "bill"];
const KINDS = ["void", "written_off"];
function stopItemsOf(value: unknown): MoneyStoppedBill[] {
  if (!Array.isArray(value) || !value.every(x => x && typeof x === "object" && Object.keys(x).sort().join() === "charge,kind"
    && CHARGES.includes((x as MoneyStoppedBill).charge) && KINDS.includes((x as MoneyStoppedBill).kind))) throw new Error("Invalid stop items");
  return value as MoneyStoppedBill[];
}
function stopBillsOf(value: unknown): MoneyStopBill[] {
  if (!Array.isArray(value) || !value.every(x => x && typeof x === "object" && Object.keys(x).sort().join() === "amountMinor,charge,id,paid"
    && /^[0-9a-f-]{36}$/.test((x as MoneyStopBill).id) && CHARGES.includes((x as MoneyStopBill).charge)
    && /^[1-9][0-9]{0,18}$/.test((x as MoneyStopBill).amountMinor) && typeof (x as MoneyStopBill).paid === "boolean")) throw new Error("Invalid stop bills");
  return value as MoneyStopBill[];
}
function leaseEndOf(row: BillRow): MoneyLeaseEnd {
  const stop = row.stop_count ? { count: row.stop_count, amountMinor: String(row.stop_amount), kind: row.stop_kind as StopKind,
    items: stopItemsOf(row.stop_items) } : null;
  if (typeof row.counted !== "boolean" || row.currency_count !== 1 || typeof row.can_stop !== "boolean" || typeof row.can_void !== "boolean"
    || (stop && (!/^[0-9]{1,19}$/.test(stop.amountMinor) || !["void", "written_off"].includes(stop.kind)))
    || (!row.counted && !stop) || (row.lease_end_date !== null && row.lease_end_date !== undefined && !validDate(row.lease_end_date))) {
    throw new Error("Invalid lease-end row");
  }
  const bills = stopBillsOf(row.bills);
  return { ended: row.lease_ended === true, endDate: row.lease_end_date ?? null, stop, bills, canStop: row.can_stop && bills.length > 0,
    canVoid: row.can_void, counted: row.counted };
}

export async function moneyMonthBills(session: Session, input: BillsInput, deps: Deps = {}): Promise<MoneyMonthBills> {
  const v3 = deps.v3 ?? brandV3ReadForOrg;
  const transaction = deps.transaction ?? tx;
  try {
    if (!(await v3(session.orgId))) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "stmt.view");
    assertPerm(admitted, "stmt.view");
    const month = inputMonth(input.month);
    if (input.status !== undefined && !MONEY_MONTH_FILTER_STATUSES.includes(input.status)) throw new Error("Invalid status");
    const limit = Math.max(MONEY_MONTH_LIST_LIMIT, input.leaseIds?.length ?? 0);
    const scope = { kind: "bills" as const, org: admitted.orgId, month: input.month, status: input.status ?? null };
    const cursor = readCursor(input.cursor, scope);
    const now = (deps.now ?? (() => new Date()))().toISOString();
    // B-124: the item flag picks the SQL; OFF runs the base text (a failed lookup is OFF).
    const leaseEnd = await (deps.leaseEnd ?? leaseEndEnabledForOrg)(admitted.orgId).catch(() => false) === true;
    return await transaction(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      // Measured (58 invoices, authenticated, RLS): 1.9 s without, 15 ms with. Same setting as staffPaymentTurns:
      // under RLS the planner ignores partial-index selectivity; this read-only transaction only.
      await client.query("SET LOCAL enable_seqscan = off");
      return withEffectiveReadAuthority(client, admitted, "stmt.view", async () => {
        const staff = await client.query<{ ok: boolean | null }>(
          "SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [admitted.orgId]);
        if (staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
        const params = [admitted.orgId, month, now];
        const summary = (await client.query<BillsSummary>(scopedSql(leaseEnd ? B124_BILLS_SUMMARY_SQL_FOR_TEST : BILLS_SUMMARY_SQL_FOR_TEST, 4, input.leaseIds), input.leaseIds ? [...params, input.leaseIds] : params)).rows[0];
        if (!summary || summary.invalid_currencies !== 0) throw new Error("Incomplete bill summary");
        const counts = { all: summary.all_count, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0, ...summary.counts };
        const page = (await client.query<BillRow>(scopedSql(leaseEnd ? B124_BILLS_LIST_SQL_FOR_TEST : BILLS_LIST_SQL_FOR_TEST, 8, input.leaseIds),
          [...params, input.status ?? null, cursor?.date ?? null, cursor?.id ?? null, limit + 1, ...(input.leaseIds ? [input.leaseIds] : [])])).rows;
        const rows = page.slice(0, limit).map((raw): MoneyMonthBill => {
          const { has_pending_report } = raw;
          const row = { leaseId: raw.leaseId, month: raw.month, place: raw.place, tenantName: raw.tenantName, currency: raw.currency, dueDate: raw.dueDate,
            totalMinor: raw.totalMinor, confirmedMinor: raw.confirmedMinor, remainingMinor: raw.remainingMinor, propertyToday: raw.propertyToday, billInvoiceId: raw.billInvoiceId ?? null };
          // PLT-54: never fall back to the organization date; a missing property date is unavailable.
          if (!validDate(row.propertyToday)) throw new Error("Missing property date");
          if (!leaseEnd) return { ...row, status: moneyMonthStatus(row.totalMinor, row.confirmedMinor, has_pending_report, row.dueDate, row.propertyToday, row.remainingMinor) };
          const facts = leaseEndOf(raw);
          return { ...row, leaseEnd: facts, status: facts.counted
            ? moneyMonthStatus(row.totalMinor, row.confirmedMinor, has_pending_report, row.dueDate, row.propertyToday, row.remainingMinor) : "stopped" };
        });
        const last = rows.at(-1);
        return { state: "ready" as const, month: input.month, today: summary.today, timezone: summary.timezone,
          population: "rent_roll_active_unarchived" as const, counts, filteredCount: input.status ? counts[input.status] : counts.all,
          totals: summary.totals, outstanding: { leaseCount: summary.owing, currencies: summary.outstanding }, rows,
          ...(summary.filtered_totals ? { filteredTotals: summary.filtered_totals } : {}),
          ...(summary.overdue ? { overdue: summary.overdue } : {}),
          nextCursor: page.length > limit && last ? cursorFor({ v: 1, ...scope, date: last.dueDate, id: last.leaseId }) : null };
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("b3_money_month_bills", error);
    return { state: "unavailable" };
  }
}

export async function moneyMonthReports(session: Session, input: ReportsInput, deps: Deps = {}): Promise<MoneyMonthReports> {
  const v3 = deps.v3 ?? brandV3ReadForOrg;
  const transaction = deps.transaction ?? tx;
  try {
    if (!(await v3(session.orgId))) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "pay.record");
    assertPerm(admitted, "pay.record");
    const month = inputMonth(input.month);
    const scope = { kind: "reports" as const, org: admitted.orgId, month: input.month, status: null };
    const cursor = readCursor(input.cursor, scope);
    const now = (deps.now ?? (() => new Date()))().toISOString();
    // B-124: the same item flag as the bills, so both lists share one population (a failed lookup is OFF).
    const leaseEnd = await (deps.leaseEnd ?? leaseEndEnabledForOrg)(admitted.orgId).catch(() => false) === true;
    return await transaction(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      // Measured (58 invoices, authenticated, RLS): 1.9 s without, 15 ms with. Same setting as staffPaymentTurns:
      // under RLS the planner ignores partial-index selectivity; this read-only transaction only.
      await client.query("SET LOCAL enable_seqscan = off");
      return withEffectiveReadAuthority(client, admitted, "pay.record", async () => {
        const staff = await client.query<{ ok: boolean | null }>(
          "SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [admitted.orgId]);
        if (staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
        const params = [admitted.orgId, month, now];
        const summary = (await client.query<ReportsSummary>(scopedSql(leaseEnd ? B124_REPORTS_SUMMARY_SQL_FOR_TEST : REPORTS_SUMMARY_SQL_FOR_TEST, 4, input.leaseIds), input.leaseIds ? [...params, input.leaseIds] : params)).rows[0];
        if (!summary || summary.invalid_currencies !== 0) throw new Error("Incomplete report summary");
        const page = (await client.query<MoneyMonthReport>(scopedSql(leaseEnd ? B124_REPORTS_LIST_SQL_FOR_TEST : REPORTS_LIST_SQL_FOR_TEST, 8, input.leaseIds),
          [...params, cursor?.group ?? null, cursor?.date ?? null, cursor?.id ?? null, MONEY_MONTH_LIST_LIMIT + 1, ...(input.leaseIds ? [input.leaseIds] : [])])).rows;
        const rows = page.slice(0, MONEY_MONTH_LIST_LIMIT), last = rows.at(-1);
        return { state: "ready" as const, month: input.month, today: summary.today, timezone: summary.timezone, yourTurn: summary.count, attachedCount: summary.attached,
          otherCount: summary.other, otherScope: "all_pending" as const,
          attached: rows.filter(r => r.attachment !== "other"), other: rows.filter(r => r.attachment === "other"),
          nextCursor: page.length > MONEY_MONTH_LIST_LIMIT && last ? cursorFor({ v: 1, ...scope, date: last.submittedAt,
            id: last.id, group: last.attachment === "other" ? 0 : 1 }) : null };
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("b3_money_month_reports", error);
    return { state: "unavailable" };
  }
}

/**
 * B-064 / PLT-43-AC8 staff money-month highlight: the 「全部」 page that starts AT the target bill row (lease, month), found
 * with ONE keyset query over the reader's own population (BILLS_POPULATION_SQL) — the key of the row just
 * before the target in the list order (due_date, lease_id) becomes the cursor. Same admission as moneyMonthBills.
 * `found: false` (void invoice, ended lease, no such row) means: open the month's first page without a highlight.
 * The money page passes its own lease_end_invoices decision (`deps.leaseEnd`); without it the base rows are searched.
 */
const billCursorSql = (population: string, rows: "selected_bills" | "b124_rows") => `${population}
, target AS (SELECT b.due_date, b.lease_id FROM ${rows} b WHERE b.lease_id = $4::uuid)
SELECT EXISTS (SELECT 1 FROM target) AS found,
       (SELECT to_char(p.due_date, 'YYYY-MM-DD') FROM ${rows} p, target t
         WHERE (p.due_date, p.lease_id) < (t.due_date, t.lease_id) ORDER BY p.due_date DESC, p.lease_id DESC LIMIT 1) AS before_date,
       (SELECT p.lease_id::text FROM ${rows} p, target t
         WHERE (p.due_date, p.lease_id) < (t.due_date, t.lease_id) ORDER BY p.due_date DESC, p.lease_id DESC LIMIT 1) AS before_id`;
export const BILL_CURSOR_SQL_FOR_TEST = billCursorSql(BILLS_POPULATION_SQL, "selected_bills");
/** The rows the page lists with lease_end_invoices ON: ended leases and stopped months too. */
export const B124_BILL_CURSOR_SQL_FOR_TEST = billCursorSql(B124_BILLS_POPULATION_SQL, "b124_rows");
export type MoneyBillCursor = { found: false } | { found: true; cursor: string | undefined };
export async function moneyMonthBillCursor(session: Session, month: string, leaseId: string, deps: Deps = {}): Promise<MoneyBillCursor> {
  const v3 = deps.v3 ?? brandV3ReadForOrg;
  const transaction = deps.transaction ?? tx;
  if (!uuid.test(leaseId) || !(await v3(session.orgId))) return { found: false };
  const admitted = await guardEffectiveSession(session, "stmt.view");
  assertPerm(admitted, "stmt.view");
  const first = inputMonth(month);
  const leaseEnd = await deps.leaseEnd?.(admitted.orgId).catch(() => false) === true;
  const scope = { kind: "bills" as const, org: admitted.orgId, month, status: null };
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return transaction(admitted.userId, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL enable_seqscan = off");
    return withEffectiveReadAuthority(client, admitted, "stmt.view", async () => {
      const staff = await client.query<{ ok: boolean | null }>(
        "SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [admitted.orgId]);
      if (staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
      const row = (await client.query<{ found: boolean; before_date: string | null; before_id: string | null }>(
        leaseEnd ? B124_BILL_CURSOR_SQL_FOR_TEST : BILL_CURSOR_SQL_FOR_TEST, [admitted.orgId, first, now, leaseId.toLowerCase()])).rows[0];
      if (!row?.found) return { found: false as const };
      return { found: true as const, cursor: row.before_date && row.before_id ? cursorFor({ v: 1, ...scope, date: row.before_date, id: row.before_id }) : undefined };
    });
  }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
}

/**
 * MGT-169-AC3 (Codex r4; Ron 「Fix + 5th round」: reuse, never a second copy): the month row a pending report is on,
 * as THIS page attaches it. It is the page's own population SQL, chosen by the same lease_end_invoices decision as the
 * page (POPULATION_SQL or B124_POPULATION_SQL), and its `attachments`: the same eligibility, the same per-month
 * aggregation of eligible bills only, the same confirmed-allocation rule; the report's allocations to eligible bills,
 * else the lease's oldest unpaid row in the report's currency. Only a row of the report's own lease is returned (an
 * allocation to another lease's bill yields none; the payments FK repeats that rule). The bill stored is that row's
 * earliest-due eligible bill. $1 org, $2 any first-of-month (unused by these parts), $3 the captured instant, $4 report.
 */
export function reportRowSql(leaseEnd: boolean): string {
  return `${leaseEnd ? B124_POPULATION_SQL : POPULATION_SQL}
SELECT i.id::text AS invoice_id
  FROM attachments a
  JOIN payments r ON r.org_id = $1 AND r.id = a.report_id AND r.lease_id = a.lease_id
  JOIN bill_rows b ON b.lease_id = a.lease_id AND b.month = a.month
  JOIN eligible_invoices i ON i.lease_id = a.lease_id AND i.month = a.month
 WHERE a.report_id = $4::uuid
 ORDER BY b.due_date, b.month, i.due_date, i.id LIMIT 1`;
}

/** The bill month a report belongs to: the oldest unpaid one. `only` is true when confirming the report now would pay bills
 * of that month and no other; otherwise it also pays another month's bills, or is more than is owed. */
export type ReportBill = { month: string; only: boolean };
/**
 * The month THIS page lists each report's bill under, for links that open the report (今天, the bell). Reused, never a
 * second rule: a pending report through the page's own `attachments`, a rejected one through the bill stored with the
 * rejection (rejectedTargetsCte). Allocations are written only when a report is confirmed, so a pending one is attached to
 * one month at most. Confirming pays the lease's bills by due date, whatever their month, so a pending report also returns
 * those bills in that order, and reportBillsFrom asks the confirmation's own plan. A report that belongs to no bill returns
 * no row. The population is narrowed to these reports' leases, so the organization's other bills and payments are not read.
 * $1 org, $2 any first-of-month (unused by these parts), $3 the captured instant, $4 the report ids, $5 their lease ids.
 */
const reportLeases = (sql: string) => anchored(anchored(anchored(sql,
  "   WHERE pa.org_id = $1 GROUP BY pa.invoice_id\n",
  "   WHERE pa.org_id = $1 AND pa.invoice_id = ANY(ARRAY(SELECT x.id FROM invoices x WHERE x.org_id = $1 AND x.lease_id = ANY($5::uuid[])))\n   GROUP BY pa.invoice_id\n"),
  "   WHERE l.org_id = $1 AND l.status IN (", "   WHERE l.org_id = $1 AND l.id = ANY($5::uuid[]) AND l.status IN ("),
  `SELECT p.* FROM payments p WHERE ${PENDING_TENANT_REPORT_SQL}\n`, `SELECT p.* FROM payments p WHERE ${PENDING_TENANT_REPORT_SQL} AND p.id = ANY($4::uuid[])\n`);
const reportBillsText = (population: string) => `${reportLeases(population)}, ${rejectedTargetsCte(" AND p.id = ANY($4::uuid[])")}, report_months AS (
  SELECT a.report_id AS id, a.month, CASE WHEN b.currency = r.currency THEN r.amount_minor END AS amount, r.lease_id AS pays
    FROM attachments a
    JOIN payments r ON r.org_id = $1 AND r.id = a.report_id AND r.lease_id = a.lease_id
    JOIN bill_rows b ON b.lease_id = a.lease_id AND b.month = a.month
  UNION
  SELECT t.id, t.month, NULL, NULL FROM rejected_targets t
), report_month AS (
  SELECT id, min(month) AS month, CASE WHEN count(*) = 1 THEN min(amount) END AS amount, min(pays::text)::uuid AS pays
    FROM report_months GROUP BY id
)
SELECT m.id::text, to_char(m.month, 'YYYY-MM') AS month, m.amount::text AS amount,
       CASE WHEN m.amount IS NOT NULL THEN (SELECT jsonb_agg(to_jsonb(o)) FROM (
         SELECT id::text, balance_minor::text, period_start::text FROM invoices
          WHERE org_id = $1 AND lease_id = m.pays AND ${ALLOCATION_BILLS_SQL}) o) END AS bills
  FROM report_month m`;
const REPORT_BILLS_SQL = reportBillsText(POPULATION_SQL), B124_REPORT_BILLS_SQL = reportBillsText(B124_POPULATION_SQL);
export const reportBillsSql = (leaseEnd: boolean) => leaseEnd ? B124_REPORT_BILLS_SQL : REPORT_BILLS_SQL;
/** `amount` and `bills` (in the order a payment pays them): only for a pending report on one month in the bill's currency. */
export type ReportBillRow = { id: string; month: string; amount: string | null; bills: AllocationInvoice[] | null };
/** The parameters of reportBillsSql, in its order. */
export function reportBillsParams(orgId: string, reports: { id: string; lease: string }[], now: Date): unknown[] {
  const at = now.toISOString();
  return [orgId, `${at.slice(0, 7)}-01`, at, reports.map(r => r.id), [...new Set(reports.map(r => r.lease))]];
}
/** Would confirming this report now pay bills of its month only? More than is owed can't be confirmed at all. */
function paysOnlyItsMonth({ month, amount, bills }: ReportBillRow): boolean {
  if (amount === null || !bills) return false;
  try { return planPaymentAllocation(amount, bills).every(part => part.periodStart?.slice(0, 7) === month); }
  catch (error) { if (error instanceof FlowError) return false; throw error; }
}
export const reportBillsFrom = (rows: ReportBillRow[]) => new Map<string, ReportBill>(rows.map(row => [row.id, { month: row.month, only: paysOnlyItsMonth(row) }]));
/** Runs inside the caller's pay.record snapshot; it opens no transaction and checks no permission of its own. */
export async function reportBillsOn(client: Client, orgId: string, reports: { id: string; lease: string }[], leaseEnd: boolean, now: Date): Promise<Map<string, ReportBill>> {
  if (!reports.length) return new Map();
  return reportBillsFrom((await client.query<ReportBillRow>(reportBillsSql(leaseEnd), reportBillsParams(orgId, reports, now))).rows);
}
/** The tenant may edit a report more than once; a notice names the version it replaced. $1 org, $2 any version. */
const LIVE_REPORT_SQL = `WITH RECURSIVE versions AS (
  SELECT p.id, p.lease_id, p.status FROM payments p WHERE p.org_id = $1 AND p.id = $2::uuid AND p.source = 'tenant_portal'
  UNION
  SELECT p.id, p.lease_id, p.status FROM payments p JOIN versions v ON p.replaces_payment_id = v.id WHERE p.org_id = $1
)
SELECT id::text, lease_id::text AS lease FROM versions WHERE status = 'submitted'`;
/** The months of several pending reports, as this page lists them; a report without a bill is left out. Same admission as moneyMonthReports. */
export async function moneyReportMonths(session: Session, reportIds: string[], deps: Deps = {}): Promise<Map<string, string>> {
  const ids = reportIds.filter(id => uuid.test(id));
  if (!ids.length || !(await (deps.v3 ?? brandV3ReadForOrg)(session.orgId))) return new Map();
  return reportSnapshot(session, deps, async (client, orgId, leaseEnd, now) => {
    const reports = (await client.query<{ id: string; lease: string }>(
      `SELECT p.id::text, p.lease_id::text AS lease FROM payments p WHERE ${PENDING_TENANT_REPORT_SQL} AND p.id = ANY($2::uuid[])`, [orgId, ids])).rows;
    return new Map([...await reportBillsOn(client, orgId, reports, leaseEnd, now)].map(([id, bill]) => [id, bill.month]));
  });
}
/** The bell's 「租客已修改回報」: the lease and bill month of the report as it stands now, or null when it is no longer
 * pending or belongs to no bill. Same admission as moneyMonthReports. */
export async function moneyReportBill(session: Session, reportId: string, deps: Deps = {}): Promise<{ lease: string; month: string } | null> {
  if (!uuid.test(reportId) || !(await (deps.v3 ?? brandV3ReadForOrg)(session.orgId))) return null;
  return reportSnapshot(session, deps, async (client, orgId, leaseEnd, now) => {
    const live = (await client.query<{ id: string; lease: string }>(LIVE_REPORT_SQL, [orgId, reportId])).rows[0];
    if (!live) return null;
    const bill = (await reportBillsOn(client, orgId, [live], leaseEnd, now)).get(live.id);
    return bill ? { lease: live.lease, month: bill.month } : null;
  });
}
/** One pay.record snapshot of an admin, manager or accountant. */
async function reportSnapshot<T>(session: Session, deps: Deps, read: (client: Client, orgId: string, leaseEnd: boolean, now: Date) => Promise<T>): Promise<T> {
  const admitted = await guardEffectiveSession(session, "pay.record");
  assertPerm(admitted, "pay.record");
  const leaseEnd = await (deps.leaseEnd ?? leaseEndEnabledForOrg)(admitted.orgId).catch(() => false) === true;
  return (deps.transaction ?? tx)(admitted.userId, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL enable_seqscan = off");
    return withEffectiveReadAuthority(client, admitted, "pay.record", async () => {
      const staff = await client.query<{ ok: boolean | null }>(
        "SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [admitted.orgId]);
      if (staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
      return read(client, admitted.orgId, leaseEnd, (deps.now ?? (() => new Date()))());
    });
  }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
}

/**
 * MGT-200-AC6: the month row (YYYY-MM) of the oldest pending report dated before the end of the closing month, as THIS
 * page attaches it, so the 月結 link opens a page that shows it. NULL when no bill row holds it: 「待你處理」 lists such
 * a report in every month. $1 org, $2 first day of the closing month, $3 the captured instant.
 */
export function oldestReportMonthSql(leaseEnd: boolean): string {
  return `${leaseEnd ? B124_POPULATION_SQL : POPULATION_SQL}
SELECT (SELECT to_char(min(a.month), 'YYYY-MM') FROM attachments a WHERE a.report_id = p.id) AS month
  FROM pending_reports p
 WHERE p.paid_on < $2::date + interval '1 month'
 ORDER BY p.paid_on, p.submitted_at, p.id LIMIT 1`;
}

/**
 * MGT-180-AC4 (the lease page 繳款 tab): EVERY month of ONE lease, newest first, from the same effective population as
 * the money month page (the TENANT_MONTHS projection above without its six-month window), so a row's status word is
 * exactly the money page's. The caller applies moneyMonthStatus to counted rows and the same lease_end_invoices decision as the
 * page; with it ON, a month whose every bill was stopped carries its latest stop kind (R11-STOPPED-ROW) and a counted
 * month carries its stop chip (R11-ROW-MIXED). "reportId" is the month's first attached pending report (as
 * mgt175CurrentMonthSql), for the confirm panel. $1 org, $2 any first-of-month (unused parts), $3 captured instant,
 * $4 the one lease id. Every predicate on $4 is this lease only (PLT-60-AC14). Read step by step as on the money page, from the
 * lease to its bills and to the payments of those bills, so that the rows read do not grow with the company.
 */
// AC4 lists EVERY bill of this lease, so unlike the money page the population is this one lease in any signed state, and with
// lease_end_invoices ON a fully paid month of an ended lease stays (B124_COLLECTIBLE_MONTH dropped). Exact anchors:
// a missing one fails at load, and the money page's own text is untouched.
const ONE_LEASE_FROM = "   WHERE l.org_id = $1 AND l.status IN ('pending_signature','active')\n";
const ONE_LEASE_TO = "   WHERE l.org_id = $1 AND l.status IN ('pending_signature','active','ended','terminated','cancelled')\n";
// The rent roll's space eligibility (a non-archived room or property; a by-room unit's whole-unit lease only while the
// unit has no live room) decides who is in the rent roll, not which bills a lease has: an ended lease whose room or property was
// archived since keeps its history here (Codex r4). The lease still resolves to exactly one unit and property.
const LEASE_PAGE_SPACES: [from: string, to: string][] = [
  ["ON r.org_id = $1 AND r.archived_at IS NULL\n", "ON r.org_id = $1\n"],
  ["ON pr.org_id = $1 AND pr.archived_at IS NULL\n", "ON pr.org_id = $1\n"],
  ["\n     AND ((t.room_id IS NOT NULL AND u.rental_mode = 'by_room')\n" +
   "      OR (t.room_id IS NULL AND (u.rental_mode = 'whole_unit' OR NOT EXISTS (\n" +
   `            SELECT 1 FROM (SELECT rx.org_id, rx.archived_at FROM rooms rx WHERE rx.unit_id = u.id ${APART} rx WHERE rx.org_id = $1 AND rx.archived_at IS NULL))))\n`, "\n"],
];
// The reports that can wait for a bill of this lease: its own, and those allocated to one of its bills. Read by the lease and by
// its bills, so that the page of one lease never reads the payments of the whole company.
const LEASE_REPORTS = `  SELECT p.* FROM (SELECT p.* FROM payments p WHERE p.lease_id = $4::uuid ${APART} p WHERE ${PENDING_TENANT_REPORT_SQL}
  UNION ALL
  SELECT p.* FROM (
    SELECT DISTINCT pa.payment_id
      FROM (SELECT i.id, i.org_id FROM invoices i WHERE i.lease_id = $4::uuid ${APART} i
      JOIN LATERAL (SELECT pa.payment_id FROM payment_allocations pa WHERE pa.org_id = $1 AND pa.invoice_id = i.id ${APART} pa ON true
     WHERE i.org_id = $1
  ) s JOIN LATERAL (SELECT p.* FROM payments p WHERE p.id = s.payment_id ${APART} p ON p.lease_id IS DISTINCT FROM $4::uuid
   WHERE ${PENDING_TENANT_REPORT_SQL}\n`;
/** The step by step form for one lease: from the lease to its bills, and to the payments of those bills. */
const leasePageSteps = (sql: string) => edited(sql, [
  ["    FROM leases l\n", `    FROM (SELECT l.* FROM leases l WHERE l.id = $4::uuid ${APART} l\n`],
  [`${PENDING_REPORTS}), report_leases AS MATERIALIZED (\n${REPORT_LEASES}`, LEASE_REPORTS],
  ...LEASE_PAGE_SPACES,
]);
const LEASE_POPULATION_SQL = leasePageSteps(anchored(inSteps(POPULATION_SQL), ONE_LEASE_FROM, ONE_LEASE_TO));
const B124_LEASE_POPULATION_SQL = leasePageSteps(anchored(anchored(B124_RENT_ROLL_STEPS,
  "   WHERE l.org_id = $1 AND l.status IN ('pending_signature','active','ended','terminated','cancelled')\n", ONE_LEASE_TO),
  anchored(B124_COLLECTIBLE_MONTH, ...ENDED_MONTH_STEP), ""));
const LEASE_MONTHS_REPORT = `(SELECT a.report_id::text FROM attachments a JOIN pending_reports pr ON pr.id = a.report_id
          WHERE a.lease_id = b.lease_id AND a.month = b.month ORDER BY pr.created_at, pr.id LIMIT 1) AS "reportId"`;
export const LEASE_MONTHS_SQL = `${LEASE_POPULATION_SQL}
SELECT ${TENANT_MONTHS_COLUMNS}, false AS "leaseEnded", NULL::text AS "leaseEndDate", NULL::text AS "stopKind",
       NULL::int AS "stopCount", NULL::text AS "stopAmount", NULL::jsonb AS "stopItems", ${LEASE_MONTHS_REPORT}
  FROM bill_rows b CROSS JOIN calendar c
 WHERE b.lease_id = $4::uuid
 ORDER BY 2 DESC`;
export const B124_LEASE_MONTHS_SQL = ownLines(`${B124_LEASE_POPULATION_SQL}, mgt180_lease_stops AS (
  SELECT i.lease_id, date_trunc('month', i.period_start)::date AS month, min(i.currency::text) AS currency,
         count(DISTINCT i.currency)::int AS currency_count, min(i.due_date) AS due_date, e.property_today, e.lease_ended,
         (array_agg(i.status::text ORDER BY i.updated_at DESC, i.id DESC))[1] AS stop_kind,
         count(*)::int AS stop_count, sum(i.balance_minor)::text AS stop_amount,
         -- R11-ROW-MIXED: 「{帳單} 已作廢／已轉呆帳」 per stopped bill, oldest due first (as b124_stop_parts).
         jsonb_agg(jsonb_build_object('charge', CASE WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'rent') THEN 'rent'
              WHEN NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type <> 'utility') THEN 'utility' ELSE 'bill' END, 'kind', i.status::text) ORDER BY i.due_date, i.id) AS stop_items
    FROM eligible_leases e
    JOIN LATERAL (SELECT i.id, i.org_id, i.lease_id, i.period_start, i.currency, i.due_date, i.balance_minor, i.total_minor, i.status, i.updated_at FROM invoices i
      ${LEASE_BILLS} ${APART} i ON i.org_id = $1
   WHERE i.lease_id = $4::uuid AND i.status IN ('void','written_off') AND i.total_minor > 0
     AND i.period_start IS NOT NULL
   GROUP BY i.lease_id, date_trunc('month', i.period_start), e.property_today, e.lease_ended
)
SELECT ${TENANT_MONTHS_COLUMNS}, e.lease_ended AS "leaseEnded", e.lease_end_date::text AS "leaseEndDate", s.stop_kind AS "stopKind",
       s.stop_count AS "stopCount", s.stop_amount AS "stopAmount", s.stop_items AS "stopItems", ${LEASE_MONTHS_REPORT}
  FROM bill_rows b CROSS JOIN calendar c
  JOIN eligible_leases e ON e.lease_id = b.lease_id
  LEFT JOIN mgt180_lease_stops s ON s.lease_id = b.lease_id AND s.month = b.month
 WHERE b.lease_id = $4::uuid
UNION ALL
SELECT s.lease_id::text, to_char(s.month, 'YYYY-MM'), s.currency, s.currency_count, s.due_date::text, '0', '0', '0',
       s.property_today::text, false, false, to_char(date_trunc('month', c.today), 'YYYY-MM'), s.lease_ended, e.lease_end_date::text, s.stop_kind,
       s.stop_count, s.stop_amount, s.stop_items, NULL::text
  FROM mgt180_lease_stops s CROSS JOIN calendar c JOIN eligible_leases e ON e.lease_id = s.lease_id
 WHERE NOT EXISTS (SELECT 1 FROM bill_rows b WHERE b.lease_id = s.lease_id AND b.month = s.month)
 ORDER BY 2 DESC`, BILL_LINES);

/** MGT-180-AC4: one lease-page month's lease-end facts (lease_end_invoices ON only), parsed as strictly as the money
 * page's rows. The lease page is read only here (「寄提醒」 and 「不再收這筆」 stay on the money page), so it carries no stop bills. */
export function leaseMonthEnd(row: { counted: boolean; leaseEnded: boolean | null; leaseEndDate: string | null;
  stopCount: number | null; stopAmount: string | null; stopKind: string | null; stopItems: unknown }): MoneyLeaseEnd {
  const stop = row.stopCount ? { count: row.stopCount, amountMinor: String(row.stopAmount), kind: row.stopKind as StopKind,
    items: stopItemsOf(row.stopItems) } : null;
  if ((stop && (!/^[0-9]{1,19}$/.test(stop.amountMinor) || !KINDS.includes(stop.kind))) || (!row.counted && !stop)
    || (row.leaseEndDate !== null && row.leaseEndDate !== undefined && !validDate(row.leaseEndDate))) throw new Error("Invalid lease-end row");
  return { ended: row.leaseEnded === true, endDate: row.leaseEndDate ?? null, stop, bills: [], canStop: false, canVoid: false, counted: row.counted };
}

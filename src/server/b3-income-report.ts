import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { paymentMonthDaySql, paymentTurnDaySql } from "./payment-report-month";
import type { Session } from "./types";

export type IncomeReportInput = { mode?: string; month?: string; from?: string; to?: string; property?: string; owner?: string; cursor?: string };
export type IncomeReportPeriod = { mode: "month" | "range"; month: string; start: string; end: string };
export type IncomeReportLine = {
  key: string; date: string; kind: "income" | "expense" | "expenseCorrection" | "deposit" | "earlyRent" | "prepayment"; item: string;
  /** MGT-128-AC8: the kind of charge; for an expense without a description, its category. */ itemType?: string | null;
  paidOn: string | null; serviceMonthStart: string | null; leaseId: string | null;
  propertyId: string; property: string; ownerId: string | null; owner: string | null;
  currency: string; amountMinor: string; sourceAmountMinor: string; sourceId: string; invoiceId: string | null; allocationId: string | null;
};
export type IncomeReportTotal = { currency: string; incomeMinor: string; expenseMinor: string; netMinor: string; depositMinor: string; earlyRentMinor: string; prepaymentMinor: string;
  /** Part of the expenses: corrections of earlier ones. Absent when there are none. */ correctionMinor?: string };
export type IncomeReportReady = {
  state: "ready"; period: IncomeReportPeriod; timezone: string; count: number;
  totals: IncomeReportTotal[]; rows: IncomeReportLine[]; nextCursor: string | null;
  choices: { properties: { id: string; name: string }[]; owners: { id: string; name: string }[] };
};
export type IncomeReport = IncomeReportReady | { state: "off" | "unavailable" };
export type IncomeReportDeps = { v3?: (org: string) => Promise<boolean>; transaction?: typeof tx; now?: () => Date };
export const INCOME_REPORT_LIMIT = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function day(value: string) {
  return /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
export function incomeReportPeriod(input: IncomeReportInput, today: string): IncomeReportPeriod {
  if (input.mode && input.mode !== "month" && input.mode !== "range") throw new FlowError("errors.reportRange");
  if (input.mode === "range") {
    const start = input.from ?? "", end = input.to ?? "";
    if (!day(start) || !day(end) || end < start) throw new FlowError("errors.reportRange");
    return { mode: "range", month: start.slice(0, 7), start, end };
  }
  const month = input.month || today.slice(0, 7);
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FlowError("errors.reportRange");
  const end = new Date(`${month}-01T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { mode: "month", month, start: `${month}-01`, end: end.toISOString().slice(0, 10) };
}
function filterId(value?: string) {
  if (!value) return null;
  if (!UUID.test(value)) throw new FlowError("errors.reportRange");
  return value.toLowerCase();
}

/** PR-019 C + a: service start is invoices.period_start, used exactly (not due_date,
 * period_end or a guessed month). A rent portion is early only when that start is
 * after the payment's calendar month. Same-month/late/unknown-period rent stays cash dated.
 * Early rent is income at service start; only a payment in-range whose service start
 * is beyond the range end is separately listed. A spanning range therefore counts it once. */
export const INCOME_REPORT_CASH_DATE_SQL = "date BETWEEN $2::date AND $3::date";
export const INCOME_REPORT_RECOGNITION_SQL = `classified_portions AS (
  SELECT portions.*, CASE WHEN charge_type = 'rent' AND service_month_start > payment_month_end
    THEN service_month_start ELSE date END AS income_date,
    CASE WHEN charge_type = 'rent' AND service_month_start > payment_month_end
      AND service_month_start > $3::date THEN 'earlyRent'
      WHEN charge_type = 'deposit' THEN 'deposit' ELSE 'income' END AS kind
  FROM portions
), recognized_portions AS (
  SELECT * FROM classified_portions WHERE amount > 0 AND
    CASE WHEN kind = 'income' THEN income_date ELSE date END BETWEEN $2::date AND $3::date
)`;
/** Subtract allocations, not recognized invoice-line portions. An allocated deposit or
 * future bill is not unallocated, even when it is outside the selected report period. */
export const INCOME_REPORT_UNALLOCATED_SQL = `unallocated_payments AS (
  SELECT pay.*, greatest(0, source_amount - coalesce((SELECT sum(a.amount_minor)
    FROM payment_allocations a WHERE a.payment_id = pay.source_id AND a.org_id = $1), 0)) AS amount
  FROM payment_inputs pay WHERE ${INCOME_REPORT_CASH_DATE_SQL}
)`;

/** Both ranges use integer minor units (PostgreSQL sum(bigint) is exact numeric).
 * MGT-200: a late payment is placed in the month it counts in (date), and keeps its real date (paid_on).
 * A bill with a sent deduction uses confirmation order, as in b011_bill_cash
 * and statement-opening. A backdated payment cannot precede the correction that freed its rent.
 * Otherwise keep the ordinary report turn. Allocate before filtering report dates. */
function waterfallSql(settled: string, lastInclusion: string) {
  return `allocation_ranges AS (
  SELECT a.*, ${settled} AS settled FROM allocation_inputs a
), settlement_bills AS (
  -- A removed deduction still decides the order, even if no payment saw it.
  SELECT b.invoice_id FROM (SELECT DISTINCT invoice_id FROM allocation_ranges) b WHERE ${lastInclusion} > 0
), settlement_history AS (
  SELECT a.*, invoice_id IN (SELECT invoice_id FROM settlement_bills) OR max(settled) OVER w > 0 AS has_share,
    min(settled) OVER w <> max(settled) OVER w AS changed
  FROM allocation_ranges a WINDOW w AS (PARTITION BY invoice_id, currency)
), cash_ranges AS (
  SELECT a.*, coalesce(sum(allocated_amount) OVER (
    PARTITION BY invoice_id, currency ORDER BY CASE WHEN NOT has_share THEN turn END,
      CASE WHEN NOT has_share THEN paid_on END, confirmed_at ASC NULLS LAST, source_id, allocation_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS cash_start
  FROM settlement_history a
), payments_in_order AS (
  SELECT a.*, cash_start + settled AS allocation_start FROM cash_ranges a
), credits AS (
  SELECT il.*, invoice_id IN (SELECT invoice_id FROM settlement_history WHERE has_share) AS has_share,
    sum(CASE WHEN charge_type = 'credit' AND item LIKE '沖銷電費%' THEN -line_amount ELSE 0 END)
      OVER (PARTITION BY invoice_id) AS power_credit,
    coalesce(sum(greatest(line_amount, 0)) OVER (PARTITION BY invoice_id, charge_type
      ORDER BY line_no, line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS earlier
  FROM line_inputs il
  WHERE il.charge_type <> 'deposit_refund'
), netted AS (
  SELECT invoice_id, line_id, charge_type, line_no, item, has_share,
    CASE WHEN has_share AND charge_type = 'utility' THEN greatest(0, line_amount - greatest(0, power_credit - earlier))
      ELSE greatest(line_amount, 0) END AS line_amount
  FROM credits
  WHERE NOT (has_share AND charge_type = 'credit' AND coalesce(item, '') LIKE '沖銷電費%')
), line_ranges AS (
  SELECT il.*, coalesce(sum(line_amount) OVER (
    PARTITION BY invoice_id ORDER BY CASE charge_type
      WHEN 'rent' THEN 1 WHEN 'utility' THEN CASE WHEN has_share THEN 2 ELSE 7 END
      WHEN 'add_on' THEN 3 WHEN 'late_fee' THEN 4 WHEN 'one_off' THEN 5
      WHEN 'maintenance' THEN 6 WHEN 'deposit' THEN 8 WHEN 'adjustment' THEN 9 WHEN 'credit' THEN 10 ELSE 11 END,
      line_no, line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS line_start
  FROM netted il
), portions AS (
  -- MGT-236-AC6. A correction can reopen rent behind a payment already
  -- on electricity. For those bills only, track cash through each line end.
  -- Each payment fills the space still free there, never moving earlier cash.
  WITH RECURSIVE steps AS (
    SELECT invoice_id, currency, allocation_id, cash_start, allocated_amount, il.line_id, il.line_start,
      il.line_start + greatest(il.line_amount, 0) - a.settled AS available
    FROM payments_in_order a JOIN line_ranges il USING (invoice_id) WHERE a.changed
  ), paid AS (
    SELECT s.*, least(allocated_amount, greatest(0, available)) AS through_end, cash_start AS prior
    FROM steps s WHERE cash_start = 0
    UNION ALL
    SELECT s.*, p.through_end + least(s.allocated_amount, greatest(0, s.available - p.through_end)), p.through_end
    FROM paid p JOIN steps s ON s.invoice_id = p.invoice_id AND s.currency = p.currency
      AND s.line_id = p.line_id AND s.cash_start = p.cash_start + p.allocated_amount
  ), split AS (
    -- The difference between adjacent line ends belongs to this line alone.
    SELECT allocation_id, line_id, through_end - prior - lag(through_end - prior, 1, 0)
      OVER (PARTITION BY allocation_id ORDER BY line_start, available, line_id) AS amount
    FROM paid
  )
  SELECT a.*, il.line_id, il.charge_type, il.item,
    CASE WHEN a.changed THEN p.amount
      ELSE greatest(0, least(a.allocation_start + a.allocated_amount, il.line_start + greatest(il.line_amount, 0))
        - greatest(a.allocation_start, il.line_start)) END AS amount
  FROM payments_in_order a JOIN line_ranges il ON il.invoice_id = a.invoice_id
  LEFT JOIN split p ON p.allocation_id = a.allocation_id AND p.line_id = il.line_id
)`;
}
export const INCOME_REPORT_WATERFALL_SQL = waterfallSql("0", "0");

/** Existing report property/owner overlap with a cumulative invoice waterfall. One income
 * row is one allocation x invoice-line portion; expenses are one row each. No repair-state filter.
 * Existing cost_bearer `manager` is company liability (not the paid_by actor).
 * $1 org, $2 inclusive start, $3 inclusive end, $4 property, $5 owner. */
export const INCOME_REPORT_POPULATION_SQL = `WITH props AS MATERIALIZED (
  SELECT p.id, p.name, o.id AS owner_id, o.name AS owner_name
    FROM properties p
    LEFT JOIN LATERAL (
      SELECT c.id, c.display_name AS name FROM property_owners po
      JOIN contacts c ON c.id = po.owner_contact_id AND c.org_id = $1
      WHERE po.org_id = $1 AND po.property_id = p.id
        AND po.effective_from <= $3::date AND (po.effective_to IS NULL OR po.effective_to >= $2::date)
      ORDER BY po.is_primary DESC, po.effective_from DESC, po.id LIMIT 1
    ) o ON true
   WHERE p.org_id = $1 AND p.archived_at IS NULL
     AND ($4::uuid IS NULL OR p.id = $4)
     AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM property_owners po WHERE po.org_id = $1
       AND po.property_id = p.id AND po.owner_contact_id = $5
       AND po.effective_from <= $3::date AND (po.effective_to IS NULL OR po.effective_to >= $2::date)))
), payment_inputs AS (
  SELECT pay.id AS source_id, pay.amount_minor AS source_amount, ${paymentMonthDaySql("pay")} AS date, ${paymentTurnDaySql("pay")} AS turn, pay.paid_on, btrim(pay.currency) AS currency,
    p.id AS property_id, p.name AS property, p.owner_id, p.owner_name AS owner,
    l.id AS lease_id, pay.confirmed_at,
    (date_trunc('month', ${paymentMonthDaySql("pay")}) + interval '1 month - 1 day')::date AS payment_month_end
  FROM payments pay
  JOIN leases l ON l.id = pay.lease_id AND l.org_id = $1
  JOIN props p ON p.id = l.property_id
  WHERE pay.org_id = $1 AND pay.status = 'confirmed'
), allocation_inputs AS (
  SELECT pay.*, a.id AS allocation_id, i.id AS invoice_id, i.period_start AS service_month_start,
    a.amount_minor AS allocated_amount
  FROM payment_inputs pay
  JOIN payment_allocations a ON a.payment_id = pay.source_id AND a.org_id = $1
  JOIN invoices i ON i.id = a.invoice_id AND i.org_id = $1 AND i.lease_id = pay.lease_id AND btrim(i.currency) = pay.currency
), line_inputs AS (
  SELECT il.invoice_id, il.id AS line_id, il.charge_type, il.line_no, il.description AS item, il.amount_minor AS line_amount
  FROM invoice_lines il JOIN (SELECT DISTINCT invoice_id FROM allocation_inputs) i ON i.invoice_id = il.invoice_id
  WHERE il.org_id = $1
), ${waterfallSql("app.deposit_settled_before($1::uuid, a.invoice_id, a.confirmed_at)", "app.deposit_settled_before($1::uuid, b.invoice_id, NULL)")}, ${INCOME_REPORT_RECOGNITION_SQL}, ${INCOME_REPORT_UNALLOCATED_SQL}, corrections AS MATERIALIZED (
  SELECT * FROM app.expense_corrections_booked($1, $2::date, $3::date)
), report_lines AS (
  SELECT allocation_id::text || ':' || line_id::text AS key,
    CASE WHEN kind = 'income' THEN income_date ELSE date END AS date, kind,
    item, charge_type::text AS item_type, property_id, property, owner_id, owner, currency, amount,
    source_id, invoice_id, allocation_id, source_amount, paid_on, service_month_start, lease_id
  FROM recognized_portions
  UNION ALL
  SELECT source_id::text, date, 'prepayment', '', NULL::text, property_id, property, owner_id, owner, currency, amount,
    source_id, NULL::uuid, NULL::uuid, source_amount, paid_on, NULL::date, lease_id
  FROM unallocated_payments WHERE amount > 0
  UNION ALL
  SELECT e.id::text, coalesce(e.report_month, e.incurred_on), 'expense', coalesce(e.description, e.category),
    CASE WHEN nullif(btrim(e.description), '') IS NULL THEN e.category END,
    p.id, p.name, p.owner_id, p.owner_name, btrim(e.currency), e.amount_minor,
    e.id, NULL::uuid, NULL::uuid, e.amount_minor, NULL::date, NULL::date, NULL::uuid
  FROM expenses e JOIN props p ON p.id = e.property_id
  WHERE e.org_id = $1 AND e.status IN ('approved','posted') AND e.bill_to IN ('owner','manager')
    AND coalesce(e.report_month, e.incurred_on) BETWEEN $2::date AND $3::date
    AND NOT EXISTS (SELECT 1 FROM corrections n WHERE n.expense_id = e.id AND n.entered)
  UNION ALL
  -- MGT-198-AC8m: a corrected expense keeps its row. The whole difference is a line of its own, in the month fixed when it was corrected.
  -- A Taipower bill that was entered with its correction (AC8e, from 0) has only that line.
  SELECT c.correction_id::text, c.booked, 'expenseCorrection', coalesce(nullif(btrim(e.description), ''), e.category),
    CASE WHEN nullif(btrim(e.description), '') IS NULL THEN e.category END,
    p.id, p.name, p.owner_id, p.owner_name, btrim(e.currency), c.amount_minor,
    e.id, NULL::uuid, NULL::uuid, c.amount_minor, NULL::date, NULL::date, NULL::uuid
  FROM corrections c JOIN expenses e ON e.id = c.expense_id AND e.org_id = $1 JOIN props p ON p.id = e.property_id
)`;
export const INCOME_REPORT_SUMMARY_SQL = `${INCOME_REPORT_POPULATION_SQL}
SELECT (SELECT count(*)::int FROM report_lines) AS count,
  coalesce(jsonb_agg(jsonb_strip_nulls(to_jsonb(t)) ORDER BY currency), '[]'::jsonb) AS totals FROM (
    SELECT currency, coalesce(sum(amount) FILTER (WHERE kind = 'income'), 0)::text AS "incomeMinor",
      coalesce(sum(amount) FILTER (WHERE kind IN ('expense','expenseCorrection')), 0)::text AS "expenseMinor",
      (coalesce(sum(amount) FILTER (WHERE kind = 'income'), 0) - coalesce(sum(amount) FILTER (WHERE kind IN ('expense','expenseCorrection')), 0))::text AS "netMinor",
      sum(amount) FILTER (WHERE kind = 'expenseCorrection')::text AS "correctionMinor",
      coalesce(sum(amount) FILTER (WHERE kind = 'deposit'), 0)::text AS "depositMinor",
      coalesce(sum(amount) FILTER (WHERE kind = 'earlyRent'), 0)::text AS "earlyRentMinor",
      coalesce(sum(amount) FILTER (WHERE kind = 'prepayment'), 0)::text AS "prepaymentMinor"
    FROM report_lines GROUP BY currency) t`;
export const INCOME_REPORT_LIST_SQL = `${INCOME_REPORT_POPULATION_SQL}
SELECT key, date::text, kind, item, item_type AS "itemType", paid_on::text AS "paidOn",
  service_month_start::text AS "serviceMonthStart", lease_id::text AS "leaseId", property_id::text AS "propertyId", property,
  owner_id::text AS "ownerId", owner, currency, amount::text AS "amountMinor",
  source_amount::text AS "sourceAmountMinor", source_id::text AS "sourceId", invoice_id::text AS "invoiceId", allocation_id::text AS "allocationId"
FROM report_lines WHERE ($6::date IS NULL OR (date, key) > ($6::date, $7::text))
ORDER BY date, key LIMIT $8`;

async function staffOn(client: Client, session: Session) {
  const staff = await client.query<{ ok: boolean | null }>(
    "SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [session.orgId]);
  if (session.kind !== "staff" || staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
}

/** Private snapshot composition; export calls it once with no LIMIT, never by paging across snapshots. */
async function readOn(client: Client, session: Session, input: IncomeReportInput, now: Date, all: boolean): Promise<IncomeReportReady> {
  await staffOn(client, session);
  const calendar = (await client.query<{ today: string; timezone: string }>(
    "SELECT ($2::timestamptz AT TIME ZONE timezone)::date::text AS today, timezone FROM organizations WHERE id = $1",
    [session.orgId, now.toISOString()])).rows[0];
  if (!calendar) throw new Error("Missing calendar");
  const period = incomeReportPeriod(input, calendar.today), property = filterId(input.property), owner = filterId(input.owner);
  const scope = JSON.stringify([session.orgId, session.environment, period.start, period.end, property, owner]);
  let cursor: { scope: string; date: string; key: string } | null = null;
  if (input.cursor && !all) {
    if (input.cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(input.cursor)) throw new FlowError("errors.reportRange");
    cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
    if (!cursor || cursor.scope !== scope || !day(cursor.date) || typeof cursor.key !== "string"
      || !/^[0-9a-f:-]{36,73}$/i.test(cursor.key)) throw new FlowError("errors.reportRange");
  }
  const args = [session.orgId, period.start, period.end, property, owner];
  const summary = (await client.query<{ count: number; totals: IncomeReportTotal[] }>(INCOME_REPORT_SUMMARY_SQL, args)).rows[0];
  if (!summary) throw new Error("Missing report summary");
  const page = (await client.query<IncomeReportLine>(INCOME_REPORT_LIST_SQL,
    [...args, cursor?.date ?? null, cursor?.key ?? null, all ? null : INCOME_REPORT_LIMIT + 1])).rows;
  const rows = all ? page : page.slice(0, INCOME_REPORT_LIMIT), last = rows.at(-1);
  const properties = (await client.query<{ id: string; name: string }>(
    "SELECT id::text, name FROM properties WHERE org_id = $1 AND archived_at IS NULL ORDER BY name, id", [session.orgId])).rows;
  const owners = (await client.query<{ id: string; name: string }>(
    "SELECT id::text, display_name AS name FROM contacts WHERE org_id = $1 AND is_owner ORDER BY display_name, id", [session.orgId])).rows;
  return { state: "ready", period, timezone: calendar.timezone, count: summary.count, totals: summary.totals, rows,
    choices: { properties, owners }, nextCursor: !all && page.length > INCOME_REPORT_LIMIT && last
      ? Buffer.from(JSON.stringify({ scope, date: last.date, key: last.key })).toString("base64url") : null };
}

export async function incomeExpenseLines(session: Session, input: IncomeReportInput, deps: IncomeReportDeps = {}): Promise<IncomeReport> {
  try {
    if (!await (deps.v3 ?? brandV3ReadForOrg)(session.orgId)) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "stmt.view");
    assertPerm(admitted, "stmt.view");
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "stmt.view", () => readOn(client, admitted, input, (deps.now ?? (() => new Date()))(), false));
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("b3_income_report", error);
    return { state: "unavailable" };
  }
}

/** Export read requires BOTH capabilities; audit is deliberately outside this read-only snapshot. */
export async function incomeExpenseExportData(session: Session, input: IncomeReportInput, deps: IncomeReportDeps = {}): Promise<IncomeReportReady> {
  if (!await (deps.v3 ?? brandV3ReadForOrg)(session.orgId)) throw new FlowError("errors.forbidden");
  let admitted = await guardEffectiveSession(session, "reports.export");
  assertPerm(admitted, "reports.export");
  admitted = await guardEffectiveSession(admitted, "stmt.view");
  assertPerm(admitted, "stmt.view");
  return (deps.transaction ?? tx)(admitted.userId, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    return withEffectiveReadAuthority(client, admitted, "reports.export", () =>
      withEffectiveReadAuthority(client, admitted, "stmt.view", () => readOn(client, admitted, input, (deps.now ?? (() => new Date()))(), true)));
  }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
}

export async function revalidateIncomeExport(session: Session, deps: IncomeReportDeps = {}): Promise<Session> {
  const admitted = await guardEffectiveSession(session, "reports.export");
  assertPerm(admitted, "reports.export");
  if (!await (deps.v3 ?? brandV3ReadForOrg)(admitted.orgId)) throw new FlowError("errors.forbidden");
  await (deps.transaction ?? tx)(admitted.userId, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    return withEffectiveReadAuthority(client, admitted, "reports.export", () => staffOn(client, admitted));
  }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  return admitted;
}

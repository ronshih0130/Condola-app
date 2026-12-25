import type { Client } from "pg";
import { one } from "./db";
import { lockOwnerMonths } from "./owner-open-month";

/**
 * MGT-200: the month a payment counts in for the owner's reports. `payments.report_month` is empty while that is the month
 * of its real date. It is worked out once, when the payment is confirmed, after `lockOwnerMonths` (owner-open-month.ts).
 */

/** The day by which reports choose and order a payment. What people see is always `paid_on`. */
export const paymentMonthDaySql = (payment: string) => `coalesce(${payment}.report_month, ${payment}.paid_on)`;

/** The day that decides a payment's turn on its bill. One that staff placed later (MGT-200-AC8) stands where the issued reports had it. */
export const paymentTurnDaySql = (payment: string) => `coalesce(${payment}.bill_turn_on, ${payment}.report_month, ${payment}.paid_on)`;

/** Written with `status='confirmed'`, in the same statement. */
export const paymentReportMonthSql = (org: string, property: string, currency: string, day: string) =>
  `app.payment_report_month(${org}, ${property}, ${currency}::text, ${day})`;

/** This ownership row is of someone who had the property on the day of a payment or expense that counts in month `start`, also when they no longer have it.
 * MGT-236: or for whom a sent move-out settlement counts in that month. */
export const latePaymentOwnerSql = (ownership: string, start: string) => `(EXISTS (SELECT 1 FROM (
    SELECT p.org_id, p.property_id, p.paid_on AS day FROM public.payments p WHERE p.report_month=${start} AND p.status='confirmed'
    UNION ALL SELECT e.org_id, e.property_id, e.incurred_on FROM public.expenses e WHERE e.report_month=${start} AND e.status IN ('approved','posted') AND e.bill_to='owner'
  ) late WHERE late.org_id=${ownership}.org_id AND late.property_id=${ownership}.property_id
    AND ${ownership}.owner_contact_id IN (SELECT app.property_owners_on(late.org_id, late.property_id, late.day)))
    OR app.deposit_counts_in(${ownership}.org_id, ${ownership}.property_id, ${ownership}.owner_contact_id, ${start}))`;

/** The ownership covers this month: the owner is on its report list. The rule of the first report asks the same function. */
export const ownedInMonthSql = (ownership: string, start: string) => `app.owned_in_month(${ownership}.effective_from, ${ownership}.effective_to, ${start})`;

/** YYYY-MM of the owner's first report when the day is before it (MGT-200-AC7), else null. Shown only beside a later month. */
export const reportStartSql = (org: string, property: string, currency: string, day: string) =>
  `(SELECT to_char(nullif(max(app.owner_report_start(${org}, o.id, ${currency}::text, ${day})), date_trunc('month', ${day}::timestamp)::date), 'YYYY-MM')
     FROM app.property_owners_on(${org}, ${property}, ${day}) AS o(id))`;

export type MonthItem = { orgId: string; propertyId: string; currency: string; day: string };
/** `start`: the owner's first report, when the item is dated before it (MGT-200-AC7). Null: it counts later because its own month is closed or reported. */
export type LateMonth = { month: string; start: string | null };

/** The month an item with this date would count in if it is saved now; null: the month of its own date. */
export async function previewPaymentMonth(client: Client, item: MonthItem): Promise<LateMonth | null> {
  const row = await one<{ month: string | null; start: string | null }>(client,
    `SELECT to_char(${paymentReportMonthSql("$1::uuid", "$2::uuid", "$3", "$4::date")}, 'YYYY-MM') AS month,
      ${reportStartSql("$1::uuid", "$2::uuid", "$3", "$4::date")} AS start`,
    [item.orgId, item.propertyId, item.currency.trim(), item.day]);
  return row.month ? { month: row.month, start: row.start } : null;
}

/**
 * The same rule for an expense: the first day of the LATER month it counts in, or null when it counts in its own. Without an owner
 * there is no report, and only a closed month moves it. With `place` the owner months are locked until commit: call it before any
 * row is locked (see lockOwnerMonths). `ownerPays` false: it is in no owner's report, so again only a closed month moves it.
 */
export async function expenseReportMonth(client: Client, item: MonthItem, place: boolean, ownerPays = true) {
  if (place) await lockOwnerMonths(client, item.orgId);
  return (await one<{ month: string | null }>(client, `SELECT nullif(greatest(date_trunc('month', $4::date::timestamp)::date,
      CASE WHEN $5::boolean THEN ${paymentReportMonthSql("$1::uuid", "$2::uuid", "$3", "$4::date")} END,
      (SELECT (max(date_trunc('month', m.period_month::timestamp)) + interval '1 month')::date FROM month_closes m WHERE m.org_id = $1)),
    date_trunc('month', $4::date::timestamp)::date)::text AS month`, [item.orgId, item.propertyId, item.currency.trim(), item.day, ownerPays])).month;
}

/**
 * MGT-200: the later month a cost dated `day` counts in, because that owner's report is delivered or starts later. Null: its own month, also when
 * the company closed that month, where a typed cost is refused.
 */
export async function lateCostMonth(client: Client, item: MonthItem): Promise<LateMonth | null> {
  const late = await previewPaymentMonth(client, item);
  if (!late || late.start) return late;
  const { closed } = await one<{ closed: boolean }>(client,
    "SELECT EXISTS (SELECT 1 FROM month_closes WHERE org_id = $1 AND period_month >= date_trunc('month', $2::date::timestamp)::date) AS closed", [item.orgId, item.day]);
  return closed ? null : late;
}

/** Its first day, to store in expenses.report_month. Locks the owner months first: call it before any row is locked. */
export async function placeLateCost(client: Client, item: MonthItem) {
  await lockOwnerMonths(client, item.orgId);
  const late = await lateCostMonth(client, item);
  return late && `${late.month}-01`;
}

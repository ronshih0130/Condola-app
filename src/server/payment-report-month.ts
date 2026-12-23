import type { Client } from "pg";
import { one } from "./db";

/**
 * MGT-200: the month a payment counts in for the owner's reports. `payments.report_month` is empty while that is the month
 * of its real date. It is worked out once, when the payment is confirmed, after `lockOwnerMonths` (owner-open-month.ts).
 */

/** The day by which reports choose and order a payment. What people see is always `paid_on`. */
export const paymentMonthDaySql = (payment: string) => `coalesce(${payment}.report_month, ${payment}.paid_on)`;

/** Written with `status='confirmed'`, in the same statement. */
export const paymentReportMonthSql = (org: string, property: string, currency: string, day: string) =>
  `app.payment_report_month(${org}, ${property}, ${currency}::text, ${day})`;

/** This ownership row is of someone who had the property on the day of a payment that counts in month `start`, also when they no longer have it. */
export const latePaymentOwnerSql = (ownership: string, start: string) => `EXISTS (SELECT 1 FROM public.payments late
  WHERE late.org_id=${ownership}.org_id AND late.report_month=${start} AND late.property_id=${ownership}.property_id AND late.status='confirmed'
    AND ${ownership}.owner_contact_id IN (SELECT app.property_owners_on(late.org_id, late.property_id, late.paid_on)))`;

/** The month a payment with this date would count in if it is confirmed now, as YYYY-MM; null: the month of its own date. */
export async function previewPaymentMonth(client: Client, payment: { orgId: string; propertyId: string; currency: string; day: string }) {
  return (await one<{ month: string | null }>(client,
    `SELECT to_char(${paymentReportMonthSql("$1::uuid", "$2::uuid", "$3", "$4::date")}, 'YYYY-MM') AS month`,
    [payment.orgId, payment.propertyId, payment.currency, payment.day])).month;
}

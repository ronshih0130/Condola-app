import { createHash } from "node:crypto";
import type { Client } from "pg";
import { FlowError } from "./errors";
import { planPaymentAllocation, type AllocationInvoice } from "./payment-allocation";
import { isUuid } from "./repair-rules";

/**
 * MGT-226: a report asks whether its payment is already recorded. Staff can record money by hand while the tenant's report
 * of the same transfer still waits. So recording asks about waiting reports (AC1, AC2), and every way of confirming asks
 * about payments that may be the same money (AC3, AC7).
 * Both are questions: two real transfers of one amount both count.
 */
export type WaitingReport = { id: string; leaseId: string; amountMinor: string; currency: string; paidOn: string; tenant: string | null };
/** months: YYYY-MM of the bills it paid. newer: it stands here because confirming would pay a bill issued after the report. */
export type RecordedPayment = { id: string; amountMinor: string; currency: string; paidOn: string; months: string[]; newer: boolean };

/** The lock every tenant report and every change of one takes first (assertWithinUnreported, app.b086_submit,
 * app.b117_change_report), so none is sent between this check and the save. Take it after lockOwnerMonths and before any
 * lease, payment or invoice row. */
export async function lockLeaseReports(client: Client, orgId: string, leaseId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('b087:' || $1::uuid::text || ':' || $2::uuid::text, 0))", [orgId, leaseId]);
}

export async function waitingReportsOn(client: Client, orgId: string, leaseIds: readonly string[]): Promise<WaitingReport[]> {
  return (await client.query<WaitingReport>(
    `SELECT p.id::text, p.lease_id::text AS "leaseId", p.amount_minor::text AS "amountMinor", p.currency::text, p.paid_on::text AS "paidOn", c.display_name AS tenant
       FROM payments p LEFT JOIN contacts c ON c.org_id=p.org_id AND c.id=p.payer_contact_id
      WHERE p.org_id=$1 AND p.lease_id=ANY($2::uuid[]) AND p.source='tenant_portal' AND p.status='submitted' ORDER BY p.submitted_at,p.id`, [orgId, leaseIds])).rows;
}

/**
 * Payments that may be the money of this report, the nearest date first. They count on the same lease, and either
 *  - have the same amount, and were recorded after the report was sent or are dated at most 7 days from it (staff type the
 *    day the money arrived, the tenant the day it was sent). Another confirmed report counts only from the same tenant:
 *    roommates often pay equal halves; or
 *  - were recorded by staff after the report was sent, whatever the amount (a bank fee), when confirming would now pay a
 *    bill issued after that.
 * A changed report counts from its first version, or an edit after the hand entry would hide it. `invoices` is what the
 * confirmation itself pays from, in its order (ALLOCATION_BILLS_SQL).
 */
export async function recordedPaymentsOn(client: Client, orgId: string, report: { id: string; amount_minor: string }, invoices: readonly AllocationInvoice[]): Promise<RecordedPayment[]> {
  let bills: string[];
  try { bills = planPaymentAllocation(report.amount_minor, invoices).map(part => part.invoiceId); } catch { bills = []; }
  return (await client.query<RecordedPayment>(
    `WITH RECURSIVE versions AS (
       SELECT id, replaces_payment_id, submitted_at FROM payments WHERE org_id=$1 AND id=$2
       UNION
       SELECT p.id, p.replaces_payment_id, p.submitted_at FROM payments p JOIN versions v ON p.org_id=$1 AND p.id=v.replaces_payment_id
     ), sent AS (SELECT min(submitted_at) AS at FROM versions)
     SELECT h.id::text, h.amount_minor::text AS "amountMinor", h.currency::text, h.paid_on::text AS "paidOn",
            ARRAY(SELECT DISTINCT to_char(i.period_start,'YYYY-MM') FROM payment_allocations a JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
                   WHERE a.org_id=h.org_id AND a.payment_id=h.id AND i.period_start IS NOT NULL ORDER BY 1) AS months,
            h.source<>'tenant_portal' AND h.confirmed_at>=sent.at AND bill.newer AS newer
       FROM payments r CROSS JOIN sent
      CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM invoices i WHERE i.org_id=$1 AND i.id=ANY($3::uuid[]) AND i.created_at>sent.at) AS newer) bill
       JOIN payments h ON h.org_id=r.org_id AND h.lease_id=r.lease_id AND h.currency=r.currency AND h.id<>r.id AND h.status='confirmed'
      WHERE r.org_id=$1 AND r.id=$2 AND (
        (h.amount_minor=r.amount_minor AND (h.source<>'tenant_portal' OR h.payer_contact_id IS NOT DISTINCT FROM r.payer_contact_id)
          AND (h.confirmed_at>=sent.at OR abs(h.paid_on-r.paid_on)<=7))
        OR (h.source<>'tenant_portal' AND h.confirmed_at>=sent.at AND bill.newer))
      ORDER BY abs(h.paid_on-r.paid_on), h.confirmed_at DESC, h.id`, [orgId, report.id, bills])).rows;
}

/** The rows of the question. For the same amount alone it is the one with the nearest date. */
export const paymentsToShow = (payments: RecordedPayment[]) => payments.some(payment => payment.newer) ? payments : payments.slice(0, 1);

/** AC4, AC5: what the panel asks. `tenantAmount`: the one recorded payment has another amount and the tenant signed the lease,
 * so the sentence they will read names it (string 8b). Somebody who lives there without signing never gets it. */
export type RecordedQuestion = { shown: string; payments: RecordedPayment[]; company: string; tenantAmount: string | null };
export async function recordedQuestionOn(client: Client, orgId: string, report: { id: string; amount_minor: string }, invoices: readonly AllocationInvoice[]): Promise<RecordedQuestion | null> {
  const payments = await recordedPaymentsOn(client, orgId, report, invoices);
  if (!payments.length) return null;
  const rows = paymentsToShow(payments), other = rows.length === 1 && rows[0].amountMinor !== report.amount_minor;
  const about = (await client.query<{ company: string; signs: boolean }>(
    `SELECT o.name AS company, ${reporterSigns("p")} AS signs FROM payments p JOIN organizations o ON o.id=p.org_id WHERE p.org_id=$1 AND p.id=$2`, [orgId, report.id])).rows[0];
  return { shown: recordedValue(report.id, payments), payments: rows, company: about?.company ?? "", tenantAmount: other && about?.signs ? rows[0].amountMinor : null };
}
/** Whoever sent report `p` signed its lease: the main tenant or a co-tenant, not somebody who only lives there. */
export const reporterSigns = (p: string) => `EXISTS (SELECT 1 FROM lease_parties sp WHERE sp.org_id=${p}.org_id AND sp.lease_id=${p}.lease_id
  AND sp.contact_id=${p}.payer_contact_id AND sp.role IN ('primary','co_tenant'))`;

/** What the page says it showed: the same payments give the same value. It names none of them, so an owner's page can send it. */
export const recordedValue = (reportId: string, payments: readonly { id: string }[]) => payments.length === 0 ? "none"
  : createHash("sha256").update(JSON.stringify([reportId, payments.map(payment => payment.id).sort()])).digest("hex");

/** What the form says it showed. Anything that isn't an id is ignored, so a missing or broken value has shown nothing. */
export function shownIds(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return list.filter((id): id is string => typeof id === "string" && isUuid(id.trim())).map(id => id.trim().toLowerCase());
}

/** AC2, under lockLeaseReports: refused only while a report waits that the form didn't show. */
export async function assertReportsShown(client: Client, orgId: string, leaseId: string, shown: unknown): Promise<void> {
  const seen = new Set(shownIds(shown));
  if ((await waitingReportsOn(client, orgId, [leaseId])).some(report => !seen.has(report.id))) throw new FlowError("errors.paymentReportWaiting");
}

/** AC3 and AC7, under lockOwnerMonths, which recording by hand holds as well: refused unless the person saw these payments
 * and said that this is another one. */
export async function assertOtherPayment(client: Client, orgId: string, report: { id: string; amount_minor: string }, invoices: readonly AllocationInvoice[], shown: unknown): Promise<void> {
  const payments = await recordedPaymentsOn(client, orgId, report, invoices);
  if (payments.length > 0 && shown !== recordedValue(report.id, payments)) throw new FlowError("errors.paymentMaybeRecorded");
}

import { createHash } from "node:crypto";
import type { Client } from "pg";
import { FlowError } from "./errors";
import { companyDaySql } from "./paid-date";
import { planPaymentAllocation, type AllocationInvoice, type PaymentAllocation } from "./payment-allocation";
import { isUuid } from "./repair-rules";

/**
 * MGT-226: a report asks whether its payment is already recorded. Staff can record money by hand while the tenant's report
 * of the same transfer still waits. So recording asks about waiting reports (AC1, AC2), and every way of confirming asks
 * about payments that may be the same money (AC3, AC7).
 * Both are questions: two real transfers of one amount both count.
 */
export type WaitingReport = { id: string; leaseId: string; amountMinor: string; currency: string; paidOn: string; tenant: string | null };
/** What is about to be saved: a waiting report that is being confirmed, or money that staff type in. */
export type NewEntry = { id: string; amount_minor: string } | { leaseId: string; currency: string; amount_minor: string; paidOn: string };
/** Money that already counts. months: YYYY-MM of the bills it paid. report: it was a tenant's report. wider: it stands here because
 * of what saving would pay, not only because the amounts are equal. */
export type RecordedPayment = { id: string; amountMinor: string; currency: string; paidOn: string; months: string[]; report: boolean; wider: boolean;
  /** AC11, for staff who confirm: another report that was already closed as this payment. */ matched?: { amountMinor: string; paidOn: string } };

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

/** AC3a and AC12, different amounts: the save would pay a bill issued after the report was sent; or it would pay more than one bill
 * or a later one (x.further), and that comes out uneven or reaches a later month than the other entry. */
const DIFFERENT_AMOUNTS = "(x.issued OR x.further AND (x.uneven OR x.later_month))";
/** AC12, two payments that staff recorded, equal amounts: of the same day, or as above. */
const EQUAL_BY_HAND = "(x.days=0 OR x.further)";
/** AC3a and AC12, recording: that the other entry was confirmed in the last 7 days counts only if one of the two typed dates may have been
 * left as the form set it: the new one is today's; or the other one is of the day it was entered, or first sent, and the dates are at most
 * 21 days apart. Otherwise somebody enters past months one after the other, each with its real date. "true" would ask at every month. */
const SET_DATE_DAYS = 21;
const SET_DATE = `(x.today OR x.entered_that_day AND x.days<=${SET_DATE_DAYS})`;
const companyDay = (moment: string) => `(SELECT ${companyDaySql(moment)} FROM organizations WHERE id=$1::uuid)`;
/** When the tenant first sent report `p`: a correction is a new payment row that names the one before. Each is found by its own id (OFFSET 0
 * keeps the company out of that search), whatever the statistics say. */
const firstSent = (p: string) => `(WITH RECURSIVE v AS (SELECT ${p}.replaces_payment_id AS prior, ${p}.submitted_at AS sent
  UNION SELECT o.replaces_payment_id, o.submitted_at FROM v CROSS JOIN LATERAL (SELECT n.org_id, n.replaces_payment_id, n.submitted_at FROM payments n
    WHERE n.id=v.prior OFFSET 0) o WHERE o.org_id=$1::uuid) SELECT min(sent) FROM v)`;
/** The month the question shows: a first bill issued on 28 December is due in January and is still December's. */
const BILL_MONTH = "date_trunc('month', coalesce(i.period_start,i.due_date)::timestamp)";
/** What the question reads of a payment. */
const PAYMENT_COLUMNS = `p.id, p.org_id, p.lease_id, p.payer_contact_id, p.currency, p.amount_minor, p.paid_on, p.status, p.source, p.submitted_at,
  p.confirmed_at, p.replaces_payment_id`;
const BILL_PLACE = "(i.due_date, coalesce(i.period_start,'infinity'), i.created_at, i.id)";

/**
 * AC3a and AC12, the one rule for both orders: money that already counts on this lease and may be the entry that is being saved, the
 * nearest date first.
 *  - Two reports meet only when they are the same tenant's, with the same amount and typed dates at most 7 days apart, because
 *    roommates often pay equal halves.
 *  - Otherwise one is a report and one was recorded by staff, or staff recorded both. Close in time: the typed dates are at most 7 days
 *    apart; or the payment was recorded after the report was first sent or in the 7 days before; or, when recording, the other one was
 *    confirmed in the last 7 days and SET_DATE. And on top of that equal amounts, or DIFFERENT_AMOUNTS.
 * A changed report counts from its first version, or an edit after the hand entry would hide it. `invoices` is what the save
 * itself pays from, in its order (ALLOCATION_BILLS_SQL).
 *
 * Each step searches its table by the ids that the step before found, and the company is compared outside of that search. Joined in one go,
 * a plan made while the statistics know almost no payments, as before the first import, went through payments, shares and bills for each
 * other. The bills are searched by one list of ids: with two lists joined by || the whole table was read, at any size.
 */
export async function recordedPaymentsOn(client: Client, orgId: string, entry: NewEntry, invoices: readonly AllocationInvoice[]): Promise<RecordedPayment[]> {
  let plan: PaymentAllocation[] | null = null;
  try { plan = planPaymentAllocation(entry.amount_minor, invoices); } catch { /* Money would be left over. */ }
  const typed = "leaseId" in entry ? entry : null;
  return (await client.query<RecordedPayment>(
    `WITH entry AS (
       SELECT r.lease_id, r.currency::text, r.amount_minor, r.paid_on, r.payer_contact_id, ${firstSent("r")} AS sent, true AS report
         FROM (SELECT ${PAYMENT_COLUMNS} FROM payments p WHERE p.id=$2::uuid OFFSET 0) r WHERE r.org_id=$1::uuid
       UNION ALL SELECT $6::uuid, $7::text, $8::bigint, $9::date, NULL, NULL, false WHERE $6::uuid IS NOT NULL
     ), money AS MATERIALIZED (
       SELECT ${PAYMENT_COLUMNS} FROM payments p WHERE p.lease_id=ANY(ARRAY(SELECT lease_id FROM entry)) OFFSET 0
     ), counted AS MATERIALIZED (
       SELECT * FROM money WHERE org_id=$1::uuid AND status='confirmed'
     ), shares AS MATERIALIZED (
       SELECT a.org_id, a.payment_id, a.invoice_id FROM payment_allocations a WHERE a.payment_id=ANY(ARRAY(SELECT id FROM counted)) OFFSET 0
     ), bills AS MATERIALIZED (
       SELECT i.id, i.org_id, i.created_at, i.period_start, ${BILL_PLACE} AS place, ${BILL_MONTH} AS month
         FROM invoices i WHERE i.id=ANY(ARRAY(SELECT invoice_id FROM shares WHERE org_id=$1::uuid UNION SELECT unnest($3::uuid[]))) OFFSET 0
     ), pays AS (
       SELECT created_at, place, month FROM bills WHERE org_id=$1::uuid AND id=ANY($3::uuid[])
     ), paid AS (
       SELECT a.payment_id, i.period_start, i.place, i.month FROM shares a JOIN bills i ON i.org_id=a.org_id AND i.id=a.invoice_id WHERE a.org_id=$1::uuid
     )
     SELECT x.id, x."amountMinor", x.currency, x."paidOn", x.months, x.report, NOT (x.report AND x.confirming) AND (x.further OR x.issued) AS wider FROM (
       SELECT h.id::text, h.amount_minor::text AS "amountMinor", h.currency::text, h.paid_on::text AS "paidOn", h.confirmed_at, h.source='tenant_portal' AS report,
              e.report AS confirming, e.sent, h.amount_minor=e.amount_minor AS same, h.payer_contact_id IS NOT DISTINCT FROM e.payer_contact_id AS tenant, abs(h.paid_on-e.paid_on) AS days,
              ARRAY(SELECT DISTINCT to_char(period_start,'YYYY-MM') FROM paid WHERE payment_id=h.id AND period_start IS NOT NULL ORDER BY 1) AS months,
              e.paid_on=${companyDay("clock_timestamp()")} AS today,
              h.paid_on=${companyDay(`CASE WHEN h.source='tenant_portal' THEN ${firstSent("h")} ELSE h.confirmed_at END`)} AS entered_that_day,
              EXISTS (SELECT 1 FROM pays WHERE created_at>e.sent) AS issued, $5::boolean AS uneven,
              $4::boolean OR EXISTS (SELECT 1 FROM pays WHERE NOT EXISTS (SELECT 1 FROM paid WHERE payment_id=h.id AND paid.place>=pays.place)) AS further,
              EXISTS (SELECT 1 FROM pays WHERE NOT EXISTS (SELECT 1 FROM paid WHERE payment_id=h.id AND paid.month>=pays.month)) AS later_month
         FROM entry e JOIN counted h ON h.lease_id=e.lease_id AND h.currency::text=e.currency AND h.id IS DISTINCT FROM $2::uuid) x
      WHERE CASE WHEN x.confirming AND x.report THEN x.same AND x.tenant AND x.days<=7
                 ELSE (x.days<=7 OR x.confirmed_at>=coalesce(x.sent,now())-interval '7 days' AND (x.confirming OR ${SET_DATE}))
                   AND CASE WHEN NOT x.same THEN ${DIFFERENT_AMOUNTS} ELSE x.confirming OR x.report OR ${EQUAL_BY_HAND} END END
      ORDER BY x.days, x.confirmed_at DESC, x.id`,
    [orgId, typed ? null : (entry as { id: string }).id, plan?.map(part => part.invoiceId) ?? [], plan === null || plan.length > 1,
      plan === null || plan.at(-1)?.status === "partially_paid",
      typed?.leaseId ?? null, typed?.currency ?? null, typed?.amount_minor ?? null, typed?.paidOn ?? null])).rows;
}

/** The rows of the question. For the same amount alone it is the one with the nearest date. */
export const paymentsToShow = (payments: RecordedPayment[]) => payments.some(payment => payment.wider) ? payments : payments.slice(0, 1);

/** AC4, AC5: what the panel asks. `tenantAmount`: the one recorded payment has another amount and the tenant signed the lease,
 * so the sentence they will read names it (string 8b). Somebody who lives there without signing never gets it. */
export type RecordedQuestion = { shown: string; payments: RecordedPayment[]; company: string; tenantAmount: string | null };
export async function recordedQuestionOn(client: Client, orgId: string, report: { id: string; amount_minor: string }, invoices: readonly AllocationInvoice[]): Promise<RecordedQuestion | null> {
  const payments = await recordedPaymentsOn(client, orgId, report, invoices);
  if (!payments.length) return null;
  const rows = paymentsToShow(payments), other = rows.length === 1 && rows[0].amountMinor !== report.amount_minor;
  const about = (await client.query<{ company: string; signs: boolean }>(
    `SELECT o.name AS company, ${reporterSigns("p")} AS signs FROM payments p JOIN organizations o ON o.id=p.org_id WHERE p.org_id=$1 AND p.id=$2`, [orgId, report.id])).rows[0];
  return { shown: recordedValue(report, payments), payments: rows, company: about?.company ?? "", tenantAmount: other && about?.signs ? rows[0].amountMinor : null };
}
/** Whoever sent report `p` signed its lease: the main tenant or a co-tenant, not somebody who only lives there. */
export const reporterSigns = (p: string) => `EXISTS (SELECT 1 FROM lease_parties sp WHERE sp.org_id=${p}.org_id AND sp.lease_id=${p}.lease_id
  AND sp.contact_id=${p}.payer_contact_id AND sp.role IN ('primary','co_tenant'))`;

/** What the page says it showed: the same payments give the same value. It names none of them, so an owner's page can send it.
 * For typed money it also stands for the lease, the amount and the date, so another answer is needed when one of them changes. */
export const recordedValue = (entry: string | NewEntry, payments: readonly { id: string }[]) => payments.length === 0 ? "none"
  : createHash("sha256").update(JSON.stringify([typeof entry === "string" ? entry : "id" in entry ? entry.id : [entry.leaseId.toLowerCase(), entry.currency, entry.amount_minor, entry.paidOn],
    payments.map(payment => payment.id).sort()])).digest("hex");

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

/** AC3a, AC7 and AC10, under lockOwnerMonths, which recording and every way of confirming hold: refused unless the person saw
 * these payments and said that this is another one. It stands before 「金額超過待收金額。」. */
export async function assertOtherPayment(client: Client, orgId: string, entry: NewEntry, invoices: readonly AllocationInvoice[], shown: unknown): Promise<void> {
  const payments = await recordedPaymentsOn(client, orgId, entry, invoices);
  if (payments.length > 0 && shown !== recordedValue(entry, payments)) throw new FlowError("errors.paymentMaybeRecorded");
}

/** AC11, as the server role: for each of these payments the report that was closed as it last, other than this one. For staff only. */
export async function matchedReportsOn(client: Client, orgId: string, reportId: string, paymentIds: readonly string[]): Promise<Map<string, { amountMinor: string; paidOn: string }>> {
  const { rows } = await client.query<{ id: string; amountMinor: string; paidOn: string }>(
    `SELECT DISTINCT ON (s.payment_id) s.payment_id::text AS id, r.amount_minor::text AS "amountMinor", r.paid_on::text AS "paidOn"
       FROM app.payment_report_same s JOIN public.payments r ON r.org_id=s.org_id AND r.id=s.report_id AND r.status='rejected'
      WHERE s.org_id=$1::uuid AND s.payment_id=ANY($2::uuid[]) AND s.report_id<>$3::uuid ORDER BY s.payment_id, s.decided_at DESC, s.report_id`, [orgId, paymentIds, reportId]);
  return new Map(rows.map(({ id, ...report }) => [id, report]));
}

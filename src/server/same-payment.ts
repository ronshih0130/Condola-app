import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { isOwnerPaymentPersona, lockOwnerDecision, ownerPaymentsEnabled } from "./b062-owner-payment-context";
import { tx } from "./db";
import { dbCodeOf, retryPaymentRowBusy } from "./domain";
import { FlowError, logServerError } from "./errors";
import { paymentsToShow, recordedPaymentsOn, recordedValue } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { ALLOCATION_BILLS_SQL, type AllocationInvoice } from "./payment-allocation";
import { emitQuietPaymentRejection, lockOwnerPaymentResultContext, lockPaymentResultContext, ownerElevated } from "./payment-result-events";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { mgt226Copy } from "../i18n/lanes/brand-v3-mgt226";
import type { Locale } from "../i18n";

export type SamePaymentResult = { ok: true } | { ok: false; reason: "changed" | "failed" };

/**
 * MGT-226-AC5: 「確認是同一筆」. The report no longer waits and pays nothing; the recorded payment stays as it is. It is stored as
 * rejected with the payments it equals (app.payment_report_same), which every reader uses to tell it from 「不通過」. The
 * tenant has nothing to do, so there is no bell row, Email or LINE message: rejected_row_invoice_id stays empty, which is what
 * those start from, and no center ticket is opened.
 * `recordedShown` is what the page showed. Another payment that fits by then, one that was reversed, or a report that the tenant
 * changed or withdrew: nothing is saved.
 */
export async function recordSamePayment(input: Session, body: unknown): Promise<SamePaymentResult> {
  const session = await guardEffectiveSession(input, "pay.record");
  if (session.kind !== "staff" || !can(session, "pay.record")) return { ok: false, reason: "failed" };
  return save(session, body, (client, paymentId, shown) => withEffectiveAuthority(client, session, "pay.record", async () => {
    await assertCustomAuthorityOn(client, session, "pay.record");
    await lockOwnerMonths(client, session.orgId);
    const leaseId = (await client.query<{ lease_id: string }>("SELECT lease_id::text FROM payments WHERE id=$1 AND org_id=$2", [paymentId, session.orgId])).rows[0]?.lease_id;
    if (!leaseId) return false;
    const enabled = await lockPaymentResultContext(client, session, leaseId);
    const done = await asService(client, () => closeOn(client, session, paymentId, shown, leaseId));
    if (done === "closed" && enabled) await emitQuietPaymentRejection(client, session.orgId, paymentId);
    return done !== null;
  }));
}

/** The same for an owner who confirms the reports of the own properties. The locks and their order are those of confirming. */
export async function ownerRecordSamePayment(input: Session, body: unknown): Promise<SamePaymentResult> {
  const session = await guardEffectiveSession(input, null);
  if (!isOwnerPaymentPersona(session) || !(await ownerPaymentsEnabled(session))) return { ok: false, reason: "failed" };
  return save(session, body, async (client, paymentId, shown) => {
    await ownerElevated(client, session, c => lockOwnerMonths(c, session.orgId));
    const leaseId = await lockOwnerDecision(client, session, paymentId);
    const done = await ownerElevated(client, session, async c => await lockOwnerPaymentResultContext(c, session, leaseId) ? closeOn(c, session, paymentId, shown, leaseId) : null);
    if (done === "closed") await emitQuietPaymentRejection(client, session.orgId, paymentId);
    return done !== null;
  });
}

async function save(session: Session, body: unknown, close: (client: Client, paymentId: string, shown: string) => Promise<boolean>): Promise<SamePaymentResult> {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const { paymentId, recordedShown } = fields;
  if (typeof paymentId !== "string" || !isUuid(paymentId) || typeof recordedShown !== "string" || !/^[a-f0-9]{64}$/.test(recordedShown)) return { ok: false, reason: "failed" };
  try {
    const saved = await retryPaymentRowBusy(() => tx(session.userId, client => close(client, paymentId, recordedShown), requireOrgScope(session)));
    return saved ? { ok: true } : { ok: false, reason: "changed" };
  } catch (error) {
    // 23514: a recorded payment was reversed at the same moment, so app.close_same_payment_report refused it.
    if (error instanceof FlowError && error.key === "errors.notFound" || dbCodeOf(error) === "23514") return { ok: false, reason: "changed" };
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) logServerError("mgt226_same_payment", error);
    return { ok: false, reason: "failed" };
  }
}

/** As the server role. Null: something changed. "already": a retry of a save that succeeded. */
async function closeOn(client: Client, session: Session, reportId: string, shown: string, leaseId: string): Promise<"closed" | "already" | null> {
  const org = session.orgId;
  const report = (await client.query<{ id: string; amount_minor: string; status: string; company: string; locale: string | null; same: string[] | null }>(
    `SELECT p.id::text, p.amount_minor::text, p.status::text, o.name AS company, pr.locale::text,
       (SELECT array_agg(s.payment_id::text) FROM app.payment_report_same s WHERE s.org_id=p.org_id AND s.report_id=p.id) AS same
     FROM payments p JOIN organizations o ON o.id=p.org_id LEFT JOIN contacts c ON c.org_id=p.org_id AND c.id=p.payer_contact_id LEFT JOIN profiles pr ON pr.id=c.user_id
     WHERE p.org_id=$1 AND p.id=$2 AND p.lease_id=$3 AND p.source='tenant_portal'`, [org, reportId, leaseId])).rows[0];
  if (report?.same) return "already";
  if (report?.status !== "submitted") return null;
  const invoices = (await client.query<AllocationInvoice>(
    `SELECT id::text,balance_minor::text,period_start::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND ${ALLOCATION_BILLS_SQL}`, [org, leaseId])).rows;
  const payments = await recordedPaymentsOn(client, org, report, invoices);
  if (!payments.length || recordedValue(report, payments) !== shown) return null;
  // The app version before this one shows the stored reason, so it is the sentence without an amount, in the tenant's language.
  const locale: Locale = report.locale === "en" ? "en" : "zh-TW";
  const closed = (await client.query<{ closed: boolean }>("SELECT app.close_same_payment_report($1,$2,$3::uuid[],$4,$5,$6) AS closed",
    [org, reportId, paymentsToShow(payments).map(payment => payment.id), mgt226Copy(locale).tenant(report.company), session.userId, session.kind === "owner" ? "owner" : session.role])).rows[0].closed;
  return closed ? "closed" : null;
}

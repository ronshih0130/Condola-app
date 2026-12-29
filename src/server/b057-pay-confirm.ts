import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { confirmPlanOn, type ConfirmPlan } from "./mgt195-confirm-plan";
import { asService } from "./b109b-run-split";
import { reportDepositOn } from "./b074-record-money";
import { ownerDepositPart, type OwnerDepositPart } from "../lib/owner-deposit-part";
import { matchedReportsOn, recordedQuestionOn, type RecordedQuestion } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { ALLOCATION_BILLS_SQL, type AllocationInvoice } from "./payment-allocation";
import { paymentReportMonthSql, reportStartSql } from "./payment-report-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * B-057 S4 (MGT-114-AC1/AC2/AC4/AC5; design note D2 = A, D3 = A): the read behind the in-page 確認已繳款 panel.
 * Read only: the tenant report's 金額, 繳款日期, 帳號末五碼 and 備註 exactly as reported (no input, D2 = A). Opening and
 * closing the panel write nothing; the only write stays the unchanged actionConfirmPayment → confirmPayment (B-010
 * locking, collector decision and result events). MGT-120-AC9 adds the flag-gated owner projection. 0 outbound.
 */
export type PayConfirmPanel = { state: "unavailable" | "not_found" | "forbidden" } | {
  /** The payment's real status (Codex S4 r1; B-117 statuses): only submitted gets the button, only confirmed says
   * 已確認繳款; rejected / reversed / withdrawn / replaced / other get a neutral panel (the reported rows, no claim and
   * no button). The panel keys on the payment id, so it never confirms a replaced row: that row is neutral, and its
   * live successor is its own submitted row with its own id (the one the report list links to). */
  state: "ready"; id: string; status: PaymentStatus; amountMinor: string; currency: string; paidOn: string;
  last5: string | null; note: string | null; place: string; tenant: string | null;
  /** MGT-195-AC1: the bills this report will pay. Absent when it is no longer waiting, or no bills can take the amount. */
  plan?: ConfirmPlan;
  /** MGT-226-AC3, AC4: payments that may be this report's money. The panel asks about them before anything can be confirmed. */
  recorded?: RecordedQuestion;
  /** MGT-226-AC5: closed as the same payment, so it was not refused. */
  same?: true;
  /** MGT-200-AC1: the later month (YYYY-MM) this payment counts in: what confirming it now would give, or what was saved. */
  reportMonth?: string | null;
  /** The owner's first report, when the payment is dated before it (MGT-200-AC7). */
  reportStart?: string | null;
  proxyOwner?: string;
  proxyOwnerContactId?: string;
  /** A waiting report the confirmation will record for the company's account. Absent when that isn't certain. */
  companyPayee?: true;
  /** The deposit in a waiting report that staff confirm for the owner, as 「記錄收到的錢」 shows it (MGT-244-AC4). */
  proxyDeposit?: OwnerDepositPart;
};
type Deps = { transaction?: typeof tx };
/** submitted is the only confirmable state and confirmed the only one that says 已確認繳款. Every other state, including
 * B-117's withdrawn (撤回) and replaced (an edited report; its successor is a new submitted row with
 * replaces_payment_id = this id), and any value added later ("other"), gets the neutral panel: the reported rows and
 * 取消, never a button and never the load-error state. */
export type PaymentStatus = "submitted" | "confirmed" | "rejected" | "reversed" | "withdrawn" | "replaced" | "other";
const STATUSES: readonly string[] = ["submitted", "confirmed", "rejected", "reversed", "withdrawn", "replaced"];

/** $1 org, $2 payment. A tenant-portal report on a lease of this organisation, named by its payer: the same
 * org-scoped payments.payer_contact_id join as the report list (b3-money-month.ts), so a co-tenant's report names the
 * co-tenant, not the primary tenant (payment review 2). */
export const PAY_CONFIRM_SQL = `SELECT p.id::text, p.status::text AS status, p.amount_minor::text AS "amountMinor", p.currency,
 p.paid_on::text AS "paidOn", to_char(CASE WHEN p.status = 'submitted' THEN ${paymentReportMonthSql("p.org_id", "p.property_id", "p.currency", "p.paid_on")}
   ELSE p.report_month END, 'YYYY-MM') AS "reportMonth", ${reportStartSql("p.org_id", "p.property_id", "p.currency", "p.paid_on")} AS "reportStart", p.payer_account_last5 AS last5, nullif(btrim(coalesce(p.reference, '')), '') AS note,
 pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place, c.display_name AS tenant
 FROM payments p
 JOIN leases l ON l.id = p.lease_id AND l.org_id = p.org_id
 JOIN properties pr ON pr.id = l.property_id AND pr.org_id = l.org_id
 JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
 LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
 LEFT JOIN contacts c ON c.id = p.payer_contact_id AND c.org_id = $1
 WHERE p.org_id = $1 AND p.id = $2 AND p.source = 'tenant_portal'`;

const PLAN_INVOICES_SQL = `SELECT id::text,balance_minor::text,period_start::text,has_sent_deduction FROM invoices
 WHERE org_id=$1 AND lease_id=(SELECT lease_id FROM payments WHERE org_id=$1 AND id=$2) AND ${ALLOCATION_BILLS_SQL}`;

/** P-ADM, P-MGR, P-ACC (pay.record, the same key actionConfirmPayment guards). P-MNT throws errors.forbidden
 * (MGT-114-AC6); the page renders that as the panel's no-permission state. */
export async function brandPayConfirm(session: Session, paymentId: string, deps: Deps = {}): Promise<PayConfirmPanel> {
  const admitted = await guardEffectiveSession(session, "pay.record");
  assertPerm(admitted, "pay.record");
  if (admitted.kind !== "staff" || admitted.needsSandbox) throw new FlowError("errors.forbidden");
  if (!isUuid(paymentId)) return { state: "not_found" };
  try {
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "pay.record", async () => {
        const row = (await client.query<{ id: string; status: string; amountMinor: string; currency: string; paidOn: string; reportMonth: string | null; reportStart: string | null; last5: string | null; note: string | null; place: string; tenant: string | null }>(
          PAY_CONFIRM_SQL, [admitted.orgId, paymentId])).rows[0];
        if (!row) return { state: "not_found" as const };
        const available = (await client.query<{ present: boolean }>(
          "SELECT to_regprocedure('app.b010_f1_panel_owner(uuid,text,uuid)') IS NOT NULL AS present")).rows[0]?.present;
        const owner = available ? (await client.query<{ owner_name: string; owner_contact_id: string }>(
          "SELECT owner_name,owner_contact_id::text FROM app.b010_f1_panel_owner($1,$2,$3)", [admitted.orgId, admitted.environment, paymentId])).rows[0] : undefined;
        // The confirmation asks app.m176_payment_collector, but only with payment_results_v2: without it nothing would refuse
        // a payee changed since this page was read, so nothing is said. This function reads the same collector. Only a
        // waiting report: an older closed one may have no recorded answer.
        const companyPayee = !owner && row.status === "submitted" && await asService(client, async () => {
          const known = (await client.query<{ on: boolean; present: boolean }>(`SELECT f."on", to_regprocedure('app.b010_owner_collected_payments(uuid,uuid[])') IS NOT NULL AS present
            FROM (${DAILY_OPS_FLAG_SQL}) f`, [admitted.orgId, "payment_results_v2"])).rows[0];
          return known?.on === true && known.present
            && (await client.query("SELECT id FROM app.b010_owner_collected_payments($1,ARRAY[$2::uuid]) AS id", [admitted.orgId, paymentId])).rows.length === 0;
        });
        const facts = owner && row.status === "submitted" ? await reportDepositOn(client, admitted.orgId, paymentId) : undefined;
        const proxyDeposit = facts && ownerDepositPart(facts, Number(row.amountMinor));
        const report = { id: row.id, amount_minor: row.amountMinor };
        const invoices = row.status === "submitted" ? (await client.query<AllocationInvoice>(PLAN_INVOICES_SQL, [admitted.orgId, paymentId])).rows : null;
        const plan = invoices && await confirmPlanOn(client, admitted.orgId, report, invoices);
        const recorded = invoices && await recordedQuestionOn(client, admitted.orgId, report, invoices);
        // MGT-226-AC11: staff only. An owner's question never gets it.
        const matched = recorded && await asService(client, () => matchedReportsOn(client, admitted.orgId, row.id, recorded.payments.map(payment => payment.id)));
        if (recorded && matched?.size) recorded.payments = recorded.payments.map(payment => matched.has(payment.id) ? { ...payment, matched: matched.get(payment.id) } : payment);
        const same = row.status === "rejected" && (await client.query<{ same: boolean }>("SELECT app.staff_report_same($1::uuid,$2::uuid) AS same", [admitted.orgId, paymentId])).rows[0]?.same === true;
        return { state: "ready" as const, ...row, ...(plan ? { plan } : {}), ...(recorded ? { recorded } : {}), ...(same && { same }), ...(owner ? { proxyOwner: owner.owner_name, proxyOwnerContactId: owner.owner_contact_id } : {}), ...(companyPayee ? { companyPayee } : {}), ...(proxyDeposit ? { proxyDeposit } : {}), status: (STATUSES.includes(row.status) ? row.status : "other") as PaymentStatus };
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    logServerError("b057_pay_confirm", error);
    return { state: "unavailable" };
  }
}

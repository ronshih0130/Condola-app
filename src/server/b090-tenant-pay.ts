import { tenantBillDetail, withNamedBill, type TenantBillDetail } from "./b090-tenant-bill-detail";
import { logServerError } from "./errors";
import { withDepositRest, type tenantDepositRest } from "./mgt224-tenant-deposit";
import { withElectricityDays, type tenantBilledElectricity } from "./tenant-electricity-days";
import { tenantPayee } from "./payee";
import { tenantPayeeDisplay, type PayeeAccount } from "./payee-rules";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { lateBillNote, tenantReportRedo, withPaidAhead } from "./b090-tenant-home-rules";
import { tenantPaySwitches } from "./b117-report-change";
import { OWN_PENDING_LIMIT, payHistoryLines, tenantPayState, type OwnPendingReport, type PayHistoryLine, type StoppedBill, type TenantPayState } from "./b090-tenant-pay-rules";
import { endedLeaseHome } from "../lib/tenant-pay-home";
import type { Session } from "./types";

/**
 * Brand 3.0 B-090 slice 2, RT-PAY / RT-REPORT (TEN-52, TEN-53). Called only under brand_v3. Adds no write path and
 * composes three readers for the tenant's own selected lease:
 *  - tenantPayRead (v3-only: the bill, the lease-wide waiting total, the own last 帳號末五碼, the property's date and the
 *    payments of each bill month);
 *  - tenantPaymentHistory (existing, called exactly as it can be called on origin/main: { view: "current", turn: true };
 *    whether the lease can be reported on, whether the payee card shows, and the TEN-51 「輪到你・重新回報」 turn);
 *  - tenantPayee (the payee account the company set for this lease, via the existing payee gateway).
 * "off" (tenant_payment_history not live for the org) hands the page back to the existing body.
 */
export type TenantPayAccount =
  | { kind: "account"; holder: string | null; bank: string | null; bankCode: string | null; number: string; swift: string | null; routing: string | null; payee: "owner" | "company" }
  | { kind: "legacy"; last5: string }
  | { kind: "none" }
  | { kind: "error" };
export type TenantPayView =
  | { state: "off" }
  | { state: "error"; home?: string }
  | {
    state: "ready"; currency: string; detail?: TenantBillDetail; /** MGT-203-AC1 */ lateDay?: number; pay: TenantPayState; today: string; lastLast5: string | null;
    redo: { reason: string | null } | null; account: TenantPayAccount | null; history: PayHistoryLine[]; ownOnly?: boolean; olderMonths: boolean;
    /** MGT-204-AC7a: all of it is reported, and not by the reader. */
    othersReport?: true;
    /** What waits for the whole lease, only for somebody who signed it and when it isn't just their own reports. Never whose, nor how many. */
    leaseWaitingMinor?: number;
    /** B-117 TEN-53-AC8: the caller's own waiting reports (修改／撤回, edit prefill). */
    ownPending?: OwnPendingReport[];
    /** B-117 gate (brand_v3 + tenant_report_edit, fail closed): OFF shows no 修改／撤回 and no edit or withdraw screen. */
    editEnabled?: boolean;
    /** The account is the owner's and the owner confirms payments here. Otherwise the company does, whoever the account belongs to. */
    ownerConfirms?: true;
    noticeMonth?: number;
    /** TEN-59-AC1: the ended lease's own page; its links and forms lead back there. Absent on 繳款. */
    home?: string;
    /** TEN-59-AC2: bills no longer asked for; only when there are any. */
    stopped?: StoppedBill[];
  };

type Deps = { depositRest?: typeof tenantDepositRest; electricity?: typeof tenantBilledElectricity; read?: typeof tenantPayRead; history?: typeof tenantPaymentHistory; payee?: typeof tenantPayee; switches?: typeof tenantPaySwitches };

function accountOf(account: PayeeAccount, number: string): TenantPayAccount {
  const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : null;
  return {
    kind: "account", holder: text(account.holder_name), bank: text(account.bank_name), bankCode: text(account.bank_code), number,
    swift: text(account.details?.swift), routing: text(account.details?.routing),
    // TEN-52-AC2: the wording follows who the account belongs to (屋主 when it is an owner's, else 管理方).
    payee: account.owner_contact_id ? "owner" : "company",
  };
}

/**
 * `ended` (TEN-59-AC1): the lease has ended; the account and the report form show while one of its bills is open.
 * `invoice` (TEN-68-AC1): the bill that a rent reminder's link names.
 */
export async function tenantPayView(session: Session, leaseId: string, deps: Deps = {}, ended = false, invoice?: string): Promise<TenantPayView> {
  const home = ended ? { home: endedLeaseHome(leaseId) } : {};
  const read = deps.read ?? tenantPayRead, readHistory = deps.history ?? tenantPaymentHistory, readPayee = deps.payee ?? tenantPayee;
  try {
    // B-117: the full gate decides only the 修改／撤回 actions (PR-061 a); the history shows every report truthfully.
    const { edit: editEnabled, ownerConfirms } = await (deps.switches ?? tenantPaySwitches)(session.orgId);
    const facts = await (ended ? read(session, leaseId, true) : invoice ? read(session, leaseId, false, invoice) : read(session, leaseId));
    if (facts.state === "off") return { state: "off" };
    if (facts.state !== "ready") return { state: "error", ...home };
    const history = ended ? await readHistory(session, leaseId, { view: "ended", turn: true })
      : await readHistory(session, leaseId, { view: "current", turn: true });
    if (history.state !== "ready" || !history.turn) return { state: "error", ...home };
    // The shared reader keeps an ended lease read-only (its older page); here an open bill decides, as in the database.
    const open = ended && facts.bill.balanceMinor > 0;
    const plain = await withDepositRest(tenantBillDetail(facts.bill, facts.facts, history, leaseId), session, leaseId, deps.depositRest);
    const detail = withNamedBill(await withElectricityDays(plain, session, leaseId, deps.electricity), facts.named, facts.pay.today);
    const state = tenantPayState(facts.bill, facts.facts, history.lease.canReport || open);
    const pay = { ...state, headline: withPaidAhead(state.headline, facts.pay.today) }; // MGT-245-AC11: the same words as on the first page.
    const lateDay = lateBillNote(pay.headline, facts.facts);
    // TEN-52-AC5: a failed payee read shows the error in that card only, never a wrong account.
    let account: TenantPayAccount | null = null;
    let noticeMonth: number | undefined;
    if (history.lease.legacyPayeeVisible || open) {
      try {
        const details = await readPayee(session, leaseId, true);
        const display = tenantPayeeDisplay(details);
        if (display.kind === "account") noticeMonth=details.noticeMonth;
        // TEN-59-AC1: no card for somebody who may not see the account.
        account = display.kind === "account" ? accountOf(display.account, display.number) : display.kind === "denied" ? null : display;
      } catch (error) {
        logServerError("b090_tenant_pay_payee", error);
        account = { kind: "error" };
      }
    }
    // TEN-53-AC5 (TEN-51): the lease's latest refused report is the caller's own and nothing is waiting.
    // B-117 (PR-061 a): the reason comes from the reader's own query, not from the paged history (withdrawn reports can
    // fill a page); the shared reader's paged list is the fallback only for a reader without that fact.
    const newestRejected = history.reports.find(r => r.status === "rejected");
    const redo = tenantReportRedo(ended ? facts.pay.canReReport === true : history.turn.reReport, pay.canReport)
      ? { reason: facts.pay.redoReason !== undefined ? facts.pay.redoReason : newestRejected?.rejectionReason ?? null } : null;
    const own = facts.pay.ownPending ?? [], ownWaiting = own.reduce((sum, report) => sum + report.amountMinor, 0);
    // A full list may leave some of their own out, and then nobody else may have reported at all.
    const leaseWaiting = !facts.pay.ownOnly && own.length < OWN_PENDING_LIMIT && facts.facts.pendingMinor > ownWaiting && { leaseWaitingMinor: facts.facts.pendingMinor };
    return {
      state: "ready", ...leaseWaiting, currency: facts.bill.currency, pay, ...(detail && { detail }), ...(lateDay && { lateDay }), today: facts.pay.today, lastLast5: facts.pay.lastLast5, redo, account,
      // TEN-52-AC3: complete month totals from the v3 reader's SQL aggregate, never from the paged report list.
      // MGT-204-AC7a: once somebody else reported all of it, a month whose own reports were withdrawn doesn't ask for it either.
      history: payHistoryLines(facts.pay.months, facts.facts.othersReport ? facts.pay.billMonths.filter(bill => bill.state === "paid") : facts.pay.billMonths), ...(facts.pay.ownOnly && { ownOnly: true }), ...(facts.facts.othersReport && { othersReport: true as const }), olderMonths: facts.pay.olderMonths, ownPending: facts.pay.ownPending ?? [],
      ...(facts.pay.stopped?.length && { stopped: facts.pay.stopped }),
      editEnabled, ...(ownerConfirms && account?.kind === "account" && account.payee === "owner" && { ownerConfirms: true as const }), ...(noticeMonth ? {noticeMonth}:{}), ...home,
    };
  } catch (error) {
    logServerError("b090_tenant_pay", error);
    return { state: "error", ...home };
  }
}

import { unreportedRest } from "./b087-report-guard";
import { tenantHomeHeadline, type TenantHomeBill, type TenantHomeFacts, type TenantHomeHeadline } from "./b090-tenant-home-rules";
import type { BillState } from "./tenant-payment-history-rules";

/**
 * Brand 3.0 B-090 slice 2, RT-PAY / RT-REPORT (TEN-52, TEN-53). Pure rules over what the v3-only 繳款 reader
 * (b090-tenant-pay-reader.ts) and the existing tenant payment-history reader return. Nothing is stored.
 */

/** Facts the v3 繳款 reader adds beyond the bill and the 首頁 facts. */
export type TenantPayFacts = {
  /** The caller's own most recent stored 帳號末五碼 on this lease (5 digits), if any (TEN-53-AC1). Never a co-tenant's. */
  lastLast5: string | null;
  /** The property's local date (YYYY-MM-DD): the 匯款日期 default (TEN-53-AC1). */
  today: string;
  /** TEN-52-AC3: the newest PAY_HISTORY_MONTHS bill months with a payment that counts or an own report, aggregated in SQL. */
  months: PayMonthFacts[];
  /** TEN-52-AC3: the list holds only the caller's own payments (an occupant's always does), so the page says so. */
  ownOnly?: boolean;
  /** Older months exist beyond the ones listed. */
  olderMonths: boolean;
  /** B-117 TEN-53-AC8: the caller's own still-waiting reports (修改／撤回 and the edit prefill), newest first. */
  ownPending: OwnPendingReport[];
  /** B-117 Q38: each billing month's state, so a history month whose reports were all withdrawn keeps the normal status. */
  billMonths: BillMonth[];
  /** B-117 (PR-061 a): the TEN-51 redo reason (the lease's newest refused report, if it is the caller's own), read
   * directly so a history page full of withdrawn reports can never hide it. */
  redoReason?: string | null;
  /** TEN-59-AC2: the bills that are no longer asked for. */
  stopped?: StoppedBill[];
  /** TEN-59-AC1, ended lease only: the lease's newest report was refused, is the caller's own, and nothing is waiting. */
  canReReport?: boolean;
};

export type OwnPendingReport = { id: string; amountMinor: number; currency: string; paidOn: string; last5: string | null; reference: string | null };
export type BillMonth = { month: string; state: "due" | "overdue" | "paid" };
/** TEN-59-AC2: a bill the company voided, or stopped collecting after the lease ended. The amount is what is no longer asked for.
 * MGT-157-AC9: `settled`, what a sent 退租結算 took from the deposit for the bill. */
export type StoppedBill = { month: string; kind: "void" | "written_off" | "settled"; amountMinor: number };
export const OWN_PENDING_LIMIT = 20;

/** Q38 (Round 10 batch 2; the design session confirmed Q10): the billing month's own state from its invoices (period
 * month, not draft or stopped, total > 0): any unpaid → 逾期未繳 when its earliest unpaid due date is before the property's
 * today, else 待繳; all paid → 已繳清. A month with no bill, or one that the deposit settled, has no entry (no badge). */
export function billMonths(invoices: { status: string; total: number; settled?: number; balance: number; dueOn: string; periodStart: string | null }[], today: string): BillMonth[] {
  const by = new Map<string, { unpaidDue: string | null; settled: boolean }>();
  for (const i of invoices) {
    if (!i.periodStart || ["draft", "void", "written_off"].includes(i.status) || !(i.total > 0)) continue;
    const month = i.periodStart.slice(0, 7), m = by.get(month) ?? { unpaidDue: null, settled: false };
    if (i.settled) m.settled = true;
    if (["open", "partially_paid"].includes(i.status) && i.balance > 0 && (m.unpaidDue === null || i.dueOn < m.unpaidDue)) m.unpaidDue = i.dueOn;
    by.set(month, m);
  }
  return [...by].filter(([, m]) => m.unpaidDue !== null || !m.settled).sort(([a], [b]) => b.localeCompare(a)).map(([month, m]) =>
    ({ month, state: m.unpaidDue === null ? "paid" : m.unpaidDue < today ? "overdue" : "due" }));
}

/** TEN-59-AC2: one line per stopped bill, newest month first, however old: where it is left out, the page would say that all was paid. Never the reason. */
export function stoppedBills(invoices: { status: string; settled?: number; balance: number; dueOn: string; periodStart: string | null }[]): StoppedBill[] {
  return invoices.flatMap((i): StoppedBill[] => { const month = (i.periodStart ?? i.dueOn).slice(0, 7); return [
    ...((i.status === "void" || i.status === "written_off") && i.balance > 0 ? [{ month, kind: i.status, amountMinor: i.balance } as const] : []),
    ...(i.settled ? [{ month, kind: "settled", amountMinor: i.settled } as const] : [])]; }).sort((a, b) => b.month.localeCompare(a.month));
}

/** Nothing is owed or waiting and a bill was stopped: the page says that nothing is due, never that all of it was paid.
 * Not with a bill that the deposit settled: the settlement itself may still ask for the rest of it (租客應補). */
export function onlyStopped(pay: TenantPayState, stopped: readonly StoppedBill[] | undefined): boolean {
  return Boolean(stopped?.length) && !stopped!.some(bill => bill.kind === "settled") && pay.owedMinor === null && pay.pendingMinor === 0
    && (pay.headline.kind === "paid" || (pay.headline.kind === "none" && pay.headline.state === "nonpayable"));
}

/** 「之前的繳款」 shows this many most recent months; each line lists at most PAY_MONTH_REPORTS of its reports. */
export const PAY_HISTORY_MONTHS = 12;
/** An ended lease lists every month: its page is the only place left for them, and nothing is added any more. */
export const PAY_ENDED_MONTHS = 240;
export const PAY_MONTH_REPORTS = 20;

/** How a payment was recorded: by the caller, by staff, matched to a bank line, or reported by a roommate. */
const RECORDED = ["own", "company", "bank", "roommate"] as const;
export type PayRecordedBy = (typeof RECORDED)[number];
/** One payment in one month. Only an own report has an id, and a roommate's has no day either: the server never sends them. */
export type PayReport = { id: string | null; status: "submitted" | "confirmed" | "rejected" | "recorded" | "reversed" | "withdrawn" | "replaced"; amountMinor: number; currency: string; paidOn: string | null; rejectionReason: string | null;
  /** MGT-226 string 8b, with status "recorded": the amount the company recorded. Absent: string 8. */
  recordedMinor?: number; by?: PayRecordedBy };
/** B-117: a tenant's withdrawn (撤回) or replaced (修改) report, and MGT-226: one that was already recorded. Never counted, never decides a month's status. */
export const TENANT_CHANGED = ["withdrawn", "replaced", "recorded"] as const;
const changed = (status: string) => (TENANT_CHANGED as readonly string[]).includes(status);

/** One bill month over everything the caller may see in it, computed in SQL by the reader. */
export type PayMonthFacts = {
  month: string; count: number; countedMinor: number; anySubmitted: boolean; anyConfirmed: boolean;
  newestStatus: PayReport["status"]; newestAmountMinor: number; currency: string; newestRejectedReason: string | null; reports: PayReport[];
  /** B-117: the newest report that is not withdrawn or replaced (null when every report in the month was). */
  newestLiveStatus?: PayReport["status"] | null; newestLiveAmountMinor?: number | null;
};
export type PayMonthRow = { ym: string; n: number; currencies: number; counted: string; any_submitted: boolean; any_confirmed: boolean; newest_status: string; newest_amount: string; currency: string; newest_reason: string | null;
  newest_live_status?: string | null; newest_live_amount?: string | null };
export type PayMonthReportRow = { id: string | null; kind?: string; status: string; amount: string; currency: string; paid_on: string | null; rejected_reason: string | null; ym: string };

const STATUSES = ["submitted", "confirmed", "rejected", "recorded", "reversed", "withdrawn", "replaced"] as const;
const isStatus = (v: string): v is PayReport["status"] => (STATUSES as readonly string[]).includes(v);
const minor = (v: string) => {
  if (!/^-?\d+$/.test(v)) throw new Error("Invalid amount");
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error("Amount out of range");
  return n;
};

/** Shapes the reader's SQL rows; null (the reader answers "unavailable") on anything inconsistent, e.g. mixed currencies in a month. */
export function payMonthFacts(months: PayMonthRow[], rows: PayMonthReportRow[], recorded: ReadonlyMap<string, string | null> = new Map()): PayMonthFacts[] | null {
  const out: PayMonthFacts[] = [];
  try {
    for (const m of months) {
      if (!/^\d{4}-\d{2}$/.test(m.ym) || m.currencies !== 1 || !isStatus(m.newest_status) || !(m.n >= 1)) return null;
      // Rows without the B-117 columns (before 20261121230001) carry only the four original statuses.
      const live = m.newest_live_status === undefined ? (changed(m.newest_status) ? null : m.newest_status) : m.newest_live_status;
      const liveAmount = m.newest_live_status === undefined ? (live === null ? null : m.newest_amount) : m.newest_live_amount ?? null;
      if (live !== null && (!isStatus(live) || changed(live) || liveAmount === null)) return null;
      if (live === null && !changed(m.newest_status)) return null;
      const reports: PayReport[] = [];
      for (const r of rows.filter(x => x.ym === m.ym)) {
        const by = r.kind === undefined ? undefined : RECORDED.find(kind => kind === r.kind);
        if (r.kind !== undefined && !by) return null;
        const own = by === undefined || by === "own";
        const recordedMinor = r.status === "recorded" && r.id ? recorded.get(r.id) : undefined;
        if (!isStatus(r.status) || r.currency !== m.currency || own !== (r.id !== null)
          || (by === "roommate" ? r.paid_on !== null : !/^\d{4}-\d{2}-\d{2}$/.test(r.paid_on ?? ""))) return null;
        reports.push({ id: r.id, status: r.status, amountMinor: minor(r.amount), currency: r.currency, paidOn: r.paid_on, rejectionReason: r.status === "rejected" ? r.rejected_reason : null, ...(recordedMinor ? { recordedMinor: minor(recordedMinor) } : {}), ...(by ? { by } : {}) });
      }
      out.push({
        month: m.ym, count: m.n, countedMinor: minor(m.counted), anySubmitted: m.any_submitted === true, anyConfirmed: m.any_confirmed === true,
        newestStatus: m.newest_status, newestAmountMinor: minor(m.newest_amount), currency: m.currency, newestRejectedReason: m.newest_reason, reports,
        // Only a month holding withdrawn/replaced reports can differ from its newest report; otherwise the keys are omitted.
        ...(live === m.newest_status && liveAmount === m.newest_amount ? {} : { newestLiveStatus: live, newestLiveAmountMinor: liveAmount === null ? null : minor(liveAmount) }),
      });
    }
  } catch {
    return null;
  }
  return out;
}

export type PayBadge =
  | { kind: "due" } | { kind: "overdue" } | { kind: "sent" } | { kind: "paid" }
  | { kind: "partial"; restMinor: number }
  | { kind: "none"; state: BillState };

export type TenantPayState = {
  headline: TenantHomeHeadline;
  badge: PayBadge;
  /** The 金額 row: what is owed now (open balance). Absent when nothing is owed. */
  owedMinor: number | null;
  pendingMinor: number;
  /** Owed and not yet covered by waiting reports: the report form's prefill and maximum (TEN-53-AC4, B-087). */
  restMinor: number;
  /** 「回報已繳」 shows only when the lease can be reported on and something is still unreported (TEN-52-AC1, TEN-53-AC4). */
  canReport: boolean;
  waiting: { pendingMinor: number; restMinor: number } | null;
};

/**
 * TEN-52-AC1 / TEN-53-AC3…AC4. The headline is RT-HOME's rule over the same facts (the lease-wide waiting total, the
 * B-087 guard's predicate, PR-042 (1) = a), so 還差 and the form's maximum match what the server will accept.
 */
export function tenantPayState(bill: TenantHomeBill, facts: TenantHomeFacts, leaseCanReport: boolean): TenantPayState {
  if (!Number.isSafeInteger(facts.pendingMinor) || facts.pendingMinor < 0) throw new Error("Invalid pay facts");
  const pendingMinor = facts.pendingMinor;
  const headline = tenantHomeHeadline(bill, facts);
  const owed = bill.balanceMinor > 0 ? bill.balanceMinor : 0;
  const restMinor = unreportedRest(owed, pendingMinor);
  let badge: PayBadge;
  switch (headline.kind) {
    // Only a signer knows that the total is late (MGT-204-AC7); whoever else sees the total alone doesn't (F20).
    case "total_due": badge = { kind: facts.signerBill && bill.overdue ? "overdue" : "due" }; break;
    case "due": badge = { kind: "due" }; break;
    case "overdue": badge = { kind: "overdue" }; break;
    case "reported": badge = { kind: "sent" }; break;
    case "partial": badge = pendingMinor > 0 ? { kind: "sent" } : { kind: "partial", restMinor: headline.restMinor }; break;
    case "paid": badge = { kind: "paid" }; break;
    case "none": badge = { kind: "none", state: headline.state };
  }
  return {
    headline, badge, owedMinor: owed > 0 ? owed : null, pendingMinor, restMinor,
    canReport: leaseCanReport && restMinor > 0,
    waiting: pendingMinor > 0 && owed > 0 ? { pendingMinor, restMinor } : null,
  };
}

/** A history month's badge: a report status, or (B-117 Q38, every report withdrawn or replaced) the billing month's own
 * state, or none when that month has no bill. */
export type PayHistoryStatus = PayReport["status"] | "bill_due" | "bill_overdue" | "bill_paid" | "none";
export type PayHistoryLine = { month: string; status: PayHistoryStatus; amountMinor: number | null; currency: string; reason: string | null; count: number; reports: PayReport[];
  /** Part of `amountMinor` that still waits, only where the rest of it is confirmed already. */ waitingMinor?: number };

/**
 * TEN-52-AC3 「之前的繳款」: one line per bill month, newest first. A payment stands under the month of the bill it paid, not
 * the month it was sent in; one that paid two months stands in both, each with its part. Status: any waiting → 等待確認; else any confirmed → 已確認; else the newest
 * report's own status (未通過 with its reason, 確認已撤銷). The amount counts confirmed and waiting reports; a month with
 * only refused ones shows the newest refused amount. Totals come from the SQL aggregate over every report.
 * B-117 (TEN-53-AC9a, Q38): withdrawn and replaced reports never count and never decide the status; when every report in
 * the month is one, the line takes that billing month's normal status (待繳／逾期未繳, or 已繳清; no badge without a bill)
 * and shows no amount; the reports stay listed under it with their own 已撤回／已修改.
 */
export function payHistoryLines(months: PayMonthFacts[], bills: BillMonth[] = []): PayHistoryLine[] {
  return months.map(m => {
    if (m.newestLiveStatus === null && !m.anySubmitted && !m.anyConfirmed) {
      const bill = bills.find(b => b.month === m.month);
      return { month: m.month, status: bill ? (`bill_${bill.state}` as const) : "none", amountMinor: null, currency: m.currency, reason: null, count: m.count, reports: m.reports };
    }
    const status: PayReport["status"] = m.anySubmitted ? "submitted" : m.anyConfirmed ? "confirmed" : (m.newestLiveStatus === undefined ? m.newestStatus : m.newestLiveStatus ?? m.newestStatus);
    return {
      month: m.month, status, amountMinor: m.anySubmitted || m.anyConfirmed ? m.countedMinor : (m.newestLiveAmountMinor === undefined || m.newestLiveAmountMinor === null ? m.newestAmountMinor : m.newestLiveAmountMinor), currency: m.currency,
      reason: status === "rejected" ? m.newestRejectedReason : null, count: m.count, reports: m.reports,
      // Only from a complete list: the month's own total counts every report, the listed ones may be fewer.
      ...(m.anySubmitted && m.anyConfirmed && m.reports.length === m.count ? { waitingMinor: m.reports.reduce((sum, r) => r.status === "submitted" ? sum + r.amountMinor : sum, 0) } : {}),
    };
  });
}

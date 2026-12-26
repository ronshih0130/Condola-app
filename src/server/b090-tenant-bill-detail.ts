import type { TenantHomeBill, TenantHomeFacts } from "./b090-tenant-home-rules";
import type { ReminderBill } from "./reminder-bill";
import { isOnlyRent, type DueComponentKey } from "./tenant-monthly-due-rules";
import type { DepositRest } from "./mgt224-tenant-deposit";
import type { TenantPaymentHistory } from "./tenant-payment-history";
import { safeMinor, sumMinor } from "./tenant-payment-history-rules";
import { isEvenDaysText } from "./utility-post";

export type TenantBillDetail = {
  month: string | null;
  dueOn: string;
  overdueDays: number;
  balanceMinor: number;
  pendingMinor: number;
  totalMinor: number;
  /** MGT-204-AC7a: all of it is reported, and not by the reader: the page says so and names the date, never that it is late. */
  othersReport?: true;
  /** Empty for a signer whose bill is addressed to another one: its lines stay with that person (MGT-204-AC7). */
  rows: { month: string; key: DueComponentKey; amountMinor: number; /** MGT-208-AC4, MGT-198-AC4c: this electricity is for the tenant's own days, or for a bill that isn't one calendar month; its text names them. */ text?: string }[];
  /** Which of several unpaid months are past their due date and still owe something, credits counted; oldest first. */
  lateMonths?: string[];
  /** The month `overdueDays` counts from, with several unpaid months. */
  lateMonth?: string;
  /** How much of `balanceMinor` those months still owe; only while that is a part of it and no report waits. Said by 4.0 only. */
  lateMinor?: number;
  /** MGT-224-AC2: the deposit on this bill is only the rest. */
  depositRest?: DepositRest;
  /** TEN-68-AC1: with several months open, the one a rent reminder's link names: its charges come first and are not folded away. */
  named?: { month: string; /** What the reminder says, where no single charge shows it: the month's total, or what is left. */ total?: number; rest?: number };
  /** The same for a signer whose bill is addressed to another one: one sentence, as there are no lines to open (MGT-204-AC7). */
  signerNamed?: ReminderBill & { overdueDays: number };
};

/**
 * TEN-68-AC1: with one open month the page is as without the link. While a report waits, nothing says which of the bills it is
 * for, so no amount is asked for under one month's name.
 */
export function withNamedBill(detail: TenantBillDetail | undefined, bill: ReminderBill | undefined, today: string): TenantBillDetail | undefined {
  if (!detail || !bill || detail.month) return detail;
  if (!detail.rows.length) {
    if (detail.pendingMinor > 0 || bill.balanceMinor > detail.balanceMinor) return detail;
    return { ...detail, signerNamed: { ...bill, overdueDays: bill.dueOn ? Math.max(0, (Date.parse(today) - Date.parse(bill.dueOn)) / 86_400_000) : 0 } };
  }
  if (!detail.rows.some(row => row.month === bill.month)) return detail;
  const { month, balanceMinor, state } = bill, charges = detail.rows.filter(row => row.month === month && row.amountMinor !== 0);
  // Never more than is owed: nothing is left of this month, or another month's credit leaves less of the whole. Then no amount.
  const owed = balanceMinor > 0 && balanceMinor <= detail.balanceMinor;
  if (state === "partial") return { ...detail, named: { month, ...(owed && detail.pendingMinor === 0 && { rest: balanceMinor }) } };
  // The month's total, as the sum of the lines above it; a month with one line has said it already.
  const total = owed && state === "due" && charges.length > 1 && sumMinor(charges.map(row => row.amountMinor)) === balanceMinor;
  return { ...detail, named: { month, ...(total && { total: balanceMinor }) } };
}

/** TEN-52-AC6 / TEN-54-AC6. The original components survive even when a payment cleared a whole line. */
export function tenantBillDetail(bill: TenantHomeBill, facts: TenantHomeFacts, history: TenantPaymentHistory, leaseId: string): TenantBillDetail | undefined {
  if (facts.signerBill && bill.balanceMinor > 0) {
    return { ...facts.signerBill, balanceMinor: bill.balanceMinor, pendingMinor: facts.pendingMinor, totalMinor: bill.balanceMinor, ...(facts.othersReport && { othersReport: true as const }), rows: [] };
  }
  if (facts.leaseTotalOnly || !facts.nextDue || bill.balanceMinor <= 0 || history.state !== "ready" ||
      history.lease.id !== leaseId || history.bill.balanceMinor !== bill.balanceMinor || history.bill.currency !== bill.currency) return;
  const { month, dueOn } = facts.nextDue;
  const periods = history.monthlyDue;
  if (!periods.some(p => p.periodYm === month) || periods.some(p => p.currency !== bill.currency)) return;
  // One row per (month, kind), in first-seen order: prorated + full rent read as one 租金 (frame Q6-PAY-390).
  const rows: TenantBillDetail["rows"] = [];
  for (const p of periods) for (const { key, amountMinor, description } of p.components) {
    const text = key === "utility" && isEvenDaysText(description) ? description : undefined;
    const row = rows.find(r => r.month === p.periodYm && r.key === key && r.text === text);
    if (row) row.amountMinor = sumMinor([row.amountMinor, safeMinor(amountMinor)]);
    else rows.push({ month: p.periodYm, key, amountMinor: safeMinor(amountMinor), ...(text && { text }) });
  }
  // Review MEDIUM: only a rent-only bill keeps 「{month} 月租金」; any other kind (deposit alone, utility alone) is a 帳單.
  // Its sentence says only what is left once part of it is paid or reported, so then the due date and the total come from here.
  // Nothing to add while all of what is left is reported on time: a date to pay by could make them pay twice. Somebody who
  // didn't report reads that the month is reported first, then the date (MGT-204-AC7a).
  const told = facts.pendingMinor >= bill.balanceMinor ? !facts.overdue : bill.paidMinor === 0 && facts.pendingMinor === 0;
  // That sentence names one month. Several unpaid months need the total and each month, also when all of it is rent.
  const oneSentence = told && !facts.othersReport && (periods.length === 1 || facts.pendingMinor >= bill.balanceMinor);
  if (!rows.length || (oneSentence && isOnlyRent(rows.map(row => row.key)))) return;
  const totalMinor = sumMinor(rows.map(row => row.amountMinor));
  if (sumMinor(periods.map(p => safeMinor(p.paidMinor))) !== bill.paidMinor || totalMinor - bill.paidMinor !== bill.balanceMinor) return;
  // A month whose credits cancel its open bill has nothing left to be late with.
  const late = periods.length > 1 && facts.overdue ? (facts.lateMonths ?? [facts.overdue.month]).filter(ym => periods.some(p => p.periodYm === ym && safeMinor(p.dueMinor) > 0)) : [];
  // The lease balance can span months. Only attach a month to the lead when it covers the full balance.
  return {
    month: periods.length === 1 ? month : null, dueOn, overdueDays: facts.overdue?.days ?? 0, ...(facts.othersReport && { othersReport: true as const }),
    balanceMinor: bill.balanceMinor, pendingMinor: facts.pendingMinor, totalMinor, rows,
    ...(late.length && { lateMonths: late }),
    ...(facts.overdue && late.includes(facts.overdue.month) && { lateMonth: facts.overdue.month }),
    ...(late.length && facts.lateMinor && facts.lateMinor < bill.balanceMinor && facts.pendingMinor === 0 && { lateMinor: facts.lateMinor }),
  };
}

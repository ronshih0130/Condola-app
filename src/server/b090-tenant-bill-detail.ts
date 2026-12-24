import type { TenantHomeBill, TenantHomeFacts } from "./b090-tenant-home-rules";
import { isOnlyRent, type DueComponentKey } from "./tenant-monthly-due-rules";
import type { DepositRest } from "./mgt224-tenant-deposit";
import type { TenantPaymentHistory } from "./tenant-payment-history";
import { safeMinor, sumMinor } from "./tenant-payment-history-rules";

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
  rows: { month: string; key: DueComponentKey; amountMinor: number }[];
  /** Which of several unpaid months are past their due date and still owe something, credits counted; oldest first. */
  lateMonths?: string[];
  /** The month `overdueDays` counts from, with several unpaid months. */
  lateMonth?: string;
  /** MGT-224-AC2: the deposit on this bill is only the rest. */
  depositRest?: DepositRest;
};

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
  for (const p of periods) for (const { key, amountMinor } of p.components) {
    const row = rows.find(r => r.month === p.periodYm && r.key === key);
    if (row) row.amountMinor = sumMinor([row.amountMinor, safeMinor(amountMinor)]);
    else rows.push({ month: p.periodYm, key, amountMinor: safeMinor(amountMinor) });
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
  };
}

import type { TenantHomeBill, TenantHomeFacts } from "./b090-tenant-home-rules";
import type { DueComponentKey } from "./tenant-monthly-due-rules";
import type { TenantPaymentHistory } from "./tenant-payment-history";
import { safeMinor, sumMinor } from "./tenant-payment-history-rules";

export type TenantBillDetail = {
  month: string | null;
  dueOn: string;
  overdueDays: number;
  balanceMinor: number;
  pendingMinor: number;
  totalMinor: number;
  rows: { month: string; key: DueComponentKey; amountMinor: number }[];
};

/** TEN-52-AC6 / TEN-54-AC6. The original components survive even when a payment cleared a whole line. */
export function tenantBillDetail(bill: TenantHomeBill, facts: TenantHomeFacts, history: TenantPaymentHistory, leaseId: string): TenantBillDetail | undefined {
  if (facts.leaseTotalOnly || !facts.nextDue || bill.balanceMinor <= 0 || history.state !== "ready" ||
      history.lease.id !== leaseId || history.bill.balanceMinor !== bill.balanceMinor || history.bill.currency !== bill.currency) return;
  const { month, dueOn } = facts.nextDue;
  const periods = history.monthlyDue;
  if (!periods.some(p => p.periodYm === month) || periods.some(p => p.currency !== bill.currency)) return;
  const rows = periods.flatMap(p => p.components.map(({ key, amountMinor }) =>
    ({ month: p.periodYm, key, amountMinor: safeMinor(amountMinor) })));
  if (new Set(rows.map(row => row.key)).size < 2) return;
  const totalMinor = sumMinor(rows.map(row => row.amountMinor));
  if (sumMinor(periods.map(p => safeMinor(p.paidMinor))) !== bill.paidMinor || totalMinor - bill.paidMinor !== bill.balanceMinor) return;
  // The lease balance can span months. Only attach a month to the lead when it covers the full balance.
  return {
    month: periods.length === 1 ? month : null, dueOn, overdueDays: facts.overdue?.days ?? 0,
    balanceMinor: bill.balanceMinor, pendingMinor: facts.pendingMinor, totalMinor, rows,
  };
}

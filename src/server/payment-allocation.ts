import { FlowError } from "./errors";

export type AllocationInvoice = { id: string; balance_minor: string; period_start?: string | null };
export type PaymentAllocation = {
  invoiceId: string;
  periodStart: string | null;
  amountMinor: string;
  remainingMinor: string;
  status: "paid" | "partially_paid";
};

/** Which bills a payment pays, and in what order. The confirmation itself (lockAllocationInvoices, domain.ts), its panel
 * (MGT-195-AC1) and the readers that plan the same payment all use this one text. */
export const ALLOCATION_BILLS_SQL = "status IN ('open','partially_paid') AND balance_minor>0 ORDER BY due_date,period_start,created_at,id";

/** OWN-38-AC3: inputs are already ordered by due_date, period_start, created_at, id.
 * Exact minor-unit arithmetic; the same plan is used for preview and writes. */
export function planPaymentAllocation(amountMinor: string, invoices: readonly AllocationInvoice[]): PaymentAllocation[] {
  let left = BigInt(amountMinor);
  if (left <= BigInt(0) || !invoices.length) throw new FlowError("errors.noInvoice");
  const plan: PaymentAllocation[] = [];
  for (const invoice of invoices) {
    if (!left) break;
    const balance = BigInt(invoice.balance_minor);
    if (balance <= BigInt(0)) continue;
    const take = left < balance ? left : balance;
    const remaining = balance - take;
    plan.push({ invoiceId: invoice.id, periodStart: invoice.period_start ?? null, amountMinor: take.toString(),
      remainingMinor: remaining.toString(), status: remaining === BigInt(0) ? "paid" : "partially_paid" });
    left -= take;
  }
  if (!plan.length) throw new FlowError("errors.noInvoice");
  if (left) throw new FlowError("errors.amountTooHigh");
  return plan;
}

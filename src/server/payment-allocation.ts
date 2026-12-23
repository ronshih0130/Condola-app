import { FlowError } from "./errors";

export type AllocationInvoice = { id: string; balance_minor: string; period_start?: string | null };
export type PaymentAllocation = {
  invoiceId: string;
  periodStart: string | null;
  amountMinor: string;
  remainingMinor: string;
  status: "paid" | "partially_paid";
};

/** The bills a payment goes to, in the order it pays them. The writer and the 確認已繳款 panel (MGT-195-AC1) both read this. */
export const ALLOCATION_INVOICES = "status IN ('open','partially_paid') AND balance_minor>0 ORDER BY due_date,period_start,created_at,id";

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

import { createHash } from "node:crypto";
import type { Client } from "pg";
import { loadBillHistories, openBillLines } from "./bill-placement";
import { tenantBillLines } from "./money";
import { planPaymentAllocation, type AllocationInvoice } from "./payment-allocation";

export type ConfirmPlanItem = { chargeType: string; description: string; amountMinor: number };
export type ConfirmPlanBill = { invoiceId: string; month: string | null; amountMinor: string; items: ConfirmPlanItem[] };
/** dueMinor: what these bills still ask for, before this payment. */
export type ConfirmPlan = { version: string; bills: ConfirmPlanBill[]; dueMinor: string };

const safe = (minor: string) => {
  const value = Number(minor);
  if (!Number.isSafeInteger(value)) throw new RangeError("Unsafe bill amount");
  return value;
};

/**
 * MGT-195-AC1: which bills a reported payment pays, for the 確認已繳款 panel and for the check when it is saved. The bills
 * and their amounts are planPaymentAllocation's, the plan the payment itself writes; `invoices` is that writer's list in
 * that writer's order (ALLOCATION_BILLS_SQL). 包含 is what is left of each line, so it adds up to what the bill still asks for.
 * The version covers what the panel shows. Null: this amount can't be shared out over the bills.
 */
export async function confirmPlanOn(client: Client, orgId: string, payment: { id: string; amount_minor: string }, invoices: readonly (AllocationInvoice & { has_sent_deduction?: boolean })[]): Promise<ConfirmPlan | null> {
  let plan: ReturnType<typeof planPaymentAllocation>;
  try { plan = planPaymentAllocation(payment.amount_minor, invoices); } catch { return null; }
  const lines = (await client.query<{ invoice: string; charge_type: string; description: string | null; amount: string }>(
    `SELECT invoice_id::text AS invoice, charge_type::text, description, amount_minor::text AS amount FROM invoice_lines
      WHERE org_id=$1 AND invoice_id=ANY($2::uuid[]) ORDER BY invoice_id,line_no`, [orgId, plan.map(part => part.invoiceId)])).rows;
  const selected = new Set(plan.map(p => p.invoiceId));
  const histories = await loadBillHistories(client, orgId, invoices.filter(i => selected.has(i.id)));
  let due = BigInt(0);
  const bills = plan.map(part => {
    const balance = BigInt(part.amountMinor) + BigInt(part.remainingMinor);
    due += balance;
    const own = lines.filter(line => line.invoice === part.invoiceId)
      .map(line => ({ charge_type: line.charge_type, description: line.description ?? "", amount_minor: safe(line.amount) }));
    const paid = Math.max(0, own.reduce((sum, line) => sum + line.amount_minor, 0) - safe(balance.toString()));
    const history = histories.get(part.invoiceId);
    const open = history ? openBillLines(own, history) : tenantBillLines(own, paid);
    if (history && open.reduce((sum, l) => sum + BigInt(l.amountMinor), BigInt(0)) !== balance) {
      throw new Error("Settlement history does not reconcile with the bill balance");
    }
    return { invoiceId: part.invoiceId, month: part.periodStart?.slice(0, 7) ?? null, amountMinor: part.amountMinor,
      items: open.map(({ chargeType, description, amountMinor }) => ({ chargeType, description, amountMinor })) };
  });
  const version = createHash("sha256").update(JSON.stringify([payment.id, payment.amount_minor, bills, due.toString()])).digest("hex");
  return { version, bills, dueMinor: due.toString() };
}

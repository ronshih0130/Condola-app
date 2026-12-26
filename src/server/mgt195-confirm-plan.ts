import { createHash } from "node:crypto";
import type { Client } from "pg";
import { tenantBillLines, type ChargeLine } from "./money";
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

type Receipt = { amount: string; settled: string };

// MGT-236-AC4/AC6. For a single deduction, each receipt skips the portion
// reserved at confirmation. Only the cash it places stays used at the next
// receipt. Finally remove the current deduction from what is still open.
function afterSettlement(lines: ChargeLine[], history: Receipt[], settled: string) {
  // tenantBillLines nets electricity credits and lists rent, electricity,
  // then the rest on these bills (a deposit charge makes a bill ineligible).
  const open = tenantBillLines(lines, 0);
  function fill(left: number, skip: number) {
    for (const line of open) {
      if (left === 0) break;
      if (line.amountMinor <= 0) continue;
      const reserved = Math.min(skip, line.amountMinor);
      const take = Math.min(left, line.amountMinor - reserved);
      line.amountMinor -= take;
      left -= take;
      skip -= reserved;
    }
  }
  for (const receipt of history) fill(safe(receipt.amount), safe(receipt.settled));
  fill(safe(settled), 0);
  return open.filter(line => line.amountMinor !== 0);
}

/**
 * MGT-195-AC1: which bills a reported payment pays, for the 確認已繳款 panel and for the check when it is saved. The bills
 * and their amounts are planPaymentAllocation's, the plan the payment itself writes; `invoices` is that writer's list in
 * that writer's order (ALLOCATION_BILLS_SQL). 包含 is what is left of each line, so it adds up to what the bill still asks for.
 * The version covers what the panel shows. Null: this amount can't be shared out over the bills.
 */
export async function confirmPlanOn(client: Client, orgId: string, payment: { id: string; amount_minor: string }, invoices: readonly AllocationInvoice[]): Promise<ConfirmPlan | null> {
  let plan: ReturnType<typeof planPaymentAllocation>;
  try { plan = planPaymentAllocation(payment.amount_minor, invoices); } catch { return null; }
  // The NULL cutoff detects even a withdrawn deduction. Use the current
  // invoice column for its value, and confirmed_at for each earlier receipt.
  const lines = (await client.query<{ invoice: string; charge_type: string; description: string | null; amount: string;
    settled: string | null; history: Receipt[] | null }>(
    `WITH held AS MATERIALIZED (
       SELECT i.id, i.deposit_settled_minor::text AS settled,
         coalesce((SELECT jsonb_agg(jsonb_build_object('amount', a.amount_minor::text,
           'settled', app.deposit_settled_before(i.org_id,i.id,p.confirmed_at)::text) ORDER BY p.confirmed_at,p.id,a.id)
           FROM payment_allocations a JOIN payments p ON p.org_id=a.org_id AND p.id=a.payment_id
           WHERE a.org_id=i.org_id AND a.invoice_id=i.id AND p.lease_id=i.lease_id AND p.currency=i.currency
             AND p.status='confirmed' AND NOT p.is_deposit), '[]'::jsonb) AS history
       FROM invoices i WHERE i.org_id=$1 AND i.id=ANY($2::uuid[])
         AND app.deposit_settled_before(i.org_id,i.id,NULL)>0
     )
     SELECT l.invoice_id::text AS invoice, l.charge_type::text, l.description, l.amount_minor::text AS amount, h.settled, h.history
     FROM invoice_lines l LEFT JOIN held h ON h.id=l.invoice_id
     WHERE l.org_id=$1 AND l.invoice_id=ANY($2::uuid[]) ORDER BY l.invoice_id,l.line_no`, [orgId, plan.map(part => part.invoiceId)])).rows;
  let due = BigInt(0);
  const bills = plan.map(part => {
    const balance = BigInt(part.amountMinor) + BigInt(part.remainingMinor);
    due += balance;
    const rows = lines.filter(line => line.invoice === part.invoiceId);
    const own = rows.map(line => ({ charge_type: line.charge_type, description: line.description ?? "", amount_minor: safe(line.amount) }));
    const held = rows[0];
    const paid = Math.max(0, own.reduce((sum, line) => sum + line.amount_minor, 0) - safe(balance.toString()));
    const open = held?.history && held.settled !== null
      ? afterSettlement(own, held.history, held.settled)
      : tenantBillLines(own, paid);
    if (held?.history && open.reduce((sum, line) => sum + BigInt(line.amountMinor), BigInt(0)) !== balance) {
      throw new Error("Settlement history does not reconcile with the bill balance");
    }
    return { invoiceId: part.invoiceId, month: part.periodStart?.slice(0, 7) ?? null, amountMinor: part.amountMinor,
      items: open.map(({ chargeType, description, amountMinor }) => ({ chargeType, description, amountMinor })) };
  });
  const version = createHash("sha256").update(JSON.stringify([payment.id, payment.amount_minor, bills, due.toString()])).digest("hex");
  return { version, bills, dueMinor: due.toString() };
}

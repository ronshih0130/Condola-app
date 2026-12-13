import { createHash } from "node:crypto";
import type { Client } from "pg";
import { stableStringify } from "@/idempotency";
import { many, maybe, one } from "./db";
import { FlowError } from "./errors";
import { STATEMENT_EXPENSE_SQL } from "./expenses";
import { monthBounds } from "./money";
import { attributePaymentBig, managementFeeBig, computeOwnerNet } from "./owner-net-ledger-rules";
import { selectStatementAccountingFacts, type PreviousStatementClosing } from "./statement-opening";

type Property = { property_id: string; ownership_id: string; effective_from: string; effective_to: string | null; currency: string; name: string; owner_version: string; property_version: string };
type Payment = { id: string; property_id: string; property_name: string; version: string; status: string; paid_on: string; amount_minor: string; is_deposit: boolean };
type Allocation = { id: string; version: string; amount_minor: string; invoice_id: string; invoice_version: string; invoice_status: string };
type Charge = { id: string; version: string; charge_type: string; amount_minor: string; description: string; service_period: string | null; quantity: string; unit_amount_minor: string };
type Expense = { id: string; version: string; amount_minor: string; description: string | null; category: string; property_id: string; status: string; incurred_on: string; ticket_id: string | null };
type Rule = { id: string; agreement_id: string; agreement_version: string; version: string; kind: string; hybrid_mode: string | null; percent_bp: number | null; fixed_amount_minor: string | null; minimum_minor: string | null; name: string };
export type StatementCalculation = {
  orgId: string; ownerContactId: string; start: string; end: string; currency: string;
  properties: Property[]; payments: Array<Payment & { collector: "company" | "owner_direct"; allocations: Array<Allocation & { lines: Charge[]; attributed: { rent: bigint; utility: bigint; deposit: bigint; other: bigint }; residual: bigint }>; unallocated: bigint }>;
  expenses: Expense[]; rule: Rule | null; previous: PreviousStatementClosing | null;
  propertyAmounts: Array<{ propertyId: string; name: string; rent: bigint; directRent: bigint; utility: bigint; other: bigint }>;
  rent: bigint; directRent: bigint; other: bigint; fee: bigint; expenseTotal: bigint; payouts: bigint; opening: string; closing: string; fingerprint: string;
};

/** Read source rows and calculate exactly the amounts used to issue a statement. */
export async function calculateStatement(client: Client, orgId: string, ownerContactId: string, month: string): Promise<StatementCalculation> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new FlowError("errors.required");
  const bounds = monthBounds(month);
  const properties = await many<Property>(client, `SELECT po.property_id::text,po.id::text AS ownership_id,po.effective_from::text,po.effective_to::text,p.currency,p.name,po.xmin::text AS owner_version,p.xmin::text AS property_version FROM property_owners po JOIN properties p ON p.id=po.property_id WHERE po.org_id=$1 AND po.owner_contact_id=$2 AND (po.effective_to IS NULL OR po.effective_to >= $3::date) ORDER BY po.property_id,po.effective_from,po.id`, [orgId,ownerContactId,bounds.start]);
  if (!properties.length) throw new FlowError("errors.notFound");
  const currencies = [...new Set(properties.map((p) => p.currency))];
  if (currencies.length !== 1) throw new FlowError("errors.currency");
  const currency = currencies[0], propertyIds = properties.map((p) => p.property_id);
  const selected = await many<Payment>(client, `SELECT p.id::text,l.property_id::text,pr.name AS property_name,p.xmin::text AS version,p.status::text,p.paid_on::text,p.amount_minor::text,p.is_deposit FROM payments p JOIN leases l ON l.id=p.lease_id JOIN properties pr ON pr.id=l.property_id WHERE p.org_id=$1 AND p.status='confirmed' AND p.currency=$2 AND p.paid_on BETWEEN $3 AND $4 AND l.property_id=ANY($5::uuid[]) ORDER BY p.id`, [orgId,currency,bounds.start,bounds.end,propertyIds]);
  const { previous, collectors } = await selectStatementAccountingFacts(client,orgId,ownerContactId,currency,bounds.start,selected.map(p=>p.id));
  const zero = BigInt(0);
  const buckets = new Map(properties.map((p) => [p.property_id,{ propertyId:p.property_id,name:p.name,rent:zero,directRent:zero,utility:zero,other:zero }]));
  const payments: StatementCalculation["payments"] = [];
  for (const payment of selected) {
    const selectedAllocations = await many<Allocation>(client, `SELECT a.id::text,a.xmin::text AS version,a.amount_minor::text,a.invoice_id::text,i.xmin::text AS invoice_version,i.status::text AS invoice_status FROM payment_allocations a JOIN invoices i ON i.id=a.invoice_id WHERE a.payment_id=$1 ORDER BY a.id`, [payment.id]);
    const allocations: StatementCalculation["payments"][number]["allocations"] = [];
    for (const allocation of selectedAllocations) {
      const lines = await many<Charge>(client, `SELECT id::text,xmin::text AS version,charge_type::text,amount_minor::text,description,service_period::text,quantity::text,unit_amount_minor::text FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no,id`, [allocation.invoice_id]);
      const allocated = BigInt(allocation.amount_minor);
      // A deposit-marked payment never funds rent (even against a rent line).
      // Keep its allocation visible as deposit provenance, not other income.
      const attributed = payment.is_deposit
        ? { rent:zero,utility:zero,deposit:allocated,other:zero }
        : attributePaymentBig(lines.map(l=>({charge_type:l.charge_type,amount_minor:BigInt(l.amount_minor),description:l.description})),allocated);
      const bucket = buckets.get(payment.property_id)!;
      // CALC-1b / MGT-60-AC2/AC3: the owner already holds the whole receipt.
      // Keep attributed rent for information only; no owner-direct allocation is company income.
      if (collectors[payment.id] === "owner_direct") {
        bucket.directRent += attributed.rent;
      } else {
        bucket.rent += attributed.rent;
        bucket.utility += attributed.utility;
        bucket.other += attributed.other;
      }
      const residual = allocated - attributed.rent - attributed.utility - attributed.deposit - attributed.other;
      allocations.push({ ...allocation, lines, attributed, residual });
    }
    payments.push({ ...payment, collector:collectors[payment.id], allocations, unallocated: BigInt(payment.amount_minor) - allocations.reduce((sum, allocation) => sum + BigInt(allocation.amount_minor), zero) });
  }
  const propertyAmounts = [...buckets.values()];
  const rent = propertyAmounts.reduce((s,p) => s+p.rent,zero), directRent = propertyAmounts.reduce((s,p)=>s+p.directRent,zero), other = propertyAmounts.reduce((s,p) => s+p.utility+p.other,zero);
  const expenses = await many<Expense>(client, `SELECT id::text,xmin::text AS version,amount_minor::text,description,category,property_id::text,status::text,incurred_on::text,ticket_id::text FROM expenses WHERE org_id=$1 AND property_id=ANY($2::uuid[]) AND ${STATEMENT_EXPENSE_SQL} AND incurred_on BETWEEN $3 AND $4 AND currency=$5 ORDER BY id`, [orgId,propertyIds,bounds.start,bounds.end,currency]);
  const expenseTotal = expenses.reduce((s,e) => s+BigInt(e.amount_minor),zero);
  const rule = await maybe<Rule>(client, `SELECT fr.id::text,ma.id::text AS agreement_id,ma.xmin::text AS agreement_version,fr.xmin::text AS version,fr.kind::text,fr.hybrid_mode::text,fr.percent_bp,fr.fixed_amount_minor::text,fr.minimum_minor::text,fr.name FROM management_agreements ma JOIN fee_rules fr ON fr.id=ma.fee_rule_id WHERE ma.org_id=$1 AND ma.owner_contact_id=$2 AND (ma.property_id IS NULL OR ma.property_id=ANY($3::uuid[])) AND ma.effective_from <= $4 AND (ma.effective_to IS NULL OR ma.effective_to > $4) ORDER BY ma.property_id NULLS LAST LIMIT 1`, [orgId,ownerContactId,propertyIds,bounds.end]);
  // Preserve B014's existing registered-rent fee basis and minor-unit rounding.
  // CALC-S2 is separate; direct rent is not cash held by the management company.
  const fee = rule ? managementFeeBig(rule,rent+directRent) : zero;
  const payoutTotal = await one<{ amount: string }>(
    client,
    `SELECT coalesce(sum(e.amount_minor),0)::text AS amount
       FROM public.ledger_transactions t
       JOIN public.ledger_entries e ON e.org_id=t.org_id AND e.transaction_id=t.id
      WHERE t.org_id=$1 AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')
        AND t.currency=$3 AND e.currency=t.currency AND e.account='owner_payable' AND e.contact_id=$2
        AND t.effective_date BETWEEN $4::date AND $5::date`,
    [orgId,ownerContactId,currency,bounds.start,bounds.end],
  );
  const payouts = BigInt(payoutTotal.amount);
  // Keep the carried balance and resulting closing exact and JSON-serializable.
  const opening = previous?.closing_balance_minor ?? "0";
  const closing = computeOwnerNet({opening:BigInt(opening),companyRent:rent,directRent,otherIncome:other,managementFee:fee,expenses:expenseTotal,payouts,prepayDraws:zero}).closing.toString();
  const data = { orgId, ownerContactId, start:bounds.start,end:bounds.end,currency,properties,payments,expenses,rule,previous,propertyAmounts,rent,directRent,other,fee,expenseTotal,payouts,opening,closing };
  // Canonical decimal strings for JSON/fingerprint only, never floating point.
  const serializable = JSON.parse(JSON.stringify(data,(_,v)=>typeof v==="bigint" ? v.toString() : v));
  return { ...data, fingerprint:createHash("sha256").update(stableStringify(serializable)).digest("hex") };
}

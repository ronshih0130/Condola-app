import type { Client } from "pg";
import { FlowError } from "./errors";
import { buildSnapshot, reconcileSnapshot } from "./owner-net-ledger-rules";
import type { StatementCalculation } from "./statement-calculation";
import { appendStatementOffsets } from "./statement-offset-history";

type Line = {
  line_type: "rent" | "other_income" | "management_fee" | "expense";
  description: string;
  amount: string;
  property_id: string | null;
  expense_id?: string;
  receipt_file_id?: string | null;
};

export function statementMoneyInputs(calc: Pick<StatementCalculation, "start" | "end" | "properties" | "payments" | "expenses">) {
  // MGT-182-AC9. The private detail is append-only. Preserve source values
  // even for unapplied expenses and payments without any allocation. The
  // public snapshot, preview fingerprint and all amounts stay unchanged.
  // The legacy calculator can also read future properties. Do not let
  // pre-ownership money block a close or make a new version look stale.
  const held = new Set(calc.properties.filter(p => p.effective_from <= calc.end
    && (!p.effective_to || p.effective_to > calc.start)).map(p => p.property_id));
  return {
    payments: Object.fromEntries(calc.payments.filter(p => held.has(p.property_id)).map(p => [p.id,
      [p.property_id, p.paid_on, p.amount_minor, p.is_deposit, p.collector]])),
    expenses: Object.fromEntries(calc.expenses.filter(e => held.has(e.property_id)).map(e => [e.id,
      [e.property_id, e.incurred_on, e.amount_minor, e.status, e.category, e.description,
        e.receipt_file_id, e.ticket_id, e.utility_run_id]])),
  };
}

// MGT-27 / MGT-60. The compatibility rows and immutable detail come from
// the same calculation. Amounts stay decimal strings across the JSON boundary.
export function buildStatementDetail(statementId: string, calc: StatementCalculation) {
  const snapshot = buildSnapshot(calc.netInput, {
    currency: calc.currency, periodStart: calc.start, periodEnd: calc.end,
    statementId, calculationFingerprint: calc.fingerprint, calculationPolicy: calc.calculationPolicy,
  });
  const lines: Line[] = [];
  for (const b of calc.propertyAmounts) {
    if (b.rent) lines.push({ line_type: "rent", property_id: b.propertyId, description: b.name, amount: String(b.rent) });
    if (b.utility) lines.push({ line_type: "other_income", property_id: b.propertyId, description: "電費", amount: String(b.utility) });
    if (b.other) lines.push({ line_type: "other_income", property_id: b.propertyId, description: b.name, amount: String(b.other) });
  }
  if (calc.fee) lines.push({ line_type: "management_fee", property_id: null, description: calc.rule?.name ?? "fee", amount: String(calc.fee) });
  for (const e of calc.expenses) {
    lines.push({ line_type: "expense", description: e.description?.trim() || e.category, amount: String(e.applied),
      property_id: e.property_id, expense_id: e.id, receipt_file_id: e.receipt_file_id });
  }
  const receipts = calc.payments.flatMap(p => p.allocations.map(a => ({
    payment_id: p.id, property_id: p.property_id, allocation_id: a.id, invoice_id: a.invoice_id,
    paid_on: p.paid_on, allocated: a.amount_minor, collector: p.collector, rent: String(a.attributed.rent), utility: String(a.attributed.utility),
    other: String(a.attributed.other), deposit: String(a.attributed.deposit),
  })));
  const deposits = calc.payments.filter(p => p.is_deposit).map(p => ({
    payment_id: p.id, property_id: p.property_id, amount: p.amount_minor,
  }));
  // Match preview: only the allocated deposit component is displayed.
  // Retain unallocated deposit payments privately without counting them twice.
  const deposit = receipts.reduce((n, r) => n + BigInt(r.deposit), BigInt(0));
  const sum = (type: Line["line_type"]) => lines.reduce((n, l) => l.line_type === type ? n + BigInt(l.amount) : n, BigInt(0));
  const company = receipts.filter(r => r.collector === "company");
  if (!reconcileSnapshot(snapshot) || snapshot.closing_minor !== calc.closing ||
      snapshot.opening_minor !== (calc.previous?.closing_balance_minor ?? "0") ||
      sum("rent") !== calc.netInput.companyRent || sum("other_income") !== calc.netInput.otherIncome ||
      sum("management_fee") !== calc.netInput.managementFee || sum("expense") !== calc.netInput.expenses ||
      company.reduce((n, r) => n + BigInt(r.rent), BigInt(0)) !== calc.netInput.companyRent ||
      company.reduce((n, r) => n + BigInt(r.utility) + BigInt(r.other), BigInt(0)) !== calc.netInput.otherIncome ||
      receipts.reduce((n, r) => r.collector === "owner_direct" ? n + BigInt(r.rent) : n, BigInt(0)) !== calc.netInput.directRent ||
      calc.transfers.reduce((n, t) => n + BigInt(t.amount), BigInt(0)) !== calc.netInput.payouts) {
    throw new FlowError("errors.statementPreviewChanged");
  }
  return {
    money_inputs: statementMoneyInputs(calc), snapshot, lines, receipts, deposits, deposit: String(deposit), transfers: calc.transfers,
    previous: calc.previous, fee_rule: calc.rule, owner_contact_id: calc.ownerContactId,
    properties: [...new Set([...calc.propertyAmounts.map(p => p.propertyId),
      ...calc.transfers.flatMap(t => t.property_id ? [t.property_id] : [])])],
  };
}

export async function appendStatementDetail(client: Client, id: string, version: string | null,
  calc: StatementCalculation, detail: ReturnType<typeof buildStatementDetail>) {
  if (version === null) {
    await client.query(`INSERT INTO public.owner_statement_lines
      (org_id, statement_id, property_id, line_type, description, amount_minor, expense_id)
      SELECT $1, $2, property_id, line_type, description, amount, expense_id
      FROM jsonb_to_recordset($3::jsonb) AS l(property_id uuid,line_type text,description text,amount bigint,expense_id uuid)`,
    [calc.orgId, id, JSON.stringify(detail.lines)]);
  }
  await appendStatementOffsets(client, id, version, calc, JSON.stringify(detail));
}

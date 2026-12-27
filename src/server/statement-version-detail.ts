import type { Client } from "pg";
import { FlowError } from "./errors";
import { buildSnapshot, reconcileSnapshot } from "./owner-net-ledger-rules";
import type { StatementCalculation } from "./statement-calculation";
import { hasFeeParts, statementLines } from "./statement-groups";
import { appendStatementOffsets } from "./statement-offset-history";

// MGT-27 / MGT-60. The compatibility rows and immutable detail come from
// the same calculation. Amounts stay decimal strings across the JSON boundary.
export function buildStatementDetail(statementId: string, calc: StatementCalculation) {
  const snapshot = buildSnapshot(calc.netInput, {
    currency: calc.currency, periodStart: calc.start, periodEnd: calc.end,
    statementId, calculationFingerprint: calc.fingerprint, calculationPolicy: calc.calculationPolicy,
  });
  const lines = statementLines(calc);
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
  const sum = (type: (typeof lines)[number]["line_type"]) => lines.reduce((n, l) => l.line_type === type ? n + BigInt(l.amount) : n, BigInt(0));
  const company = receipts.filter(r => r.collector === "company");
  // MGT-236: beside the payments, what the move-out settlements add.
  const settled = (counts: (row: NonNullable<StatementCalculation["settled"]>[number]) => boolean) =>
    (calc.settled ?? []).reduce((n, row) => counts(row) ? n + BigInt(row.amount_minor) : n, BigInt(0));
  if (!reconcileSnapshot(snapshot) || snapshot.closing_minor !== calc.closing ||
      snapshot.opening_minor !== (calc.previous?.closing_balance_minor ?? "0") ||
      sum("rent") !== calc.netInput.companyRent || sum("other_income") !== calc.netInput.otherIncome ||
      sum("management_fee") !== calc.netInput.managementFee || sum("expense") !== calc.netInput.expenses ||
      company.reduce((n, r) => n + BigInt(r.rent), settled(row => row.kind === "rent" && row.collector === "company")) !== calc.netInput.companyRent ||
      company.reduce((n, r) => n + BigInt(r.utility) + BigInt(r.other), settled(row => row.kind !== "rent" && row.collector === "company")) !== calc.netInput.otherIncome ||
      receipts.reduce((n, r) => r.collector === "owner_direct" ? n + BigInt(r.rent) : n, settled(row => row.kind === "rent" && row.collector === "owner")) !== calc.netInput.directRent ||
      calc.transfers.reduce((n, t) => n + BigInt(t.amount), BigInt(0)) !== calc.netInput.payouts) {
    throw new FlowError("errors.statementPreviewChanged");
  }
  return {
    snapshot, lines, receipts, deposits, deposit: String(deposit), transfers: calc.transfers,
    ...(calc.settled?.length ? { settled: calc.settled } : {}), ...(calc.settledOpen?.length ? { settledOpen: calc.settledOpen } : {}),
    ...(calc.settledTaken ? { settledTaken: calc.settledTaken } : {}), ...(calc.feeReturned ? { feeReturned: calc.feeReturned } : {}),
    previous: calc.previous, owner_contact_id: calc.ownerContactId,
    // MGT-243: this report names both parts of its fee. One issued before that keeps the name it was issued with.
    ...(hasFeeParts(calc.rule) && { feeParts: true }),
    fee_rule: calc.rule ?? (calc.noRuleRounding === undefined ? null : { name: null, rounding: calc.noRuleRounding }),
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

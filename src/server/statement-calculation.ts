import { createHash } from "node:crypto";
import type { Client } from "pg";
import { stableStringify } from "@/idempotency";
import { many, maybe, one } from "./db";
import { FlowError } from "./errors";
import { SPLIT_COST_SQL, STATEMENT_EXPENSE_SQL, STATEMENT_EXPENSE_STATUS_SQL } from "./expenses";
import { feeRuleInForceSql } from "./owner-fee-rules";
import { monthBounds } from "./money";
import { latePaymentOwnerSql, paymentTurnDaySql } from "./payment-report-month";
import { attributePaymentBig, paidPerLineBig, managementFeeBig, computeOwnerNet, type OwnerNetInput } from "./owner-net-ledger-rules";
import { allocateReport, CALC_S3_POLICY, type AdvanceOffset, type Offset } from "./statement-offsets";
import { countSettled, feeReturned, type SettledOpen, type SettledRow } from "./statement-settled";
import { selectStatementAccountingFacts, type BillReceipt, type CorrectionFact, type PreviousStatementClosing } from "./statement-opening";

type Property = { property_id: string; ownership_id: string; effective_from: string; effective_to: string | null; currency: string; name: string; owner_version: string; property_version: string };
type Payment = { id: string; property_id: string; property_name: string; version: string; status: string; paid_on: string; amount_minor: string; is_deposit: boolean };
type Allocation = {
  id: string; version: string; payment_id: string; paid_on: string; confirmed_at: string | null;
  amount_minor: string; invoice_id: string; invoice_version: string; invoice_status: string;
  prior_minor: string; history_hash: string | null; lines: Charge[];
  /** Cash on each line when corrections leave gaps in the bill. */
  paidByLine?: bigint[];
};
type Charge = { id: string; version: string; charge_type: string; amount_minor: string; description: string; service_period: string | null; quantity: string; unit_amount_minor: string };
type Expense = { receipt_file_id: string | null; id: string; version: string; amount_minor: string; description: string | null; category: string; property_id: string; status: string; incurred_on: string; ticket_id: string | null; utility_run_id: string | null; correction_id?: string;
  /** MGT-218-AC3: of a cost that is split, only the owner's part. Absent for every other cost. */ ownerPart?: true };
export type FeeTerms = { kind: string; hybrid_mode: string | null; percent_bp: number | null; fixed_amount_minor: string | null; minimum_minor: string | null; name: string };
/** Without ids: the terms an issued report stored. */
type Rule = FeeTerms & { id?: string; agreement_id?: string; agreement_version?: string; version?: string };
const sameTerms = (a: FeeTerms, b: FeeTerms) =>
  (["kind", "hybrid_mode", "percent_bp", "fixed_amount_minor", "minimum_minor", "name"] as const).every(key => (a[key] ?? null) === (b[key] ?? null));
export type StatementCalculation = {
  orgId: string; ownerContactId: string; start: string; end: string; currency: string;
  properties: Property[]; payments: Array<Payment & { collector: "company" | "owner_direct"; allocations: Array<Allocation & { attributed: { rent: bigint; utility: bigint; deposit: bigint; other: bigint }; residual: bigint }>; unallocated: bigint }>;
  calculationPolicy: typeof CALC_S3_POLICY; feeOffset: Offset; grossExpenses: bigint; netInput: OwnerNetInput;
  expenses: Array<Expense & AdvanceOffset>;
  /** MGT-198-AC8: wrong expenses of earlier reports, put right here. Part of `expenseTotal`. Absent when there are none. */
  corrections?: Array<CorrectionFact & Offset>;
  /** MGT-236: what move-out settlements add, part of the amounts below, and the rent a later report still takes back. Absent when there is none. */
  settled?: SettledRow[]; settledOpen?: SettledOpen[];
  /** AC15: homes where all of a correction is taken back here, and the part of the fee that comes back at other terms. Only when there is one. */ settledTaken?: string[]; feeReturned?: string; rule: Rule | null; previous: PreviousStatementClosing | null;
  propertyAmounts: Array<{ propertyId: string; name: string; rent: bigint; directRent: bigint; utility: bigint; other: bigint }>;
  transfers: Array<{ transaction_id: string; source_id: string | null; reverses_transaction_id: string | null; kind: string; property_id: string | null; amount: string }>;
  rent: bigint; directRent: bigint; companyUtility: bigint; companyOther: bigint; other: bigint;
  fee: bigint; expenseTotal: bigint; payouts: bigint; opening: string; closing: string; fingerprint: string;
};

// B-014 / MGT-25. Restrict invoices first, then run the income report's
// chronology across all confirmed collectors. Joining lines before the
// window would count each allocation once per line. Current-month inputs
// enter the fingerprint as selected rows. Hash older inputs once per invoice
// so even an equal-total change of order invalidates a preview.
// MGT-200: a late payment comes after everything an issued report has counted, whatever its real date.
async function statementAllocations(client: Client, orgId: string, paymentIds: string[], currency: string, start: string, turns?: Record<string, string>) {
  const byPayment = new Map<string, Allocation[]>();
  if (!paymentIds.length) return byPayment;
  const rows = await many<Allocation>(client, `
    WITH selected_allocations AS (
      SELECT a.id, a.invoice_id FROM payment_allocations a
      WHERE a.org_id = $1 AND a.payment_id = ANY($2::uuid[])
    ), inputs AS (
      SELECT a.org_id, a.id AS allocation_id, a.xmin::text AS version, a.amount_minor,
             a.invoice_id, i.xmin::text AS invoice_version, i.status::text AS invoice_status,
             a.payment_id, p.paid_on, ${turns ? `coalesce(($5::jsonb->>p.id::text)::date, ${paymentTurnDaySql("p")})` : paymentTurnDaySql("p")} AS month_day, p.confirmed_at, p.is_deposit, p.xmin::text AS payment_version
      FROM payment_allocations a
      JOIN invoices i ON i.org_id = $1 AND i.id = a.invoice_id
      JOIN payments p ON p.org_id = $1 AND p.id = a.payment_id AND p.status = 'confirmed'
                     AND p.lease_id = i.lease_id AND p.currency = i.currency
      WHERE a.org_id = $1 AND p.currency = $3
        AND a.invoice_id IN (SELECT invoice_id FROM selected_allocations)
    ), ranges AS (
      SELECT inputs.*, coalesce(sum(amount_minor) FILTER (WHERE NOT is_deposit) OVER (
        PARTITION BY invoice_id
        ORDER BY month_day, paid_on, confirmed_at ASC NULLS LAST, payment_id, allocation_id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ), 0)::text AS prior_minor
      FROM inputs
    ), selected_ranges AS (
      SELECT * FROM ranges WHERE allocation_id IN (SELECT id FROM selected_allocations)
    ), history AS (
      SELECT org_id, invoice_id, encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
        paid_on, extract(epoch FROM confirmed_at), payment_id, allocation_id,
        amount_minor, is_deposit, payment_version, version
      ) ORDER BY allocation_id)::text, 'UTF8')), 'hex') AS history_hash
      FROM inputs WHERE month_day < $4::date GROUP BY org_id, invoice_id
    )
    SELECT r.allocation_id AS id, r.version, r.payment_id, r.paid_on::text,
           (r.confirmed_at AT TIME ZONE 'UTC')::text AS confirmed_at,
           r.amount_minor::text, r.invoice_id, r.invoice_version, r.invoice_status,
           -- MGT-236-AC6: the cumulative amount still binds the preview. Where corrections
           -- leave gaps, placeBillCash determines the lines from the individual shares.
           (r.prior_minor::bigint + app.deposit_settled_before($1::uuid, r.invoice_id, r.confirmed_at))::text AS prior_minor, h.history_hash,
           (SELECT coalesce(json_agg(line), '[]'::json) FROM (
              SELECT id, xmin::text AS version, charge_type::text, amount_minor::text,
                     description, service_period::text, quantity::text, unit_amount_minor::text
              FROM invoice_lines WHERE org_id = $1 AND invoice_id = r.invoice_id
              ORDER BY line_no, id
           ) line) AS lines
    FROM selected_ranges r
    LEFT JOIN history h ON h.org_id = $1 AND h.invoice_id = r.invoice_id
    ORDER BY r.payment_id, r.allocation_id`, [orgId, paymentIds, currency, start, ...(turns ? [JSON.stringify(turns)] : [])]);
  for (const row of rows) {
    const group = byPayment.get(row.payment_id) ?? [];
    group.push(row);
    byPayment.set(row.payment_id, group);
  }
  return byPayment;
}

// MGT-236-AC6. A smaller deduction keeps the first part of its original
// share. Only cash stays used across confirmations. Reserve the share in
// force for each payment afresh, then pay the remaining lines in bill order.
function placeBillCash(charges: Charge[], history: BillReceipt[]) {
  const zero = BigInt(0);
  const lines = charges.map(l => ({ charge_type: l.charge_type, amount_minor: BigInt(l.amount_minor), description: l.description }));
  const remaining = paidPerLineBig(lines, zero).map(l => l.asked);
  const byAllocation = new Map<string, bigint[]>();
  for (const receipt of history) {
    const open = lines.map((l, i) => ({ ...l, at: i, amount_minor: remaining[i] }));
    const paid = lines.map(() => zero);
    let cash = BigInt(receipt.amount);
    const amounts = { rent: zero, utility: zero, other: zero };
    for (const part of receipt.share) amounts[part.kind] += BigInt(part.amount);
    for (const kind of ["rent", "utility", "other"] as const) {
      // Same order as b011_bill_cash, including when cash preceded the first deduction.
      const matching = open.filter(l => (l.charge_type === "rent" || l.charge_type === "utility" ? l.charge_type : "other") === kind);
      const reserved = paidPerLineBig(matching, amounts[kind]);
      matching.forEach((l, i) => { l.amount_minor -= reserved[i].paid; });
      const placed = paidPerLineBig(matching, cash);
      matching.forEach((l, i) => {
        paid[l.at] = placed[i].paid;
        remaining[l.at] -= placed[i].paid;
        cash -= placed[i].paid;
      });
    }
    byAllocation.set(receipt.id, paid);
  }
  return byAllocation;
}

function attributeAllocation(allocation: Allocation, allocated: bigint, isDeposit: boolean) {
  const lines = allocation.lines.map(line => ({
    charge_type: line.charge_type, amount_minor: BigInt(line.amount_minor), description: line.description,
  }));
  if (lines.some(line => line.charge_type === "deposit_refund" && line.amount_minor > BigInt(0))) {
    throw new Error("Unsupported positive deposit_refund in statement attribution");
  }
  if (isDeposit) return { rent: BigInt(0), utility: BigInt(0), deposit: allocated, other: BigInt(0) };
  const paid = allocation.paidByLine;
  if (paid) return attributePaymentBig(lines.map((line, i) => ({ ...line, amount_minor: paid[i] })), allocated);
  // Use the same credit netting and charge priority at both ends of [P, P+A).
  const prior = BigInt(allocation.prior_minor);
  const before = attributePaymentBig(lines, prior);
  const after = attributePaymentBig(lines, prior + allocated);
  return {
    rent: after.rent - before.rent, utility: after.utility - before.utility,
    deposit: after.deposit - before.deposit, other: after.other - before.other,
  };
}

/** MGT-200-AC8: what each payment would add to an owner's report if its turn on the bill were `turn`: its rent, utilities and other charges, never a deposit. */
export async function ownerShareOfPayments(client: Client, orgId: string, currency: string, payments: { id: string; turn: string }[]) {
  const byPayment = await statementAllocations(client, orgId, payments.map(p => p.id), currency, "0001-01-01", Object.fromEntries(payments.map(p => [p.id, p.turn])));
  return new Map(payments.map(p => [p.id, (byPayment.get(p.id) ?? []).reduce((sum, allocation) => {
    const part = attributeAllocation(allocation, BigInt(allocation.amount_minor), false);
    return sum + part.rent + part.utility + part.other;
  }, BigInt(0))]));
}

/** Read source rows and calculate exactly the amounts used to issue a statement.
 * MGT-197-AC4: `issuedFee` is what the issued report being corrected charged by, null for no rule. Without it, the rule in force counts. */
export async function calculateStatement(client: Client, orgId: string, ownerContactId: string, month: string, issuedFee?: FeeTerms | null): Promise<StatementCalculation> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new FlowError("errors.required");
  const bounds = monthBounds(month);
  const properties = await many<Property>(client, `SELECT po.property_id::text,po.id::text AS ownership_id,po.effective_from::text,po.effective_to::text,p.currency,p.name,po.xmin::text AS owner_version,p.xmin::text AS property_version FROM property_owners po JOIN properties p ON p.org_id=$1 AND p.id=po.property_id WHERE po.org_id=$1 AND po.owner_contact_id=$2 AND (po.effective_to IS NULL OR po.effective_to > $3::date OR ${latePaymentOwnerSql("po", "$3::date")}) ORDER BY po.property_id,po.effective_from,po.id`, [orgId,ownerContactId,bounds.start]);
  if (!properties.length) throw new FlowError("errors.notFound");
  const currencies = [...new Set(properties.map((p) => p.currency))];
  if (currencies.length !== 1) throw new FlowError("errors.currency");
  const currency = currencies[0], propertyIds = properties.map((p) => p.property_id);
  // MGT-200: a property the owner no longer had this month is here for its late payment or expense only, not for the month's other money.
  const heldIds = properties.filter((p) => !p.effective_to || p.effective_to > bounds.start).map((p) => p.property_id);
  const selected = await many<Payment>(client, `SELECT p.id::text,l.property_id::text,pr.name AS property_name,p.xmin::text AS version,p.status::text,p.paid_on::text,p.amount_minor::text,p.is_deposit FROM payments p JOIN leases l ON l.org_id=$1 AND l.id=p.lease_id JOIN properties pr ON pr.org_id=$1 AND pr.id=l.property_id WHERE p.org_id=$1 AND p.status='confirmed' AND p.currency=$2 AND ((p.report_month IS NULL AND p.paid_on BETWEEN $3 AND $4 AND l.property_id=ANY($7::uuid[])) OR (p.report_month=$3 AND $6::uuid IN (SELECT app.property_owners_on(p.org_id,p.property_id,p.paid_on)))) AND l.property_id=ANY($5::uuid[]) ORDER BY p.id`, [orgId,currency,bounds.start,bounds.end,propertyIds,ownerContactId,heldIds]);
  const paymentIds = selected.map(p => p.id);
  const { previous, collectors, corrected, corrections, settled, bills } = await selectStatementAccountingFacts(client,orgId,ownerContactId,currency,bounds.start,paymentIds);
  const byPayment = await statementAllocations(client,orgId,paymentIds,currency,bounds.start);
  const placed = new Map<string, Map<string, bigint[]>>();
  const zero = BigInt(0);
  const buckets = new Map(properties.map((p) => [p.property_id,{ propertyId:p.property_id,name:p.name,rent:zero,directRent:zero,utility:zero,other:zero }]));
  const payments: StatementCalculation["payments"] = [];
  for (const payment of selected) {
    const allocations: StatementCalculation["payments"][number]["allocations"] = [];
    for (const allocation of byPayment.get(payment.id) ?? []) {
      const allocated = BigInt(allocation.amount_minor);
      const bill = allocation.invoice_id;
      if (!payment.is_deposit && bills[bill]) {
        if (!placed.has(bill)) placed.set(bill, placeBillCash(allocation.lines, bills[bill]));
        const paid = placed.get(bill)!.get(allocation.id);
        if (!paid) throw new FlowError("errors.statementPreviewChanged");
        allocation.paidByLine = paid;
      }
      const attributed = attributeAllocation(allocation, allocated, payment.is_deposit);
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
      allocations.push({ ...allocation, attributed, residual });
    }
    payments.push({ ...payment, collector:collectors[payment.id], allocations, unallocated: BigInt(payment.amount_minor) - allocations.reduce((sum, allocation) => sum + BigInt(allocation.amount_minor), zero) });
  }
  // MGT-236. Taken back rent comes off after everything else of the month has been added.
  const fromSettlements = settled && (settled.entries.length || settled.back.length) ? countSettled(buckets, settled) : null;
  const propertyAmounts = [...buckets.values()];
  const rent = propertyAmounts.reduce((s,p) => s+p.rent,zero);
  const directRent = propertyAmounts.reduce((s,p) => s+p.directRent,zero);
  const companyUtility = propertyAmounts.reduce((s,p) => s+p.utility,zero);
  const companyOther = propertyAmounts.reduce((s,p) => s+p.other,zero);
  const other = companyUtility + companyOther;
  // MGT-198-AC8: a cost the company bore at first, and by its correction the owners'. One of them may have a report for this month already, so
  // for the others it is a cost of this month like any other. `corrected` has only what this report doesn't get as a line of a later one.
  const moved = Object.keys(corrected).filter(id => corrected[id].bill_to === "owner");
  const counted = await many<Expense & { split_cost?: string | null }>(client, `
    SELECT id::text,xmin::text AS version,amount_minor::text,description,category,
           property_id::text,receipt_file_id::text,status::text,incurred_on::text,ticket_id::text,utility_run_id::text,${SPLIT_COST_SQL} AS split_cost
      FROM expenses WHERE org_id=$1 AND property_id=ANY($2::uuid[]) AND currency=$5
       AND (${STATEMENT_EXPENSE_SQL} AND (report_month IS NULL AND incurred_on BETWEEN $3 AND $4 AND property_id=ANY($6::uuid[]))
         OR ${STATEMENT_EXPENSE_SQL} AND report_month=$3 AND $7::uuid IN (SELECT app.property_owners_on(org_id,property_id,incurred_on))
         OR ${STATEMENT_EXPENSE_STATUS_SQL} AND id=ANY($8::uuid[]) AND $7::uuid IN (SELECT app.property_owners_on(org_id,property_id,incurred_on)))`,
  [orgId,propertyIds,bounds.start,bounds.end,currency,heldIds,ownerContactId,moved]);
  // MGT-198-AC8: an expense corrected before this report counts with its right amount, and only while it is the owner's.
  // MGT-218-AC3: only when less than the repair's cost counts, and only then a key of its own, so every other preview stays as it is.
  const sources = counted.map(({ split_cost: cost, ...found }) => {
    const e: Expense = corrected[found.id] ? { ...found, amount_minor: corrected[found.id].amount_minor, correction_id: corrected[found.id].id } : found;
    return cost && BigInt(e.amount_minor) < BigInt(cost) ? { ...e, ownerPart: true as const } : e;
  })
    .filter(e => !corrected[e.id] || corrected[e.id].bill_to === "owner" && corrected[e.id].amount_minor !== "0");
  const inForce = await maybe<Rule>(client, `SELECT fr.id::text,ma.id::text AS agreement_id,ma.xmin::text AS agreement_version,fr.xmin::text AS version,fr.kind::text,fr.hybrid_mode::text,fr.percent_bp,fr.fixed_amount_minor::text,fr.minimum_minor::text,fr.name ${feeRuleInForceSql("$1","$2","$3::date","$4")}`, [orgId,ownerContactId,bounds.end,currency]);
  // Unchanged terms keep the rule row, so a correction still matches the preview made from it.
  const rule = issuedFee === undefined || (issuedFee && inForce && sameTerms(issuedFee, inForce)) ? inForce : issuedFee;
  // Preserve B014's existing registered-rent fee basis and minor-unit rounding.
  // CALC-S2 is separate; direct rent is not cash held by the management company.
  const assessedFee = (rule ? managementFeeBig(rule, rent + directRent + (fromSettlements?.feeBase ?? zero)) : zero) - (fromSettlements?.feeBack ?? zero);
  const returned = fromSettlements && settled ? feeReturned(fromSettlements.rows, settled, rule) : null;
  const { corrections: earlier, ...offsets } = allocateReport(rent, assessedFee, sources, companyUtility > zero ? companyUtility : zero, corrections, fromSettlements?.costs);
  offsets.expenseTotal += earlier.reduce((sum, c) => sum + c.applied, zero);
  const payoutTotal = await one<{ amount: string; transfers: StatementCalculation["transfers"] }>(
    client,
    `SELECT coalesce(sum(e.amount_minor),0)::text AS amount,
            coalesce(jsonb_agg(jsonb_build_object('transaction_id', t.id, 'kind', t.kind,
              'source_id', t.source_id, 'reverses_transaction_id', t.reverses_transaction_id,
              'property_id', e.property_id, 'amount', e.amount_minor::text) ORDER BY t.id,e.id),'[]'::jsonb) AS transfers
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
  const netInput: OwnerNetInput = {
    opening: BigInt(opening), companyRent: rent, directRent, otherIncome: other,
    managementFee: offsets.fee, expenses: offsets.expenseTotal, payouts, prepayDraws: zero,
  };
  const closing = computeOwnerNet(netInput).closing.toString();
  const data: Omit<StatementCalculation, "fingerprint"> = { orgId, ownerContactId, start:bounds.start, end:bounds.end, currency, properties, payments, rule, previous,
    propertyAmounts, rent, directRent, companyUtility, companyOther, other, calculationPolicy: CALC_S3_POLICY, ...offsets, ...(earlier.length ? { corrections: earlier } : {}), ...(fromSettlements ? { settled: fromSettlements.rows, settledOpen: fromSettlements.open } : {}), ...(fromSettlements?.taken.length ? { settledTaken: fromSettlements.taken } : {}), ...(returned ? { feeReturned: returned } : {}), transfers:payoutTotal.transfers, payouts, opening, closing, netInput };
  // Canonical decimal strings for JSON/fingerprint only, never floating point.
  const serializable = JSON.parse(JSON.stringify(data,(_,v)=>typeof v==="bigint" ? v.toString() : v));
  return { ...data, fingerprint:createHash("sha256").update(stableStringify(serializable)).digest("hex") };
}

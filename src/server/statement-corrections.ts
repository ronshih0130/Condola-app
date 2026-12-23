import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { stableStringify } from "@/idempotency";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, one, tx } from "./db";
import { FlowError } from "./errors";
import { MAX_EXPENSE_CENTS } from "./expenses";
import { lockOwnerMonths } from "./owner-open-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { allocateReport, type CorrectionSource } from "./statement-offsets";
import type { Session } from "./types";

/**
 * MGT-198-AC8: a wrong expense on an issued owner report. The expense and the report stay as they are. The month is worked out again with
 * the right amount and the limit that report had, and the difference goes on the owner's next report (statement-calculation.ts).
 */

type Cost = { id: string; category: string; incurred_on: string; amount_minor: string; utility_run_id: string | null };
/** What one version of a report deducted, as it was stored then. */
export type ReportedMonth = {
  rent: string; utility: string; fee: { assessed: string; applied: string };
  costs: Array<Cost & { applied: string }>; carried: Array<CorrectionSource & { applied: string }>;
};
/** What an expense should have been. `cost` is needed only when the report didn't hold it. */
export type RightExpense = { cost: Cost; amount: string; owner: boolean };
export type RightMonth = { target: bigint; costs: Array<{ id: string; amount: bigint; deducted: bigint; open: bigint }> };

const zero = BigInt(0);
const sum = <T>(rows: T[], amount: (row: T) => bigint) => rows.reduce((total, row) => total + amount(row), zero);

/**
 * The month's deductions with the right expenses, under the limit of the report itself. Null when the stored amounts don't give back what
 * the report deducted: made by an older calculation, or an expense got another category since. Then nobody knows its limit.
 */
export function rightMonth(month: ReportedMonth, right: RightExpense[]): RightMonth | null {
  const rent = BigInt(month.rent), utility = BigInt(month.utility), fee = BigInt(month.fee.assessed);
  const then = allocateReport(rent, fee, month.costs, utility, month.carried);
  const same = (rows: { id: string; applied: bigint }[], stored: { id: string; applied: string }[]) =>
    rows.length === stored.length && rows.every(row => BigInt(stored.find(s => s.id === row.id)?.applied ?? "-1") === row.applied);
  if (then.fee !== BigInt(month.fee.applied) || !same(then.expenses, month.costs) || !same(then.corrections, month.carried)) return null;
  const by = new Map(right.map(r => [r.cost.id, r]));
  const costs = [...month.costs, ...right.filter(r => !month.costs.some(c => c.id === r.cost.id)).map(r => r.cost)]
    .map(cost => ({ ...cost, amount_minor: by.get(cost.id)?.amount ?? cost.amount_minor }))
    .filter(cost => by.get(cost.id)?.owner !== false && BigInt(cost.amount_minor) !== zero);
  // Corrections of still earlier reports that this one holds keep what they took: they are settled with their own report, not here.
  const now = allocateReport(rent - sum(then.corrections, c => c.fromRent), fee, costs, utility - sum(then.corrections, c => c.fromUtility), []);
  return { target: now.expenseTotal, costs: now.expenses.map(e => ({ id: e.id, amount: e.assessed, deducted: e.applied, open: e.open })) };
}

/** What the next report charges (above zero) or gives back: the right total against the money deducted so far, waiting lines included. */
export const correctionDifference = (target: bigint, deductedSoFar: bigint, waiting: bigint) => target - deductedSoFar - waiting;

/** One issued report as app.expense_correction_report reads it. */
type Report = { id: string; owner_contact_id: string; month_start: string; next: string | null; version_id: string | null; month: ReportedMonth | null; right: RightExpense[]; deducted: string; waiting: string };

/** What staff read before they confirm, for one report. Amounts are the month's totals, because its expenses share one limit. */
export type CorrectedReport = {
  reportId: string; versionId: string | null; ownerContactId: string; month: string;
  /** The month of the owner's next report, which takes the difference. Null: there is none, and staff settle it with the owner. */
  next: string | null;
  /** Other expenses of that report that get what this correction frees. */
  freed: Array<{ id: string; amount: string }>;
  deducted: string; waiting: string; target: string; difference: string; costs: Array<{ id: string; amount: string; deducted: string; open: string }>;
};
function correctReport(report: Report, change?: RightExpense): CorrectedReport | null {
  const now = report.month && rightMonth(report.month, change ? [...report.right.filter(r => r.cost.id !== change.cost.id), change] : report.right);
  if (!report.month || !now) return null;
  // Really deducted so far: this report, the corrections on reports since, and what was settled by hand.
  const deducted = sum(report.month.costs, c => BigInt(c.applied)) + BigInt(report.deducted);
  const before = new Map((change && rightMonth(report.month, report.right)?.costs || []).map(c => [c.id, c.deducted]));
  const freed = now.costs.filter(c => c.id !== change?.cost.id && c.deducted > (before.get(c.id) ?? c.deducted))
    .map(c => ({ id: c.id, amount: String(c.deducted - before.get(c.id)!) }));
  return { reportId: report.id, versionId: report.version_id, ownerContactId: report.owner_contact_id, month: report.month_start.slice(0, 7), next: report.next && report.next.slice(0, 7), freed,
    deducted: String(deducted), waiting: report.waiting, target: String(now.target),
    difference: String(correctionDifference(now.target, deducted, BigInt(report.waiting))),
    costs: now.costs.map(c => ({ id: c.id, amount: String(c.amount), deducted: String(c.deducted), open: String(c.open) })) };
}

export type ExpensePayer = "owner" | "manager";
export type ExpenseCorrectionInput = { expenseId: string; amountMinor: number; billTo: ExpensePayer };
type Expense = Cost & { property_id: string; currency: string; bill_to: string; status: string; counts_in: string; description: string | null;
  ledger_transaction_id: string | null; now_amount: string; now_bill_to: string };
type Refused = { state: "invalid" | "unchanged" | "not_reported" | "no_amounts" };

type Prior = { id: string; expense_id: string; amount: string; bill_to: string; reason: string; mine: boolean };

/** The correction for every report it reaches. It writes nothing. */
async function plan(client: Client, orgId: string, input: ExpenseCorrectionInput, requestId: string | null) {
  if (!isUuid(input.expenseId) || !["owner", "manager"].includes(input.billTo) || !Number.isSafeInteger(input.amountMinor)
    || input.amountMinor < 0 || input.amountMinor > MAX_EXPENSE_CENTS) return { state: "invalid" as const };
  const owner = input.billTo === "owner", amount = String(input.amountMinor);
  const { facts } = await one<{ facts: { expense: Expense; reports: Report[]; prior: Prior | null } | null }>(client,
    "SELECT app.expense_correction_facts($1,$2,$3,$4) AS facts", [orgId, input.expenseId, owner, requestId]);
  if (!facts) throw new FlowError("errors.notFound");
  if (facts.prior) return { state: "prior" as const, prior: facts.prior };
  const { expense } = facts, wasOwner = expense.now_bill_to === "owner";
  // A difference between bills that the app worked out itself has no amount of its own to correct.
  if (!["approved", "posted"].includes(expense.status) || BigInt(expense.amount_minor) <= zero) return { state: "invalid" as const };
  if (amount === expense.now_amount && owner === wasOwner) return { state: "unchanged" as const };
  if (!facts.reports.length) return { state: "not_reported" as const };
  const { id, category, incurred_on, utility_run_id } = expense, reports: CorrectedReport[] = [];
  for (const report of facts.reports) {
    const corrected = correctReport(report, { amount, owner, cost: { id, category, incurred_on, utility_run_id, amount_minor: amount } });
    if (!corrected) return { state: "no_amounts" as const };
    reports.push(corrected);
  }
  const books = (owner ? BigInt(amount) : zero) - (wasOwner ? BigInt(expense.now_amount) : zero);
  return { state: "planned" as const, expense, reports, books, token: createHash("sha256").update(stableStringify({ id, amount, owner, reports })).digest("hex") };
}

/** 更正 is for companies with Brand 3.0 only. What is stored counts on, also when 3.0 is turned off later: the calculation never asks this. */
async function admitCorrections(session: Session, permission: "exp.add" | "stmt.generate") {
  const admitted = await guardEffectiveSession(session, permission);
  assertPerm(admitted, permission);
  if (!await brandV3ReadForOrg(admitted.orgId)) throw new FlowError("errors.notFound");
  return admitted;
}

/** What a correction would do. Its token says what staff saw. */
export async function previewExpenseCorrection(session: Session, input: ExpenseCorrectionInput): Promise<Refused | { state: "ready"; token: string; reports: CorrectedReport[] }> {
  session = await admitCorrections(session, "exp.add");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    const planned = await plan(client, session.orgId, input, null);
    if (planned.state === "planned") return { state: "ready" as const, token: planned.token, reports: planned.reports };
    return { state: planned.state === "prior" ? "invalid" as const : planned.state };
  }), { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

/** Stores the correction and its difference for each report. "changed": a report, a payment by hand or another correction came first, and nothing is stored. */
export async function correctReportedExpense(session: Session, input: ExpenseCorrectionInput & { reason: string; requestId: string; token: string }):
  Promise<Refused | { state: "changed" } | { state: "recorded"; correctionId: string }> {
  session = await admitCorrections(session, "exp.add");
  const reason = input.reason.trim(), { orgId } = session;
  if (!isUuid(input.requestId) || !reason || reason.length > 500) return { state: "invalid" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    // Before anything is read: a report being issued has either counted this correction or is waiting for it.
    await lockOwnerMonths(client, orgId);
    const planned = await plan(client, orgId, input, input.requestId);
    if (planned.state === "prior") {
      const { prior } = planned;
      return prior.mine && prior.expense_id === input.expenseId.toLowerCase() && prior.amount === String(input.amountMinor) && prior.bill_to === input.billTo && prior.reason === reason
        ? { state: "recorded" as const, correctionId: prior.id } : { state: "invalid" as const };
    }
    if (planned.state !== "planned") return { state: planned.state };
    if (planned.token !== input.token) return { state: "changed" as const };
    const { expense, books, reports } = planned;
    const { id, booked } = await one<{ id: string; booked: string }>(client, "SELECT correction_id::text AS id, booked::text FROM app.record_expense_correction($1,$2,$3,$4,$5,$6,$7::jsonb)",
      [orgId, expense.id, input.amountMinor, input.billTo, reason, input.requestId, JSON.stringify(reports)]);
    // The company's books get the whole difference, like the expense itself did, in the month of the correction. An expense that was
    // charged to the owner without ever being booked has nothing to put right there.
    if (books !== zero && (expense.bill_to !== "owner" || expense.ledger_transaction_id)) await postDifference(client, session, id, expense, books, booked);
    return { state: "recorded" as const, correctionId: id };
  }), { orgId, environment: session.environment });
}

async function postDifference(client: Client, session: Session, correctionId: string, expense: Expense, amount: bigint, booked: string) {
  const { orgId } = session, memo = expense.description?.trim() || expense.category, id = randomUUID();
  await client.query(`INSERT INTO ledger_transactions(id,org_id,property_id,kind,currency,effective_date,description,source_table,source_id,created_by)
    VALUES($1,$2,$3,'expense',$4,$5,$6,'expense_corrections',$7,$8)`, [id, orgId, expense.property_id, expense.currency, booked, memo, correctionId, session.userId]);
  await client.query(`INSERT INTO ledger_entries(org_id,transaction_id,account,amount_minor,currency,property_id,memo)
    VALUES($1,$2,'expense',$3,$4,$5,$6),($1,$2,'owner_payable',$7,$4,$5,$6)`, [orgId, id, String(amount), expense.currency, expense.property_id, memo, String(-amount)]);
}

/**
 * MGT-198-AC8k: after a new version of a report. Its limit can be another one, so what it deducted is compared again with what is right: for
 * the report itself, and for the earlier ones whose corrections it holds. Too much goes back on the next report; too little is only shown to staff.
 */
export async function correctAfterVersion(client: Client, orgId: string, statementId: string) {
  for (const { report } of await many<{ report: Report }>(client, "SELECT app.expense_corrections_after_version($1,$2) AS report", [orgId, statementId])) {
    // The new version's own amounts come from this calculation, so only an older report can have none. It keeps what it has.
    const now = correctReport(report);
    if (now && BigInt(now.difference) < zero) await client.query("SELECT app.record_expense_correction_return($1,$2::jsonb)", [orgId, JSON.stringify(now)]);
  }
}

export type CorrectionSettlement = { differenceIds: string[]; amountMinor: number; settledOn: string; note: string; requestId: string };
/** 記錄已退還, 記錄已收取: staff settled this with the owner themselves. It moves no money, can't be repeated, and no later report has the line. */
export async function settleExpenseCorrections(session: Session, input: CorrectionSettlement): Promise<{ state: "invalid" | "changed" | "recorded" }> {
  session = await admitCorrections(session, "stmt.generate");
  const { orgId } = session, note = input.note.trim(), ids = [...new Set(input.differenceIds)];
  if (!ids.length || !ids.every(isUuid) || !isUuid(input.requestId) || !note || note.length > 500 || !/^\d{4}-\d{2}-\d{2}$/.test(input.settledOn)
    || !Number.isSafeInteger(input.amountMinor) || !input.amountMinor) return { state: "invalid" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "stmt.generate", async () => {
    await lockOwnerMonths(client, orgId);
    return one<{ state: "invalid" | "changed" | "recorded" }>(client, "SELECT app.settle_expense_corrections($1,$2::uuid[],$3,$4::date,$5,$6) AS state",
      [orgId, ids, input.amountMinor, input.settledOn, note, input.requestId]);
  }), { orgId, environment: session.environment });
}

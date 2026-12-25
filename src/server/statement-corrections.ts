import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { stableStringify } from "@/idempotency";
import { guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { MAX_EXPENSE_CENTS } from "./expenses";
import { lockOwnerMonths } from "./owner-open-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { allocateReport, type CorrectionSource } from "./statement-offsets";
import { assertTaipowerDaysFree, registeredBill, taipowerRecord, taipowerReportMonth } from "./taipower-bill";
import type { Session } from "./types";
import { postExpenseLedger, TAIPOWER_BILL_DESCRIPTION } from "./utility-expense";

/**
 * MGT-198-AC8: a wrong expense on an issued owner report. The expense and the report stay as they are. The month is worked out again with
 * the right amount and the limit that report had, and the difference goes on the owner's next report (statement-calculation.ts).
 */

type Cost = { id: string; name?: string; category: string; incurred_on: string; amount_minor: string; utility_run_id: string | null };
/** What one version of a report deducted, as it was stored then. */
export type ReportedMonth = {
  rent: string; utility: string; /** MGT-236-AC2a: settlement money that paid the owner's costs. */ settled?: string; fee: { assessed: string; applied: string };
  costs: Array<Cost & { applied: string }>; carried: Array<CorrectionSource & { applied: string }>;
};
/** What an expense should have been. `cost` is needed only when the report didn't hold it. */
export type RightExpense = { cost: Cost; amount: string; owner: boolean };
export type RightMonth = { target: bigint; costs: Array<{ id: string; name: string; amount: bigint; deducted: bigint; open: bigint }> };

const zero = BigInt(0);
const sum = <T>(rows: T[], amount: (row: T) => bigint) => rows.reduce((total, row) => total + amount(row), zero);

/**
 * The month's deductions with the right expenses, under the limit of the report itself. Null when the stored amounts don't give back what
 * the report deducted: it was made by an older calculation. Then nobody knows its limit.
 */
export function rightMonth(month: ReportedMonth, right: RightExpense[]): RightMonth | null {
  const rent = BigInt(month.rent), fee = BigInt(month.fee.assessed);
  const pot = (amount: string | undefined) => BigInt(amount ?? 0) > zero ? BigInt(amount ?? 0) : zero, settled = pot(month.settled), collected = pot(month.utility);
  const then = allocateReport(rent, fee, month.costs, collected, month.carried, settled);
  const same = (rows: { id: string; applied: bigint }[], stored: { id: string; applied: string }[]) =>
    rows.length === stored.length && rows.every(row => BigInt(stored.find(s => s.id === row.id)?.applied ?? "-1") === row.applied);
  if (then.fee !== BigInt(month.fee.applied) || !same(then.expenses, month.costs) || !same(then.corrections, month.carried)) return null;
  const by = new Map(right.map(r => [r.cost.id, r]));
  const costs = [...month.costs, ...right.filter(r => !month.costs.some(c => c.id === r.cost.id)).map(r => r.cost)]
    .map(cost => ({ ...cost, amount_minor: by.get(cost.id)?.amount ?? cost.amount_minor }))
    .filter(cost => by.get(cost.id)?.owner !== false && BigInt(cost.amount_minor) !== zero);
  // Corrections of still earlier reports that this one holds keep what they took: they are settled with their own report, not here.
  const now = allocateReport(rent - sum(then.corrections, c => c.fromRent), fee, costs, collected - sum(then.corrections, c => c.fromUtility), [], settled - sum(then.corrections, c => c.fromSettled ?? zero));
  return { target: now.expenseTotal, costs: now.expenses.map(e => ({ id: e.id, name: e.name ?? e.category, amount: e.assessed, deducted: e.applied, open: e.open })) };
}

/** What the next report charges (above zero) or gives back: the right total against the money deducted so far, waiting lines included. */
export const correctionDifference = (target: bigint, deductedSoFar: bigint, waiting: bigint) => target - deductedSoFar - waiting;

/** One issued report as app.expense_correction_report reads it. */
type Report = { id: string; owner_contact_id: string; owner: string; currency: string; month_start: string; next: string | null; version_id: string | null; month: ReportedMonth | null; right: RightExpense[]; deducted: string; waiting: string };

/** What staff read before they confirm, for one report. Amounts are the month's totals, because its expenses share one limit. */
export type CorrectedReport = {
  reportId: string; versionId: string | null; ownerContactId: string; owner: string; month: string;
  /** The month of the owner's next report, which takes the difference. Null: there is none, and staff settle it with the owner. */
  next: string | null;
  /** Other expenses of that report that get what this correction frees. */
  freed: Array<{ id: string; name: string; amount: string }>;
  /** More than this one expense is in the amounts, or an earlier correction. */ several: boolean;
  deducted: string; waiting: string; target: string; difference: string; costs: Array<{ id: string; name: string; amount: string; deducted: string; open: string }>;
};
function correctReport(report: Report, change?: RightExpense): CorrectedReport | null {
  const now = report.month && rightMonth(report.month, change ? [...report.right.filter(r => r.cost.id !== change.cost.id), change] : report.right);
  if (!report.month || !now) return null;
  // Really deducted so far: this report, the corrections on reports since, and what was settled by hand.
  const deducted = sum(report.month.costs, c => BigInt(c.applied)) + BigInt(report.deducted);
  const before = new Map((change && rightMonth(report.month, report.right)?.costs || []).map(c => [c.id, c.deducted]));
  const freed = now.costs.filter(c => c.id !== change?.cost.id && c.deducted > (before.get(c.id) ?? c.deducted))
    .map(c => ({ id: c.id, name: c.name, amount: String(c.deducted - before.get(c.id)!) }));
  return { reportId: report.id, versionId: report.version_id, ownerContactId: report.owner_contact_id, owner: report.owner, month: report.month_start.slice(0, 7), next: report.next && report.next.slice(0, 7), freed,
    several: now.costs.some(c => c.id !== change?.cost.id) || report.month.costs.some(c => c.id !== change?.cost.id) || report.right.length > 0,
    deducted: String(deducted), waiting: report.waiting, target: String(now.target),
    difference: String(correctionDifference(now.target, deducted, BigInt(report.waiting))),
    costs: now.costs.map(c => ({ id: c.id, name: c.name, amount: String(c.amount), deducted: String(c.deducted), open: String(c.open) })) };
}

export type ExpensePayer = "owner" | "manager";
export type ExpenseCorrectionInput = { expenseId: string; amountMinor: number; billTo: ExpensePayer };
type Expense = Cost & { property_id: string; currency: string; bill: boolean; bill_to: string; status: string; counts_in: string; description: string | null;
  ledger_transaction_id: string | null; now_amount: string; now_bill_to: string };
type Refused = { state: "invalid" | "unchanged" | "not_reported" } | { /** AC8n: that month's report doesn't have the stored deductions. */ state: "no_amounts"; month: string };

type Prior = { id: string; expense_id: string; amount: string; bill_to: string; reason: string; mine: boolean };

/** The correction for every report it reaches. It writes nothing. */
async function plan(client: Client, orgId: string, input: ExpenseCorrectionInput, requestId: string | null) {
  if (!isUuid(input.expenseId) || !["owner", "manager"].includes(input.billTo) || !Number.isSafeInteger(input.amountMinor)
    || input.amountMinor < 0 || input.amountMinor > MAX_EXPENSE_CENTS) return { state: "invalid" as const };
  const owner = input.billTo === "owner";
  const { facts } = await one<{ facts: { expense: Expense; reports: Report[]; prior: Prior | null } | null }>(client,
    "SELECT app.expense_correction_facts($1,$2,$3,$4) AS facts", [orgId, input.expenseId, owner, requestId]);
  if (!facts) throw new FlowError("errors.notFound");
  if (facts.prior) return { state: "prior" as const, prior: facts.prior };
  const { expense } = facts, wasOwner = expense.now_bill_to === "owner";
  // AC8e: a Taipower bill the owner pays isn't the company's cost, so it is a correction to 0.
  const amount = expense.bill && !owner ? "0" : String(input.amountMinor);
  // A difference between bills that the app worked out itself has no amount of its own to correct.
  if (!["approved", "posted"].includes(expense.status) || BigInt(expense.amount_minor) <= zero) return { state: "invalid" as const };
  if (owner === wasOwner && (amount === expense.now_amount || expense.bill && !owner)) return { state: "unchanged" as const };
  if (!facts.reports.length) return { state: "not_reported" as const };
  const { id, category, incurred_on, utility_run_id } = expense, name = expense.description?.trim() || expense.category, reports: CorrectedReport[] = [];
  for (const report of facts.reports) {
    const corrected = correctReport(report, { amount, owner, cost: { id, name, category, incurred_on, utility_run_id, amount_minor: amount } });
    if (!corrected) return { state: "no_amounts" as const, month: report.month_start.slice(0, 7) };
    reports.push(corrected);
  }
  const books = (owner ? BigInt(amount) : zero) - (wasOwner ? BigInt(expense.now_amount) : zero);
  return { state: "planned" as const, expense, amount, reports, books, token: createHash("sha256").update(stableStringify({ id, amount, owner, reports })).digest("hex") };
}

/** 更正 is for companies with Brand 3.0 only. What is stored counts on, also when 3.0 is turned off later: the calculation never asks this. */
async function admitCorrections(session: Session, permission: "exp.add" | "stmt.generate") {
  assertPerm(session, permission);
  if (!await brandV3ReadForOrg(session.orgId)) throw new FlowError("errors.notFound");
}

/** What staff check before 確認更正: the expense as it counts now, and what happens to each report. */
export type CorrectionPreview = { state: "ready"; token: string; reports: CorrectedReport[]; currency: string; amount: string; was: { amount: string; owner: boolean } | null;
  /** Only for a bill whose own month has no issued report: the month of its last day and the month it is deducted in. */ counts?: { own: string; in: string } };
type Planned = Extract<Awaited<ReturnType<typeof plan>>, { state: "planned" }>;
const seen = ({ token, reports, amount, expense }: Planned): CorrectionPreview =>
  ({ state: "ready", token, reports, amount, currency: expense.currency, was: { amount: expense.now_amount, owner: expense.now_bill_to === "owner" } });

/** What a correction would do. Its token says what staff saw. */
export async function previewExpenseCorrection(session: Session, input: ExpenseCorrectionInput): Promise<Refused | CorrectionPreview> {
  session = await guardEffectiveSession(session, "exp.add");
  await admitCorrections(session, "exp.add");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    const planned = await plan(client, session.orgId, input, null);
    return planned.state === "planned" ? seen(planned) : planned.state === "prior" ? { state: "invalid" as const } : planned;
  }), { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

type Confirmed = { reason: string; requestId: string; token: string };
type Recorded = Refused | { state: "changed" } | { state: "recorded"; expenseId: string };
const reasonOf = ({ reason, requestId }: Confirmed) => isUuid(requestId) && reason.trim() && reason.trim().length <= 500 ? reason.trim() : null;

/** Stores the correction and its difference for each report. "changed": a report, a payment by hand or another correction came first, and nothing is stored. */
export async function correctReportedExpense(session: Session, input: ExpenseCorrectionInput & Confirmed): Promise<Recorded> {
  session = await guardEffectiveSession(session, "exp.add");
  await admitCorrections(session, "exp.add");
  const reason = reasonOf(input);
  if (!reason) return { state: "invalid" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    // Before anything is read: a report being issued has either counted this correction or is waiting for it.
    await lockOwnerMonths(client, session.orgId);
    return store(client, session, { ...input, reason });
  }), { orgId: session.orgId, environment: session.environment });
}

async function store(client: Client, session: Session, input: ExpenseCorrectionInput & Confirmed): Promise<Recorded> {
  const { orgId } = session, planned = await plan(client, orgId, input, input.requestId);
  if (planned.state === "prior") {
    const { prior } = planned;
    return prior.mine && prior.expense_id === input.expenseId.toLowerCase() && prior.bill_to === input.billTo && prior.reason === input.reason
      && (prior.amount === String(input.amountMinor) || prior.amount === "0" && input.billTo === "manager")
      ? { state: "recorded", expenseId: prior.expense_id } : { state: "invalid" };
  }
  if (planned.state !== "planned") return planned;
  if (planned.token !== input.token) return { state: "changed" };
  const { expense, books, reports, amount } = planned;
  const { id, booked } = await one<{ id: string; booked: string }>(client, "SELECT correction_id::text AS id, booked::text FROM app.record_expense_correction($1,$2,$3,$4,$5,$6,$7::jsonb)",
    [orgId, expense.id, amount, input.billTo, input.reason, input.requestId, JSON.stringify(reports)]);
  // The company's books get the whole difference, like the expense itself did, in the month of the correction. An expense that was
  // charged to the owner without ever being booked has nothing to put right there.
  if (books !== zero && (expense.bill_to !== "owner" || expense.ledger_transaction_id)) await postDifference(client, session, id, expense, books, booked);
  return { state: "recorded", expenseId: expense.id };
}

/** AC8e: 更正 on a registration whose Taipower bill was the owner's to pay. The company paid it after all, and there is no expense yet. */
export type BillCorrectionInput = { runId: string; expenseId: string; amountMinor: number };
type Bill = { unit_id: string; property_id: string; currency: string; from: string; to: string; inputs: unknown };

/** The registration, when this correction is for it: confirmed, left to the owner, and without a bill of its own. */
async function unpaidBill(client: Client, orgId: string, runId: string) {
  const run = await maybe<Bill>(client, `SELECT r.unit_id::text, u.property_id::text, r.currency::text, r.period_start::text AS from, r.period_end::text AS to, r.inputs
    FROM utility_allocation_runs r JOIN units u ON u.org_id = r.org_id AND u.id = r.unit_id WHERE r.org_id = $1 AND r.id = $2 AND r.status = 'posted'`, [orgId, runId]);
  return run && taipowerRecord(run.inputs)?.payer === "owner" && !await registeredBill(client, orgId, runId) ? { ...run, amount: taipowerRecord(run.inputs)?.billMinor ?? null } : null;
}

/** The month the bill is entered in when its own month's report is out, and the months of such reports without stored deductions (AC8n). */
const billMonth = (client: Client, orgId: string, bill: Bill) => one<{ month: string | null; older: string[] }>(client,
  "SELECT booked::text AS month, older FROM app.expense_correction_bill_month($1,$2,$3,$4)", [orgId, bill.property_id, bill.currency.trim(), bill.to]);

/** What the form starts with. Null: there is nothing to correct this way. */
export async function unpaidBillFor(session: Session, runId: string) {
  session = await guardEffectiveSession(session, "exp.add");
  await admitCorrections(session, "exp.add");
  if (!isUuid(runId)) return null;
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    const bill = await unpaidBill(client, session.orgId, runId);
    if (!bill) return null;
    const place = await one<{ property: string; unit: string }>(client, "SELECT p.name AS property, u.label AS unit FROM units u JOIN properties p ON p.id = u.property_id WHERE u.org_id = $1 AND u.id = $2", [session.orgId, bill.unit_id]);
    return { ...place, unitId: bill.unit_id, amount: bill.amount, currency: bill.currency.trim(), from: bill.from, to: bill.to, older: (await billMonth(client, session.orgId, bill)).older };
  }), { orgId: session.orgId, environment: session.environment });
}

/**
 * The bill is entered as an expense of its registration. When its own month's report is out, the company bears it at first, in the month that
 * the correction counts in, and the correction then moves it to the owner. So 收支報表 has it once and in an open month, and the owner is
 * charged by the limit of the bill's own month.
 */
async function enterBill(client: Client, session: Session, input: BillCorrectionInput) {
  const { orgId } = session, bill = await unpaidBill(client, orgId, input.runId);
  if (!bill || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 || input.amountMinor > MAX_EXPENSE_CENTS) return null;
  const currency = bill.currency.trim();
  await assertTaipowerDaysFree(client, { orgId, unitId: bill.unit_id, from: bill.from, to: bill.to, runId: input.runId });
  const { month } = await billMonth(client, orgId, bill);
  const reportMonth = month ?? await taipowerReportMonth(client, { orgId, propertyId: bill.property_id, currency, day: bill.to }, true);
  await client.query("SELECT set_config('app.change_reason', '更正台電帳單', true)");
  await client.query(`INSERT INTO expenses(id,org_id,property_id,unit_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,approved_by,approved_at,created_by,utility_run_id,period_start,period_end,report_month)
    VALUES($1,$2,$3,$4,'utility',$5,$6,$7,$8::date,'manager_firm',$9,'posted',$10,now(),$10,$11,$12::date,$8::date,$13::date)`,
  [input.expenseId, orgId, bill.property_id, bill.unit_id, TAIPOWER_BILL_DESCRIPTION, currency, input.amountMinor, bill.to, month ? "manager" : "owner", session.userId, input.runId, bill.from, reportMonth]);
  if (!month) await postExpenseLedger(client, session, { expenseId: input.expenseId, propertyId: bill.property_id, currency, incurred: reportMonth ?? bill.to, amount: input.amountMinor, description: TAIPOWER_BILL_DESCRIPTION });
  return { corrected: month !== null, own: bill.to.slice(0, 7), countsIn: (reportMonth ?? bill.to).slice(0, 7), currency };
}
const billToken = (input: BillCorrectionInput, countsIn: string) => createHash("sha256").update(stableStringify({ ...input, countsIn })).digest("hex");

/** It does what confirming does and takes it back, so that both can never differ. */
export async function previewBillCorrection(session: Session, input: BillCorrectionInput): Promise<Refused | CorrectionPreview> {
  session = await guardEffectiveSession(session, "exp.add");
  await admitCorrections(session, "exp.add");
  if (!isUuid(input.runId) || !isUuid(input.expenseId)) return { state: "invalid" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    await lockOwnerMonths(client, session.orgId);
    await client.query("SAVEPOINT bill_preview");
    const entered = await enterBill(client, session, input);
    if (!entered) return { state: "invalid" as const };
    const planned = entered.corrected ? await plan(client, session.orgId, { ...input, billTo: "owner" }, null) : null;
    await client.query("ROLLBACK TO SAVEPOINT bill_preview");
    if (!planned) return { state: "ready" as const, token: billToken(input, entered.countsIn), reports: [], currency: entered.currency, amount: String(input.amountMinor), was: null, counts: { own: entered.own, in: entered.countsIn } };
    return planned.state === "planned" ? { ...seen(planned), was: null } : planned.state === "prior" ? { state: "invalid" as const } : planned;
  }), { orgId: session.orgId, environment: session.environment });
}

export async function correctUnpaidBill(session: Session, input: BillCorrectionInput & Confirmed): Promise<Recorded> {
  session = await guardEffectiveSession(session, "exp.add");
  await admitCorrections(session, "exp.add");
  const reason = reasonOf(input), { orgId } = session, { runId, expenseId, amountMinor } = input;
  if (!reason || !isUuid(runId) || !isUuid(expenseId)) return { state: "invalid" };
  // Thrown to take the bill back. Only a FlowError comes out of tx() as it is.
  const stop = new FlowError("errors.generic");
  let refused: Recorded = { state: "changed" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    await lockOwnerMonths(client, orgId);
    const correction = { expenseId, amountMinor, billTo: "owner" as const, reason, requestId: input.requestId, token: input.token };
    const known = await maybe<{ mine: boolean; corrected: boolean }>(client, `SELECT e.utility_run_id = $3 AND e.created_by = $4 AND e.amount_minor = $5 AND e.status = 'posted' AS mine, app.staff_expense_in_correction(e.id) AS corrected
      FROM expenses e WHERE e.org_id = $1 AND e.id = $2`, [orgId, expenseId, runId, session.userId, amountMinor]);
    // The same press again.
    if (known) return known.mine && !known.corrected ? { state: "recorded" as const, expenseId } : known.mine ? store(client, session, correction) : { state: "invalid" as const };
    const entered = await enterBill(client, session, input);
    if (!entered) return { state: "changed" as const };
    if (entered.corrected) refused = await store(client, session, correction);
    else if (billToken({ runId, expenseId, amountMinor }, entered.countsIn) === input.token) refused = { state: "recorded", expenseId };
    // Without its correction the bill must not stay either.
    if (refused.state !== "recorded") throw stop;
    return refused;
  }), { orgId, environment: session.environment }).catch(error => { if (error === stop) return refused; throw error; });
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
export async function correctAfterVersion(client: Client, orgId: string, statementId: string): Promise<TooMuch[]> {
  const found: TooMuch[] = [];
  for (const { report } of await many<{ report: Report }>(client, "SELECT app.expense_corrections_after_version($1,$2) AS report", [orgId, statementId])) {
    // The new version's own amounts come from this calculation, so only an older report can have none. It keeps what it has.
    const now = correctReport(report);
    if (!now || BigInt(now.difference) >= zero) continue;
    await client.query("SELECT app.record_expense_correction_return($1,$2::jsonb)", [orgId, JSON.stringify(now)]);
    found.push({ owner: now.owner, next: now.next, currency: report.currency, amount: now.difference, expenses: report.right.map(r => r.cost.name?.trim() || r.cost.category) });
  }
  return found;
}
/** What a new version takes too much (below zero), and the month of the report that gives it back. */
export type TooMuch = { owner: string; next: string | null; currency: string; amount: string; expenses: string[] };
export const tooMuchToken = (found: TooMuch[]) => createHash("sha256").update(stableStringify(found)).digest("hex");

export type CorrectionSettlement = { differenceIds: string[]; amountMinor: number; settledOn: string; note: string; requestId: string };
/** 記錄已退還, 記錄已收取: staff settled this with the owner themselves. It moves no money, can't be repeated, and no later report has the line. */
export async function settleExpenseCorrections(session: Session, input: CorrectionSettlement): Promise<{ state: "invalid" | "changed" | "recorded" }> {
  session = await guardEffectiveSession(session, "stmt.generate");
  await admitCorrections(session, "stmt.generate");
  const { orgId } = session, note = input.note.trim(), ids = [...new Set(input.differenceIds)];
  if (!ids.length || !ids.every(isUuid) || !isUuid(input.requestId) || !note || note.length > 500 || !/^\d{4}-\d{2}-\d{2}$/.test(input.settledOn)
    || !Number.isSafeInteger(input.amountMinor) || !input.amountMinor) return { state: "invalid" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "stmt.generate", async () => {
    await lockOwnerMonths(client, orgId);
    return one<{ state: "invalid" | "changed" | "recorded" }>(client, "SELECT app.settle_expense_corrections($1,$2::uuid[],$3,$4::date,$5,$6) AS state",
      [orgId, ids, input.amountMinor, input.settledOn, note, input.requestId]);
  }), { orgId, environment: session.environment });
}

/** MGT-236-AC12: the same for rent that a corrected move-out settlement still has to take back. Once, and for the whole rest. */
export async function collectSettledRent(session: Session, input: { settlementId: string; ownerId: string; netMinor: string; collectedOn: string; note: string; requestId: string }): Promise<{ state: "invalid" | "changed" | "recorded" }> {
  session = await guardEffectiveSession(session, "stmt.generate");
  await admitCorrections(session, "stmt.generate");
  const { orgId } = session, note = input.note.trim();
  if (![input.settlementId, input.ownerId, input.requestId].every(isUuid) || !note || note.length > 500 || !/^\d{4}-\d{2}-\d{2}$/.test(input.collectedOn)
    || !/^[1-9][0-9]{0,15}$/.test(input.netMinor)) return { state: "invalid" };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "stmt.generate", () =>
    one<{ state: "invalid" | "changed" | "recorded" }>(client, "SELECT app.collect_deposit_report($1,$2,$3,$4::bigint,$5::date,$6,$7) AS state",
      [orgId, input.settlementId, input.ownerId, input.netMinor, input.collectedOn, note, input.requestId])), { orgId, environment: session.environment });
}

/** MGT-236-AC12: the same rent on the page of the owner it is to be taken back from, also when that owner has sold the home. */
export type OpenOwnerRent = { settlementId: string; leaseId: string; owner: string; property: string; currency: string; rentMinor: string; netMinor: string };
export async function openRentOf(session: Session, ownerId: string): Promise<OpenOwnerRent[]> {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  if (!isUuid(ownerId) || !await brandV3ReadForOrg(session.orgId)) return [];
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", () => many<OpenOwnerRent>(client,
    `SELECT "settlementId"::text, "leaseId"::text, owner, property, currency, "rentMinor", "netMinor" FROM app.deposit_report_open($1,$2,NULL)`, [session.orgId, ownerId])),
  { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

/** What the pages show about corrected expenses: app.expense_corrections_overview, by expense. */
export type CorrectionOverview = {
  reported: string[]; /** AC8n: of these, the months whose report can't be corrected. */ older: string[];
  steps: Array<{ id: string; on: string; by: string; was: string; wasOwner: boolean; now: string; nowOwner: boolean; reason: string }>;
  differences: Array<{ id: string; correctionId: string; on: string; month: string; ownerId: string; owner: string; amount: string; follows: boolean; held: string | null; next: string | null;
    settled: { request: string; amount: string; on: string; by: string; note: string } | null }>;
};
export async function readExpenseCorrections(session: Session, expenseIds: string[]): Promise<Map<string, CorrectionOverview>> {
  session = await guardEffectiveSession(session, "exp.add");
  await admitCorrections(session, "exp.add");
  if (!expenseIds.length || !expenseIds.every(isUuid)) return new Map();
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => new Map((await many<{ id: string; overview: CorrectionOverview }>(client,
    "SELECT expense_id::text AS id, overview FROM app.expense_corrections_overview($1,$2::uuid[])", [session.orgId, expenseIds])).map(row => [row.id, row.overview]))),
  { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

export type ReportMarks = {
  /** AC8i: to return (below zero) or to collect by hand. */ settle: Array<{ expenseId: string; owner: string; property: string; currency: string; amount: string }>;
  /** What each report couldn't deduct, by its id. */ open: Record<string, string>;
  /** MGT-236-AC12: rent of corrected move-out settlements, less its fee, to collect or to wait for. Only in 3.0. */ rent?: Array<{ settlementId: string; leaseId: string; ownerId: string; owner: string; property: string; currency: string; netMinor: string }>;
};
export async function ownerReportMarks(session: Session, month: string): Promise<ReportMarks> {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !await brandV3ReadForOrg(session.orgId)) return { settle: [], open: {} };
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    const rows = await many<{ kind: string; statement: string; expenseId: string; owner: string; property: string; currency: string; amount: string }>(client,
      `SELECT kind, statement_id::text AS statement, expense_id::text AS "expenseId", owner, property, currency, amount_minor::text AS amount FROM app.owner_report_marks($1,$2::date) ORDER BY owner, property, expense_id`, [session.orgId, `${month}-01`]);
    return { settle: rows.filter(row => row.kind === "settle").map(({ expenseId, owner, property, currency, amount }) => ({ expenseId, owner, property, currency, amount })),
      open: Object.fromEntries(rows.filter(row => row.kind === "open").map(row => [row.statement, row.amount])),
      rent: await many<NonNullable<ReportMarks["rent"]>[number]>(client, `SELECT "settlementId"::text, "leaseId"::text, "ownerId"::text, owner, property, currency, "netMinor" FROM app.deposit_report_open($1,NULL,NULL)`, [session.orgId]) };
  }), { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

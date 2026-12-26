import { loadBillHistories, placeBill } from "./bill-placement";
import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm, can } from "./perms";
import { isUuid } from "./repair-rules";
import { expenseLeft, monthLeft, unpaidRent, type ExpenseLeft, type LeftLine, type MonthLeft, type StoredReport } from "./report-left-over-rules";
import { displaySampleName } from "./sandbox-data";
import type { StatementCalculation } from "./statement-calculation";
import type { Session } from "./types";

/** MGT-228: reads what owner reports couldn't deduct, only for staff who may read owner reports. */

type Of = { month: string } | { statementId: string } | { expenseIds: string[] };
async function read(session: Session, of: Of): Promise<StoredReport[]> {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  if (!await brandV3ReadForOrg(session.orgId)) return [];
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () => (await many<{ report: StoredReport }>(client,
    "SELECT app.owner_report_left_over($1,$2::date,$3::uuid,$4::uuid[]) AS report", [session.orgId, "month" in of ? `${of.month}-01` : null,
      "statementId" in of ? of.statementId : null, "expenseIds" in of ? of.expenseIds : null])).map(row => row.report)),
  requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

/** AC11: a failed read is an answer of its own, never "nothing left". */
async function orUnreadable<T>(what: string, answer: () => Promise<T>): Promise<T | "unreadable"> {
  try { return await answer(); } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError(what, error);
    return "unreadable";
  }
}

/** Every issued report of the month. */
export const readMonthLeft = (session: Session, month: string): Promise<MonthLeft | "unreadable"> =>
  orUnreadable("mgt228_month", async () => /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month) ? monthLeft(await read(session, { month })) : []);

/** The report as stored. Null: it isn't issued. */
export const readReportLeft = (session: Session, statementId: string): Promise<StoredReport | null | "unreadable"> =>
  orUnreadable("mgt228_report", async () => {
    const report = isUuid(statementId) ? (await read(session, { statementId }))[0] : undefined;
    return report ? { ...report, lines: report.lines.map(line => ({ ...line, property: displaySampleName(line.property), unit: line.unit && displaySampleName(line.unit) })) } : null;
  });

/** AC9, by expense. Null: this person doesn't read owner reports, so 支出 stays as it is. */
export async function readExpensesLeft(session: Session, expenseIds: string[]): Promise<Map<string, ExpenseLeft[]> | null | "unreadable"> {
  if (!can(session, "stmt.view")) return null;
  if (!expenseIds.length) return new Map();
  return orUnreadable("mgt228_expenses", async () => {
    const reports = await read(session, { expenseIds });
    return new Map(expenseIds.map(id => [id, expenseLeft(reports, id)]));
  });
}

/** AC1, AC8: the report that is about to be made. `rent`: unpaid rent that would still count in it, read only when something is left. */
export async function previewLeft(client: Client, calc: StatementCalculation): Promise<{ lines: LeftLine[]; rent: bigint }> {
  const zero = BigInt(0), { assessed, applied, open } = calc.feeOffset, left = calc.expenses.filter(expense => expense.open > zero);
  if (open <= zero && !left.length) return { lines: [], rent: zero };
  const places = new Map((left.length ? await many<{ id: string; property: string; unit: string | null; bill: boolean }>(client,
    `SELECT e.id::text, p.name AS property, u.label AS unit, e.period_end IS NOT NULL AS bill FROM expenses e JOIN properties p ON p.org_id=e.org_id AND p.id=e.property_id
      LEFT JOIN units u ON u.org_id=e.org_id AND u.id=e.unit_id WHERE e.org_id=$1 AND e.id=ANY($2::uuid[])`, [calc.orgId, left.map(expense => expense.id)]) : []).map(row => [row.id, row]));
  const lines: LeftLine[] = open > zero ? [{ expenseId: null, property: "", unit: null, name: "", date: null, bill: false, utility: false, total: String(assessed), deducted: String(applied), left: String(open) }] : [];
  for (const expense of left) {
    const place = places.get(expense.id);
    // Without its place the line would be missing from the sum.
    if (!place) throw new FlowError("errors.statementPreviewChanged");
    lines.push({ expenseId: expense.id, property: displaySampleName(place.property), unit: place.unit && displaySampleName(place.unit), name: expense.description?.trim() || expense.category,
      date: expense.incurred_on, bill: place.bill, utility: expense.category === "utility", total: String(expense.assessed), deducted: String(expense.applied), left: String(expense.open) });
  }
  const held = calc.properties.filter(property => !property.effective_to || property.effective_to > calc.start).map(property => property.property_id);
  const bills = await many<{ lines: Array<{ sent_bill_id?: string; charge_type: string; amount_minor: string; description: string | null }>; paid: string }>(client,
    "SELECT lines, paid FROM app.owner_report_unpaid_bills($1,$2::uuid[],$3,$4::date)", [calc.orgId, held, calc.currency, calc.end]);
  const histories = await loadBillHistories(client, calc.orgId, bills.flatMap(bill => {
    const id = bill.lines[0]?.sent_bill_id;
    return id ? [{ id, has_sent_deduction: true }] : [];
  }));
  return { lines, rent: bills.reduce((sum, bill) => {
    const history = histories.get(bill.lines[0]?.sent_bill_id ?? "");
    if (!history) return sum + unpaidRent(bill.lines.map(line => ({ ...line, amount_minor: BigInt(line.amount_minor) })), BigInt(bill.paid));
    const { open } = placeBill(bill.lines, history);
    const rent = open.reduce((total, n, i) => total + (bill.lines[i].charge_type === "rent" ? n : zero), zero);
    const balance = bill.lines.reduce((total, line) => total + BigInt(line.amount_minor), -BigInt(bill.paid));
    return sum + (rent < balance ? rent : balance);
  }, zero) };
}

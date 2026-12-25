import { moneyMonthBillCursor, moneyMonthBills, moneyMonthReports, type MoneyMonthBill, type MoneyMonthBills, type MoneyMonthReports, type MoneyMonthFilterStatus } from "./b3-money-month";
import { FlowError, logServerError } from "./errors";
import { can } from "./perms";
import { moneyMonthChangeLines, type MoneyChangeLines } from "./b117-money-lines";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

export type MoneyBills = MoneyMonthBills | { state: "forbidden" };
export type MoneyReports = MoneyMonthReports | { state: "forbidden" };
export type MoneySummaryTab = "needs_overdue" | "needs_reported" | "needs_due_today";
export type MoneyTab = "all" | "yours" | "overdue" | "future" | "paid" | MoneySummaryTab;
export type MoneyParams = { month?: string; tab?: string; error?: string; cursor?: string; billLog?: string; billAfter?: string; close?: string;
  /** The lease whose bill row the link is for (今天, the bell). */
  bill?: string; via?: string };
// MGT-165: distinguish summary selections from the existing tabs so only the summary resets on month change.
export function isMoneySummaryTab(tab: string): tab is MoneySummaryTab {
  return tab === "needs_overdue" || tab === "needs_reported" || tab === "needs_due_today";
}
export function moneyReadStatus(tab: MoneyTab): MoneyMonthFilterStatus | undefined {
  if (tab === "needs_overdue") return "overdue";
  if (tab === "needs_reported" || tab === "yours") return "reported";
  if (tab === "needs_due_today") return "due_today";
  return tab === "all" ? undefined : tab;
}
// MGT-141: keep the five tabs and the reader's underlying due-state buckets.
// Partial on the due day appears in all (there is no due_today tab), never paid.
// A pending report retains precedence and belongs to yours, even on a partial bill.
// PLT-54: the partial bucket uses the row's own property date, the same one the reader classified with.
/** MGT-157-AC15: every bill of the month was stopped, and a part had been received before: that part stays in the month, as paid.
 * MGT-157-AC9: the same when the deposit settled the rest. The reader's filter_status has the same rule. */
const receivedInPart = (row: Pick<MoneyMonthBill, "status" | "confirmedMinor">) => (row.status === "stopped" || row.status === "settled") && BigInt(row.confirmedMinor) > BigInt(0);
export function moneyBillMatchesTab(row: MoneyMonthBill, tab: MoneyTab): boolean {
  const bucket = row.status === "partial" ? row.dueDate > row.propertyToday ? "future" : "due_today" : receivedInPart(row) ? "paid" : row.status;
  return tab === "all" || bucket === moneyReadStatus(tab);
}
export function moneyTab(value?: string): MoneyTab {
  return value === "yours" || value === "overdue" || value === "future" || value === "paid" || (value !== undefined && isMoneySummaryTab(value)) ? value : "all";
}
export function validMoneyMonth(value?: string): value is string {
  return typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value);
}
/** MGT-200-AC6: `close` is the month 月結 sent staff from, kept until they go back to it. */
export function moneyHref(month: string, tab: MoneyTab, cursor?: string, close?: string) {
  return `/m/payments?month=${encodeURIComponent(month)}&tab=${tab}${close === undefined ? "" : `&close=${encodeURIComponent(close)}`}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
}
export function adjacentMoneyMonth(month: string, offset: number) {
  const [year, number] = month.split("-").map(Number);
  const index = year * 12 + number - 1 + offset;
  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String(index % 12 + 1).padStart(2, "0")}`;
}
async function safeRead<T>(read: () => Promise<T>): Promise<T | { state: "forbidden" | "unavailable" }> {
  try { return await read(); } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b3_money_page", error);
    return { state: "unavailable" };
  }
}
// Each list is one reader snapshot. Only org-calendar correction may repeat a read.
// The default month is month selection, not due/overdue, so it stays on the organization calendar (PLT-54-AC3).
type MoneyPageDeps = { bills: typeof moneyMonthBills; reports: typeof moneyMonthReports; position: typeof moneyMonthBillCursor; now: () => Date;
  /** B-124: the request's one lease_end_invoices decision, handed to both readers so the lists and the page renderer
   * never disagree (payment review 2 SHOULD). Absent → each reader looks the flag up itself (today's behaviour). */
  leaseEnd?: boolean;
  /** B-117 來源 lines. Default on only with the real readers; callers that stub a reader pass their own (or none). */
  changes?: typeof moneyMonthChangeLines;
  /** MGT-169-AC3 (daily_ops_pay_confirm ON only): also read the rejected-report 來源 lines. Absent → today's read. */
  rejected?: boolean;
  fullBill?: typeof import("./j32-full-bill-preview").fullBillEnabledForOrg;
  marks?: typeof import("./b076-record-history").billHistoryMarks };
type MoneyPageData = { month: string; tab: MoneyTab; bills: MoneyBills; reports: MoneyReports; cursor: string | undefined;
  changes?: MoneyChangeLines; markedInvoices?: Set<string>;
  /** Where the linked bill is instead, when this page does not list it. */
  elsewhere?: string };
export async function readMoneyPage(session: Session, params: MoneyParams, given: Partial<MoneyPageDeps> = {}): Promise<MoneyPageData> {
  const deps: MoneyPageDeps = { bills: moneyMonthBills, reports: moneyMonthReports, position: moneyMonthBillCursor, now: () => new Date(),
    ...(given.bills || given.reports ? {} : { changes: moneyMonthChangeLines }), ...given };
  const flag = deps.leaseEnd === undefined ? undefined : { leaseEnd: async () => deps.leaseEnd === true };
  // 輪到你 exists only for viewers whose reports read is allowed: it filters bills to `reported`, which
  // would otherwise tell a stmt.view-only viewer which bills have a pending report (Codex r2 I1).
  const requested = moneyTab(params.tab);
  let tab = requested;
  if ((tab === "yours" || tab === "needs_reported") && !can(session, "pay.record")) tab = "all";
  let month = validMoneyMonth(params.month) ? params.month : deps.now().toISOString().slice(0, 7);
  let billCursor = params.cursor;
  const reportCursor = () => tab === "yours" ? params.cursor : undefined;
  const readBills = () => safeRead(async (): Promise<MoneyBills> => can(session, "stmt.view")
    ? deps.bills(session, { month, status: moneyReadStatus(tab),
      cursor: tab === "yours" || tab !== requested ? undefined : billCursor }, flag) : { state: "forbidden" });
  const readReports = () => safeRead(async (): Promise<MoneyReports> => can(session, "pay.record")
    ? deps.reports(session, { month, cursor: reportCursor() }, flag) : { state: "forbidden" });
  // Reports first: an effective denial (e.g. a custom role without pay.record) also drops 輪到你 before bills are filtered.
  let reports = await readReports();
  if (tab === "yours" && reports.state === "forbidden") tab = "all";
  if (tab === "needs_reported" && reports.state !== "ready") tab = "all";
  let bills = await readBills();
  const calendar = bills.state === "ready" ? bills : reports.state === "ready" ? reports : undefined;
  if (!validMoneyMonth(params.month) && calendar && calendar.today.slice(0, 7) !== month) {
    month = calendar.today.slice(0, 7);
    reports = await readReports();
    if (tab === "yours" && reports.state === "forbidden") tab = "all";
    if (tab === "needs_reported" && reports.state !== "ready") tab = "all";
    bills = await readBills();
  }
  // A 今天 row names its bill's lease (billRowHref in lib/b3-today). A row past the first page: start the list at it, as the
  // bell does. A bill this page does not list: the lease page's 繳款 tab (tab=ledger on both lease pages), which has the
  // bills of an ended lease or an archived property. A voided bill is there only with lease_end_invoices ON; with it OFF
  // no page lists it, and the tab shows what the lease still owes. The bell (via=n) has already looked its row up.
  const target = tab === "all" && params.via !== "n" && params.cursor === undefined && typeof params.bill === "string" && isUuid(params.bill)
    && month === params.month ? params.bill.toLowerCase() : undefined;
  if (target && bills.state === "ready" && !bills.rows.some(row => row.leaseId === target)) {
    const position = bills.nextCursor === null ? { found: false as const }
      : await deps.position(session, month, target, flag).catch(error => { logServerError("b3_money_page_bill", error); return undefined; });
    if (position?.found) { billCursor = position.cursor; bills = await readBills(); }
    else if (position && can(session, "props.view")) return { month, tab, bills, reports, cursor: undefined, elsewhere: `/m/leases/${target}?tab=ledger#bill-${month}` };
  }
  if (bills.state === "ready" && reports.state === "ready") {
    const visibleBills = new Map(bills.rows.map(row => [row.leaseId, row]));
    const attachedIds = new Set(reports.attached.flatMap(report => report.billRows
      .filter(target => target.month === month).map(target => target.leaseId)));
    const conflictingReport = [...attachedIds].some(id => {
      const bill = visibleBills.get(id);
      return bill && bill.status !== "reported" && bill.status !== "paid" && bill.status !== "settled";
    });
    const completeReports = reportCursor() === undefined && reports.nextCursor === null;
    if (conflictingReport || (completeReports && bills.rows.some(row => row.status === "reported" && !attachedIds.has(row.leaseId)))) {
      reports = { state: "unavailable" };
      // MGT-165: a conflicting snapshot cannot disclose a list filtered to a status we now hide.
      // Keep the retry selection, but do not render its counts/rows as trustworthy data.
      if (tab === "needs_reported") bills = { state: "unavailable" };
    }
  }
  // B-117 (TEN-53-AC9b, Q35): the 來源 lines for withdrawn and edited reports. Their own snapshot; a failed read only
  // drops the lines (the rows still render as before).
  let changes: MoneyChangeLines | undefined;
  if (deps.changes && (bills.state === "ready" || reports.state === "ready")) {
    const reportIds = reports.state === "ready" ? [...reports.attached, ...reports.other].map(r => r.id) : [];
    try { changes = await deps.changes(session, deps.rejected ? { month, reportIds, rejected: true } : { month, reportIds }); }
    catch (error) { logServerError("b117_money_lines", error); changes = { withdrawn: {}, edited: {} }; }
  }
  // MGT-136-AC1: one batch over the actual IDs in the final visible page, never a lease ID.
  const invoiceIds = bills.state === "ready" ? [...new Set(bills.rows.filter(row => moneyBillMatchesTab(row, tab))
    .flatMap(row => row.billInvoiceId ? [row.billInvoiceId] : []))] : [];
  const fullBill = invoiceIds.length > 0 && await (deps.fullBill ?? (await import("./j32-full-bill-preview")).fullBillEnabledForOrg)(session.orgId).catch(() => false) === true;
  const markedInvoices = fullBill ? await (deps.marks ?? (await import("./b076-record-history")).billHistoryMarks)(session, invoiceIds) : new Set<string>();
  return { month, tab, bills, reports, ...(markedInvoices.size ? { markedInvoices } : {}), cursor: tab === requested ? billCursor : undefined, ...(changes ? { changes } : {}) };
}

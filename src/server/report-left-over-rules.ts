import { makeT, type Locale } from "@/i18n";
import { expenseCategoryKey } from "@/components/ui";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { moneyLabel } from "./format";
import { attributePaymentBig, type BigChargeLine } from "./owner-net-ledger-rules";
import { rightMonth, type ReportedMonth, type RightExpense } from "./statement-corrections";

/**
 * MGT-228: what an owner report couldn't deduct, cost by cost. No rule of its own: before a correction it is what the report stored, and after
 * one it is what rightMonth (MGT-198-AC8) says. Only for staff.
 */

/** One cost, or the management fee (`expenseId` null). Amounts are minor units. */
export type LeftLine = { expenseId: string | null; property: string; unit: string | null; name: string; date: string | null; /** A Taipower bill. */ bill: boolean; utility: boolean;
  /** The present amount, after a correction. */ total: string; /** By this report, as it was issued. */ deducted: string; left: string };
type StoredLine = Omit<LeftLine, "total" | "deducted" | "left"> & { assessed: string; applied: string };
/** An issued report as app.owner_report_left_over reads it. `report` only when one of its expenses was corrected. */
export type StoredReport = { id: string; month: string; ownerId: string; currency: string; /** It didn't keep what it deducted (MGT-198-AC8n). */ older: boolean;
  /** Of the expenses that were asked for, those on this report. */ held: string[];
  lines: StoredLine[]; report: { month: ReportedMonth | null; right: RightExpense[]; deducted: string; waiting: string;
    /** What each correction couldn't take on the later report it stands on, the latest first. */ short: Array<{ id: string; amount: string }> } | null };

const zero = BigInt(0);
const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;

/** Every line of the report with what is left of it, in the order of the deductions. Null: the stored amounts don't add up, so nobody can tell. */
export function reportLines({ lines, report }: Pick<StoredReport, "lines" | "report">): LeftLine[] | null {
  const plain = ({ assessed, applied, ...line }: StoredLine): LeftLine => ({ ...line, total: assessed, deducted: applied, left: String(BigInt(assessed) - BigInt(applied)) });
  if (!report) return lines.map(plain);
  const right = report.month && rightMonth(report.month, report.right);
  if (!report.month || !right) return null;
  const applied = new Map(report.month.costs.map(cost => [cost.id, BigInt(cost.applied)])), more = new Map<string, bigint>();
  // What later reports should have taken for a correction and couldn't. It belongs to the expense whose correction that report couldn't take in
  // full, the latest first, because each correction starts from the whole month. What is still without an expense after that goes to those this
  // report deducted too little of, the corrected ones before the others.
  let missing = right.target - [...applied.values()].reduce((sum, amount) => sum + amount, zero) - BigInt(report.deducted) - BigInt(report.waiting);
  if (missing < zero) return null;
  const fixed = report.right.map(item => item.cost.id), corrected = right.costs.filter(cost => fixed.includes(cost.id)), others = right.costs.filter(cost => !corrected.includes(cost));
  const give = (cost: { id: string }, room: bigint) => {
    const part = min(missing, max(room - (more.get(cost.id) ?? zero), zero));
    more.set(cost.id, (more.get(cost.id) ?? zero) + part);
    missing -= part;
  };
  for (const { id, amount } of report.short) for (const cost of right.costs.filter(item => item.id === id)) {
    const before = more.get(id) ?? zero;
    give(cost, min(before + BigInt(amount), cost.deducted - (applied.get(id) ?? zero)));
  }
  for (const cost of [...corrected, ...others]) give(cost, cost.deducted - (applied.get(cost.id) ?? zero));
  for (const cost of corrected) give(cost, cost.deducted);
  // More was given back than this report deducts now, because its month lost rent afterwards. That is open for the corrected expense too.
  if (missing > zero && fixed.length) give({ id: fixed[fixed.length - 1] }, (more.get(fixed[fixed.length - 1]) ?? zero) + missing);
  if (missing > zero) return null;
  // An expense that isn't the owner's any more, or was corrected to 0, has nothing left, except in the case above.
  const all = [...right.costs, ...report.right.filter(item => !right.costs.some(cost => cost.id === item.cost.id)).map(item => ({ id: item.cost.id, amount: zero, open: zero }))];
  const found = all.map(cost => ({ cost, line: lines.find(line => line.expenseId === cost.id) }));
  if (found.some(({ line }) => !line)) return null;
  return [...lines.filter(line => line.expenseId === null).map(plain), ...found.map(({ cost, line }): LeftLine => {
    return { ...plain(line!), total: String(cost.amount), deducted: String(applied.get(cost.id) ?? zero), left: String(cost.open + (more.get(cost.id) ?? zero)) };
  })];
}
export const stillOpen = (lines: LeftLine[]) => lines.filter(line => BigInt(line.left) > zero);
export const leftSum = (lines: LeftLine[]) => stillOpen(lines).reduce((sum, line) => sum + BigInt(line.left), zero);

/** AC8: the rent on one bill that isn't confirmed as paid. A payment pays the parts of a bill in the order the report itself uses. */
export function unpaidRent(lines: BigChargeLine[], paid: bigint) {
  // The whole bill. A credit makes it smaller than its rent.
  const all = max(lines.reduce((sum, line) => sum + line.amount_minor, zero), zero);
  return max(attributePaymentBig(lines, all).rent - attributePaymentBig(lines, paid).rent, zero);
}

const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);
/** The year stands there only when it isn't the one of `near`. */
const day = (value: string, near: string, locale: Locale) => new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-TW", { ...(value.slice(0, 4) === near.slice(0, 4) ? {} : { year: "numeric" }),
  month: locale === "en" ? "short" : "numeric", day: "numeric", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));
const monthOf = (value: string, near: string, locale: Locale) => {
  const year = value.slice(0, 4) === near.slice(0, 4) ? "" : value.slice(0, 4);
  if (locale !== "en") return `${year && `${year} 年 `}${Number(value.slice(5, 7))} 月`;
  return new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(`${value.slice(0, 7)}-01T00:00:00Z`)) + (year && ` ${year}`);
};
/** A sentence in which `link` can open a page. */
export type LinkedText = { before: string; link: string; after: string };
const linked = (text: string, link: string, values: Record<string, string>): LinkedText => {
  const [before, after] = text.split("{link}");
  return { before: fill(before, values), link: fill(link, values), after: fill(after, values) };
};
export const plainText = ({ before, link, after }: LinkedText) => before + link + after;

/** The note on the preview and on the issued report: the sum, one line for each cost, why, and on the preview the unpaid rent. */
export type LeftNote = { sum: string; lines: Array<LinkedText & { expenseId: string | null }>; why: string; unpaid: string | null };
export function leftNote(all: LeftLine[], currency: string, month: string, locale: Locale, rent = zero): LeftNote | null {
  const open = stillOpen(all), c = leftOverCopy(locale), t = makeT(locale);
  if (!open.length) return null;
  const money = (minor: string | bigint) => moneyLabel(String(minor), currency, locale);
  const lines = open.map(line => {
    const values = { place: [line.property, line.unit].filter(Boolean).join(locale === "en" ? " " : ""), what: expenseCategoryKey(line.name) ? t(expenseCategoryKey(line.name)) : line.name,
      date: line.date ? day(line.date, month, locale) : "", total: money(line.total), deducted: money(line.deducted), left: money(line.left) };
    const [text, link] = line.expenseId === null ? [c.fee, c.feeLink] : line.bill ? [c.bill, c.billLink] : [c.cost, c.costLink];
    return { expenseId: line.expenseId, ...linked(text, link, values) };
  });
  // Utilities the tenants paid can cover utility costs only. So they are named only when such a cost is left.
  const utility = open.some(line => line.utility);
  return { sum: fill(c.sum, { left: money(leftSum(open)) }), lines, why: open.length === 1 ? utility ? c.whyOneUtility : c.whyOne : utility ? c.whySeveralUtility : c.whySeveral,
    unpaid: rent > zero ? fill(c.unpaid, { amount: money(rent), month: monthOf(month, month, locale) }) : null };
}

/** AC9: one expense on one issued report. */
export type ExpenseLeft = { kind: "older" | "unreadable"; statementId: string; month: string } | { kind: "left"; statementId: string; month: string; currency: string; total: string; deducted: string; left: string };
/** The reports that took this expense only partly or not at all, or that can't say. */
export function expenseLeft(reports: StoredReport[], expenseId: string): ExpenseLeft[] {
  return reports.filter(report => report.held.includes(expenseId)).flatMap((report): ExpenseLeft[] => {
    const at = { statementId: report.id, month: report.month };
    if (report.older) return [{ kind: "older", ...at }];
    const lines = reportLines(report), line = lines?.find(item => item.expenseId === expenseId);
    if (!lines) return [{ kind: "unreadable", ...at }];
    return line && BigInt(line.left) > zero ? [{ kind: "left", ...at, currency: report.currency, total: line.total, deducted: line.deducted, left: line.left }] : [];
  });
}
/** In place of 「計入屋主報表」. `link` is empty when the sentence names no report. */
export function expenseLeftText(found: ExpenseLeft, date: string, locale: Locale): LinkedText {
  const c = leftOverCopy(locale), whole = (before: string) => ({ before, link: "", after: "" });
  if (found.kind !== "left") return whole(c[found.kind]);
  const values = { month: monthOf(found.month, date, locale), deducted: moneyLabel(found.deducted, found.currency, locale), left: moneyLabel(found.left, found.currency, locale) };
  // Another report took or gave back a part: then the two amounts aren't the whole expense, so only what is left is said.
  return BigInt(found.deducted) + BigInt(found.left) === BigInt(found.total) ? linked(c.onReport, c.onReportLink, values) : whole(fill(c.sum, values));
}

/** What a month's issued reports have left, by report. */
export type MonthLeft = Array<{ statementId: string; ownerId: string; currency: string; left: string | "older" | "unreadable" }>;
export const monthLeft = (reports: StoredReport[]): MonthLeft => reports.map(report => {
  const lines = report.older ? null : reportLines(report);
  return { statementId: report.id, ownerId: report.ownerId, currency: report.currency, left: report.older ? "older" : lines ? String(leftSum(lines)) : "unreadable" };
});
export function monthMark(left: MonthLeft[number] | undefined, locale: Locale): string | null {
  const c = leftOverCopy(locale);
  // An issued report that the read didn't give back is not one with nothing left.
  if (!left) return c.unreadable;
  if (left.left === "0") return null;
  return left.left === "older" || left.left === "unreadable" ? c[left.left] : fill(c.sum, { left: moneyLabel(left.left, left.currency, locale) });
}
/** AC10: the line on 月結. Amounts nobody can read, or in several currencies, are never left out without a word. */
export function closeLeftText(left: MonthLeft | "unreadable", locale: Locale): string | null {
  const c = leftOverCopy(locale);
  if (left === "unreadable" || left.some(row => row.left === "older" || row.left === "unreadable")) return c.closeUnreadable;
  const open = left.filter(row => row.left !== "0");
  if (!open.length) return null;
  if (new Set(open.map(row => row.currency)).size > 1) return c.closeUnreadable;
  const owners = new Set(open.map(row => row.ownerId)).size, total = moneyLabel(String(open.reduce((sum, row) => sum + BigInt(row.left), zero)), open[0].currency, locale);
  return fill(owners === 1 ? c.closeOne : c.closeSeveral, { n: String(owners), total });
}

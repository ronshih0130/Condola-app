import type { Locale } from "@/i18n";
import { expenseCategoryKey } from "@/components/ui";
import { makeT } from "@/i18n";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { fill, monthName, taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { moneyLabel } from "./format";
import type { CorrectionOverview, CorrectionPreview, TooMuch } from "./statement-corrections";

/** MGT-198-AC8, what the company's staff read. Only words: nothing here reads or stores anything. */

const zero = BigInt(0);
type Expense = { amount: string; owner: boolean; bill: boolean; currency: string };
export type CorrectionText = {
  /** On a reported expense, in place of today's hints. Null: no issued report holds it. */ reported: string | null; /** AC8n: in place of 「更正」. */ older: string | null;
  /** Under the amount, and in short in the list. */ line: string | null; short: string | null;
  history: string[];
  /** AC8i: one direction and one amount for each owner without a next report, until it is recorded. */
  settle: Array<{ text: string; button: string; ask: string; amount: string; ids: string[] }>;
  tell: string[]; settled: string[];
};

const helpers = (locale: Locale, currency: string) => {
  const c = expenseCorrectStaffCopy(locale), t = makeT(locale);
  const months = (list: string[]) => {
    const names = [...new Set(list)].sort().map(month => monthName(month, locale));
    if (names.length < 2) return names.join("");
    return names.slice(0, -1).join(locale === "en" ? ", " : "、") + (locale === "en" ? " and " : "和 ") + names[names.length - 1];
  };
  return { c, months, money: (minor: bigint | string) => moneyLabel(String(minor), currency, locale),
    abs: (minor: bigint) => moneyLabel(String(minor < zero ? -minor : minor), currency, locale),
    named: (name: string) => expenseCategoryKey(name) ? t(expenseCategoryKey(name)) : name,
    day: (value: string) => new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-TW", { year: "numeric", month: locale === "en" ? "short" : "numeric", day: "numeric", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`)) };
};

/** AC8n: nobody can tell what these reports really deducted. */
export const olderText = (list: string[], locale: Locale) => { const { c, months } = helpers(locale, "TWD"); return fill(c.older, { month: months(list) }); };

export function correctionText(expense: Expense, overview: CorrectionOverview | undefined, locale: Locale): CorrectionText {
  const { c, months, money, abs, day } = helpers(locale, expense.currency), { reported = [], older = [], steps = [], differences = [] } = overview ?? {};
  const who = (owner: boolean) => expense.bill ? owner ? c.company : c.owner : owner ? c.owner : c.manager;
  const last = steps[steps.length - 1];
  let line: string | null = null, short: string | null = null;
  if (last) {
    // A Taipower bill that the owner pays is stored as a correction to 0: only who pays it is said.
    const payer = last.nowOwner !== expense.owner, left = expense.bill && !last.nowOwner;
    const parts = [...!left && (last.now !== expense.amount || !payer) ? [{ text: fill(c.nowAmount, { amount: money(last.now) }), dated: c.dated }] : [],
      ...payer || left ? [{ text: fill(expense.bill ? c.nowPayer : c.nowBearer, { who: who(last.nowOwner) }), dated: c.since }] : []];
    const on = differences.filter(d => d.correctionId === last.id && !d.follows && !d.settled).flatMap(d => d.held ?? d.next ?? []);
    short = parts.map(part => part.text).join(c.join);
    line = parts.map(part => part.text + fill(part.dated, { date: day(last.on) })).join("") + (on.length ? fill(c.onReport, { months: months(on) }) : c.offReport);
  }
  const rows = [
    ...steps.flatMap((step, order) => {
      const values = { date: day(step.on), name: step.by, reason: step.reason }, moved = step.wasOwner !== step.nowOwner;
      const amounts = step.was !== step.now && !(expense.bill && moved);
      return [...amounts ? [{ on: step.on, order, text: fill(c.step, { ...values, was: money(step.was), now: money(step.now) }) }] : [],
        ...moved ? [{ on: step.on, order, text: fill(expense.bill ? c.stepPayer : c.stepBearer, { ...values, was: who(step.wasOwner), now: who(step.nowOwner) }) }] : []];
    }),
    ...differences.filter(d => d.follows).map(d => ({ on: d.on, order: steps.length, text: fill(c.version, { date: day(d.on), month: monthName(d.month, locale), amount: abs(BigInt(d.amount)) }) })),
  ].sort((a, b) => a.on < b.on ? -1 : a.on > b.on ? 1 : a.order - b.order);
  const waiting = differences.filter(d => !d.held && !d.next && !d.settled), settle: CorrectionText["settle"] = [], tell: string[] = [];
  for (const ownerId of new Set(waiting.map(d => d.ownerId))) {
    const mine = waiting.filter(d => d.ownerId === ownerId), total = mine.reduce((sum, d) => sum + BigInt(d.amount), zero), values = { owner: mine[0].owner, amount: abs(total) };
    if (total === zero) tell.push(fill(c.tellIt, values));
    else settle.push({ text: fill(total < zero ? c.returnIt : c.collectIt, values), button: total < zero ? c.recordReturn : c.recordCollect, ask: fill(total < zero ? c.askReturn : c.askCollect, values),
      amount: String(total), ids: mine.filter(d => d.amount !== "0").map(d => d.id) });
  }
  const done = differences.flatMap(d => d.settled ?? []);
  const settled = [...new Set(done.map(s => s.request))].map(request => {
    const all = done.filter(s => s.request === request), total = all.reduce((sum, s) => sum + BigInt(s.amount), zero);
    return fill(total < zero ? c.returned : c.collected, { amount: abs(total), date: day(all[0].on), name: all[0].by, note: all[0].note });
  });
  return { reported: reported.length ? fill(c.reported, { month: months(reported) }) : null, older: older.length ? olderText(older, locale) : null, line, short, history: rows.map(row => row.text), settle, tell, settled };
}

export type CalculatedText = { was: string | null; now: string; /** No report of the bill's own month is out: where it is deducted. */ counts: string | null; reports: Array<{ /** With several owners: whose report. */ owner: string | null; rows: Array<[string, string]>; notes: string[] }> };
/** 試算: 「屋主報表會怎麼變」 for each report the correction reaches. */
export function calculatedText(preview: CorrectionPreview, expenseId: string, locale: Locale): CalculatedText {
  const { c, money, abs, named } = helpers(locale, preview.currency);
  const reports = preview.reports.map(report => {
    // The next report takes this difference together with the ones already waiting for it.
    const month = monthName(report.month, locale), next = report.next && monthName(report.next, locale), net = BigInt(report.difference) + BigInt(report.waiting);
    const change = net === zero ? c.none : fill(next ? net < zero ? c.back : c.more : net < zero ? c.giveBack : c.collect, { amount: abs(net) });
    const rows: Array<[string, string]> = [[fill(c.deducted, { month }), money(report.deducted)], [c.target, money(report.target)], [next ? fill(c.next, { month: next }) : c.difference, change]];
    const notes = [...report.several ? [c.total] : [],
      ...report.freed.map(f => fill(c.room, { month, what: named(f.name), amount: money(f.amount) })),
      ...!next ? [fill(net === zero ? c.tellIt : net < zero ? c.returnIt : c.collectIt, { owner: report.owner, amount: abs(net) })]
        : net === zero ? [fill(c.nothing, { month, amount: money(report.deducted) })] : [fill(c.moves, { month, next })],
      ...next && net > zero ? [c.cap] : [],
      ...report.costs.filter(cost => cost.open !== "0" && (cost.id === expenseId || report.freed.some(f => f.id === cost.id))).map(cost => fill(c.open, { what: named(cost.name), amount: money(cost.open) }))];
    return { owner: preview.reports.length > 1 ? report.owner : null, rows, notes };
  });
  const tc = taipowerCopy(locale), { counts } = preview;
  return { was: preview.was && money(preview.was.amount), now: money(preview.amount), reports,
    counts: counts ? fill(counts.in > counts.own ? tc.countsLater : tc.counts, { m: monthName(counts.own, locale), m2: monthName(counts.in, locale) }) : null };
}

/** AC8k: before a corrected report is issued that deducts too much because an expense on it was corrected earlier. */
export const tooMuchText = (found: TooMuch, locale: Locale) => {
  const { c, abs, named } = helpers(locale, found.currency), next = found.next && monthName(found.next, locale);
  return fill(next ? c.tooMuch : c.tooMuchReturn, { amount: abs(BigInt(found.amount)), what: found.expenses.map(named).join(c.and), owner: found.owner, next: next ?? "" });
};

/** An expense that a report about to be issued can't deduct in full (MGT-198-AC5). */
export type LeftOver = { property: string; unit: string | null; name: string; bill: boolean; assessed: string; applied: string; open: string };
/** On the preview, for staff: one sentence for each such expense, and why. */
export const leftOverText = (rows: LeftOver[], currency: string, locale: Locale) => {
  const { c, money, named } = helpers(locale, currency);
  return rows.map(row => fill(row.bill ? c.leftBill : c.leftExpense, { place: [row.property, row.unit].filter(Boolean).join(locale === "en" ? " " : ""), what: named(row.name), total: money(row.assessed), deducted: money(row.applied), left: money(row.open) }) + (locale === "en" ? " " : "") + c.leftWhy);
};

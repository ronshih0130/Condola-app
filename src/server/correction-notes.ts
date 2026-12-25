import { expenseCategoryKey } from "@/components/ui";
import { makeT, type Locale } from "@/i18n";
import { expenseCorrectionCopy } from "@/i18n/lanes/brand-v3-expense-correction";
import { costName, statementSignedMoney } from "./statement-format";

/**
 * MGT-198-AC8h: what a report stores with each difference of an earlier report, so that its sentences never change afterwards.
 * Amounts are minor units. Only what the owner may read: never the staff's reason.
 */
export type CorrectionNote = {
  /** The earlier report, YYYY-MM. */ month: string;
  /** The same number for every correction of one expense on one earlier report. */ expense: number;
  /** The order the corrections were made in. */ order: number;
  /** It follows a new version of the earlier report, not a correction by staff (AC8k). */ follows: boolean;
  was: string; wasOwner: boolean; now: string; nowOwner: boolean;
  /** An earlier report of this owner already said that they bear this expense. */ readBefore: boolean;
  /** What that month should have deducted in all, this difference, and what was given back before it. */ target: string; difference: string; returned: string; /** Some of that was returned by staff themselves, not on a report. */ byHand: boolean;
  property: string; unit: string; company: string;
  /** First and last day of a Taipower bill. */ bill: [string, string] | null;
  /** Other expenses of that month that get the room this one leaves. */ others: Array<{ name: string | null; amount: string }>;
};
export type CorrectionLine = { description: string | null; amount: string; /** What this report should take of it. */ due?: string; correction?: CorrectionNote; /** Only the owner's part of a cost that is split. */ ownerPart?: boolean };

const zero = BigInt(0);
const sum = <T>(rows: readonly T[], amount: (row: T) => string | bigint) => rows.reduce((total, row) => total + BigInt(amount(row)), zero);
const groups = <T, K>(rows: readonly T[], key: (row: T) => K) => [...rows.reduce((map, row) => map.set(key(row), [...map.get(key(row)) ?? [], row]), new Map<K, T[]>()).values()];

/** The one line 「更正之前的支出」 of a report, with a sentence for each correction in it. Null when the owner has nothing to read. */
export function correctionRow(lines: readonly CorrectionLine[], currency: string, locale: Locale): { label: string; amount: string; notes: string[] } | null {
  const held = lines.filter((line): line is CorrectionLine & { correction: CorrectionNote } => Boolean(line.correction))
    .sort((a, b) => a.correction.order - b.correction.order);
  if (!held.length) return null;
  const copy = expenseCorrectionCopy(locale), t = makeT(locale), gap = locale === "en" ? " " : "";
  const money = (minor: bigint) => statementSignedMoney(minor, currency, locale);
  const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);
  const named = (text: string | null) => { const name = text?.trim(); return !name ? t("i_tenant_hidden") : expenseCategoryKey(name) ? t(expenseCategoryKey(name)) : name; };
  const day = (value: string) => new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-TW", locale === "en" ? { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" } : { month: "numeric", day: "numeric", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));
  const month = (value: string) => locale === "en" ? new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(`${value}-01T00:00:00Z`)) : String(Number(value.slice(5)));

  const notes = groups(held, line => line.correction.month).flatMap(rows => {
    const last = rows[rows.length - 1].correction, when = month(last.month), typed = rows.filter(row => !row.correction.follows);
    let simple = zero;
    // One sentence per expense: from the amount the owner last read to the latest one.
    const sentences = groups(typed, row => row.correction.expense).flatMap(steps => {
      const { was, wasOwner, property, unit, bill, company } = steps[0].correction, { now, nowOwner } = steps[steps.length - 1].correction;
      const before = wasOwner ? BigInt(was) : zero, after = nowOwner ? BigInt(now) : zero;
      simple += after - before;
      if (before === after) return [];
      const values = { month: when, place: [property, unit].filter(Boolean).join(gap), what: named(steps[0].description), company, from: bill ? day(bill[0]) : "", to: bill ? day(bill[1]) : "" };
      const text = !nowOwner ? fill(bill ? copy.billOwner : copy.company, { ...values, amount: money(before) })
        : !wasOwner ? fill(steps[0].correction.readBefore ? bill ? copy.billCompanyAgain : copy.ownerAgain : bill ? copy.billCompany : copy.owner, { ...values, amount: money(after) })
        : fill(bill ? copy.bill : copy.any, { ...values, was: money(before), now: money(after) });
      const taken = sum(steps, step => step.amount), due = sum(steps, step => step.due ?? step.amount);
      return [taken < due ? text + gap + fill(copy.part, { amount: money(taken) }) : text];
    });
    // The month's own sentence, when its difference isn't simply the right amounts less the old ones.
    const difference = sum(rows, row => row.correction.difference);
    if (difference === simple) return sentences;
    const returned = BigInt(rows[0].correction.returned), right = BigInt(last.target);
    const values = { month: when, deducted: money(right - difference), right: money(right), amount: money(-difference), returned: returned > zero ? fill(rows[0].correction.byHand ? copy.returnedByHand : copy.returned, { amount: money(returned) }) : "" };
    if (rows.some(row => row.correction.follows) && difference < zero) return [...sentences, fill(copy.version, values)];
    if (difference === zero) return withLast(sentences, fill(copy.same, values), gap);
    const others = new Map<string, bigint>();
    for (const { correction } of rows) for (const other of correction.others) others.set(named(other.name), (others.get(named(other.name)) ?? zero) + BigInt(other.amount));
    return withLast(sentences, [fill(copy.total, values), ...[...others].map(([what, amount]) => fill(copy.room, { what, amount: money(amount) }))].join(gap), gap);
  });
  const amount = sum(held, line => line.amount);
  return notes.length || amount !== zero ? { label: copy.line, amount: String(amount), notes } : null;
}
/** With one correction in the month its second sentence follows the first one; with several it stands on its own. */
const withLast = (sentences: string[], text: string, gap: string) => sentences.length === 1 ? [sentences[0] + gap + text] : [...sentences, text];

/** For a list without headings: the corrections as one row, and every other line as it is. */
export function withCorrectionRow<T extends CorrectionLine>(lines: readonly T[], currency: string, locale: Locale): Array<T & { notes?: string[] }> {
  const row = correctionRow(lines, currency, locale), first = lines.find(line => line.correction);
  const other = lines.filter(line => !line.correction).map(line => line.ownerPart ? { ...line, description: costName(line.description?.trim() || makeT(locale)("i_expenses"), line, locale) } : line);
  return row && first ? [...other, { ...first, correction: undefined, description: row.label, amount: row.amount, notes: row.notes }] : other;
}

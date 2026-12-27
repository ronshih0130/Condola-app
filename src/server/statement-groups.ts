import { chargeKey, expenseCategoryKey } from "@/components/ui";
import { makeT, type Locale } from "@/i18n";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { feeReturnedAfter, feeReturnedName, feeReturnedText, settledName, type SettledLine } from "@/i18n/lanes/brand-v3-settled-report";
import { correctionRow, withCorrectionRow, type CorrectionNote } from "./correction-notes";
import { percentText } from "./owner-fee-rules";
import type { StatementCalculation } from "./statement-calculation";
import { costName, isS3Statement, statementSignedMoney } from "./statement-format";
import { settledLines } from "./statement-settled";

export { withCorrectionRow };

/** A charge's own name. Rent, deposit and electricity have one name each; a line stored with only its type takes the type's name. */
export function chargeName(line: { charge_type?: string; description: string }, locale: Locale) {
  const type = line.charge_type ?? "";
  return ["rent", "deposit", "utility"].includes(type) || type && (!line.description.trim() || line.description === type)
    ? makeT(locale)(chargeKey(type)) : line.description;
}

/** One row below the total. `date` is the day of a cost, `under` a sentence that explains the row. */
export type StatementRow = SettledLine & { line_type: string; description: string | null; amount: string; date?: string | null; under?: string;
  /** MGT-198-AC8h: a correction of an earlier report. All of them become one row. */ correction?: CorrectionNote; due?: string;
  /** MGT-218-AC3: only the owner's part of a cost that is split. */ ownerPart?: boolean };
/** How the report's own fee was set: as stored for an issued report, as calculated for a preview. */
export type StatementTerms = { calculationPolicy?: string | null; feeKind?: string | null; feePercentBp?: string | null;
  feeHybridMode?: string | null; feeFixedMinor?: string | null; currency?: string;
  /** MGT-213-AC5: less than the full fee was deducted. Null when the report did not store it. */ feeLimited?: boolean | null;
  /** MGT-236-AC15: what came back of an earlier fee that had other terms. */ feeReturned?: string | null };
type Calculated = Pick<StatementCalculation, "propertyAmounts" | "fee" | "rule" | "expenses" | "corrections" | "settled">;

/** MGT-243: a percentage and a fixed amount added together. */
export const hasFeeParts = (rule: Calculated["rule"]) => rule?.kind === "hybrid" && rule.hybrid_mode === "fixed_plus_percent";

/** The fee's row with both parts, and what came back of an earlier fee (MGT-236-AC15). Null when the report doesn't have both parts. */
export function combinedFeeLabel(terms: StatementTerms, locale: Locale) {
  const both = terms.feeKind === "hybrid" && terms.feeHybridMode === "fixed_plus_percent"
    && /^\d+$/.test(terms.feePercentBp ?? "") && /^\d+$/.test(terms.feeFixedMinor ?? "");
  if (!both) return null;
  const fee = ownerFeeCopy(locale), share = fee.ofRent.replace("{n}", percentText(Number(terms.feePercentBp)));
  const money = (minor: string) => statementSignedMoney(minor, terms.currency ?? "TWD", locale);
  const row = fee.bothRow.replace("{share}", share).replace("{amount}", () => money(terms.feeFixedMinor!));
  return BigInt(terms.feeReturned ?? "0") ? feeReturnedAfter(row, money(terms.feeReturned!), locale) : row;
}

/** The rows a report is issued with. The preview takes them from here too, so staff check what the owner will see. */
export function statementLines(calc: Calculated) {
  const lines: Array<{ line_type: "rent" | "other_income" | "management_fee" | "expense"; description: string; amount: string;
    property_id: string | null; expense_id?: string; receipt_file_id?: string | null; date?: string; difference_id?: string; due?: string; correction?: CorrectionNote; ownerPart?: true } & SettledLine> = [];
  // MGT-236-AC7: what a move-out settlement adds has a row of its own.
  const settled = settledLines(calc.settled ?? []), apart = (id: string, kind: string) => settled.reduce((sum, row) => row.property_id === id && row.settled === kind ? sum + row.amount : sum, BigInt(0));
  for (const b of calc.propertyAmounts) {
    const rent = b.rent - apart(b.propertyId, "rent"), utility = b.utility - apart(b.propertyId, "utility"), other = b.other - apart(b.propertyId, "other");
    if (rent) lines.push({ line_type: "rent", property_id: b.propertyId, description: b.name, amount: String(rent) });
    if (utility) lines.push({ line_type: "other_income", property_id: b.propertyId, description: "電費", amount: String(utility) });
    if (other) lines.push({ line_type: "other_income", property_id: b.propertyId, description: b.name, amount: String(other) });
    for (const row of settled) if (row.property_id === b.propertyId)
      lines.push({ line_type: row.settled === "rent" ? "rent" : "other_income", property_id: b.propertyId, description: b.name, amount: String(row.amount), settled: row.settled, month: row.month });
  }
  if (calc.fee) lines.push({ line_type: "management_fee", property_id: null, description: calc.rule?.name ?? "fee", amount: String(calc.fee) });
  for (const e of calc.expenses) {
    lines.push({ line_type: "expense", description: e.description?.trim() || e.category, amount: String(e.applied),
      property_id: e.property_id, expense_id: e.id, receipt_file_id: e.receipt_file_id, date: e.incurred_on, ...(e.ownerPart ? { ownerPart: true } : {}) });
  }
  // MGT-198-AC8. The expense belongs to the earlier report, so its id isn't stored as one of this report's. A home the owner no longer has
  // isn't this report's either: with it the owner couldn't open the report (app.statement_document).
  const homes = new Set(calc.propertyAmounts.map(p => p.propertyId));
  const corrections = calc.corrections ?? [], same = (c: (typeof corrections)[number]) => `${c.reported_id} ${c.expense_id}`;
  // By number, not by date: the sentences go from the first amount to the latest one.
  const made = [...corrections].sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1);
  for (const c of corrections) {
    lines.push({ line_type: "expense", description: c.description?.trim() || c.category, amount: String(c.applied),
      property_id: homes.has(c.property_id) ? c.property_id : null, date: c.incurred_on, difference_id: c.id, due: String(c.assessed), correction: {
        month: c.reported_month.slice(0, 7), expense: made.findIndex(x => same(x) === same(c)), order: made.indexOf(c), follows: c.follows,
        was: c.was_minor, wasOwner: c.was_bill_to === "owner", now: c.now_minor, nowOwner: c.now_bill_to === "owner", readBefore: c.read_before,
        target: c.target_minor, difference: c.difference_minor, returned: c.returned_minor, byHand: c.returned_by_hand, property: c.property_name, unit: c.unit_label, company: c.company,
        bill: c.bill_start && c.bill_end ? [c.bill_start, c.bill_end] : null, others: c.others } });
  }
  return lines;
}

/** The terms of a preview, as issuing would store them. */
export const calculatedTerms = (calc: Pick<StatementCalculation, "calculationPolicy" | "rule" | "feeOffset" | "currency" | "feeReturned">): StatementTerms => ({
  currency: calc.currency,
  calculationPolicy: calc.calculationPolicy, feeKind: calc.rule?.kind, feePercentBp: calc.rule?.percent_bp?.toString(),
  ...(hasFeeParts(calc.rule) && { feeHybridMode: calc.rule?.hybrid_mode, feeFixedMinor: calc.rule?.fixed_amount_minor }),
  feeLimited: calc.feeOffset.applied < calc.feeOffset.assessed, feeReturned: calc.feeReturned,
});

/** The older calculations call two lines of the sum something else than the headings below it. With headings both have the same name. */
export const sumName = <K extends string>(key: K) => key === "i_rent_received" ? "i_charge_rent" : key === "i_expenses" ? "i_stmt_advances" : key;

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/**
 * MGT-213-AC1/AC2: the rows under headings, in the order of the sum above them. Preview, finished report and PDF all read this.
 * Electricity and other charges fit none of the three adopted headings: they keep the name of their own line in the sum.
 */
export function statementGroups(lines: readonly StatementRow[], terms: StatementTerms, locale: Locale) {
  const t = makeT(locale), fee = ownerFeeCopy(locale);
  // MGT-236-AC15. With a fixed fee of 0 there is no fee of this report's own: nothing but what comes back.
  const returned = BigInt(terms.feeReturned ?? "0"), back = returned ? statementSignedMoney(returned, terms.currency ?? "TWD", locale) : null;
  const onlyBack = (line: StatementRow) => back !== null && (!terms.feeKind || terms.feeKind === "fixed") && BigInt(line.amount) + returned === BigInt(0);
  const both = combinedFeeLabel(terms, locale);
  const label = (line: StatementRow) => {
    const named = settledName(line, locale);
    if (named) return named;
    const { line_type, description } = line;
    const text = description?.trim() ?? "";
    if (line_type === "management_fee") {
      if (both) return both;
      if (terms.feeKind === "percent" && /^\d+$/.test(terms.feePercentBp ?? "")) {
        const percent = percentText(Number(terms.feePercentBp));
        return back ? feeReturnedText(back, percent, locale) : fee.ofRent.replace("{n}", percent);
      }
      if (onlyBack(line)) return feeReturnedName(locale);
      if (terms.feeKind === "fixed") return fee.fixed;
      // A minimum, the greater of two, or a report from before the two parts were named: it keeps the name of its rule.
      return text && text !== "fee" ? text : t("i_fee");
    }
    // A cost without a description was stored with its category.
    if (line_type === "expense") return costName(text ? expenseCategoryKey(text) ? t(expenseCategoryKey(text)) : text : t("i_expenses"), line, locale);
    if (line_type === "other_income" && text === "電費") return t(chargeKey("utility"));
    return text || t("i_expenses");
  };
  const groups = [
    ["rent", t("i_charge_rent")],
    ["other_income", t(isS3Statement(terms.calculationPolicy) ? "i_stmt_collected_charges" : "i_other_income")],
    ["management_fee", lines.reduce((sum, line) => line.line_type === "management_fee" ? sum + BigInt(line.amount) : sum, BigInt(0)) < BigInt(0) ? feeReturnedName(locale) : t("i_fee")],
    ["expense", t("i_stmt_advances")],
  ] as const;
  // MGT-213-AC5: a fee of which nothing was deducted has no stored row. It still stands there, with the reason. MGT-236-AC15: so does one
  // that is 0 because as much comes back as is charged.
  const all = (both || terms.feeLimited || back) && !lines.some(line => line.line_type === "management_fee")
    ? [...lines, { line_type: "management_fee", description: null, amount: "0" }] : lines;
  const under = (line: StatementRow) => {
    if (line.under || line.line_type !== "management_fee") return line.under;
    const less = back && !both && terms.feeKind !== "percent" && !onlyBack(line) ? feeReturnedText(back, null, locale) : "";
    return [less, terms.feeLimited ? fee.limited : ""].filter(Boolean).join(locale === "en" ? ". " : "。") || undefined;
  };
  return groups.flatMap(([key, heading]) => {
    const rows: Array<{ label: string; date: string | null; amount: string; under?: string; notes?: string[] }> = all
      .filter(line => line.line_type === key && !line.correction && (key !== "expense" || BigInt(line.amount) !== BigInt(0)))
      .map(line => ({ label: label(line), date: key === "expense" ? line.date ?? null : null, amount: line.amount, ...(under(line) ? { under: under(line) } : {}) }));
    rows.sort((a, b) => compare(a.date ?? "9", b.date ?? "9") || compare(a.label, b.label) || compare(a.amount, b.amount));
    const corrected = key === "expense" ? correctionRow(all, terms.currency ?? "TWD", locale) : null;
    if (corrected) rows.push({ ...corrected, date: null });
    return rows.length ? [{ key, heading, rows }] : [];
  });
}

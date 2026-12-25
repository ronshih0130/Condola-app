import { expenseCategoryKey } from "../components/ui";
import { makeT, type Locale } from "../i18n";
import { incomeReportCopy } from "../i18n/lanes/brand-v3-report";
import type { IncomeReportLine } from "./b3-income-report";
import { chargeName } from "./statement-groups";

/** What a row is and what it is for. MGT-128-AC8: a charge has the name it has on the owner's report, an expense without a description that of its category.
 *  MGT-198-AC8m: a correction of an earlier expense stands among the expenses and says so. */
export function reportName({ kind, item: stored, itemType }: Pick<IncomeReportLine, "kind" | "item" | "itemType">, locale: Locale) {
  const c = incomeReportCopy(locale), category = kind === "expense" || kind === "expenseCorrection" ? expenseCategoryKey(itemType ?? "") : null;
  const item = category === null ? chargeName({ charge_type: itemType ?? "", description: stored }, locale) : category ? makeT(locale)(category) : stored;
  return kind === "expenseCorrection" ? { section: c.expense, item: c.correction.replace("{description}", () => item) } : { section: c[kind], item };
}
/** This schema uses hundredths for money. Do not pass bigint amounts through Number. */
export function reportMajor(minor: string) {
  const value = BigInt(minor), magnitude = value < BigInt(0) ? -value : value;
  return `${value < BigInt(0) ? "-" : ""}${magnitude / BigInt(100)}.${(magnitude % BigInt(100)).toString().padStart(2, "0")}`;
}
export function reportMoney(minor: string, currency: string, locale: Locale) {
  const value = BigInt(minor), magnitude = value < BigInt(0) ? -value : value;
  const whole = new Intl.NumberFormat(locale === "en" ? "en-US" : "zh-TW").format(magnitude / BigInt(100));
  const fraction = magnitude % BigInt(100);
  const symbol = currency === "TWD" ? "NT$" : `${currency} `;
  return `${value < BigInt(0) ? "−" : ""}${symbol}${whole}${fraction || currency !== "TWD" ? `.${fraction.toString().padStart(2, "0")}` : ""}`;
}
/** A correction says which way it goes, also when it adds. */
export const reportDifference = (minor: string, currency: string, locale: Locale) => `${BigInt(minor) > BigInt(0) ? "+" : ""}${reportMoney(minor, currency, locale)}`;

import type { Locale } from "../index";
import { addDays } from "../../server/money";
import { BILL_DAYS, dayName, periodEnds, type BillPeriod } from "../../lib/bill-period";
import { fill } from "./brand-v3-taipower";

/** MGT-198-AC4c (CoS and Design, 2026-12-24): the bill's first and last day in 電費登記, and days that are registered already. */
const zh = {
  help: "請依台電帳單填寫。兩個月的帳單，請填寫完整的起訖日。",
  order: "帳單訖日不能早於帳單起日，請重新選擇。",
  long: "帳單期間最長為 {n} 天，請確認起訖日。",
  // The first days are registered. even: 平均分攤. meter: 分表 or 依電表度數, no bill entered for those days, the company pays. rest: the same with a bill. owner: the owner pays Taipower.
  even: "{from} 至 {to} 的電費已登記。請將帳單起日改為 {next}，並只填寫尚未登記的帳單金額。",
  meter: "{from} 至 {to} 的電費已登記。請將帳單起日改為 {next}，帳單金額留空。登記後，請用「記入台電帳單」記入整張帳單。",
  rest: "{from} 至 {to} 的電費已登記。請將帳單起日改為 {next}，帳單金額留空。登記後，請用「記入台電帳單」記入尚未記入的金額。",
  owner: "{from} 至 {to} 的電費已登記。請將帳單起日改為 {next}。",
  later: "{from} 至 {to} 的電費已登記。請調整帳單起訖日，避開已登記的日期。",
  all: "此期間的電費已登記。如需修改，請更正原登記。",
  billTaken: "這個單位 {from} 至 {to} 的台電帳單已記入。請將帳單起日改為 {next}，並只填寫尚未記入的金額。如果是另一個電表的帳單，請用「新增支出」記入。",
};
const en: typeof zh = {
  help: "Copy the days from the Taipower bill. If it covers two months, enter the whole period.",
  order: "The last day can't be before the first. Please choose again.",
  long: "A bill can cover at most {n} days. Please check both days.",
  even: "Electricity from {from} to {to} is already registered. Please change the first day to {next}, and enter only the part of the bill that isn't registered yet.",
  meter: "Electricity from {from} to {to} is already registered. Please change the first day to {next} and leave the bill amount empty. Then enter the whole bill with \"Enter Taipower bill\".",
  rest: "Electricity from {from} to {to} is already registered. Please change the first day to {next} and leave the bill amount empty. Then enter what isn't recorded yet with \"Enter Taipower bill\".",
  owner: "Electricity from {from} to {to} is already registered. Please change the first day to {next}.",
  later: "Electricity from {from} to {to} is already registered. Please choose days that aren't registered yet.",
  all: "Electricity for this period is already registered. To change it, please correct that registration.",
  billTaken: "This unit already has a Taipower bill for {from} to {to}. Please change the first day to {next}, and enter only the amount that isn't recorded yet. If it is for another meter, use \"Add expense\".",
};
export const billDaysCopy = (locale: Locale): typeof zh => locale === "en" ? en : zh;

/** Days of a bill that are registered already. first: from its first day on; later: only further in; all: every one of them. */
export type TakenDays = { kind: "first" | "later" | "all"; days: BillPeriod };
/** How the rest of the bill is entered, once its first days are registered. */
export type RestOfBill = "even" | "meter" | "rest" | "owner";

const named = (text: string, days: BillPeriod, locale: Locale) => fill(text, { ...periodEnds(days, locale), next: dayName(addDays(days.end, 1), locale) });
export const takenDaysText = (locale: Locale, taken: TakenDays, rest: RestOfBill): string => {
  const c = billDaysCopy(locale);
  return taken.kind === "all" ? c.all : named(taken.kind === "first" ? c[rest] : c.later, taken.days, locale);
};
/** 「記入台電帳單」, when a bill for the first days is entered already. */
export const takenBillText = (locale: Locale, days: BillPeriod) => named(billDaysCopy(locale).billTaken, days, locale);
export const longBillText = (locale: Locale) => fill(billDaysCopy(locale).long, { n: String(BILL_DAYS) });

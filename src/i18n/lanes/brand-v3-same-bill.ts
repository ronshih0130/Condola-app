import type { Locale } from "../index";
import { periodEnds, type BillPeriod } from "../../lib/bill-period";
import { fill } from "./brand-v3-taipower";

/** MGT-198-AC7 (CoS and Design, 2026-12-24): before an expense is saved that may be the Taipower bill again. A warning, never a refusal. */
const zh = {
  company: "這個物件 {from} 至 {to} 的台電帳單已記入 {amount}。如果此筆支出是同一張台電帳單，請只記入尚未記入的金額，避免重複向屋主扣款。",
  owner: "這個物件的台電帳單由屋主繳。如果這是台電帳單，記成支出會讓屋主多付一次。",
  again: "你剛才已記入一筆相同的支出：{date}，{amount}。如果是同一筆，請勿再次記入，避免重複扣款。",
  leave: "不記入", keep: "這是另一筆，仍要記入",
};
const en: typeof zh = {
  company: "This property's Taipower bill for {from} to {to} is already recorded: {amount}. If this expense is the same Taipower bill, enter only the amount that isn't recorded yet, so that the owner isn't charged twice.",
  owner: "The owner pays this property's Taipower bill. If this is that bill, entering it as an expense makes the owner pay twice.",
  again: "You just recorded the same expense: {date}, {amount}. If this is that one, don't add it again, so that it isn't charged twice.",
  leave: "Don't add", keep: "This is a different one, add it",
};
export const sameBillCopy = (locale: Locale): typeof zh => locale === "en" ? en : zh;
export const sameBillText = (locale: Locale, bill: { days: BillPeriod; amount: string } | "owner") => bill === "owner" ? sameBillCopy(locale).owner
  : fill(sameBillCopy(locale).company, { ...periodEnds(bill.days, locale), amount: bill.amount });
/** 2026-12-25: the same person recorded the same expense a moment ago, for example because the answer was lost. */
export const sameExpenseText = (locale: Locale, of: { date: string; amount: string }) => fill(sameBillCopy(locale).again, of);

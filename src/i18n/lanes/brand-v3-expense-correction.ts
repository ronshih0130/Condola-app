import type { Locale } from "../index";

// MGT-198-AC8h (adopted with all strings, CoS 2026-12-23), hub 07-brand/brand-3.0-1113/stories.md. What the owner reads. Amounts come with their sign for the currency.
const copy = {
  "zh-TW": {
    line: "更正之前的支出",
    any: "更正 {month} 月的支出：{place}，{what}，原為 {was}，應為 {now}。",
    bill: "更正{place}的台電帳單（{from}至{to}）：原為 {was}，應為 {now}。",
    company: "更正 {month} 月的支出：{place}，{what} {amount}，由{company}負擔，不應扣除。",
    owner: "更正 {month} 月的支出：{place}，{what} {amount}，由你負擔，之前沒有扣除。",
    ownerAgain: "更正 {month} 月的支出：{place}，{what} {amount}，改回由你負擔。",
    billOwner: "更正{place}的台電帳單（{from}至{to}）：帳單由你繳納，不應扣除 {amount}。",
    billCompany: "更正{place}的台電帳單（{from}至{to}）：{amount} 由{company}先繳，之前沒有扣除。",
    billCompanyAgain: "更正{place}的台電帳單（{from}至{to}）：改回由{company}先繳 {amount}。",
    part: "這份報表扣 {amount}。",
    total: "{month} 月的支出合計已扣 {deducted}{returned}，應扣 {right}。",
    room: "其中包含「{what}」先前未扣的 {amount}。",
    same: "{month} 月的支出合計只扣了 {deducted}{returned}，沒有多扣，所以這份報表的金額不變。",
    version: "{month} 月的報表更正後，支出合計已扣 {deducted}{returned}，應扣 {right}，因此加回 {amount}。",
    returned: "（已減去之前加回的 {amount}）",
    returnedByHand: "（已減去之前退還的 {amount}）",
  },
  en: {
    line: "Correction of earlier expenses",
    any: "Correction of a {month} expense: {place}, {what}, was {was}, should be {now}.",
    bill: "Correction of the Taipower bill for {place} ({from} to {to}): was {was}, should be {now}.",
    company: "Correction of a {month} expense: {place}, {what}, {amount}. {company} bears it, so it shouldn't have been deducted.",
    owner: "Correction of a {month} expense: {place}, {what}, {amount}. You bear it, and it wasn't deducted before.",
    ownerAgain: "Correction of a {month} expense: {place}, {what}, {amount}. You bear it after all.",
    billOwner: "Correction of the Taipower bill for {place} ({from} to {to}): you pay it yourself, so {amount} shouldn't have been deducted.",
    billCompany: "Correction of the Taipower bill for {place} ({from} to {to}): {company} paid {amount} first, and it wasn't deducted before.",
    billCompanyAgain: "Correction of the Taipower bill for {place} ({from} to {to}): {company} paid {amount} first after all.",
    part: "This report deducts {amount}.",
    total: "Expenses for {month}: {deducted} deducted in total{returned}; it should have been {right}.",
    room: "This includes {amount} of \"{what}\" that wasn't deducted before.",
    same: "Expenses for {month}: only {deducted} was deducted in total{returned}. That wasn't too much, so this report's amount doesn't change.",
    version: "After the {month} report was corrected, {deducted} of expenses was deducted in total{returned}; it should have been {right}, so {amount} is added back.",
    returned: " (after the {amount} already added back)",
    returnedByHand: " (after the {amount} already returned)",
  },
};
export const expenseCorrectionCopy = (locale: Locale) => copy[locale];

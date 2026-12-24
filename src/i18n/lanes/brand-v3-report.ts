import type { Locale } from "../index";

// R1-RPT / MGT-128 approved 2026-11-14 19:02 PT. Empty copy retains shipped
// i_report_empty (P52: the row does not approve a replacement sentence).
const copy = {
  "zh-TW": {
    title: "收支報表", lead: "{period} 收入 {income}，支出 {expense}，淨額 {net}。",
    hint: "收入為本期已確認的繳款，不含押金與預繳後續期間的款項。支出為本期已確認的支出，含屋主與管理方負擔的部分。", separate: "另外列", deposit: "押金",
    earlyRent: "預收租金",
    earlyRentHeading: "另外列：預收租金",
    prepayment: "預付",
    serviceMonth: "服務月份", serviceMonthHint: "服務月份以帳單期間起日為準，在包含該起日的期間才算收入。",
    lease: "租約", paidOn: "付款日期", section: "區塊",
    // MGT-198-AC8m (adopted 2026-12-23): a corrected expense of an earlier month.
    correction: "更正：{description}", corrections: "支出包含先前支出的更正，合計 {amount}。",
    tax: "這是已記錄收支的整理，不是稅務證明，也不幫你算稅",
    period: "期間", source: "查來源", empty: "這個範圍沒有物件。",
    failed: "資料載入失敗", retry: "再試一次", date: "日期", item: "項目", amount: "金額",
    property: "物件", owner: "屋主", currency: "幣別", income: "收入", expense: "支出", net: "淨額",
    total: "合計", export: "匯出 CSV", next: "下一頁", back: "返回第一頁", sourceId: "來源",
  },
  en: {
    title: "Income and expenses", lead: "{period} Income {income}, expenses {expense}, net {net}.",
    hint: "Confirmed records only. Security deposits and prepayments are listed separately, outside income.",
    separate: "Listed separately", deposit: "Security deposits",
    earlyRent: "Rent received in advance", earlyRentHeading: "Listed separately: rent received in advance", prepayment: "Prepayments",
    serviceMonth: "Service month", serviceMonthHint: "The service month is defined by the bill period start date. Rent received in advance is income in the period containing that date.",
    lease: "Lease", paidOn: "Payment date", section: "Section",
    correction: "Correction: {description}", corrections: "Expenses include corrections of earlier expenses, {amount} in total.",
    tax: "This summarizes recorded income and expenses. It is not tax documentation and does not calculate your taxes.",
    period: "Period", source: "View source", empty: "No properties in this view.",
    failed: "Could not load data", retry: "Try again", date: "Date", item: "Item", amount: "Amount",
    property: "Property", owner: "Owner", currency: "Currency", income: "Income", expense: "Expenses", net: "Net",
    total: "Total", export: "Export CSV", next: "Next page", back: "Back to first page", sourceId: "Source",
  },
};
export const incomeReportCopy = (locale: Locale) => copy[locale];

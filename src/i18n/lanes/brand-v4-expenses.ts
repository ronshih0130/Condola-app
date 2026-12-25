import type { Locale } from "../index";

/** Brand 4.0 支出 (hub wave6 `po-exp*`, `po-one*`). Every other word is 3.0's. English is a draft. */
const copy = {
  "zh-TW": { waiting: (n: number) => `${n} 筆支出尚未確認`, expense: "支出", change: "修改", changeFilter: "修改篩選", clearFilter: "清除篩選", editTitle: "修改支出", source: "來源",
    noResult: "找不到符合的結果", month: (year: number | null, month: number) => `${year === null ? "" : `${year} 年 `}${month} 月`,
    hint: "已核准與已記帳、且由屋主負擔的支出，會出現在屋主月報表。草稿、已送出、已退回與已作廢不會。" },
  en: { waiting: (n: number) => n === 1 ? "1 expense not confirmed yet" : `${n} expenses not confirmed yet`, expense: "Expense", change: "Edit", changeFilter: "Change filter", clearFilter: "Clear filter", editTitle: "Edit expense", source: "Source",
    noResult: "Nothing matches", month: (year: number | null, month: number) => new Intl.DateTimeFormat("en-US", { month: "long", ...(year === null ? {} : { year: "numeric" }), timeZone: "UTC" }).format(new Date(Date.UTC(year ?? 2000, month - 1, 1))),
    hint: "Approved and posted expenses that the owner bears appear on the owner's monthly report. Drafts, submitted, returned and voided ones don't." },
};
export const brandV4ExpensesCopy = (locale: Locale) => copy[locale];

/** 2026-12-05 as 2026/12/5, the way the drawings write a day. */
export const slashDay = (day: string) => day.replace(/^(\d{4})-0?(\d{1,2})-0?(\d{1,2})$/, "$1/$2/$3");

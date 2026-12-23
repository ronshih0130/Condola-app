import type { Locale } from "../index";

/** MGT-198 (Ron 2026-12-22, wording adopted by the CoS). {m} and {m2} are month names from monthName(). */
const zh = {
  section: "電費", question: "台電帳單由誰繳？", company: "公司", owner: "屋主", unset: "未設定", change: "修改", save: "儲存", cancel: "取消", saving: "處理中…",
  companyEffect: "報表加上租客繳的電費，扣除整張台電帳單。", ownerEffect: "報表只加上租客繳的電費，不扣台電帳單。",
  missing: "請選擇台電帳單由誰繳。", changeNote: "只影響之後登記的電費，已登記的不變。",
  title: "屋主報表會怎麼變", tenants: "租客應繳的電費", deduct: "扣除台電帳單", bears: "全部收到後，屋主負擔", gains: "全部收到後，屋主多收",
  bill: "台電帳單", notDeducted: "不扣，由屋主繳", notEntered: "尚未記入",
  counts: "台電帳單扣在 {m}的報表。租客的電費由公司收到後，加在繳款的那個月。", countsLater: "{m}的報表已產生，台電帳單會扣在 {m2}的報表。",
  cap: "最多扣到公司當月收到的房租（扣除管理費後）和水電費，不足的部分會留在報表頁提醒你。",
  ownerPays: "租客的電費由公司收到後，加在繳款的那個月。",
  noBill: "尚未記入台電帳單，這次不會從屋主報表扣除。收到帳單後，請記入。", enter: "記入台電帳單",
  amount: "台電帳單金額", from: "帳單起日", to: "帳單訖日", period: "{from} 至 {to}",
  first: "這個物件 {m}已有一筆支出「{text}」{amount}，可能是同一張台電帳單。請先到支出確認，避免重複扣款。", view: "查看此筆支出",
};
const en: typeof zh = {
  section: "Electricity", question: "Who pays the Taipower bill?", company: "Company", owner: "Owner", unset: "Not set", change: "Change", save: "Save", cancel: "Cancel", saving: "Working…",
  companyEffect: "The report adds what tenants paid for electricity and deducts the whole Taipower bill.", ownerEffect: "The report only adds what tenants paid for electricity. The Taipower bill isn't deducted.",
  missing: "Choose who pays the Taipower bill.", changeNote: "Only affects electricity registered from now on.",
  title: "How the owner's report changes", tenants: "Electricity tenants owe", deduct: "Deducted: Taipower bill", bears: "Once all is received, the owner bears", gains: "Once all is received, the owner gains",
  bill: "Taipower bill", notDeducted: "Not deducted, paid by the owner", notEntered: "Not entered yet",
  counts: "The Taipower bill is deducted in the {m} report. Tenants' electricity is added in the month they pay, once the company receives it.", countsLater: "The {m} report is already issued, so the Taipower bill is deducted in the {m2} report.",
  cap: "At most the rent the company received that month, after the management fee, and the utilities received are used. Anything left stays on the report page as a reminder.",
  ownerPays: "Tenants' electricity is added in the month they pay, once the company receives it.",
  noBill: "No Taipower bill is entered yet, so nothing is deducted from the owner's report this time. Enter it when the bill arrives.", enter: "Enter Taipower bill",
  amount: "Taipower bill amount", from: "First day of the bill", to: "Last day of the bill", period: "{from} to {to}",
  first: "This property already has an expense for {m}, \"{text}\", {amount}. It may be the same bill. Please check it first to avoid deducting twice.", view: "View this expense",
};

export type TaipowerCopy = typeof zh;
export const taipowerCopy = (locale: Locale): TaipowerCopy => locale === "en" ? en : zh;
/** 「12 月」 / "December", from YYYY-MM. */
export const monthName = (month: string, locale: Locale) => locale === "en"
  ? new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`))
  : `${Number(month.slice(5, 7))} 月`;
export const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

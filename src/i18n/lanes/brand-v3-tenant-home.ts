import type { Locale } from "../index";

// B-090 slice 1: RT-HOME 首頁 (TEN-54-AC1…AC4) and the tenant tab bar (TEN-55-AC1), Brand 3.0 tenant round.
// zh-TW is verbatim from the approved stories (stories.md TEN-54, TEN-55; Ron 2026-11-15 ~12:05 PT) and the approved
// frames 「首頁・已回報，還有兩件事」 and 「首頁・這個月都好了」 (Ron ~12:21 PT, 「全部核准」). New strings are P52 APPROVED
// as drafted (Ron 2026-11-15 20:44 PT, PENDING-RON PR-023). The context line follows the frames' top bar
// 「{稱呼} 你好｜{物件}」; its no-name / no-place forms drop the missing part (same rule as SH-NONAME / OV-SH-NONAME).
// The read error and retry are the shared approved O-STATES pair (TEN-54-AC4 names the same words).
// Repair step names are RT-REPAIR's 已回報 → 已派工 → 處理中 (約好時間 needs B-088 and is not used).
// EN is a draft translation.
const zhMonth = (ym: string) => String(Number(ym.slice(5, 7)));
const enMonths = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const enMonth = (ym: string) => enMonths[Number(ym.slice(5, 7)) - 1] ?? ym;
const copy = {
  "zh-TW": {
    tabs: { home: "首頁", pay: "繳款", repair: "報修", messages: "訊息", more: "更多" },
    switchLease: "切換租約",
    context: "{name} 你好｜{place}",
    contextNoName: "{place}",
    contextNoPlace: "{name} 你好",
    due: "{name}你好，{month} 月租金 {amount}，{date} 前繳。",
    dueNoName: "{month} 月租金 {amount}，{date} 前繳。",
    billDue: "{month} 月帳單應繳 {amount}",
    billOverdue: "{month} 月帳單已逾期 {days} 天，應繳 {amount}",
    billLatePartial: "{month} 月帳單尚差 {amount}，已逾期 {days} 天。",
    dueBy: "{date} 前繳。",
    // MGT-203-AC1: a bill issued after its payment day. A lease paid on day 31 is paid on the last day of the month.
    lateBill: (day: number) => `這張帳單的期限是開立後 7 天。之後每月${day === 31 ? "最後一天" : ` ${day} 日`}前繳。`,
    details: "查看明細",
    charges: { rent: "租金", utility: "電費", deposit: "押金", other: "其他", offset: "抵扣" },
    total: "合計",
    // Design 2026-12-24: once part of the bill is paid.
    billTotal: "帳單金額", paidSoFar: "已繳", stillDue: "還差",
    reported: "已回報 {amount}，等{company}確認。",
    // TEN-51-AC5 (CoS 12/21): home cannot know the payee without the audited gateway, so it names no party.
    reportedHome: "已回報 {amount}，等待確認。",
    waiting: "確認後此處會打勾。",
    paid: "{month} 月已繳清。",
    overdue: "{month} 月租金尚未繳納，已逾期 {days} 天。",
    partial: "{month} 月還差 {amount}。",
    repairTitle: "報修・{title}",
    steps: { reported: "已回報", dispatched: "已派工", working: "處理中" },
    viewProgress: "看進度",
    // For 7 days after the repair was finished.
    repairDone: "{repair}已完成。", repairUnnamed: "報修", viewRepair: "查看報修",
    readFailed: "目前無法載入，請再試一次。",
    retry: "再試一次",
    month: zhMonth,
    date: (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`,
    days: (n: number) => String(n),
  },
  en: {
    tabs: { home: "Home", pay: "Pay", repair: "Maintenance requests", messages: "Messages", more: "More" },
    switchLease: "Switch lease",
    context: "Hello {name} · {place}",
    contextNoName: "{place}",
    contextNoPlace: "Hello {name}",
    due: "Hello {name}, {month} rent of {amount} is due by {date}.",
    dueNoName: "{month} rent of {amount} is due by {date}.",
    billDue: "{month} bill: {amount} due",
    billOverdue: "{month} bill: {days} overdue, {amount} due",
    billLatePartial: "{month} bill: {amount} remaining, {days} past due.",
    dueBy: "Due by {date}.",
    lateBill: (day: number) => `This bill is due 7 days after it was issued. After that, pay by ${day === 31 ? "the last day" : `day ${day}`} of each month.`,
    details: "View details",
    charges: { rent: "Rent", utility: "Electricity", deposit: "Security deposit", other: "Other", offset: "Credit" },
    total: "Total",
    billTotal: "Bill total", paidSoFar: "Paid", stillDue: "Still due",
    reported: "Reported {amount}, waiting for {company} to confirm.",
    reportedHome: "Reported {amount}, waiting for confirmation.",
    waiting: "A tick appears here once confirmed.",
    paid: "{month} is paid in full.",
    overdue: "{month} rent is unpaid and {days} past due.",
    partial: "{month}: {amount} still to pay.",
    repairTitle: "Maintenance request · {title}",
    steps: { reported: "Reported", dispatched: "Dispatched", working: "In progress" },
    viewProgress: "View progress",
    repairDone: "{repair} is done.", repairUnnamed: "The maintenance request", viewRepair: "View repair",
    readFailed: "This is temporarily unavailable. Please try again.",
    retry: "Try again",
    month: enMonth,
    date: (ymd: string) => `${enMonths[Number(ymd.slice(5, 7)) - 1]?.slice(0, 3) ?? ymd.slice(5, 7)} ${Number(ymd.slice(8, 10))}`,
    days: (n: number) => `${n} ${n === 1 ? "day" : "days"}`,
  },
};
export type TenantHomeCopy = typeof copy["zh-TW"];
export function brandV3TenantHomeCopy(locale: Locale): TenantHomeCopy { return copy[locale]; }

import type { Locale } from "../index";
import { monthName } from "./brand-v3-late-payment";

// MGT-245 (adopted with all sentences, CoS 2026-12-26). The numbers are the story's. Every month is written with its year.
const copy = {
  "zh-TW": {
    title: "記錄預繳租金", // 1
    lead: "租客一次繳幾個月的租金時，請在此產生這些月份的帳單，並記錄收到的款項。", // 2
    until: "繳到哪個月（必填）", // 3
    bill: "{month} 月帳單", willMake: "將產生", left: "還差 {amount}", // 4
    high: "金額超過到 {month} 月為止的 {total}。請確認金額，或選擇較晚的月份。", // 5
    low: "此金額不夠繳到所選的月份。請確認金額，或選擇較早的月份。", // 6
    latest: "租約到 {date} 為止，最多可選到 {month} 月。", // 7
    confirm: "記錄預繳租金？", confirmText: "將為{who}產生 {n} 份帳單，最後一份是 {month} 月，並記錄收到 {amount}。收到日期：{date}。",
    confirmOne: "將為{who}產生 {month} 月帳單，並記錄收到 {amount}。收到日期：{date}。", who: "{tenant}（{place}）", rest: "{month} 月帳單還差 {rest}。", // 8
    noVoid: "記錄後，這些帳單無法作廢。租客提前搬離、需要退還租金時，請聯絡租多啦。", // 9
    electricity: "尚未列入帳單的電費，會在登記後列入 {month} 月或之後的帳單。租客搬離時，請在退租結算處理。", electricityEnd: "尚未列入帳單的電費，請在退租結算處理。", // 10
    next: "下一步", cancel: "取消", save: "產生帳單並記錄", // 11
    done: "已產生 {n} 份帳單，並記錄收到 {amount}。", // 12
    failed: "未產生帳單，也未記錄此筆款項。請再試一次。", // 13
    unknown: "無法確認是否已完成。請按「再試一次」，不會重複記錄。", retry: "再試一次", // 13b
    moveOut: "此份租約已登記搬離日或收到退租通知，無法預先產生帳單。", // 14
    report: "此份租約有待確認的回報，請先處理。", viewReport: "查看回報", // 15
    month: "{month} 月帳單目前無法產生。", // 16
    between: "{month} 月沒有帳單，請先處理該月份，再記錄預繳租金。", // 17
    owner: "此頁只用於匯給公司的租金。此份租約的租金直接匯給屋主，請在每個月的帳單產生後，再到「記錄收到的錢」記錄該月租金。", back: "返回", // 19
    noMonth: "此份租約到 {date} 為止，沒有可以預繳的完整月份。租客續住時，請先更新租約。", viewLease: "查看租約", // 20
    voided: "{month} 月的帳單已作廢，不包含在內。", // 21
    credit: "此份租約有 {amount} 的抵扣尚未使用，無法在此記錄預繳租金。請聯絡租多啦。", // 23
    whole: "請輸入整數金額。", // 24
    changed: "帳單內容已更新。請核對後，再按「下一步」。", // 22
    total: "合計", join: " 月、", space: "",
  },
  en: {
    title: "Record rent paid in advance",
    lead: "When a tenant pays several months at once, create those bills here and record the payment.",
    until: "Paid up to (required)",
    bill: "{month} bill", willMake: "Will be created", left: "{amount} left",
    high: "This is more than the {total} due up to {month}. Check the amount or choose a later month.",
    low: "This amount doesn't reach the month you chose. Check the amount or choose an earlier month.",
    latest: "The lease ends on {date}, so {month} is the latest you can choose.",
    confirm: "Record rent paid in advance?", confirmText: "{n} bills will be created for {who}, the last one for {month}, and a payment of {amount} will be recorded. Date received: {date}.",
    confirmOne: "The {month} bill will be created for {who}, and a payment of {amount} will be recorded. Date received: {date}.", who: "{tenant} ({place})", rest: "{rest} will be left on the {month} bill.",
    noVoid: "These bills can't be voided once the payment is recorded. If the tenant leaves early and rent has to be returned, contact Condola support.",
    electricity: "Electricity that isn't on a bill yet will be added to a bill for {month} or later, once it's registered. If the tenant moves out, include it in the move-out settlement.",
    electricityEnd: "Include electricity that isn't on a bill yet in the move-out settlement.",
    next: "Next", cancel: "Cancel", save: "Create bills and record",
    done: "{n} bills created and a payment of {amount} recorded.",
    failed: "No bills were created and the payment wasn't recorded. Please try again.",
    unknown: "We couldn't confirm the result. Select \"Try again\"; nothing will be recorded twice.", retry: "Try again",
    moveOut: "A move-out date or notice is recorded for this lease, so bills can't be created in advance.",
    report: "A reported payment on this lease isn't confirmed yet. Please handle it first.", viewReport: "View report",
    month: "The {month} bill can't be created right now.",
    between: "There is no bill for {month}. Please handle that month before recording rent paid in advance.",
    owner: "This page is only for rent paid to the company. Rent for this lease goes straight to the owner. Record each month's rent after that month's bill has been created.", back: "Back",
    noMonth: "This lease ends on {date}, so there is no full month to pay in advance. If the tenant is staying, update the lease first.", viewLease: "View lease",
    voided: "The {month} bill was voided and isn't included.",
    credit: "This lease has an unused credit of {amount}, so rent can't be recorded in advance here. Contact Condola support.",
    whole: "Enter the amount in whole dollars.",
    changed: "The bills have been updated. Check them, then select \"Next\".",
    total: "Total", join: ", ", space: " ",
  },
};
export type PrepaidCopy = (typeof copy)["zh-TW"];
export const prepaidCopy = (locale: Locale): PrepaidCopy => copy[locale];
/** "2027 年 1" (the sentence goes on with 「 月」) or "January 2027". */
export const prepaidMonth = (locale: Locale, month: string) => monthName(locale, month, true);
/** One function as the replacement, so that a "$&" in a value stays what it is. */
export const prepaidText = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (all, key: string) => key in values ? String(values[key]) : all);
export const prepaidDate = (day: string) => day.split("-").map(Number).join("/");

/** Sentence 18: the tenant's first page, when the latest paid month is later than next month. */
export const paidThrough = (locale: Locale, month: string) => locale === "en" ? `Your bills are paid through ${prepaidMonth(locale, month)}.` : `帳單已繳清至 ${prepaidMonth(locale, month)} 月。`;

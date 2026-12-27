import type { Locale } from "..";
import { brandV3NavigationCopy } from "./brand-v3";

/**
 * 今天 in 4.0: the today-a drawings, approved by Ron 2026-12-22 (hub brand-4.0/wave1/BUILD-NOW.md). Row sentences that
 * already exist stay in the 3.0 今天 lane. `lease` stands in for 「提醒租客」 until the app can send a reminder by hand.
 * EN is a draft translation.
 */
const zh = {
  headline: "今天有 {count} 件事待你處理",
  /** The menu's own name for the area. */
  money: brandV3NavigationCopy("zh-TW").money, repairs: "維修", messages: "訊息", leasing: "出租與租約", waiting: "等待他人", items: "{count} 件",
  more: "再看 {count} 件", room: "房間", tenant: "租客", amount: "金額", status: "狀態",
  lease: "看租約", confirm: "去確認", match: "去對帳", close: "開始月結", answer: "去回覆",
  intent: "記下意向", find: "找新租客", again: "重新派工", invite: "看邀請",
  /** Where a repair stands, beside how long it has waited. 「待派工」 and 「處理中」 are the repair list's own words. */
  checkCost: "費用待核對", reEstimate: "待重新估價", declined: "廠商未接此案",
  confirmed: "{month} 月帳單已確認繳款", due: "應繳 {amount}",
  /** One late bill of one month. It can hold more than the rent. */ bill: "{month} 月帳單 {amount}",
};
const en: typeof zh = {
  headline: "{count} items need you today",
  money: "Payments", repairs: "Maintenance", messages: "Messages", leasing: "Rentals and leases", waiting: "Waiting on others", items: "{count} items",
  more: "Show {count} more", room: "Room", tenant: "Tenant", amount: "Amount", status: "Status",
  lease: "View lease", confirm: "Review", match: "Reconcile", close: "Start month close", answer: "Reply",
  intent: "Record intention", find: "Find a tenant", again: "Dispatch again", invite: "View invitation",
  checkCost: "Cost to check", reEstimate: "Needs a new estimate", declined: "The vendor declined",
  confirmed: "Bills for month {month}: payments confirmed", due: "Due {amount}",
  bill: "Bill for month {month}, {amount}",
};
export function brandV4TodayCopy(locale: Locale) { return locale === "en" ? en : zh; }

/** 「12 月 22 日，星期二」 in Taipei. */
export function todayDate(now: Date, locale: Locale): string {
  if (locale === "en") return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", weekday: "long", month: "long", day: "numeric" }).format(now);
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", ...options }).format(now);
  const [month, day] = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric" }).format(now).split("/");
  return `${month} 月 ${day} 日，${part({ weekday: "long" })}`;
}

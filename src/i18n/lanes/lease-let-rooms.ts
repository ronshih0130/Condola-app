import type { Locale } from "../index";

/** startsOn … viewLease: the room's rows and its page (MGT-202-AC5b, AC5c). 建立租約, step 1: a room with a present lease. Adopted by Design 2026-12-24 (after-start-words-1224.md). forOther, forPerson: the next tenant's part of the room's page (MGT-202-AC5e). */
const zh = { free: "待出租", taken: "已有租約", until: "租約到 {date}", leaves: "租客 {date} 搬離", let: "已出租",
  next: "可以先為下一位租客建立租約，起租日請選在目前租約到期之後。", nextLeaves: "可以先為下一位租客建立租約，起租日最早為搬離日的隔天。",
  limit: "{tenant}預定 {date} 搬離。下一份租約建立後，搬離日須早於 {start}。",
  forOther: "為其他租客建立租約", forPerson: "為{tenant}建立租約",
  startsOn: "{date} 起租", leavesOn: "{date} 搬離", nextLease: "下一份租約：{tenant}・{date} 起租", formerLease: "前一位租客：{tenant}・{date} 已搬出",
  viewNext: "查看下一份租約", viewLease: "查看租約" };
const en: typeof zh = { free: "Vacant", taken: "Has a lease", until: "Lease ends {date}", leaves: "Tenant leaves {date}", let: "Let",
  next: "You can already create the next tenant's lease. Choose a start date after the current lease ends.",
  nextLeaves: "You can already create the next tenant's lease. It can start the day after the current tenant leaves.",
  limit: "{tenant} is due to leave on {date}. Once the next lease is created, the move-out date must stay before {start}.",
  forOther: "Create a lease for another tenant", forPerson: "Create a lease for {tenant}",
  startsOn: "Starts {date}", leavesOn: "Leaves {date}", nextLease: "Next lease: {tenant} · starts {date}", formerLease: "Previous tenant: {tenant} · moved out {date}",
  viewNext: "View next lease", viewLease: "View lease" };
export const letRoomsCopy = (locale: Locale) => locale === "en" ? en : zh;

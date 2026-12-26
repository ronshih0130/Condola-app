import type { Locale } from "../index";

/** Brand 4.0 訊息 (hub wave6 `d-msg*`, `d-chat*`, `te-msg*`; NOTES-daily.md 新字, tone-formal-r16.md § 訊息). The rest is today's wording. */
const zh = {
  title: "共 {m} 則對話，{n} 則待你回覆。", titleNone: "共 {m} 則對話。", others: "其他對話", last: "最後一則訊息", room: "房間", state: "狀態",
  at: "{company}，{place}", ended: "{company}，{date} 起租，此租約已取消。",
  over: "此租約已結束，無法在此傳送訊息。如有需要，請聯絡{company}。", phone: "電話",
};
const en: typeof zh = {
  title: "Conversations: {m}. Waiting for your reply: {n}.", titleNone: "Conversations: {m}.", others: "Other conversations", last: "Last message", room: "Room", state: "Status",
  at: "{company}, {place}", ended: "{company}, from {date}. This lease has been canceled.",
  over: "This lease has ended, so you can't send messages here. If you need anything, please contact {company}.", phone: "Phone",
};
export const brandV4MessagesCopy = (locale: Locale) => locale === "zh-TW" ? zh : en;

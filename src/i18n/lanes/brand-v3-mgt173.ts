import type { Locale } from "../index";

// MGT-173 copy card, Ron 2026-12-08. English pending Design.
const zh = {
  rentSummary: "{月} 月租金：{狀態} {k} 間，…",
  overdue: "{房間} 的 {月} 月租金逾期未繳。",
  reported: "{房間} 的租客已回報 {月} 月租金，待你確認。",
  inviteFailed: "{房間} 的邀請寄送失敗。",
  joined: "{房間} 的租客已加入，尚未建立租約。",
  renewal: "{房間} 的租約 {date} 到期。",
  missing: "還有 {k} 件待補資料。",
};
const en: typeof zh = {
  rentSummary: "Month {月} rent: {狀態} {k} rooms, …",
  overdue: "{房間}'s rent for month {月} is overdue.",
  reported: "{房間}'s tenant reported rent for month {月}, awaiting your confirmation.",
  inviteFailed: "{房間}'s invitation failed to send.",
  joined: "{房間}'s tenant has joined but has no lease yet.",
  renewal: "{房間}'s lease ends on {date}.",
  missing: "{k} items left to complete.",
};
export const mgt173Copy = (locale: Locale) => locale === "zh-TW" ? zh : en;

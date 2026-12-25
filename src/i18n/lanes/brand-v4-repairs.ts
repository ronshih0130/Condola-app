import type { Locale } from "..";

/**
 * One repair for staff in 4.0 (hub brand-4.0/wave3), built with the CoS's yes of 2026-12-23; Ron has not seen these words yet.
 * Where 3.0 says 「師傅」 to staff the drawing says 「廠商」. EN is a draft translation.
 */
const zh = {
  content: "報修內容", noMessages: "尚未有留言。", noTime: "尚未約定", proposed: "廠商提出 {when}", reason: "廠商說明：{reason}",
  waitTime: "等廠商提時間", estimateFirst: "等廠商送出估價，之後才能約到場時間。", cost: "廠商回報的費用",
  linkHint: "請自行把連結傳給廠商。連結 {days} 天後失效，也可以提前停用。",
};
const en: typeof zh = {
  content: "Request", noMessages: "No messages yet.", noTime: "Not agreed yet", proposed: "The vendor suggests {when}", reason: "The vendor's note: {reason}",
  waitTime: "Waiting for the vendor to suggest a time", estimateFirst: "Waiting for the vendor's estimate. A time can be agreed after that.", cost: "Cost reported by the vendor",
  linkHint: "Send the link to the vendor yourself. It stops working after {days} days, or earlier if you turn it off.",
};
export function brandV4RepairsCopy(locale: Locale) { return locale === "en" ? en : zh; }

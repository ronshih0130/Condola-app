import type { Locale } from "..";

/**
 * 「去繳款」: approved by Ron with direction C (hub core-journey-1222/README.md). The rest: the pay-* and home-* drawings,
 * approved by Ron 2026-12-22 (hub brand-4.0/wave1/BUILD-NOW.md). openRepairs to commentOrPhoto: the repair drawings (hub
 * brand-4.0/wave3), built with the CoS's yes of 2026-12-23; Ron has not seen them yet. EN is a draft translation.
 */
const copy = {
  "zh-TW": {
    goPay: "去繳款",
    records: "看繳款紀錄",
    month: "{month} 月",
    total: "應繳總額",
    lateDays: "{month} 月已逾期 {days} 天",
    /** Under a total of several months of which only some are late (Design, approved by the CoS 2026-12-26). */
    lateAmount: "其中 {amount} 逾期未繳",
    monthReported: "{month} 月帳單已回報",
    /** A bill of nothing but rent: said of the bill, as for any other (Design with the CoS, 2026-12-26). */
    overdue: "{month} 月帳單尚未繳納，已逾期 {days} 天。",
    reportedRest: "已回報 {pending}，還差 {rest}",
    wait: "等待{company}確認。",
    transfer: "{date} 匯款",
    last5: "{date} 匯款，末五碼 {last5}",
    mine: "{date} 匯款，你回報的",
    withdrawn: "{date} 匯款，已撤回，不計入已繳。",
    /** TEN-64-AC8 (CoS, 2026-12-26): no conversation is open once the lease has ended. */
    endedConfirmed: "已確認。如需更正，請聯絡{company}。",
    /** TEN-64-AC4 with the spaces of 4.0 (Design, 2026-12-26). */
    endedOne: "{place}的租約已結束，還有 {amount} 待繳。",
    movedOut: "{date} 搬離", movedOutOn: "搬離日",
    editTitle: "修改回報",
    redo: "待你處理，重新回報",
    reason: "未通過原因：{reason}",
    openRepairs: "進行中",
    noRepairs: "尚無報修紀錄",
    earlierRepairs: "之前的報修",
    times: "方便的時段",
    commentOrPhoto: "留言或加照片",
  },
  en: {
    goPay: "Go to payment",
    records: "View payment records",
    month: "{month}",
    total: "Total due",
    lateDays: "{month} bill: {days} past due",
    lateAmount: "{amount} of this is overdue",
    monthReported: "{month} bill: payment reported",
    overdue: "The {month} bill is unpaid and {days} past due.",
    reportedRest: "Reported {pending}, {rest} still to pay",
    wait: "Waiting for {company} to confirm.",
    transfer: "Transfer on {date}",
    last5: "Transfer on {date}, last five digits {last5}",
    mine: "Transfer on {date}, reported by you",
    withdrawn: "Transfer on {date}, withdrawn and not counted as paid.",
    endedConfirmed: "Confirmed. To correct it, please contact {company}.",
    endedOne: "Your lease at {place} has ended. {amount} is still due.",
    movedOut: "moved out {date}", movedOutOn: "Moved out",
    editTitle: "Edit payment details",
    redo: "Your turn: submit payment details again",
    reason: "Reason: {reason}",
    openRepairs: "Open",
    noRepairs: "No maintenance requests yet",
    earlierRepairs: "Earlier maintenance requests",
    times: "Times that suit you",
    commentOrPhoto: "Add a comment or photo",
  },
};
export function brandV4TenantCopy(locale: Locale) {
  return locale === "en" ? copy.en : copy["zh-TW"];
}

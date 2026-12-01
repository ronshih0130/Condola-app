import type { Locale } from "../index";

// MGT-169 (J3 rent pilot gaps), approved by Ron 2026-11-29 with the Round 35 frames (hub stories.md § MGT-169,
// screens.md § Round 35, lab 「第三十五輪」 #r37-sec; verbatim 「A 全部核准 (Recommended)」). zh-TW is verbatim from the
// frames and their new-string lists (P52). Reused approved strings: 「沒有存成功，請再試一次。」／「再試一次」 (GS-02),
// 「目前無法載入，請再試一次。」 (read failure), 「（必填）」 (components spec §4), 「取消」, 「帳單預覽」 and 「{n} 份租約」
// (R1-BILL). The race line 「租客剛改了這筆回報，請重新整理再看一次。」 stays in the dictionary (i_pay_changed_by_tenant,
// Q39). English is dev-drafted and unreviewed, as in the B-124 lane.
const zh = {
  // R35-REJ-ENTRY / R35-REJ-REASON / R35-REJ-ERR (MGT-169-AC1, AC2, AC4).
  reject: "不通過",
  rejectTitle: "不通過此筆回報",
  reason: "原因",
  required: "（必填）",
  reasonHint: "租客會看到這段原因。",
  confirmReject: "確認不通過",
  cancel: "取消",
  reasonEmpty: "請填原因。",
  reasonTooLong: "原因最多 500 字。",
  saveFailed: "沒有存成功，請再試一次。",
  retry: "再試一次",
  // R35-REJ-DONE (MGT-169-AC3).
  rejectedToast: "此筆回報未通過，租客會在 App 看到原因。",
  rejectedLine: "回報未通過・{date}",
  rejectedTag: "未通過",
  // 看紀錄 (R10-PAY-SHOT-HIST, Round 10, approved; 看紀錄 also R11-STOPPED-ROW): the lead and the report line.
  history: "看紀錄",
  historyLead: "看紀錄：此筆回報改過什麼。",
  historyLine: "{tenant}送出回報 {amount}",
  // MGT-156-AC2 / R10-PAY-SHOT-HIST: the frame's suffix, only when the report has a screenshot shown.
  historyShot: "・附截圖",
  // R35-TODAY-NOBILL (MGT-169-AC5). The label is drawn in the approved frame.
  todayLabel: "{month} 月帳單",
  todayNoBills: "{month} 月帳單尚未產生",
  previewLink: "預覽帳單",
  // R35-BILL-RENT / R35-BILL-DONE / R35-BILL-PART (MGT-169-AC6, AC7; R1-BILL).
  billsTitle: "帳單預覽",
  property: "物件・租客",
  rent: "租金",
  total: "合計",
  previewLead: "{month} 月帳單尚未產生：{n} 份租約，應繳 {amount}。",
  rentOnly: "此次僅產生租金，電費與其他費用不在此次帳單內。",
  generate: "產生 {month} 月帳單",
  doneLead: "{month} 月帳單已產生：{n} 份租約，應繳 {amount}。",
  toMoney: "前往收款",
  partLead: "{month} 月帳單已產生 {n} 份，{k} 份未產生。",
  partHint: "請查看原因後再試一次。",
  notGenerated: "未產生",
  leases: "{n} 份租約",
  generated: "{n} 份已產生",
  readFailed: "目前無法載入，請再試一次。",
  // MGT-169 build clarifications (hub 2e495c11, Ron 2026-11-30): rejected_conflict uses the approved 「狀態已變更，請重新
  // 整理。」 (b071 lane); a month with no active lease is the approved R1-BILL empty frame (lab 「12 月沒有要產生的帳單」).
  conflict: "狀態已變更，請重新整理。",
  emptyTitle: "{month} 月沒有要產生的帳單",
  emptyReason: "有生效中的租約，才會產生帳單。",
  addLease: "補上租約",
};
const en: typeof zh = {
  reject: "Not accepted",
  rejectTitle: "Don't accept this report",
  reason: "Reason",
  required: " (required)",
  reasonHint: "The tenant will see this reason.",
  confirmReject: "Confirm not accepted",
  cancel: "Cancel",
  reasonEmpty: "Enter a reason.",
  reasonTooLong: "The reason can be at most 500 characters.",
  saveFailed: "Not saved. Please try again.",
  retry: "Try again",
  rejectedToast: "This report was not accepted. The tenant will see the reason in the app.",
  rejectedLine: "Report not accepted · {date}",
  rejectedTag: "Not accepted",
  history: "View log",
  historyLead: "Log: what changed in this report.",
  historyLine: "{tenant} sent a report of {amount}",
  historyShot: " · with screenshot",
  todayLabel: "Month {month} bills",
  todayNoBills: "Month {month} bills are not generated yet",
  previewLink: "Preview bills",
  billsTitle: "Bill preview",
  property: "Property · tenant",
  rent: "Rent",
  total: "Total",
  previewLead: "Month {month} bills are not generated yet: {n} leases, {amount} due.",
  rentOnly: "Only rent is generated this time. Electricity and other charges are not on these bills.",
  generate: "Generate month {month} bills",
  doneLead: "Month {month} bills are generated: {n} leases, {amount} due.",
  toMoney: "Go to payments",
  partLead: "Month {month}: {n} bills generated, {k} not generated.",
  partHint: "Check the reasons, then try again.",
  notGenerated: "Not generated",
  leases: "{n} leases",
  generated: "{n} generated",
  readFailed: "We couldn't load this. Please try again.",
  conflict: "Something changed. Please refresh.",
  emptyTitle: "No bills to generate for month {month}",
  emptyReason: "Bills are generated only for active leases.",
  addLease: "Add a lease",
};
export const mgt169Copy = (locale: Locale) => locale === "en" ? en : zh;
export type Mgt169Copy = typeof zh;
export const fill = (text: string, vars: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (match, key: string) => key in vars ? String(vars[key]) : match);

/**
 * MGT-169 J3 bell (TEN-53-AC7; Ron 2026-11-30 「B」): the tenant bell-list title of a rejected payment report in 3.0.
 * PLACEHOLDER, NOT APPROVED (P52). The hub has no approved 3.0 title for this row: TEN-53-AC7 only says the bell shows
 * the result, and the B-028 kind label 「付款回報已退回」 (lanes/notification-center.ts) predates 3.0 and appears in no
 * story or screens row. The question is with the Design Session. While the zh-TW value is null, the 3.0 不通過 writes
 * no bell row (rejectedReportBellReady) and the 3.0 list keeps today's label for any legacy row. Once a title is
 * approved, put it here verbatim; the bell then opens with no other change.
 */
export const MGT169_BELL_TITLE_PLACEHOLDER: Readonly<Record<Locale, string | null>> = { "zh-TW": null, en: null };
/** The approved 3.0 bell title of a rejected report, or null while it is still the placeholder. */
export const rejectedReportBellTitle = (locale: Locale, titles: Readonly<Record<Locale, string | null>> = MGT169_BELL_TITLE_PLACEHOLDER) =>
  titles[locale] ?? null;
/** The 3.0 不通過 adds the tenant's bell row only once the zh-TW title is approved (the pilot is zh-TW). */
export const rejectedReportBellReady = (titles: Readonly<Record<Locale, string | null>> = MGT169_BELL_TITLE_PLACEHOLDER) =>
  rejectedReportBellTitle("zh-TW", titles) !== null;

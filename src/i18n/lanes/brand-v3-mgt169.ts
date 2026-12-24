import type { Locale } from "../index";
import { eventCopy } from "./brand-v3-email";

// MGT-169 (J3 rent pilot gaps), approved by Ron 2026-11-29 with the Round 35 frames (hub stories.md § MGT-169,
// screens.md § Round 35, lab 「第三十五輪」 #r37-sec; verbatim 「A 全部核准 (Recommended)」). zh-TW is verbatim from the
// frames and their new-string lists (P52). Reused approved strings: 「沒有存成功，請再試一次。」／「再試一次」 (GS-02),
// 「目前無法載入，請再試一次。」 (read failure), 「（必填）」 (components spec §4), 「取消」, 「帳單預覽」 and 「{n} 份租約」
// (R1-BILL). The race line 「租客已修改此筆回報，請重新整理後查看。」 stays in the dictionary (i_pay_changed_by_tenant,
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
  // MGT-233-AC1: the month has bills, and some leases still have none.
  todayMissing: "{month} 月尚有 {n} 份租約沒有帳單。",
  todayMissingOne: "{month} 月尚有 {n} 份租約沒有帳單。",
  previewLink: "預覽帳單",
  // R35-BILL-RENT / R35-BILL-DONE / R35-BILL-PART (MGT-169-AC6, AC7; R1-BILL).
  billsTitle: "帳單預覽",
  property: "物件・租客",
  rent: "租金",
  total: "合計",
  previewLead: "{month} 月帳單尚未產生：{n} 份租約，應繳 {amount}。",
  rentOnly: "此次僅產生租金，電費與其他費用不在此次帳單內。",
  generate: "產生 {month} 月帳單",
  working: "處理中…",
  // MGT-169-AC9: {n} is what this run makes.
  making: "正在產生 {n} 份帳單，請稍候。", makingOne: "正在產生 1 份帳單，請稍候。",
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
  rejectTitle: "Don't accept these payment details",
  reason: "Reason",
  required: " (required)",
  reasonHint: "The tenant will see this reason.",
  confirmReject: "Confirm not accepted",
  cancel: "Cancel",
  reasonEmpty: "Enter a reason.",
  reasonTooLong: "The reason can be at most 500 characters.",
  saveFailed: "Not saved. Please try again.",
  retry: "Try again",
  rejectedToast: "These payment details were not accepted. The tenant will see the reason in the app.",
  rejectedLine: "Payment details not accepted · {date}",
  rejectedTag: "Not accepted",
  history: "View log",
  historyLead: "Log: what changed in these payment details.",
  historyLine: "{tenant} submitted payment details for {amount}",
  historyShot: " · with screenshot",
  todayLabel: "Month {month} bills",
  todayNoBills: "Month {month} bills are not generated yet",
  todayMissing: "Month {month}: {n} leases have no bill yet.",
  todayMissingOne: "Month {month}: {n} lease has no bill yet.",
  previewLink: "Preview bills",
  billsTitle: "Bill preview",
  property: "Property · tenant",
  rent: "Rent",
  total: "Total",
  previewLead: "Month {month} bills are not generated yet: {n} leases, {amount} due.",
  rentOnly: "Only rent is generated this time. Electricity and other charges are not on these bills.",
  generate: "Generate month {month} bills",
  working: "Working…",
  making: "Generating {n} bills. Please wait.", makingOne: "Generating 1 bill. Please wait.",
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
 * APPROVED: Ron 2026-11-30, relayed by the Design Session, verbatim 「A 「繳款回報未通過」 (Recommended)」 (hub stories.md
 * § MGT-169 build clarifications, "Bell for a rejected report", hub a2ea9a5f). The sub-line stays 「{物件}・{多久前}」 and
 * the row opens 繳款. The pre-3.0 kind label 「付款回報已退回」 (lanes/notification-center.ts) is not used on 3.0 and is
 * left unchanged where it already is (the legacy center page). Recipients: the payer only, as B-028 does now (Ron
 * 「A 只給回報的人 (Recommended)」). EN: Ron 2026-12-01, verbatim 「Payment received／Payment not confirmed (Recommended)」
 * (hub #283, stories.md § MGT-169 build clarifications); still waits for an EN review before any EN release.
 * The value type keeps null so a locale can be withdrawn: the 3.0 不通過 writes the bell row only while zh-TW is set.
 */
export const MGT169_BELL_TITLE: Readonly<Record<Locale, string | null>> = { "zh-TW": "繳款回報未通過", en: "Payment not confirmed" };
/**
 * MGT-169 J3 slice 3 bell (TEN-53-AC7): the tenant bell-list title of a confirmed payment report in 3.0.
 * APPROVED: hub #281, stories.md § MGT-169 build clarifications, "Bell, confirmed report"; zh-TW reuses the Round 26
 * event title (R26-MAIL-EVENT). The pre-3.0 kind label 「付款紀錄已確認」 stays unchanged on the legacy center page.
 * Recipients: the payer only, as for rejection. EN: Ron 2026-12-01, verbatim
 * 「Payment received／Payment not confirmed (Recommended)」 (hub #283); still waits for an EN review before any EN release.
 */
export const MGT169_CONFIRMED_BELL_TITLE: Readonly<Record<Locale, string | null>> = { "zh-TW": eventCopy.payment_confirmed.subject, en: "Payment received" };
/** The approved 3.0 bell title of a confirmed report (null only if a locale's title were withdrawn). */
export const confirmedReportBellTitle = (locale: Locale, titles: Readonly<Record<Locale, string | null>> = MGT169_CONFIRMED_BELL_TITLE) =>
  titles[locale] ?? null;
/** The approved 3.0 bell title of a rejected report (null only if a locale's title were withdrawn). */
export const rejectedReportBellTitle = (locale: Locale, titles: Readonly<Record<Locale, string | null>> = MGT169_BELL_TITLE) =>
  titles[locale] ?? null;
/** The 3.0 不通過 adds the tenant's bell row only while the zh-TW title is approved (the pilot is zh-TW). */
export const rejectedReportBellReady = (titles: Readonly<Record<Locale, string | null>> = MGT169_BELL_TITLE) =>
  rejectedReportBellTitle("zh-TW", titles) !== null;

import type { Locale } from "../index";
import type { DeliveryStatus } from "@/server/notification-delivery";
import type { CenterKind, B120CenterKind } from "@/server/notification-center";
// R22-BELL-DOCCHECK English: approved by copy audit E23; EN review still applies.
const words = {
  "zh-TW": {delivery:{queued:"排隊中",claimed:"準備中",captured:"已在本機記錄（未發送）",accepted:"服務商已受理（不代表已送達）",failed:"失敗",skipped:"略過",unknown:"結果未確認（不會自動重試）"},title:"通知", empty:"目前沒有通知。", read:"已讀", unread:"未讀", mark:"標記已讀", next:"下一頁", busy:"通知暫時無法顯示，請稍後再試。", retry:"重試", unknown:"暫時無法確認狀態，請重新整理或重試。", scope:"目前僅顯示此功能支援的通知。", kinds:{vendor_line_connected:"廠商已連結 LINE，請向廠商確認是本人連結。",owner_payment_reported:"租客回報已繳，待你確認",lease_terms_corrected:"租約內容已更正",move_out_date_changed:"搬離日",m176_payee_changed:"管理方修改了你的匯款帳戶",rent_due:"帳單到期提醒",rent_overdue:"帳單逾期提醒",rent_manual:"帳單提醒",payment_confirmed:"付款紀錄已確認",payment_rejected:"付款回報已退回",payment_reversed:"付款紀錄已撤銷",vendor_job_assigned:"維修案件更新",
    // B001-S3-bell, MGT-158-AC20 / AC21 (Round 21, PROVISIONAL pending Ron): one fixed title per e-sign kind, no name.
    esign_sign_requested:"租約待你簽署",esign_signer_assigned:"租約待你代表公司簽署",esign_objected:"簽署人不同意以電子方式簽署",esign_identity_failed:"簽署人的身分驗證未通過",esign_expired:"簽署已過期",esign_document_checked:"證件已核對完成，請繼續簽署"}},
  en: {delivery:{queued:"Queued",claimed:"Preparing",captured:"Recorded locally (not sent)",accepted:"Accepted by provider (not confirmed delivered)",failed:"Failed",skipped:"Skipped",unknown:"Result unconfirmed (not retried automatically)"},title:"Notifications", empty:"There are no notifications.", read:"Read", unread:"Unread", mark:"Mark as read", next:"Next page", busy:"Notifications are temporarily unavailable. Please try again.", retry:"Try again", unknown:"Unable to confirm the status. Refresh or try again.", scope:"Only notifications supported by this feature appear here.", kinds:{vendor_line_connected:"The vendor connected LINE. Please check with them that it was really them.",owner_payment_reported:"Tenant reported a payment. Please confirm",lease_terms_corrected:"Your lease details were corrected",move_out_date_changed:"Move-out date",m176_payee_changed:"Management changed your payment account",rent_due:"Bill due reminder",rent_overdue:"Overdue bill reminder",rent_manual:"Bill reminder",payment_confirmed:"Payment record confirmed",payment_rejected:"Payment report returned",payment_reversed:"Payment record reversed",vendor_job_assigned:"Work order update",
    // B001-S3-bell (Round 21, PROVISIONAL; English mirrors the zh-TW titles, not separately approved).
    esign_sign_requested:"Lease awaiting your signature",esign_signer_assigned:"Lease awaiting your signature for the company",esign_objected:"A signer declined to sign electronically",esign_identity_failed:"A signer's identity check failed",esign_expired:"Signing expired",esign_document_checked:"Your ID has been checked. Continue signing."}},
} satisfies Record<Locale,{delivery:Record<DeliveryStatus,string>;title:string;empty:string;read:string;unread:string;mark:string;next:string;busy:string;retry:string;unknown:string;scope:string;kinds:Record<Exclude<CenterKind,B120CenterKind>,string>}>;
export function centerCopy(locale:Locale){return words[locale] as (typeof words)[Locale] & { kinds: Partial<Record<CenterKind, string>> };}

// MGT-181 G4 (Design hub #503). Keep canonical status copy and translations together.
export const reminderEvidenceCopy = {
  "zh-TW": {
    sent: "已發送提醒（{channels}）",
    no_channel: "無法發送提醒：租客未綁定 LINE，也沒有 Email。",
    suppressed_preference: "未發送提醒：租客已關閉通知。",
    channelSeparator: "、",
  },
  en: {
    sent: "Reminder sent ({channels})",
    no_channel: "Can't send reminder: the tenant hasn't linked LINE and has no email.",
    suppressed_preference: "Reminder not sent: the tenant has turned off notifications.",
    channelSeparator: ", ",
  },
} as const satisfies Record<Locale, { sent: string; no_channel: string; suppressed_preference: string; channelSeparator: string }>;

export const contactNotificationCopy = {
  "zh-TW": { off: "通知：已關閉" },
  en: { off: "Notifications: Off" },
} as const satisfies Record<Locale, { off: string }>;

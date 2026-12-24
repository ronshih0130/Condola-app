import type { Locale } from ".";

export type RentPushKind = "rent_due" | "rent_overdue" | "payment_confirmed" | "payment_rejected";
export type RentPushCopyInput = { company: string; amount: string; url: string };

/** B-037 LINE push copy of the payment results. The rent reminders use the mails' sentences (b129-reminder-copy.ts).
 * Condola only shows bills and records; payment happens between tenant and company. */
export function linePaymentPushText(kind: Exclude<RentPushKind, "rent_due" | "rent_overdue">, locale: Locale, input: RentPushCopyInput) {
 const { company, amount, url } = input;
 if (locale === "en") {
  switch (kind) {
   case "payment_confirmed": return `[${company}] Your reported payment of ${amount} has been reconciled and confirmed. View your records: ${url}`;
   case "payment_rejected": return `[${company}] Your reported payment of ${amount} could not be reconciled. Open the link for details and contact the management company: ${url}`;
  }
 }
 switch (kind) {
  case "payment_confirmed": return `【${company}】您回報的繳款 ${amount} 已完成對帳確認。查看紀錄：${url}`;
  case "payment_rejected": return `【${company}】您回報的繳款 ${amount} 未能完成對帳，請開啟連結查看說明並與管理公司聯繫：${url}`;
 }
}

/** Provider acceptance is shown as sent only; LINE delivery/read is never claimed. */
export function lineRentPushStatusLabel(status: "sent" | "email_fallback" | "queued" | "suppressed", locale: Locale) {
 const labels = locale === "en"
  ? { sent: "Sent", email_fallback: "Sent by Email instead", queued: "Queued", suppressed: "Not sent (no longer applicable)" }
  : { sent: "已送出", email_fallback: "改以 Email 通知", queued: "等待送出", suppressed: "未送出（已不適用）" };
 return labels[status];
}

/** PLT-57-AC1/AC3, Round 26 grill Q2 A. G2 updates Round 26 bill reminders; G3 applies to tenant contact copy. */
import { MAIL_FOOTER, renderTemplate } from "./mail-copy";
import type * as legacy from "./mail-copy";
import { SERVICE_EMAIL } from "./mail";

const STAFF_END = "此信依你的通知設定寄出，可在「設定 › 通知設定」關閉。";
const TENANT_END = "此信由租多啦代{company}寄出。租多啦是{company}使用的管理軟體，不經手租金與押金；如有疑問，請聯絡{company}。\n\n通知可在租多啦的「通知」頁調整。";

// English rent reminders, adopted 2026-12-22. The Chinese texts and MAIL_FOOTER are not affected.
const TENANT_END_EN = "This email was sent by Condola on behalf of {company}. Condola is the software {company} uses to manage rentals; it does not handle rent or deposits. For questions, please contact {company}.\n\nYou can change your notification settings in Condola under \"Notifications\".";
export const MAIL_FOOTER_EN = `Condola 租多啦 | Operated by 艾隆科技 Airon Tech (owner: 施振榮) | No. 38, Fuhou St., West Dist., Taichung City 403, Taiwan | ${SERVICE_EMAIL} | +886 975-317-990`;

function render(subject: string, body: string, vars: Record<string, string | number>, tenant = false, end?: string) {
  let url: URL;
  try { url = new URL(String(vars.url)); } catch { throw new Error("Reminder destination unavailable"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.pathname === "/")
    throw new Error("Reminder destination unavailable");
  return renderTemplate(subject, `${body}\n\n${end ?? `${tenant ? TENANT_END : STAFF_END}\n\n${MAIL_FOOTER}`}`,
    Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, String(value)])));
}

export function leaseAdminMail(v: Parameters<typeof legacy.leaseAdminMail>[0]) {
  return render("租多啦｜{place} 的租約將於 {end} 到期", `{name}你好：

以下租約將於 {days} 天後到期：

- 物件：{place}
- 租客：{tenant}
- 屋主：{owner}
- 租期：{start} 至 {end}
- 月租：NT\${rent}

請及早與租客、屋主確認是否續約，並安排押金退還或點交時間。

[查看租約]({url})`, { ...v, place: [v.property, v.space].filter(Boolean).join(" ") });
}

export function leaseTenantMail(v: Parameters<typeof legacy.leaseTenantMail>[0]) {
  return render("租多啦｜你的租約將於 {end} 到期", `{name}你好：

你承租的 {place}，租約將於 {end} 到期。

${v.contact ? `如需確認續約、退租或點交時間，請聯絡{company}：{contact}。` : `請聯絡{company}。`}

[查看我的租約]({url})`, { ...v, place: [v.address, v.space].filter(Boolean).join(" ") }, true);
}

/** month is the numeric month (e.g. "12"), not the legacy "2026年12月". */
export function overdueAdminMail(v: Parameters<typeof legacy.overdueAdminMail>[0]) {
  return render("租多啦｜{place} {month} 月帳單尚未繳清", `{name}你好：

以下帳單已過繳款日，尚未繳清：

- 物件：{place}
- 租客：{tenant}
- 帳單月份：{month} 月
- 尚欠金額：NT\${amount}
- 繳款日：{due}（已逾期 {days} 天）

如租客已繳款，請至「收款」記錄或確認，即不再提醒。

[查看收款]({url})`, { ...v, place: [v.property, v.space].filter(Boolean).join(" ") });
}

/** The approved rent sentences, one source for the mails and the LINE message. {month}: "12" or "December". */
export const RENT_REMINDER_SENTENCES = {
  "zh-TW": {
    rent_due: "{company}提醒你：{month} 月帳單尚欠 NT${amount}，將於 {due} 到期。",
    rent_overdue: "{company}提醒你：{month} 月帳單尚欠 NT${amount}，已過繳款日 {due}。",
  },
  en: {
    rent_due: "A reminder from {company}: NT${amount} of your {month} bill is still unpaid. It is due on {due}.",
    rent_overdue: "A reminder from {company}: NT${amount} of your {month} bill is still unpaid. It was due on {due}.",
  },
} as const;

type RentTenantVars = Parameters<typeof legacy.overdueTenantMail>[0];
export function dueTenantMail(v: RentTenantVars) {
  return render("租多啦｜{month} 月帳單將於 {due} 到期", `{name}你好：

${RENT_REMINDER_SENTENCES["zh-TW"].rent_due}

如已繳款，可在租多啦回報已繳。

[查看繳款]({url})`, v, true);
}

export function overdueTenantMail(v: RentTenantVars) {
  return render("租多啦｜{month} 月帳單已過繳款日", `{name}你好：

${RENT_REMINDER_SENTENCES["zh-TW"].rent_overdue}

如已繳款，請在租多啦回報已繳，方便{company}核對${v.contact ? `；繳款問題請聯絡{company}：{contact}。` : `。請聯絡{company}。`}

[查看繳款]({url})`, v, true);
}

const greetingEn = (name: string) => name.trim() ? "Hello {name}," : "Hello,";
const renderEn = (subject: string, body: string, v: RentTenantVars) =>
  render(subject, `${greetingEn(v.name)}\n\n${body}\n\n[View payment]({url})`, v, true, `${TENANT_END_EN}\n\n${MAIL_FOOTER_EN}`);

/** month is the month's name ("December") and due a full date ("December 5, 2026"). */
export function dueTenantMailEn(v: RentTenantVars) {
  return renderEn("Condola | Your {month} bill is due on {due}", `${RENT_REMINDER_SENTENCES.en.rent_due}

If you've already paid, you can submit your payment details in Condola.`, v);
}

export function overdueTenantMailEn(v: RentTenantVars) {
  return renderEn("Condola | Your {month} bill is past due", `${RENT_REMINDER_SENTENCES.en.rent_overdue}

If you've already paid, please submit your payment details in Condola so that {company} can check the payment. ${v.contact ? "For questions about the payment, contact {company}: {contact}." : "For questions, please contact {company}."}`, v);
}

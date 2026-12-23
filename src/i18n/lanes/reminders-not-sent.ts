import type { Locale } from "..";

// MGT-229 (adopted 2026-12-23, zh and en): the row on 今天 and its list.
const copy = {
  "zh-TW": {
    people: "{n} 位租客可能未收到繳款提醒，請直接聯絡。", onePerson: "1 位租客可能未收到繳款提醒，請直接聯絡。",
    broken: "{month} 月 {day} 日的繳款提醒未完整寄出，請查看名單並直接聯絡租客。", view: "看名單",
    title: "可能未收到繳款提醒的租客", note: "以下提醒 Email 未確認寄出，也不會補寄。請直接聯絡租客。", empty: "目前沒有需要聯絡的租客。",
  },
  en: {
    people: "{n} tenants may not have received a payment reminder. Please contact them directly.", onePerson: "1 tenant may not have received a payment reminder. Please contact them directly.",
    broken: "The payment reminders for {month} {day} weren't all sent. Please check the list and contact the tenants directly.", view: "View list",
    title: "Tenants who may not have received a payment reminder", note: "These reminder Emails aren't confirmed as sent and won't be sent later. Please contact the tenants directly.", empty: "There are no tenants to contact right now.",
  },
} as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const remindersNotSentCopy = (locale: Locale) => copy[locale === "en" ? "en" : "zh-TW"];
/** The row's one sentence. A run that broke off has no number to give, so only its day is named (AC1, case 2). */
export function remindersNotSentLine(row: { people: number; brokenOn: string | null }, locale: Locale): string {
  const text = remindersNotSentCopy(locale);
  if (row.brokenOn) {
    // At most three days ago, so without the year.
    const [month, day] = row.brokenOn.split("-").slice(1).map(Number);
    return text.broken.replace("{month}", locale === "en" ? MONTHS[month - 1] : String(month)).replace("{day}", String(day));
  }
  return (row.people === 1 ? text.onePerson : text.people).replace("{n}", String(row.people));
}

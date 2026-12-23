import type { Locale } from "..";

// MGT-216 (adopted 2026-12-22, zh and en). Several names are joined with 「、」.
const copy: Record<Locale, string> = {
  "zh-TW": "{名字}尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。",
  en: "{name} hasn't joined Condola and won't get payment reminders by Email. If a reminder is needed, contact them directly.",
};
export const rentReminderLeftOut = (names: readonly string[], locale: Locale) =>
  copy[locale].replace(/\{名字\}|\{name\}/, () => names.join("、"));

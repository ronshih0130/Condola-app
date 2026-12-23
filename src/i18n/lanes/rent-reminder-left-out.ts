import type { Locale } from "..";
import { leasesCopy } from "./brand-v3-leases";

// MGT-216-AC1 to AC3 (adopted 2026-12-22, zh and en). Several names are joined with 「、」; an English sentence names one person.
const copy = {
  "zh-TW": {
    notJoined: "{name}尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。",
    turnedOff: "{name}已關閉通知，不會收到繳款提醒。",
    noEmail: "{name}沒有 Email，不會收到繳款提醒。如需提醒，請直接聯絡。",
  },
  en: {
    notJoined: "{name} hasn't joined Condola and won't get payment reminders by Email. If a reminder is needed, contact them directly.",
    turnedOff: "{name} has turned off notifications and won't get payment reminders.",
    noEmail: "{name} has no Email address and won't get payment reminders. If a reminder is needed, contact them directly.",
  },
} as const;
export type LeftOutLine = { reason: "notJoined" | "turnedOff" | "noEmail"; text: string; fill?: { href: string; label: string } };
/** One line per reason, in the order of the story; in English one per person. 「補資料」 stands with the last missing Email. */
export function rentReminderLines(left: { notJoined: readonly string[]; turnedOff: readonly string[]; noEmail: readonly string[]; fillHref: string | null } | undefined, locale: Locale): LeftOutLine[] {
  if (!left) return [];
  return (["notJoined", "noEmail", "turnedOff"] as const).flatMap(reason => {
    const names = left[reason], groups = !names.length ? [] : locale === "en" ? names.map(name => [name]) : [names];
    return groups.map((group, index): LeftOutLine => ({ reason, text: copy[locale][reason].replace("{name}", () => group.join("、")),
      ...(reason === "noEmail" && left.fillHref && index === groups.length - 1 ? { fill: { href: left.fillHref, label: leasesCopy(locale).fill } } : {}) }));
  });
}

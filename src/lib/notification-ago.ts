import type { Locale } from "../i18n";

/**
 * PLT-43-AC6 (R10-NOTI-TIME, Ron 2026-11-21 「all choose A」): a notification row's {多久前}. Rules in the AC's
 * order, first match wins: under 1 minute (or in the future) 「剛剛」; under 60 minutes 「{n} 分鐘前」; under 24 hours
 * 「{n} 小時前」; the previous calendar day in the organization's time zone 「昨天」; 2–7 calendar days 「{n} 天前」;
 * then 「{M}/{D}」, or 「{YYYY}/{M}/{D}」 when not this year (the organization's calendar year).
 */
const words = {
  "zh-TW": { now: "剛剛", minutes: (n: number) => `${n} 分鐘前`, hours: (n: number) => `${n} 小時前`, yesterday: "昨天", days: (n: number) => `${n} 天前` },
  en: { now: "Just now", minutes: (n: number) => `${n} min ago`, hours: (n: number) => `${n} h ago`, yesterday: "Yesterday", days: (n: number) => `${n} days ago` },
} as const;

function localDate(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}
const dayNumber = (d: { year: number; month: number; day: number }) => Date.UTC(d.year, d.month - 1, d.day) / 86_400_000;

export function notificationAgo(occurredAt: string, now: Date, timeZone: string | null, locale: Locale): string {
  const at = new Date(occurredAt.includes("T") ? occurredAt : occurredAt.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  if (!Number.isFinite(at.getTime())) return "";
  const w = words[locale];
  const ms = now.getTime() - at.getTime();
  if (ms < 60_000) return w.now;
  if (ms < 3_600_000) return w.minutes(Math.floor(ms / 60_000));
  if (ms < 86_400_000) return w.hours(Math.floor(ms / 3_600_000));
  const zone = timeZone ?? "Asia/Taipei";
  let then, today;
  try { then = localDate(at, zone); today = localDate(now, zone); } catch { return ""; }
  const days = dayNumber(today) - dayNumber(then);
  if (days <= 1) return w.yesterday;
  if (days <= 7) return w.days(days);
  return then.year === today.year ? `${then.month}/${then.day}` : `${then.year}/${then.month}/${then.day}`;
}

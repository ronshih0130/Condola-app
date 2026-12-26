import { dictionary, type Locale } from "@/i18n";
import { slashDay } from "@/i18n/lanes/brand-v4-signer";
import { formatDate } from "@/server/format";
import type { CalendarMode } from "@/server/types";

/** A moment as the database writes it, 「2026-12-20 17:00:00+00」, on the day it was in Taiwan; a plain day stays what it is. */
export function taipeiDay(value: string): string {
  if (value.length <= 10) return value;
  const at = Date.parse(value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(at) ? value.slice(0, 10) : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
/** 2026/12/21, as 4.0 writes days in Chinese. English and a company that counts in ROC years keep the shared form. */
export function dayV4(value: string, locale: Locale, calendar: CalendarMode): string {
  const day = taipeiDay(value);
  return locale === "zh-TW" && calendar === "gregorian" ? slashDay(day) : formatDate(day, locale, calendar, dictionary(locale));
}

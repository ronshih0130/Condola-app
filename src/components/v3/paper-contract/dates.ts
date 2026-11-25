import { estimateDay, estimateTime } from "../../../lib/b066-estimate";
import { formatDate } from "../../../server/format";
import { dictionary, type Locale } from "../../../i18n";
import type { CalendarMode } from "../../../server/types";

export type PaperDateContext = { timezone: string; calendar: CalendarMode; locale: Locale };
// Same short date/time helpers as the other 3.0 cards; pad the frame's day (11/02).
export function paperDay(iso: string, context: PaperDateContext): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: context.timezone,
    year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  if (context.calendar === "roc") return formatDate(`${parts.year}-${parts.month}-${parts.day}`, context.locale, context.calendar, dictionary(context.locale));
  const [month, day] = estimateDay(iso, context.timezone).split("/");
  return `${month.padStart(2, "0")}/${day.padStart(2, "0")}`;
}
export function paperTime(iso: string, context: PaperDateContext): string {
  return `${paperDay(iso, context)} ${estimateTime(iso, context.timezone).split(" ")[1]}`;
}
export function paperSignedDay(date: string, context: PaperDateContext): string {
  // Gateway signedOn is a SQL date, not a UTC instant: preserve its day in every org.
  const iso = `${date.slice(0, 10)}T12:00:00Z`;
  const weekday = new Intl.DateTimeFormat(context.locale === "zh-TW" ? "zh-TW" : "en-US", { weekday: "short", timeZone: "UTC" })
    .format(new Date(iso)).replace(/^週/, "");
  return `${paperDay(iso, { ...context, timezone: "UTC" })}（${weekday}）`;
}

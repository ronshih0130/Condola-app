import type { Locale } from "../i18n";
import { electricityMonthLabel } from "../server/format";
import { addDays, monthBounds } from "../server/money";

/** MGT-198-AC4c: the first and last day of an electricity bill. */
export type BillPeriod = { start: string; end: string };
/** The longest period a bill may have, in days, both ends counted. */
export const BILL_DAYS = 366;

/**
 * A period in one word: `2026-11` for exactly one calendar month, `2026-11-01/2026-12-31` for any other. Words sort by their
 * first day, because no two registrations of a unit share a day.
 */
export function periodKey({ start, end }: BillPeriod): string {
  const month = monthBounds(start.slice(0, 7));
  return month.start === start && month.end === end ? start.slice(0, 7) : `${start}/${end}`;
}
export const periodOf = (key: string): BillPeriod => key.includes("/") ? { start: key.slice(0, 10), end: key.slice(11) } : monthBounds(key);
export const isPeriodKey = (key: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(key) || /^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/.test(key);

/** What a bill from `start` on covers unless the person says otherwise: until the end of that month, or of the next one when only one day is left. */
export function periodFrom(start: string): BillPeriod {
  const { end } = monthBounds(start.slice(0, 7));
  return { start, end: end > start ? end : monthBounds(addDays(end, 1).slice(0, 7)).end };
}
/** Both ends counted. */
export const periodDays = ({ start, end }: BillPeriod) => Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
export const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

const english = (day: string, year: boolean) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...(year && { year: "numeric" }), timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
/** 「2026/11/1」 / "Nov 1, 2026". Without the year where another day beside it has the same one. */
export const dayName = (day: string, locale: Locale, year = true) => locale === "en" ? english(day, year)
  : `${year ? `${day.slice(0, 4)}/` : ""}${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
/** The two days as they stand in a sentence: the year once when it is the same, after the first day in Chinese and after the last in English. */
export function periodEnds({ start, end }: BillPeriod, locale: Locale): { from: string; to: string } {
  const across = start.slice(0, 4) !== end.slice(0, 4);
  return { from: dayName(start, locale, locale !== "en" || across), to: dayName(end, locale, locale === "en" || across) };
}
/** 「2026/11/1 至 12/31」 / "Nov 1 to Dec 31, 2026": the name of a period that isn't one calendar month. */
export function periodName(period: BillPeriod, locale: Locale): string {
  const { from, to } = periodEnds(period, locale);
  return locale === "en" ? `${from} to ${to}` : `${from} 至 ${to}`;
}
/** 「2026年11月 電費」, 「2026/11/1 至 12/31 電費」: a line's text with its period, once. */
export function electricityPeriodLabel(period: BillPeriod, description: string, locale: Locale): string {
  if (!periodKey(period).includes("/")) return electricityMonthLabel(period.start, description);
  const text = description.trim(), days = periodName(period, locale);
  return !text || text.startsWith(days) ? text : `${days} ${text}`;
}

import type { Locale } from "../i18n";

/** The first and last day of an electricity bill. */
export type BillPeriod = { start: string; end: string };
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

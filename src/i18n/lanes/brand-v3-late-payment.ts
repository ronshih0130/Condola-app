import type { Locale } from "../index";

// MGT-200: money dated in a month whose owner report no longer changes (AC1, AC2), or before the owner's first report (AC7). zh-TW and en verbatim.
const copy = {
  "zh-TW": {
    note: "{month} 月的屋主報表不會再變動。請照實填寫日期，{item}會計入 {next} 月的報表。",
    saved: "{month} 月的屋主報表不會再變動，{item}因此計入 {next} 月的報表。",
    owner: "{month} 月已結算，因此計入本月報表。",
    firstNote: "此屋主的報表從 {month} 月開始。請照實填寫日期，{item}會計入 {next} 月的報表。",
    firstClosedNote: "此屋主的報表從 {month} 月開始，且 {month} 月的報表不會再變動。請照實填寫日期，{item}會計入 {next} 月的報表。",
    firstSaved: "此屋主的報表從 {month} 月開始，{item}因此計入 {next} 月的報表。",
    firstOwner: "此筆日期早於第一份報表，因此計入本月報表。",
    payment: "此筆款項",
    expense: "此筆支出",
  },
  en: {
    note: "The owner's {month} report no longer changes. Keep the real date; {item} counts in the {next} report.",
    saved: "The owner's {month} report no longer changes, so {item} counts in the {next} report.",
    owner: "{month} was already settled, so it is included in this report.",
    firstNote: "This owner's reports start in {month}. Keep the real date; {item} counts in the {next} report.",
    firstClosedNote: "This owner's reports start in {month}, and that report no longer changes. Keep the real date; {item} counts in the {next} report.",
    firstSaved: "This owner's reports start in {month}, so {item} counts in the {next} report.",
    firstOwner: "This is dated before the first report, so it is included in this one.",
    payment: "this payment",
    expense: "this expense",
  },
};
const NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export type LateMoney = {
  /** The real date. */
  day: string;
  /** YYYY-MM it counts in. */
  month: string;
  /** YYYY-MM of the owner's first report, when the date is before it. */
  start?: string | null;
  item?: "payment" | "expense";
};

/** The name of a month (YYYY-MM or a day in it) as these sentences write it. */
export const monthName = (locale: Locale, value: string, withYear: boolean) => {
  const year = value.slice(0, 4), number = Number(value.slice(5, 7));
  return locale === "en" ? NAMES[number - 1] + (withYear ? ` ${year}` : "") : (withYear ? `${year} 年 ` : "") + number;
};

/** Both months show their year when the years differ. */
export function lateMoneyText(locale: Locale, kind: "note" | "saved" | "owner", { day, month, start, item = "payment" }: LateMoney) {
  const words = copy[locale], first = start || day;
  const years = first.slice(0, 4) !== month.slice(0, 4);
  const name = (value: string) => monthName(locale, value, years);
  const text = !start ? words[kind] : kind === "owner" ? words.firstOwner : kind === "saved" ? words.firstSaved : start === month ? words.firstNote : words.firstClosedNote;
  return text.replaceAll("{month}", name(first)).replace("{next}", name(month)).replace("{item}", words[item]);
}

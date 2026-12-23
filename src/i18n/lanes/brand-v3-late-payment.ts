import type { Locale } from "../index";

// MGT-200: a payment dated in a month whose owner report no longer changes. zh-TW and en verbatim (AC1, AC2), except `saved`.
const copy = {
  "zh-TW": {
    note: "{month} 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 {next} 月的報表。",
    saved: "{month} 月的屋主報表不會再變動，此筆款項因此計入 {next} 月的報表。",
    owner: "{month} 月已結算，因此計入本月報表。",
  },
  en: {
    note: "The owner's {month} report no longer changes. Keep the real date; this payment counts in the {next} report.",
    saved: "The owner's {month} report no longer changes, so this payment counts in the {next} report.",
    owner: "{month} was already settled, so it is included in this report.",
  },
};
const NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** `day` is the real date, `month` the YYYY-MM it counts in. Both months show their year when the years differ. */
export function latePaymentText(locale: Locale, kind: "note" | "saved" | "owner", day: string, month: string) {
  const years = day.slice(0, 4) !== month.slice(0, 4);
  const name = (value: string) => {
    const year = value.slice(0, 4), number = Number(value.slice(5, 7));
    return locale === "en" ? NAMES[number - 1] + (years ? ` ${year}` : "") : (years ? `${year} 年 ` : "") + number;
  };
  return copy[locale][kind].replace("{month}", name(day)).replace("{next}", name(month));
}

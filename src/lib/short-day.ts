/** 2027-01-06 as 「1/6」, "January 6" in English: the day before a time of day in a LINE message, the bell and an Email. */
export function shortDay(date: string, locale: string): string {
  const [month, day] = date.split("-").slice(1).map(Number);
  return locale === "en" ? `${new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1)))} ${day}` : `${month}/${day}`;
}

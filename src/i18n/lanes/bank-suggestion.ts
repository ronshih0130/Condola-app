import type { Locale } from "../index";

/** What a suggested match on 銀行對帳 is about (Design 2026-12-24). months: YYYY-MM of the bills; none when that can't be told. */
export type MatchAbout = { place: string; months: string[] };

const enMonth = (month: number) => new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1)));
const enList = new Intl.ListFormat("en", { type: "conjunction" });

/** 「林小美，青田街 3 樓 A，12 月帳單」; two months are 「11、12 月帳單」. */
export function matchAbout(tenant: string, about: MatchAbout, locale: Locale): string {
  const months = about.months.map(month => Number(month.slice(5)));
  if (locale !== "en") return [tenant, about.place, months.length ? `${months.join("、")} 月帳單` : ""].filter(Boolean).join("，");
  return [tenant, about.place, months.length ? `${enList.format(months.map(enMonth))} ${months.length === 1 ? "bill" : "bills"}` : ""].filter(Boolean).join(", ");
}

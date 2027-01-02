import { dictionary, type Locale } from "@/i18n";
import { brandV3OwnerUnitsCopy } from "@/i18n/lanes/brand-v3-owner-units";
import type { OwnerUnitMonth } from "@/server/b092-owner-unit";
import type { OwnerUnitRow } from "@/server/b092-owner-units";
import { formatDate } from "@/server/format";
import type { NextLease } from "@/server/own39-next-lease";
import type { CalendarMode } from "@/server/types";
import { monthStatusText } from "../v3/owner/unit";
import { nextLeaseText, shownNext, statusText } from "../v3/owner/units";

/** The words of 3.0 as Brand 4.0 writes them on the owner's 首頁 and on one home: a comma instead of 「・」, and 2027/1/11.
 * Never around a sentence with a name in it: 「瑪麗亞・桑托斯」 is one person. */
const comma = (text: string) => text.replace("・", "，");

/** 2027/1/11; a company that counts in ROC years keeps its own form. */
export function ownerDate(value: string | null, locale: Locale, calendar: CalendarMode = "gregorian") {
  if (!value) return "";
  return locale === "zh-TW" && calendar === "gregorian" ? `${value.slice(0, 4)}/${Number(value.slice(5, 7))}/${Number(value.slice(8, 10))}` : formatDate(value, locale, calendar, dictionary(locale));
}
/** 「已簽約，2027/1/11 起租」: figures and characters keep a space between them. */
export const nextLeaseWords = (next: NextLease, locale: Locale, calendar: CalendarMode = "gregorian") =>
  next.waitingFor ? nextLeaseText(next, locale, calendar) : comma(brandV3OwnerUnitsCopy(locale).signed(ownerDate(next.startDate, locale, calendar).replace(/(\/\d+)$/, "$1 ")));

export function monthWords(month: OwnerUnitMonth, currency: string | null, locale: Locale, calendar?: CalendarMode) {
  const text = monthStatusText(month, currency, locale, calendar, value => ownerDate(value, locale, calendar));
  return text && comma(text);
}
export function rowWords(row: OwnerUnitRow, locale: Locale, calendar?: CalendarMode) {
  const next = shownNext(row);
  if (next) return nextLeaseWords(next, locale, calendar);
  const text = statusText(row, locale, calendar, value => ownerDate(value, locale, calendar));
  return text && comma(text);
}

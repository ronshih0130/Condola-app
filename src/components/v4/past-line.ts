import { dictionary, type Locale } from "@/i18n";
import { slashDay } from "@/i18n/lanes/brand-v4-signer";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { tenantLeaseHistoryCopy } from "@/i18n/tenant-lease-history";
import { formatDate } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import type { TenantEndedLeaseSummary } from "@/server/tenant-lease-history";
import type { CalendarMode } from "@/server/types";

/** Brand 4.0: how a lease that has ended is written in one line, in 過去的租約 and in 訊息. Words only, no reads. */
export const dayOf = (day: string, locale: Locale, calendar: CalendarMode) => locale === "zh-TW" && calendar === "gregorian" ? slashDay(day.slice(0, 10)) : formatDate(day, locale, calendar, dictionary(locale));
export const pastPlace = (lease: TenantEndedLeaseSummary) => displaySampleName([lease.propertyLabel, lease.unitLabel, lease.roomLabel].filter(Boolean).join(" "));
export const period = (lease: TenantEndedLeaseSummary, locale: Locale, calendar: CalendarMode) => `${dayOf(lease.startsOn, locale, calendar)}–${lease.endsOn ? dayOf(lease.endsOn, locale, calendar) : tenantLeaseHistoryCopy(locale).noEnd}`;
export const comma = (locale: Locale) => locale === "zh-TW" ? "，" : ", ";
export const colon = (locale: Locale) => locale === "zh-TW" ? "：" : ": ";
/** The recorded day of moving out, only where it says something: before the contract's last day, or where the contract has none. */
export const movedOutEarly = ({ movedOutOn: day, endsOn }: TenantEndedLeaseSummary) => day && (!endsOn || day < endsOn.slice(0, 10)) ? day : null;
/** 「已結束，2025/10/1–2027/9/30，2026/12/10 搬離」: the contract's own dates, then the day somebody moved out when the company recorded one.
 * No-break spaces, so that the day and 「搬離」 stay on one line. */
export const pastLine = (lease: TenantEndedLeaseSummary, locale: Locale, calendar: CalendarMode) => [tenantLeaseHistoryCopy(locale).ended, period(lease, locale, calendar),
  ...(movedOutEarly(lease) ? [brandV4TenantCopy(locale).movedOut.replace("{date}", dayOf(movedOutEarly(lease)!, locale, calendar)).replace(/ /g, "\u00a0")] : [])].join(comma(locale));

/** An address to call for the company's phone, which is free text: only when it is one number, without its extension. Null: show the text alone. */
export function phoneHref(text: string): string | null {
  const one = text.trim().replace(/\s*(?:#|ext\.?|分機|轉)\s*\d+$/i, "").trim(), digits = one.replace(/\D/g, "");
  const known = one.startsWith("+") ? digits.length >= 8 && digits.length <= 15 : digits.length >= 7 && digits.length <= 11;
  return /^\+?[\d ()-]+$/.test(one) && !/^\+.*\(0\)/.test(one) && known ? `tel:${one.startsWith("+") ? "+" : ""}${digits}` : null;
}

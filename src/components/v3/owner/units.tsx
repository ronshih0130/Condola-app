import React from "react";
import Link from "@/components/link";
import { dictionary, type Locale } from "../../../i18n";
import { brandV3OwnerStateCopy } from "../../../i18n/lanes/brand-v3";
import { brandV3OwnerUnitsCopy } from "../../../i18n/lanes/brand-v3-owner-units";
import type { OwnerUnitRow, OwnerUnits } from "../../../server/b092-owner-units";
import { formatDate, moneyLabel } from "../../../server/format";
import type { NextLease } from "../../../server/own39-next-lease";
import type { PaymentDay } from "../../../server/owner-payment-days";
import { displaySampleName } from "../../../server/sandbox-data";
import type { CalendarMode } from "../../../server/types";

/** RO-UNIT (OWN-33-AC2): the read-only panel of one space; a room carries `?room=`. */
export const ownerUnitHref = (row: Pick<OwnerUnitRow, "unitId" | "roomId">) =>
  `/o/units/${encodeURIComponent(row.unitId)}${row.roomId ? `?room=${encodeURIComponent(row.roomId)}` : ""}`;

/** OWN-39-AC1: 「你已簽署，等待{誰}簽署」 or 「已簽約・{日期}起租」, with the date as on the unit page (OQ-079). */
export function nextLeaseText(next: NextLease, locale: Locale, calendar: CalendarMode): string {
  const c = brandV3OwnerUnitsCopy(locale);
  if (!next.waitingFor) return c.signed(formatDate(next.startDate, locale, calendar, dictionary(locale)));
  return c.waiting(next.waitingFor.who === "others" ? c.waitingOthers : next.waitingFor.name === null ? c.waitingTenant : displaySampleName(next.waitingFor.name));
}
/** PLT-60: a payment with its day, in the words of OWN-41. Null = the page's own words stand. `partial` = what they say about the open rest, null where they name none. */
export function paymentDayText(payment: PaymentDay | undefined, partial: string | null, locale: Locale, date: (value: string) => string): string | null {
  if (!payment) return null;
  const c = brandV3OwnerUnitsCopy(locale), { state, today } = payment, day = date(payment.day);
  if (state === "paid") return c.paidOn(day);
  if (state === "reported") return c.reportedOn(day);
  if (state === "open") return today ? c.openToday : c.openUntil(day);
  // Past its day the page's own words give no sum, so this gives none either.
  return !partial ? c.partialLate(day) : today ? c.partialToday(partial) : c.partialUntil(partial, day);
}
/** The next lease a row speaks about: on an empty space, or while the space's own lease is still being signed. Beside a
 * running lease the row keeps its payment status, and the unit page shows the next one below it (AC2). */
export function shownNext(row: Pick<OwnerUnitRow, "status" | "next">): NextLease | undefined {
  return row.next && (row.status === "vacant" || (row.status === "none" && row.next.current)) ? row.next : undefined;
}

/**
 * RO-UNITS (OWN-33-AC1/AC4): 「我的物件」, one line per authorised space: place, tenant (or 「租客」 when the company
 * hides names), rent, this month's status. Read-only; never a phone. A status the story does not name shows nothing.
 * Placement: under the v3 首頁 until 總覽 exists (OQ-095).
 */
export function statusText(row: OwnerUnitRow, locale: Locale, calendar: CalendarMode = "gregorian", date = (value: string) => formatDate(value, locale, calendar, dictionary(locale))): string | null {
  const c = brandV3OwnerUnitsCopy(locale), next = shownNext(row);
  if (next) return nextLeaseText(next, locale, calendar);
  const dated = paymentDayText(row.payment, row.status === "partial" && row.remainingMinor && row.currency ? c.partial(moneyLabel(row.remainingMinor, row.currency, locale)) : null, locale, date);
  if (dated) return dated;
  if (row.status === "paid") return c.paid;
  if (row.status === "settled") return c.settled;
  if (row.status === "overdue") return c.overdue;
  if (row.status === "partial" && row.remainingMinor && row.currency) return c.partial(moneyLabel(row.remainingMinor, row.currency, locale));
  if (row.status === "vacant" && row.vacantDays !== null) return row.vacantDays === 0 ? c.available : c.vacant(row.vacantDays);
  return null;
}

export function OwnerUnitsView({ result, locale, calendar, anchorProperty }: { result: OwnerUnits; locale: Locale; calendar?: CalendarMode; anchorProperty?: string }) {
  const c = brandV3OwnerUnitsCopy(locale);
  // OWN-33-AC4: nothing authorised (or not admitted) shows no section; OFF never reaches here.
  if (result.state === "off" || result.state === "forbidden" || (result.state === "ready" && result.rows.length === 0)) return null;
  if (result.state !== "ready") {
    const state = brandV3OwnerStateCopy(locale);
    return <section className="v3-owner-units owner-units card" data-testid="owner-units-error">
      <h2>{c.title}</h2><div role="alert"><p>{state.error}</p><a className="owner-action" href="/o">{state.retry}</a></div>
    </section>;
  }
  return <section className="v3-owner-units owner-units card" data-testid="owner-units">
    <h2>{c.title}</h2>
    <ul className="owner-units-lines">{result.rows.map((row, index) => {
      const status = statusText(row, locale, calendar), next = shownNext(row);
      // OWN-39-AC1/AC2: an empty space with a next lease reads and opens like a running one.
      const lease = row.status === "vacant" ? next : row;
      const body = <>
        <span className="owner-units-place">{displaySampleName(`${row.property} ${row.space}`)}</span>
        <span className="owner-units-sub">{!lease ? "—"
          : `${lease.tenant === null ? c.tenantHidden : displaySampleName(lease.tenant)}・${lease.rentMinor && lease.currency ? moneyLabel(lease.rentMinor, lease.currency, locale) : ""}`}</span>
        {status && <span className="owner-units-status">{status}</span>}
      </>;
      // RO-UNIT: a leased line opens its read-only panel (whole row, ≥44px); a vacant line without a next lease stays plain.
      // B-064 PLT-43-AC8: a notification's property parent anchors at that property's first line.
      const anchor = anchorProperty && row.propertyId === anchorProperty && result.rows.findIndex(r => r.propertyId === anchorProperty) === index
        ? `owner-property-${anchorProperty}` : undefined;
      return <li key={`${row.unitId}:${row.roomId ?? ""}`} id={anchor} className={`owner-units-line owner-units-${row.status}${lease ? " owner-units-linked" : ""}${next ? " owner-units-next" : ""}`}>
        {!lease ? body : <Link className="owner-units-link" href={ownerUnitHref(row)}>{body}</Link>}
      </li>;
    })}</ul>
  </section>;
}

/** Loading (OWN-33-AC4): skeletons only, never an amount. */
export function OwnerUnitsLoading({ locale }: { locale: Locale }) {
  return <section className="v3-owner-units owner-units card" aria-busy="true" data-testid="owner-units-loading">
    <h2>{brandV3OwnerUnitsCopy(locale).title}</h2>
    <div aria-hidden="true">{[0, 1, 2].map(i => <div className="owner-units-skeleton" key={i}><span /><span /></div>)}</div>
  </section>;
}

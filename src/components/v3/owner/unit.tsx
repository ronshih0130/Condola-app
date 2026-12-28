import React from "react";
import Link from "@/components/link";
import { dictionary, makeT, type Locale } from "../../../i18n";
import { brandV3OwnerStateCopy } from "../../../i18n/lanes/brand-v3";
import { brandV3OwnerDecidedCopy } from "../../../i18n/lanes/brand-v3-owner-decided";
import { brandV3OwnerUnitsCopy } from "../../../i18n/lanes/brand-v3-owner-units";
import { ticketRelayCopy } from "../../../i18n/lanes/brand-v3-ticket-relay";
import { MAINTENANCE_STATUS_WORD } from "../../../lib/b3-ticket-relay";
import type { OwnerUnitDetail, OwnerUnitMonth } from "../../../server/b092-owner-unit";
import { formatDate, moneyLabel } from "../../../server/format";
import type { NextLease } from "../../../server/own39-next-lease";
import { displaySampleName } from "../../../server/sandbox-data";
import type { CalendarMode } from "../../../server/types";
import { Illustration } from "../illustrations";
import { nextLeaseText, paymentDayText } from "./units";

/**
 * RO-UNIT (OWN-33-AC2/AC4), frame 「總覽・我的物件・信義路 2 樓」: one authorised space, read-only. Tenant (or 「租客」
 * when the company hides names), phone only when the gateway returns one, term, rent; 「最近的繳款」 per month with the
 * RO-UNITS status words; 「進行中的報修」 with the approved maintenance status words. No buttons, no forms.
 */
const Crumb = ({ locale }: { locale: Locale }) =>
  <nav className="owner-unit-crumb"><Link href="/o" data-testid="owner-unit-crumb">{brandV3OwnerUnitsCopy(locale).title}</Link></nav>;

/** The RO-UNITS wording per month; 'none' shows nothing. */
export function monthStatusText(month: OwnerUnitMonth, currency: string | null, locale: Locale, calendar: CalendarMode = "gregorian", date = (value: string) => formatDate(value, locale, calendar, dictionary(locale))): string | null {
  const c = brandV3OwnerUnitsCopy(locale);
  const dated = paymentDayText(month.payment, month.status === "partial" && month.remainingMinor && currency ? c.partial(moneyLabel(month.remainingMinor, currency, locale)) : null, locale, date);
  if (dated) return dated;
  if (month.status === "paid") return c.paid;
  if (month.status === "settled") return c.settled;
  if (month.status === "overdue") return c.overdue;
  if (month.status === "partial" && month.remainingMinor && currency) return c.partial(moneyLabel(month.remainingMinor, currency, locale));
  return null;
}

/** 租期 in the app's own date format (OQ-079; the org's ROC-calendar setting, as RO-DECIDED), joined by the frame's 「～」. */
export function termText(unit: Pick<OwnerUnitDetail, "startDate" | "endDate">, locale: Locale, calendar: CalendarMode): string | null {
  if (!unit.startDate) return null;
  const day = (value: string | null) => value ? formatDate(value, locale, calendar, dictionary(locale)) : "";
  return `${day(unit.startDate)}～${day(unit.endDate)}`;
}

type LeaseFacts = Pick<OwnerUnitDetail, "tenant" | "phone" | "startDate" | "endDate" | "rentMinor" | "currency">;
function Facts({ lease, locale, calendar }: { lease: LeaseFacts; locale: Locale; calendar: CalendarMode }) {
  const c = brandV3OwnerUnitsCopy(locale), t = makeT(locale), term = termText(lease, locale, calendar);
  return <dl className="owner-unit-facts">
    <div><dt>{c.tenant}</dt><dd data-testid="owner-unit-tenant">{lease.tenant === null ? c.tenantHidden : displaySampleName(lease.tenant)}</dd></div>
    {lease.phone !== null && <div><dt>{t("i_phone_label")}</dt><dd className="num" data-testid="owner-unit-phone">{lease.phone}</dd></div>}
    {term && <div><dt>{t("i_term")}</dt><dd className="num">{term}</dd></div>}
    {lease.rentMinor && lease.currency && <div><dt>{t("i_rent_label")}</dt><dd className="num">{moneyLabel(lease.rentMinor, lease.currency, locale)}</dd></div>}
  </dl>;
}
/** OWN-39-AC2: how far the lease has come, its facts (never a phone before it starts) and the signed copy. */
function NextLeaseBody({ next, locale, calendar }: { next: NextLease; locale: Locale; calendar: CalendarMode }) {
  const c = brandV3OwnerUnitsCopy(locale);
  return <>
    <p data-testid="owner-unit-next-state">{nextLeaseText(next, locale, calendar)}</p>
    <Facts lease={{ ...next, phone: null }} locale={locale} calendar={calendar} />
    {next.files?.map(file => <p key={file.href}><a className="owner-text-link" href={file.href} target="_blank" rel="noreferrer">{c.download}</a>{next.files!.length > 1 && file.name ? <> {file.name}</> : null}</p>)}
  </>;
}

export function OwnerUnitView({ unit, locale, calendar, contracts }: { unit: OwnerUnitDetail; locale: Locale; calendar: CalendarMode; contracts?: React.ReactNode }) {
  const c = brandV3OwnerUnitsCopy(locale), mnt = ticketRelayCopy(locale).mntStatus, next = unit.next;
  return <section className="v3-owner-unit owner-unit" data-testid="owner-unit">
    <Crumb locale={locale} />
    <h2>{displaySampleName(`${unit.property} ${unit.space}`)}</h2>
    <div className="owner-unit-card card">
      {unit.vacant && next ? <NextLeaseBody next={next} locale={locale} calendar={calendar} /> : <>
        {next?.current && <p data-testid="owner-unit-next-state">{nextLeaseText(next, locale, calendar)}</p>}
        <Facts lease={unit} locale={locale} calendar={calendar} />
      </>}
      {contracts}
    </div>
    {!unit.vacant && next && !next.current && <section className="owner-unit-card card" data-testid="owner-unit-next">
      <h3>{c.next}</h3>
      <NextLeaseBody next={next} locale={locale} calendar={calendar} />
    </section>}
    {unit.months.length > 0 && <section className="owner-unit-card card" data-testid="owner-unit-payments">
      <h3>{c.recentPayments}</h3>
      <ul className="owner-unit-lines">{unit.months.map(m => {
        const status = monthStatusText(m, unit.currency, locale, calendar);
        return <li key={m.month} className={`owner-unit-${m.status}`}>
          <span>{c.month(Number(m.month.slice(5)))}</span>
          {status && <span className="owner-unit-status">{status}</span>}
        </li>;
      })}</ul>
    </section>}
    {unit.repairs.length > 0 && <section className="owner-unit-card card" data-testid="owner-unit-repairs">
      <h3>{c.openRepairs}</h3>
      <ul className="owner-unit-lines">{unit.repairs.map(r => <li key={r.id}>
        <span>{r.title}</span><span className="owner-unit-status">{mnt[MAINTENANCE_STATUS_WORD[r.status]]}</span>
      </li>)}</ul>
    </section>}
    {unit.finished?.length ? <section className="owner-unit-card card" data-testid="owner-unit-finished">
      <h3>{c.finishedRepairs}</h3>
      <ul className="owner-unit-lines">{unit.finished.map(r => <li key={r.id}>
        <span>{r.title}</span><span className="owner-unit-status">{c.finishedOn(formatDate(r.day, locale, calendar, dictionary(locale)), mnt[MAINTENANCE_STATUS_WORD[r.status]])}</span>
      </li>)}</ul>
    </section> : null}
  </section>;
}

/** O-STATES read error in place, with an outline retry back to the same panel. */
export function OwnerUnitError({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const state = brandV3OwnerStateCopy(locale);
  return <section className="v3-owner-unit owner-unit" data-testid="owner-unit-error">
    <Crumb locale={locale} />
    <div className="owner-unit-card card" role="alert"><p>{state.error}</p><a className="owner-action" href={retryHref}>{state.retry}</a></div>
  </section>;
}

/** GS-03 / B1-NOPERM (as RO-DECIDED and RO-RULES): drawing 26, one sentence, one primary back home. No space is named. */
export function OwnerUnitNoPerm({ locale }: { locale: Locale }) {
  const copy = brandV3OwnerDecidedCopy(locale);
  return <section className="v3-owner-unit owner-unit owner-unit-noperm" data-testid="owner-unit-noperm">
    <Illustration name="26" /><p>{copy.noPerm}</p>
    <Link className="owner-action owner-primary" href="/o">{copy.home}</Link>
  </section>;
}

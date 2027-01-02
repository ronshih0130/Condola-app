import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { brandV3OwnerDecidedCopy } from "@/i18n/lanes/brand-v3-owner-decided";
import { brandV3OwnerUnitsCopy } from "@/i18n/lanes/brand-v3-owner-units";
import { ticketRelayCopy } from "@/i18n/lanes/brand-v3-ticket-relay";
import { MAINTENANCE_STATUS_WORD } from "@/lib/b3-ticket-relay";
import type { OwnerUnitDetail, OwnerUnitMonth } from "@/server/b092-owner-unit";
import { moneyLabel } from "@/server/format";
import type { NextLease } from "@/server/own39-next-lease";
import { displaySampleName } from "@/server/sandbox-data";
import type { CalendarMode } from "@/server/types";
import { listPhone } from "../v3/m/lists/rules";
import { monthWords, nextLeaseWords, ownerDate } from "./owner-words";

type Look = { locale: Locale; calendar: CalendarMode };
const TONE: Record<OwnerUnitMonth["status"], string> = { paid: "ok", settled: "mute", partial: "warn", overdue: "danger", none: "mute" };
/** A report that waits for confirmation is nothing to worry about, whatever the due day. */
const tone = (month: OwnerUnitMonth) => month.payment?.state === "reported" ? "mute" : TONE[month.status];
const Frame = ({ children, ...rest }: { children: ReactNode; role?: string; "data-testid": string }) => <div className="b4"><div className="b4-region b4-owner b4-owner-unit" {...rest}>{children}</div></div>;
const Back = ({ locale }: { locale: Locale }) => <Link className="b4-back" href="/o" data-testid="owner-unit-crumb"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{brandV3OwnerUnitsCopy(locale).title}</Link>;

function Facts({ lease, ...look }: Look & { lease: Pick<OwnerUnitDetail, "tenant" | "phone" | "startDate" | "endDate" | "rentMinor" | "currency"> }) {
  const c = brandV3OwnerUnitsCopy(look.locale), t = makeT(look.locale);
  return <dl className="b4-facts">
    <div><dt>{c.tenant}</dt><dd data-testid="owner-unit-tenant">{lease.tenant === null ? c.tenantHidden : displaySampleName(lease.tenant)}</dd></div>
    {lease.phone !== null ? <div><dt>{t("i_phone_label")}</dt><dd className="num" data-testid="owner-unit-phone">{listPhone(lease.phone)}</dd></div> : null}
    {lease.startDate ? <div><dt>{t("i_term")}</dt><dd className="num">{ownerDate(lease.startDate, look.locale, look.calendar)}～{ownerDate(lease.endDate, look.locale, look.calendar)}</dd></div> : null}
    {lease.rentMinor && lease.currency ? <div><dt>{t("i_rent_label")}</dt><dd className="num">{moneyLabel(lease.rentMinor, lease.currency, look.locale)}</dd></div> : null}
  </dl>;
}

/** OWN-39-AC2: its facts, never a phone before it starts, and the signed copy. */
function Next({ next, state, ...look }: Look & { next: NextLease; state?: ReactNode }) {
  const c = brandV3OwnerUnitsCopy(look.locale), files = next.files ?? [];
  return <section data-testid="owner-unit-next"><h2 className="b4-h2">{c.next}</h2>{state}
    <Facts lease={{ ...next, phone: null }} {...look} />
    {files.map(file => <p key={file.href}><a className="b4-lk" href={file.href} target="_blank" rel="noreferrer">{c.download}</a>{files.length > 1 && file.name ? <> <span className="b4-m">{file.name}</span></> : null}</p>)}
  </section>;
}

/** 租約與合約 as a row of its own; the words come from its reader. */
export const OwnerContractsRow = ({ href, title, status }: { href: string; title: string; status: string }) => <ul className="b4-list"><li><Link className="b4-lease" href={href} data-testid="owner-paper-entry">
  <span><b>{title}</b>{status ? <span className="b4-m">{status.replace("・", "，")}</span> : null}</span><svg className="go" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></Link></li></ul>;

/** Brand 4.0, one home of an owner (hub wave6 `ow-unit*`): the names, the data and the words of `v3/owner/unit`, with this month's status first. Read-only. */
export function OwnerUnitView({ unit, contracts, ...look }: Look & { unit: OwnerUnitDetail; /** 租約與合約, drawn by its own reader. */ contracts?: ReactNode }) {
  const { locale } = look, c = brandV3OwnerUnitsCopy(locale), mnt = ticketRelayCopy(locale).mntStatus, next = unit.next;
  // A late month comes first, then one that is partly paid and not due yet, then the newest that has a state.
  const now = unit.months.find(m => m.status === "overdue") ?? unit.months.find(m => m.status === "partial") ?? unit.months.find(m => monthWords(m, unit.currency, locale, look.calendar));
  const status = now ? monthWords(now, unit.currency, locale, look.calendar) : null;
  // The home's own lease is still being signed, or the home is empty and the next lease is all there is.
  const top = next && (unit.vacant || next.current) ? next : null;
  const state = next ? <p className={top ? "b4-say" : undefined} data-testid="owner-unit-next-state">{nextLeaseWords(next, locale, look.calendar)}</p> : null;
  return <Frame data-testid="owner-unit"><Back locale={locale} />
    <header><h1 className="b4-h1">{displaySampleName(unit.space)}</h1><p className="b4-m">{displaySampleName(unit.property)}</p></header>
    {top ? state : null}
    {now && status ? <p className={`b4-st ${tone(now)}`} data-testid="owner-unit-now">{c.month(Number(now.month.slice(5)))}{locale === "zh-TW" ? "" : ": "}{status}</p> : null}
    {unit.vacant ? null : <Facts lease={unit} {...look} />}
    {contracts}
    {next && (unit.vacant || !next.current) ? <Next next={next} state={unit.vacant ? null : state} {...look} /> : null}
    {unit.repairs.length ? <section data-testid="owner-unit-repairs"><h2 className="b4-h2">{c.openRepairs}</h2>
      <ul className="b4-list">{unit.repairs.map(r => <li key={r.id}><div>{r.title}</div><span className="b4-st mute">{mnt[MAINTENANCE_STATUS_WORD[r.status]]}</span></li>)}</ul></section> : null}
    {unit.finished?.length ? <section data-testid="owner-unit-finished"><h2 className="b4-h2">{c.finishedRepairs}</h2>
      <ul className="b4-list">{unit.finished.map(r => <li key={r.id}><div>{r.title}</div><span className="b4-st mute">{c.finishedOn(ownerDate(r.day, locale, look.calendar), mnt[MAINTENANCE_STATUS_WORD[r.status]])}</span></li>)}</ul></section> : null}
    {unit.months.length ? <section data-testid="owner-unit-payments"><h2 className="b4-h2">{c.recentPayments}</h2>
      <ul className="b4-list">{unit.months.map(m => {
        const text = monthWords(m, unit.currency, locale, look.calendar);
        return <li key={m.month}><div>{c.month(Number(m.month.slice(5)))}</div>{text ? <span className={`b4-st ${tone(m)}`}>{text}</span> : null}</li>;
      })}</ul></section> : null}
  </Frame>;
}

export function OwnerUnitError({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const state = brandV3OwnerStateCopy(locale);
  return <Frame data-testid="owner-unit-error"><Back locale={locale} /><div role="alert" className="b4-note danger"><p>{state.error}</p><a className="b4-btn" href={retryHref}>{state.retry}</a></div></Frame>;
}

/** Another owner's home or an unknown one: the page names no home. */
export function OwnerUnitNoPerm({ locale }: { locale: Locale }) {
  const copy = brandV3OwnerDecidedCopy(locale);
  return <Frame data-testid="owner-unit-noperm"><div className="b4-empty"><h1 className="b4-h1">{copy.noPerm}</h1><Link className="b4-btn" href="/o">{copy.home}</Link></div></Frame>;
}

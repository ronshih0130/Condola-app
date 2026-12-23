import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../i18n";
import { brandV3OwnerStateCopy } from "../../../i18n/lanes/brand-v3";
import { brandV3OwnerDecidedCopy } from "../../../i18n/lanes/brand-v3-owner-decided";
import { brandV3OwnerOverviewCopy } from "../../../i18n/lanes/brand-v3-owner-overview";
import { brandV3OwnerUnitsCopy } from "../../../i18n/lanes/brand-v3-owner-units";
import { trendMonths, type OwnerMoney, type OwnerSummary } from "../../../server/b062-owner-overview";
import type { OwnerUnitRow } from "../../../server/b092-owner-units";
import { moneyLabel } from "../../../server/format";
import { displaySampleName } from "../../../server/sandbox-data";
import type { CalendarMode } from "../../../server/types";
import { Illustration } from "../illustrations";
import { statusText } from "./units";

export const OWNER_OVERVIEW_HREF = "/o/overview";
/**
 * B-064 OWN-29-AC6 under B-062: the property parent of a notification is 總覽 scrolled to that property's 我的物件
 * line (the RO-UNITS anchor). Carries only the notification context keys and the (already held) property.
 */
export function ownerOverviewLandingHref(params: Record<string, string | string[] | undefined>, property: string) {
  const query = new URLSearchParams();
  for (const key of ["via", "nk", "nt", "nz"]) { const v = params[key]; if (typeof v === "string") query.set(key, v); }
  query.set("property", property);
  return `${OWNER_OVERVIEW_HREF}?${query.toString()}#owner-property-${encodeURIComponent(property)}`;
}
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (all, key: string) => key in values ? String(values[key]) : all);
const monthNumber = (month: string) => Number(month.slice(5, 7));

/**
 * O-HOME summary row (OWN-27-AC1/AC2): one whole-row link to 總覽. 「本月已確認繳款 NT${amount}，逾期未繳 {k} 筆。」, or
 * 「…，沒有逾期未繳。」 at k = 0, then the 「此列不是帳單…」 line. Rendered only when `ownerSummary` has data.
 */
export function OwnerSummaryLink({ summary, locale }: { summary: OwnerSummary; locale: Locale }) {
  const c = brandV3OwnerOverviewCopy(locale);
  const [before, after] = (summary.overdue > 0 ? c.summary : c.summaryNone).replace("{count}", String(summary.overdue)).split("{amount}");
  return <Link className="owner-summary-row" href={OWNER_OVERVIEW_HREF} data-testid="owner-summary-row">
    <span className="owner-summary-main"><b>{before}<span className="owner-num">{moneyLabel(summary.confirmedMinor, summary.currency, locale)}</span>{after}</b>
      <span className="owner-summary-note">{c.summaryNote}</span></span>
    <svg className="owner-summary-chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
  </Link>;
}
/** O-STATES: the summary row while loading holds its place with no amount (never NT$0) and no count. */
export function OwnerSummaryLoading() {
  return <div className="owner-summary-row owner-summary-loading" aria-busy="true" data-testid="owner-summary-loading">
    <span className="owner-overview-skeleton" aria-hidden="true"><span /><span /></span>
  </div>;
}

/** O-OVW (OWN-27-AC2, AC3, AC5, AC6): 空租率, 收入趨勢 and 逾期未繳明細; no solid primary. */
export function OwnerOverviewView({ units, money, locale, calendar }: { units: OwnerUnitRow[]; money: OwnerMoney; locale: Locale; calendar?: CalendarMode }) {
  const c = brandV3OwnerOverviewCopy(locale), u = brandV3OwnerUnitsCopy(locale);
  // OWN-39-AC4: a space whose signed lease hasn't started isn't empty.
  const vacant = units.filter(row => row.status === "vacant" && row.next?.state !== "signed");
  const months = money.month ? trendMonths(money.month) : [];
  // One bar set per currency that has any recorded receipt in the six months; amounts never mix currencies.
  const series = money.currencies.map(currency => ({ currency, values: months.map(month =>
    BigInt(money.receipts.find(row => row.month === month && row.currency === currency)?.minor ?? "0")) }))
    .filter(set => set.values.some(value => value > BigInt(0)));
  return <div className="v3-owner-overview" data-testid="owner-overview">
    {units.length > 0 ? <section className="owner-overview-card" data-testid="owner-vacancy" aria-labelledby="owner-vacancy-title">
      <h2 id="owner-vacancy-title">{c.vacancy}</h2>
      <p className="owner-overview-lead">{fill(c.vacancyLead, { total: units.length, count: vacant.length })}</p>
      {vacant.length > 0 ? <ul className="owner-overview-rows">{vacant.map(row => <li key={`${row.unitId}:${row.roomId ?? ""}`}>
        <span className="owner-overview-place">{displaySampleName(`${row.property} ${row.space}`)}</span>
        <span className="owner-overview-value">{statusText(row, locale, calendar)}</span>
      </li>)}</ul> : null}
    </section> : null}
    <section className="owner-overview-card" data-testid="owner-trend" aria-labelledby="owner-trend-title">
      <h2 id="owner-trend-title">{c.trend}</h2>
      {series.length === 0 ? <p className="owner-overview-blank" data-testid="owner-trend-empty">{c.trendEmpty}</p> : <>
        {series.map(set => {
          const max = set.values.reduce((a, b) => a > b ? a : b, BigInt(0));
          return <ul className="owner-trend-bars" key={set.currency} data-currency={set.currency}>{months.map((month, index) => {
            const value = set.values[index];
            const height = Number(value * BigInt(1000) / max) / 10;
            return <li key={month}>
              <span className="owner-trend-track" aria-hidden="true"><i style={{ height: `${height}%` }} /></span>
              <span className="owner-trend-label">{u.month(monthNumber(month))}</span>
              <span className="owner-sr-only">{moneyLabel(value.toString(), set.currency, locale)}</span>
            </li>;
          })}</ul>;
        })}
        <p className="owner-overview-note">{c.trendNote}</p>
      </>}
    </section>
    {money.overdue.length > 0 ? <section className="owner-overview-card" data-testid="owner-overdue" aria-labelledby="owner-overdue-title">
      <h2 id="owner-overdue-title">{c.overdue}</h2>
      <p className="owner-overview-lead owner-overdue-lead">{fill(c.overdueLead, { count: money.overdue.length })}</p>
      <ul className="owner-overview-rows owner-overdue-rows">{money.overdue.map(row => <li key={row.invoiceId} data-testid="owner-overdue-row">
        <span className="owner-overdue-main"><b>{row.tenant === null ? u.tenantHidden : displaySampleName(row.tenant)}・{displaySampleName(`${row.property} ${row.space}`)}</b>
          <span className="owner-overview-meta">{u.month(monthNumber(row.month))}・<span className="owner-num">{moneyLabel(row.outstandingMinor, row.currency, locale)}</span></span></span>
        <Link className="owner-action" href={`/o/statements?month=${encodeURIComponent(row.month)}`}>{c.report}</Link>
      </li>)}</ul>
    </section> : null}
  </div>;
}

/** O-STATES on 總覽 (OWN-27-AC7): skeletons hold the cards; no amount, count or month is shown. */
export function OwnerOverviewLoading() {
  return <div className="v3-owner-overview" aria-busy="true" data-testid="owner-overview-loading">
    {[0, 1, 2].map(i => <div className="owner-overview-card" key={i} aria-hidden="true">
      <span className="owner-overview-skeleton"><span /><span /></span><span className="owner-overview-skeleton"><span /><span /></span>
    </div>)}
  </div>;
}
/** O-STATES error in place: 「目前無法載入，請再試一次。」 + 「再試一次」 (solid; the only action on the page). */
export function OwnerOverviewError({ locale }: { locale: Locale }) {
  const state = brandV3OwnerStateCopy(locale);
  return <div className="v3-owner-overview" data-testid="owner-overview-error">
    <div className="owner-overview-card" role="alert"><p>{state.error}</p>
      <a className="owner-action owner-primary" href={OWNER_OVERVIEW_HREF}>{state.retry}</a></div>
  </div>;
}
/** GS-03 / B1-NOPERM (as RO-DECIDED / RO-UNIT): drawing 26, one sentence, one primary back home. */
export function OwnerOverviewNoPerm({ locale }: { locale: Locale }) {
  const copy = brandV3OwnerDecidedCopy(locale);
  return <div className="v3-owner-overview owner-overview-noperm" data-testid="owner-overview-noperm">
    <Illustration name="26" /><p>{copy.noPerm}</p>
    <Link className="owner-action owner-primary" href="/o">{copy.home}</Link>
  </div>;
}

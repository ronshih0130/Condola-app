import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../i18n";
import { brandV3TopupCopy } from "../../../i18n/lanes/brand-v3-topup";
import { topupMoney } from "../../../lib/deposit-topup";
import type { TopupView } from "../../../server/mf3-deposit-topup";
import { displaySampleName } from "../../../server/sandbox-data";
import { TopupSheet } from "./topup-sheet";
import { TopupEntries } from "./entries";

/**
 * MO-TOPUP (MGT-151-AC1/AC2; frames 「第七輪・第二批」) for staff: the crumb, the lead, the card titled 結算（三方同一版） and
 * 「記錄已收」. The tenant and the owner read the same figures in sent.tsx.
 */
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

function Figures({ view, locale }: { view: TopupView; locale: Locale }) {
  const c = brandV3TopupCopy(locale), money = (minor: string) => topupMoney(minor, view.currency, view.minorUnit);
  return <>
    <p className="v3-topup-kv"><span>{c.deposit}</span><b className="num">{money(view.depositMinor)}</b></p>
    <p className="v3-topup-kv"><span>{c.deductions}</span><b className="num">{money(view.deductionMinor)}</b></p>
    <p className="v3-topup-sum" data-testid="topup-line"><b>{fill(c.line, { owed: money(view.owedMinor), paid: money(view.paidMinor) })}</b></p>
  </>;
}

export function TopupStaffView({ view, locale }: { view: TopupView; locale: Locale }) {
  const c = brandV3TopupCopy(locale), t = makeT(locale);
  const tenant = view.tenant ? displaySampleName(view.tenant) : "";
  const owed = topupMoney(view.owedMinor, view.currency, view.minorUnit);
  return <section className="v3-topup" data-testid="topup-staff">
    <nav className="v3-topup-crumb" aria-label={c.title}>
      <Link href="/m/leases">{t("i_nav_leases")}</Link><span aria-hidden="true">›</span>
      {tenant ? <><Link href={`/m/leases/${encodeURIComponent(view.leaseId)}`}>{tenant}</Link><span aria-hidden="true">›</span></> : null}
      <span aria-current="page">{c.title}</span>
    </nav>
    <div className="v3-topup-head">
      <h1>{tenant ? fill(c.titleWith, { tenant }) : c.title}</h1>
      {/* Nothing owed and only voided entries: the sentence would be wrong. */}
      {view.owedMinor === "0" && view.entries.every(entry => entry.voided) ? null : <p data-testid="topup-lead"><b>{fill(c.lead, { amount: owed })}</b></p>}
    </div>
    <div className="v3-topup-card">
      <h2>{c.card}</h2>
      <Figures view={view} locale={locale} />
      {view.entries.length ? <><h3>{c.entries}</h3><TopupEntries view={view} locale={locale} /></> : null}
      {view.canRecord ? <TopupSheet locale={locale} leaseId={view.leaseId} settlementId={view.settlementId}
        currency={view.currency} minorUnit={view.minorUnit} owedMinor={view.owedMinor} paidMinor={view.paidMinor} toOwner={view.collector === "owner"} /> : null}
    </div>
  </section>;
}

/** GS-02 read error in place, with 「再試一次」 as the page's one action. */
export function TopupError({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const c = brandV3TopupCopy(locale);
  return <section className="v3-topup" data-testid="topup-error">
    <div className="v3-topup-head"><h1>{c.title}</h1></div>
    <div className="v3-topup-card" role="alert"><p>{c.readFailed}</p><a className="btn pri" href={retryHref}>{c.retry}</a></div>
  </section>;
}

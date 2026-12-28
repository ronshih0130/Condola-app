"use client";

import React, { useId, type ReactNode } from "react";
import Link from "@/components/link";
import { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { lateMoneyText } from "@/i18n/lanes/brand-v3-late-payment";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { openTopupCopy } from "@/i18n/lanes/brand-v3-open-topup";
import { recordMoneyCopy as c } from "@/i18n/lanes/brand-v3-record-money";
import { topupMoney } from "@/lib/deposit-topup";
import { PaymentMonthNote } from "../v3/m/money/payment-month-note";
import { SheetV4 } from "./sheet";
import { money, optionLabel, OwnerReview, useRecordMoney, type RecordMoneyProps } from "../v3/m/record-money/form";
import { MaybeRecorded, StillWaiting, WaitingReports } from "../waiting-reports";

/** A refusal that is about one field stands under that field. */
const FIELD: Record<string, "amount" | "date" | "last5"> = { [c.errors["errors.amountTooHigh"]]: "amount", [c.errors["errors.amount"]]: "amount",
  [c.errors["errors.date"]]: "date", [c.errors["errors.paidFuture"]]: "date", [c.errors["errors.last5"]]: "last5" };

/** The page around the form (`mo-rec*`): the way back, the title, and the states without a form. */
export function RecordMoneyFrameV4({ backHref, state, title = c.title, testId = "record-money-v4", link, children }: { backHref: string; state: string; title?: string; testId?: string; /** MGT-245. */ link?: { href: string; label: string } | null; children: ReactNode }) {
  return <div className="b4"><div className="b4-region"><section className="b4-record" data-testid={testId} data-state={state}>
    <Link className="b4-back" href={backHref}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{/^\/m\/payments(?:[?#]|$)/.test(backHref) ? brandV3NavigationCopy("zh-TW").money : c.back}</Link>
    <h1 className="b4-h1">{title}</h1>{link ? <Link className="b4-lk" href={link.href} data-testid="to-prepaid">{link.label}</Link> : null}{children}
  </section></div></div>;
}

/** 「記錄收到的錢」 in 4.0: the 3.0 form's own state, questions and sentences (useRecordMoney); only the markup is new. */
export function RecordMoneyFormV4({ cancelHref, unread, ...props }: RecordMoneyProps) {
  const f = useRecordMoney(props), { lease, topup, done, error } = f, owed = openTopupCopy("zh-TW"), id = useId(), partial = moneyPageCopy("zh-TW"), locale = "zh-TW" as const;
  if (done) return <div className="b4-form" aria-live="polite">
    {done === "same" ? <p className="b4-say" data-testid="not-recorded-again">{mgt226Copy(locale).notAgain}</p> : <>
      <div><p className="b4-say">{done.message}</p>
        {done.remainder > 0 ? <><p><b className="b4-st warn">{partial.partial}</b></p>
          <p className="b4-m">{partial.partialAmounts.replace("{paid}", money(done.paid, done.currency)).replace("{balance}", money(done.remainder, done.currency))}</p></> : null}
        {done.late ? <p data-testid="payment-month-saved">{lateMoneyText(locale, "saved", done.late)}</p> : null}</div>
      <dl className="b4-facts"><div><dt>{c.tenant}</dt><dd>{done.who}</dd></div></dl></>}
    <div className="b4-record-end"><button className="b4-btn pri" type="button" onClick={f.reset}>{c.again}</button><a className="b4-lk" href={cancelHref}>{c.back}</a></div>
  </div>;
  if (!f.known.length && !f.dialog && unread) return <div className="b4-empty" data-testid="record-money-unread" role="alert"><p className="b4-say">{c.unavailable}</p><a className="b4-btn" href={unread.retryHref}>{c.retry}</a></div>;
  if (!f.known.length && !f.dialog) return <div className="b4-empty" data-testid="record-money-empty"><p className="b4-say">{c.empty}</p><a className="b4-btn" href={cancelHref}>{c.back}</a></div>;
  const at = error ? FIELD[error] : undefined, frozen = f.pending !== null;
  const says = (field: "amount" | "date" | "last5") => at === field && !frozen && !f.unseen && !f.asks;
  const line = (field: "amount" | "date" | "last5") => says(field) ? <span className="b4-err" role="alert" id={`${id}-${field}`} ref={f.alertRef} tabIndex={-1}>{error}</span> : null;
  const told = (field: "amount" | "date" | "last5") => says(field) ? { "aria-invalid": true, "aria-describedby": `${id}-${field}` } as const : {};
  const only = !lease && !!topup, settlement = `/m/leases/${topup?.leaseId}?tab=settlement`;
  return <><form className="b4-form" onSubmit={f.submit}>
    <fieldset className="b4-form" disabled={f.saving || frozen}>
      <label className="b4-f">{c.tenant}<select className="b4-inp" required value={f.leaseId} onChange={event => f.choose(event.target.value)}>
        {props.choices.map(choice => <option key={choice.leaseId} value={choice.leaseId}>{optionLabel(choice)}</option>)}
        {f.settlementOnly.length ? <optgroup label={owed.list}>{f.settlementOnly.map(row => <option key={row.leaseId} value={row.leaseId}>{optionLabel(row)}</option>)}</optgroup> : null}</select></label>
      {f.ownerLine && <p className="b4-note">{f.ownerLine}</p>}
      {lease ? <p className="b4-owe" data-testid="record-money-balance"><span className="b4-m">{lease.ended ? leaseEndCopy(locale).leaseEnded : c.balance.replace("{money}", "").trim()}</span> <b className="b4-amt">{money(lease.balanceMinor, lease.currency)}</b></p> : null}
      {unread?.line}
      {/* MGT-151-AC7: that money is recorded on the 退租結算, never on a bill here. Without an open bill there is nothing to fill in. */}
      {topup ? <div className="b4-note" data-testid="record-money-topup"><p>{(lease ? owed.withBills : owed.noBill).replace("{amount}", topupMoney(topup.amountMinor, topup.currency, topup.minorUnit))}</p>
        {lease ? <a className="b4-lk" href={settlement}>{owed.go}</a> : null}</div> : null}
      {only ? null : f.seen === null ? <WaitingReports locale={locale} reports={f.reports} onOther={f.other} /> : <>
        <div className="b4-record-field"><label className="b4-f">{c.amount}<input className="b4-inp" required type="number" inputMode="decimal" min="0.01" step="0.01" value={f.amount} {...told("amount")} onChange={event => f.setAmount(event.target.value)} /></label>{line("amount")}</div>
        <div className="b4-record-field"><label className="b4-f">{c.date}<input className="b4-inp" required type="date" value={f.paidOn} {...told("date")} onChange={event => f.setPaidOn(event.target.value)} /></label>{line("date")}
          {lease ? <PaymentMonthNote locale={locale} of={{ leaseId: lease.leaseId }} day={f.paidOn} /> : null}</div>
        <label className="b4-f">{c.method}<select className="b4-inp" value={f.method} onChange={event => f.setMethod(event.target.value === "bank_transfer" ? "bank_transfer" : "cash")}>
          <option value="cash">{c.cash}</option><option value="bank_transfer">{c.transfer}</option></select></label>
        {f.needsLast5 ? <div className="b4-record-field"><label className="b4-f">{c.last5}<input className="b4-inp" required={!f.owner} inputMode="numeric" maxLength={5} pattern="[0-9]{5}" value={f.last5} {...told("last5")} onChange={event => f.setLast5(event.target.value)} /></label>{line("last5")}</div> : null}
        <label className="b4-f">{c.reference}<textarea className="b4-inp" rows={1} value={f.reference} onChange={event => f.setReference(event.target.value)} /></label>
        {f.unseen ? <WaitingReports locale={locale} reports={f.reports.filter(report => !f.seen?.includes(report.id))} onOther={f.other} />
          : f.asks && f.recorded ? <MaybeRecorded key={f.recorded.question.shown} locale={locale} question={f.recorded.question} onSame={() => f.setDone("same")} onOther={() => f.recorded && f.setMaybe({ ...f.recorded, other: true })} />
          : f.reports.length > 0 ? <div className="b4-note"><StillWaiting locale={locale} /></div> : null}
      </>}
    </fieldset>
    {!f.dialog && error && !f.unseen && !f.asks && (frozen || !at) ? <p className="b4-note danger" role="alert" ref={f.alertRef} tabIndex={-1}>{error}</p> : null}
    <div className="b4-record-end">
      {only ? <a className="b4-btn pri" href={settlement}>{owed.go}</a> : f.seen === null || f.unseen || f.asks ? null : <button className="b4-btn pri" type="submit" disabled={f.saving || !lease} aria-busy={f.saving || undefined}>{frozen ? c.retry : f.owner ? c.next : c.submit}</button>}
      <a className="b4-lk" href={cancelHref}>{c.cancel}</a></div>
  </form>
    {f.dialog && <SheetV4 title={f.dialog.title} close={c.cancel} back={f.dialog}>
      <OwnerReview dialog={f.dialog} v4 />
    </SheetV4>}
  </>;
}

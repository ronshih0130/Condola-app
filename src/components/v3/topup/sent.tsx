import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../i18n";
import { sentSettlementCopy } from "../../../i18n/lanes/brand-v3-sent-settlement";
import { brandV3TopupCopy } from "../../../i18n/lanes/brand-v3-topup";
import { topupDay, topupMoney } from "../../../lib/deposit-topup";
import { displaySampleName } from "../../../server/sandbox-data";
import type { SentLine, SentSettlement, SentVersion } from "../../../server/sent-settlement";

/**
 * TEN-48 / OWN-22 (drawings ten-moveout, ten-moveout-empty, own-moveout): the sent settlement, read only. The tenant and the
 * owner see the same version: deductions with their evidence, what goes back or is owed, what was paid, earlier versions.
 */
export const sentAt = (iso: string) => new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)).replace(/\s/g, " ");

/** What the two pages (3.0 and 4.0) say about the server's position. */
export function sentFigures(view: SentSettlement) {
  const p = view.position, zero = BigInt(0), [now] = view.versions, none = now.lines.length === 0, nothing = none && BigInt(now.depositMinor) === zero;
  // The same figures as the company's own page: a payment above what is owed, or a later correction, doesn't change what is owed.
  const paid = BigInt(p.toppedUpMinor), short = BigInt(p.totalMinor) - BigInt(p.depositMinor) + BigInt(p.refundedMinor), owed = short > zero ? short : zero;
  // What goes back in all, from the server's figures: with what the tenant paid on top. Then that has its own row and the
  // rows add up; the line about what is owed is only for a tenant who still owes something.
  const back = BigInt(p.remainingRefundMinor) + BigInt(p.refundedMinor) - BigInt(p.remainingTopupMinor), addsUp = paid > zero && back > zero;
  return { none, nothing, allBack: none && !nothing, owes: BigInt(p.topupDueMinor) > zero, paid, owed, back, addsUp,
    showsLine: addsUp ? BigInt(p.remainingTopupMinor) > zero : owed > zero || paid > zero, noRefundYet: !view.refunds.length && (addsUp || BigInt(p.refundDueMinor) > zero) };
}
export const evidenceHref = (view: SentSettlement, version: SentVersion, line: SentLine, id: string) => `/api/sent-settlement?${new URLSearchParams({ leaseId: view.leaseId, settlementId: view.settlementId, versionNo: String(version.versionNo), lineId: line.lineId, evidenceId: id })}`;

export function SentSettlementNone({ firm, locale }: { firm: string; locale: Locale }) {
  const c = sentSettlementCopy(locale);
  return <section className="v3-topup" data-testid="sent-settlement-none"><div className="v3-topup-head"><h1>{c.title}</h1></div><div className="v3-topup-card"><p>{c.none(firm)}</p></div></section>;
}

export function SentSettlementView({ view, kind, locale, messagesHref }: { view: SentSettlement; kind: "tenant" | "owner"; locale: Locale; messagesHref?: string }) {
  const c = sentSettlementCopy(locale), topup = brandV3TopupCopy(locale), money = (minor: string) => topupMoney(minor, view.currency, view.minorUnit);
  const [now, ...earlier] = view.versions, p = view.position, { none, nothing, allBack, owes, owed, back, addsUp, showsLine, noRefundYet } = sentFigures(view);
  const less = (minor: string) => BigInt(minor) > BigInt(0) ? `−${money(minor)}` : money(minor);
  const sum = (label: string, value: string, id: string) => <p className="v3-topup-kv" data-testid={`sent-${id}`}><span>{label}</span><b className="num">{value}</b></p>;
  const lines = (version: SentVersion) => <ul className="v3-sent-lines">{version.lines.map(line => <li key={line.lineId} data-testid="sent-line">
    <div>
      <b>{line.category}</b>{line.corrected ? <> <span className="v3-sent-tag">{c.corrected}</span></> : null}
      {line.note ? <p>{line.note}</p> : null}
      {line.priorMinor !== null ? <p>{c.was(money(line.priorMinor))}</p> : null}
      <p>{line.files.length ? line.files.map((id, i) => <a key={id} href={evidenceHref(view, version, line, id)} target="_blank" rel="noreferrer">{c.file(i + 1)}</a>) : c.noFile}</p>
    </div>
    <span className="num">−{money(line.amountMinor)}</span>
  </li>)}</ul>;
  const nothingSaid = kind === "owner" ? c.nothingOwner : messagesHref ? c.nothingMessage : c.nothingContact;
  const entries = view.topups.length ? <ul className="v3-topup-entries" data-testid="topup-entries">{view.topups.map((t, i) => <li key={i}><time className="num" dateTime={t.on}>{topupDay(t.on)}</time>{t.voided ? <span><s className="num">{money(t.amountMinor)}</s> {topup.voided}</span> : <span className="num">{money(t.amountMinor)}</span>}</li>)}</ul> : null;
  return <section className="v3-topup" data-testid={`sent-settlement-${kind}`}>
    <div className="v3-topup-head"><h1>{view.place ? c.titleWith(displaySampleName(view.place)) : c.title}</h1></div>
    {allBack ? <div className="v3-topup-card" data-testid="sent-all-back"><h2>{c.allBack}</h2><p>{c.allBackBody(view.firm, money(p.refundDueMinor))}</p></div> : null}
    <div className="v3-topup-card">
      <div className="v3-sent-title"><h2>{c.card(now.versionNo)}</h2><span className="v3-sent-tag">{c.same}</span></div>
      {nothing ? <p>{nothingSaid(view.firm)}</p> : none ? null : lines(now)}
      {sum(c.deposit, money(now.depositMinor), "deposit")}
      {sum(c.total, less(now.totalMinor), "total")}
      {addsUp ? <>{sum(c.toppedUp, money(p.toppedUpMinor), "paid")}{entries}{sum(c.refundDue, money(back.toString()), "due")}</>
        : owes ? sum(c.topupDue, money(p.topupDueMinor), "owed") : sum(c.refundDue, money(p.refundDueMinor), "due")}
      {view.refunds.length ? view.refunds.map((r, i) => <React.Fragment key={i}>{sum(c.refunded, `${money(r.amountMinor)}・${topupDay(r.on)}`, "refunded")}</React.Fragment>)
        : noRefundYet ? sum(c.refunded, money("0"), "refunded") : null}
      {showsLine ? <p className="v3-topup-sum" data-testid="topup-line"><b>{topup.line.replace("{owed}", money(owed.toString())).replace("{paid}", money(p.toppedUpMinor))}</b></p> : null}
      {addsUp ? null : entries}
      {nothing ? null : <p className="v3-sent-hint">{(kind === "owner" ? c.readOnly : messagesHref ? c.ask : c.contact)(view.firm)}</p>}
      {kind === "tenant" && messagesHref ? <Link className="btn v3-sent-ask" href={messagesHref}>{c.askButton}</Link> : null}
    </div>
    {earlier.length ? <div className="v3-topup-card" data-testid="sent-history">
      <h2>{c.history}</h2>
      <ul className="v3-sent-lines v3-sent-history">{view.versions.map((version, i) => <li key={version.versionNo}>
        <b>{c.version(version.versionNo)}{version.versionNo > 1 ? `・${c.corrected}` : ""}</b>
        <time className="num" dateTime={version.sentAt}>{sentAt(version.sentAt)}</time>
        {version.priorDepositMinor !== null ? <p>{c.change(c.deposit, money(version.priorDepositMinor), money(version.depositMinor))}</p> : null}
        {version.lines.filter(line => line.priorMinor !== null).map(line => <p key={line.lineId}>{c.change(line.category, money(line.priorMinor!), money(line.amountMinor))}</p>)}
        {version.lines.filter(line => line.oldName !== null).map(line => <p key={`n${line.lineId}`}>{c.renamed(line.oldName!, line.category)}</p>)}
        {version.lines.filter(line => line.edited).map(line => <p key={`e${line.lineId}`}>{c.edited(line.category)}</p>)}
        {version.added.map((line, n) => <p key={`a${n}`}>{c.added(line.category, money(line.amountMinor))}</p>)}
        {version.removed.map((line, n) => <p key={n}>{c.removed(line.category)}</p>)}
        {i ? <details><summary><span className="v3-sent-view">{c.view}</span><span className="v3-sent-fold">{c.fold}</span></summary>
          {version.lines.length ? lines(version) : <p>{c.noLines}</p>}
          {sum(c.deposit, money(version.depositMinor), "old-deposit")}
          {sum(c.total, less(version.totalMinor), "old-total")}
          {BigInt(version.totalMinor) > BigInt(version.depositMinor) ? sum(c.topupDue, money((BigInt(version.totalMinor) - BigInt(version.depositMinor)).toString()), "old-due")
            : sum(c.refundDue, money((BigInt(version.depositMinor) - BigInt(version.totalMinor)).toString()), "old-due")}
        </details> : null}
      </li>)}</ul>
    </div> : null}
  </section>;
}

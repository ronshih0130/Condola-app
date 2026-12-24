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
const at = (iso: string) => new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)).replace(/\s/g, " ");

export function SentSettlementView({ view, kind, locale, messagesHref }: { view: SentSettlement; kind: "tenant" | "owner"; locale: Locale; messagesHref?: string }) {
  const c = sentSettlementCopy(locale), topup = brandV3TopupCopy(locale), money = (minor: string) => topupMoney(minor, view.currency, view.minorUnit);
  const [now, ...earlier] = view.versions, p = view.position, none = now.lines.length === 0, owes = BigInt(p.topupDueMinor) > BigInt(0);
  const owed = BigInt(p.remainingTopupMinor) + BigInt(p.toppedUpMinor);
  const sum = (label: string, value: string, id: string) => <p className="v3-topup-kv" data-testid={`sent-${id}`}><span>{label}</span><b className="num">{value}</b></p>;
  const file = (version: SentVersion, line: SentLine, id: string) => `/api/sent-settlement?${new URLSearchParams({ leaseId: view.leaseId, settlementId: view.settlementId, versionNo: String(version.versionNo), lineId: line.lineId, evidenceId: id })}`;
  const lines = (version: SentVersion) => <ul className="v3-sent-lines">{version.lines.map(line => <li key={line.lineId} data-testid="sent-line">
    <div>
      <b>{line.category}</b>{line.corrected ? <> <span className="v3-sent-tag">{c.corrected}</span></> : null}
      {line.note ? <p>{line.note}</p> : null}
      {line.priorMinor !== null ? <p>{c.was(money(line.priorMinor))}</p> : null}
      <p>{line.files.length ? line.files.map((id, i) => <a key={id} href={file(version, line, id)} target="_blank" rel="noreferrer">{c.file(i + 1)}</a>) : c.noFile}</p>
    </div>
    <span className="num">−{money(line.amountMinor)}</span>
  </li>)}</ul>;
  const nothing = none && BigInt(now.depositMinor) === BigInt(0), allBack = none && !nothing && kind === "tenant";
  return <section className="v3-topup" data-testid={`sent-settlement-${kind}`}>
    <div className="v3-topup-head"><h1>{view.place ? c.titleWith(displaySampleName(view.place)) : c.title}</h1></div>
    {allBack ? <div className="v3-topup-card" data-testid="sent-all-back"><h2>{c.allBack}</h2><p>{c.allBackBody(money(now.depositMinor))}</p></div> : null}
    <div className="v3-topup-card">
      <div className="v3-sent-title"><h2>{c.card(now.versionNo)}</h2><span className="v3-sent-tag">{c.same}</span></div>
      {nothing ? <p>{c.nothing}</p> : none ? (allBack ? null : <p>{c.noLines}</p>) : lines(now)}
      {sum(c.deposit, money(now.depositMinor), "deposit")}
      {sum(c.total, money(now.totalMinor), "total")}
      {sum(owes ? c.topupDue : c.refundDue, money(owes ? p.topupDueMinor : p.refundDueMinor), "due")}
      {view.refunds.length ? view.refunds.map((r, i) => <React.Fragment key={i}>{sum(c.refunded, `${money(r.amountMinor)}・${topupDay(r.on)}`, "refunded")}</React.Fragment>)
        : BigInt(p.refundDueMinor) > BigInt(0) ? sum(c.refunded, money("0"), "refunded") : null}
      {owed > BigInt(0) ? <p className="v3-topup-sum" data-testid="topup-line"><b>{topup.line.replace("{owed}", money(owed.toString())).replace("{paid}", money(p.toppedUpMinor))}</b></p> : null}
      {view.topups.length ? <ul className="v3-topup-entries" data-testid="topup-entries">{view.topups.map((t, i) => <li key={i}><time className="num" dateTime={t.on}>{topupDay(t.on)}</time><span className="num">{money(t.amountMinor)}</span></li>)}</ul> : null}
      <p className="v3-sent-hint">{kind === "owner" ? c.readOnly : messagesHref ? c.ask : c.contact}</p>
      {kind === "tenant" && messagesHref ? <Link className="btn v3-sent-ask" href={messagesHref}>{c.askButton}</Link> : null}
    </div>
    {earlier.length ? <div className="v3-topup-card" data-testid="sent-history">
      <h2>{c.history}</h2>
      <ul className="v3-sent-lines v3-sent-history">{view.versions.map((version, i) => <li key={version.versionNo}>
        <b>{c.version(version.versionNo)}{version.versionNo > 1 ? `・${c.corrected}` : ""}</b>
        <time className="num" dateTime={version.sentAt}>{at(version.sentAt)}</time>
        {version.lines.filter(line => line.priorMinor !== null).map(line => <p key={line.lineId}>{c.change(line.category, money(line.priorMinor!), money(line.amountMinor))}</p>)}
        {version.removed.map((line, n) => <p key={n}>{c.removed(line.category)}</p>)}
        {i ? <details><summary>{c.view}</summary>
          {version.lines.length ? lines(version) : <p>{c.noLines}</p>}
          {sum(c.deposit, money(version.depositMinor), "old-deposit")}
          {sum(c.total, money(version.totalMinor), "old-total")}
        </details> : null}
      </li>)}</ul>
    </div> : null}
  </section>;
}

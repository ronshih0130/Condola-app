import type { ComponentProps, ReactNode } from "react";
import Link from "@/components/link";
import { dictionary, type Locale } from "@/i18n";
import { brandV3OwnerShellCopy } from "@/i18n/lanes/brand-v3";
import { sentSettlementCopy } from "@/i18n/lanes/brand-v3-sent-settlement";
import { brandV3TenantLeaseRepairCopy } from "@/i18n/lanes/brand-v3-tenant-lease-repair";
import { brandV3TopupCopy } from "@/i18n/lanes/brand-v3-topup";
import { slashDay } from "@/i18n/lanes/brand-v4-signer";
import { tenantLeaseHistoryCopy } from "@/i18n/tenant-lease-history";
import { topupDay, topupMoney } from "@/lib/deposit-topup";
import { formatDate } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import type { OwnerSettlementRow, SentSettlement, SentVersion } from "@/server/sent-settlement";
import type { CalendarMode } from "@/server/types";
import { evidenceHref, sentAt, sentFigures } from "../v3/topup/sent";

type Kind = "tenant" | "owner";
/** Where the page was opened from: the owner's 首頁, the tenant's 我的租約, or the ended lease, which has no conversation. */
export type SettlementWay = { kind: Kind; locale: Locale; leaseId: string; messagesHref?: string; /** 我的租約 of this lease. */ leaseHref?: string };

function Frame({ way: { kind, locale, leaseId, leaseHref }, children, ...rest }: { way: SettlementWay; children: ReactNode } & ComponentProps<"section">) {
  const [href, label] = kind === "owner" ? ["/o", brandV3OwnerShellCopy(locale).home] : leaseHref ? [leaseHref, brandV3TenantLeaseRepairCopy(locale).lease.title] : [`/t/history/${leaseId}`, tenantLeaseHistoryCopy(locale).title];
  return <div className="b4"><div className="b4-region"><section {...rest} className="b4-sent">
    <Link className="b4-back" href={href} data-testid="sent-back"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{label}</Link>
    {children}</section></div></div>;
}

/** x-oset-home: the owner's way in, under 我的物件 on 首頁, which draws the frame around it. The newest stand open, and no older one gets lost. */
export function OwnerSettlementsV4({ rows, locale, calendar, shown = 5 }: { rows: OwnerSettlementRow[]; locale: Locale; calendar: CalendarMode; shown?: number }) {
  const c = sentSettlementCopy(locale), Go = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;
  const day = (left: string) => locale === "zh-TW" && calendar === "gregorian" ? slashDay(left) : formatDate(left, locale, calendar, dictionary(locale));
  const line = (row: OwnerSettlementRow) => <li key={row.leaseId}><Link className="b4-lease" href={`/o/leases/${row.leaseId}/settlement`}><span><b>{displaySampleName(row.place)}</b><span className="b4-m">{c.left(day(row.leftOn))}</span></span><Go /></Link></li>;
  if (!rows.length) return null;
  return <section data-testid="owner-settlements"><h2 className="b4-h2">{c.title}</h2><ul className="b4-list">{rows.slice(0, shown).map(line)}
    {rows.length > shown ? <li><details className="b4-owner-paid"><summary><span><b>{c.more}</b></span><Go /></summary><ul className="b4-list">{rows.slice(shown).map(line)}</ul></details></li> : null}</ul></section>;
}

/** x-oset-none: only the owner is told. */
export function SettlementNoneV4({ way, firm }: { way: SettlementWay; firm: string }) {
  const c = sentSettlementCopy(way.locale);
  return <Frame way={way} data-testid="sent-settlement-none"><h1 className="b4-h1">{c.title}</h1><p>{c.none(firm)}</p></Frame>;
}

/** x-tset-fail, x-oset-fail: no amount, which could be taken for the real one. */
export function SettlementErrorV4({ way, retryHref }: { way: SettlementWay; retryHref: string }) {
  const c = brandV3TopupCopy(way.locale);
  return <Frame way={way} data-testid="topup-error"><h1 className="b4-h1">{c.title}</h1><div role="alert"><p className="b4-say">{c.readFailed}</p></div><a className="b4-btn" href={retryHref}>{c.retry}</a></Frame>;
}

/** Brand 4.0 退租結算 for the tenant and the owner (hub wave6 `x-tset*`, `x-oset*`): one amount first, then how it comes about.
 * Every figure, name and rule is 3.0's (TEN-48, OWN-22, MGT-151); both read the same version. */
export function SentSettlementV4({ view, way }: { view: SentSettlement; way: SettlementWay }) {
  const { kind, locale, messagesHref } = way, c = sentSettlementCopy(locale), topup = brandV3TopupCopy(locale), comma = locale === "zh-TW" ? "，" : ", ";
  const money = (minor: string | bigint) => topupMoney(String(minor), view.currency, view.minorUnit), less = (minor: string) => BigInt(minor) > BigInt(0) ? `−${money(minor)}` : money(minor);
  const [now, ...earlier] = view.versions, p = view.position, { none, nothing, allBack, owes, paid, owed, back, addsUp, showsLine, noRefundYet } = sentFigures(view);
  const due = addsUp ? { label: c.refundDue, minor: back } : owes ? { label: c.topupDue, minor: BigInt(p.topupDueMinor) } : { label: c.refundDue, minor: BigInt(p.refundDueMinor) };
  const waits = BigInt(p.remainingTopupMinor) > BigInt(0), goesBack = BigInt(p.remainingRefundMinor) > BigInt(0), gaveBack = BigInt(p.refundedMinor) > BigInt(0);
  // Deductions above the deposit: the tenant pays in the end, also what had been refunded before.
  const refunded = !waits && !goesBack && gaveBack && !(owes && paid > BigInt(0));
  // While something is open, the whole amount that the tenant owes or gets back, as 3.0 says it, with what was paid of it below. Once
  // nothing is open, what was paid. No deposit and no deductions: nothing, unless the tenant had paid and gets that back.
  const head = waits ? { label: c.topupDue, minor: owed } : refunded ? { label: c.refunded, minor: BigInt(p.refundedMinor) } : !goesBack && paid > BigInt(0) ? { label: c.toppedUp, minor: paid }
    : allBack && !addsUp ? { label: c.allBack, minor: due.minor } : nothing && due.minor === BigInt(0) ? null : due;
  const fact = (id: string, label: ReactNode, value: ReactNode, key?: string) => <div key={key ?? id} data-testid={`sent-${id}`}><dt>{label}</dt><dd className="num">{value}</dd></div>;
  // The rows add up, so what the tenant paid counts once: one payment has its date in the row, several stand under their sum.
  const entry = (t: SentSettlement["topups"][number]) => t.voided ? <><s>{money(t.amountMinor)}</s> {topup.voided}</> : money(t.amountMinor), under = addsUp && view.topups.length > 1;
  const payments = under ? null : view.topups.map((t, i) => fact("topup", `${c.toppedUp}${comma}${topupDay(t.on)}`, entry(t), `topup-${i}`));
  const lines = (version: SentVersion) => <ul className="b4-list b4-sent-lines">{version.lines.map(line => <li key={line.lineId} data-testid="sent-line">
    <div><b>{line.category}</b>{line.corrected ? <> <span className="b4-st mute">{c.corrected}</span></> : null}
      {line.note ? <span className="b4-m b4-sent-text">{line.note}</span> : null}
      {line.priorMinor !== null ? <span className="b4-m b4-sent-text">{c.was(money(line.priorMinor))}</span> : null}
      {line.files.length ? <span className="b4-row b4-sent-files">{line.files.map((id, i) => <a key={id} className="b4-lk" href={evidenceHref(view, version, line, id)} target="_blank" rel="noreferrer" aria-label={`${line.category}${comma}${c.file(i + 1)}`}>{c.file(i + 1)}</a>)}</span>
        : <span className="b4-m b4-sent-text">{c.noFile}</span>}</div>
    <b className="num">−{money(line.amountMinor)}</b></li>)}</ul>;
  return <Frame way={way} data-testid={`sent-settlement-${kind}`}>
    <div><h1 className="b4-h1">{c.title}</h1>{view.place ? <p className="b4-m">{displaySampleName(view.place)}</p> : null}</div>
    {nothing ? <p>{(kind === "owner" ? c.nothingOwner : messagesHref ? c.nothingMessage : c.nothingContact)(view.firm)}</p> : null}
    {head ? <div className="b4-sent-head" data-testid="sent-head"><p className="b4-say">{head.label}</p><p className="b4-amt num">{money(head.minor)}</p>
      {showsLine ? <p data-testid="topup-line">{topup.line.replace(/\s?[・·]\s?/, comma).replace("{owed}", money(owed)).replace("{paid}", money(p.toppedUpMinor))}</p> : null}
      {refunded ? null : view.refunds.length ? <p data-testid="sent-refunded">{c.refunded} {view.refunds.map(r => `${money(r.amountMinor)}${comma}${topupDay(r.on)}`).join(locale === "zh-TW" ? "、" : "; ")}</p>
        : noRefundYet ? <p data-testid="sent-refunded">{c.refunded} {money("0")}</p> : null}</div> : null}
    {allBack ? <div data-testid="sent-all-back">{refunded || head?.label === c.allBack ? null : <p className="b4-say">{c.allBack}</p>}<p>{c.allBackBody(view.firm, money(p.refundDueMinor))}</p></div> : null}
    <dl className="b4-facts">
      {fact("deposit", c.deposit, money(now.depositMinor))}
      {fact("total", c.total, less(now.totalMinor))}
      {under ? fact("paid", <>{c.toppedUp}{view.topups.map((t, i) => <span key={i} className="b4-sent-text" data-testid="sent-topup">{topupDay(t.on)}{comma}{entry(t)}</span>)}</>, money(p.toppedUpMinor)) : null}
      {addsUp ? payments : null}
      {/* After a refund, deductions less deposit is only a step: with the refund the rows come to the large amount. A second 租客應補 would confuse. */}
      {(head && head.label === due.label && head.minor === due.minor) || (owes && !addsUp && gaveBack) ? null : fact("due", due.label, money(due.minor))}
      {refunded ? view.refunds.map((r, i) => fact("refunded", `${c.refunded}${comma}${topupDay(r.on)}`, money(r.amountMinor), `refund-${i}`)) : null}
      {addsUp ? null : payments}
    </dl>
    {none ? <p className="b4-m">{c.card(now.versionNo)}{comma}{c.same}</p> : <section><h2 className="b4-h2">{c.card(now.versionNo)}</h2><p className="b4-m">{c.same}</p>{lines(now)}</section>}
    {nothing && !messagesHref ? null : <div className="b4-sent-ask">{nothing ? null : <p className="b4-m">{(kind === "owner" ? c.readOnly : messagesHref ? c.ask : c.contact)(view.firm)}</p>}
      {kind === "tenant" && messagesHref ? <Link className="b4-btn" href={messagesHref}>{c.askButton}</Link> : null}</div>}
    {earlier.length ? <section data-testid="sent-history"><h2 className="b4-h2">{c.history}</h2><ul className="b4-list b4-sent-history">{view.versions.map((version, i) => <li key={version.versionNo}>
      <b>{c.version(version.versionNo)}{version.versionNo > 1 ? `・${c.corrected}` : ""}</b> <time className="b4-m num b4-sent-text" dateTime={version.sentAt}>{sentAt(version.sentAt)}</time>
      {version.priorDepositMinor !== null ? <p>{c.change(c.deposit, money(version.priorDepositMinor), money(version.depositMinor))}</p> : null}
      {version.lines.filter(line => line.priorMinor !== null).map(line => <p key={line.lineId}>{c.change(line.category, money(line.priorMinor!), money(line.amountMinor))}</p>)}
      {version.lines.filter(line => line.oldName !== null).map(line => <p key={`n${line.lineId}`}>{c.renamed(line.oldName!, line.category)}</p>)}
      {version.lines.filter(line => line.edited).map(line => <p key={`e${line.lineId}`}>{c.edited(line.category)}</p>)}
      {version.added.map((line, n) => <p key={`a${n}`}>{c.added(line.category, money(line.amountMinor))}</p>)}
      {version.removed.map((line, n) => <p key={`r${n}`}>{c.removed(line.category)}</p>)}
      {i ? <Older version={version} words={c} money={money}>{version.lines.length ? lines(version) : <p>{c.noLines}</p>}</Older> : null}
    </li>)}</ul></section> : null}
  </Frame>;
}

/** An earlier version as it was sent. */
function Older({ version, words: c, money, children }: { version: SentVersion; words: ReturnType<typeof sentSettlementCopy>; money: (minor: string | bigint) => string; children: ReactNode }) {
  const total = BigInt(version.totalMinor), deposit = BigInt(version.depositMinor), zero = BigInt(0);
  return <details><summary className="b4-lk"><span className="b4-sent-view">{c.view}</span><span className="b4-sent-fold">{c.fold}</span></summary>{children}
    <dl className="b4-facts"><div><dt>{c.deposit}</dt><dd className="num">{money(deposit)}</dd></div><div><dt>{c.total}</dt><dd className="num">{total > zero ? "−" : ""}{money(total)}</dd></div>
      <div><dt>{total > deposit ? c.topupDue : c.refundDue}</dt><dd className="num">{money(total > deposit ? total - deposit : deposit - total)}</dd></div></dl></details>;
}

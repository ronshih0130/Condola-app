"use client";

import React, { useActionState, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { j32Copy } from "@/i18n/lanes/brand-v3-j32";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { fill, mgt169Copy } from "@/i18n/lanes/brand-v3-mgt169";
import { moveOutBillWords, recordMoveOutLabel } from "@/i18n/lanes/brand-v3-mgt202";
import { displaySampleName } from "@/sample-name";
import { adjacentBillMonth, billsHref } from "@/server/b169-paths";
import type { FullBillRow, FullBillView } from "@/server/j32-full-bill-view";
import { HeldDepositListLink } from "../v3/m/money/held-leases";
import { ResponsiveList } from "../v3/m/responsive-list";
import { breakdownLines, excludedText, fullBillFailureMessage, fullBillRowAmounts, fullBillsPendingDeposits, fullBillsSummary, fullBillsWithoutElectricity, md, reasonText, submitFullBillView, type FullBillsPage } from "../v3/m/money/full-bills";

const Arrow = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const BACK = "M15 6l-6 6 6 6", NEXT = "M9 6l6 6-6 6";
/** Nobody has to do anything about these: they stand at the end of the list with 「—」, not above the button. */
const DONE_WITH: ReadonlySet<string | null> = new Set(["deducted_from_deposit", "voided_month"]);
const FOLD = 3;
const whole = (iso: string) => `${iso.slice(0, 4)}/${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
const name = (r: { place: string; tenant: string | null }) => `${displaySampleName(r.place)}${r.tenant ? ` ${displaySampleName(r.tenant)}` : ""}`;

function Frame({ locale, children, ...rest }: { locale: Locale; children: ReactNode } & Record<`data-${string}`, string | undefined> & { "aria-busy"?: "true"; "aria-label"?: string }) {
  return <div className="b4"><div className="b4-region"><section className="b4-bills" {...rest}>
    <Link className="b4-back b4-phone" href="/m/payments"><Arrow d={BACK} />{brandV3NavigationCopy(locale).money}</Link>
    {children}</section></div></div>;
}

export const BillsLoadingV4 = ({ locale }: { locale: Locale }) => <Frame locale={locale} aria-busy="true" aria-label={mgt169Copy(locale).billsTitle} data-testid="bills-loading"><div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></Frame>;

/** MGT-169-AC8: the sentence and 「再試一次」 for the same address. */
export function BillsFailedV4({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const m = mgt169Copy(locale);
  return <Frame locale={locale} data-testid="bills-failed"><h1 className="b4-h1">{m.billsTitle}</h1>
    <div className="b4-empty" role="alert"><p className="b4-say">{m.readFailed}</p><a className="b4-btn" href={retryHref}>{m.retry}</a></div></Frame>;
}

/** The same two ways as 3.0's BillsMonth: to the next month, and from there back. Earlier months have no arrow (MGT-225). */
function Month({ month, current, locale }: { month: string; current?: string; locale: Locale }) {
  const label = moneyPageCopy(locale).month.replace("{month}", String(Number(month.slice(5))));
  const to = (offset: number, d: string) => { const at = adjacentBillMonth(month, offset); return <Link href={billsHref(at)} aria-label={at}><Arrow d={d} /></Link>; };
  return <nav className="b4-mth" aria-label={month}>{current && month > current ? to(-1, BACK) : null}<b className="num">{label}</b>{current && month <= current ? to(1, NEXT) : null}</nav>;
}

/** 帳單預覽 (hub wave5 `c-bills*`): what needs a person first, then the button, then every bill. A row opens its bill in a panel.
 * The view, the request that makes the bills, the sums and every sentence are the 3.0 page's own. */
export function BillsV4({ view: initialView, locale, addLease = false, mayCorrect = false, moveOut = null, action, current, importDeposits }: ComponentProps<typeof FullBillsPage>) {
  const [view, submit, pending] = useActionState(async (previous: FullBillView | null) => previous && action ? submitFullBillView(previous, action) : previous, initialView);
  const [open, setOpen] = useState<string | null>(null);
  const box = useRef<HTMLDialogElement>(null), opener = useRef<HTMLButtonElement | null>(null), id = useId();
  const shown = view?.rows.find(row => row.leaseId === open && row.state !== "unsupported");
  useLayoutEffect(() => { const dialog = box.current; if (shown && dialog && !dialog.open) dialog.showModal(); }, [shown]);
  const c = j32Copy(locale), m = mgt169Copy(locale), words = moveOut && moveOutBillWords(locale);
  if (!view) return <BillsFailedV4 locale={locale} retryHref={billsHref(initialView.month)} />;

  const month = Number(view.month.slice(5)), nav = <Month month={view.month} current={current} locale={locale} />;
  const at = { "data-testid": "bills-v4", "data-mode": view.mode, "data-month": view.month };
  const held = view.held?.length || view.heldCount ? <li data-testid="bills-held"><div><b>{fill(c.heldTitle, { n: view.heldCount ?? view.held?.length ?? 0 })}</b>
    <span className="b4-m b4-line">{c.heldEarlier}</span><span className="b4-m b4-line">{c.checkRent}</span>
    {importDeposits && <HeldDepositListLink locale={locale} className="b4-lk" />}
    {view.held?.map(h => <p key={h.leaseId} className="b4-bills-part">{fill(c.heldRow, { lease: name(h), date: whole(h.start) })}{h.pending ? c.heldDeposit : null} <Link className="b4-lk" href={`/m/leases/${h.leaseId}?tab=deposit`} aria-label={`${c.toLease} ${name(h)}`}>{c.toLease}</Link></p>)}</div></li> : null;
  if (view.mode === "empty") return <Frame locale={locale} {...at}>{nav}{held ? <ul className="b4-list b4-bills-todo">{held}</ul> : null}
    <div className="b4-empty" data-testid="bills-empty"><h1 className="b4-h1">{fill(m.emptyTitle, { month })}</h1><p className="b4-m">{m.emptyReason}</p>
      {addLease ? <Link className="b4-btn" href="/m/leases/new" data-testid="bills-add-lease">{m.addLease}</Link> : null}</div></Frame>;

  const { kinds, head, money, lead, totalRows } = fullBillsSummary(view, locale), deposits = fullBillsPendingDeposits(view);
  const failedAny = Object.keys(view.failures).length > 0;
  // The hint's first sentence stands under the lead, how the amounts are worked out below the list.
  const [, first, rest] = /^(.*?[。.])\s*([\s\S]*)$/.exec(c.hint) ?? [null, c.hint, ""];
  const moveOutLink = (row: FullBillRow, className: string) => moveOut?.act && (row.pastEndDate && row.endDate || row.state === "unsupported" && row.reason === "move_out_unconfirmed")
    ? <Link className={className} href={`/m/leases/${encodeURIComponent(row.leaseId)}?edit=moveout#lease-terms`} aria-label={`${recordMoveOutLabel(locale)} ${name(row)}`} data-testid="bills-record-move-out">{recordMoveOutLabel(locale)}</Link> : null;
  const notes = (row: FullBillRow) => [
    row.firstBill && row.moveInDate ? fill(c.firstBill, { date: md(row.moveInDate) }) : null,
    row.moveOutDate ? fill(c.moveOut, { date: md(row.moveOutDate) }) : null,
    // A lease refused for this very reason already says so.
    row.pastEndDate && row.endDate && row.reason !== "move_out_unconfirmed" ? fill(words?.pastEnd ?? c.pastEnd, { date: md(row.endDate) }) : null,
    row.state === "ready" && row.lateDue ? fill(c.lateDue, { date: md(row.lateDue) }) : null,
    row.reason !== "deducted_from_deposit" && row.parts.some(p => p.state === "deducted_from_deposit") ? c.reasons.deducted_from_deposit : null,
    ...row.parts.map(p => p.reasonCode === "electricity_as_registered" && p.amountMinor !== null ? fill(c.daysAsRegistered, { start: md(p.periodStart), end: md(p.periodEnd), amount: money(p.amountMinor, row.currency) }) : null),
  ].filter((note): note is string => !!note);
  const quiet = (row: FullBillRow) => row.state === "unsupported" && DONE_WITH.has(row.reason);
  const refused = view.rows.filter(row => row.state === "unsupported" && !quiet(row));
  const isFailed = (row: FullBillRow) => Object.hasOwn(view.failures, row.leaseId);
  const bills = view.rows.filter(row => row.state !== "unsupported" || quiet(row)).sort((a, b) => Number(quiet(a)) - Number(quiet(b)) || Number(isFailed(b)) - Number(isFailed(a)));
  // Before the first readings every lease with a meter stands here: a long list folds, so that the button stays in reach. What somebody has to correct never folds.
  // More than one: each name leads to its own lease, because nobody finds them again in the whole list.
  const oneExcluded = view.excluded.length === 1, nextOnly = view.excluded.filter(e => e.items.every(item => item.type === "electricity_next")), folds = nextOnly.length > FOLD;
  const excludedLine = (e: FullBillView["excluded"][number]) => <p key={e.leaseId} className="b4-m b4-bills-part" data-testid="bills-excluded-line">{oneExcluded ? name(e) : <Link className="b4-lk" href={`/m/leases/${encodeURIComponent(e.leaseId)}`}>{name(e)}</Link>}{fill(c.excludedLine, { lease: "", items: excludedText(e.items, c, mayCorrect) })}{mayCorrect ? e.items.map(item => item.type === "electricity_days" && item.why === "correct" && item.runId
    ? <React.Fragment key={item.runId}> <Link className="b4-lk" href={`/m/rent/utilities?run=${encodeURIComponent(item.runId)}`} data-testid="bills-correct-electricity">{c.correctElectricity}</Link></React.Fragment> : null) : null}</p>;

  const who = (row: FullBillRow) => <><b>{displaySampleName(row.place)}</b>{row.tenant ? <span className="b4-m b4-line">{displaySampleName(row.tenant)}</span> : null}
    {isFailed(row) ? <span className="b4-line" data-testid="bills-reason"><span className="b4-st danger">{m.notGenerated}</span> {fullBillFailureMessage(view.failures[row.leaseId], locale)}</span> : null}
    {notes(row).map(note => <span key={note} className="b4-m b4-line" data-testid="bills-note">{note}</span>)}
    {quiet(row) ? <span className="b4-m b4-line" data-testid="bills-reason">{reasonText(row, locale)}</span> : null}</>;
  const opens = (row: FullBillRow, children: ReactNode) => quiet(row) ? <div className="b4-bill">{children}</div> : <button type="button" className="b4-bill" aria-haspopup="dialog" data-testid="bills-open" onClick={event => { opener.current = event.currentTarget; setOpen(row.leaseId); }}>{children}</button>;
  const table = <div className="v3-wide-only"><table className="b4-tb b4-bills-tb" aria-label={m.billsTitle} data-testid="bills-table">
    <thead><tr><th scope="col">{m.property}</th>{kinds.map(kind => <th key={kind} scope="col" className="r">{head[kind]}</th>)}<th scope="col" className="r">{m.total}</th></tr></thead>
    <tbody>{bills.map(row => { const { cells, total } = fullBillRowAmounts(row, view, locale, deposits); return <tr key={row.leaseId} data-testid="bills-row" data-lease={row.leaseId} data-state={row.state}>
      <td>{opens(row, <span>{who(row)}</span>)}{moveOutLink(row, "b4-lk")}</td>
      {cells.map(cell => <td key={cell.kind} className="r num" data-kind={cell.kind} data-cell={cell.display}>{cell.display === "amount" || cell.display === "none" ? cell.text : <span className="b4-m">{cell.text}</span>}</td>)}<td className="r num">{total}</td></tr>; })}</tbody>
    {view.mode === "nothing" ? null : <tfoot>{totalRows.map(({ key, label, sum }) => <tr key={key} data-testid="bills-total" data-sum={key}><td>{label}</td>{kinds.map(kind => <td key={kind} className="r num">{money(sum.byKind[kind], sum.currency)}</td>)}<td className="r num">{money(sum.totalMinor, sum.currency)}</td></tr>)}</tfoot>}
  </table></div>;
  const detail = shown ? breakdownLines(shown, locale) : null;
  const shut = () => box.current?.close();

  return <Frame locale={locale} {...at}>
    <div className="b4-bills-top">
      {nav}
      <header><h1 className="b4-h1" data-testid="bills-lead">{lead}</h1>
        {pending ? null : view.mode === "preview" ? <p className="b4-m" data-testid="bills-hint">{first}</p> : failedAny ? <p className="b4-m" data-testid="bills-part-hint">{m.partHint}</p> : null}
        <p className="b4-m" role="status" data-testid="bills-making">{pending ? view.entries.length === 1 ? m.makingOne : fill(m.making, { n: view.entries.length }) : ""}</p></header>
      {refused.length || view.excluded.length || held ? <ul className="b4-list b4-bills-todo" data-testid="bills-todo">
        {refused.map(row => <li key={row.leaseId} data-testid="bills-refused" data-lease={row.leaseId}><div>{who(row)}<span className="b4-st danger b4-line b4-bills-why" data-testid="bills-reason">{row.reason === "move_out_unconfirmed" && words ? words.unconfirmed : reasonText(row, locale)}</span></div>
          {moveOutLink(row, "b4-btn") ?? <Link className="b4-lk" href={`/m/leases/${encodeURIComponent(row.leaseId)}`} aria-label={`${c.toLease} ${name(row)}`}>{c.toLease}</Link>}</li>)}
        {view.excluded.length ? <li data-testid="bills-excluded"><div><b>{fill(c.excludedLead, { n: view.excluded.length })}</b>
          {view.excluded.filter(e => !folds || !nextOnly.includes(e)).map(excludedLine)}
          {folds ? <details className="b4-bills-fold" data-testid="bills-excluded-fold"><summary>{c.electricityNext}{locale === "zh-TW" ? "：" : ": "}{fill(m.leases, { n: nextOnly.length })}</summary>{nextOnly.map(excludedLine)}</details> : null}
          {oneExcluded ? <Link className="b4-lk" href={`/m/leases/${view.excluded[0].leaseId}`} data-testid="bills-to-lease">{c.toLease}</Link> : null}</div>
          {fullBillsWithoutElectricity(view) ? <Link className="b4-btn" href="/m/rent/utilities" data-testid="bills-to-utilities">{c.toUtilities}</Link> : null}</li> : null}
        {held}</ul> : null}
      {view.mode === "done" ? <Link className="b4-btn wide" href={`/m/payments?month=${encodeURIComponent(view.month)}&tab=all`} data-testid="bills-to-money">{m.toMoney}</Link>
        : action && view.entries.length > 0 ? <form action={submit}><button type="submit" className="b4-btn pri wide" disabled={pending} aria-busy={pending || undefined} data-testid="bills-generate">{pending ? m.working : failedAny ? m.retry : fill(m.generate, { month })}</button></form> : null}
    </div>
    {bills.length ? <ResponsiveList className="b4-money-list" enabled wide={table}><ul className="b4-list b4-bills-list v3-narrow-only">
      {bills.map(row => { const { cells, total } = fullBillRowAmounts(row, view, locale, deposits), line = cells.filter(cell => cell.display !== "none"); return <li key={row.leaseId} data-testid="bills-card" data-lease={row.leaseId} data-state={row.state}>
        {opens(row, <><span>{who(row)}{line.length ? <span className="b4-m b4-line" data-testid="bills-parts-line">{line.map((cell, i) => <React.Fragment key={cell.kind}>{i ? <wbr /> : null}<span className="b4-bills-nb num">{i ? "・" : null}{head[cell.kind]} {cell.text}</span></React.Fragment>)}</span> : null}</span><b className="num">{total}</b>{quiet(row) ? null : <Arrow d={NEXT} />}</>)}
        {moveOutLink(row, "b4-lk")}</li>; })}
      {view.mode === "nothing" ? null : totalRows.map(({ key, label, sum }) => <li key={key} className="b4-bills-sum" data-testid="bills-total" data-sum={key}><b>{label}</b><b className="num">{money(sum.totalMinor, sum.currency)}</b></li>)}</ul></ResponsiveList> : null}
    {view.mode === "preview" && !pending && rest ? <p className="b4-m b4-bills-how" data-testid="bills-how">{rest}</p> : null}
  <dialog ref={box} className="b4-dlg" aria-labelledby={id} onClose={() => { setOpen(null); opener.current?.focus(); }}>{shown && detail ? <div className="b4-pn" data-testid="bills-breakdown">
    <div className="hd"><h2 id={id} className="b4-h1">{name(shown)}</h2>
      <button type="button" className="b4-x" aria-label={c.collapse} onClick={shut}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
    <dl className="b4-facts">{detail.lines.map((l, i) => <div key={i} className={i === detail.lines.length - 1 && l.label === m.total ? "b4-bills-tot" : undefined}><dt>{l.label}{l.detail ? <span className="b4-m b4-line num">{l.detail}</span> : null}</dt><dd className="num">{l.amount}</dd></div>)}</dl>
    {detail.notes.map(note => <p key={note} className="b4-m">{note}</p>)}</div> : null}</dialog>
  </Frame>;
}

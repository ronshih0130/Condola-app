"use client";

import React, { type ReactNode } from "react";
import Link from "@/components/link";
import type { Locale } from "../../i18n";
import { brandV3OwnerHomeCopy, brandV3TodayCopy } from "../../i18n/lanes/brand-v3";
import { mgt226Copy } from "../../i18n/lanes/brand-v3-mgt226";
import { ownerPaymentCopy, ownerPaymentMonth, ownerPaymentPlace, ownerPaymentWords } from "../../i18n/lanes/brand-v3-owner-payment";
import { brandV4OwnerCopy } from "../../i18n/lanes/brand-v4-owner";
import { moneyLabel } from "../../server/format";
import { panelClosed } from "./panel-closed";
import { CompletionCheck } from "../v3/completion-check";
import { OwnerHomeV3, type OwnerHomeDrawing } from "../v3/owner/home";
import { paymentHref, paymentMonths, type PaymentDrawing, type PaymentRow } from "../v3/owner/payment";

const day = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`, whole = (iso: string) => `${iso.slice(0, 4)}/${day(iso)}`;
const what = (row: PaymentRow, locale: Locale) => ownerPaymentWords(locale, Boolean(row.moreThanRent)).monthRent(paymentMonths(row, locale));

/** Brand 4.0 屋主的首頁 (hub wave5 `o-home`, `o-done`, `o-quiet`): what waits, the newest report's amount, then the homes.
 * Which rows there are, the counts, the panels and every action are OwnerHomeV3's. */
export function OwnerHomeV4({ report, units, ...props }: Omit<React.ComponentProps<typeof OwnerHomeV3>, "draw" | "drawPayment" | "summary"> & {
  /** The newest report's row and 「我的物件」, drawn on the server. */ report?: ReactNode; units?: ReactNode;
}) {
  return <OwnerHomeV3 {...props} draw={view => <Home view={view} locale={props.locale} overviewHref={props.overviewHref} report={report} units={units} />}
    drawPayment={view => <PaymentPanelV4 view={view} locale={props.locale} />} />;
}

function Home({ view, locale, overviewHref, report, units }: { view: OwnerHomeDrawing; locale: Locale; overviewHref?: string; report?: ReactNode; units?: ReactNode }) {
  const copy = brandV3OwnerHomeCopy(locale), pay = ownerPaymentCopy(locale), c = brandV4OwnerCopy(locale);
  const { payments, estimates } = view, rows = payments.length + estimates.length;
  // One thing to do: its button stands below, wide and solid. Several: each has its own.
  const only = view.count === 1 && !view.signing, act = only && rows === 1 ? "b4-btn pri wide" : "b4-btn";
  const confirm = (row: PaymentRow) => <Link className={act} href={paymentHref(row.id)}>{pay.confirm}</Link>;
  const approve = (row: OwnerHomeDrawing["estimates"][number]) => <button type="button" className={act} onClick={event => view.openEstimate(row, event.currentTarget)}>{copy.approve}</button>;
  return <div className="b4"><div className="b4-region b4-owner" data-testid="owner-home-v4">
    <h1 className="b4-h1" ref={view.heading} tabIndex={-1}>{view.title}</h1>
    {view.toast ? <p role="status" className="b4-note b4-owner-said">{view.toast.confirmed ? <CompletionCheck /> : null}<span>{view.toast.text}</span>{view.toast.confirmed ? <Link className="b4-lk" href="/o?paymentRecords=1">{pay.viewRecords}</Link> : null}</p> : null}
    {view.failed ? <div role="alert" className="b4-note danger"><p>{copy.failure}</p><button type="button" className="b4-btn" onClick={view.retry}>{brandV3TodayCopy(locale).retry}</button></div> : null}
    {view.count || view.signing || view.stale ? <section aria-labelledby="owner-tasks-v4"><h2 className="b4-h2" id="owner-tasks-v4">{copy.tasks}</h2>
      {view.stale ? <p role="alert" className="b4-err">{view.stale}</p> : null}
      {view.signing || view.questions.length ? <div className="b4-owner-asks">{view.signing}{view.questions}</div> : null}
      {rows ? <ul className="b4-list">
        {payments.map(row => <li key={row.id}><div><b>{ownerPaymentPlace(row)}</b><span className="b4-m">{what(row, locale)}</span><span className="b4-m">{c.reported(day(row.paidOn))}</span><span className="b4-st warn">{c.payment}</span></div>
          <div className="b4-owner-end"><b>{moneyLabel(row.amountMinor, row.currency, locale)}</b>{only ? null : confirm(row)}</div></li>)}
        {estimates.map(row => <li key={row.versionId} data-testid="owner-estimate-row"><div><b>{row.property}</b><span className="b4-m">{[row.item, row.vendor].filter(Boolean).join("，")}</span><span className="b4-st warn">{row.emergency ? copy.emergencyNote : copy.pending}</span></div>
          <div className="b4-owner-end"><b>{copy.estimate} {row.amount}</b>{only ? null : approve(row)}</div></li>)}
      </ul> : null}
      {only && rows ? <div className="b4-acts">{payments.map(row => <React.Fragment key={row.id}>{confirm(row)}</React.Fragment>)}{estimates.map(row => <React.Fragment key={row.versionId}>{approve(row)}</React.Fragment>)}</div> : null}
    </section> : null}
    {view.notices ? <div className="b4-owner-news">{view.notices}</div> : null}
    {report}
    {units}
    {view.allClear && overviewHref ? <p><Link className="b4-lk" href={overviewHref}>{copy.overview}</Link></p> : null}
    {view.panels}
  </div></div>;
}

/** 確認已收到 (hub wave5 `o-confirm`, `o-reject`, `o-changed`). After a refusal nothing can be confirmed or rejected: only read again (OWN-38-AC10). */
export function PaymentPanelV4({ view, locale }: { view: PaymentDrawing; locale: Locale }) {
  const { row, question, reject } = view, copy = ownerPaymentCopy(locale), words = ownerPaymentWords(locale, Boolean(row?.moreThanRent)), asked = mgt226Copy(locale);
  const money = (value: string) => row ? moneyLabel(value, row.currency, locale) : "", stopped = view.blocked || Boolean(row && !row.preview && !reject && !question);
  const title = reject ? copy.rejectTitle : question && view.same ? asked.sameTitle : words.title;
  const link = (label: string, run: () => void) => <button type="button" className="b4-lk" disabled={view.busy} onClick={run}>{label}</button>;
  const main = (label: string, run: () => void) => <button type="button" className="b4-btn pri wide" disabled={view.busy} aria-busy={view.busy || undefined} onClick={run}>{label}</button>;
  const { refresh } = brandV4OwnerCopy(locale), again = <div className="b4-acts">{main(refresh, view.refresh)}{!view.blocked && !reject ? link(copy.reject, view.toReject) : null}{link(copy.cancel, view.cancel)}</div>;
  const said = stopped ? <p className="b4-note warn" role="alert">{view.message || copy.changed}</p> : view.message ? <p className="b4-err" role="alert">{view.message}</p> : null;
  // OWN-38-AC11: which unit it is, and whose rent, first in every panel.
  const whose = row ? <><div><dt>{copy.property}</dt><dd>{ownerPaymentPlace(row)}</dd></div>{row.tenant ? <div><dt>{copy.tenant}</dt><dd>{row.tenant}</dd></div> : null}</> : null;
  const facts = row ? <dl className="b4-facts">{whose}<div><dt>{copy.amount}</dt><dd>{money(row.amountMinor)}</dd></div><div><dt>{copy.paidOn}</dt><dd>{whole(row.paidOn)}</dd></div><div><dt>{copy.last5}</dt><dd>{row.last5 ?? "—"}</dd></div></dl> : null;
  return <dialog ref={view.dialog} className="b4-dlg b4-owner-pay" aria-labelledby={view.title} onCancel={event => { event.preventDefault(); view.escape(); }} onClose={() => panelClosed(view.dialog.current, view.busy, view.escape)}><div className="b4-pn">
    <div className="hd"><h2 id={view.title} className="b4-h1">{title}</h2>
      <button type="button" className="b4-x" aria-label={copy.cancel} disabled={view.busy} onClick={view.cancel}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
    {!row ? <><p className="b4-note warn" role="alert">{copy.changed}</p><div className="b4-acts">{main(refresh, view.cancel)}</div></>
      : question ? <>{view.same ? null : <p data-testid="recorded-question">{asked.question}</p>}
        <dl className="b4-facts">{whose}<div><dt>{asked.report}</dt><dd>{asked.transferred(money(row.amountMinor), whole(row.paidOn))}</dd></div></dl>
        {view.same ? <p data-testid="recorded-note">{asked.sameNote(asked.tenant(question.company))}</p> : null}
        {said}
        {stopped ? again : view.same ? <div className="b4-acts">{main(asked.confirmSame, view.submitSame)}{link(asked.back, view.back)}</div>
          : <div className="b4-acts"><button type="button" className="b4-btn wide" onClick={view.toSame}>{asked.same}</button><button type="button" className="b4-btn wide" onClick={view.toOther}>{asked.different}</button>{link(copy.reject, view.toReject)}{link(copy.cancel, view.cancel)}</div>}</>
      : <>{reject || stopped ? <p className="b4-m">{what(row, locale)}</p> : null}
        {reject || stopped ? null : <p>{words.lead(paymentMonths(row, locale), money(row.amountMinor))}</p>}
        {stopped ? said : null}{facts}
        {!reject && !stopped && (view.plan.length > 1 || view.plan.some(part => part.status === "partially_paid")) ? <section><h3 className="b4-h2">{copy.allocation}</h3><ul className="b4-list">{view.plan.map(part => <li key={part.invoiceId}>
          <div><b>{ownerPaymentWords(locale, Boolean(row.moreThanRent?.includes(part.invoiceId))).monthRent(part.periodStart ? ownerPaymentMonth(Number(part.periodStart.slice(5, 7)), locale) : "—")}</b>
            <span className="b4-m">{part.status === "paid" ? copy.paid : `${copy.partial}，${copy.remaining(money(part.remainingMinor))}`}</span></div><div className="b4-owner-end"><b>{money(part.amountMinor)}</b></div></li>)}</ul></section> : null}
        {reject && !stopped ? <label className="b4-f">{copy.reason}{copy.required}<textarea className="b4-inp" rows={3} required value={view.reason} disabled={view.busy} onChange={event => view.setReason(event.target.value)} /><span className="b4-help">{copy.reasonHint}</span></label> : null}
        {stopped ? again : <>{said}<div className="b4-acts">{main(view.saveFailed ? copy.retry : reject ? copy.confirmReject : copy.confirm, view.submit)}{reject ? link(copy.cancel, view.cancel) : link(copy.reject, view.toReject)}</div></>}</>}
  </div></dialog>;
}

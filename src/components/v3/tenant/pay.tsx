import {tenantNotice} from "../../../server/mgt176-copy";
import React, { type ComponentProps, type ReactNode } from "react";
import Link from "@/components/link";
import { leaseOpenHref } from "@/lib/lease-open";
import { makeT, type Locale } from "../../../i18n";
import { errorText } from "../../../i18n/errors";
import { brandV3TenantHomeCopy } from "../../../i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "../../../i18n/lanes/brand-v3-tenant-pay";
import { mgt226Copy } from "../../../i18n/lanes/brand-v3-mgt226";
import { payeeStrings } from "../../../i18n/payee";
import { tenantPaymentHistoryCopy } from "../../../i18n/tenant-payment-history";
import { moneyLabel } from "../../../server/format";
import type { TenantPayAccount, TenantPayView } from "../../../server/b090-tenant-pay";
import { onlyStopped, type OwnPendingReport, type PayBadge, type PayHistoryLine, type PayHistoryStatus, type PayReport, type StoppedBill } from "../../../server/b090-tenant-pay-rules";
import { groupedMajor, serverErrorField, type ReportField, type ReportProblem } from "../../../server/b090-tenant-pay-form";
import { CompletionCheck } from "../completion-check";
import { WaitMark } from "../wait-mark";
import { TenantBillDetails, tenantHomeSentence, UnsignedLease } from "./home";
import { PayCopyButton, ReportDraftSweep, TenantReportForm, type DraftOwner, type ReportAction } from "./pay-client";

type Ready = Extract<TenantPayView, { state: "ready" }>;
const money = (minor: number, currency: string, locale: Locale) => moneyLabel(minor, currency, locale);

/** 「10 月」, or 「2025 年 12 月」 outside the property's current year. */
export function payMonthLabel(ym: string, today: string, locale: Locale): string {
  const home = brandV3TenantHomeCopy(locale), copy = brandV3TenantPayCopy(locale);
  const month = home.month(ym);
  if (locale === "zh-TW" && ym.slice(0, 4) === today.slice(0, 4)) return `${month} 月`;
  return copy.monthWithYear.replace("{year}", String(Number(ym.slice(0, 4)))).replace("{month}", month);
}

function badgeOf(badge: PayBadge, currency: string, locale: Locale): { tone: "warn" | "danger" | "ok" | "mute"; text: string } {
  const copy = brandV3TenantPayCopy(locale).badge;
  switch (badge.kind) {
    case "due": return { tone: "warn", text: copy.due };
    case "overdue": return { tone: "danger", text: copy.overdue };
    case "sent": return { tone: "warn", text: copy.sent };
    case "partial": return { tone: "warn", text: copy.partial.replace("{amount}", money(badge.restMinor, currency, locale)) };
    case "paid": return { tone: "ok", text: copy.paid };
    case "none": {
      const bill = tenantPaymentHistoryCopy(locale);
      return { tone: "mute", text: ({ unsigned: bill.unsigned, no_invoice: bill.noInvoice, nonpayable: bill.nonpayable, zero_charge: bill.zeroCharge, credit: bill.credit,
        offset: bill.offset, due: bill.due, partial: bill.partial, paid: bill.paid })[badge.state] };
    }
  }
}

/** A link from a bill to its form. `openFirst`: the page shows another lease than the chosen one, and the form is always the chosen one's. A plain
 * link there: nothing may ask for the address that chooses a lease before it is pressed. */
export function PayFormLink({ query, home = "/t/pay", openFirst, ...props }: Omit<ComponentProps<"a">, "href"> & { query: string; home?: string; openFirst?: string }) {
  return openFirst ? <a {...props} href={leaseOpenHref(openFirst, `${home}${query}`)} /> : <Link {...props} href={`${home}${query}`} />;
}

/** B-117 RT-PAY-EDIT (TEN-53-AC8, Q36): 「修改」 and 「撤回」 text actions for one of the caller's own waiting reports. */
export function ReportActions({ id, locale, home, openFirst }: { id: string; locale: Locale; home?: string; openFirst?: string }) {
  const copy = brandV3TenantPayCopy(locale);
  return <span className="t-pay-actions" data-testid="tenant-report-actions" data-report-id={id}>
    <PayFormLink className="t-pay-text" home={home} openFirst={openFirst} query={`?edit=${encodeURIComponent(id)}`} data-testid="tenant-report-edit">{copy.edit}</PayFormLink>
    <PayFormLink className="t-pay-text" home={home} openFirst={openFirst} query={`?withdraw=${encodeURIComponent(id)}`} data-testid="tenant-report-withdraw">{copy.withdraw}</PayFormLink>
  </span>;
}

/** The waiting line carries the actions (as framed) only when the lease's whole waiting total is one own report. */
export function singleOwnPending(view: Ready): OwnPendingReport | null {
  const own = view.ownPending ?? [];
  return view.editEnabled && own.length === 1 && own[0].amountMinor === view.pay.pendingMinor ? own[0] : null;
}

function waitingParty(view: Ready, locale: Locale, company: string) {
  return view.account?.kind === "account" && view.account.payee === "owner" ? brandV3TenantPayCopy(locale).payeeOwner : company;
}

/** TEN-51-AC5 / TEN-53-AC4: the clock line follows the current payee. */
export function TenantPayWaiting({ view, locale, company, openFirst }: { view: Ready; locale: Locale; company: string; openFirst?: string }) {
  const w = view.pay.waiting;
  if (!w) return null;
  const copy = brandV3TenantPayCopy(locale);
  const text = (w.restMinor > 0 ? copy.waitingRest : copy.waiting).replace("{pending}", money(w.pendingMinor, view.currency, locale))
    .replace("{company}", waitingParty(view, locale, company)).replace("{rest}", money(w.restMinor, view.currency, locale));
  const single = singleOwnPending(view);
  return <p className="t-pay-wait" data-testid="tenant-pay-wait"><WaitMark /><span>{text}</span>{single ? <ReportActions id={single.id} locale={locale} home={view.home} openFirst={openFirst} /> : null}</p>;
}

/** TEN-53-AC5 (TEN-51): the latest report was not accepted, so it is the tenant's turn again, with the reason. */
function TenantPayRedo({ view, locale }: { view: Ready; locale: Locale }) {
  if (!view.redo) return null;
  const bill = tenantPaymentHistoryCopy(locale);
  return <p className="t-pay-redo" data-testid="tenant-pay-redo"><b>{brandV3TenantPayCopy(locale).redo}</b>
    <span>{view.redo.reason ? `${bill.rejectionReason}${locale === "zh-TW" ? "：" : ": "}${view.redo.reason}` : bill.rejectionReasonUnavailable}</span></p>;
}

/** TEN-52-AC2: where to pay. The account belongs to the owner (屋主) or the company (管理方). */
export function TenantPayAccountCard({ account, locale, brand, home: page = "/t/pay" }: { account: TenantPayAccount; locale: Locale; brand: string; home?: string }) {
  const copy = brandV3TenantPayCopy(locale), home = brandV3TenantHomeCopy(locale), t = makeT(locale);
  let body: ReactNode;
  if (account.kind === "account") {
    const bank = account.bank && account.bankCode ? copy.bankWithCode.replace("{bank}", account.bank).replace("{code}", account.bankCode) : account.bank ?? account.bankCode;
    const labels = payeeStrings(locale);
    body = <>
      {account.holder ? <p className="t-pay-kv"><span>{copy.holder}</span><b>{account.holder}</b></p> : null}
      {bank ? <p className="t-pay-kv"><span>{copy.bank}</span><b>{bank}</b></p> : null}
      <div className="t-pay-kv"><span>{copy.number}</span><span className="t-pay-number"><b className="num" data-testid="tenant-pay-number">{account.number}</b><PayCopyButton value={account.number} label={copy.copy} /></span></div>
      {account.swift ? <p className="t-pay-kv"><span>{labels.swift}</span><b>{account.swift}</b></p> : null}
      {account.routing ? <p className="t-pay-kv"><span>{labels.routing}</span><b>{account.routing}</b></p> : null}
      <p className="t-pay-note">{copy.direct.replace("{payee}", account.payee === "owner" ? copy.payeeOwner : copy.payeeCompany).replace("{brand}", brand)}</p>
    </>;
  } else if (account.kind === "legacy") {
    // payee_details OFF uses only the gateway's projected receiving-account suffix.
    body = <><p>{t("i_account_last5", { last5: account.last5 })}</p><p className="t-pay-note">{copy.directFallback.replace("{brand}", brand)}</p></>;
  } else if (account.kind === "none") {
    body = <><p>{copy.noAccount}</p><Link className="t-pay-text" href="/t/messages" data-testid="tenant-pay-message">{copy.message}</Link></>;
  } else {
    body = <div role="alert" className="t-pay-alert"><p>{home.readFailed}</p><Link className="t-pay-outline" href={page}>{home.retry}</Link></div>;
  }
  return <div className="t-pay-card" data-testid="tenant-pay-account" data-kind={account.kind}><h2>{copy.accountTitle}</h2>{body}</div>;
}

const historyTone: Record<PayHistoryStatus, "ok" | "warn" | "mute" | "danger"> = {
  confirmed: "ok", submitted: "warn", rejected: "warn", recorded: "mute", reversed: "mute", withdrawn: "mute", replaced: "mute",
  bill_due: "warn", bill_overdue: "danger", bill_paid: "ok", none: "mute",
};
function historyLabel(status: PayHistoryStatus, locale: Locale): string | null {
  const copy = brandV3TenantPayCopy(locale);
  switch (status) {
    case "bill_due": return copy.badge.due;
    case "bill_overdue": return copy.billOverdue;
    case "bill_paid": return copy.badge.paid;
    case "none": return null;
    default: return copy.history[status];
  }
}
function HistoryBadge({ status, locale }: { status: PayHistoryStatus; locale: Locale }) {
  const label = historyLabel(status, locale);
  return label === null ? null : <span className={`t-pay-badge t-pay-${historyTone[status]}`}>{status === "confirmed" ? <CompletionCheck /> : status === "submitted" ? <WaitMark /> : null}{label}</span>;
}
/** B-117 (TEN-53-AC8/AC9a, Q36/Q37): what the caller may do on a report line. Without the gate: nothing. */
export type HistoryActions = { enabled: boolean; pending: ReadonlySet<string>; company: string; home?: string; openFirst?: string };

/** MGT-226 string 8, or 8b with the amount that the company recorded. */
export const alreadyRecorded = (r: Pick<PayReport, "recordedMinor" | "currency">, company: string, locale: Locale) => r.recordedMinor === undefined
  ? mgt226Copy(locale).tenant(company) : mgt226Copy(locale).tenantAmount(company, money(r.recordedMinor, r.currency, locale));

/** One report inside an opened month: withdrawn/replaced struck through (AC9a); own waiting ones get 修改／撤回 (Q36);
 * a confirmed one gets the 「已經確認了…」 line in their place (Q37). */
function HistoryReport({ r, locale, actions, showReason }: { r: PayReport; locale: Locale; actions?: HistoryActions; showReason: boolean }) {
  const copy = brandV3TenantPayCopy(locale), bill = tenantPaymentHistoryCopy(locale);
  const amount = money(r.amountMinor, r.currency, locale);
  const struck = r.status === "withdrawn" || r.status === "replaced", mute = struck || r.status === "recorded";
  // TEN-52-AC3: how it was recorded. A roommate's payment has neither a day nor a label: only its amount.
  const recorded = r.by === "own" ? copy.by.own : r.by === "bank" ? copy.by.bank : r.by === "company" && actions?.company ? copy.by.company.replace("{company}", actions.company) : null;
  // The four original statuses render exactly as before; B-117 adds nodes only where they apply.
  return <li>
    <span>{r.paidOn ? <><time dateTime={r.paidOn}>{r.paidOn}</time>　</> : null}{struck ? <s className="num">{amount}</s> : <span className="num">{amount}</span>}{recorded ? <>　<span data-by={r.by}>{recorded}</span></> : null}</span>
    {mute ? <span className="t-pay-badge t-pay-mute" data-status={r.status}>{copy.history[r.status]}</span> : <span>{copy.history[r.status]}</span>}
    {showReason && r.status === "rejected" ? <p className="t-pay-reason">{r.rejectionReason ? `${bill.rejectionReason}${locale === "zh-TW" ? "：" : ": "}${r.rejectionReason}` : bill.rejectionReasonUnavailable}</p> : null}
    {r.status === "recorded" && actions?.company ? <p className="t-pay-reason" data-testid="tenant-report-recorded">{alreadyRecorded(r, actions.company, locale)}</p> : null}
    {r.status === "withdrawn" ? <p className="t-pay-reason" data-testid="tenant-report-withdrawn">{copy.withdrawnLine}</p> : null}
    {actions?.enabled && r.status === "submitted" && r.id && actions.pending.has(r.id) ? <ReportActions id={r.id} locale={locale} home={actions.home} openFirst={actions.openFirst} /> : null}
    {actions?.enabled && r.status === "confirmed" && (!r.by || r.by === "own") ? <p className="t-pay-reason" data-testid="tenant-report-confirmed-line">{copy.confirmedLine.replace("{company}", actions.company)}</p> : null}
  </li>;
}

/** TEN-59-AC2 (R11-TEN-STOPPED): a bill no longer asked for, struck through, with no reason. */
function StoppedBillLine({ bill, currency, company, today, locale }: { bill: StoppedBill; currency: string; company: string; today: string; locale: Locale }) {
  return <p className="t-pay-hrow t-pay-stopped" data-testid="tenant-pay-stopped" data-month={bill.month} data-status={bill.kind}>
    <span>{payMonthLabel(bill.month, today, locale)}　<s className="num">{money(bill.amountMinor, currency, locale)}</s></span>
    <span className="t-pay-badge t-pay-mute">{brandV3TenantPayCopy(locale).stopped[bill.kind].replace("{company}", company)}</span></p>;
}

/** TEN-52-AC3: one line per bill month, newest first; the line opens that month's payments. */
export function TenantPayHistory({ waiting, lines, today, locale, older = false, ownOnly = false, actions, anchorMonth, stopped }: { /** `leaseWaitingMinor`, as money. */ waiting?: string; stopped?: { bills: StoppedBill[]; currency: string; company: string }; lines: PayHistoryLine[]; today: string; locale: Locale; older?: boolean; ownOnly?: boolean; actions?: HistoryActions; anchorMonth?: string }) {
  // The line about other payments always shows where it applies: appearing only with a gap would say that somebody else has paid.
  if (!lines.length && !ownOnly && !stopped?.bills.length && !waiting) return null;
  const copy = brandV3TenantPayCopy(locale), bill = tenantPaymentHistoryCopy(locale);
  // Only the most recent months are listed (complete totals each). Older months exist when `older`; there is no approved
  // wording or tenant page for them yet, so no link is shown (reported for Ron).
  return <div className="t-pay-card" data-testid="tenant-pay-history" data-older={older ? "true" : undefined}><h2>{copy.historyTitle}</h2>
    {waiting ? <p className="t-pay-reason" data-testid="tenant-pay-lease-waiting">{copy.leaseWaiting.replace("{amount}", waiting)}</p> : null}
    {[...lines.map(line => {
      const month = payMonthLabel(line.month, today, locale);
      return { month: line.month, row: <details key={line.month} id={anchorMonth === line.month ? `pay-month-${line.month}` : undefined} className="t-pay-hrow" data-month={line.month} data-status={line.status} data-count={line.count}>
        <summary>{line.waitingMinor !== undefined && line.amountMinor !== null
          // Some of it is confirmed and some waits: each amount beside its own word, never the sum as 「等待確認」.
          ? <><span>{month}</span><span className="t-pay-parts">{([["submitted", line.waitingMinor], ["confirmed", line.amountMinor - line.waitingMinor]] as const).map(([status, amount]) =>
            <span key={status}><span className="num">{money(amount, line.currency, locale)}</span><HistoryBadge status={status} locale={locale} /></span>)}</span></>
          : <><span>{month}{line.amountMinor === null ? null : <>　<span className="num">{money(line.amountMinor, line.currency, locale)}</span></>}</span>
            <HistoryBadge status={line.status} locale={locale} /></>}</summary>
        {line.status === "rejected" ? <p className="t-pay-reason">{line.reason ? `${bill.rejectionReason}${locale === "zh-TW" ? "：" : ": "}${line.reason}` : bill.rejectionReasonUnavailable}</p> : null}
        <ul aria-label={copy.reportsIn.replace("{month}", month)}>{line.reports.map((r, i) => <HistoryReport key={r.id ?? `r${i}`} r={r} locale={locale} actions={actions} showReason={r.by !== undefined && line.status !== "rejected"} />)}</ul>
      </details> };
    }), ...(stopped?.bills ?? []).map((b, i) => ({ month: b.month, row: <StoppedBillLine key={`stopped-${i}`} bill={b} currency={stopped!.currency} company={stopped!.company} today={today} locale={locale} /> }))]
      .sort((a, b) => b.month.localeCompare(a.month)).map(entry => entry.row)}
    {ownOnly ? <p className="t-pay-reason" data-testid="tenant-pay-own-only">{copy.ownOnly}</p> : null}
  </div>;
}

/**
 * RT-PAY 「繳款・這個月要繳」. The lead is RT-HOME's sentence without the greeting (待繳: 「{月} 月租金 NT${amount}，{date} 前繳。」).
 * 「回報已繳」 is the page's only solid button, hidden when nothing is owed or everything is already reported.
 */
export function TenantPayV3({ view, locale, place, company, brand, notice, anchorMonth, endedLine, openFirst }: { openFirst?: string; endedLine?: ReactNode; view: Ready; locale: Locale; place: string; company: string; brand: string; notice?: string; anchorMonth?: string }) {
  const copy = brandV3TenantPayCopy(locale);
  const { pay } = view;
  const badge = badgeOf(pay.badge, view.currency, locale);
  // MGT-204-AC7: the heading already says that all of it is reported; the line below is then for whoever sent a report.
  const said = pay.headline.kind === "reported" && view.othersReport;
  // The waiting line carries 修改／撤回 of a single report; once nothing is owed there is no such line and the list carries them.
  const single = pay.waiting ? singleOwnPending(view) : null, stopped = onlyStopped(pay, view.stopped);
  // CoS 12/21: a confirmed report is corrected through the company, which relays to an owner-direct payee.
  const actions: HistoryActions = { enabled: view.editEnabled === true, company, home: view.home, openFirst,
    pending: new Set((view.ownPending ?? []).filter(r => r.id !== single?.id).map(r => r.id)) };
  return <section className="v3-tenant-pay" data-testid="tenant-pay-v3" data-headline={pay.headline.kind}>
    {locale === "zh-TW" && pay.headline.kind === "none" && pay.headline.state === "unsigned" ? <UnsignedLease company={company} />
      : <header className="v3-lead"><h1 className="t-pay-lead">{stopped ? copy.stopped.nothingDue : tenantHomeSentence(pay.headline, view.currency, locale, "", waitingParty(view, locale, company), view.detail)}</h1></header>}
    {notice ? <p className="t-pay-alert" role="alert" data-testid="tenant-pay-notice">{notice}</p> : null}
    <TenantPayRedo view={view} locale={locale} />
    {said ? null : <TenantPayWaiting view={view} locale={locale} company={company} openFirst={openFirst} />}
    {stopped ? null : <div className="t-pay-card" data-testid="tenant-pay-bill">
      <p className="t-pay-kv"><span>{copy.place}</span><b>{place}</b></p>
      {pay.owedMinor !== null ? <p className="t-pay-kv"><span>{copy.amount}</span><b className="num" data-testid="tenant-pay-amount">{money(pay.owedMinor, view.currency, locale)}</b></p> : null}
      <div className="t-pay-kv"><span>{copy.status}</span><span className={`t-pay-badge t-pay-${badge.tone}`} data-testid="tenant-pay-status">{pay.badge.kind === "paid" ? <CompletionCheck /> : null}{badge.text}</span></div>
      {view.detail ? <TenantBillDetails detail={view.detail} currency={view.currency} locale={locale} /> : null}
      {view.lateDay ? <p className="t-bill-detail" data-testid="tenant-bill-late">{brandV3TenantHomeCopy(locale).lateBill(view.lateDay)}</p> : null}
      {pay.canReport ? <PayFormLink className="t-pay-solid" home={view.home} openFirst={openFirst} query="?report=1" data-testid="tenant-pay-report">{copy.report}</PayFormLink> : null}
    </div>}
    {view.noticeMonth && view.account?.kind==="account" ? <p className="t-pay-card" data-testid="m176-tenant-notice">{tenantNotice(view.noticeMonth)}</p>:null}
    {view.account ? <TenantPayAccountCard account={view.account} locale={locale} brand={brand} home={view.home} /> : null}
    {endedLine}
    <TenantPayHistory waiting={view.leaseWaitingMinor === undefined ? undefined : money(view.leaseWaitingMinor, view.currency, locale)} lines={view.history} today={view.today} locale={locale} older={view.olderMonths} ownOnly={view.ownOnly} actions={actions} anchorMonth={anchorMonth} stopped={view.stopped && { bills: view.stopped, currency: view.currency, company }} />
    <ReportDraftSweep />
  </section>;
}

/**
 * RT-REPORT 「回報已繳・只報還差的」. Only the not-yet-reported rest can be sent (prefilled and the maximum). When
 * everything is reported there is no form, only the waiting line. 轉帳截圖 is present only when B-086 is enabled.
 */
export function TenantReportV3({ view, locale, company, owner, errorKey, renderId, action, screenshots = false }: {
  screenshots?: boolean; view: Ready; locale: Locale; company: string; owner: DraftOwner; errorKey: string | undefined; renderId: string; action: ReportAction;
}) {
  const copy = brandV3TenantPayCopy(locale), t = makeT(locale);
  const { pay } = view;
  const field = serverErrorField(errorKey);
  const message = errorKey === "errors.amountOverUnreported" ? copy.overLimit : errorKey ? errorText(t, errorKey) : "";
  const messages: Record<ReportProblem, string> = {
    amountPositive: copy.amountPositive, overLimit: copy.overLimit, required: errorText(t, "errors.required"), last5: errorText(t, "errors.last5"),
  };
  return <section className="v3-tenant-pay" data-testid="tenant-report-v3">
    <h1 className="t-pay-lead">{copy.formTitle}</h1>
    <TenantPayRedo view={view} locale={locale} />
    <TenantPayWaiting view={view} locale={locale} company={company} />
    {pay.canReport ? <TenantReportForm key={renderId} home={view.home} screenshot={screenshots ? { company } : undefined} action={action} owner={owner} currency={view.currency} restMinor={pay.restMinor}
      defaults={{ amount: groupedMajor(pay.restMinor, view.currency), paidOn: view.today, last5: view.lastLast5 ?? "", note: "" }}
      lastUsed={view.lastLast5 !== null} needsLast5={view.currency.trim().toUpperCase() === "TWD"}
      serverError={errorKey ? { field: field as ReportField | null, message } : null} messages={messages}
      labels={{ amount: copy.amount, max: copy.max.replace("{amount}", money(pay.restMinor, view.currency, locale)), paidOn: copy.paidOn, last5: copy.last5,
        required: copy.required, lastUsed: copy.lastUsed, note: copy.note, notePlaceholder: copy.notePlaceholder, submit: copy.submit, saving: copy.saving,
        cancel: copy.cancel, retry: brandV3TenantHomeCopy(locale).retry, errorItem: copy.errorItem }} />
      : <>{errorKey ? <p className="t-pay-alert" role="alert">{message}</p> : null}<Link className="t-pay-text" href={view.home ?? "/t/pay"}>{copy.cancel}</Link></>}
  </section>;
}

/** TEN-52-AC5: skeletons hold the cards; no amount (no NT$0) while loading. */
export function TenantPayLoading() {
  return <section className="v3-tenant-pay" data-testid="tenant-pay-loading" aria-busy="true">
    <div className="t-pay-skel t-pay-skel-lead" aria-hidden="true" />
    <div className="t-pay-skel t-pay-skel-card" aria-hidden="true" />
    <div className="t-pay-skel t-pay-skel-card" aria-hidden="true" />
  </section>;
}

/** TEN-52-AC5: a failed read shows the approved line and 「再試一次」 in place. */
export function TenantPayError({ locale, home: page = "/t/pay" }: { locale: Locale; home?: string }) {
  const home = brandV3TenantHomeCopy(locale);
  return <section className="v3-tenant-pay" data-testid="tenant-pay-error">
    <h1 className="t-pay-lead">{home.tabs.pay}</h1>
    <div className="t-pay-card t-pay-alert" role="alert"><p>{home.readFailed}</p><Link className="t-pay-outline" href={page}>{home.retry}</Link></div>
  </section>;
}

export type TenantPayMode = { report: boolean; errorKey: string | undefined; renderId: string; edit?: string; withdraw?: string };
export type ChangeActions = { edit: ReportAction; withdraw: ReportAction };

/**
 * B-117 RT-PAY-EDIT 修改 (TEN-53-AC8; R10-PAY-EDIT-CAP Q40): the TEN-53-AC1 form prefilled with that report; the cap is the
 * unreported rest plus this report. The request id is this render's id (idempotent at the gateway); the draft is keyed
 * to the report, so a failed send keeps the typed values with 「再試一次」 (AC8-7).
 */
export function TenantEditV3({ view, report, locale, company, owner, errorKey, renderId, action, screenshots = false, existingScreenshot = false }: {
  view: Ready; report: OwnPendingReport; locale: Locale; company: string; owner: DraftOwner; errorKey: string | undefined; renderId: string; action: ReportAction;
  screenshots?: boolean; existingScreenshot?: boolean;
}) {
  const copy = brandV3TenantPayCopy(locale), t = makeT(locale);
  const cap = view.pay.restMinor + report.amountMinor;
  const field = serverErrorField(errorKey);
  const message = errorKey === "errors.amountOverUnreported" ? copy.overLimit : errorKey ? errorText(t, errorKey) : "";
  const messages: Record<ReportProblem, string> = {
    amountPositive: copy.amountPositive, overLimit: copy.overLimit, required: errorText(t, "errors.required"), last5: errorText(t, "errors.last5"),
  };
  return <section className="v3-tenant-pay" data-testid="tenant-edit-v3" data-report-id={report.id}>
    <h1 className="t-pay-lead">{copy.formTitle}</h1>
    <TenantPayWaiting view={{ ...view, editEnabled: false }} locale={locale} company={company} />
    <TenantReportForm key={renderId} home={view.home} screenshot={screenshots ? { company, hasExisting: existingScreenshot } : undefined} action={action} owner={{ ...owner, reportId: report.id }} currency={report.currency} restMinor={cap}
      defaults={{ amount: groupedMajor(report.amountMinor, report.currency), paidOn: report.paidOn, last5: report.last5 ?? "", note: report.reference ?? "" }}
      lastUsed={false} needsLast5={report.currency.trim().toUpperCase() === "TWD"} extra={{ paymentId: report.id, requestId: renderId }}
      serverError={errorKey ? { field: field as ReportField | null, message } : null} messages={messages}
      labels={{ amount: copy.amount, max: copy.editMax.replace("{amount}", money(cap, report.currency, locale)), paidOn: copy.paidOn, last5: copy.last5,
        required: copy.required, lastUsed: copy.lastUsed, note: copy.note, notePlaceholder: copy.notePlaceholder, submit: copy.submit, saving: copy.saving,
        cancel: copy.cancel, retry: brandV3TenantHomeCopy(locale).retry, errorItem: copy.errorItem }} />
  </section>;
}

/** B-117 RT-PAY-WD 撤回 confirmation (TEN-53-AC8). Server-rendered; a failure shows the error with 「再試一次」. */
export function TenantWithdrawV3({ view, report, locale, company, errorKey, renderId, action, leaseId }: {
  leaseId?: string; view: Ready; report: OwnPendingReport; locale: Locale; company: string; errorKey: string | undefined; renderId: string; action: ReportAction;
}) {
  return <section className="v3-tenant-pay" data-testid="tenant-withdraw-v3" data-report-id={report.id}>
    <TenantPayWaiting view={{ ...view, editEnabled: false }} locale={locale} company={company} />
    <TenantWithdrawForm report={report} locale={locale} errorKey={errorKey} renderId={renderId} action={action} leaseId={leaseId} home={view.home} />
  </section>;
}

/** The question itself: only the one report, nothing about the lease's bill. */
export function TenantWithdrawForm({ report, locale, errorKey, renderId, action, leaseId, home }: {
  report: Pick<OwnPendingReport, "id" | "paidOn" | "amountMinor" | "currency">; locale: Locale; errorKey: string | undefined; renderId: string; action: ReportAction;
  leaseId?: string; /** The ended lease's own page. */ home?: string;
}) {
  const copy = brandV3TenantPayCopy(locale), t = makeT(locale);
  return <form className="t-pay-card t-pay-sheet" action={action} role="dialog" aria-labelledby="tenant-withdraw-title" data-testid="tenant-withdraw-sheet">
    <h2 id="tenant-withdraw-title">{copy.withdrawTitle}</h2>
    <p>{copy.withdrawBody}</p>
    <p className="num">{report.paidOn}　{money(report.amountMinor, report.currency, locale)}</p>
    {errorKey ? <p className="t-pay-alert" role="alert" data-testid="tenant-withdraw-failed">{errorText(t, errorKey)}</p> : null}
    <input type="hidden" name="paymentId" value={report.id} />
    <input type="hidden" name="requestId" value={renderId} />
    {home ? <input type="hidden" name="endedLease" value={leaseId} /> : null}
    <button type="submit" className="t-pay-solid" data-testid="tenant-withdraw-confirm">{errorKey ? brandV3TenantHomeCopy(locale).retry : copy.withdrawConfirm}</button>
    <Link className="t-pay-text t-pay-cancel" href={home ?? "/t/pay"}>{copy.cancel}</Link>
  </form>;
}

/** RT-REPORT opens on 「回報已繳」 (?report=1) or after a failed send (the action bounces back with ?error). */
export function TenantPayState({ view, locale, place, company, brand, owner, mode, action, legacy, change, anchorMonth, endedLine, openFirst, screenshots = false, existingScreenshot = false }: {
  view: TenantPayView; locale: Locale; place: string; company: string; brand: string; owner: DraftOwner; mode: TenantPayMode; action: ReportAction; legacy: ReactNode;
  change?: ChangeActions; anchorMonth?: string; /** TEN-64-AC4 */ endedLine?: ReactNode; /** As in `PayFormLink`. */ openFirst?: string; screenshots?: boolean; existingScreenshot?: boolean;
}) {
  if (view.state === "off") return <>{legacy}</>;
  if (view.state === "error") return <TenantPayError locale={locale} home={view.home} />;
  // B-117: 修改／撤回 screens only behind the gate (brand_v3 + tenant_report_edit); OFF ignores the parameters.
  const target = mode.edit ?? mode.withdraw;
  if (target && view.editEnabled === true && change) {
    const copy = brandV3TenantPayCopy(locale);
    if (mode.errorKey === "errors.reportConfirmed")
      return <TenantPayV3 view={view} locale={locale} place={place} company={company} brand={brand} endedLine={endedLine} notice={copy.raceConfirmed.replace("{company}", waitingParty(view, locale, company))} />;
    const own = (view.ownPending ?? []).find(r => r.id === target);
    if (own && mode.edit) return <TenantEditV3 screenshots={screenshots} existingScreenshot={existingScreenshot} view={view} report={own} locale={locale} company={company} owner={owner} errorKey={mode.errorKey} renderId={mode.renderId} action={change.edit} />;
    if (own) return <TenantWithdrawV3 leaseId={owner.leaseId} view={view} report={own} locale={locale} company={company} errorKey={mode.errorKey} renderId={mode.renderId} action={change.withdraw} />;
    const confirmed = view.history.some(line => line.reports.some(r => r.id === target && r.status === "confirmed"));
    return <TenantPayV3 view={view} locale={locale} place={place} company={company} brand={brand} endedLine={endedLine}
      notice={confirmed ? copy.confirmedLine.replace("{company}", company) : undefined} />;
  }
  if ((mode.report || mode.errorKey) && (view.pay.canReport || mode.errorKey)) {
    return <TenantReportV3 screenshots={screenshots} view={view} locale={locale} company={company} owner={owner} errorKey={mode.errorKey} renderId={mode.renderId} action={action} />;
  }
  return <TenantPayV3 view={view} locale={locale} place={place} company={company} brand={brand} anchorMonth={anchorMonth} endedLine={endedLine} openFirst={openFirst} />;
}

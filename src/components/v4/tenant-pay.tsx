import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "@/i18n/lanes/brand-v3-tenant-pay";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { payeeStrings } from "@/i18n/payee";
import { tenantPaymentHistoryCopy } from "@/i18n/tenant-payment-history";
import { moneyLabel } from "@/server/format";
import type { TenantPayAccount, TenantPayView } from "@/server/b090-tenant-pay";
import { groupedMajor, serverErrorField, type ReportField, type ReportProblem } from "@/server/b090-tenant-pay-form";
import { onlyStopped, type OwnPendingReport, type PayReport } from "@/server/b090-tenant-pay-rules";
import { tenantNotice } from "@/server/mgt176-copy";
import { tenantHomeSentence } from "../v3/tenant/home";
import { alreadyRecorded, PayFormLink, payMonthLabel, type ChangeActions, type TenantPayMode } from "../v3/tenant/pay";
import { PayCopyButton, ReportDraftSweep, TenantReportForm, type DraftOwner, type ReportAction } from "../v3/tenant/pay-client";
import { SheetV4 } from "./sheet";
import { BillFacts, BillLead, BillMonths, listsMonths, ReportedLead, reportedRest, SignerNamedBill } from "./tenant-bill";

type Ready = Extract<TenantPayView, { state: "ready" }>;

/** 「1/3」, with its year when that is not the property's current one. */
function shortDate(ymd: string, today: string): string {
  const day = `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
  return ymd.slice(0, 4) === today.slice(0, 4) ? day : `${ymd.slice(0, 4)}/${day}`;
}

/** Where to pay. Without an account: who to ask. A failed read says so here only, never a wrong account. */
function AccountV4({ account, locale, brand, page, ended }: { account: TenantPayAccount; locale: Locale; brand: string; page: string; /** No conversation is open then (TEN-64-AC8). */ ended: boolean }) {
  const copy = brandV3TenantPayCopy(locale), labels = payeeStrings(locale), home = brandV3TenantHomeCopy(locale), t = makeT(locale);
  const line = (label: string, value: string | null): ReactNode => value ? <div><dt>{label}</dt><dd>{value}</dd></div> : null;
  let body: ReactNode;
  if (account.kind === "account") {
    const bank = account.bank && account.bankCode ? copy.bankWithCode.replace("{bank}", account.bank).replace("{code}", account.bankCode) : account.bank ?? account.bankCode;
    body = <>
      <dl className="b4-facts">
        {line(copy.holder, account.holder)}
        {line(copy.bank, bank)}
        <div><dt>{copy.number}</dt><dd className="b4-pay-number"><span className="num" data-testid="tenant-pay-number">{account.number}</span> <PayCopyButton value={account.number} label={copy.copy} /></dd></div>
        {line(labels.swift, account.swift)}
        {line(labels.routing, account.routing)}
      </dl>
      <p className="b4-m b4-t">{copy.direct.replace("{payee}", account.payee === "owner" ? copy.payeeOwner : copy.payeeCompany).replace("{brand}", brand)}</p>
    </>;
  } else if (account.kind === "legacy") {
    body = <><p>{t("i_account_last5", { last5: account.last5 })}</p><p className="b4-m b4-t">{copy.directFallback.replace("{brand}", brand)}</p></>;
  } else if (account.kind === "none") {
    body = <><p>{copy.noAccount}</p>{ended ? null : <p><Link className="b4-lk" href="/t/messages" data-testid="tenant-pay-message">{copy.message}</Link></p>}</>;
  } else {
    body = <div role="alert"><p>{home.readFailed}</p><Link className="b4-lk" href={page}>{home.retry}</Link></div>;
  }
  return <section data-testid="tenant-pay-account" data-kind={account.kind}><h2 className="b4-h2">{copy.accountTitle}</h2>{body}</section>;
}

/** The caller's own reports still waiting, each with its own 「修改」 and 「撤回」 (only while the company allows it). */
function PendingV4({ reports, today, editable, locale, page, openFirst }: { reports: readonly OwnPendingReport[]; today: string; editable: boolean; locale: Locale; page: string; openFirst?: string }) {
  const copy = brandV3TenantPayCopy(locale), copy4 = brandV4TenantCopy(locale);
  return <ul className="b4-list" data-testid="tenant-pay-pending">
    {reports.map(r => {
      const what = `${moneyLabel(r.amountMinor, r.currency, locale)} ${shortDate(r.paidOn, today)}`, id = encodeURIComponent(r.id);
      return <li key={r.id} data-report-id={r.id}>
        <div><b className="num">{moneyLabel(r.amountMinor, r.currency, locale)}</b><br />
          <span className="b4-m">{(r.last5 ? copy4.last5.replace("{last5}", r.last5) : copy4.transfer).replace("{date}", shortDate(r.paidOn, today))}</span></div>
        {editable ? <div className="b4-row" data-testid="tenant-report-actions">
          <PayFormLink className="b4-lk" home={page} openFirst={openFirst} query={`?edit=${id}`} aria-label={`${copy.edit} ${what}`} data-testid="tenant-report-edit">{copy.edit}</PayFormLink>
          <PayFormLink className="b4-lk" home={page} openFirst={openFirst} query={`?withdraw=${id}`} aria-label={`${copy.withdraw} ${what}`} data-testid="tenant-report-withdraw">{copy.withdraw}</PayFormLink>
        </div> : null}
      </li>;
    })}
  </ul>;
}

const TONE: Record<PayReport["status"], string> = { confirmed: "ok", submitted: "warn", rejected: "danger", recorded: "mute", reversed: "mute", withdrawn: "mute", replaced: "mute" };

/**
 * 「之前的繳款」 (TEN-52-AC3): the payments of each bill month, newest first; the reports listed above are left out. Each line
 * says how it was recorded; a roommate's payment has only its amount. A payment is not tied to one bill, so the line says
 * 「已確認」, never 「已繳清」.
 */
function RecordsV4({ view, shown, company, anchorMonth, locale }: { view: Ready; shown: ReadonlySet<string>; company: string; anchorMonth?: string; locale: Locale }) {
  const copy = brandV3TenantPayCopy(locale), copy4 = brandV4TenantCopy(locale), bill = tenantPaymentHistoryCopy(locale);
  const months = view.history.map(line => ({ ...line, reports: line.reports.filter(r => !r.id || !shown.has(r.id)) })).filter(line => line.reports.length || view.stopped?.some(b => b.month === line.month));
  // TEN-59-AC2: a stopped bill stands under its own month, also when nothing was paid towards it.
  for (const { month } of view.stopped ?? []) if (!months.some(line => line.month === month)) months.push({ month, reports: [] as PayReport[] } as (typeof months)[number]);
  months.sort((a, b) => b.month.localeCompare(a.month));
  // The line about other payments always shows where it applies: appearing only with a gap would say that somebody else has paid.
  if (!months.length && !view.ownOnly && view.leaseWaitingMinor === undefined) return null;
  const dated = (r: PayReport) => {
    const day = r.paidOn ? shortDate(r.paidOn, view.today) : "";
    if (r.status === "withdrawn") return copy4.withdrawn.replace("{date}", day);
    if (r.by === "bank") return `${day} ${copy.by.bank}`.trim();
    if (r.by === "company") return `${day} ${copy.by.company.replace("{company}", company)}`.trim();
    return r.by === "own" || r.id ? copy4.mine.replace("{date}", day) : null;
  };
  const mineConfirmed = months.some(line => line.reports.some(r => r.status === "confirmed" && (!r.by || r.by === "own")));
  return <section data-testid="tenant-pay-history" data-older={view.olderMonths ? "true" : undefined}><h2 className="b4-h2">{copy.historyTitle}</h2>
    {view.leaseWaitingMinor === undefined ? null : <p className="b4-m" data-testid="tenant-pay-lease-waiting">{copy.leaseWaiting.replace("{amount}", moneyLabel(view.leaseWaitingMinor, view.currency, locale))}</p>}
    {months.map(line => <div key={line.month} id={line.month === anchorMonth ? `pay-month-${line.month}` : undefined} data-month={line.month}><h3 className="b4-m b4-t">{payMonthLabel(line.month, view.today, locale)}</h3>
      <ul className="b4-list">{line.reports.map((r, i) => {
        const amount = moneyLabel(r.amountMinor, r.currency, locale), gone = r.status === "withdrawn" || r.status === "replaced", how = dated(r);
        return <li key={r.id ?? `r${i}`} data-status={r.status}>
          <div><b className="num">{gone ? <s>{amount}</s> : amount}</b>
            {how ? <><br /><span className="b4-m">{how}</span></> : null}
            {r.status === "recorded" ? <><br /><span className="b4-m" data-testid="tenant-report-recorded">{alreadyRecorded(r, company, locale)}</span></> : null}
            {r.status === "rejected" ? <><br /><span className="b4-m">{r.rejectionReason ? copy4.reason.replace("{reason}", r.rejectionReason) : bill.rejectionReasonUnavailable}</span></> : null}</div>
          <span className={`b4-st ${TONE[r.status]}`}>{copy.history[r.status]}</span>
        </li>;
      })}
      {(view.stopped ?? []).filter(b => b.month === line.month).map((b, i) => <li key={`stopped-${i}`} data-testid="tenant-pay-stopped" data-status={b.kind}>
        <div><b className="num"><s>{moneyLabel(b.amountMinor, view.currency, locale)}</s></b><br />
          <span className="b4-m">{copy.stopped[b.kind].replace("{company}", company)}</span></div>
      </li>)}</ul></div>)}
    {view.ownOnly ? <p className="b4-m b4-t" data-testid="tenant-pay-own-only">{copy.ownOnly}</p> : null}
    {view.editEnabled && mineConfirmed ? <p className="b4-m b4-t">{(view.home ? copy4.endedConfirmed : copy.confirmedLine).replace("{company}", company)}{view.home ? null : <> <Link className="b4-lk" href="/t/messages">{copy.message}</Link></>}</p> : null}
  </section>;
}

/** What the page's own address asks for: a form, a question, or one line about a report that can no longer change. */
function paySheet(view: Ready, mode: TenantPayMode, changeable: boolean) {
  const target = mode.edit ?? mode.withdraw;
  if (target && changeable && view.editEnabled === true) {
    if (mode.errorKey === "errors.reportConfirmed") return { kind: "race" as const };
    const report = (view.ownPending ?? []).find(r => r.id === target);
    if (report) return { kind: mode.edit ? "edit" as const : "withdraw" as const, report };
    return view.history.some(line => line.reports.some(r => r.id === target && r.status === "confirmed")) ? { kind: "confirmed" as const } : null;
  }
  if (view.pay.canReport && (mode.report || mode.errorKey)) return { kind: "report" as const };
  return mode.errorKey ? { kind: "refused" as const } : null;
}

/** Brand 4.0 租客繳款 (wave1 pay-*): the amount or what waits, 「回報已繳」, where to pay, then the records. The forms are the 3.0 ones. */
export function TenantPayV4({ view, locale, company, brand, owner, mode, action, change, screenshots, existingScreenshot = false, anchorMonth, endedLine, place, openFirst }: {
  place?: string; /** The bill's own lease, while another of the tenant's leases is the chosen one: then the page names the home. */ openFirst?: string;
  /** TEN-64-AC4 */ endedLine?: ReactNode;
  view: Ready; locale: Locale; company: string; brand: string; owner: DraftOwner; mode: TenantPayMode; action: ReportAction; change?: ChangeActions; screenshots: boolean; existingScreenshot?: boolean; anchorMonth?: string;
}) {
  const copy = brandV3TenantPayCopy(locale), copy4 = brandV4TenantCopy(locale), home = brandV3TenantHomeCopy(locale), t = makeT(locale);
  // TEN-59-AC1: on the page of a lease that has ended, every way out leads back to that page.
  const page = view.home ?? "/t/pay";
  const { pay, detail, account, currency } = view, money = (minor: number) => moneyLabel(minor, currency, locale);
  const party = account?.kind === "account" && account.payee === "owner" ? copy.payeeOwner : company;
  // Also when nothing is owed any more: the company recorded the payment itself while these reports waited.
  const own = view.ownPending ?? [], shown = new Set(own.map(r => r.id));
  // A co-tenant's waiting report counts in the total but is never listed: then the heading names the whole amount.
  const allOwn = own.length > 0 && own.reduce((sum, r) => sum + r.amountMinor, 0) === pay.pendingMinor;
  const sheet = paySheet(view, mode, Boolean(change));
  const message = mode.errorKey === "errors.amountOverUnreported" ? copy.overLimit : mode.errorKey ? errorText(t, mode.errorKey) : "";
  const messages: Record<ReportProblem, string> = { amountPositive: copy.amountPositive, overLimit: copy.overLimit, required: errorText(t, "errors.required"), last5: errorText(t, "errors.last5") };
  const say = sheet?.kind === "race" ? copy.raceConfirmed.replace("{company}", party) : sheet?.kind === "confirmed" ? (view.home ? copy4.endedConfirmed : copy.confirmedLine).replace("{company}", company) : sheet?.kind === "refused" ? message : null;

  // 「1 月帳單已回報」 or 「已回報…，還差…」 above the list; without a month the 3.0 sentence already says who confirms.
  const reported = pay.waiting && pay.waiting.restMinor > 0
    ? reportedRest(pay.waiting.pendingMinor, pay.waiting.restMinor, currency, locale)
    : pay.waiting && allOwn && pay.headline.kind === "reported" && detail?.month ? copy4.monthReported.replace("{month}", home.month(detail.month)) : null;

  // Only the sentence 「已回報…，等…確認」 says it all; under any other heading (a total, 「已繳清」) the page still says what waits.
  const wait = reported || (own.length && !pay.waiting) ? copy4.wait.replace("{company}", party)
    : pay.waiting && pay.headline.kind !== "reported" ? copy.waiting.replace("{pending}", money(pay.waiting.pendingMinor)).replace("{company}", party) : null;

  const form = (report?: OwnPendingReport) => {
    const cap = pay.restMinor + (report?.amountMinor ?? 0), unit = report?.currency ?? currency;
    return <div className="v3-tenant-pay b4-keep">
      <TenantReportForm key={mode.renderId} home={view.home} screenshot={screenshots ? { company, ...(report ? { hasExisting: existingScreenshot } : {}) } : undefined}
        action={report ? change!.edit : action} owner={report ? { ...owner, reportId: report.id } : owner} currency={unit} restMinor={cap}
        defaults={report ? { amount: groupedMajor(report.amountMinor, unit), paidOn: report.paidOn, last5: report.last5 ?? "", note: report.reference ?? "" }
          : { amount: groupedMajor(cap, unit), paidOn: view.today, last5: view.lastLast5 ?? "", note: "" }}
        lastUsed={!report && view.lastLast5 !== null} needsLast5={unit.trim().toUpperCase() === "TWD"} extra={report ? { paymentId: report.id, requestId: mode.renderId } : undefined}
        serverError={mode.errorKey ? { field: serverErrorField(mode.errorKey) as ReportField | null, message } : null} messages={messages}
        labels={{ amount: copy.amount, max: (report ? copy.editMax : copy.max).replace("{amount}", moneyLabel(cap, unit, locale)), paidOn: copy.paidOn, last5: copy.last5,
          required: copy.required, lastUsed: copy.lastUsed, note: copy.note, notePlaceholder: copy.notePlaceholder, submit: copy.submit, saving: copy.saving,
          cancel: copy.cancel, retry: home.retry, errorItem: copy.errorItem }} />
    </div>;
  };
  // The page of a lease that has ended, with nothing left to pay or to confirm: its heading is the place, which stands above. What the bill says besides
  // 「已繳清」 (stopped, a credit) is a sentence under it.
  const settled = Boolean(view.home) && !pay.pendingMinor && !own.length && (pay.headline.kind === "paid" || (pay.headline.kind === "none" && pay.headline.state !== "due" && pay.headline.state !== "partial"));
  const editing = sheet?.kind === "edit" || sheet?.kind === "report";
  return <div className="b4"><div className="b4-region"><section className="b4-tenant" data-testid="tenant-pay-v4" data-headline={pay.headline.kind}>
    {say ? <p className="b4-note" role="alert" data-testid="tenant-pay-notice">{say}</p> : null}
    {view.redo ? <div className="b4-note warn" role="status" data-testid="tenant-pay-redo"><b>{copy4.redo}</b><br />
      {view.redo.reason ? copy4.reason.replace("{reason}", view.redo.reason) : tenantPaymentHistoryCopy(locale).rejectionReasonUnavailable}</div> : null}
    {openFirst && place ? <p className="b4-m" data-testid="tenant-pay-place">{`${copy.place}${locale === "zh-TW" ? "：" : ": "}${place}`}</p> : null}
    {settled ? (onlyStopped(pay, view.stopped) ? <p data-testid="past-bill">{copy.stopped.nothingDue}</p> : pay.headline.kind === "none" ? <p data-testid="past-bill">{tenantHomeSentence(pay.headline, currency, locale, "", "", detail)}</p> : null)
      : onlyStopped(pay, view.stopped) ? <h1 className="b4-h1">{copy.stopped.nothingDue}</h1>
      : reported ? <ReportedLead words={reported} rest={Boolean(pay.waiting?.restMinor)} headline={pay.headline} detail={detail} locale={locale} />
      : <BillLead headline={pay.headline} detail={detail} currency={currency} locale={locale} company={party} preparing={company} />}
    <SignerNamedBill detail={detail} currency={currency} locale={locale} />
    {own.length ? <PendingV4 reports={own} today={view.today} editable={view.editEnabled === true && Boolean(change)} locale={locale} page={page} openFirst={openFirst} /> : null}
    {wait ? <p data-testid="tenant-pay-wait">{wait}</p> : null}
    {view.noticeMonth && account?.kind === "account" ? <p className="b4-note" data-testid="m176-tenant-notice">{tenantNotice(view.noticeMonth)}</p> : null}
    {!detail && pay.headline.kind === "overdue" && pay.owedMinor !== null ? <dl className="b4-facts"><div><dt>{copy.amount}</dt><dd className="num b4-st" data-testid="tenant-pay-amount">{money(pay.owedMinor)}</dd></div></dl> : null}
    {pay.waiting ? null : <BillMonths detail={detail} currency={currency} locale={locale} />}
    {view.lateDay ? <p className="b4-m b4-t" data-testid="tenant-bill-late">{home.lateBill(view.lateDay)}</p> : null}
    {pay.canReport ? <PayFormLink className="b4-btn pri wide" home={page} openFirst={openFirst} query="?report=1" data-testid="tenant-pay-report">{copy.report}</PayFormLink> : null}
    {detail?.rows.length ? <details open={Boolean(detail.named) && !listsMonths(detail)}><summary className="b4-lk">{home.details}</summary><BillFacts detail={detail} currency={currency} locale={locale} /></details> : null}
    {endedLine}
    {account ? <AccountV4 account={account} locale={locale} brand={brand} page={page} ended={Boolean(view.home)} /> : null}
    <RecordsV4 view={view} shown={shown} company={company} anchorMonth={anchorMonth} locale={locale} />
    {editing ? null : <ReportDraftSweep />}
  </section>
  {sheet?.kind === "report" ? <SheetV4 title={copy.formTitle} close={t("i_close")} back={page}>{form()}</SheetV4> : null}
  {sheet?.kind === "edit" ? <SheetV4 title={copy4.editTitle} close={t("i_close")} back={page}>{form(sheet.report)}</SheetV4> : null}
  {sheet?.kind === "withdraw" ? <SheetV4 title={copy.withdrawTitle} close={t("i_close")} back={page}>
    <form className="b4-form" action={change!.withdraw} data-testid="tenant-withdraw-sheet">
      <dl className="b4-facts"><div><dt>{copy4.transfer.replace("{date}", shortDate(sheet.report.paidOn, view.today))}</dt><dd className="num">{moneyLabel(sheet.report.amountMinor, sheet.report.currency, locale)}</dd></div></dl>
      <p>{copy.withdrawBody}</p>
      {mode.errorKey ? <p className="b4-note danger" role="alert" data-testid="tenant-withdraw-failed">{message}</p> : null}
      <input type="hidden" name="paymentId" value={sheet.report.id} />
      <input type="hidden" name="requestId" value={mode.renderId} />
      {view.home ? <input type="hidden" name="endedLease" value={owner.leaseId} /> : null}
      <div className="b4-acts"><button type="submit" className="b4-btn pri wide" data-testid="tenant-withdraw-confirm">{mode.errorKey ? home.retry : copy.withdrawConfirm}</button>
        <Link className="b4-lk" href={page}>{copy.cancel}</Link></div>
    </form>
  </SheetV4> : null}
  </div></div>;
}

import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "@/i18n/lanes/brand-v3-tenant-pay";
import { payeeStrings } from "@/i18n/payee";
import { moneyLabel } from "@/server/format";
import type { TenantPayAccount, TenantPayView } from "@/server/b090-tenant-pay";
import { groupedMajor, serverErrorField, type ReportField, type ReportProblem } from "@/server/b090-tenant-pay-form";
import { tenantNotice } from "@/server/mgt176-copy";
import { singleOwnPending, TenantPayHistory, type HistoryActions, type TenantPayMode } from "../v3/tenant/pay";
import { PayCopyButton, ReportDraftSweep, TenantReportForm, type DraftOwner, type ReportAction } from "../v3/tenant/pay-client";
import { SheetV4 } from "./sheet";
import { BillFacts, BillLead, oneBill } from "./tenant-bill";

type Ready = Extract<TenantPayView, { state: "ready" }>;
type Account = Extract<TenantPayAccount, { kind: "account" }>;

/**
 * Drawn in 4.0: one bill with an account to pay to, the report form, and the wait. Changing or withdrawing a report,
 * a refused report, several unpaid months and a missing account stay in 3.0 until Ron has seen them.
 */
export function tenantPayFitsV4(view: TenantPayView, mode: TenantPayMode): view is Ready & { account: Account } {
  return view.state === "ready" && oneBill(view.pay.headline, view.detail) && view.account?.kind === "account" && !view.redo
    && !mode.edit && !mode.withdraw && !(mode.errorKey && !view.pay.canReport);
}

function AccountV4({ account, locale, brand }: { account: Account; locale: Locale; brand: string }) {
  const copy = brandV3TenantPayCopy(locale), labels = payeeStrings(locale);
  const bank = account.bank && account.bankCode ? copy.bankWithCode.replace("{bank}", account.bank).replace("{code}", account.bankCode) : account.bank ?? account.bankCode;
  const line = (label: string, value: string | null): ReactNode => value ? <div><dt>{label}</dt><dd>{value}</dd></div> : null;
  return <section data-testid="tenant-pay-account" data-kind="account">
    <h2 className="b4-h2">{copy.accountTitle}</h2>
    <dl className="b4-facts">
      {line(copy.holder, account.holder)}
      {line(copy.bank, bank)}
      <div><dt>{copy.number}</dt><dd className="b4-pay-number"><span className="num" data-testid="tenant-pay-number">{account.number}</span> <PayCopyButton value={account.number} label={copy.copy} /></dd></div>
      {line(labels.swift, account.swift)}
      {line(labels.routing, account.routing)}
    </dl>
    <p className="b4-m b4-t">{copy.direct.replace("{payee}", account.payee === "owner" ? copy.payeeOwner : copy.payeeCompany).replace("{brand}", brand)}</p>
  </section>;
}

/** Brand 4.0 租客繳款 (first-wave.md): the amount, where to pay, 「回報已繳」, then the wait. The form itself is the 3.0 one. */
export function TenantPayV4({ view, locale, company, brand, owner, mode, action, screenshots, anchorMonth, endedLine }: {
  /** TEN-64-AC4 */ endedLine?: ReactNode;
  view: Ready & { account: Account }; locale: Locale; company: string; brand: string; owner: DraftOwner; mode: TenantPayMode; action: ReportAction; screenshots: boolean; anchorMonth?: string;
}) {
  const copy = brandV3TenantPayCopy(locale), home = brandV3TenantHomeCopy(locale), t = makeT(locale);
  const page = view.home ?? "/t/pay";
  const { pay, detail, account, currency } = view, money = (minor: number) => moneyLabel(minor, currency, locale);
  if (!oneBill(pay.headline, detail)) return null;
  const party = account.payee === "owner" ? copy.payeeOwner : company, single = singleOwnPending(view);
  const reporting = pay.canReport && (mode.report || Boolean(mode.errorKey));
  const actions: HistoryActions = { enabled: view.editEnabled === true, company, home: view.home, pending: new Set((view.ownPending ?? []).filter(r => r.id !== single?.id).map(r => r.id)) };
  const message = mode.errorKey === "errors.amountOverUnreported" ? copy.overLimit : mode.errorKey ? errorText(t, mode.errorKey) : "";
  const messages: Record<ReportProblem, string> = { amountPositive: copy.amountPositive, overLimit: copy.overLimit, required: errorText(t, "errors.required"), last5: errorText(t, "errors.last5") };
  return <div className="b4"><div className="b4-region"><section className="b4-tenant" data-testid="tenant-pay-v4" data-headline={pay.headline.kind}>
    <BillLead headline={pay.headline} detail={detail} currency={currency} locale={locale} company={party} />
    {pay.waiting && pay.headline.kind !== "reported" ? <p data-testid="tenant-pay-wait">{(pay.waiting.restMinor > 0 ? copy.waitingRest : copy.waiting).replace("{pending}", money(pay.waiting.pendingMinor)).replace("{company}", party).replace("{rest}", money(pay.waiting.restMinor))}</p> : null}
    {single ? <p className="b4-row" data-testid="tenant-report-actions" data-report-id={single.id}>
      <Link className="b4-lk" href={`${page}?edit=${encodeURIComponent(single.id)}`} data-testid="tenant-report-edit">{copy.edit}</Link>
      <Link className="b4-lk" href={`${page}?withdraw=${encodeURIComponent(single.id)}`} data-testid="tenant-report-withdraw">{copy.withdraw}</Link>
    </p> : null}
    {view.noticeMonth ? <p className="b4-note" data-testid="m176-tenant-notice">{tenantNotice(view.noticeMonth)}</p> : null}
    {!detail && pay.headline.kind === "overdue" && pay.owedMinor !== null ? <dl className="b4-facts"><div><dt>{copy.amount}</dt><dd className="num b4-st" data-testid="tenant-pay-amount">{money(pay.owedMinor)}</dd></div></dl> : null}
    <AccountV4 account={account} locale={locale} brand={brand} />
    {pay.canReport ? <Link className="b4-btn pri wide" href={`${page}?report=1`} data-testid="tenant-pay-report">{copy.report}</Link> : null}
    {detail ? <details><summary className="b4-lk">{home.details}</summary><BillFacts detail={detail} currency={currency} locale={locale} /></details> : null}
    {endedLine}
    <div className="v3-tenant-pay b4-keep"><TenantPayHistory lines={view.history} today={view.today} locale={locale} older={view.olderMonths} ownOnly={view.ownOnly} actions={actions} anchorMonth={anchorMonth} /></div>
    {reporting ? null : <ReportDraftSweep />}
  </section>
  {reporting ? <SheetV4 title={copy.formTitle} close={t("i_close")} back={page}><div className="v3-tenant-pay b4-keep">
    <TenantReportForm key={mode.renderId} home={view.home} screenshot={screenshots ? { company } : undefined} action={action} owner={owner} currency={currency} restMinor={pay.restMinor}
      defaults={{ amount: groupedMajor(pay.restMinor, currency), paidOn: view.today, last5: view.lastLast5 ?? "", note: "" }}
      lastUsed={view.lastLast5 !== null} needsLast5={currency.trim().toUpperCase() === "TWD"}
      serverError={mode.errorKey ? { field: serverErrorField(mode.errorKey) as ReportField | null, message } : null} messages={messages}
      labels={{ amount: copy.amount, max: copy.max.replace("{amount}", money(pay.restMinor)), paidOn: copy.paidOn, last5: copy.last5,
        required: copy.required, lastUsed: copy.lastUsed, note: copy.note, notePlaceholder: copy.notePlaceholder, submit: copy.submit, saving: copy.saving,
        cancel: copy.cancel, retry: home.retry, errorItem: copy.errorItem }} />
  </div></SheetV4> : null}
  </div></div>;
}

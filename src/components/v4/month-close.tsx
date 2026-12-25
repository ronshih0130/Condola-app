import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate } from "@/i18n";
import { billingPreviewCopy } from "@/i18n/billing-preview";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { monthCloseView, monthLabel, reportStep, type CloseFacts, type CloseRow, type CloseStep } from "@/components/v3/m/month-close-view";
import { adjacentMoneyMonth } from "@/server/money-page";
import { unreadKey } from "@/server/owner-report-problem";
import { statementSignedMoney } from "@/server/statement-format";
import type { utilityReconciliation } from "@/server/utility-reconciliation";
import { MonthCloseEnd } from "./month-close-end";

const Arrow = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const BACK = "m15 5-7 7 7 7", NEXT = "m9 5 7 7-7 7";
const Step = ({ of }: { of: CloseStep }) => of.to === "page" ? <Link className="b4-btn" href={of.href}>{of.label}</Link> : <a className="b4-btn" href={of.href}>{of.label}</a>;

/** As drawn: what changes the reports comes before the reports. */
const ORDER: CloseRow["key"][] = ["reports", "bank", "expenses", "statements", "totals"];

type Props = CloseFacts & {
  utility: Awaited<ReturnType<typeof utilityReconciliation>>;
  /** What a refused close says. `raced`: a colleague closed this month first, so nothing is wrong here. */
  notice?: { text: string; raced: boolean };
  /** This visit follows a close, by this person or by a colleague. */
  justClosed: boolean;
  /** The money area is behind 「更多」 on this person's phone. */
  backToMore: boolean;
  action: (form: FormData) => Promise<void>;
};

/** 月結 (hub wave5 `c-*`). Its facts, sentences and links are 3.0's (month-close-view); here they are only placed: what is left to do, then what is done. */
export function MonthCloseV4({ utility, notice, justClosed, backToMore, action, ...facts }: Props) {
  const { locale, month, today, checks } = facts;
  const t = makeT(locale), copy = monthCloseCopy(locale), money = moneyPageCopy(locale), bill = billingPreviewCopy(locale), view = monthCloseView(facts);
  const name = (of: string) => translate(money, "month", { month: monthLabel(of, today, locale) });
  const before = month !== "0001-01" ? adjacentMoneyMonth(month, -1) : null, after = month < today ? adjacentMoneyMonth(month, 1) : null;
  const href = (of: string) => `/m/close?month=${of}`;
  const closed = checks.closedAt !== null, lead = closed ? view.closed.lead : view.reason ?? view.lead;
  const say = closed ? view.closed.hint : view.reason ? view.pending ? view.lead : null : view.hint;

  const row = ({ key, state, label, says, alert, step, problems, leftOver }: CloseRow): ReactNode => {
    // Every sentence of a row that can't be read asks to try again, so each has the button.
    const open = state !== "done" && state !== "off", retry = state === "unread" ? { label: copy.retry, href: href(month), to: "plain" } as CloseStep : null;
    // One warning alone needs no heading of its own: the row says it.
    if (state === "look" && problems.length === 1) {
      const [problem] = problems, line = reportStep(problem, month, today, locale);
      return <li key={key} data-check={key} data-state={state} data-report={problem.kind} data-by={problem.by}><div><b>{label}</b>{line.title ? <p className="b4-m">{line.title}</p> : null}
        <p className="b4-st warn">{line.sentence}</p></div>{line.step ? <Step of={line.step} /> : null}</li>;
    }
    return <React.Fragment key={key}>
      <li data-check={key} data-state={state}><div>{open ? <b>{label}</b> : label}
        {alert ? <p className="b4-st danger" role="alert">{alert}</p> : says.map((line, n) => <p key={n} className={line.bad ? "b4-st danger" : "b4-m"}>{line.text}</p>)}
        {leftOver ? <p className="b4-m" data-testid="close-left-over">{view.leftText}</p> : null}</div>
        {state === "off" ? <span className="b4-m" data-status="off">{copy.off}</span> : step ?? retry ? <Step of={(step ?? retry)!} /> : leftOver ? <Step of={view.leftStep} /> : null}</li>
      {alert ? null : problems.map(problem => {
        const line = reportStep(problem, month, today, locale);
        return <li key={`${problem.kind}:${unreadKey(problem)}`} className="b4-close-sub" data-report={problem.kind} data-by={problem.by}>
          <div>{line.title ? <b>{line.title}</b> : null}<p className={state === "look" ? "b4-st warn" : undefined}>{line.sentence}</p></div>{line.step ? <Step of={line.step} /> : null}</li>;
      })}
    </React.Fragment>;
  };
  const rows = ORDER.map(key => view.rows.find(item => item.key === key)!);
  const todo = rows.filter(item => item.state === "open" || item.state === "unread"), done = rows.filter(item => item.state === "done" || item.state === "off"), look = rows.filter(item => item.state === "look");

  const looks = look.length || view.unbooked ? <ul className="b4-list" data-testid="close-looks">{look.map(row)}
    {view.unbooked ? <li data-check="unbooked" data-testid="close-unbooked"><b>{view.unbooked.label}</b>{view.unbooked.step ? <Step of={view.unbooked.step} /> : null}</li> : null}</ul> : null;
  /** Under the lead when the month can be closed, otherwise after everything there is to do. */
  const end = closed ? null : <>{looks}<form className="b4-close-end" action={action} key={month}>
    <input type="hidden" name="month" value={month} data-testid="close-month" />
    <MonthCloseEnd ticks={view.enabled ? view.ticks : []} enabled={view.enabled} words={{ submit: view.submit, tickFirst: copy.tickFirst, title: view.confirmTitle, once: copy.confirmOnceV4, text: translate(copy, "confirmFixedV4", { month: monthLabel(month, today, locale) }),
      note: t("i_note"), optional: copy.optional, confirm: view.submit, cancel: copy.cancel, close: t("i_close") }} />
  </form></>;

  const amounts = (item: NonNullable<Props["utility"]>[number]) => item.reconciliation && ([[bill.storedBill, item.reconciliation.bill], [bill.tenant, item.reconciliation.tenant], [bill.owner, item.reconciliation.owner],
    [bill.publicPower, item.reconciliation.publicAmount], [bill.gap, item.reconciliation.gap], [bill.remainder, item.reconciliation.remainder], [bill.discrepancy, item.reconciliation.difference]] as const);
  const power = utility ? <details className="b4-fold b4-close-power" data-testid="utility-reconciliation" open={utility.some(item => !item.reconciliation || item.reconciliation.difference !== 0)}>
    <summary><span className="b4-h2">{bill.utility}</span><Arrow d={NEXT} /></summary>
    {utility.length ? utility.map(item => { const lines = amounts(item); return <section key={item.id}><p><b>{item.property}・{item.unit}</b><br /><span className="b4-m num">{item.start} – {item.end}</span></p>
      {lines ? <dl className="b4-facts">{lines.map(([label, value]) => <div key={label}><dt>{label}</dt><dd className={label === bill.discrepancy && value !== 0 ? "num b4-st danger" : "num"}>{statementSignedMoney(value, item.currency, locale)}</dd></div>)}</dl>
        : <p className="b4-st danger" role="alert">{bill.unknown}</p>}</section>; }) : <p>{bill.empty}</p>}
    <p className="b4-m b4-t">{bill.billCaveat}</p>
  </details> : null;

  return <div className="b4"><div className="b4-region"><div className="b4-close" data-testid="month-close-v4" data-closed-at={checks.closedAt ?? undefined}>
    {backToMore ? <Link className="b4-back b4-phone" href="/m/more"><Arrow d={BACK} />{brandV3NavigationCopy(locale).more}</Link> : null}
    <div className="b4-money-top">
      <nav className="b4-mth" aria-label={t("i_nav_close")}>{before ? <Link href={href(before)} aria-label={name(before)}><Arrow d={BACK} /></Link> : null}
        <b className="num">{name(month)}</b>{after ? <Link href={href(after)} aria-label={name(after)}><Arrow d={NEXT} /></Link> : null}</nav>
      {notice ? <div className={notice.raced ? "b4-note" : "b4-note danger"} role={notice.raced ? "status" : "alert"} data-testid="error-banner"><p>{notice.text}</p></div> : null}
      <header><h1 className="b4-h1">{lead}</h1>{say ? <p className="b4-m">{say}</p> : null}</header>
    </div>
    {!closed && view.earlier ? <Link className="b4-btn pri wide b4-close-go" href={view.earlier.href} data-testid="close-month-earlier">{view.earlier.label}</Link> : null}
    {closed && view.leftText ? <ul className="b4-list"><li><p data-testid="close-left-over">{view.leftText}</p><Step of={view.leftStep} /></li></ul> : null}
    {view.enabled ? end : null}
    {!closed && todo.length ? <section><h2 className="b4-h2">{money.yours}</h2><ul className="b4-list">{todo.map(row)}</ul></section> : null}
    {!closed && done.length ? <section><h2 className="b4-h2">{t("i_st_resolved")}</h2><ul className="b4-list b4-close-done">{done.map(row)}</ul></section> : null}
    {power}
    {view.enabled ? null : end}
    {closed && justClosed && after ? <section data-testid="close-next"><h2 className="b4-h2">{name(after)}</h2>
      {after === today ? <p className="b4-m">{translate(copy, "notEnded", { month: monthLabel(after, today, locale) })}</p> : null}
      <Link className="b4-btn wide b4-close-go" href={href(after)}>{translate(copy, "goEarlier", { month: monthLabel(after, today, locale) })}</Link></section> : null}
  </div></div></div>;
}

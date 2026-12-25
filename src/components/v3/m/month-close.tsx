import React from "react";
import Link from "@/components/link";
import { makeT, translate, type Locale } from "@/i18n";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { adjacentMoneyMonth } from "@/server/money-page";
import { unreadKey, type ReportProblem } from "@/server/owner-report-problem";
import { MonthCloseConfirm } from "./month-close-confirm";
import { monthCloseView, monthLabel, reportStep, type CloseFacts, type CloseRow, type CloseStep } from "./month-close-view";

export { monthLabel };

const Step = ({ of }: { of: CloseStep }) => of.to === "page" ? <Link className="btn" href={of.href}>{of.label}</Link> : <a className="btn" href={of.href}>{of.label}</a>;

/** MGT-182: one line per owner whose report holds up the month, or that somebody has to look at. */
function ReportLine({ problem, closing, today, locale }: { problem: ReportProblem; closing: string; today: string; locale: Locale }) {
  const { title, sentence, step } = reportStep(problem, closing, today, locale);
  return <div className="close-report" data-report={problem.kind} data-by={problem.by}>
    <p>{title && <strong>{title}</strong>} {sentence}</p>{step && <Step of={step} />}
  </div>;
}

export function MonthCloseChecklist({ action, ...facts }: CloseFacts & { action: (form: FormData) => Promise<void> }) {
  const { locale, month, today, checks } = facts;
  const t = makeT(locale), copy = monthCloseCopy(locale), money = moneyPageCopy(locale), view = monthCloseView(facts);
  const leftLine = view.leftText && <p data-testid="close-left-over">{view.leftText}</p>;
  if (checks.closedAt !== null) {
    return <section className="v3-close" data-closed-at={checks.closedAt}>
      <header><div><h1>{view.closed.lead}</h1><p>{view.closed.hint}</p>{leftLine}</div>{leftLine && <Step of={view.leftStep} />}</header>
    </section>;
  }
  const { waits, earlier } = view;
  const row = ({ key, state, label, says, alert, step, problems, leftOver }: CloseRow) => {
    const done = state === "done" || state === "off";
    return <li key={key} data-check={key} data-passed={state === "look" ? "look" : done}>
      <svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" {...(state === "look" ? { "aria-hidden": true } : { role: "img", "aria-label": done ? t("i_st_resolved") : money.yours })}>
        <circle cx="10" cy="10" r="8.5" />
        <path d={done ? "M6 10l3 3 5-6" : "M10 5.5v5M10 14v.2"} />
      </svg>
      <div>
        <strong>{label}</strong>
        {state === "off" ? null : alert ? <p role="alert">{alert}</p> : <>{says.map((line, n) => <p key={n}>{line.text}</p>)}
          {problems.map(problem => <ReportLine key={`${problem.kind}:${unreadKey(problem)}`} problem={problem} closing={month} today={today} locale={locale} />)}{leftOver && leftLine}</>}
      </div>
      {/* Design 12/21: a feature that is off keeps its row title and shows 未啟用 where the 「去…」 button sits. */}
      {state === "off" ? <span className="close-status" data-status="off">{copy.off}</span> : step && <Step of={step} />}
      {leftOver && <Step of={view.leftStep} />}
    </li>;
  };
  const [bank, statements, expenses, ...rest] = view.rows;
  return <form className="v3-close" action={action} key={month}>
    <input type="hidden" name="month" value={month} data-testid="close-month" />
    <header>
      <div><h1>{view.lead}</h1><p>{view.hint}</p>{earlier ? <p role="note" data-testid="close-month-earlier">{waits ? null : <>{view.reason}{" "}</>}
        <Link href={earlier.href}>{earlier.label}</Link></p>
        : view.notEnded && !waits ? <p role="note" data-testid="close-month-not-ended">{view.reason}</p> : null}</div>
      {view.ticks.map(tick => <label className="close-unread" key={tick.value}>
        <input type="checkbox" name={tick.name} value={tick.value} data-testid={tick.testId} />
        <span>{tick.text}</span>
      </label>)}
      <MonthCloseConfirm tickFirst={copy.tickFirst} label={view.submit} disabled={!view.enabled} title={view.confirmTitle}
        text={`${copy.confirmOnce}${locale === "en" ? " " : ""}${copy.confirmFixed}`} confirm={copy.confirmClose} cancel={copy.cancel} />
    </header>
    <ul className="card">
      {[bank, statements, expenses].map(row)}
      {view.unbooked && <li data-check="unbooked" data-passed="look" data-testid="close-unbooked">
        <svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="10" r="8.5" /><path d="M10 5.5v5M10 14v.2" />
        </svg>
        <div><strong>{view.unbooked.label}</strong></div>
        {view.unbooked.step && <Step of={view.unbooked.step} />}
      </li>}
      {rest.map(row)}
    </ul>
    <div className="close-note"><label htmlFor="close-note">{t("i_note")}<span>{copy.optional}</span></label><input id="close-note" name="note" /></div>
  </form>;
}

/** Brand 3.0 title row: the same 「‹ {月} ›」 switch as /m/payments (Design/CoS 12/21), replacing the native month input.
 * An arrow shows only when that month exists: next is offered up to the current month (a typed later ?month= still
 * opens and reads 尚未結束); the hidden side keeps its 44px place so the label never shifts. */
export function CloseMonthSwitch({ month, today, title, locale }: { month: string; today: string; title: string; locale: Locale }) {
  const prev = month !== "0001-01" ? adjacentMoneyMonth(month, -1) : null;
  const after = adjacentMoneyMonth(month, 1);
  const next = after <= today ? after : null;
  const href = (m: string) => `/m/close?month=${m}`;
  const gap = <span className="v3-close-month-gap" aria-hidden="true" />;
  return <div className="v3-close-title"><span>{title}</span>
    <nav className="v3-close-month" aria-label={month}>
      {prev ? <Link href={href(prev)} aria-label={prev}>‹</Link> : gap}
      <span>{translate(moneyPageCopy(locale), "month", { month: monthLabel(month, today, locale) })}</span>
      {next ? <Link href={href(next)} aria-label={next}>›</Link> : gap}
    </nav>
  </div>;
}

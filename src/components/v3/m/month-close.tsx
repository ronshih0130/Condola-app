import React from "react";
import Link from "@/components/link";
import { makeT, translate, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { closeStatus, reconciles, unexplained, type CloseChecks } from "@/server/b3-month-close";
import { adjacentMoneyMonth, moneyHref } from "@/server/money-page";
import { holdsClose, missingKey, toConfirm, unreadKey, type ReportProblem } from "@/server/owner-report-problem";
import { closeLeftText } from "@/server/report-left-over-close";
import type { MonthLeft } from "@/server/report-left-over-rules";
import { statementSignedMoney } from "@/server/statement-format";
import { MonthCloseConfirm } from "./month-close-confirm";

// The statement formatter rounds TWD to whole dollars. Show any fractional
// amount here so even a one-minor-unit mismatch is visible.
function amount(value: string, currency: string, locale: Locale) {
  const minor = BigInt(value);
  if (currency !== "TWD" || minor % BigInt(100) === BigInt(0)) return statementSignedMoney(minor, currency, locale);
  const abs = minor < 0 ? -minor : minor;
  return `${minor < 0 ? "−" : ""}NT$${(abs / BigInt(100)).toLocaleString(locale)}.${String(abs % BigInt(100)).padStart(2,"0")}`;
}

/** MGT-203-AC2: 「11」, or 「2025 年 1」 when the month is not in the year of `near`. English keeps YYYY-MM. */
export const monthLabel = (month: string, near: string, locale: Locale) => locale === "en" ? month
  : (month.slice(0, 4) === near.slice(0, 4) ? "" : `${month.slice(0, 4)} 年 `) + Number(month.slice(5));

/** MGT-182: one line per owner whose report holds up the month, or that somebody has to look at. The words are Design's (2026-12-23). */
function ReportLine({ problem, closing, today, locale }: { problem: ReportProblem; closing: string; today: string; locale: Locale }) {
  const copy = monthCloseCopy(locale), fee = ownerFeeCopy(locale), { kind, by, ownerId, owner, month } = problem;
  const words = { owner, month: monthLabel(month, today, locale) };
  const text = (key: keyof typeof copy) => translate(copy, key, words);
  const preview = `/m/statements/preview?owner=${ownerId}&month=${month}`;
  const [sentence, action] = ((): [string, React.ReactNode] => {
    if (kind === "unreadable" && by === "nobody") return [`${text("unread")}${problem.missing ? `${locale === "en" ? " " : ""}${translate(copy, "unreadThenMissing", { month: monthLabel(problem.missing, today, locale) })}` : ""}`,
      <a key="a" className="btn" href={`/m/close?month=${closing}`}>{copy.retry}</a>];
    if (kind === "mixed") return [copy.mixed, null];
    if (problem.why) return [problem.why === "off" ? copy.correctOff : copy.correctAmounts, <a key="a" className="btn" href="mailto:service@condola.app">{copy.contact}</a>];
    if (kind === "fee") {
      const refused = fee.refused.replace("{owner}", owner);
      return by === "me" ? [refused, <Link key="a" className="btn" href={`/m/owners/${ownerId}/billing?report=${month}#management-fee`}>{fee.link}</Link>]
        : [`${refused}${locale === "en" ? " " : ""}${fee.askAdmin}`, null];
    }
    if (by !== "me" || kind === "missing") return [text("askColleague"), null];
    if (kind === "earlier") return [text("earlierReport"), <Link key="a" className="btn" href={preview}>{text("goReport")}</Link>];
    return [kind === "unreadable" ? text("unreadCorrect") : copy[kind], <Link key="a" className="btn" href={`/m/statements/${problem.statementId}#correct`}>{copy.correct}</Link>];
  })();
  // The sentences about an unreadable report and the fee name the owner themselves.
  const named = kind === "fee" || (kind === "unreadable" && by !== "colleague");
  return <div className="close-report" data-report={kind} data-by={by}>
    <p>{!named && <strong>{owner} · {translate(moneyPageCopy(locale), "month", { month: words.month })}</strong>} {sentence}</p>{action}
  </div>;
}

type Props = {
  locale: Locale;
  month: string;
  /** The current month (YYYY-MM): a month of another year is named with its year. */
  today: string;
  checks: CloseChecks;
  /** MGT-228-AC10: what the month's reports couldn't deduct, for staff who may read owner reports. */
  left?: MonthLeft | "unreadable";
  action: (form: FormData) => Promise<void>;
};

export function MonthCloseChecklist({ locale, month, today, checks, left = [], action }: Props) {
  const t = makeT(locale), copy = monthCloseCopy(locale), money = moneyPageCopy(locale);
  const period = monthLabel(month, today, locale);
  const text = (key: keyof typeof copy, n = 0) => translate(copy, key, { month: period, n });
  const leftText = closeLeftText(left, locale);
  const leftLine = leftText && <p data-testid="close-left-over">{leftText}</p>, leftLink = <Link className="btn" href={`/m/statements?month=${month}`}>{leftOverCopy(locale).view}</Link>;
  if (checks.closedAt !== null) {
    return <section className="v3-close" data-closed-at={checks.closedAt}>
      <header><div><h1>{text("closed")}</h1><p>{text("closedHint")}</p>{leftLine}</div>{leftLine && leftLink}</header>
    </section>;
  }
  const { passed, pending, enabled } = closeStatus(checks);
  const problems = checks.reportProblems ?? [];
  // CoS 2026-12-23: what nobody in the company can put right only warns.
  const warnings = problems.filter(problem => !holdsClose(problem));
  // MGT-218-AC4: it only warns too, since the cost can have been entered elsewhere.
  const unbooked = checks.unbooked?.count ? checks.unbooked : null, looks = warnings.length + (unbooked ? 1 : 0);
  const { unread, missing } = toConfirm(problems);
  /** A box that is never ticked in advance. It names the owners, and carries exactly the reports it is about. */
  function tick(name: string, about: ReportProblem[], key: (problem: ReportProblem) => string, one: "confirmUnread" | "confirmMissing", all: "confirmUnreadAll" | "confirmMissingAll") {
    if (!about.length) return null;
    const owners = [...new Map(about.map(problem => [problem.ownerId, problem.owner])).values()], value = about.map(key).join();
    return <label className="close-unread" key={value}>
      <input type="checkbox" name={name} value={value} data-testid={name === "unreadReports" ? "close-unread" : "close-missing"} />
      <span>{translate(copy, owners.length === 1 ? one : all, { owner: owners[0], n: owners.length, month: monthLabel(month, today, locale) })}</span>
    </label>;
  }
  // Another year is named: 「請先完成 2025 年 3 月月結。」 Another year is one other than this page's month or the current one.
  const earlier = checks.earlier ? { month: monthLabel(checks.earlier, checks.earlier.slice(0, 4) === month.slice(0, 4) ? today : month, locale) } : null;
  // MGT-203-AC4: a month that hasn't ended is never done, so its lead gives the reason instead; nothing is said twice.
  // MGT-182: what is only a warning is counted in the lead, so 「所有項目皆已處理完」 never stands above one.
  const waits = pending === 0 && (checks.notEnded || (looks > 0 && earlier !== null));
  const lead = !waits ? pending === 0 ? looks ? text("leadWarnings", looks) : text("leadDone") : text("lead", pending) : earlier ? translate(copy, "earlier", earlier) : text("notEnded");
  const unavailable = brandV3OwnerStateCopy(locale).error;
  // MGT-228-AC10: it stands under 「屋主報表都已完成」 only, so never while a report is missing or has to be corrected.
  const leftOver = checks.statements === 0 && passed.statements && !problems.length && leftLine;
  function row(key: keyof typeof passed, label: string, link: string | null, href: string | null, detail?: React.ReactNode, more?: React.ReactNode) {
    const value = checks[key];
    const missing = value === null || value === "retry";
    const look = key === "statements" && passed[key] && warnings.length > 0;
    return <li data-check={key} data-passed={look ? "look" : passed[key]}>
      <svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" {...(look ? { "aria-hidden": true } : { role: "img", "aria-label": passed[key] ? t("i_st_resolved") : money.yours })}>
        <circle cx="10" cy="10" r="8.5" />
        <path d={passed[key] && !look ? "M6 10l3 3 5-6" : "M10 5.5v5M10 14v.2"} />
      </svg>
      <div>
        <strong>{label}</strong>
        {value === "off" ? null : missing ?
          <p role="alert">{value === "retry" ? copy.readFailed : unavailable}</p> : detail}
      </div>
      {/* Design 12/21: a feature that is off keeps its row title and shows 未啟用 where the 「去…」 button sits. */}
      {value === "off" ? <span className="close-status" data-status="off">{copy.off}</span> :
        href && !missing && !passed[key] && <Link className="btn" href={href.includes("?") ? href : `${href}?month=${month}`}>{link}</Link>}
      {more}
    </li>;
  }
  return <form className="v3-close" action={action} key={month}>
    <input type="hidden" name="month" value={month} data-testid="close-month" />
    <header>
      <div><h1>{lead}</h1><p>{pending > 0 ? `${copy.hintFirst}${locale === "en" ? " " : ""}` : null}{text("hint")}</p>{earlier ? <p role="note" data-testid="close-month-earlier">{waits ? null : <>{translate(copy, "earlier", earlier)}{" "}</>}
        <Link href={`/m/close?month=${checks.earlier}`}>{translate(copy, "goEarlier", earlier)}</Link></p>
        : checks.notEnded && !waits ? <p role="note" data-testid="close-month-not-ended">{text("notEnded")}</p> : null}</div>
      {tick("unreadReports", unread, unreadKey, "confirmUnread", "confirmUnreadAll")}
      {tick("missingReports", missing, missingKey, "confirmMissing", "confirmMissingAll")}
      <MonthCloseConfirm tickFirst={copy.tickFirst} label={text("submit")} disabled={!enabled} title={translate(copy, "confirmTitle", { year: month.slice(0, 4),
        month: locale === "en" ? new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" }) : Number(month.slice(5)) })}
        text={copy.confirmText} confirm={copy.confirmClose} cancel={copy.cancel} />
    </header>
    <ul className="card">
      {row("bank", checks.bank === 0 ? copy.bankDone : typeof checks.bank === "number" ? text("bank", checks.bank) : money.bank, copy.review, "/m/bank",
        !passed.bank && <p>{copy.bankNote}</p>)}
      {row("statements", typeof checks.statements !== "number" || ((checks.changed || problems.length || checks.undelivered) && !checks.statements) ? copy.statementsTitle
        : checks.statements === 0 ? copy.statementsDone : text("statements", checks.statements),
        checks.changed ? copy.correct : copy.prepare, problems.some(problem => problem.kind === "missing") || (checks.reportProblems && !checks.statements && !checks.undelivered) ? null : "/m/statements",
        <>{checks.changed > 0 && <p>{text("changed")}</p>}{checks.undelivered ? <p>{text("undelivered", checks.undelivered)}</p> : null}
          {problems.map(problem => <ReportLine key={`${problem.kind}:${unreadKey(problem)}`} problem={problem} closing={month} today={today} locale={locale} />)}{leftOver}</>, leftOver && leftLink)}
      {row("expenses", checks.expenses === null ? t("i_nav_expenses") : checks.expenses === 0 ? copy.expensesDone : text("expenses", checks.expenses), copy.confirm, "/m/expenses",
        !passed.expenses && <p>{copy.expenseNote}</p>)}
      {unbooked && <li data-check="unbooked" data-passed="look" data-testid="close-unbooked">
        <svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="10" r="8.5" /><path d="M10 5.5v5M10 14v.2" />
        </svg>
        <div><strong>{unbooked.count === 1 ? copy.unbookedOne : text("unbooked", unbooked.count)}</strong></div>
        {unbooked.repairId && <Link className="btn" href={`/m/tickets/${unbooked.repairId}`}>{leftOverCopy(locale).view}</Link>}
      </li>}
      {row("reports", checks.reports === null ? copy.reportsTitle : checks.reports === 0 ? copy.reportsDone : text("reports", checks.reports), copy.reviewReports,
        moneyHref(checks.reportsMonth ?? month, "yours", undefined, month), !passed.reports && <p>{copy.reportsNote}</p>)}
      {row("totals", checks.totals === null ? money.due + " − " + money.confirmed : passed.totals ? copy.balanced : copy.unbalanced, copy.review, "/m/bank",
        checks.totals?.map(total => {
          const format = (value: string) => amount(value, total.currency, locale);
          if (reconciles(total)) return total.open === "0" ? null :
            <p key={total.currency}>{translate(copy, "explained", { amount: format(total.open) })}</p>;
          const gap = unexplained(total);
          // Design 12/21: 「尚未解釋的差額 NT$X」; a mismatch flagged only by an invoice issue keeps the full breakdown.
          return <p key={total.currency}>{gap !== BigInt(0) ? translate(copy, "unexplained", { amount: format(gap.toString()) }) :
            <>{total.currency} · {money.due} {format(total.billed)} − {money.confirmed} {format(total.confirmed)}{BigInt(total.deducted ?? 0) ? ` − ${money.settled} ${format(total.deducted!)}` : ""} · {t("i_open_balance")} {format(total.open)}</>}</p>;
        }))}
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

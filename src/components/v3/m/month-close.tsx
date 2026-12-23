import React from "react";
import Link from "@/components/link";
import { makeT, translate, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { closeStatus, reconciles, type CloseChecks } from "@/server/b3-month-close";
import { adjacentMoneyMonth, moneyHref } from "@/server/money-page";
import { statementSignedMoney } from "@/server/statement-format";

// The statement formatter rounds TWD to whole dollars. Show any fractional
// amount here so even a one-minor-unit mismatch is visible.
function amount(value: string, currency: string, locale: Locale) {
  const minor = BigInt(value);
  if (currency !== "TWD" || minor % BigInt(100) === BigInt(0)) return statementSignedMoney(minor, currency, locale);
  const abs = minor < 0 ? -minor : minor;
  return `${minor < 0 ? "−" : ""}NT$${(abs / BigInt(100)).toLocaleString(locale)}.${String(abs % BigInt(100)).padStart(2,"0")}`;
}

type Props = {
  locale: Locale;
  month: string;
  checks: CloseChecks;
  action: (form: FormData) => Promise<void>;
};

export function MonthCloseChecklist({ locale, month, checks, action }: Props) {
  const t = makeT(locale), copy = monthCloseCopy(locale), money = moneyPageCopy(locale);
  const period = locale === "en" ? month : Number(month.slice(5));
  const text = (key: keyof typeof copy, n = 0) => translate(copy, key, { month: period, n });
  if (checks.closedAt !== null) {
    return <section className="v3-close" data-closed-at={checks.closedAt}>
      <header><div><h1>{text("closed")}</h1><p>{text("closedHint")}</p></div></header>
    </section>;
  }
  const { passed, pending, enabled } = closeStatus(checks);
  const earlier = checks.earlier ? { month: locale === "en" ? checks.earlier
    // Another year is named: 「請先完成 2025 年 3 月月結。」
    : (checks.earlier.slice(0, 4) === month.slice(0, 4) ? "" : `${checks.earlier.slice(0, 4)} 年 `) + Number(checks.earlier.slice(5)) } : null;
  const unavailable = brandV3OwnerStateCopy(locale).error;
  function row(key: keyof typeof passed, label: string, link: string | null, href: string | null, detail?: React.ReactNode) {
    const value = checks[key];
    const missing = value === null || value === "retry";
    return <li data-check={key} data-passed={passed[key]}>
      <svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={passed[key] ? t("i_st_resolved") : money.yours}>
        <circle cx="10" cy="10" r="8.5" />
        <path d={passed[key] ? "M6 10l3 3 5-6" : "M10 5.5v5M10 14v.2"} />
      </svg>
      <div>
        <strong>{label}</strong>
        {value === "off" ? null : missing ?
          <p role="alert">{value === "retry" ? copy.readFailed : unavailable}</p> : detail}
      </div>
      {/* Design 12/21: a feature that is off keeps its row title and shows 未啟用 where the 「去…」 button sits. */}
      {value === "off" ? <span className="close-status" data-status="off">{copy.off}</span> :
        href && !missing && !passed[key] && <Link className="btn" href={href.includes("?") ? href : `${href}?month=${month}`}>{link}</Link>}
    </li>;
  }
  return <form className="v3-close" action={action} key={month}>
    <input type="hidden" name="month" value={month} data-testid="close-month" />
    <header>
      <div><h1>{pending === 0 ? text("leadDone") : text("lead", pending)}</h1><p>{text("hint")}</p>{earlier ? <p role="note" data-testid="close-month-earlier">{translate(copy, "earlier", earlier)}{" "}
        <Link href={`/m/close?month=${checks.earlier}`}>{translate(copy, "goEarlier", earlier)}</Link></p>
        : checks.notEnded ? <p role="note" data-testid="close-month-not-ended">{text("notEnded")}</p> : null}</div>
      <button type="submit" data-testid="close-month-submit" className="btn pri" disabled={!enabled}>{text("submit")}</button>
    </header>
    <ul className="card">
      {row("bank", checks.bank === 0 ? copy.bankDone : typeof checks.bank === "number" ? text("bank", checks.bank) : money.bank, copy.review, "/m/bank",
        !passed.bank && <p>{copy.bankNote}</p>)}
      {row("statements", typeof checks.statements !== "number" || (checks.changed && !checks.statements) ? t("i_nav_stmt") : checks.statements === 0 ? copy.statementsDone : text("statements", checks.statements),
        checks.changed ? copy.correct : copy.prepare, "/m/statements", checks.changed > 0 && <p>{text("changed")}</p>)}
      {row("expenses", checks.expenses === null ? t("i_nav_expenses") : checks.expenses === 0 ? copy.expensesDone : text("expenses", checks.expenses), copy.confirm, "/m/expenses",
        !passed.expenses && <p>{copy.expenseNote}</p>)}
      {row("reports", checks.reports === null ? copy.reportsTitle : checks.reports === 0 ? copy.reportsDone : text("reports", checks.reports), copy.reviewReports,
        moneyHref(checks.reportsMonth ?? month, "yours", undefined, month), !passed.reports && <p>{copy.reportsNote}</p>)}
      {row("totals", checks.totals === null ? money.due + " − " + money.confirmed : passed.totals ? copy.balanced : copy.unbalanced, copy.review,
        // While bank_matching is off, /m/bank is the old import page: the month's bills instead.
        typeof checks.bank === "number" ? "/m/bank" : moneyHref(month, "all", undefined, month),
        checks.totals?.map(total => {
          const format = (value: string) => amount(value, total.currency, locale);
          // MGT-193-AC2: money owed back after an electricity correction is said apart from what is still unpaid.
          const credit = total.credit ? <p>{translate(copy, "credit", { amount: format(total.credit) })}</p> : null;
          const unpaid = (BigInt(total.open) + BigInt(total.credit ?? "0")).toString();
          if (reconciles(total)) return <React.Fragment key={total.currency}>
            {unpaid === "0" ? null : <p>{translate(copy, "explained", { amount: format(unpaid) })}</p>}{credit}</React.Fragment>;
          const gap = BigInt(total.billed) - BigInt(total.confirmed) - BigInt(total.open);
          // Design 12/21: 「尚未解釋的差額 NT$X」; a mismatch flagged only by an invoice issue keeps the full breakdown.
          return <React.Fragment key={total.currency}><p>{gap !== BigInt(0) ? translate(copy, "unexplained", { amount: format(gap.toString()) }) :
            <>{total.currency} · {money.due} {format(total.billed)} − {money.confirmed} {format(total.confirmed)} · {t("i_open_balance")} {format(total.open)}</>}</p>{credit}</React.Fragment>;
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
      <span>{translate(moneyPageCopy(locale), "month", { month: locale === "en" ? month : Number(month.slice(5)) })}</span>
      {next ? <Link href={href(next)} aria-label={next}>›</Link> : gap}
    </nav>
  </div>;
}

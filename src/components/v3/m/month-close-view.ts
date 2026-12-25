import { translate, makeT, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { closeStatus, reconciles, unexplained, type CloseChecks } from "@/server/b3-month-close";
import { moneyHref } from "@/server/money-page";
import { holdsClose, missingKey, toConfirm, unreadKey, type ReportProblem } from "@/server/owner-report-problem";
import { closeLeftText } from "@/server/report-left-over-close";
import type { MonthLeft } from "@/server/report-left-over-rules";
import { statementSignedMoney } from "@/server/statement-format";

// What 月結 says and where each line leads, for both designs. Only the markup is theirs.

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

/** `page` opens inside the app; `plain` is a mail address, or this page read again. */
export type CloseStep = { label: string; href: string; to: "page" | "plain" };

/** MGT-182: one line per owner whose report holds up the month, or that somebody has to look at. The words are Design's (2026-12-23). */
export function reportStep(problem: ReportProblem, closing: string, today: string, locale: Locale): { title: string | null; sentence: string; step: CloseStep | null } {
  const copy = monthCloseCopy(locale), fee = ownerFeeCopy(locale), { kind, by, ownerId, owner, month } = problem;
  const words = { owner, month: monthLabel(month, today, locale) };
  const text = (key: keyof typeof copy) => translate(copy, key, words);
  const page = (label: string, href: string): CloseStep => ({ label, href, to: "page" }), plain = (label: string, href: string): CloseStep => ({ label, href, to: "plain" });
  const [sentence, step] = ((): [string, CloseStep | null] => {
    if (kind === "unreadable" && by === "nobody") return [`${text("unread")}${problem.missing ? `${locale === "en" ? " " : ""}${translate(copy, "unreadThenMissing", { month: monthLabel(problem.missing, today, locale) })}` : ""}`,
      plain(copy.retry, `/m/close?month=${closing}`)];
    if (kind === "mixed") return [copy.mixed, null];
    if (problem.why) return [problem.why === "off" ? copy.correctOff : copy.correctAmounts, plain(copy.contact, "mailto:service@condola.app")];
    if (kind === "fee") {
      const refused = fee.refused.replace("{owner}", owner);
      return by === "me" ? [refused, page(fee.link, `/m/owners/${ownerId}/billing?report=${month}#management-fee`)]
        : [`${refused}${locale === "en" ? " " : ""}${fee.askAdmin}`, null];
    }
    if (by !== "me" || kind === "missing") return [text("askColleague"), null];
    if (kind === "earlier") return [text("earlierReport"), page(text("goReport"), `/m/statements/preview?owner=${ownerId}&month=${month}`)];
    return [kind === "unreadable" ? text("unreadCorrect") : copy[kind], page(copy.correct, `/m/statements/${problem.statementId}#correct`)];
  })();
  // The sentences about an unreadable report and the fee name the owner themselves.
  const named = kind === "fee" || (kind === "unreadable" && by !== "colleague");
  return { title: named ? null : `${owner} · ${translate(moneyPageCopy(locale), "month", { month: words.month })}`, sentence, step };
}

type Key = keyof ReturnType<typeof closeStatus>["passed"];
/** `look` only warns. `unread`: it can't be read now, and `again` says whether trying again can help. */
export type CloseRow = { key: Key; state: "open" | "done" | "look" | "off" | "unread"; again: boolean; label: string; says: Say[]; alert: string | null; step: CloseStep | null; problems: ReportProblem[]; leftOver: boolean };
/** `bad`: an amount nobody can explain yet. */
type Say = { text: string; bad?: boolean };
export type CloseTick = { name: "unreadReports" | "missingReports"; testId: string; value: string; text: string };

export type CloseFacts = {
  locale: Locale;
  month: string;
  /** The current month (YYYY-MM): a month of another year is named with its year. */
  today: string;
  checks: CloseChecks;
  /** MGT-228-AC10: what the month's reports couldn't deduct, for staff who may read owner reports. */
  left?: MonthLeft | "unreadable";
};

export function monthCloseView({ locale, month, today, checks, left = [] }: CloseFacts) {
  const t = makeT(locale), copy = monthCloseCopy(locale), money = moneyPageCopy(locale);
  const period = monthLabel(month, today, locale);
  const text = (key: keyof typeof copy, n = 0) => translate(copy, key, { month: period, n });
  const { passed, pending, enabled } = closeStatus(checks);
  const problems = checks.reportProblems ?? [];
  // CoS 2026-12-23: what nobody in the company can put right only warns.
  const warnings = problems.filter(problem => !holdsClose(problem));
  // MGT-218-AC4: it only warns too, since the cost can have been entered elsewhere.
  const costs = checks.unbooked?.count ? checks.unbooked : null, looks = warnings.length + (costs ? 1 : 0);
  const { unread, missing } = toConfirm(problems);
  /** A box that is never ticked in advance. It names the owners, and carries exactly the reports it is about. */
  function tick(name: CloseTick["name"], about: ReportProblem[], key: (problem: ReportProblem) => string, one: "confirmUnread" | "confirmMissing", all: "confirmUnreadAll" | "confirmMissingAll"): CloseTick[] {
    if (!about.length) return [];
    const owners = [...new Map(about.map(problem => [problem.ownerId, problem.owner])).values()];
    return [{ name, value: about.map(key).join(), testId: name === "unreadReports" ? "close-unread" : "close-missing", text: translate(copy, owners.length === 1 ? one : all, { owner: owners[0], n: owners.length, month: period }) }];
  }
  // Another year is named: 「請先完成 2025 年 3 月月結。」 Another year is one other than this page's month or the current one.
  const before = checks.earlier ? { month: monthLabel(checks.earlier, checks.earlier.slice(0, 4) === month.slice(0, 4) ? today : month, locale) } : null;
  // MGT-203-AC4: a month that hasn't ended is never done, so its lead gives the reason instead; nothing is said twice.
  // MGT-182: what is only a warning is counted in the lead, so 「所有項目皆已處理完」 never stands above one.
  const waits = pending === 0 && (checks.notEnded || (looks > 0 && before !== null));
  const reason = before ? translate(copy, "earlier", before) : checks.notEnded ? text("notEnded") : null;
  const unavailable = brandV3OwnerStateCopy(locale).error, leftText = closeLeftText(left, locale);
  function row(key: Key, label: string, link: string, href: string | null, says: (Say | false | null)[], more: Partial<CloseRow> = {}): CloseRow {
    const value = checks[key], unreadable = value === null || value === "retry", look = key === "statements" && passed[key] && warnings.length > 0;
    const state = value === "off" ? "off" : unreadable ? "unread" : look ? "look" : passed[key] ? "done" : "open";
    return { key, state, label, again: value === "retry", alert: state !== "unread" ? null : value === "retry" ? copy.readFailed : unavailable, says: says.filter(line => !!line),
      step: state === "open" && href ? { label: link, href: href.includes("?") ? href : `${href}?month=${month}`, to: "page" } : null, problems: [], leftOver: false, ...more };
  }
  const rows = [
    row("bank", checks.bank === 0 ? copy.bankDone : typeof checks.bank === "number" ? text("bank", checks.bank) : money.bank, copy.review, "/m/bank", [!passed.bank && { text: copy.bankNote }]),
    row("statements", typeof checks.statements !== "number" || ((checks.changed || problems.length || checks.undelivered) && !checks.statements) ? copy.statementsTitle
      : checks.statements === 0 ? copy.statementsDone : text("statements", checks.statements),
      checks.changed ? copy.correct : copy.prepare, problems.some(problem => problem.kind === "missing") || (checks.reportProblems && !checks.statements && !checks.undelivered) ? null : "/m/statements",
      [checks.changed > 0 && { text: text("changed") }, !!checks.undelivered && { text: text("undelivered", checks.undelivered) }],
      // MGT-228-AC10: it stands under 「屋主報表都已完成」 only, so never while a report is missing or has to be corrected.
      { problems, leftOver: checks.statements === 0 && passed.statements && !problems.length && leftText !== null }),
    row("expenses", checks.expenses === null ? t("i_nav_expenses") : checks.expenses === 0 ? copy.expensesDone : text("expenses", checks.expenses), copy.confirm, "/m/expenses", [!passed.expenses && { text: copy.expenseNote }]),
    row("reports", checks.reports === null ? copy.reportsTitle : checks.reports === 0 ? copy.reportsDone : text("reports", checks.reports), copy.reviewReports,
      moneyHref(checks.reportsMonth ?? month, "yours", undefined, month), [!passed.reports && { text: copy.reportsNote }]),
    row("totals", checks.totals === null ? money.due + " − " + money.confirmed : passed.totals ? copy.balanced : copy.unbalanced, copy.review, "/m/bank",
      (checks.totals ?? []).map(total => {
        const format = (value: string) => amount(value, total.currency, locale);
        if (reconciles(total)) return total.open === "0" ? null : { text: translate(copy, "explained", { amount: format(total.open) }) };
        const gap = unexplained(total);
        // Design 12/21: 「尚未解釋的差額 NT$X」; a mismatch flagged only by an invoice issue keeps the full breakdown.
        return { bad: true, text: gap !== BigInt(0) ? translate(copy, "unexplained", { amount: format(gap.toString()) })
          : `${total.currency} · ${money.due} ${format(total.billed)} − ${money.confirmed} ${format(total.confirmed)}${BigInt(total.deducted ?? 0) ? ` − ${money.settled} ${format(total.deducted!)}` : ""} · ${t("i_open_balance")} ${format(total.open)}` };
      })),
  ];
  return {
    pending, enabled, waits, reason, rows, leftText,
    closed: { lead: text("closed"), hint: text("closedHint") },
    lead: !waits ? pending === 0 ? looks ? text("leadWarnings", looks) : text("leadDone") : text("lead", pending) : reason!,
    hint: `${pending > 0 ? `${copy.hintFirst}${locale === "en" ? " " : ""}` : ""}${text("hint")}`,
    earlier: before && { href: `/m/close?month=${checks.earlier}`, label: translate(copy, "goEarlier", before) },
    notEnded: Boolean(checks.notEnded),
    leftStep: { label: leftOverCopy(locale).view, href: `/m/statements?month=${month}`, to: "page" } as CloseStep,
    unbooked: costs && { label: costs.count === 1 ? copy.unbookedOne : text("unbooked", costs.count), step: costs.repairId ? { label: leftOverCopy(locale).view, href: `/m/tickets/${costs.repairId}`, to: "page" } as CloseStep : null },
    ticks: [...tick("unreadReports", unread, unreadKey, "confirmUnread", "confirmUnreadAll"), ...tick("missingReports", missing, missingKey, "confirmMissing", "confirmMissingAll")],
    submit: text("submit"),
    confirmTitle: translate(copy, "confirmTitle", { year: month.slice(0, 4),
      month: locale === "en" ? new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" }) : Number(month.slice(5)) }),
  };
}

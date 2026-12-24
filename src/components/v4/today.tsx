import Link from "@/components/link";
import { makeT, translate } from "@/i18n";
import { brandV3SnoozeCopy, brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { brandV4TodayCopy, todayDate } from "@/i18n/lanes/brand-v4-today";
import { hasMonthlyFigure, monthlyBillTotals, type TodayMonthly, type TodaySource, type TodayTurns } from "@/lib/b3-today";
import { moneyLabel } from "@/server/format";
import type { SetupProgress } from "@/server/onboarding-progress";
import type { Session } from "@/server/types";
import { MissingBills, NoBills, setupOnlyRemaining, snoozedRows, waitLabel } from "../v3/m/today/today";
import { SignupNotice } from "../v3/m/today/signup-notice";
import { SnoozedList, SnoozeProvider } from "../v3/m/today/snooze";
import { TodayGroupV4 } from "./today-group";
import { todayGroups } from "./today-rules";

const SOURCE = { payments: "sourcePayments", rentals: "sourceRentals", overdue: "sourceOverdue", repairs: "sourceRepairs", bank: "sourceBank", monthClose: "sourceMonthClose", reply: "sourceReply", inviteFailures: "sourceInvites", reminders: "sourceReminders" } as const;

/** Setting up a company (no rooms yet, or steps left), and a 今天 that is off or can't be read, are not drawn: they stay in 3.0.
 * `unread`: the set-up card or a lease list could not be read. With other rows the page says so in its place (MGT-193-AC1). */
export function todayFitsV4(session: Session, turns: TodayTurns, setup: SetupProgress | undefined, unread: boolean): boolean {
  const lead = session.role === "admin" || session.role === "manager";
  const settingUp = !!setup && lead && (!setup.hasUnits || (setup.checklistOn && !!setup.checklist && !setup.checklist.completedAt));
  if (settingUp || setupOnlyRemaining(setup, session.role) !== null) return false;
  const view = todayGroups(turns, { session, year: "", wait: () => "" });
  return view.state === "ready" && (!unread || view.groups.length > 0 || view.othersCount > 0 || view.collapsed.length > 0);
}

function Retry({ source, text, label }: { source: TodaySource | "monthly" | "setup"; text: string; label: string }) {
  return <form className="b4-today-miss" action="/m" method="get" data-missing-source={source}><p id={`b4-miss-${source}`}>{text}</p>
    <button className="b4-btn" type="submit" aria-describedby={`b4-miss-${source}`}>{label}</button></form>;
}

/** Brand 4.0 今天 (wave1 today-a): four groups with what the 3.0 page already read, then who we are waiting for, then the month. */
export function TodayV4({ session, turns, monthly, query, monthlyFailed = false, unread = false, now = new Date() }: {
  session: Session; turns: TodayTurns; monthly?: TodayMonthly; query: { dupFirm?: string; code?: string };
  /** The month's figure could not be read (MGT-193-AC1). */ monthlyFailed?: boolean; /** As in todayFitsV4: no total is known. */ unread?: boolean;
  now?: Date;
}) {
  const { locale } = session, copy = brandV4TodayCopy(locale), old = brandV3TodayCopy(locale), snooze = brandV3SnoozeCopy(locale), t = makeT(locale);
  const year = todayYear(now), view = todayGroups(turns, { session, year, wait: since => waitLabel(old, since, now) });
  if (view.state !== "ready") return null;
  const partial = view.missing.length > 0 || unread, name = session.name.trim(), snoozeOn = turns.snoozes?.state === "ready" || turns.snoozes?.state === "unavailable";
  const hello = name ? translate(old, "greetingOnly", { name }) : old.title;
  const headline = partial || (!view.mineCount && view.collapsed.length) ? hello : view.mineCount ? translate(copy, "headline", { count: view.mineCount }) : old.waitingHeadline;
  const noBills = monthly?.noBills ? { month: monthly.month, preview: monthly.noBills.preview } : null;
  const { groups } = view, first = groups.find(group => group.rows.length)?.key, collapsed = snoozedRows(view.collapsed, view.today, locale);
  const whole = (lists: { href: string; name: string; count: number }[]) => lists.map(entry => <Link key={entry.href + entry.name} className="b4-lk b4-more" href={entry.href}>{lists.length > 1 ? `${entry.name}${old.separatorDot}` : null}{translate(old, "more", { count: entry.count })}</Link>);
  return <div className="b4"><div className="b4-region"><div className="b4-today" data-testid="today-v4">
    <SignupNotice query={query} locale={locale} />
    <header><p className="b4-m b4-today-date">{todayDate(now, locale)}</p><h1 className="b4-h1" data-testid="today-headline">{headline}</h1>
      {session.environment === "sandbox" ? <p className="b4-m" data-testid="today-supporting">{old.sandbox}</p> : null}</header>
    {groups.map(group => <TodayGroupV4 key={group.key} id={group.key} title={copy[group.key]} rows={group.rows} first={group.key === first} close={t("i_close")} snooze={snoozeOn ? snooze : null}
      more={translate(copy, "more", { count: group.rows.length - 3 })}>
      {whole(group.all)}
      {group.missing.map(source => <Retry key={source} source={source} text={translate(old, "sourceFailed", { item: old[SOURCE[source]] })} label={old.retry} />)}
    </TodayGroupV4>)}
    {unread ? <Retry source="setup" text={old.setupFailed} label={old.retry} /> : null}
    {view.othersCount ? <details className="b4-fold" data-testid="b4-today-others"><summary>{copy.waiting}{partial ? null : <> <span className="b4-m num">{translate(copy, "items", { count: view.othersCount })}</span></>}</summary>
      <ul className="b4-list">{view.others.map(line => <li key={line.key} data-turn-kind={line.kind}><Link className="b4-today-row" href={line.href}><b>{line.title}</b>{line.detail ? <><br /><span className="b4-m">{line.detail}</span></> : null}</Link><span className="b4-m">{line.wait}</span></li>)}</ul>{whole(view.othersAll)}</details> : null}
    {hasMonthlyFigure(monthly) ? <>{monthlyBillTotals(monthly.rows, monthly.defaultCurrency).map(([currency, sum]) => <Link key={currency} className="b4-month" href="/m/rent" data-testid="confirmed-bills" data-currency={currency}>
        <span>{translate(copy, "confirmed", { month: monthly.month })} {sum.received === BigInt(0) ? old.noConfirmed : <b className="num">{moneyLabel(sum.received.toString(), currency, locale)}</b>}</span>
        <span className="b4-m num">{translate(copy, "due", { amount: moneyLabel(sum.due.toString(), currency, locale) })}</span></Link>)}
        <MissingBills month={monthly.month} notice={monthly.noBills?.counts && monthly.noBills} locale={locale} link="b4-lk" /></>
      : noBills ? <div className="b4-keep"><NoBills month={noBills.month} preview={noBills.preview} locale={locale} /></div>
      : monthlyFailed ? <Retry source="monthly" text={translate(old, "sourceFailed", { item: t("i_invoice") })} label={old.retry} /> : null}
    {snoozeOn && !(partial && !collapsed.length) ? <div className="b4-keep"><SnoozeProvider><SnoozedList rows={collapsed} count={translate(snooze, "collapsed", { count: collapsed.length })} copy={snooze} failed={turns.snoozes?.state === "unavailable"} /></SnoozeProvider></div> : null}
  </div></div></div>;
}

function todayYear(now: Date): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", year: "numeric" }).format(now);
}

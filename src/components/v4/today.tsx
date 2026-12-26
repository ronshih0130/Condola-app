import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate } from "@/i18n";
import { brandV3SnoozeCopy, brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { brandV4TodayCopy, todayDate } from "@/i18n/lanes/brand-v4-today";
import { hasMonthlyFigure, monthlyBillTotals, todayOverview, type TodayMonthly, type TodaySource, type TodayTurns } from "@/lib/b3-today";
import { moneyLabel } from "@/server/format";
import type { SetupProgress } from "@/server/onboarding-progress";
import type { Session } from "@/server/types";
import { MissingBills, NoBills, setupOnlyRemaining, snoozedRows, waitLabel, workDuringSetup } from "../v3/m/today/today";
import { SignupNotice } from "../v3/m/today/signup-notice";
import { SnoozedList, SnoozeProvider } from "../v3/m/today/snooze";
import { TodayGroupV4 } from "./today-group";
import { todayGroups, type TodayLine } from "./today-rules";
import { FoldMark, SetupDoneV4, setupNext, setupStage, SetupV4 } from "./today-setup";

const SOURCE = { payments: "sourcePayments", rentals: "sourceRentals", overdue: "sourceOverdue", repairs: "sourceRepairs", bank: "sourceBank", monthClose: "sourceMonthClose", reply: "sourceReply", inviteFailures: "sourceInvites", reminders: "sourceReminders" } as const;

/** As 3.0 decides it: only the steps are on the page, with what waits for a signature. The number of steps still left, or null. */
function setupAlone(turns: TodayTurns, setup: SetupProgress | undefined, role: Session["role"]): number | null {
  return setupStage(setup, role) === "running" && !workDuringSetup(todayOverview(turns), turns) ? setupOnlyRemaining(setup, role) : null;
}

/** Not drawn here: a company without the list of steps and without a unit, and a 今天 with nothing this person may see. They stay in 3.0. */
export function todayFitsV4(session: Session, turns: TodayTurns, setup: SetupProgress | undefined): boolean {
  if (setupStage(setup, session.role) === "old") return false;
  return setupAlone(turns, setup, session.role) !== null || todayOverview(turns).state !== "off";
}

function Retry({ source, text, label }: { source: TodaySource | "monthly" | "setup"; text: string; label: string }) {
  return <form className="b4-today-miss" action="/m" method="get" data-missing-source={source}><p id={`b4-miss-${source}`}>{text}</p>
    <button className="b4-btn" type="submit" aria-describedby={`b4-miss-${source}`}>{label}</button></form>;
}

/** Brand 4.0 今天 (wave1 today-a): four groups with what the 3.0 page already read, then who we are waiting for, then the month. */
export function TodayV4({ session, turns, monthly, setup, query, monthlyFailed = false, unread = false, now = new Date() }: {
  session: Session; turns: TodayTurns; monthly?: TodayMonthly; setup?: SetupProgress; query: { dupFirm?: string; code?: string };
  /** The month's figure could not be read (MGT-193-AC1). */ monthlyFailed?: boolean; /** The set-up steps or a lease list could not be read (MGT-193-AC1): no total is known. */ unread?: boolean;
  now?: Date;
}) {
  const { locale } = session, copy = brandV4TodayCopy(locale), old = brandV3TodayCopy(locale), snooze = brandV3SnoozeCopy(locale), t = makeT(locale);
  const year = todayYear(now), view = todayGroups(turns, { session, year, wait: since => waitLabel(old, since, now) });
  const name = session.name.trim(), hello = name ? translate(old, "greetingOnly", { name }) : old.title, stage = setupStage(setup, session.role), left = setupAlone(turns, setup, session.role);
  const rows = view.state === "ready" && (view.mineCount > 0 || view.othersCount > 0 || view.collapsed.length > 0);
  const page = (headline: string, body: ReactNode, line: ReactNode = null) => <div className="b4"><div className="b4-region"><div className="b4-today" data-testid="today-v4">
    <SignupNotice query={query} locale={locale} />
    <header><p className="b4-m b4-today-date">{todayDate(now, locale)}</p><h1 className="b4-h1" data-testid="today-headline">{headline}</h1>{line}</header>
    {body}</div></div></div>;
  const whole = (lists: { href: string; name: string; count: number }[]) => lists.map(entry => <Link key={entry.href + entry.name} className="b4-lk b4-more" href={entry.href}>{lists.length > 1 ? `${entry.name}${old.separatorDot}` : null}{translate(old, "more", { count: entry.count })}</Link>);
  const waiting = (list: TodayLine[]) => <ul className="b4-list">{list.map(line => <li key={line.key} data-turn-kind={line.kind}><Link className="b4-today-row" href={line.href}><b>{line.title}</b>{line.detail ? <><br /><span className="b4-m">{line.detail}</span></> : null}</Link><span className="b4-m">{line.wait}</span></li>)}</ul>;
  const missed = unread ? <Retry source="setup" text={old.setupFailed} label={old.retry} /> : null;

  // Nothing but the steps, and above them a lease that waits for a signature: the first one is usually signed during set-up (MGT-210).
  if (setup && left !== null) return page(name ? translate(old, "setupHeadline", { name, k: left }) : translate(old, "setupHeadlineNoName", { k: left }), <>
    {view.state === "ready" ? <>{view.groups.map(group => <TodayGroupV4 key={group.key} id={group.key} title={copy[group.key]} rows={group.rows} first={false} close={t("i_close")} snooze={null} more={translate(copy, "more", { count: group.rows.length - 3 })}>{null}</TodayGroupV4>)}
      {view.others.length ? <section data-testid="b4-today-others"><h2 className="b4-h2">{copy.waiting}</h2>{waiting(view.others)}</section> : null}</> : null}
    {missed}
    <SetupV4 setup={setup} locale={locale} strip={false} /></>);

  const strip = setup && stage === "running" ? <SetupV4 setup={setup} locale={locale} strip /> : null;
  const noBills = monthly?.noBills ? { month: monthly.month, preview: monthly.noBills.preview } : null;
  const month = hasMonthlyFigure(monthly) ? <>{monthlyBillTotals(monthly.rows, monthly.defaultCurrency).map(([currency, sum]) => <Link key={currency} className="b4-month" href="/m/rent" data-testid="confirmed-bills" data-currency={currency}>
        <span>{translate(copy, "confirmed", { month: monthly.month })} {sum.received === BigInt(0) ? old.noConfirmed : <b className="num">{moneyLabel(sum.received.toString(), currency, locale)}</b>}</span>
        <span className="b4-m num">{translate(copy, "due", { amount: moneyLabel(sum.due.toString(), currency, locale) })}</span></Link>)}
        <MissingBills month={monthly.month} notice={monthly.noBills?.counts && monthly.noBills} locale={locale} link="b4-lk" /></>
      : noBills ? <div className="b4-keep"><NoBills month={noBills.month} preview={noBills.preview} locale={locale} /></div>
      : monthlyFailed ? <Retry source="monthly" text={translate(old, "sourceFailed", { item: t("i_invoice") })} label={old.retry} /> : null;
  const done = setup && stage === "done" ? <SetupDoneV4 setup={setup} locale={locale} /> : null;

  const sandbox = session.environment === "sandbox" ? <p className="b4-m" data-testid="today-supporting">{old.sandbox}</p> : null;

  // Nothing could be read: no number, and never "nothing to do". The steps stand above it when they were read.
  if (view.state !== "ready" || (unread && !rows)) return view.state === "off" ? null : page(name ? hello : old.failure, <>
    {strip}
    <form className="b4-empty" action="/m" method="get" data-testid="today-failure"><div>{name ? <p className="b4-say">{old.failure}</p> : null}<p className="b4-m">{old.failureDetail}</p></div><button className="b4-btn" type="submit">{old.retry}</button></form>
    {month}{done}</>, sandbox);

  const partial = view.missing.length > 0 || unread, snoozeOn = turns.snoozes?.state === "ready" || turns.snoozes?.state === "unavailable";
  const headline = partial || (!view.mineCount && view.collapsed.length) ? hello : view.mineCount ? translate(copy, "headline", { count: view.mineCount }) : old.waitingHeadline;
  // One solid button on the page: the next step of setting up, else the first group's.
  const next = setup && stage === "running" ? setupNext(setup) : null, solid = !next?.start && !next?.action;
  const { groups } = view, first = solid ? groups.find(group => group.rows.length)?.key : undefined, collapsed = snoozedRows(view.collapsed, view.today, locale);
  return page(headline, <>
    {strip}
    {groups.map(group => <TodayGroupV4 key={group.key} id={group.key} title={copy[group.key]} rows={group.rows} first={group.key === first} close={t("i_close")} snooze={snoozeOn ? snooze : null}
      more={translate(copy, "more", { count: group.rows.length - 3 })}>
      {whole(group.all)}
      {group.missing.map(source => <Retry key={source} source={source} text={translate(old, "sourceFailed", { item: old[SOURCE[source]] })} label={old.retry} />)}
    </TodayGroupV4>)}
    {missed}
    {view.othersCount ? <details className="b4-fold" data-testid="b4-today-others"><summary>{copy.waiting}{partial ? null : <> <span className="b4-m num">{translate(copy, "items", { count: view.othersCount })}</span></>}<FoldMark /></summary>
      {waiting(view.others)}{whole(view.othersAll)}</details> : null}
    {month}
    {snoozeOn && !(partial && !collapsed.length) ? <div className="b4-keep"><SnoozeProvider><SnoozedList rows={collapsed} count={translate(snooze, "collapsed", { count: collapsed.length })} copy={snooze} failed={turns.snoozes?.state === "unavailable"} /></SnoozeProvider></div> : null}
    {done}</>, <>
    {!partial && !view.mineCount && view.collapsed.length ? <p className="b4-m" data-testid="today-all-snoozed">{snooze.allSnoozed}</p> : null}
    {sandbox}</>);
}

function todayYear(now: Date): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", year: "numeric" }).format(now);
}

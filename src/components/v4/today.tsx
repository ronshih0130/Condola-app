import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate } from "@/i18n";
import { brandV3SnoozeCopy, brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { brandV4TodayCopy, todayDate } from "@/i18n/lanes/brand-v4-today";
import { hasMonthlyFigure, monthlyBillTotals, type TodayMonthly, type TodaySource, type TodayTurns } from "@/lib/b3-today";
import { moneyLabel } from "@/server/format";
import type { SetupProgress } from "@/server/onboarding-progress";
import type { Session } from "@/server/types";
import { NoBills, setupOnlyRemaining, snoozedRows, waitLabel } from "../v3/m/today/today";
import { SignupNotice } from "../v3/m/today/signup-notice";
import { SnoozedList, SnoozeProvider } from "../v3/m/today/snooze";
import { TodayGroupV4 } from "./today-group";
import { todayGroups } from "./today-rules";

const SOURCE = { payments: "sourcePayments", rentals: "sourceRentals", overdue: "sourceOverdue", repairs: "sourceRepairs", bank: "sourceBank", monthClose: "sourceMonthClose", reply: "sourceReply", inviteFailures: "sourceInvites" } as const;

/** Setting up a company (no rooms yet, or steps left), and a 今天 that is off or can't be read at all, are not drawn: they stay in 3.0. */
export function todayFitsV4(session: Session, turns: TodayTurns, setup: SetupProgress | undefined, setupFailed: boolean): boolean {
  const lead = session.role === "admin" || session.role === "manager";
  const settingUp = !!setup && lead && (!setup.hasUnits || (setup.checklistOn && !!setup.checklist && !setup.checklist.completedAt));
  return !settingUp && !setupFailed && setupOnlyRemaining(setup, session.role) === null
    && todayGroups(turns, { session, year: "", wait: () => "", remind: false }).state === "ready";
}

function Retry({ source, text, label }: { source: TodaySource; text: string; label: string }) {
  return <form className="b4-today-miss" action="/m" method="get" data-missing-source={source}><p id={`b4-miss-${source}`}>{text}</p>
    <button className="b4-btn" type="submit" aria-describedby={`b4-miss-${source}`}>{label}</button></form>;
}

/** Brand 4.0 今天 (wave1 today-a): four groups with what the 3.0 page already read, then who we are waiting for, then the month. */
export function TodayV4({ session, turns, monthly, query, signing, urgent, remind, now = new Date() }: {
  session: Session; turns: TodayTurns; monthly?: TodayMonthly; query: { dupFirm?: string; code?: string };
  /** Leases waiting for this viewer's signature: the existing cards, inside 出租與租約. */
  signing?: ReactNode; urgent?: ReactNode;
  /** The company can send reminders by hand: 「提醒租客」 leads there. */
  remind: boolean; now?: Date;
}) {
  const { locale } = session, copy = brandV4TodayCopy(locale), old = brandV3TodayCopy(locale), snooze = brandV3SnoozeCopy(locale), t = makeT(locale);
  const year = todayYear(now), view = todayGroups(turns, { session, year, remind, wait: since => waitLabel(old, since, now) });
  if (view.state !== "ready") return null;
  const partial = view.missing.length > 0, name = session.name.trim(), snoozeOn = turns.snoozes?.state === "ready" || turns.snoozes?.state === "unavailable";
  const hello = name ? translate(old, "greetingOnly", { name }) : old.title;
  const headline = partial || (!view.mineCount && (view.collapsed.length || signing)) ? hello : view.mineCount ? translate(copy, "headline", { count: view.mineCount }) : old.waitingHeadline;
  const groups = signing && !view.groups.some(group => group.key === "leasing") ? [...view.groups, { key: "leasing" as const, count: 0, rows: [], missing: [], all: [] }] : view.groups;
  const first = groups.find(group => group.rows.length)?.key, collapsed = snoozedRows(view.collapsed, view.today, locale);
  return <div className="b4"><div className="b4-region"><div className="b4-today" data-testid="today-v4">
    <SignupNotice query={query} locale={locale} />
    <header><p className="b4-m">{todayDate(now, locale)}</p><h1 className="b4-h1" data-testid="today-headline">{headline}</h1>
      {session.environment === "sandbox" ? <p className="b4-m" data-testid="today-supporting">{old.sandbox}</p> : null}</header>
    {urgent}
    {groups.map(group => <TodayGroupV4 key={group.key} id={group.key} title={copy[group.key]} rows={group.rows} first={group.key === first} close={t("i_close")} snooze={snoozeOn ? snooze : null}
      more={translate(copy, "more", { count: group.rows.length - 3 })}>
      {group.key === "leasing" && signing ? <div className="b4-keep">{signing}</div> : null}
      {group.all.map(entry => <Link key={entry.href + entry.count} className="b4-lk" href={entry.href}>{translate(old, "more", { count: entry.count })}</Link>)}
      {group.missing.map(source => <Retry key={source} source={source} text={translate(old, "sourceFailed", { item: old[SOURCE[source]] })} label={old.retry} />)}
    </TodayGroupV4>)}
    {view.othersCount ? <details className="b4-fold" data-testid="b4-today-others"><summary>{copy.waiting}{partial ? null : <> <span className="b4-m num">{translate(copy, "items", { count: view.othersCount })}</span></>}</summary>
      <ul className="b4-list">{view.others.map(line => <li key={line.key} data-turn-kind={line.kind}><Link className="b4-today-row" href={line.href}><b>{line.title}</b>{line.detail ? <><br /><span className="b4-m">{line.detail}</span></> : null}</Link><span className="b4-m">{line.wait}</span></li>)}</ul></details> : null}
    {hasMonthlyFigure(monthly) ? monthlyBillTotals(monthly.rows, monthly.defaultCurrency).map(([currency, sum]) => <Link key={currency} className="b4-month" href="/m/rent" data-testid="confirmed-bills" data-currency={currency}>
        <span>{translate(copy, "confirmed", { month: monthly.month })} <b className="num">{sum.received === BigInt(0) ? old.noConfirmed : moneyLabel(sum.received.toString(), currency, locale)}</b></span>
        <span className="b4-m num">{translate(copy, "due", { amount: moneyLabel(sum.due.toString(), currency, locale) })}</span></Link>)
      : monthly?.noBills ? <div className="b4-keep"><NoBills month={monthly.month} preview={monthly.noBills.preview} locale={locale} /></div> : null}
    {snoozeOn && !(partial && !collapsed.length) ? <div className="b4-keep"><SnoozeProvider><SnoozedList rows={collapsed} count={translate(snooze, "collapsed", { count: collapsed.length })} copy={snooze} failed={turns.snoozes?.state === "unavailable"} /></SnoozeProvider></div> : null}
  </div></div></div>;
}

function todayYear(now: Date): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", year: "numeric" }).format(now);
}

import { ManagerStatusTag } from "../status-tag";
import React from "react";
import Link from "@/components/link";
import { dictionary, makeT, translate, type Locale } from "../../../../i18n";
import { brandV3TodayCopy, brandV3NavigationCopy, brandV3SnoozeCopy } from "../../../../i18n/lanes/brand-v3";
import { type BillsNotice, hasMonthlyFigure, monthlyBillTotals, returnLabel, rowKey, snoozeChoices, todayOverview, todayRowHref, todaySignings, type SnoozeChoice, type TodayCollapsed, type TodayMonthly, type TodayTurns, type TodayRow, type TodayMore, type TodaySource, type WaitingParty } from "../../../../lib/b3-today";
import { signingDate3 } from "../../../../lib/esign-signer-v3";
import { setupCopy } from "../../../../i18n/lanes/brand-v3-setup";
import { EMPTY_ACTIONS, emptyActionAllowed, resolveEmptyCta, type EmptyAction } from "../../../../lib/empty-cta";
import { formatDate, moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import { formatTaipeiDate } from "../../../../server/time";
import type { SetupProgress } from "../../../../server/onboarding-progress";
import { can, type PermKey } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { OnboardingProgress } from "../../../onboarding-progress";
import { EmptyPrimary, EmptyState } from "../../../empty-state";
import { RoleAvatar } from "../../role-avatar";
import { ClearDrawing } from "./clear-drawing";
import { TodayRowLink } from "./row-link";
import { SignupNotice } from "./signup-notice";
import { SnoozeControl, SnoozedList, SnoozeProvider, type SnoozedRow } from "./snooze";
import { fill, mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { remindersNotSentLine } from "../../../../i18n/lanes/reminders-not-sent";
import { BILLS_PATH } from "../../../../server/b169-paths";

type TodayCopy = ReturnType<typeof brandV3TodayCopy>;
type Avatar = "m" | "t" | "o" | "v";
const REPAIR_STEP: Record<string, keyof TodayCopy> = { confirm_cost: "repairConfirm", dispatch: "repairDispatch", re_estimate: "repairReEstimate",
  in_progress: "repairInProgress", approve_estimate: "repairApprove", do_repair: "repairDo", report_cost: "repairReport" };
/** MGT-105-AC2 「最久 {多久}」: whole hours (at least 1) under two days, then whole days. */
export function waitLabel(copy: TodayCopy, since: string | null, now: Date): string {
  const ms = since ? now.getTime() - Date.parse(since) : NaN;
  if (!Number.isFinite(ms)) return "";
  const hours = Math.max(1, Math.floor(ms / 3_600_000));
  return hours < 48 ? translate(copy, "waitHours", { count: hours }) : translate(copy, "waitDays", { count: Math.floor(hours / 24) });
}
/** MGT-149-AC2/AC5: B6 sentences; 「輪到你」 only when the viewer can act; no day clause when inexact. */
function repairRow(row: Extract<TodayRow, { type: "repair" }>["row"], copy: TodayCopy) {
  const tr = (key: keyof TodayCopy, vars: Record<string, string | number> = {}) => translate(copy, key, vars);
  const stepKey = REPAIR_STEP[row.step];
  if (!stepKey) throw new Error("Unapproved repair step");
  const step = copy[stepKey] as string;
  const mine = row.holder === "manager" && row.viewerCanAct;
  const turn = mine ? tr("yourStep", { step }) : row.holder === "owner" ? tr("waitOwner", { step })
    : row.holder === "vendor" ? tr("waitVendor", { step }) : tr("waitManager", { step });
  const why = row.why === "declined" ? copy.whyDeclined : row.why === "link" ? copy.whyLink : row.why === "unshared" ? copy.whyUnshared : "";
  return { main: row.place, subline: [row.title, why].filter(Boolean).join(copy.separatorDot),
    turn: row.dayNumber !== null ? [turn, tr("repairDay", { days: row.dayNumber })].join(copy.separatorDot) : turn,
    avatar: ({ manager: "m", owner: "o", vendor: "v" } as const)[row.holder as "manager" | "owner" | "vendor"] ?? "m", mine };
}
/** MGT-210-AC1/AC2: whose turn it is, then who is still missing; one lease, one row. */
export function signingRow(row: Extract<TodayRow, { type: "signing" }>["row"], copy: TodayCopy, locale: Locale) {
  // The shared date ends with a Chinese weekday; English shows the date alone.
  const day = signingDate3(row.signBy, row.timezone), date = locale === "en" ? day.replace(/（.）$/, "") : day, tenant = row.tenantName ? displaySampleName(row.tenantName) : "";
  const only = row.missing.length === 1 ? row.missing[0].name : null;
  return { main: row.place, date, kind: row.mine ? "sign-company" : "signing", mine: row.mine,
    subline: row.mine && tenant ? translate(copy, "signLine", { name: tenant, date }) : translate(copy, "signBy", { date }),
    turn: row.mine ? translate(copy, "yourStep", { step: copy.signCompany })
      : row.companySigner !== null ? translate(copy, "waitCompanySign", { name: displaySampleName(row.companySigner) || copy.colleague })
      : only ? translate(copy, "waitSign", { name: displaySampleName(only) }) : translate(copy, "waitSignMany", { count: row.missing.length }),
    avatar: (row.mine || row.companySigner !== null ? "m" : row.missing.some(x => x.role === "tenant") ? "t" : "o") as Avatar };
}
/** MGT-191-AC1: what a lease still needs before it is signed. */
export function leaseStepRow(row: Extract<TodayRow, { type: "leaseStep" }>["row"], copy: TodayCopy, locale: Locale) {
  const name = displaySampleName(row.name), mine = row.kind !== "join";
  const subline = row.kind === "join" ? mgt172Copy(locale).invited
    : translate(copy, row.kind === "invite" && row.lapsed ? "stepLapsed" : ({ create: "stepCreateLine", invite: "stepInviteLine", sign: "stepSignLine" } as const)[row.kind], { name, room: row.room ?? "" });
  return { main: row.place, subline, mine, kind: `lease-${row.kind}`,
    turn: row.kind === "join" ? translate(copy, "stepJoin", { name })
      : translate(copy, "yourStep", { step: copy[({ create: "stepCreate", invite: "stepInvite", sign: "stepSign" } as const)[row.kind]] }), avatar: (mine ? "m" : "t") as Avatar };
}
function TurnRow({ item, session, roomUnits, now, choices = [] }: { item: TodayRow; session: Session; roomUnits: Record<string, string>; now: Date; choices?: SnoozeChoice[] }) {
  const copy = brandV3TodayCopy(session.locale);
  const tr = (key: keyof typeof copy, vars: Record<string, string | number> = {}) => translate(copy, key, vars);
  const date = (value: string) => formatDate(value, session.locale, session.calendar, dictionary(session.locale));
  let main = "", subline = "", badge = "", turn = "", avatar: Avatar = "m", mine = true, kind = "";
  if (item.type === "inviteFailure") {
    main = mgt172Copy(session.locale).todayFailure.replace("{name}", displaySampleName(item.row.name));
    kind = "invite-send-failed";
  } else if (item.type === "reminders") {
    main = remindersNotSentLine(item.row, session.locale); kind = "reminders"; turn = tr("yourStep", { step: copy.contactTenants });
  } else if (item.type === "signing") {
    ({ main, subline, turn, avatar, mine, kind } = signingRow(item.row, copy, session.locale));
  } else if (item.type === "leaseStep") {
    ({ main, subline, turn, avatar, mine, kind } = leaseStepRow(item.row, copy, session.locale));
  } else if (item.type === "repair") {
    ({ main, subline, turn, avatar, mine } = repairRow(item.row, copy)); kind = `repair-${item.row.step}`;
  } else if (item.type === "reply") {
    main = copy.replyTitle; kind = "reply";
    const wait = waitLabel(copy, item.row.oldest, now);
    subline = wait ? tr("replyLine", { count: item.row.threads, wait }) : "";
    turn = tr("yourStep", { step: copy.reply });
  } else if (item.type === "bank") {
    main = copy.bankTitle; kind = "bank"; subline = tr("bankLine", { count: item.row.count }); turn = tr("yourStep", { step: copy.bank });
  } else if (item.type === "monthClose") {
    main = copy.monthCloseTitle; kind = "month-close";
    const year = item.row.period.slice(0, 4), thisYear = formatTaipeiDate(now).slice(0, 4);
    const month = year === thisYear ? item.row.month : session.locale === "en" ? item.row.period : `${year} 年 ${item.row.month}`;
    subline = tr(item.row.owners > 0 ? "monthCloseLine" : "monthCloseOnlyLine", { month, count: item.row.owners });
    turn = tr("yourStep", { step: copy.monthClose });
  } else {
    const row = item.row;
    main = row.place;
    const name = row.tenantName ? displaySampleName(row.tenantName) : "";
    const waitName = name ? `${session.locale === "en" ? " " : ""}${name}` : "";
    mine = item.type === "rental" || (item.type === "payment" && item.row.holder === "manager");
    avatar = mine ? "m" : "t";
    kind = item.type === "rental" ? item.row.kind : item.type === "payment" ? item.row.rule : "overdue";
    if (item.type === "payment") {
      // The payment reader has paidOn, not the invoice's rent period. Never invent a rent month.
      subline = [name, moneyLabel(item.row.amountMinor, item.row.currency, session.locale)].filter(Boolean).join("・");
      badge = mine ? copy.reported : "";
      turn = mine ? tr("yourStep", { step: copy.confirm }) : tr("reReport", { name: waitName });
    } else if (item.type === "overdue") {
      // T-ROWS (hub PR #15): exactly one rent invoice → 「{租客}・{月} 月租金 NT$…」; otherwise 「{租客}・逾期未繳 NT$…」.
      const amount = moneyLabel(item.row.amountMinor, item.row.currency, session.locale);
      subline = [name, item.row.singleRentInvoice ? tr("overdueRent", { month: item.row.oldestMonth, amount }) : tr("overdueOpen", { amount })].filter(Boolean).join("・");
      badge = tr("overdue", { days: item.row.dayNumber });
      turn = tr("overdueTurn", { name: waitName });
      // Reminder history is unavailable, not a fabricated zero or successful delivery.
    } else {
      const rental = item.row;
      if (rental.kind === "vacant") {
        subline = [rental.dayNumber !== null ? tr("vacantDays", { days: rental.dayNumber }) : "",
          rental.rentMinor !== null && rental.rentCurrency ? tr("vacantRent", { amount: moneyLabel(rental.rentMinor, rental.rentCurrency, session.locale) }) : ""].filter(Boolean).join("・");
        badge = copy.vacantBadge; turn = tr("yourStep", { step: copy.vacant });
      } else if (rental.kind === "renewal_ask") {
        subline = [name, rental.date ? tr("renewalDate", { date: date(rental.date) }) : ""].filter(Boolean).join("・");
        badge = rental.dayNumber !== null ? tr("renewalDays", { days: rental.dayNumber }) : "";
        turn = tr("yourStep", { step: copy.renewal });
      } else {
        // T-ROWS (hub PR #15): declined renewal → 「{租客}不續約・{date} 搬出」; a recorded notice → 「{租客}・{date} 搬出」.
        const who = rental.reason === "declined" && name ? tr("declined", { name }) : name;
        subline = [who, rental.date ? tr("departureDate", { date: date(rental.date) }) : ""].filter(Boolean).join("・");
        badge = copy.earlyBadge; turn = tr("yourStep", { step: copy.early });
      }
    }
  }
  // One holder avatar, one sentence, the whole row is the link; nothing actionable inside it (T-ROWS-2).
  return <li data-turn-kind={kind} data-testid={item.type === "inviteFailure" ? "mgt172-today-invite-failure" : undefined}>
    <TodayRowLink href={todayRowHref(item, roomUnits, can(session, "pay.record"))}>
      <span className="v3-today-row-main"><strong>{displaySampleName(main)}</strong>{subline && <span>{subline}</span>}</span>
      {badge ? <ManagerStatusTag status={item.type === "overdue" ? "逾期 N 天" : badge === copy.reported ? "已回報・待確認" : badge === copy.vacantBadge ? "待出租" : badge === copy.earlyBadge ? "即將空出" : "續租倒數"}>{badge}</ManagerStatusTag> : <span />}
      <span className="v3-today-turn"><RoleAvatar role={avatar} locale={session.locale} /><span>{turn}</span></span>
    </TodayRowLink>
    {/* B-077 / MGT-142-AC1: a sibling of the row link, so the row stays one link (T-ROWS-2). */}
    {choices.length > 0 && <SnoozeControl rowKey={rowKey(item)} choices={choices} copy={brandV3SnoozeCopy(session.locale)} />}
  </li>;
}
/** MGT-193-AC1: one line in place of each source that couldn't be read, with its own retry (a plain reload of 今天). */
const SOURCE_NAME: Record<TodaySource, keyof TodayCopy> = { payments: "sourcePayments", rentals: "sourceRentals", overdue: "sourceOverdue", repairs: "sourceRepairs",
  bank: "sourceBank", monthClose: "sourceMonthClose", reply: "sourceReply", inviteFailures: "sourceInvites", reminders: "sourceReminders" };
function MissingSources({ missing, setupFailed, copy }: { missing: TodaySource[]; setupFailed: boolean; copy: TodayCopy }) {
  const lines = [...missing.map(source => ({ id: source as string, text: translate(copy, "sourceFailed", { item: copy[SOURCE_NAME[source]] as string }) })),
    ...(setupFailed ? [{ id: "setup", text: copy.setupFailed }] : [])];
  return <MissingLines lines={lines} copy={copy} />;
}
/** Each line has its own retry (a plain reload of 今天). */
function MissingLines({ lines, copy, testId = "today-missing" }: { lines: { id: string; text: string }[]; copy: TodayCopy; testId?: string }) {
  if (!lines.length) return null;
  return <section className="card v3-today-missing" data-testid={testId}>{lines.map(line =>
    <form key={line.id} action="/m" method="get" data-missing-source={line.id}><p id={`today-missing-${line.id}`}>{line.text}</p>
      <button className="btn o" type="submit" aria-describedby={`today-missing-${line.id}`}>{copy.retry}</button></form>)}</section>;
}
function TurnGroup({ holder, count, partial = false, rows, more, session, roomUnits, now, choices, tail }: {
  holder: "mine" | "others"; count: number; /** a source is missing: the total isn't known */ partial?: boolean; rows: TodayRow[]; more: TodayMore[]; session: Session; roomUnits: Record<string, string>; now: Date;
  choices?: (item: TodayRow) => SnoozeChoice[]; tail?: React.ReactNode;
}) {
  if (!count) return null;
  const copy = brandV3TodayCopy(session.locale);
  // Area names exist only as navigation strings (copy guard, PLT-49): reuse them.
  const nav = brandV3NavigationCopy(session.locale);
  const names: Record<TodayMore["kind"], string> = { payments: copy.confirm, vacant: copy.vacant, renewal: copy.renewal, early: copy.early, overdue: nav.money,
    repairs: nav.maintenance };
  return <section className="v3-today-group" data-testid={`today-${holder}`} aria-labelledby={`today-${holder}-title`}>
    <h2 id={`today-${holder}-title`}>{partial ? copy[holder === "mine" ? "minePartial" : "othersPartial"] : translate(copy, holder, { count })}</h2>
    <ul>{rows.map(item => <TurnRow key={rowKey(item)} item={item} session={session} roomUnits={roomUnits} now={now} choices={choices?.(item)} />)}</ul>
    {more.length > 0 && <div className="v3-today-more">{more.map(item => <Link key={item.kind} href={item.href}>
      {more.length > 1 && <span>{names[item.kind]}・</span>}{translate(copy, "more", { count: item.count })}
    </Link>)}</div>}
    {tail}
  </section>;
}
/** MGT-142-AC4, AC9 Q47: each collapsed row by the app's existing labels, with 「明天回來」／「下週一回來」／「{M}/{D} 回來」. */
export function snoozedRows(collapsed: TodayCollapsed[], today: string | null, locale: Locale): SnoozedRow[] {
  const copy = brandV3TodayCopy(locale), scopy = brandV3SnoozeCopy(locale);
  return collapsed.map(({ item, until }) => {
    let label: string;
    if (item.type === "repair") {
      const step = REPAIR_STEP[item.row.step];
      label = [displaySampleName(item.row.place), step ? copy[step] as string : ""].filter(Boolean).join(copy.separatorDot);
    } else if (item.type === "rental") {
      label = [displaySampleName(item.row.place), copy[({ vacant: "vacant", renewal_ask: "renewal", early_vacancy: "early" } as const)[item.row.kind]]].join(copy.separatorDot);
    } else label = item.type === "bank" ? copy.bankTitle : copy.monthCloseTitle;
    const back = returnLabel(until, today);
    return { key: rowKey(item), label, back: back.kind === "tomorrow" ? scopy.backTomorrow : back.kind === "monday" ? scopy.backMonday
      : translate(scopy, "backDate", { month: back.month, day: back.day }) };
  });
}
/** T-LINE: 「{動作} {n} 筆／件、…。另外 {k} 件在等{各方}。」; only parties with rows are named. */
export function waitingParties(copy: ReturnType<typeof brandV3TodayCopy>, waiting: Record<WaitingParty, number>): string {
  // T-HEAD-VAR: 租客、屋主、廠商、管理方 in that order, only those present; 管理方 = staff-held rows this viewer can't act on.
  const parties = (["tenant", "owner", "vendor", "manager"] as const).filter(party => waiting[party] > 0)
    .map(party => copy[({ tenant: "partyTenant", owner: "partyOwner", vendor: "partyVendor", manager: "partyManager" } as const)[party]]);
  return parties.length > 1 ? `${parties.slice(0, -1).join(copy.separator)}${copy.partyLast}${parties.at(-1)}` : parties[0] ?? "";
}
export function ConfirmedBills({ data, locale }: { data: TodayMonthly; locale: Locale }) {
  const copy = brandV3TodayCopy(locale);
  return <div className="v3-today-monthly" data-testid="today-monthly">{monthlyBillTotals(data.rows, data.defaultCurrency).map(([currency, sum], at) => {
    const percent = sum.due > BigInt(0) ? Number(sum.received * BigInt(100) / sum.due) : undefined;
    const zero = sum.received === BigInt(0);
    const progress = translate(copy, zero || percent === undefined ? "billProgressWithoutPercent" : "billProgress", {
      amount: moneyLabel(sum.due.toString(), currency, locale), percent: percent ?? "", paid: sum.paid, total: sum.total,
    });
    return <section className="card v3-today-bills" key={currency} data-testid="confirmed-bills" data-currency={currency}>
      <div><h2>{translate(copy, "confirmedBills", { month: data.month })}</h2>
        <p className={`v3-today-amount${zero ? " v3-today-amount-empty" : ""}`}>{zero ? copy.noConfirmed : moneyLabel(sum.received.toString(), currency, locale)}</p>
        {at === 0 && <MissingBills month={data.month} notice={data.noBills?.counts && data.noBills} locale={locale} />}
        <Link href="/m/rent">{copy.source}</Link></div>
      <div>{percent !== undefined && <progress value={Math.max(0, Math.min(100, percent))} max={100} aria-label={progress} />}<p>{progress}</p></div>
    </section>;
  })}</div>;
}
/** MGT-233: 「{月} 月帳單已產生 {n} 份，{k} 份未產生。」, or that the month has none yet, with the link for who may generate. */
export function MissingBills({ month, notice, locale, link }: { month: number; notice?: BillsNotice; locale: Locale; link?: string }) {
  if (!notice) return null;
  const copy = mgt169Copy(locale);
  return <p className="v3-month-note" data-testid="today-missing-bills">{notice.counts ? fill(copy.partLead, { month, n: notice.counts.billed, k: notice.counts.missing }) : fill(copy.todayNoBills, { month })}
    {notice.preview && <> <Link className={link} href={BILLS_PATH} data-testid="today-preview-bills">{copy.previewLink}</Link></>}</p>;
}
/** R35-TODAY-NOBILL (MGT-169-AC5): with no bill yet this month the large-number block says so; no NT$0 and no progress
 * bar. Only roles that can generate bills (P-ADM, P-ACC) get the 「預覽帳單」 text link to R1-BILL; no 今天 row is added. */
export function NoBills({ month, preview, locale }: { month: number; preview: boolean; locale: Locale }) {
  const copy = mgt169Copy(locale);
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/mgt169.css" />
    <section className="card v3-today-bills v3-r169-nobills" data-testid="today-no-bills">
      <div><h2>{fill(copy.todayLabel, { month })}</h2>
        <p className="v3-today-amount v3-today-amount-empty">{fill(copy.todayNoBills, { month })}</p>
        {preview && <Link className="btn txt" href={BILLS_PATH} data-testid="today-preview-bills">{copy.previewLink}</Link>}</div>
    </section></>;
}
/** Brand 3.0 set-up: a company that already works keeps its rows; only a page without any shows the checklist alone. A lease
 * that waits for a signature stands above the checklist (MGT-210), so it isn't counted here. A source that couldn't be read
 * is not "no rows". */
export function workDuringSetup(loaded: ReturnType<typeof todayOverview>, turns: TodayTurns): boolean {
  if (loaded.state !== "ready") return loaded.state === "unavailable";
  const signings = todaySignings(turns);
  return loaded.missing.length > 0 || loaded.mineCount + loaded.othersCount + loaded.collapsed.length > signings.mine.length + signings.others.length;
}
/** T-SETUP (GS-47 = A, R19-SETUP-0): Brand 3.0 steps show only the checklist from 0／4 on. Before those steps: while the next visible setup step is 邀請租客 or 租客加入 (2–3 of 4), 今天 shows only the
 * checklist. Returns the steps still left, or null when normal 今天 applies (flag OFF, 0–1 steps, done, other roles). */
export function setupOnlyRemaining(setup: SetupProgress | undefined, role: Session["role"]): number | null {
  if (!setup || (role !== "admin" && role !== "manager")) return null;
  const list = setup.checklist;
  if (!setup.checklistOn || !list || list.completedAt || (!setup.hasUnits && !setup.v3)) return null;
  const next = list.steps.find(step => !step.done);
  return next && (setup.v3 || next.index >= 2) ? list.total - list.completed : null;
}
/** MGT-54-AC9, R19-SETUP-0 and R19-SETUP-0-PH: the first step. A computer imports many at once; a phone adds one property. */
function SetupStart({ setup, locale }: { setup: SetupProgress; locale: Locale }) {
  const allowed = (action: EmptyAction) => emptyActionAllowed(action, setup, key => setup.permissions.includes(key));
  const t = makeT(locale), copy = setupCopy[locale];
  if (!allowed(EMPTY_ACTIONS.property)) return null;
  return <>
    <div className="v3-today-setup-wide" data-testid="setup-start-wide">
      <div className="es-primary"><Link className="btn pri" href={EMPTY_ACTIONS.import.href}>{copy.importAll}</Link></div>
      <div className="es-links"><Link href={EMPTY_ACTIONS.property.href}>{t(EMPTY_ACTIONS.manual.key)}</Link>
        {allowed(EMPTY_ACTIONS.sample) && <Link href={EMPTY_ACTIONS.sample.href}>{t(EMPTY_ACTIONS.sample.key)}</Link>}</div>
    </div>
    <div className="v3-today-setup-phone" data-testid="setup-start-phone">
      <EmptyPrimary action={EMPTY_ACTIONS.property} locale={locale} />
      {copy.phoneImport && <p>{copy.phoneImport}</p>}
    </div>
  </>;
}
function SetupCard({ setup, locale, only = false }: { setup: SetupProgress; locale: Locale; only?: boolean }) {
  const permitted = (key: PermKey) => setup.permissions.includes(key);
  if (!setup.checklistOn || !setup.checklist) {
    if (setup.hasUnits) return null;
    const cta = resolveEmptyCta({ page: "DASH", setup, can: permitted });
    return <div className="card v3-today-setup"><EmptyState id="DASH" locale={locale} cta={cta} /></div>;
  }
  // Shared progress stores the first global step; managers skip company details.
  const next = setup.checklist.steps.find(step => !step.done);
  const visibleSetup = { ...setup, step: (next?.index ?? 4) as SetupProgress["step"] };
  const cta = resolveEmptyCta({ page: "DASH", setup: visibleSetup, can: permitted });
  if (setup.v3 && !setup.checklist.completedAt) {
    // On a phone only 「邀請租客」 is pinned above the tab bar, and only while the list stands alone.
    return <div className={`card v3-today-setup${only && visibleSetup.step >= 2 ? " v3-today-setup-only" : ""}`}><OnboardingProgress progress={visibleSetup} locale={locale} cta={cta} />
      {visibleSetup.step === 0 ? <SetupStart setup={visibleSetup} locale={locale} />
        : visibleSetup.step === 1 && cta.primary ? <EmptyPrimary action={cta.primary} locale={locale} /> : null}
    </div>;
  }
  if (!setup.checklist.completedAt && setup.hasUnits && visibleSetup.step < 2) {
    const action = next?.id === "company" ? EMPTY_ACTIONS.company : next?.id === "unit" ? EMPTY_ACTIONS.unit : null;
    if (emptyActionAllowed(action, setup, permitted)) cta.primary = action;
  }
  const noUnits = !setup.hasUnits && !setup.checklist.completedAt;
  const needsEarlyAction = !setup.checklist.completedAt && setup.hasUnits && visibleSetup.step < 2;
  return <div className={`card v3-today-setup${only ? " v3-today-setup-only" : ""}`}><OnboardingProgress progress={visibleSetup} locale={locale} cta={cta} />
    {noUnits && <EmptyState id="DASH" locale={locale} cta={cta} />}
    {needsEarlyAction && cta.primary && <EmptyPrimary action={cta.primary} locale={locale} />}
  </div>;
}
export function TodayPage({ session, turns, monthly, setup, setupFailed = false, query, interim, figuresFailed, now = new Date() }: {
  session: Session; turns: TodayTurns; monthly?: TodayMonthly; setup?: SetupProgress; setupFailed?: boolean; query: { dupFirm?: string; code?: string };
  interim?: InterimNumbers; now?: Date;
  /** MGT-193-AC1: a figure that could not be read says so in its place; absent without a word means "not for this viewer". */
  figuresFailed?: { monthly: boolean; interim: boolean };
}) {
  const copy = brandV3TodayCopy(session.locale), loaded = todayOverview(turns);
  // MGT-193-AC1: a failed setup read no longer hides rows that loaded. With no rows there is nothing to show instead.
  const hasRows = loaded.state === "ready" && (loaded.mineCount > 0 || loaded.othersCount > 0 || loaded.collapsed.length > 0);
  const overview = setupFailed && !hasRows ? { state: "unavailable" as const } : loaded;
  const missing = overview.state === "ready" ? overview.missing : [];
  /** Something couldn't be read: no total anywhere, and never 「nothing to do」. */
  const partial = overview.state === "ready" && (missing.length > 0 || setupFailed);
  const t = makeT(session.locale);
  const figureMissing = (id: string, items: string[]) => <MissingLines copy={copy} testId={`today-${id}-missing`}
    lines={[{ id, text: translate(copy, "sourceFailed", { item: items.join(copy.separator) }) }]} />;
  // MGT-169-AC5: set by readTodayMonthly only while billing_previews is ON and the month has no bill.
  const noBills = monthly?.noBills ? { month: monthly.month, preview: monthly.noBills.preview } : null;
  // The money area name exists only as the navigation string (copy guard, PLT-49): reuse it.
  const areaMoney = brandV3NavigationCopy(session.locale).money;
  const setupPending = !!setup && (session.role === "admin" || session.role === "manager") && (!setup.hasUnits
    || (setup.checklistOn && !!setup.checklist && !setup.checklist.completedAt && setup.checklist.steps.some(step => !step.done)));
  const noTurnsDuringSetup = setupPending && (overview.state === "off" || (overview.state === "ready" && !partial && !overview.mineCount && !overview.othersCount));
  const name = session.name.trim();
  const setupLeft = setup?.v3 && workDuringSetup(loaded, turns) ? null : setupOnlyRemaining(setup, session.role);
  if (setup && setupLeft !== null) {
    // Checklist only: no turn groups, waiting groups, number block, interim KPIs or supporting line (GS-47). The one
    // exception is a lease that waits for a signature: the first one is usually signed during set-up (MGT-210).
    const signings = todaySignings(turns);
    return <div className="v3-today" data-testid="today-v3" data-setup-only="">
      <SignupNotice query={query} locale={session.locale} />
      <header className="v3-lead v3-today-lead"><h1 data-testid="today-headline">
        {name ? translate(copy, "setupHeadline", { name, k: setupLeft }) : translate(copy, "setupHeadlineNoName", { k: setupLeft })}</h1></header>
      {(signings.mine.length > 0 || signings.others.length > 0) && <div className="card v3-today-groups">
        <TurnGroup holder="mine" count={signings.mine.length} rows={signings.mine} more={[]} session={session} roomUnits={turns.roomUnits} now={now} />
        <TurnGroup holder="others" count={signings.others.length} rows={signings.others} more={[]} session={session} roomUnits={turns.roomUnits} now={now} /></div>}
      {setupFailed && <MissingSources missing={[]} setupFailed copy={copy} />}
      <SetupCard setup={setup} locale={session.locale} only />
    </div>;
  }
  const greeting = name ? translate(copy, "greeting", { name }) : "";
  let headline: string;
  if (overview.state === "unavailable") headline = name ? translate(copy, "greetingOnly", { name }) : copy.failure;
  else if (noTurnsDuringSetup || overview.state === "off") headline = name ? translate(copy, "greetingOnly", { name })
    : noTurnsDuringSetup ? makeT(session.locale)("es_setup_title") : copy.title;
  else if (partial) headline = name ? translate(copy, "greetingOnly", { name }) : copy.title;
  // MGT-142-AC9 Q49: with every 輪到你 row collapsed there is no completion claim; the 輪到你 slot says so instead.
  else if (!overview.mineCount && overview.collapsed.length) headline = name ? translate(copy, "greetingOnly", { name }) : copy.title;
  else headline = greeting + (overview.mineCount ? translate(copy, "headline", { count: overview.mineCount }) : overview.othersCount ? copy.waitingHeadline : copy.clearHeadline);
  let supporting = "";
  if (overview.state === "ready" && !partial) {
    // T-HEAD-VAR: same kind order as the 輪到你 group (MGT-148-AC3, MGT-149-AC4), incl. 「處理中 {n} 件」.
    const summaries = { companySign: "companySignSummary", payments: "paymentSummary",
      reminders: overview.summary.reminders ? "contactSummary" : "contactDaySummary", confirmCost: "confirmCostSummary", dispatch: "dispatchSummary", reEstimate: "reEstimateSummary",
      inProgress: "inProgressSummary", reply: "replySummary", leaseCreate: "leaseCreateSummary", leaseInvite: "leaseInviteSummary",
      leaseSign: "leaseSignSummary", bank: "bankSummary", monthClose: "monthCloseSummary", inviteResend: "inviteResendSummary",
      renewal: "renewalSummary", early: "earlySummary", vacant: "vacantSummary" } as const;
    const actions = (Object.keys(summaries) as (keyof typeof summaries)[]).flatMap(kind => overview.counts[kind]
      ? [translate(copy, overview.summary[kind] === 1 && `${summaries[kind]}One` in copy ? `${summaries[kind]}One` : summaries[kind], { count: overview.summary[kind] })] : []);
    supporting = (actions.length ? actions.join(copy.separator) + copy.summaryEnd : "")
      + (overview.othersCount ? translate(copy, "waitingSummary", { count: overview.othersCount, parties: waitingParties(copy, overview.waiting) }) : "");
  }
  if (session.environment === "sandbox") supporting = copy.sandbox;
  const checkedAreas = overview.state === "ready" ? [overview.checkedPayments && areaMoney, overview.checkedRentals && copy.rentals,
    overview.checkedRepairs && brandV3NavigationCopy(session.locale).maintenance].filter(Boolean).join(copy.separator) : "";
  // B-077 / MGT-142: present only when the snooze list was read (ready) or failed (unavailable, AC7 fail-open).
  const snoozeOn = turns.snoozes?.state === "ready" || turns.snoozes?.state === "unavailable";
  const scopy = brandV3SnoozeCopy(session.locale);
  const ready = overview.state === "ready" ? overview : null;
  const collapsed = ready?.collapsed ?? [];
  // With a source missing, 「沒有收起的事。」 could be untrue: its snoozed rows are not here.
  const slot = snoozeOn && ready && !(partial && !collapsed.length) ? <SnoozedList rows={snoozedRows(collapsed, ready.snoozeToday, session.locale)}
    count={translate(scopy, "collapsed", { count: collapsed.length })} copy={scopy} failed={turns.snoozes?.state === "unavailable"} /> : null;
  const choices = snoozeOn && ready ? (item: TodayRow) => snoozeChoices(item, ready.snoozeToday) : undefined;
  const body = overview.state === "unavailable" ? <section className="card v3-today-message" data-testid="today-failure">
      {name && <h2>{copy.failure}</h2>}<p>{copy.failureDetail}</p><form action="/m" method="get"><button className="btn o" type="submit">{copy.retry}</button></form>
    </section> : overview.state === "off" ? null : overview.mineCount || overview.othersCount || collapsed.length ? <div className="card v3-today-groups">
      {overview.mineCount ? <TurnGroup holder="mine" count={overview.mineCount} partial={partial} rows={overview.mine} more={overview.mineMore} session={session} roomUnits={turns.roomUnits} now={now}
        choices={choices} tail={slot} /> : collapsed.length ? <section className="v3-today-group v3-today-all-snoozed" data-testid="today-all-snoozed">
        {!partial && <p>{scopy.allSnoozed}</p>}{slot}</section> : slot}
      <TurnGroup holder="others" count={overview.othersCount} partial={partial} rows={overview.others} more={overview.othersMore} session={session} roomUnits={turns.roomUnits} now={now} />
    </div> : noTurnsDuringSetup || partial ? slot : <>{slot}<section className="card v3-today-message v3-today-clear" data-testid="today-clear">
      <ClearDrawing /><h2>{copy.clear}</h2>{checkedAreas && <p>{translate(copy, "checked", { areas: checkedAreas })}</p>}
    </section></>;
  return <div className="v3-today" data-testid="today-v3">
    <SignupNotice query={query} locale={session.locale} />
    <header className="v3-lead v3-today-lead"><h1 data-testid="today-headline">{headline}</h1>{supporting && <p data-testid="today-supporting">{supporting}</p>}</header>
    {setup && (session.role === "admin" || session.role === "manager") && <SetupCard setup={setup} locale={session.locale} />}
    {snoozeOn ? <SnoozeProvider>{body}</SnoozeProvider> : body}
    {partial && <MissingSources missing={missing} setupFailed={setupFailed} copy={copy} />}
    {hasMonthlyFigure(monthly) ? <ConfirmedBills data={monthly} locale={session.locale} />
      : noBills ? <NoBills month={noBills.month} preview={noBills.preview} locale={session.locale} />
      : figuresFailed?.monthly ? figureMissing("monthly", [t("i_invoice")]) : null}
    {interim ? <InterimCards data={interim} locale={session.locale} />
      : figuresFailed?.interim ? figureMissing("interim", [t("i_nav_tickets"), t("i_occ")]) : null}
  </div>;
}


/** B3A-TODAY-NUM interim: the two numbers that have not reached their destination pages yet, unchanged from today's
 * dashboard (same labels, values and links); each leaves 今天 in the PR that adds it to its page. 已繳 and 待確認 are not
 * shown (the large number replaces 已繳; the to-confirm count is on the money page).
 * 未結餘額 moved to the money month page in phase 3 PR 2. */
/** The money totals of the older dashboard are accepted but never shown here, so 今天 no longer reads them. */
export type InterimNumbers = { outstanding?: string | number; owingCount?: number; tickets: number; occupied: number; rooms: number };
export function InterimCards({ data, locale }: { data: InterimNumbers; locale: Locale }) {
  const t = makeT(locale);
  const cards = [
    data.tickets > 0 ? <Link key="tickets" className="card kpi" href="/m/tickets"><div className="lbl">{t("i_nav_tickets")}</div><div className="val">{data.tickets}</div></Link> : null,
    data.occupied > 0 ? <Link key="occupied" className="card kpi" href="/m/leases"><div className="lbl">{t("i_occ")}</div><div className="val">{data.occupied}/{data.rooms}</div></Link> : null,
  ].filter(Boolean);
  return cards.length ? <div className="grid5 v3-today-interim" data-testid="today-interim">{cards}</div> : null;
}

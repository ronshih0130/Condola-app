import type { ComponentProps, ReactNode } from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, translate } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { fill, mgt169Copy } from "@/i18n/lanes/brand-v3-mgt169";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { allMonthsBalance, moneyLeadSeparator, moneyPageCopy, moneySummaryCopy } from "@/i18n/lanes/brand-v3-money";
import { ownStatusCopy } from "@/i18n/lanes/brand-v3-own-status";
import { payConfirmCopy } from "@/i18n/lanes/brand-v3-pay-confirm";
import { wideListCopy } from "@/i18n/lanes/brand-v3-wide-lists";
import { moneyStopPresentation } from "@/server/b124-lease-end";
import type { MoneyMonthBill, MoneyMonthReport } from "@/server/b3-money-month";
import { moneyLabel } from "@/server/format";
import { adjacentMoneyMonth, isMoneySummaryTab, moneyBillMatchesTab, moneyHref, moneyReadStatus, type MoneyTab } from "@/server/money-page";
import { tabsFor } from "@/server/nav-v3";
import { can } from "@/server/perms";
import { displaySampleName } from "@/server/sandbox-data";
import { billActionCell, billShownMinor } from "../v3/m/money/action-cell";
import { billName, LeaseEndHistory, stopLabel } from "../v3/m/money/lease-end";
import type { MoneyPage } from "../v3/m/money/money";
import { MoneyRejectReadResult } from "../v3/m/money/reject-feedback";
import { RejectedToast } from "../v3/m/money/rejected-toast";
import { ConfirmScreenshot } from "../v3/m/money/screenshot";
import { filteredMoneyTotal } from "../v3/m/money/wide-money";
import { ResponsiveList } from "../v3/m/responsive-list";
import { elapsedDays, listDate } from "../v3/m/wide-list-format";
import { SheetV4 } from "./sheet";

/** What the 3.0 page gets, and which bill's 看紀錄 is open. The 3.0 page posts at once without `payConfirm`; 4.0 always opens the panel. */
export type StaffMoneyPropsV4 = ComponentProps<typeof MoneyPage> & { billLog?: string };

/** One row of filters (wave4 difference 1). `on` lists the addresses that open it, the old ones included. */
export const MONEY_FILTERS_V4: readonly { tab: MoneyTab; label: "all" | "yours" | "overdue" | "due_today" | "future" | "paid"; on: readonly MoneyTab[] }[] = [
  { tab: "all", label: "all", on: ["all"] }, { tab: "yours", label: "yours", on: ["yours", "needs_reported"] }, { tab: "overdue", label: "overdue", on: ["overdue", "needs_overdue"] },
  { tab: "needs_due_today", label: "due_today", on: ["needs_due_today"] }, { tab: "future", label: "future", on: ["future"] }, { tab: "paid", label: "paid", on: ["paid"] },
];
/** `needs_reported` opens 「待你處理」, which also lists the reports that fit no bill of this month. The two page through different lists, so an old cursor is dropped. */
export function moneyParamsV4<T extends { tab?: string; cursor?: string }>(params: T): T {
  return params.tab === "needs_reported" ? { ...params, tab: "yours", cursor: undefined } : params;
}

const TONES: Partial<Record<MoneyMonthBill["status"], string>> = { overdue: "danger", reported: "warn", partial: "warn", due_today: "info" };
const Arrow = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const BACK = "m15 5-7 7 7 7", NEXT = "m9 5 7 7-7 7";

/** Brand 4.0 money page (wave4 `r-*`): /m/rent and /m/payments, from the same reads as the 3.0 page. */
export function StaffMoneyV4({ topups, session, month, tab, bills, reports, error, cursor, notice, highlight, changes, leaseEnd, panel, emptyMonth, confirmed, rejectedToast = false, rejectedRetryHref, rejectedHistory, billHistory, proxyAudit, close, billLog, ways = [], monthNote }: StaffMoneyPropsV4) {
  const locale = session.locale, t = makeT(locale), c = moneyPageCopy(locale), summary = moneySummaryCopy(locale), c169 = mgt169Copy(locale), c226 = mgt226Copy(locale), end = leaseEndCopy(locale);
  const ready = bills.state === "ready" ? bills : null, reported = reports.state === "ready" ? reports : null, zone = ready?.timezone ?? reported?.timezone ?? null, today = ready?.today ?? reported?.today;
  const money = (minor: string, currency: string) => moneyLabel(minor, currency, locale), href = (at: string, view: MoneyTab, from?: string) => moneyHref(at, view, from, close);
  const here = href(month, tab, cursor), first = href(month, tab), confirms = can(session, "pay.record"), comma = locale === "zh-TW" ? "，" : ", ";
  // Every time stands in the organization's calendar, as in 3.0; the date without this year.
  const day = (at: string) => zone ? new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at)) : "";
  const clock = (at: string) => zone ? new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at)) : "";
  const short = (at: string) => listDate(day(at), today);

  const attached = reported ? [...reported.attached].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id)) : [];
  const forBill = (bill: MoneyMonthBill) => attached.filter(report => report.billRows.some(row => row.leaseId === bill.leaseId && row.month === month));
  const visible = ready && (tab !== "needs_reported" || reported) ? ready.rows.filter(row => moneyBillMatchesTab(row, tab)) : [];
  // A report stays reachable when its bill is on another page or cannot be read.
  const loose = tab === "yours" && reported ? [...reported.other.map(report => ({ report, other: true })),
    ...attached.filter(report => !visible.some(bill => report.billRows.some(row => row.month === month && row.leaseId === bill.leaseId))).map(report => ({ report, other: false }))] : [];
  const count = (key: MoneyTab) => key === "yours" ? reported?.yourTurn : ready?.counts[moneyReadStatus(key) ?? "all"];
  const nextCursor = (tab === "yours" ? reported : ready)?.nextCursor;

  const lead = [reported && reported.yourTurn > 0 ? translate(c, "pending", { count: reported.yourTurn }) : "", ...(ready ? ready.outstanding.currencies.filter(sum => BigInt(sum.amountMinor) > BigInt(0))
    .map(sum => allMonthsBalance(locale, money(sum.amountMinor, sum.currency), sum.leaseCount)) : [])].filter(Boolean).join(moneyLeadSeparator(locale));
  // MGT-165: the whole month's overdue amount, and only in NT$ (the approved words have no other currency).
  const late = ready && summary && ready.counts.overdue > 0 && ready.overdue?.every(sum => sum.currency === "TWD")
    ? translate(c, "month", { month: Number(month.slice(5)) }) + summary.overdue.replace("{amount}", money(ready.overdue.reduce((sum, item) => sum + BigInt(item.amountMinor), BigInt(0)).toString(), "TWD")).replace("{count}", String(ready.counts.overdue)) : null;

  const status = (bill: MoneyMonthBill): { text: string; tone: string } | null => {
    const view = leaseEnd ? moneyStopPresentation(bill.status, bill.leaseEnd).status : "keep";
    if (view === "stop" && bill.leaseEnd?.stop) return { text: stopLabel(bill.leaseEnd.stop.kind, locale), tone: "mute" };
    if (view === "leaseEnd" && bill.status !== "overdue") return { text: end.leaseEnded, tone: "info" };
    if (bill.status === "stopped" || (bill.status === "reported" && !reported)) return null;
    return { text: c[bill.status], tone: TONES[bill.status] ?? "mute" };
  };
  const Status = ({ bill }: { bill: MoneyMonthBill }) => {
    const words = status(bill), days = bill.status === "overdue" ? elapsedDays(bill.dueDate, bill.propertyToday) : null;
    return words ? <><span className={`b4-st ${words.tone}`}>{words.text}</span>{days ? <span className="num">{locale === "zh-TW" ? ` ${wideListCopy.days.replace("{n}", String(days))}` : `, ${t("i_overdue_days", { days })}`}</span> : null}</> : <>—</>;
  };
  const edited = (report: MoneyMonthReport) => { const at = changes?.edited[report.id]; return at && zone ? translate(c, "editedLine", { date: short(at), time: clock(at) }) : null; };
  // With one report for exactly the amount beside it, that amount already says how much.
  const reportLine = (report: MoneyMonthReport, beside?: { minor: string; currency: string }) => `${beside && beside.minor === report.amountMinor && beside.currency === report.currency ? "" : `${money(report.amountMinor, report.currency)}・`}${edited(report) ?? `${c.tenantReport} ${short(report.submittedAt)}`}${report.bankTransactionId ? `・${c.bank}` : ""}`;
  /** Where the status comes from, one line each: under the status on the computer, under the row's words on the phone. */
  const lines = (bill: MoneyMonthBill, items: MoneyMonthReport[], shown = bill.remainingMinor): ReactNode[] => {
    const rejected = changes?.rejected?.[bill.leaseId], withdrawn = changes?.withdrawn[bill.leaseId];
    return [items.length === 1 ? reportLine(items[0], { minor: shown, currency: bill.currency }) : null,
      !items.length && rejected && zone ? <span data-testid="money-rejected">{fill(c169.rejectedLine, { date: short(rejected) })}</span> : null,
      withdrawn && zone ? <span data-testid="money-withdrawn">{translate(c, "withdrawnLine", { date: short(withdrawn), time: clock(withdrawn) })}</span> : null,
      ...(zone ? proxyAudit?.byLease[bill.leaseId] ?? [] : []).map(row => row.actor_role && row.actor_name ? <span key={row.payment_id} data-testid="proxy-audit">{payConfirmCopy(locale).proxyAudit.replace("{角色}", t(`i_role_${row.actor_role}`))
        .replace("{姓名}", () => displaySampleName(row.actor_name!)).replace("{YYYY-MM-DD HH:mm}", `${day(row.confirmed_at)} ${clock(row.confirmed_at)}`)}</span> : null),
      ...(leaseEnd && moneyStopPresentation(bill.status, bill.leaseEnd).chip ? bill.leaseEnd?.stop?.items ?? [] : []).map((item, n) => <span key={`stop-${n}`} data-testid="money-stop-chip">{end.stoppedBill.replace("{bill}", billName(item.charge, bill.month, locale)).replace("{label}", stopLabel(item.kind, locale))}</span>),
      zone && changes?.rejectedLog?.includes(bill.leaseId) ? <Link className="b4-lk" href={`${here}&rlog=${bill.leaseId}#bill-${bill.leaseId}`} scroll={false} data-focus-key={`${bill.leaseId}:rlog`} data-testid="money-rejected-history-link">{c169.history}</Link> : null,
    ].filter(Boolean);
  };
  const Lines = ({ of }: { of: ReactNode[] }) => of.map((line, n) => <span className="b4-m b4-line" key={n}>{line}</span>);
  const Confirm = ({ report, row = false }: { report: MoneyMonthReport; row?: boolean }) => confirms ? <Link className="b4-btn" href={`${here}&confirm=${encodeURIComponent(report.id)}`} scroll={false} data-focus-key={`${report.id}:confirm`} data-testid="confirm-payment"
    aria-label={[c.confirm, displaySampleName(report.place), displaySampleName(report.tenantName ?? ""), money(report.amountMinor, report.currency)].filter(Boolean).join(" ")} {...(row ? { "data-row-link": "" } : {})}>{c.confirm}</Link> : null;
  // Several reports on one bill: each stands on its own line, with its own button beside it.
  const Several = ({ items, row = false }: { items: MoneyMonthReport[]; row?: boolean }) => items.length < 2 ? null : <div className="b4-reps">{items.map((report, n) => <div className="b4-rep" key={report.id} data-testid="money-report-line">
    <span className="b4-m">{reportLine(report)}</span><Confirm report={report} row={row && n === 0} /></div>)}</div>;
  // The history of a stopped bill opens in a panel, so its lines never stand inside the row.
  const Acts = ({ bill, one }: { bill: MoneyMonthBill; one: boolean }) => leaseEnd ? <leaseEnd.ui.Actions bill={bill} month={month} locale={locale} view={{ ...leaseEnd, history: null }} oneAction={one}
    tenant={displaySampleName(bill.tenantName ?? "")} logHref={`${here}&log=${bill.leaseId}#bill-${bill.leaseId}`} /> : null;
  const marked = (bill: MoneyMonthBill) => highlight === bill.leaseId ? { className: "noti-highlight", "aria-current": "true" as const } : {};
  const who = (tenant: string | null) => displaySampleName(tenant ?? "");

  const phoneRow = (bill: MoneyMonthBill) => {
    const items = forBill(bill), cell = billActionCell(bill, items.length > 0, !!reported, leaseEnd, !!billHistory?.links[bill.leaseId]);
    const shown = leaseEnd?.ui.amount(bill) ?? billShownMinor(bill);
    const received = leaseEnd?.ui.received(bill), part = bill.status !== "stopped" && BigInt(bill.confirmedMinor) > BigInt(0) && BigInt(bill.remainingMinor) > BigInt(0);
    return <li key={bill.leaseId} id={`bill-${bill.leaseId}`} {...marked(bill)} data-testid="money-bill" data-status={bill.status === "reported" && !reported ? undefined : bill.status}>
      <div><b>{displaySampleName(bill.place)}</b><span className="b4-m b4-line">{[who(bill.tenantName), translate(c, "dueDate", { date: listDate(bill.dueDate, bill.propertyToday) }), leaseEnd?.ui.subline(bill, locale)].filter(Boolean).join(comma)}</span>
        <span className="b4-line"><Status bill={bill} /></span>
        {part ? <span className="b4-m b4-line num" data-testid="money-partial-amounts">{translate(c, "partialAmounts", { paid: money(bill.confirmedMinor, bill.currency), balance: money(bill.remainingMinor, bill.currency) })}</span> : null}
        {received ? <span className="b4-m b4-line num" data-testid="money-received-amount">{c.paid} {money(received, bill.currency)}</span> : null}
        <Lines of={lines(bill, items, shown)} />{cell.narrowWaiting ? <span className="b4-m b4-line">{c.waiting}</span> : null}</div>
      <div className="b4-due"><b className="num">{money(shown, bill.currency)}</b>
        {items.length === 1 ? <Confirm report={items[0]} /> : null}<Acts bill={bill} one={false} />{cell.history ? billHistory?.links[bill.leaseId] : null}</div><Several items={items} /></li>;
  };
  const looseTitle = ({ report, other }: typeof loose[number]) => <><b>{other ? c.other : displaySampleName(report.place)}</b><span className="b4-m b4-line">{[other ? displaySampleName(report.place) : "", who(report.tenantName)].filter(Boolean).join(comma)}</span></>;
  const looseStatus = (report: MoneyMonthReport) => <><span className="b4-line"><span className="b4-st warn">{c.reported}</span></span><Lines of={[reportLine(report)]} /></>;

  const total = ready ? filteredMoneyTotal(ready.filteredTotals, tab) : null, wide = locale === "zh-TW" && !!ready?.filteredTotals;
  const figure = (bill: MoneyMonthBill, minor: string, stopped?: string) => <td className="r num">{bill.status !== "stopped" ? money(minor, bill.currency) : stopped ? money(stopped, bill.currency) : "—"}</td>;
  const table = wide ? <div className="v3-wide-only"><table className="b4-tb b4-money-tb" aria-label={brandV3NavigationCopy(locale).money} data-testid="money-wide">
    <thead><tr>{wideListCopy.money.map((label, n) => n === 5 || n === 7 ? null : <th key={label} scope="col" className={[1, 2, 3, 8].includes(n) ? "r" : undefined}>{label}</th>)}</tr></thead>
    <LinkedRows>{loose.map(line => <tr key={line.report.id} data-clickable={confirms ? "" : undefined}><td>{looseTitle(line)}</td>{[0, 1, 2].map(n => <td key={n} className="r">—</td>)}<td>—</td><td>{looseStatus(line.report)}</td><td className="r"><Confirm report={line.report} row /></td></tr>)}
      {visible.map(bill => {
        const items = forBill(bill), cell = billActionCell(bill, items.length > 0, !!reported, leaseEnd, !!billHistory?.links[bill.leaseId]);
        return <tr key={bill.leaseId} id={`bill-${bill.leaseId}`} {...marked(bill)} data-clickable={items.length && confirms ? "" : undefined}>
          <td><b>{displaySampleName(bill.place)}</b><span className="b4-m b4-line">{[who(bill.tenantName), leaseEnd?.ui.subline(bill, locale)].filter(Boolean).join(comma)}</span></td>
          {figure(bill, bill.totalMinor)}{figure(bill, bill.confirmedMinor, leaseEnd?.ui.received(bill))}{figure(bill, bill.remainingMinor)}<td className="num">{listDate(bill.dueDate, bill.propertyToday)}</td>
          {items.length > 1 ? <td colSpan={2}><Status bill={bill} /><Several items={items} row /><Lines of={lines(bill, items)} /></td> : <><td><Status bill={bill} /><Lines of={lines(bill, items)} /></td>
          <td className="r">{cell.wide === "report" ? <div className="b4-due">{items.map(report => <Confirm key={report.id} report={report} row />)}</div> : cell.wide === "lease" ? <Acts bill={bill} one /> : cell.wide === "waiting" ? <span className="b4-m">{c.waiting}</span> : cell.wide === "history" ? billHistory?.links[bill.leaseId] : "—"}</td></>}</tr>;
      })}</LinkedRows>
    {total && total.count > 0 && visible.length ? <tfoot><tr><th scope="row">{wideListCopy.total.replace("{n}", String(total.count))}</th>{[total.due, total.paid, total.remaining].map((sum, n) => <td key={n} className="r num">{money(String(sum), "TWD")}</td>)}<td colSpan={3} /></tr></tfoot> : null}
  </table></div> : null;

  const failed = bills.state !== "ready" && bills.state !== "forbidden", retryHref = failed || (reports.state !== "ready" && reports.state !== "forbidden") ? rejectedToast ? rejectedRetryHref ?? here : undefined : undefined;
  const Failed = ({ what }: { what?: string }) => retryHref ? null : <div className="b4-empty" role="alert" data-testid={what ? "money-reports-unavailable" : "money-bills-unavailable"}><p className="b4-say">{what ? `${what}：` : ""}{c169.readFailed}</p><Link className="b4-btn" href={here}>{c169.retry}</Link></div>;
  const nothing = isMoneySummaryTab(tab) && summary ? summary.emptyMonth.replace("{month}", String(Number(month.slice(5)))) : emptyMonth && ready?.counts.all === 0 ? emptyMonth : t("i_empty");
  const none = visible.length + loose.length === 0 && count(tab) === 0;
  const log = rejectedHistory && visible.some(bill => bill.leaseId === rejectedHistory.leaseId) && changes?.rejectedLog?.includes(rejectedHistory.leaseId) ? rejectedHistory.data : null;
  const stopped = leaseEnd?.history && visible.some(bill => bill.leaseId === leaseEnd.history?.leaseId) ? leaseEnd.history.data : null, logged = billLog ? visible.find(bill => bill.billInvoiceId === billLog.toLowerCase()) : undefined;
  const sheet = (body: ReactNode) => <SheetV4 title={c169.history} close={t("i_close")} back={here}>{body}</SheetV4>;

  return <div className="b4"><div className="b4-region"><section className="b4-money" data-testid="money-v4" data-month={month}>
    {tabsFor(session).some(area => area.id === "money") ? null : <Link className="b4-back b4-phone" href="/m/more"><Arrow d={BACK} />{brandV3NavigationCopy(locale).more}</Link>}
    {notice}
    <div className="b4-money-top">
      <nav className="b4-mth" aria-label={month}>{month === "0001-01" ? null : <Link href={href(adjacentMoneyMonth(month, -1), isMoneySummaryTab(tab) ? "all" : tab)} aria-label={adjacentMoneyMonth(month, -1)}><Arrow d={BACK} /></Link>}
        <b className="num">{translate(c, "month", { month: Number(month.slice(5)) })}</b>{month === "9999-12" ? null : <Link href={href(adjacentMoneyMonth(month, 1), isMoneySummaryTab(tab) ? "all" : tab)} aria-label={adjacentMoneyMonth(month, 1)}><Arrow d={NEXT} /></Link>}</nav>
      {confirmed ? <div className="b4-confirmed">{confirmed}</div> : null}
      {error ? <div className="b4-note danger" role="alert"><p>{errorText(t, error)}</p>{error === "errors.firstBillCustodianMissing" || error === "errors.firstBillDepositReversalRefused" ? null : <Link className="b4-lk" href={first}>{c169.retry}</Link>}</div> : null}
      <header><h1 className="b4-h1">{ready ? translate(c, "headline", { month: Number(month.slice(5)), total: ready.counts.all, paid: ready.counts.paid }) : brandV3NavigationCopy(locale).money}</h1>
        {lead ? <p className="b4-m num" data-testid="money-supporting">{lead}</p> : null}{late ? <p className="b4-st danger num" data-testid="money-late">{late}</p> : null}{ready && (ready.counts.all || !none) ? monthNote?.(null) : null}{topups}</header>
    </div>
    {close && can(session, "month.close") ? <Link className="b4-lk" href={`/m/close?month=${close}`} data-testid="money-to-close">{c.toClose}</Link> : null}
    {confirms || ways.length ? <div className="b4-money-ways">{confirms ? <Link className="b4-lk" href="/m/payments/list">{t("i_nav_inbox")}</Link> : null}
      {ways.map(way => <Link className="b4-lk" key={way.key} href={way.href} data-testid={`money-to-${way.key}`}>{way.label}</Link>)}</div> : null}
    <MoneyRejectReadResult locale={locale} rejectedToast={rejectedToast} retryHref={retryHref} />
    {bills.state === "forbidden" ? <p className="b4-say" role="status" data-testid="money-bills-forbidden">{t("i_forbidden")}</p> : failed ? <Failed /> : null}
    {(ready || bills.state === "forbidden") && reports.state !== "ready" && reports.state !== "forbidden" ? <Failed what={c.yours} /> : null}
    {ready || reported ? <nav className="b4-flt" aria-label={c.status}>{MONEY_FILTERS_V4.filter(item => item.tab !== "yours" || reports.state !== "forbidden").map(item => <Link key={item.tab} href={href(month, item.tab)} aria-current={item.on.includes(tab) ? "page" : undefined} data-testid={`money-tab-${item.label}`}>{c[item.label]} <span className="num">{count(item.tab) ?? "—"}</span></Link>)}</nav> : null}
    {visible.length + loose.length ? <ResponsiveList className="b4-money-list" enabled={wide} wide={table}>
      <ul className={`b4-list${wide ? " v3-narrow-only" : ""}`}>{loose.map(line => <li key={line.report.id} data-testid={line.other ? "money-other" : "money-report-only"}><div>{looseTitle(line)}{looseStatus(line.report)}</div><div className="b4-due"><Confirm report={line.report} /></div></li>)}{visible.map(phoneRow)}</ul></ResponsiveList>
      : none ? monthNote && ready?.counts.all === 0 ? <div data-testid="money-empty">{monthNote(nothing)}</div> : <p data-testid="money-empty">{nothing}</p> : null}
    {cursor !== undefined || nextCursor ? <nav className="b4-money-end">{cursor === undefined ? null : <Link className="b4-lk" href={first}>{c.first}</Link>}{nextCursor ? <Link className="b4-lk" href={href(month, tab, nextCursor)}>{c.next}</Link> : null}</nav> : null}
  </section></div>
    {log ? sheet(log.state !== "ready" ? <p role="alert" data-testid="money-rejected-history-failed">{c169.readFailed}</p> : <><p className="b4-m">{c169.historyLead}</p><ul className="b4-list b4-rlog" data-testid="money-rejected-history">{log.lines.map(line => <li key={line.id} data-report-id={line.id}><div>
      <b>{fill(c169.historyLine, { tenant: who(line.tenant), amount: money(line.amountMinor, line.currency) })}{line.screenshot ? c169.historyShot : ""}</b>
      <span className="b4-line"><span className={`b4-st ${line.same ? "mute" : "danger"}`}>{line.same ? c226.tag : c169.rejectedTag}</span></span>
      <span className="b4-line">{line.same ? <>{c226.recorded}{locale === "zh-TW" ? "：" : ": "}{line.same.payments.map(payment => c226.received(money(payment.amountMinor, line.currency), listDate(payment.paidOn, today), payment.months.map(value => Number(value.slice(5))))).join(locale === "zh-TW" ? "；" : "; ")}</> : line.reason}</span>
      {!line.same && line.lineNote ? <span className="b4-m b4-line" data-testid="money-rejected-line-note">{line.lineNote}</span> : null}
      <span className="b4-m b4-line num">{line.same && line.actor ? `${t(`i_role_${line.actor.role}`)} ${displaySampleName(line.actor.name)}・` : ""}{short(line.at)} {clock(line.at)}</span>
      {line.screenshot ? <ConfirmScreenshot paymentId={line.id} view="history" /> : null}</div></li>)}</ul></>) : null}
    {stopped ? sheet(<LeaseEndHistory data={stopped} locale={locale} />) : null}
    {billHistory?.panel && logged ? sheet(<><p>{displaySampleName(logged.place)}<br /><span className="b4-m">{billName("bill", logged.month, locale)}</span></p>{billHistory.panel}</>) : null}
    {panel ? <div className="b4-money-panel">{panel}</div> : null}
    {proxyAudit?.doneOwner ? <RejectedToast param="proxyDone" testId="proxy-toast" message={ownStatusCopy(locale).proxyDone.replace("{屋主}", () => displaySampleName(proxyAudit.doneOwner!))} /> : null}
    {/* The toasts and the panels keep their 3.0 parts; shell.css gives them the 4.0 look. */}
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/mgt169.css" />
  </div>;
}

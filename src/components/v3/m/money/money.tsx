import React from "react";
import { ResponsiveList } from "../responsive-list";
import { WideMoneyTable } from "./wide-money";
import { billActionCell } from "./action-cell";
import Link from "@/components/link";
import { dictionary, makeT, translate, type Locale } from "../../../../i18n";
import { centerCopy } from "../../../../i18n/lanes/notification-center";
import { allMonthsBalance, moneyLeadSeparator, moneyPageCopy, moneySummaryCopy } from "../../../../i18n/lanes/brand-v3-money";
import { brandV3NavigationCopy, brandV3TodayCopy } from "../../../../i18n/lanes/brand-v3";
import { actionConfirmPayment } from "../../../../server/actions";
import type { MoneyMonthBill, MoneyMonthReport } from "../../../../server/b3-money-month";
import { adjacentMoneyMonth, isMoneySummaryTab, moneyReadStatus, moneyBillMatchesTab, moneyHref as monthHref, type MoneyBills, type MoneyReports, type MoneyTab } from "../../../../server/money-page";
import type { MoneyChangeLines } from "../../../../server/b117-money-lines";
import { formatDate, moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import type { MoneyWay } from "../../../../server/money-ways";
import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { ErrorBanner } from "../../../ui";
import { RoleAvatar } from "../../role-avatar";
import { MonthSwitch } from "../../month-switch";
import { CompletionCheck } from "../../completion-check";
import { WideStatus } from "../wide-status";
import type { LeaseEndView } from "./lease-end";
import { fill, mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { mgt226Copy } from "../../../../i18n/lanes/brand-v3-mgt226";
import { ownStatusCopy } from "../../../../i18n/lanes/brand-v3-own-status";
import { payConfirmCopy } from "../../../../i18n/lanes/brand-v3-pay-confirm";
import type { ProxyMoneyAudit } from "../../../../server/b010-f1-audit";
import { RejectedToast } from "./rejected-toast";
import { MoneyRejectReadResult } from "./reject-feedback";
import { ConfirmScreenshot } from "./screenshot";
import type { RejectedHistory } from "../../../../server/b169-history";
import { ManagerStatusTag } from "../status-tag";

const tabs = ["all", "yours", "overdue", "future", "paid"] as const;
export function MoneyPage({ topups, session, month, tab, bills, reports, error, cursor, notice: landingNotice, highlight, changes, leaseEnd, payConfirm = false, panel = null, emptyMonth = null, confirmed = null, rejectedToast = false, rejectedRetryHref, rejectedHistory = null, billHistory, proxyAudit, close, ways = [], monthNote }: {
  /** MGT-200-AC6: the closing month (YYYY-MM) when 月結 sent staff here: 「前往月結」 goes back to it. */
  close?: string;
  proxyAudit?: ProxyMoneyAudit;
  billHistory?: { links: Record<string, React.ReactNode>; panel?: React.ReactNode };
  session: Session; month: string; tab: MoneyTab; bills: MoneyBills; reports: MoneyReports; error?: string; cursor?: string;
  /** B-064 PLT-43-AC8: a notification landing's line and the bill row (lease) to highlight; absent → unchanged. */
  notice?: React.ReactNode; highlight?: string;
  /** MGT-151-AC7: what is still owed after sent settlements, beside 「未結餘額」 and the same in every month. */
  topups?: React.ReactNode;
  /** B-117 來源 lines: withdrawn per lease (this month's row), edited per pending report. */
  changes?: MoneyChangeLines;
  /** B-124 (lease_end_invoices ON only). */
  leaseEnd?: LeaseEndView;
  /** B-057 S4 (daily_ops_pay_confirm ON): 「確認已繳款」 opens the in-page panel instead of posting at once (MGT-114-AC1). */
  payConfirm?: boolean;
  /** B-057 S4: the open 確認已繳款 panel, rendered after the page. */
  panel?: React.ReactNode;
  /** B-057 S4 (MGT-126-AC6): the line for a month with no bills, e.g. 「11 月沒有應繳的帳單。」 (set with payConfirm). */
  emptyMonth?: string | null;
  /** MGT-232: the links after 「待確認繳款」 that this person gets (moneyWays). */
  ways?: readonly MoneyWay[];
  /** MGT-233-AC6, current month only: the bills that are still to be made, or `instead` when there is nothing to say. */
  monthNote?: (instead: React.ReactNode) => React.ReactNode;
  /** MGT-195-AC2/AC3: the line after confirming a payment in the panel. */
  confirmed?: React.ReactNode;
  /** MGT-169-AC3 (R35-REJ-DONE, set with payConfirm): the one-shot 「此筆回報未通過，租客會在 App 看到原因。」. */
  rejectedToast?: boolean | "same";
  rejectedRetryHref?: string;
  /** MGT-169-AC3 (set with payConfirm): the open row's 看紀錄 of reports that were not accepted (?rlog=<leaseId>). */
  rejectedHistory?: { leaseId: string; data: RejectedHistory } | null;
}) {
  const locale: Locale = session.locale, copy = moneyPageCopy(locale), t = makeT(locale);
  const summaryCopy = moneySummaryCopy(locale);
  const summarySelected = isMoneySummaryTab(tab);
  const monthTab = summarySelected ? "all" : tab;
  const text = (key: keyof typeof copy, vars: Record<string, string | number>) => translate(copy, key, vars);
  const date = (value: string) => formatDate(value, locale, session.calendar, dictionary(locale));
  const moneyHref = (at: string, view: MoneyTab, from?: string) => monthHref(at, view, from, close);
  const returnTo = moneyHref(month, tab);
  const rejectReadFailed = payConfirm && rejectedToast && (bills.state === "unavailable" || reports.state === "unavailable");
  // B-117: 「租客撤回了回報／租客修改了回報・{日期} {時間}」 in the organization calendar, like 「租客回報 {日期}」.
  const zone = bills.state === "ready" ? bills.timezone : reports.state === "ready" ? reports.timezone : null;
  const when = (key: "withdrawnLine" | "editedLine", at: string) => {
    if (!zone) return null;
    const instant = new Date(at);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
    return text(key, { date: date(day), time });
  };
  const edited = (report: MoneyMonthReport) => changes?.edited[report.id] ? when("editedLine", changes.edited[report.id]) : null;
  // MGT-169-AC3: 「回報未通過・{日期}」 (organization calendar) on a row with no pending report; only with payConfirm.
  const rejectedAt = (bill: MoneyMonthBill) => payConfirm && zone && changes?.rejected?.[bill.leaseId] ? changes.rejected[bill.leaseId] : null;
  const historyTime = (at: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone!, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(at)).reduce((parts, p) => ({ ...parts, [p.type]: p.value }), {} as Record<string, string>);
  // R35-REJ-DONE: the temporary 「回報未通過・{日期}」 (until a newer report or payment).
  const rejectedSource = (bill: MoneyMonthBill) => <span className="v3-r169-rejected" data-testid="money-rejected">{rejectedLine(rejectedAt(bill)!)}</span>;
  // MGT-169-AC3 / R10-PAY-SHOT-HIST: the row's 看紀錄 of rejected reports STAYS whenever the lease has one, whatever came
  // after; open (?rlog=), the grey 「未通過」 lines with the reason and the time.
  const c226 = mgt226Copy(locale), role = t;
  const rejectedLog = (bill: MoneyMonthBill) => {
    if (!payConfirm || !zone || !changes?.rejectedLog?.includes(bill.leaseId)) return null;
    return <span className="v3-r169-log">
      <Link className="v3-r169-history-link" href={`${moneyHref(month, tab, cursor)}&rlog=${bill.leaseId}#bill-${bill.leaseId}`} scroll={false}
        data-focus-key={`${bill.leaseId}:rlog`} data-testid="money-rejected-history-link">{mgt169Copy(locale).history}</Link></span>;
  };
  // The lines themselves: on a phone inside the bill's card; in the wide table in a row of their own, because 來源 is a narrow column.
  const rejectedLines = (bill: MoneyMonthBill) => {
    if (!payConfirm || !zone || !changes?.rejectedLog?.includes(bill.leaseId) || rejectedHistory?.leaseId !== bill.leaseId) return null;
    const c169 = mgt169Copy(locale), open = rejectedHistory.data;
    return <span className="v3-r169-log">
      {open ? open.state !== "ready" ? <span className="v3-money-sub" role="status" data-testid="money-rejected-history-failed">{c169.readFailed}</span>
        : <span className="v3-r169-history" data-testid="money-rejected-history"><span className="v3-money-sub">{c169.historyLead}</span>
          {open.lines.map(line => { const t = historyTime(line.at); return <span className="v3-r169-history-line" key={line.id} data-report-id={line.id}>
            {line.screenshot ? <ConfirmScreenshot paymentId={line.id} view="history" /> : null}
            <b>{fill(c169.historyLine, { tenant: displaySampleName(line.tenant ?? ""), amount: moneyLabel(line.amountMinor, line.currency, locale) })}{line.screenshot ? c169.historyShot : ""}</b>{" "}
            {line.same ? <ManagerStatusTag status="已撤回" data-testid="money-same-tag">{c226.tag}</ManagerStatusTag> : <ManagerStatusTag status="未通過" data-testid="money-rejected-tag">{c169.rejectedTag}</ManagerStatusTag>}
            {line.same ? <span className="v3-money-sub" data-testid="money-same-payments">{c226.recorded}{locale === "zh-TW" ? "：" : ": "}{line.same.payments.map(payment => c226.received(moneyLabel(payment.amountMinor, line.currency, locale), date(payment.paidOn), payment.months.map(month => Number(month.slice(5))))).join(locale === "zh-TW" ? "；" : "; ")}</span>
              : <span className="v3-money-sub" data-testid="money-rejected-reason">{line.reason}</span>}
            {!line.same && line.lineNote ? <span className="v3-money-sub" data-testid="money-rejected-line-note">{line.lineNote}</span> : null}
            <span className="v3-money-sub">{line.same && line.actor ? `${role(`i_role_${line.actor.role}`)} ${displaySampleName(line.actor.name)}・` : ""}{`${t.month}/${t.day} ${t.hour}:${t.minute}`}</span></span>; })}</span> : null}
    </span>;
  };
  const rejectedLine = (at: string) => fill(mgt169Copy(locale).rejectedLine, { date: date(new Intl.DateTimeFormat("en-CA", { timeZone: zone!, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at))) });
  const proxySource = (bill: MoneyMonthBill) => zone && proxyAudit?.byLease[bill.leaseId]?.map(row => {
    if (!row.actor_role || !row.actor_name) return null;
    const instant = new Date(row.confirmed_at);
    const stamp = new Intl.DateTimeFormat("en-CA", {timeZone: zone, year:"numeric", month:"2-digit", day:"2-digit"}).format(instant)
      + " " + new Intl.DateTimeFormat("en-GB", {timeZone: zone, hour:"2-digit", minute:"2-digit", hourCycle:"h23"}).format(instant);
    const label = payConfirmCopy(locale).proxyAudit.replace("{角色}", t(`i_role_${row.actor_role}`))
      .replace("{姓名}", displaySampleName(row.actor_name)).replace("{YYYY-MM-DD HH:mm}", stamp);
    return <span className="v3-money-sub" key={row.payment_id} data-testid="proxy-audit">{label}</span>;
  });
  const wide = !panel && locale === "zh-TW" && bills.state === "ready" && bills.filteredTotals !== undefined;
  const primary = tab === "yours" ? reports : bills;
  const nextCursor = primary.state === "ready" ? primary.nextCursor : null;
  const reportReady = reports.state === "ready";
  const attached = reportReady ? [...reports.attached].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id)) : [];
  const forBill = (bill: MoneyMonthBill) => attached.filter(report => report.billRows.some(target => target.leaseId === bill.leaseId && target.month === month));
  const count = (key: MoneyTab) => key === "yours" ? reportReady ? reports.yourTurn : undefined
    : key === "needs_reported" && !reportReady ? undefined
    : bills.state === "ready" ? bills.counts[moneyReadStatus(key) ?? "all"] : undefined;
  const visible = bills.state === "ready" && (tab !== "needs_reported" || reportReady) ? bills.rows.filter(row => moneyBillMatchesTab(row, tab)) : [];
  // MGT-165: the count and amount describe the whole month, never just this keyset page.
  // Only the approved NT$ amount frame is available; do not relabel or combine other currencies.
  const overdueAmount = bills.state === "ready" && bills.overdue && bills.overdue.every(item => item.currency === "TWD")
    ? moneyLabel(bills.overdue.reduce((total, item) => total + BigInt(item.amountMinor), BigInt(0)).toString(), "TWD", locale) : null;
  const unmatched = tab === "yours" ? attached.filter(report => !visible.some(bill => report.billRows.some(target => target.month === month && target.leaseId === bill.leaseId))) : [];
  // Empty means nothing is displayed: B-124 stopped-only rows are shown but never counted (payment review 2 NIT).
  const displayed = visible.length + unmatched.length + (tab === "yours" && reportReady ? reports.other.length : 0);
  const supporting = [reportReady && reports.yourTurn > 0 ? text("pending", { count: reports.yourTurn }) : "",
    ...(bills.state === "ready" ? bills.outstanding.currencies.filter(value => BigInt(value.amountMinor) > BigInt(0)).map(value =>
      allMonthsBalance(locale, moneyLabel(value.amountMinor, value.currency, locale), value.leaseCount)) : []),
  ].filter(Boolean).join(moneyLeadSeparator(locale));
  const notice = (kind: "bills" | "reports", state: MoneyBills["state"]) => state === "ready" || (state === "unavailable" && rejectReadFailed) ? null :
    <p className="v3-money-notice" role="status" data-testid={`money-${kind}-${state}`}>
      {kind === "bills" ? copy.due : copy.turn}・{state === "forbidden" ? t("i_forbidden") : centerCopy(locale).unknown}
      {state !== "forbidden" && <>・<Link href={returnTo}>{brandV3TodayCopy(locale).retry}</Link></>}
    </p>;
  const reportDetails = (report: MoneyMonthReport) => <div className="v3-money-report" key={report.id} data-report-id={report.id}>
    <span>{moneyLabel(report.amountMinor, report.currency, locale)}・{edited(report) ?? <>{copy.tenantReport} {bills.state === "ready" ? date(new Intl.DateTimeFormat("en-CA", { timeZone: bills.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(report.submittedAt))) : ""}</>}</span>
    <span className="v3-money-turn"><RoleAvatar role="m" locale={locale} decorative /><span>{copy.yours}</span>
      {can(session, "pay.record") && (payConfirm ? <Link data-focus-key={`${report.id}:confirm`} className="btn o" href={`${moneyHref(month, tab, cursor)}&confirm=${encodeURIComponent(report.id)}`} scroll={false}
        data-testid="confirm-payment">{copy.confirm}</Link> : <form action={actionConfirmPayment}>
        <input type="hidden" name="paymentId" value={report.id} />
        <input type="hidden" name="returnTo" value={returnTo} />
        <button data-focus-key={`${report.id}:confirm`} type="submit" className="btn o" data-testid="confirm-payment">{copy.confirm}</button>
      </form>)}
    </span>
  </div>;
  const reportRow = (report: MoneyMonthReport, other: boolean) => <tr key={report.id} data-testid={other ? "money-other" : "money-report-only"}>
    <td><strong>{other ? copy.other : displaySampleName(report.place)}</strong><span className="v3-money-sub">{other && `${displaySampleName(report.place)}・`}{displaySampleName(report.tenantName ?? "")}</span></td>
    <td data-label={copy.due}>—</td><td data-label={copy.status}>{copy.reported}</td>
    <td data-label={copy.source}>{edited(report) ?? copy.tenantReport}{report.bankTransactionId ? `・${copy.bank}` : ""}</td>
    <td data-label={copy.turn}>{reportDetails(report)}</td>
  </tr>;
  const anyBill = bills.state === "ready" && bills.counts.all > 0, noBill = bills.state === "ready" && bills.counts.all === 0;
  const nothing = (summarySelected && summaryCopy ? summaryCopy.emptyMonth.replace("{month}", String(Number(month.slice(5)))) : emptyMonth) ?? (count(tab) === 0 && displayed === 0 ? t("i_empty") : null);
  const inbox = can(session, "pay.record") && <Link href="/m/payments/list">{t("i_nav_inbox")}</Link>;
  return <div className="v3-money" data-testid="money-v3" data-month={month}>
    {landingNotice}
    {proxyAudit?.doneOwner && <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/mgt169.css" />
      <RejectedToast param="proxyDone" testId="proxy-toast" message={ownStatusCopy(locale).proxyDone.replace("{屋主}", displaySampleName(proxyAudit.doneOwner))} />
    </>}
    <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money}</span>
      <MonthSwitch month={month} locale={locale}
        previous={month !== "0001-01" && <Link href={moneyHref(adjacentMoneyMonth(month, -1), monthTab)} aria-label={adjacentMoneyMonth(month, -1)}>‹</Link>}
        next={month !== "9999-12" && <Link href={moneyHref(adjacentMoneyMonth(month, 1), monthTab)} aria-label={adjacentMoneyMonth(month, 1)}>›</Link>} />
    </div>
    {confirmed}
    <ErrorBanner t={t} error={error} />
    {error && error !== "errors.firstBillCustodianMissing" && error !== "errors.firstBillDepositReversalRefused" && <Link href={returnTo}>{brandV3TodayCopy(locale).retry}</Link>}
    {close && can(session, "month.close") && <Link href={`/m/close?month=${close}`} data-testid="money-to-close">{copy.toClose}</Link>}
    {ways.length ? <div className="v3-money-ways">{inbox}{ways.map(way => <Link key={way.key} href={way.href} data-testid={`money-to-${way.key}`}>{way.label}</Link>)}</div> : inbox}
    <header className="v3-money-lead"><h1>{bills.state === "ready"
      ? text("headline", { month: Number(month.slice(5)), total: bills.counts.all, paid: bills.counts.paid })
      : brandV3NavigationCopy(locale).money}</h1>{supporting && <p data-testid="money-supporting">{supporting}</p>}{anyBill && monthNote?.(null)}{topups}</header>
    {summaryCopy && bills.state === "ready" && <form className="v3-money-summary" action="/m/payments" method="get" role="group" aria-label={summaryCopy.group}>
      <input type="hidden" name="month" value={month} />{close && <input type="hidden" name="close" value={close} />}
      {(["overdue", "reported", "due_today"] as const).filter(state => state === "reported" ? reportReady : state === "overdue" ? overdueAmount !== null : bills.counts.due_today > 0 || tab === "needs_due_today").map(state => {
        const selected = tab === `needs_${state}`;
        const label = summaryCopy[state].replace("{amount}", overdueAmount ?? "").replace("{count}", String(bills.counts[state]));
        const separator = label.indexOf(" ");
        // The late amount is the shown month's. The month stands outside the label, which is cut at its first space.
        const of = state === "overdue" ? text("month", { month: Number(month.slice(5)) }) : "";
        return <button key={state} type="submit" name="tab" value={selected ? "all" : `needs_${state}`} aria-pressed={selected}
          className={`v3-money-summary-${state}`} data-testid={`money-summary-${state}`}>
          <span>{of + label.slice(0, separator)}</span>{" "}<b>{label.slice(separator + 1)}</b>
        </button>;
      })}
    </form>}
    {notice("bills", bills.state)}{reports.state !== "forbidden" && notice("reports", reports.state)}
    {payConfirm && <MoneyRejectReadResult locale={locale} rejectedToast={rejectedToast}
      retryHref={rejectReadFailed ? rejectedRetryHref ?? moneyHref(month, tab, cursor) : undefined} />}
    <ResponsiveList as="section" className="card v3-money-card" enabled={wide}
      before={<nav className="v3-money-tabs" aria-label={copy.status}>{tabs.filter(key => key !== "yours" || reports.state !== "forbidden").map(key =>
        <Link key={key} href={moneyHref(month, key)} aria-current={key === tab ? "page" : undefined} data-testid={`money-tab-${key}`}>
          {copy[key]} <span>{count(key) ?? "—"}</span>
        </Link>)}</nav>}
      wide={wide && <WideMoneyTable rows={visible} totals={bills.state === "ready" ? bills.filteredTotals : undefined}
        month={month} tab={tab} cursor={cursor} close={close} reportsReady={reportReady} forBill={forBill} highlight={highlight} linkConfirm={payConfirm && can(session, "pay.record")}
        extraReports={[...(tab === "yours" && reportReady ? reports.other : []), ...unmatched]}
        status={bill => leaseEnd?.ui.status(bill, locale)}
        leaseEnd={leaseEnd}
        billAction={bill => leaseEnd ? <leaseEnd.ui.Actions bill={bill} month={month} locale={locale} view={leaseEnd} oneAction
          tenant={displaySampleName(bill.tenantName ?? "")} logHref={`${moneyHref(month, tab, cursor)}&log=${bill.leaseId}#bill-${bill.leaseId}`} /> : null}
        historyAction={bill => billHistory?.links[bill.leaseId]} below={rejectedLines}
        action={report => !can(session, "pay.record") ? null : payConfirm ? <Link data-focus-key={`${report.id}:confirm`} className="btn o" href={`${moneyHref(month, tab, cursor)}&confirm=${encodeURIComponent(report.id)}`} scroll={false}>{copy.confirm}</Link>
          : <form action={actionConfirmPayment}><input type="hidden" name="paymentId" value={report.id} /><input type="hidden" name="returnTo" value={returnTo} /><button data-focus-key={`${report.id}:confirm`} className="btn o" type="submit">{copy.confirm}</button></form>}
        source={(bill, items) => <>{items.length ? (items.map(edited).find(Boolean) ?? copy.tenantReport) : rejectedAt(bill) ? rejectedSource(bill) : proxyAudit?.byLease[bill.leaseId]?.length ? null : "—"}
          {items.some(item => item.bankTransactionId) ? `・${copy.bank}` : ""}
          {changes?.withdrawn[bill.leaseId] && <span className="v3-money-sub">{when("withdrawnLine", changes.withdrawn[bill.leaseId])}</span>}
          {rejectedLog(bill)}{proxySource(bill)}
          {leaseEnd && <div className="v3-wide-stop-notes"><leaseEnd.ui.Chip bill={bill} locale={locale} /></div>}</>} />}
      after={<>
      {(cursor !== undefined || nextCursor) && <nav className="v3-money-paging">
        {cursor !== undefined && <Link href={returnTo}>{copy.first}</Link>}
        {nextCursor && <Link href={moneyHref(month, tab, nextCursor)}>{copy.next}</Link>}
      </nav>}
      {/* MGT-126-AC6 (Round 10 batch 4 Q55, with daily_ops_pay_confirm): a month with no bills says so, with no button. */}
      {noBill && monthNote ? <div className="v3-money-notice" data-testid="money-empty-month">{monthNote(nothing)}</div>
        : summarySelected && summaryCopy && count(tab) === 0 && displayed === 0
        ? <p className="v3-money-notice" data-testid="money-empty-month">{summaryCopy.emptyMonth.replace("{month}", String(Number(month.slice(5))))}</p>
        : emptyMonth && bills.state === "ready" && bills.counts.all === 0
        ? <p className="v3-money-notice" data-testid="money-empty-month">{emptyMonth}</p>
        : count(tab) === 0 && displayed === 0 && <p className="v3-money-notice" data-testid="money-empty">{t("i_empty")}</p>}
      </>}>
      <table className={`v3-money-table${wide ? " v3-narrow-only" : ""}`}><thead><tr>{[copy.property, copy.due, copy.status, copy.source, copy.turn].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>
          {tab === "yours" && reportReady && reports.other.map(report => reportRow(report, true))}
          {visible.map(bill => {
            const items = forBill(bill);
            const tenant = displaySampleName(bill.tenantName ?? "");
            const subline = leaseEnd?.ui.subline(bill, locale), received = leaseEnd?.ui.received(bill);
            const historyLink = billHistory?.links[bill.leaseId];
            const cell = billActionCell(bill, items.length > 0, reportReady, leaseEnd, !!historyLink);
            return <tr key={bill.leaseId} id={`bill-${bill.leaseId}`} {...(highlight === bill.leaseId ? { className: "noti-highlight", "aria-current": "true" as const } : {})} data-testid="money-bill" data-status={bill.status === "reported" && !reportReady ? undefined : bill.status}>
              <td><strong>{displaySampleName(bill.place)}</strong><span className="v3-money-sub">
                {tenant && `${tenant}・`}<span className="v3-money-due-date">{text("dueDate", { date: date(bill.dueDate) })}</span>{subline && `・${subline}`}
              </span></td>
              <td data-label={copy.due} className="v3-money-amount">{moneyLabel(leaseEnd?.ui.amount(bill) ?? (bill.status === "paid" || bill.status === "settled" ? bill.totalMinor : bill.remainingMinor), bill.currency, locale)}</td>
              <td data-label={copy.status}>{leaseEnd?.ui.status(bill, locale) ?? (bill.status === "stopped" ? null : bill.status === "reported" && !reportReady ? <span className="v3-money-status">—</span> : <WideStatus status={bill.status}>{bill.status === "paid" && <CompletionCheck />}{copy[bill.status]}</WideStatus>)}{leaseEnd && <leaseEnd.ui.Chip bill={bill} locale={locale} />}{bill.status !== "stopped" && BigInt(bill.confirmedMinor) > BigInt(0) && BigInt(bill.remainingMinor) > BigInt(0) &&
                <span className="v3-money-sub" data-testid="money-partial-amounts">{text("partialAmounts", {
                  paid: moneyLabel(bill.confirmedMinor, bill.currency, locale), balance: moneyLabel(bill.remainingMinor, bill.currency, locale),
                })}</span>}{received && <span className="v3-money-sub" data-testid="money-received-amount">{copy.paid} {moneyLabel(received, bill.currency, locale)}</span>}</td>
              {/* B-117 AC9b: the reader (app.b117_withdrawn_notices) alone decides suppression (a later report for this row, or 7
                  days); an earlier report still pending on the row keeps its own line and the notice shows beside it. */}
              <td data-label={copy.source}>{items.length ? (items.map(edited).find(Boolean) ?? copy.tenantReport) : rejectedAt(bill) ? rejectedSource(bill) : changes?.withdrawn[bill.leaseId] || proxyAudit?.byLease[bill.leaseId]?.length ? null : "—"}
                {items.some(item => item.bankTransactionId) ? `・${copy.bank}` : ""}
                {changes?.withdrawn[bill.leaseId] ? <span className={items.length ? "v3-money-sub" : undefined} data-testid="money-withdrawn">{when("withdrawnLine", changes.withdrawn[bill.leaseId])}</span> : null}{rejectedLog(bill)}{rejectedLines(bill)}{proxySource(bill)}</td>
              <td data-label={copy.turn}>{items.map(reportDetails)}{cell.narrowWaiting &&
                <span className="v3-money-turn"><RoleAvatar role="t" locale={locale} decorative /><span>{copy.waiting}</span></span>}
                {leaseEnd && <leaseEnd.ui.Actions bill={bill} month={month} locale={locale} view={leaseEnd} tenant={tenant}
                  logHref={`${moneyHref(month, tab, cursor)}&log=${bill.leaseId}#bill-${bill.leaseId}`} />}{cell.history && historyLink}</td>
            </tr>;
          })}
          {/* A visible report remains accessible when its bill is on another page or cannot be read. */}
          {unmatched.map(report => reportRow(report, false))}
        </tbody>
      </table>
    </ResponsiveList>
    {billHistory?.panel}
    {panel}
    {payConfirm && ((changes?.rejected && Object.keys(changes.rejected).length > 0) || (changes?.rejectedLog?.length ?? 0) > 0) ? <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/mgt169.css" /></> : null}
  </div>;
}

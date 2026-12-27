import { openScreenshot, screenshotsEnabledForOrg } from "../../../../server/b086-screenshots";
import { ConfirmScreenshot } from "./screenshot";
import React, { Suspense } from "react";
import { redirect } from "next/navigation";
import { readMoneyPage, moneyHref as monthHref, validMoneyMonth, moneyTab, moneyBillMatchesTab, type MoneyParams } from "../../../../server/money-page";
import { canReadStops, canStopBills, leaseEndReadForOrg, stopHistory } from "../../../../server/b124-lease-end";
import { manualRemindersEnabled } from "../../../../server/manual-reminders";
import { isUuid } from "../../../../server/repair-rules";
import type { Session } from "../../../../server/types";
import { MoneyPage } from "./money";
import { OpenTopupLine } from "./open-topups";
import { openTopups } from "../../../../server/open-topups";
import { leaseEndUi } from "./lease-end";
import { NotificationContextLine, NotificationStyles } from "../../notifications/notifications";
import { fromNotification, readNotificationContext } from "../../../../lib/notification-context";
import { actionConfirmPayment } from "../../../../server/actions";
import { brandPayConfirm, type PayConfirmPanel } from "../../../../server/b057-pay-confirm";
import { dailyOpsPayConfirmEnabledForOrg } from "../../../../server/b057-daily-ops-flags";
import { proxyMoneyAudit } from "../../../../server/b010-f1-audit";
import { FlowError } from "../../../../server/errors";
import { MoneyLoading, PayConfirmDrawer, moneyConfirmBannerError } from "./confirm-panel";
import { payConfirmCopy } from "../../../../i18n/lanes/brand-v3-pay-confirm";
import { quietRejectAvailable } from "../../../../server/b169-reject";
import { rejectedReportHistory, type RejectedHistory } from "../../../../server/b169-history";
import { MoneyRejectFeedback } from "./reject-feedback";
import { confirmedPayment } from "../../../../server/mgt195-after-confirm";
import { ConfirmedLine } from "./confirmed-line";
import { paymentLineNotes } from "../../../../server/line/staff-note";
import { moneyWays } from "../../../../server/money-ways";
import { companySwitchOn } from "../../../../server/company-switches";
import { MonthNote } from "./month-note";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { moneyParamsV4, StaffMoneyV4 } from "../../../v4/staff-money";

export const MONEY_SUSPENSE_KEY_PARAMS = [
  "month", "tab", "close", "cursor", "confirm", "error", "rlog", "log", "billLog", "billAfter", "bill", "confirmed", "via", "nk", "nt", "nz",
] as const;
// One-shot toasts remove these flags in place, so the list must keep its current boundary.
export const MONEY_SUSPENSE_KEY_EXCLUDED_PARAMS = ["done", "proxyDone"] as const;

type Params = MoneyParams & Partial<Record<(typeof MONEY_SUSPENSE_KEY_PARAMS | typeof MONEY_SUSPENSE_KEY_EXCLUDED_PARAMS)[number], string>>;

/** B-057 S4: a 403 from the panel reader is its no-permission state; anything else its read error. */
function settle(read: Promise<PayConfirmPanel>): Promise<PayConfirmPanel> {
  return read.catch(error => error instanceof FlowError && error.key === "errors.forbidden" ? { state: "forbidden" as const } : { state: "unavailable" as const });
}

/** The brand_v3 money month page. With daily_ops_pay_confirm OFF (or a failed lookup) it is exactly today's page. */
export async function MoneyMonthPage({ session, params }: { session: Session; params: Params }) {
  if (!(await dailyOpsPayConfirmEnabledForOrg(session.orgId))) return MoneyMonthBody({ session, params, payConfirm: false });
  // Next can supply arrays for repeated parameters. Use the same first value for the key and the body.
  const bodyParams = { ...params };
  for (const name of MONEY_SUSPENSE_KEY_PARAMS) {
    const value = params[name];
    if (Array.isArray(value)) bodyParams[name] = value[0];
  }
  // A missing value (null) and an empty one ("") render differently (e.g. cursor="" shows 第一頁), so they key differently.
  const key = JSON.stringify(MONEY_SUSPENSE_KEY_PARAMS.map(name => bodyParams[name] ?? null));
  // B-057 S4 (MGT-112-AC7 / MGT-114-AC7): the skeleton while the month loads, then the panel-enabled page.
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/ops-list.css" /><link rel="stylesheet" href="/brand/v3/ops-drawer.css" />
    <MoneyRejectFeedback locale={session.locale}>
      <Suspense key={key} fallback={<MoneyLoading label={payConfirmCopy(session.locale).title} />}>
        <MoneyMonthBody session={session} params={bodyParams} payConfirm />
      </Suspense>
    </MoneyRejectFeedback></>;
}

async function MoneyMonthBody({ session, params: given, payConfirm }: { session: Session; params: Params; payConfirm: boolean }) {
  // Brand 4.0 draws the same reads. Its panels need daily_ops_pay_confirm; without it the 3.0 page stays.
  const v4 = payConfirm && await pageBrandV4(session.orgId);
  const params = v4 ? moneyParamsV4(given) : given;
  // MGT-200-AC6: every link here keeps the month 月結 sent staff from.
  const close = params.close !== undefined && validMoneyMonth(params.close) ? params.close : undefined;
  const moneyHref = (month: string, tab: Parameters<typeof monthHref>[1], cursor?: string) => monthHref(month, tab, cursor, close);
  // B-124 (lease_end_invoices): ONE flag decision per request. Both readers and the renderer
  // use it, so ON-shaped rows never meet an OFF renderer (payment review 2 SHOULD: an unlabeled NT$0 stopped row).
  // OFF leaves out what ended leases still owe, so after a failed lookup neither list is read: both show their read failure.
  let flag = false, unread: { bills: () => Promise<never>; reports: () => Promise<never> } | undefined;
  try { flag = await leaseEndReadForOrg(session.orgId); }
  catch (error) { const fail = () => Promise.reject(error); unread = { bills: fail, reports: fail }; }
  // MGT-169-AC3 (with daily_ops_pay_confirm): the 來源 line 「回報未通過・{日期}」 needs the rejected-report read.
  const [data, open] = await Promise.all([readMoneyPage(session, params, { leaseEnd: flag, ...(payConfirm ? { rejected: true } : {}), ...unread }),
    openTopups(session)]);
  if (data.elsewhere) redirect(data.elsewhere);
  // B-064 PLT-43-AC8 (via=n only): the money-month parent of a staff payment or rent notification: the line and the
  // bill row (lease) highlighted. Without via=n nothing changes.
  const query = params as MoneyParams & Record<string, string | string[] | undefined>;
  const landing = fromNotification(query) ? {
    notice: <><NotificationStyles /><NotificationContextLine context={readNotificationContext(query)} locale={session.locale} now={new Date()} /></>,
    highlight: typeof query.bill === "string" && isUuid(query.bill) ? query.bill.toLowerCase() : undefined,
  } : undefined;
  // B-124: the labels, actions and 看紀錄; OFF renders today's page.
  const on = flag && data.bills.state === "ready" && data.bills.rows.some(row => row.leaseEnd);
  const log = on && typeof params.log === "string" && isUuid(params.log) ? params.log : null;
  const leaseEnd = on ? {
    // 寄提醒 is optional: a viewer without tenants.contact (or a failed lookup) simply gets no link (Codex code r1 #3).
    ui: leaseEndUi, canStop: canStopBills(session), canRead: canReadStops(session), remind: await manualRemindersEnabled(session).catch(() => false),
    history: log ? { leaseId: log, data: await stopHistory(session, log, data.month) } : null,
  } : undefined;
  // MGT-244-AC5: the bill shows who recorded the payment even without the tenant-report panel.
  const proxyDone = payConfirm && params.proxyDone && isUuid(params.proxyDone) ? params.proxyDone : undefined;
  const leases = data.bills.state === "ready" ? data.bills.rows.map(row => row.leaseId) : [];
  const proxyAudit = (leases.length || proxyDone) && (payConfirm || await companySwitchOn(session.orgId, "payment_results_v2").catch(() => false))
    ? await proxyMoneyAudit(session, leases, data.month, proxyDone) : undefined;
  // B-057 S4 (daily_ops_pay_confirm ON only): the 確認已繳款 panel for ?confirm=, and the empty-month line.
  let bannerError = moneyConfirmBannerError(session, undefined, params.error);
  let ops: { payConfirm: true; panel: React.ReactNode; emptyMonth: string; confirmed?: React.ReactNode; rejectedToast: boolean | "same"; rejectedRetryHref?: string;
    rejectedHistory: { leaseId: string; data: RejectedHistory } | null } | null = null;
  if (payConfirm) {
    let panel: React.ReactNode = null;
    if (params.confirm && isUuid(params.confirm)) {
      const closeHref = moneyHref(data.month, data.tab, data.cursor);
      const confirmedPanel = await settle(brandPayConfirm(session, params.confirm));
      bannerError = moneyConfirmBannerError(session, confirmedPanel, params.error);
      let screenshot: React.ReactNode;
      if (confirmedPanel.state === "ready" && confirmedPanel.status === "submitted" && await screenshotsEnabledForOrg(session.orgId)) {
        // Existing authorized reader distinguishes no attachment from a storage failure. Never query raw asset tables.
        const attached = await openScreenshot(session, { paymentId: confirmedPanel.id, view: "confirm" }).then(file => file !== null).catch(() => true);
        if (attached) screenshot = <ConfirmScreenshot key={confirmedPanel.id} paymentId={confirmedPanel.id} />;
      }
      // MGT-169 (P56): 「不通過」 only where the quiet rejection can succeed (also with payment_results_v2 ON; a failed lookup hides it).
      const rejectable = confirmedPanel.state === "ready" && confirmedPanel.status === "submitted" && await quietRejectAvailable(session.orgId);
      const lineNote = confirmedPanel.state === "ready" && (confirmedPanel.status === "confirmed" || confirmedPanel.status === "rejected")
        ? (await paymentLineNotes(session, [confirmedPanel.id])).get(confirmedPanel.id) : undefined;
      panel = <PayConfirmDrawer lineNote={lineNote} error={params.error} screenshot={screenshot} session={session} panel={confirmedPanel} closeHref={closeHref}
        retryHref={`${closeHref}&confirm=${encodeURIComponent(params.confirm)}`} returnTo={moneyHref(data.month, data.tab)} action={actionConfirmPayment}
        reject={rejectable ? { doneHref: `${closeHref}&done=rejected` } : undefined} sameHref={`${closeHref}&done=same`} />;
    }
    // MGT-195-AC2/AC3: the payment this person has just confirmed.
    const confirmedId = params.confirmed ?? proxyDone;
    const confirmed = confirmedId ? await confirmedPayment(session, confirmedId) : null;
    const confirmedNote = confirmed && confirmedId ? (await paymentLineNotes(session, [confirmedId])).get(confirmedId.toLowerCase()) : undefined;
    ops = { payConfirm: true, panel,
      ...(confirmed ? { confirmed: <ConfirmedLine payment={confirmed} locale={session.locale} lineNote={confirmedNote} proxied={params.confirmed === undefined} /> } : {}), emptyMonth: payConfirmCopy(session.locale).emptyMonth.replace("{月}", String(Number(data.month.slice(5)))),
      rejectedToast: params.done === "same" ? "same" : params.done === "rejected",
      // An unavailable reports read can fall back to the all tab. Retry the requested view instead.
      ...(params.done === "rejected" || params.done === "same" ? { rejectedRetryHref: moneyHref(data.month, moneyTab(params.tab), params.cursor) } : {}),
      // MGT-169-AC3: the 看紀錄 of a row's reports that were not accepted, read only for ?rlog=<leaseId>.
      rejectedHistory: params.rlog && isUuid(params.rlog) ? { leaseId: params.rlog.toLowerCase(), data: await rejectedReportHistory(session, params.rlog, data.month) } : null };
  }
  let billHistory: { links: Record<string, React.ReactNode>; panel?: React.ReactNode } | undefined;
  if (data.markedInvoices?.size && data.bills.state === "ready") {
    const { BillHistoryLink, BillHistoryPanel, LoadedBillHistory } = await import("./bill-history");
    const { billActionCell } = await import("./action-cell");
    const { billName } = await import("./lease-end");
    const { displaySampleName } = await import("../../../../server/sandbox-data");
    const { parseRecordHistoryAfter } = await import("../../../../server/b076-record-history");
    const links: Record<string, React.ReactNode> = {};
    const closeHref = moneyHref(data.month, data.tab, data.cursor);
    let historyPanel: React.ReactNode;
    const reportReady = data.reports.state === "ready";
    for (const row of data.bills.rows) {
      const id = row.billInvoiceId;
      if (!id || !data.markedInvoices.has(id) || !moneyBillMatchesTab(row, data.tab)) continue;
      if (data.tab === "needs_reported" && !reportReady) continue;
      const hasReports = data.reports.state === "ready" && data.reports.attached.some(report =>
        report.billRows.some(target => target.leaseId === row.leaseId && target.month === data.month));
      if (!billActionCell(row, hasReports, reportReady, leaseEnd, true).history) continue;
      const historyHref = `${closeHref}&billLog=${id}`;
      if (typeof params.billLog === "string" && params.billLog.toLowerCase() === id) {
        const props = { session, invoiceId: id, place: displaySampleName(row.place), bill: billName("bill", row.month, session.locale),
          closeHref, historyHref, after: parseRecordHistoryAfter(params.billAfter) };
        historyPanel = <Suspense key={`${id}:${props.after ?? ""}`} fallback={<BillHistoryPanel {...props} data={{ state: "loading" }} />}>
          <LoadedBillHistory {...props} /></Suspense>;
      }
      links[row.leaseId] = <BillHistoryLink key={id} locale={session.locale} invoiceId={id} href={historyHref} />;
    }
    billHistory = { links, panel: historyPanel };
  }
  const { markedInvoices: _markedInvoices, ...pageData } = proxyAudit ? { ...data, proxyAudit } : data;
  void _markedInvoices;
  const ways = await moneyWays(session, data.month, moneyHref(data.month, data.tab));
  const topups = open.state === "ready" && open.rows.length > 0 || open.state === "unavailable" ? <OpenTopupLine open={open} locale={session.locale} retryHref={moneyHref(data.month, data.tab, data.cursor)} linkClass={ops && v4 ? "b4-lk" : undefined} /> : undefined;
  // MGT-233-AC6: only the current month, and only with billing_previews. Apart from the list, so that the list never waits.
  const { bills } = data, noteOn = await companySwitchOn(session.orgId, "billing_previews").catch(() => false) && bills.state === "ready" && bills.today.slice(0, 7) === data.month;
  const note = noteOn ? { monthNote: (instead: React.ReactNode) => <Suspense fallback={instead}>
    <MonthNote session={session} month={data.month} anyBill={bills.counts.all > 0} instead={instead} link={ops && v4 ? "b4-lk" : undefined} /></Suspense> } : {};
  const page = ops && v4
    ? <StaffMoneyV4 {...(topups ? { topups } : {})} session={session} {...pageData} {...(ways.length ? { ways } : {})} {...note} {...(close ? { close } : {})} error={bannerError} notice={landing?.notice} highlight={landing?.highlight} leaseEnd={leaseEnd} {...(billHistory ? { billHistory } : {})} {...ops} billLog={params.billLog} />
    : ops
    ? <MoneyPage {...(topups ? { topups } : {})} session={session} {...pageData} {...(ways.length ? { ways } : {})} {...note} {...(close ? { close } : {})} error={bannerError} notice={landing?.notice} highlight={landing?.highlight} leaseEnd={leaseEnd} {...(billHistory ? { billHistory } : {})} {...ops} />
    : <MoneyPage {...(topups ? { topups } : {})} session={session} {...pageData} {...(ways.length ? { ways } : {})} {...note} {...(close ? { close } : {})} error={bannerError} notice={landing?.notice} highlight={landing?.highlight} leaseEnd={leaseEnd} {...(billHistory ? { billHistory } : {})} />;
  // One top-level shape whether or not lease-end rows are present.
  // eslint-disable-next-line @next/next/no-css-tags
  return <>{leaseEnd ? <link rel="stylesheet" href="/brand/v3/lease-end.css" /> : null}{page}</>;
}

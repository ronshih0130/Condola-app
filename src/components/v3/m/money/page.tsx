import React from "react";
import { readMoneyPage, type MoneyParams } from "../../../../server/money-page";
import { canReadStops, canStopBills, leaseEndEnabledForOrg, stopHistory } from "../../../../server/b124-lease-end";
import { manualRemindersEnabled } from "../../../../server/manual-reminders";
import { isUuid } from "../../../../server/repair-rules";
import type { Session } from "../../../../server/types";
import { MoneyPage } from "./money";
import { leaseEndUi } from "./lease-end";
import { NotificationContextLine, NotificationStyles } from "../../notifications/notifications";
import { fromNotification, readNotificationContext } from "../../../../lib/notification-context";

export async function MoneyMonthPage({ session, params }: { session: Session; params: MoneyParams & { log?: string } }) {
  // B-124 (lease_end_invoices): ONE flag decision per request (a failed lookup is OFF). Both readers and the renderer
  // use it, so ON-shaped rows never meet an OFF renderer (payment review 2 SHOULD: an unlabeled NT$0 stopped row).
  const flag = await leaseEndEnabledForOrg(session.orgId).catch(() => false) === true;
  const data = await readMoneyPage(session, params, { leaseEnd: flag });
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
  const page = <MoneyPage session={session} {...data} error={params.error} notice={landing?.notice} highlight={landing?.highlight} leaseEnd={leaseEnd} />;
  // eslint-disable-next-line @next/next/no-css-tags
  return leaseEnd ? <><link rel="stylesheet" href="/brand/v3/lease-end.css" />{page}</> : page;
}

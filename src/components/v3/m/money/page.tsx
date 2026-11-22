import React from "react";
import { readMoneyPage, type MoneyParams } from "../../../../server/money-page";
import type { Session } from "../../../../server/types";
import { MoneyPage } from "./money";
import { NotificationContextLine, NotificationStyles } from "../../notifications/notifications";
import { fromNotification, readNotificationContext } from "../../../../lib/notification-context";
import { isUuid } from "../../../../server/repair-rules";

export async function MoneyMonthPage({ session, params }: { session: Session; params: MoneyParams }) {
  const data = await readMoneyPage(session, params);
  // B-064 PLT-43-AC8 (via=n only): the money-month parent of a staff payment or rent notification: the line and the
  // bill row (lease) highlighted. Without via=n nothing changes.
  const query = params as MoneyParams & Record<string, string | string[] | undefined>;
  const landing = fromNotification(query) ? {
    notice: <><NotificationStyles /><NotificationContextLine context={readNotificationContext(query)} locale={session.locale} now={new Date()} /></>,
    highlight: typeof query.bill === "string" && isUuid(query.bill) ? query.bill.toLowerCase() : undefined,
  } : undefined;
  return <MoneyPage session={session} {...data} error={params.error} notice={landing?.notice} highlight={landing?.highlight} />;
}

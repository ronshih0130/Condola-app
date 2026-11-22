import React from "react";
import { readMoneyPage, type MoneyParams } from "../../../../server/money-page";
import { canReadStops, canStopBills, leaseEndEnabledForOrg, stopHistory } from "../../../../server/b124-lease-end";
import { manualRemindersEnabled } from "../../../../server/manual-reminders";
import { isUuid } from "../../../../server/repair-rules";
import type { Session } from "../../../../server/types";
import { MoneyPage } from "./money";
import { leaseEndUi } from "./lease-end";

export async function MoneyMonthPage({ session, params }: { session: Session; params: MoneyParams & { log?: string } }) {
  const data = await readMoneyPage(session, params);
  // B-124 (lease_end_invoices): the labels, actions and 看紀錄; OFF renders today's page.
  const on = data.bills.state === "ready" && data.bills.rows.some(row => row.leaseEnd) && await leaseEndEnabledForOrg(session.orgId);
  const log = on && typeof params.log === "string" && isUuid(params.log) ? params.log : null;
  const leaseEnd = on ? {
    ui: leaseEndUi, canStop: canStopBills(session), canRead: canReadStops(session), remind: await manualRemindersEnabled(session),
    history: log ? { leaseId: log, data: await stopHistory(session, log, data.month) } : null,
  } : undefined;
  // eslint-disable-next-line @next/next/no-css-tags
  return <>{leaseEnd ? <link rel="stylesheet" href="/brand/v3/lease-end.css" /> : null}
    <MoneyPage session={session} {...data} error={params.error} leaseEnd={leaseEnd} /></>;
}

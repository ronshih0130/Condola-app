import React, { Suspense } from "react";
import { readMoneyPage, moneyHref, type MoneyParams } from "../../../../server/money-page";
import type { Session } from "../../../../server/types";
import { MoneyPage } from "./money";
import { actionConfirmPayment } from "../../../../server/actions";
import { brandPayConfirm, type PayConfirmPanel } from "../../../../server/b057-pay-confirm";
import { dailyOpsPayConfirmEnabledForOrg } from "../../../../server/b057-daily-ops-flags";
import { FlowError } from "../../../../server/errors";
import { isUuid } from "../../../../server/repair-rules";
import { MoneyLoading, PayConfirmDrawer } from "./confirm-panel";
import { payConfirmCopy } from "../../../../i18n/lanes/brand-v3-pay-confirm";

/** B-057 S4: a 403 from the panel reader is its no-permission state; anything else its read error. */
function settle(read: Promise<PayConfirmPanel>): Promise<PayConfirmPanel> {
  return read.catch(error => error instanceof FlowError && error.key === "errors.forbidden" ? { state: "forbidden" as const } : { state: "unavailable" as const });
}

/** The brand_v3 money month page. With daily_ops_pay_confirm OFF (or a failed lookup) it is exactly today's page. */
export async function MoneyMonthPage({ session, params }: { session: Session; params: MoneyParams & { confirm?: string } }) {
  if (!(await dailyOpsPayConfirmEnabledForOrg(session.orgId))) {
    const data = await readMoneyPage(session, params);
    return <MoneyPage session={session} {...data} error={params.error} />;
  }
  // B-057 S4 (MGT-112-AC7 / MGT-114-AC7): the skeleton while the month loads, then the panel-enabled page.
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/ops-list.css" /><link rel="stylesheet" href="/brand/v3/ops-drawer.css" />
    <Suspense key={`${params.month ?? ""}:${params.tab ?? ""}:${params.cursor ?? ""}`} fallback={<MoneyLoading label={payConfirmCopy(session.locale).title} />}>
      <MoneyMonthWithPanel session={session} params={params} /></Suspense></>;
}

async function MoneyMonthWithPanel({ session, params }: { session: Session; params: MoneyParams & { confirm?: string } }) {
  const data = await readMoneyPage(session, params);
  let panel: React.ReactNode = null;
  if (params.confirm && isUuid(params.confirm)) {
    const closeHref = moneyHref(data.month, data.tab, data.cursor);
    panel = <PayConfirmDrawer session={session} panel={await settle(brandPayConfirm(session, params.confirm))} closeHref={closeHref}
      retryHref={`${closeHref}&confirm=${encodeURIComponent(params.confirm)}`} returnTo={moneyHref(data.month, data.tab)} action={actionConfirmPayment} />;
  }
  const emptyMonth = payConfirmCopy(session.locale).emptyMonth.replace("{月}", String(Number(data.month.slice(5))));
  return <MoneyPage session={session} {...data} error={params.error} payConfirm panel={panel} emptyMonth={emptyMonth} />;
}

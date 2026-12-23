import { moneyReportMonths } from "./b3-money-month";
import { dailyOpsPayConfirmEnabledForOrg } from "./b057-daily-ops-flags";
import { brandV3EnabledForOrg } from "./brand-v3";
import { logServerError } from "./errors";
import { moneyHref } from "./money-page";
import type { Session } from "./types";

/** Whether a waiting report opens in its 確認已繳款 panel here. A failed lookup is OFF. */
export async function reportPanelOn(session: Session): Promise<boolean> {
  return await brandV3EnabledForOrg(session.orgId).catch(() => false) === true && await dailyOpsPayConfirmEnabledForOrg(session.orgId).catch(() => false) === true;
}

type Deps = { months?: typeof moneyReportMonths };

/**
 * With daily_ops_pay_confirm ON: where each waiting payment of the older list opens its 確認已繳款 panel. The month is the one
 * the money page lists it under; without one (no open bill, or the lookup failed) the page opens on the running month. The
 * panel itself is found by the payment, so it opens in any month.
 */
export async function paymentPanelLinks(session: Session, paymentIds: string[], deps: Deps = {}): Promise<Map<string, string>> {
  const months = await (deps.months ?? moneyReportMonths)(session, paymentIds).catch(error => { logServerError("payment_panel_links", error); return new Map<string, string>(); });
  return new Map(paymentIds.map(id => {
    const month = months.get(id);
    return [id, `${month ? moneyHref(month, "yours") : "/m/payments?tab=yours"}&confirm=${encodeURIComponent(id)}`];
  }));
}

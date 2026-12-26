import React from "react";
import { ownerMoney, ownerOverview, ownerSummary } from "../../../../server/b062-owner-overview";
import type { OwnerUnits } from "../../../../server/b092-owner-units";
import type { Session } from "../../../../server/types";
import { OwnerOverviewError, OwnerOverviewNoPerm, OwnerOverviewView, OwnerSummaryLink } from "../../owner/overview";
import { OwnerUnitsView } from "../../owner/units";
import { OwnerSettlementCard } from "../../topup/entry";
import { NotificationContextLine, NotificationStyles } from "../../notifications/notifications";
import { fromNotification, readNotificationContext } from "../../../../lib/notification-context";
import { isUuid } from "../../../../server/repair-rules";

/**
 * O-OVW 總覽 (B-062; OWN-27-AC2, AC3, AC6, AC7). 空租率 comes from the B-092 owner units gateway; 收入趨勢 and 逾期未繳明細
 * from the B-062 owner money read, both behind one admission (ownerOverview). Any failure is the O-STATES error (never
 * a partial page of numbers); a session that is not an admitted owner (a revoked session included) is B1-NOPERM.
 */
export async function OwnerOverviewPage({ session, params = {} }: { session: Session; params?: Record<string, string | string[] | undefined> }) {
  const result = await ownerOverview(session);
  if (result.state === "forbidden") return <OwnerOverviewNoPerm locale={session.locale} />;
  if (result.state !== "ready") return <OwnerOverviewError locale={session.locale} />;
  // B-064 OWN-29-AC6 (via=n only): the PLT-43-AC8 line and the anchor at that property's first 我的物件 line, only for
  // a property this read lists (an unheld or unknown property shows neither).
  const asked = fromNotification(params) && typeof params.property === "string" && isUuid(params.property) ? params.property.toLowerCase() : null;
  const anchor = asked && result.units.some(row => row.propertyId === asked) ? asked : undefined;
  return <>
    {anchor ? <><NotificationStyles /><NotificationContextLine context={readNotificationContext(params)} locale={session.locale} now={new Date()} /></> : null}
    <OwnerOverviewView units={result.units} money={result.money} locale={session.locale} calendar={session.calendar} />
    {/* OWN-33-AC1: 「我的物件」 (RO-UNITS, with the RO-UNIT panel links) below the O-OVW cards. */}
    <OwnerUnitsView result={{ state: "ready", rows: result.units }} locale={session.locale} calendar={session.calendar} anchorProperty={anchor} />
    <OwnerSettlementCard session={session} only3 />
  </>;
}

/** O-HOME / O-EMPTY summary row: only with data; a failed or forbidden read shows no row (never a guessed number).
 * `units` is this request's own ownerUnits answer when 首頁 has it: the same admission, not read a second time. */
export async function OwnerSummaryRow({ session, units }: { session: Session; units?: OwnerUnits }) {
  const money = await ownerMoney(session, units ? { units: async () => units } : {});
  const summary = money.state === "ready" ? ownerSummary(money.money) : null;
  return summary ? <OwnerSummaryLink summary={summary} locale={session.locale} /> : null;
}

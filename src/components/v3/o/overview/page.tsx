import React from "react";
import { ownerMoney, ownerSummary } from "../../../../server/b062-owner-overview";
import { ownerUnits } from "../../../../server/b092-owner-units";
import type { Session } from "../../../../server/types";
import { OwnerOverviewError, OwnerOverviewNoPerm, OwnerOverviewView, OwnerSummaryLink } from "../../owner/overview";

/**
 * O-OVW 總覽 (B-062; OWN-27-AC2, AC3, AC6, AC7). 空租率 comes from the B-092 owner units gateway; 收入趨勢 and 逾期未繳明細
 * from the B-062 owner money read. Either read failing is the O-STATES error (never a partial page of numbers);
 * a session that is not an admitted owner is B1-NOPERM.
 */
export async function OwnerOverviewPage({ session }: { session: Session }) {
  const [units, money] = await Promise.all([ownerUnits(session), ownerMoney(session)]);
  if (units.state === "forbidden" || money.state === "forbidden") return <OwnerOverviewNoPerm locale={session.locale} />;
  if (units.state !== "ready" || money.state !== "ready") return <OwnerOverviewError locale={session.locale} />;
  return <OwnerOverviewView units={units.rows} money={money.money} locale={session.locale} />;
}

/** O-HOME / O-EMPTY summary row: only with data; a failed or forbidden read shows no row (never a guessed number). */
export async function OwnerSummaryRow({ session }: { session: Session }) {
  const money = await ownerMoney(session);
  const summary = money.state === "ready" ? ownerSummary(money.money) : null;
  return summary ? <OwnerSummaryLink summary={summary} locale={session.locale} /> : null;
}

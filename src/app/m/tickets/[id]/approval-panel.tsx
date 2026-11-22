import React from "react";
import { VendorEstimatePanel } from "./vendor-estimate-panel";
import { repairApprovalCopy } from "@/i18n/repair-approval";
import { managerApprovalView, repairApprovalPanelPolicy } from "@/server/repair-approval";
import type { Session } from "@/server/types";

/** estimatesV3 (B-066): the 3.0 m-est compare already shows the estimates, so the v2 panel (and its audit) is skipped. */
export async function ApprovalPanel({ session, ticketId, estimatesV3 }: { session: Session; ticketId: string; estimatesV3?: boolean }) {
  const policy = await repairApprovalPanelPolicy(session.orgId, true);
  if (!policy.approvals) return null;
  if (session.kind !== "staff" || session.role === null || !["admin", "manager"].includes(session.role)) return null;
  const rows = await managerApprovalView(session, { ticketId });
  const ApprovalHistoryCards = rows.length
    ? (await import("@/app/o/approvals/approval-cards")).ApprovalHistoryCards : null;
  return <>
    {estimatesV3 ? null : <VendorEstimatePanel session={session} ticketId={ticketId} enabled={policy.estimates} />}
    {ApprovalHistoryCards && <section>
    <h2>{repairApprovalCopy(session.locale).title}</h2>
    <ApprovalHistoryCards rows={rows} locale={session.locale} />
  </section>}
  </>;
}

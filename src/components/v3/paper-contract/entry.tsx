import React from "react";
import { EsignCardV3, type EsignCardProps } from "../m/leases/esign-card";
import type { Session } from "../../../server/types";
import { paperContractAvailableFor, paperContractView3 } from "../../../server/paper-contract-v3";
import { importedLeaseDay, paperDateContext } from "../../../server/paper-contract-ui";
import { esignAvailableFor } from "../../../server/esign/access";
import { esignFlowV3 } from "../../../server/esign/v3";
import { PaperCard, type PaperCardProps } from "./card";
import { PaperStyles, PaperReadError } from "./views";

/** MGT-158-AC7: hosted on the existing lease page's brand_v3 path, never the v2 signing controls. */
export async function PaperContractEntry({ session, leaseId, esign, status, archived, place, tenant, electronic }: {
  electronic?: EsignCardProps; session: Session; leaseId: string; esign: string; status: string; archived: boolean; place: string; tenant: string;
}) {
  if (session.kind !== "staff" || (session.role !== "admin" && session.role !== "manager")) return null;
  if (!(await paperContractAvailableFor(session))) return null;
  // MGT-158-AC26: a failed read on an imported lease never falls back to the send form.
  const failed = () => <>{electronic && esign !== "imported" && <EsignCardV3 {...electronic} />}<PaperReadError retryHref={`/m/leases/${encodeURIComponent(leaseId)}?tab=sign`} /></>;
  const view = await paperContractView3(session, leaseId).catch(() => null);
  if (!view) return failed(); // No fallback writes after a denied/failed read.
  const context = await paperDateContext(session).catch(() => null);
  if (!context) return failed();
  const dates = { timezone: context.timezone, calendar: session.calendar, locale: session.locale };
  let online: PaperCardProps["online"] = null;
  const signing = await esignAvailableFor(session).catch(() => false);
  let onlineReadFailed = false;
  if (signing) {
    try {
      const read = await esignFlowV3.view(session, leaseId);
      if (read.mode === "online" && (read.state === "open" || read.state === "halted")) {
        online = { caseId: read.caseId, versionId: read.versionId, halted: read.state === "halted", canVoid: read.canVoid && read.v3 };
      }
    } catch { onlineReadFailed = true; }
  }
  // When online admission is OFF we cannot claim there is no open signing. Existing lease status still fences paper.
  const unknownOnline = onlineReadFailed || (!signing && !["not_sent", "imported", "fully_signed", "voided"].includes(esign));
  const live = !!view.contract || view.legacy.length > 0;
  // MGT-158-AC26 匯入日, read only while no paper is recorded (after upload the card is 已簽約（紙本）).
  let imported: string | null = null;
  if (esign === "imported" && !live) {
    try { imported = await importedLeaseDay(session, leaseId); } catch { return failed(); }
    // The lease says imported, so a missing day is an unavailable read (GS-02), never the send form.
    if (imported === null) return failed();
  }
  const canUpload = !live && !archived && !["ended", "terminated", "cancelled"].includes(status) && esign !== "fully_signed" && !unknownOnline;
  return <><PaperStyles /><PaperCard electronic={electronic} key={leaseId} leaseId={leaseId} view={view} role={session.role} today={context.today} dates={dates} subtitle={[place, tenant].filter(Boolean).join("・")}
    online={online} imported={imported} canUpload={canUpload} canVoid={session.role === "admin" && !!view.contract && status === "active" && !archived && esign !== "imported"} />
    {onlineReadFailed && !live && <PaperReadError retryHref={`/m/leases/${encodeURIComponent(leaseId)}?tab=sign`} />}</>;
}

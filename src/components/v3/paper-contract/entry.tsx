import React from "react";
import type { Session } from "../../../server/types";
import { paperContractAvailableFor, paperContractView3 } from "../../../server/paper-contract-v3";
import { paperToday } from "../../../server/paper-contract-ui";
import { esignAvailableFor } from "../../../server/esign/access";
import { esignFlowV3 } from "../../../server/esign/v3";
import { PaperCard, type PaperCardProps } from "./card";
import { PaperStyles } from "./views";
import { paperCopy as c } from "./copy";

/** MGT-158-AC7: hosted on the existing lease page's brand_v3 path, never the v2 signing controls. */
export async function PaperContractEntry({ session, leaseId, esign, status, archived }: {
  session: Session; leaseId: string; esign: string; status: string; archived: boolean;
}) {
  if (session.kind !== "staff" || (session.role !== "admin" && session.role !== "manager")) return null;
  if (!(await paperContractAvailableFor(session))) return null;
  const view = await paperContractView3(session, leaseId);
  if (!view) return null; // Reader denials are not an invitation to fall back to legacy writes.
  const today = await paperToday(session).catch(() => null);
  if (!today) return <p role="alert">{c.readFailed}</p>;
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
  const canUpload = !live && !archived && !["ended", "terminated", "cancelled"].includes(status) && esign !== "fully_signed" && !unknownOnline;
  return <><PaperStyles /><PaperCard key={leaseId} leaseId={leaseId} view={view} role={session.role} today={today}
    online={online} canUpload={canUpload} canVoid={session.role === "admin" && !!view.contract && status === "active" && !archived && esign !== "imported"} />
    {unknownOnline && !live && <p role="alert">{c.readFailed}</p>}</>;
}

import React from "react";
import Link from "next/link";
import type { Session } from "../../../server/types";
import { paperContractAvailableFor, paperContractView3 } from "../../../server/paper-contract-v3";
import { ownerPaperLease } from "../../../server/paper-contract-ui";
import { paperCopy as c } from "./copy";

export function ownerPaperHref(unitId: string, roomId: string | null) {
  return `/o/units/${encodeURIComponent(unitId)}/contracts${roomId ? `?room=${encodeURIComponent(roomId)}` : ""}`;
}
/** Rendered only after RO-UNIT has authorized the current owner and non-vacant space. */
export async function OwnerPaperEntry({ session, unitId, roomId }: { session: Session; unitId: string; roomId: string | null }) {
  if (session.kind !== "owner" || !(await paperContractAvailableFor(session))) return null;
  const leaseId = await ownerPaperLease(session, unitId, roomId).catch(() => null);
  if (!leaseId) return null;
  const view = await paperContractView3(session, leaseId);
  if (!view || (!view.contract && !view.legacy.length)) return null;
  return <Link className="owner-units-link" href={ownerPaperHref(unitId, roomId)} data-testid="owner-paper-entry">
    <span className="owner-units-place">{c.ownerTitle}</span>
    <small className="owner-units-sub">{c.signed}</small>
    <span className="owner-units-status" aria-hidden="true">›</span>
  </Link>;
}

import React from "react";
import Link from "@/components/link";
import type { Session } from "../../../server/types";
import { paperContractAvailableFor, paperContractView3 } from "../../../server/paper-contract-v3";
import { ownerPaperLease } from "../../../server/paper-contract-ui";
import { ownerLeaseFilesUI3, signerLeaseUI3 } from "../../../server/esign/signer-ui";
import { signerCanAct3 } from "../../../lib/esign-signer-v3";
import { pageBrandV4 } from "../../../server/brand-v4";
import { OwnerContractsRow } from "../../v4/owner-unit";
import { paperCopy as c } from "./copy";

export function ownerPaperHref(unitId: string, roomId: string | null) {
  return `/o/units/${encodeURIComponent(unitId)}/contracts${roomId ? `?room=${encodeURIComponent(roomId)}` : ""}`;
}
/** Rendered only after RO-UNIT has authorized the current owner and non-vacant space. */
export async function OwnerPaperEntry({ session, unitId, roomId }: { session: Session; unitId: string; roomId: string | null }) {
  if (session.kind !== "owner") return null;
  const paper = await paperContractAvailableFor(session);
  const leaseId = paper ? await ownerPaperLease(session, unitId, roomId).catch(() => null) : null;
  const view = leaseId ? await paperContractView3(session, leaseId).catch(() => null) : null;
  let status: string = c.signed;
  if (!view?.contract && !view?.legacy.length) {
    const files = await ownerLeaseFilesUI3(session, leaseId ? { leaseId } : { unitId, roomId });
    if (!files || (!files.completed && !files.v3)) return null;
    const signing = files.completed ? null : await signerLeaseUI3(session, files.leaseId);
    status = files.completed ? "已完成簽署・線上" : signing && signerCanAct3(signing) ? "待簽署" : "";
  }
  if (await pageBrandV4(session.orgId)) return <OwnerContractsRow href={ownerPaperHref(unitId, roomId)} title={c.ownerTitle} status={status} />;
  return <Link className="owner-units-link" href={ownerPaperHref(unitId, roomId)} data-testid="owner-paper-entry">
    <span className="owner-units-place">{c.ownerTitle}</span>
    {status && <small className="owner-units-sub">{status}</small>}
    <span className="owner-units-status" aria-hidden="true">›</span>
  </Link>;
}

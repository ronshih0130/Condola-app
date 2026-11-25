import React from "react";
import { notFound } from "next/navigation";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { paperContractAvailableFor, paperContractView3 } from "@/server/paper-contract-v3";
import { ownerPaperLease, paperDateContext } from "@/server/paper-contract-ui";
import { ownerUnit } from "@/server/b092-owner-unit";
import { OwnerPaperView } from "@/components/v3/paper-contract/views";
import { OwnerUnitError, OwnerUnitNoPerm, termText } from "@/components/v3/owner/unit";
import { ownerPaperHref } from "@/components/v3/paper-contract/owner-entry";
import { displaySampleName } from "@/server/sandbox-data";
import { signerAvailableFor3, ownerLeaseFilesUI3, signerVoidedUI3 } from "@/server/esign/signer-ui";
import { OwnerSignedFile3, SignerVoidedNotice3 } from "@/components/esign-signer-v3-route";

export const dynamic = "force-dynamic";
// Both admissions include brand_v3. No params, search params or data read before this gate.
export default withPageFlagGate({ flagKey: "brand_v3", flag: async session =>
  await paperContractAvailableFor(session) || await signerAvailableFor3(session) }, async ({ params, searchParams }: {
  params: Promise<{ unitId: string }>; searchParams: Promise<{ room?: string | string[] }>;
}, session) => {
  if (session.kind !== "owner") notFound();
  const { unitId } = await params, { room } = await searchParams;
  if (Array.isArray(room)) notFound();
  const roomId = room ?? null;
  const unit = await ownerUnit(session, unitId, roomId);
  if (unit.state === "off") notFound();
  if (unit.state === "forbidden") return <OwnerUnitNoPerm locale={session.locale} />;
  const failed = () => <OwnerUnitError locale={session.locale} retryHref={ownerPaperHref(unitId, roomId)} />;
  if (unit.state !== "ready") return failed();
  if (unit.unit.vacant) notFound();
  const paper = await paperContractAvailableFor(session);
  const files = paper ? null : await ownerLeaseFilesUI3(session, { unitId, roomId });
  const leaseId = paper ? await ownerPaperLease(session, unitId, roomId).catch(() => null) : files?.leaseId;
  if (!leaseId) return failed();
  const view = paper ? await paperContractView3(session, leaseId).catch(() => null) : null;
  if (paper && !view) return failed();
  const voided = await signerVoidedUI3(session, leaseId);
  const notice = voided ? <SignerVoidedNotice3 view={voided} /> : null;
  if (!view?.contract && !view?.legacy.length) {
    const online = files ?? await ownerLeaseFilesUI3(session, { leaseId });
    if (online && (online.completed || online.v3)) return <>{notice}<OwnerSignedFile3 lease={online} /></>;
  }
  if (!view) return failed();
  const context = await paperDateContext(session).catch(() => null);
  if (!context) return failed();
  return <>{notice}<OwnerPaperView dates={{ timezone: context.timezone, calendar: session.calendar, locale: session.locale }} leaseId={leaseId} view={view} tenant={unit.unit.tenant === null ? "" : displaySampleName(unit.unit.tenant)}
    period={termText(unit.unit, session.locale, session.calendar) ?? ""} /></>;
});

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

export const dynamic = "force-dynamic";
// Paper admission includes brand_v3. No params, search params or data read before this gate.
export default withPageFlagGate({ flagKey: "brand_v3", flag: session => paperContractAvailableFor(session) }, async ({ params, searchParams }: {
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
  const leaseId = await ownerPaperLease(session, unitId, roomId).catch(() => null);
  if (!leaseId) return failed();
  const view = await paperContractView3(session, leaseId).catch(() => null);
  if (!view) return failed();
  const context = await paperDateContext(session).catch(() => null);
  if (!context) return failed();
  return <OwnerPaperView dates={{ timezone: context.timezone, calendar: session.calendar, locale: session.locale }} leaseId={leaseId} view={view} tenant={unit.unit.tenant === null ? "" : displaySampleName(unit.unit.tenant)}
    period={termText(unit.unit, session.locale, session.calendar) ?? ""} />;
});

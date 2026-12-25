import { OwnerPaperEntry } from "@/components/v3/paper-contract/owner-entry";
import { notFound, redirect } from "next/navigation";
import { ownerHomeHref, ownerUnitLanding } from "@/components/v3/notifications/owner-landing";
import { ownerPrivacy } from "@/server/auth";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import * as unitV3 from "@/components/v3/owner/unit";
import * as unitV4 from "@/components/v4/owner-unit";
import { ownerUnitHref } from "@/components/v3/owner/units";
import { ownerUnit } from "@/server/b092-owner-unit";
import { nextLeaseFiles } from "@/server/own39-next-lease-files";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/**
 * B-092 / RO-UNIT (總覽 › 我的物件 › one space, OWN-33-AC2/AC4). Exists only under brand_v3; OFF is a 404.
 * The read is awaited before anything renders (no Suspense; the panel has no loading design, 缺 G-LOAD), so OFF and a
 * vacant space without a next lease (no vacant design yet) are real 404s. Another owner's, an unknown or an unauthorised space is
 * B1-NOPERM in place (as RO-DECIDED / RO-RULES); a failed read is the O-STATES error with a retry to this URL.
 */
export default withPageFlagGate({
  flagKey: "brand_v3",
  flag: async session => brandV3EnabledForOrg(session.orgId),
}, async ({ params, searchParams }: {
  params: Promise<{ unitId: string }>; searchParams: Promise<{ room?: string | string[]; [key: string]: string | string[] | undefined }>;
}, session) => {
  const { unitId } = await params;
  const query = await searchParams;
  const { room } = query;
  const roomId = room ?? null;
  const result = await ownerUnit(session, unitId, roomId);
  if (result.state === "off") notFound();
  const { OwnerUnitError, OwnerUnitNoPerm, OwnerUnitView } = await pageBrandV4(session.orgId) ? unitV4 : unitV3;
  // B-064 notification landing (via=n only): forbidden → N-DEEP; vacant → 首頁 at the property; the repair gone → line.
  // Without via=n nothing below calls a B-064 helper, so the page reads exactly what it read before.
  const viaNotification = query.via === "n";
  const company = viaNotification ? (await ownerPrivacy((await guardEffectiveSession(session, null)).orgId)).name : "";
  if (result.state === "forbidden") {
    const landing = viaNotification ? ownerUnitLanding(session, query, "forbidden", false, company) : null;
    return landing && landing !== "home" ? landing : <OwnerUnitNoPerm locale={session.locale} />;
  }
  if (result.state !== "ready") {
    return <OwnerUnitError locale={session.locale} retryHref={typeof roomId === "string" || roomId === null ? ownerUnitHref({ unitId, roomId }) : "/o"} />;
  }
  // OWN-39-AC2: an empty space with a next lease has a page; the signed copy is read once everybody has signed.
  if (result.unit.next) result.unit.next.files = await nextLeaseFiles(session, result.unit.next);
  else if (result.unit.vacant) {
    if (viaNotification && ownerUnitLanding(session, query, "vacant", false, company) === "home") redirect(ownerHomeHref(query));
    notFound();
  }
  const contracts = <OwnerPaperEntry session={session} unitId={unitId} roomId={typeof roomId === "string" ? roomId : null} />;
  if (!viaNotification) return <OwnerUnitView unit={result.unit} locale={session.locale} calendar={session.calendar} contracts={contracts} />;
  const ticket = typeof query.ticket === "string" ? query.ticket.toLowerCase() : null;
  const notice = ownerUnitLanding(session, query, "ready", Boolean(ticket && result.unit.repairs.some(r => r.id === ticket)), company);
  return <>{notice !== "home" ? notice : null}<OwnerUnitView unit={result.unit} locale={session.locale} calendar={session.calendar} contracts={contracts} /></>;
});

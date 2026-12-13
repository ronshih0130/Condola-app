import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { roomInviteEnabledForOrg } from "@/server/room-invite";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { RoomInviteList } from "@/components/staff-invite/room-invites";
import "@/components/staff-invite/panel.css";
import { brandV3RoomInvitesCopy } from "@/i18n/lanes/brand-v3-room-invites";
import { staffAllRoomInvites } from "@/server/b102-room-invites";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError } from "@/server/errors";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { referrer: "no-referrer" };

/** B-102 legacy URL: read-only lease guidance per room. Existing admission remains unchanged. */
export default async function RoomInvitesPage({ params }: { params: Promise<{ unitId: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const { unitId } = await params;
  let list;
  try { list = await staffAllRoomInvites(session, unitId); }
  catch (error) {
    if (error instanceof FlowError && ["errors.notFound", "errors.forbidden"].includes(error.key)) notFound();
    const c = brandV3RoomInvitesCopy(session.locale);
    return <main className="staff-invite"><meta name="referrer" content="no-referrer" /><p role="alert">{c.error}</p><a href={`/m/units/${encodeURIComponent(unitId)}/room-invites`}>{c.retry}</a></main>;
  }
  return <main><meta name="referrer" content="no-referrer" /><RoomInviteList locale={session.locale} place={list.unitLabel} rooms={list.rooms} roomInviteOn={await roomInviteEnabledForOrg(session.orgId) && await brandV3EnabledForOrg(session.orgId)} /></main>;
}

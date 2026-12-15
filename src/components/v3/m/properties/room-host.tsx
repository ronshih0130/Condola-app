import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { roomInviteEnabledForOrg } from "../../../../server/room-invite";
import { brandProperty } from "../../../../server/b3-property";
import { propertyDetail, spaceRepairs } from "../../../../server/queries";
import { readMgt172RoomRows } from "../../../../server/mgt172-room-rows";
import { guardEffectiveSession } from "../../../../server/b017-custom-role-governance";
import { dailyOpsPanelEnabledForOrg } from "../../../../server/b057-daily-ops-flags";
import { can, noPermHref } from "../../../../server/perms";
import { FlowError, logServerError } from "../../../../server/errors";
import { archiveScope } from "../../../../server/record-archive";
import { mgt178CanEdit, readMgt178Lease, readMgt178Space } from "../../../../server/mgt178-room";
import type { Session } from "../../../../server/types";
import { AuditHistory } from "../../../audit-log";
import { ArchiveEntryV3 } from "../archive/controls";
import { readPropertyOverview } from "./overview-data";
import { propertyUrgency } from "./overview-rules";
import { Mgt178RoomError, Mgt178RoomLoading, Mgt178RoomView, mgt178Href, mgt178Today, type Mgt178Model, type Mgt178Query } from "./room-page";
import type { Mgt178Kind } from "./room-page-rules";

/** MGT-178 host entry for /m/units/room/{id} and /m/units/whole/{id}, called only with brand_v3 ON. Returns null
 * (the host keeps today's page) unless the MGT-172 room row is available, as the MGT-173 property page does. */
export async function mgt178RoomPage(session: Session, kind: Mgt178Kind, id: string, query: Mgt178Query = {}) {
  if (!await roomInviteEnabledForOrg(session.orgId)) return null;
  let space;
  try { space = await readMgt178Space(session, kind, id); }
  catch (error) {
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) logServerError("mgt178_room_page", error);
    return <Page><Mgt178RoomError locale={session.locale} href={mgt178Href(kind, id)} /></Page>;
  }
  if (!space) notFound();
  return <Page><Suspense fallback={<Mgt178RoomLoading locale={session.locale} />}>
    <RoomBody session={session} kind={kind} id={id} query={query} />
  </Suspense></Page>;
}

function Page({ children }: { children: React.ReactNode }) {
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/property.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/archive.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/room.css" />
    {children}
  </>;
}

export async function readMgt178Model(session: Session, kind: Mgt178Kind, id: string): Promise<Mgt178Model | null> {
  // The live role (custom roles resolved), never the session snapshot (MGT-178-AC7).
  const live = await guardEffectiveSession(session, "props.view");
  const space = await readMgt178Space(live, kind, id);
  if (!space) return null;
  const data = await brandProperty(live, space.propertyId);
  if (data.state !== "ready") throw new Error(`mgt178 property ${data.state}`);
  const detail = await propertyDetail(live, space.propertyId, true);
  if (!detail) return null;
  const own = { ...data, rows: data.rows.filter(row => row.id === id) };
  const rows = await readMgt172RoomRows(live, own, detail, true);
  if (!rows) throw new Error("mgt178 room row unavailable");
  const overview = await readPropertyOverview(live, own, rows, false);
  const urgency = propertyUrgency(own.rows, rows, overview.urgencyFacts, 0);
  const leaseId = rows.rows[0]?.leaseId ?? own.rows[0]?.leaseId ?? null;
  const lease = leaseId ? await readMgt178Lease(live, leaseId) : null;
  const units = new Set([...data.rows.map(row => row.unitId), ...detail.byRoomUnits.map(unit => unit.id)]).size;
  // The property page's rule: never link a denied lane; the room's own repairs only when it has any.
  const repairsAllowed = !noPermHref("/m/tickets", live) && (can(live, "tickets.update") || !await dailyOpsPanelEnabledForOrg(live.orgId));
  const repairs = repairsAllowed ? await spaceRepairs(live, kind === "room" ? { roomId: id } : { unitId: id }, true).catch(() => []) : [];
  const repairsHref = repairs.length ? `/m/tickets?property=${encodeURIComponent(space.propertyId)}&${kind === "room" ? "room" : "unit"}=${encodeURIComponent(id)}` : undefined;
  return { space, rows, lease, urgency, units, today: mgt178Today(), editable: mgt178CanEdit(live), repairsHref };
}

async function RoomBody({ session, kind, id, query }: { session: Session; kind: Mgt178Kind; id: string; query: Mgt178Query }) {
  let model;
  try { model = await readMgt178Model(session, kind, id); }
  catch (error) {
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) logServerError("mgt178_room_page", error);
    return <Mgt178RoomError locale={session.locale} href={mgt178Href(kind, id)} />;
  }
  if (!model) notFound();
  const ref = { kind: kind === "room" ? "room" as const : "unit" as const, id };
  const live = await guardEffectiveSession(session, "props.view");
  return <Mgt178RoomView model={model} locale={session.locale} query={query} canAudit={live.role === "admin"}
    archiveEntry={model.editable ? <ArchiveEntryV3 refValue={ref} scope={archiveScope(live)} locale={session.locale} role={live.role} /> : undefined}
    auditHistory={<AuditHistory table={kind === "room" ? "rooms" : "units"} rowId={id} cursor={query.audit} path={mgt178Href(kind, id)} preserve={{ error: query.error }} />} />;
}

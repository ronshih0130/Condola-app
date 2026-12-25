import React, { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { brandProperty } from "../../../../server/b3-property";
import { propertyDetail, spaceRepairs } from "../../../../server/queries";
import { mgt172MoneyAllowed, readMgt172RoomRows } from "../../../../server/mgt172-room-rows";
import { guardEffectiveSession } from "../../../../server/b017-custom-role-governance";
import { dailyOpsPanelEnabledForOrg } from "../../../../server/b057-daily-ops-flags";
import { can, noPermHref } from "../../../../server/perms";
import { FlowError, logServerError } from "../../../../server/errors";
import { archiveScope } from "../../../../server/record-archive";
import { mgt178CanEdit, readMgt178Leases, readMgt178Space, type Mgt178Space } from "../../../../server/mgt178-room";
import type { Session } from "../../../../server/types";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { AuditHistory } from "../../../audit-log";
import { ArchiveEntryV3 } from "../archive/controls";
import { readNextTenant } from "../../../../server/next-tenant";
import { readPropertyOverview } from "./overview-data";
import { propertyUrgency } from "./overview-rules";
import { Mgt178RoomError, Mgt178RoomLoading, Mgt178RoomView, mgt178Href, mgt178Today, type Mgt178Model, type Mgt178Query } from "./room-page";
import type { Mgt178Kind } from "./room-page-rules";
import { RoomErrorV4, RoomLoadingV4, RoomV4 } from "../../../v4/room";

/** The route's own denial (perms.ts ROUTE_PERM: /m/units/room and /m/units/whole need props.edit), as the /m layout
 * sends a snapshot without it. A live role that lost access lands on the same page, never on an error card. */
export const MGT178_NOPERM = "/m/noperm?need=props.edit";
const forbidden = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";

/** MGT-178 host entry for /m/units/room/{id} and /m/units/whole/{id}, called only with brand_v3 ON. As R41 (#549) does
 * for the property page, brand_v3 alone shows it; room_invite_v1 decides only the invite action inside the room row. */
export async function mgt178RoomPage(session: Session, kind: Mgt178Kind, id: string, query: Mgt178Query = {}) {
  const v4 = await pageBrandV4(session.orgId);
  let live: Session, space: Mgt178Space | null;
  try {
    // The live role (custom roles resolved), never the session snapshot (MGT-178-AC7).
    live = await guardEffectiveSession(session, "props.view");
    space = await readMgt178Space(live, kind, id);
  } catch (error) {
    if (forbidden(error)) redirect(MGT178_NOPERM);
    logServerError("mgt178_room_page", error);
    return <Page>{v4 ? <RoomErrorV4 locale={session.locale} href={mgt178Href(kind, id)} /> : <Mgt178RoomError locale={session.locale} href={mgt178Href(kind, id)} />}</Page>;
  }
  if (!space) notFound();
  return <Page><Suspense fallback={v4 ? <RoomLoadingV4 locale={session.locale} space={space} /> : <Mgt178RoomLoading locale={session.locale} />}>
    <RoomBody live={live} space={space} query={query} v4={v4} />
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

/** Everything after the space read, with the live session from mgt178RoomPage (no second role or space read). */
export async function readMgt178Model(live: Session, space: Mgt178Space): Promise<Mgt178Model | null> {
  const { kind, id } = space;
  const data = await brandProperty(live, space.propertyId);
  if (data.state !== "ready") throw new Error(`mgt178 property ${data.state}`);
  const detail = await propertyDetail(live, space.propertyId, true);
  if (!detail) return null;
  const own = { ...data, rows: data.rows.filter(row => row.id === id) };
  // Undefined until R41 (#549) lands when room_invite_v1 is OFF; the page then shows no row, and after R41 the row
  // carries the B-040 invite link for managers instead of the room invite.
  const rows = await readMgt172RoomRows(live, own, detail, true);
  // What the former tenant still owes stands on their own line here (MGT-231), not in the urgent line and not in the row. A payment they reported waits
  // for staff, so it is the thing to do here too, with the same words and link.
  const asked = rows && { ...rows, rows: rows.rows.map(row => row.owed && !row.owed.reported ? { ...row, owed: undefined } : row) };
  const overview = await readPropertyOverview(live, own, asked, false);
  const urgency = propertyUrgency(own.rows, asked, overview.urgencyFacts, 0);
  const money = rows ? rows.money : mgt172MoneyAllowed(live);
  const { lease, next: nextLease, former, earlier } = await readMgt178Leases(live, space, rows?.rows[0]?.leaseId ?? own.rows[0]?.leaseId ?? null, money);
  const units = new Set([...data.rows.map(row => row.unitId), ...detail.byRoomUnits.map(unit => unit.id)]).size;
  // The property page's rule: never link a denied lane; the room's own repairs only when it has any.
  const repairsAllowed = !noPermHref("/m/tickets", live) && (can(live, "tickets.update") || !await dailyOpsPanelEnabledForOrg(live.orgId));
  const repairs = repairsAllowed ? await spaceRepairs(live, kind === "room" ? { roomId: id } : { unitId: id }, true).catch(() => []) : [];
  const repairsHref = repairs.length ? `/m/tickets?property=${encodeURIComponent(space.propertyId)}&${kind === "room" ? "room" : "unit"}=${encodeURIComponent(id)}` : undefined;
  // The rest of the page doesn't wait on it: a failed read shows no invitation, never another state.
  const next = lease ? await readNextTenant(live, id).catch(error => { logServerError("next_tenant", error); return null; }) : null;
  return { space, rows, ...(next ? { next } : {}), lease, ...(nextLease ? { nextLease } : {}), ...(former ? { former } : {}), ...(earlier ? { earlier } : {}), ...(own.rows[0]?.tenantLeft ? { tenantLeft: true as const } : {}), urgency, units, today: mgt178Today(), money,
    editable: mgt178CanEdit(live), repairsHref };
}

/** 看紀錄 follows <AuditHistory>'s own server reader, loadAuditHistory (src/server/audit-read.ts:773): admin only, and a
 * custom role only with its audit grant. MGT-136-AC1's manager readers (b076-record-history.ts:179,190) cover payments
 * and leases, not rooms or units, so a manager would only see an empty 看紀錄. */
export function mgt178CanAudit(live: Session) {
  return live.kind === "staff" && live.role === "admin" && !(live.customRole && !live.customRole.audit);
}

async function RoomBody({ live, space, query, v4 }: { live: Session; space: Mgt178Space; query: Mgt178Query; v4: boolean }) {
  const { kind, id } = space;
  let model;
  try { model = await readMgt178Model(live, space); }
  catch (error) {
    if (forbidden(error)) redirect(MGT178_NOPERM);
    logServerError("mgt178_room_page", error);
    return v4 ? <RoomErrorV4 locale={live.locale} space={space} href={mgt178Href(kind, id)} /> : <Mgt178RoomError locale={live.locale} href={mgt178Href(kind, id)} />;
  }
  if (!model) notFound();
  const ref = { kind: kind === "room" ? "room" as const : "unit" as const, id };
  const View = v4 ? RoomV4 : Mgt178RoomView;
  return <View model={model} locale={live.locale} query={query} canAudit={mgt178CanAudit(live)}
    archiveEntry={model.editable ? <ArchiveEntryV3 refValue={ref} scope={archiveScope(live)} locale={live.locale} role={live.role} /> : undefined}
    auditHistory={<AuditHistory table={kind === "room" ? "rooms" : "units"} rowId={id} cursor={query.audit} path={mgt178Href(kind, id)} preserve={{ error: query.error }} />} />;
}

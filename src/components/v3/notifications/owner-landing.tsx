import React from "react";
import { redirect } from "next/navigation";
import type { Session } from "../../../server/types";
import { ownerPropertyNames } from "../../../server/queries";
import { ownerUnit } from "../../../server/b092-owner-unit";
import { isUuid } from "../../../server/repair-rules";
import { fromNotification, readNotificationContext } from "../../../lib/notification-context";
import { NotificationContextLine, NotificationDeniedV3, NotificationStyles } from "./notifications";

type Params = Record<string, string | string[] | undefined>;
const uuidParam = (params: Params, key: string) => {
  const v = params[key]; return typeof v === "string" && isUuid(v) ? v.toLowerCase() : null;
};
export type OwnerLanding =
  | { kind: "none" }
  | { kind: "denied"; page: React.ReactNode }
  | { kind: "estimate"; ticket: string }
  | { kind: "parent"; property: string; notice: React.ReactNode };

/**
 * B-064 owner landing on 首頁 (r5 §5.2): scope = the property P the notification is about.
 * 1. The owner no longer holds P → N-DEEP. 2. The ticket's estimate still waits for this owner → O-EST (own, no line;
 *    OWN-29-AC6 widened). 3. A unit repair on a leased space → that unit's page (which checks the repair itself).
 * 4. Otherwise (vacant or room-less unit, the whole property, the estimate decided) → 首頁 + line at P's 我的物件.
 */
export async function ownerLanding(session: Session, params: Params, estimateTickets: string[] | null, company: string): Promise<OwnerLanding> {
  if (!fromNotification(params)) return { kind: "none" };
  const property = uuidParam(params, "property"), ticket = uuidParam(params, "ticket");
  const held = property ? (await ownerPropertyNames(session)).some(row => row.id === property) : false;
  if (!property || !held) {
    return { kind: "denied", page: <><NotificationStyles /><NotificationDeniedV3 locale={session.locale} party="o" company={company} homeHref="/o" /></> };
  }
  if (ticket && estimateTickets?.includes(ticket)) return { kind: "estimate", ticket };
  const unit = uuidParam(params, "unit"), room = uuidParam(params, "room");
  if (unit) {
    const result = await ownerUnit(session, unit, room);
    if (result.state === "ready" && !result.unit.vacant) {
      const query = new URLSearchParams();
      for (const key of ["via", "nk", "nt", "nz"]) { const v = params[key]; if (typeof v === "string") query.set(key, v); }
      if (room) query.set("room", room);
      query.set("property", property); if (ticket) query.set("ticket", ticket);
      redirect(`/o/units/${encodeURIComponent(unit)}?${query.toString()}`);
    }
  }
  return { kind: "parent", property, notice: <><NotificationStyles />
    <NotificationContextLine context={readNotificationContext(params)} locale={session.locale} now={new Date()} /></> };
}

/** O-UNIT landing: forbidden → N-DEEP; vacant → 首頁 parent at P; the repair no longer listed → this page + line. */
export function ownerUnitLanding(session: Session, params: Params, state: "forbidden" | "vacant" | "ready", listed: boolean, company: string): React.ReactNode | "home" | null {
  if (!fromNotification(params)) return null;
  if (state === "forbidden") return <><NotificationStyles /><NotificationDeniedV3 locale={session.locale} party="o" company={company} homeHref="/o" /></>;
  if (state === "vacant") return "home";
  if (listed) return null;
  return <><NotificationStyles /><NotificationContextLine context={readNotificationContext(params)} locale={session.locale} now={new Date()} /></>;
}
export function ownerHomeHref(params: Params) {
  const query = new URLSearchParams();
  for (const key of ["via", "nk", "nt", "nz", "property"]) { const v = params[key]; if (typeof v === "string") query.set(key, v); }
  return `/o?${query.toString()}#owner-property-${typeof params.property === "string" ? params.property : ""}`;
}

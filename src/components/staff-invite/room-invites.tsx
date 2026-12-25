import React from "react";
import type { Locale } from "../../i18n";
import type { RoomInviteLine } from "../../server/b102-room-invites";
import { LeaseInviteGuidance } from "./lease-guidance";
import { UnitsBackV4 } from "../v4/units-back";

export function RoomInviteList({ locale, place, rooms, roomInviteOn = false }: {
  locale: Locale; place: string; origin?: string; rooms: RoomInviteLine[]; roomInviteOn?: boolean;
}) {
  return <section className="staff-invite si-room-list" data-testid="room-invite-list">
    <UnitsBackV4 locale={locale} />
    <h1>{place}</h1>
    <ul>{rooms.map(room => <li key={room.roomId} className="si-room-line">
      <span className="si-room-label">{room.label}</span>
      <LeaseInviteGuidance locale={locale} leaseId={room.currentLeaseId} roomId={room.roomId} roomInviteOn={roomInviteOn} />
    </li>)}</ul>
  </section>;
}

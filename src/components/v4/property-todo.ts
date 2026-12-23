import { readRenewals } from "../../server/b071-renewal";
import { renewalLane } from "../../server/b071-renewal-lane";
import { readInviteFailureTurns } from "../../server/esign/create-signing-state";
import type { PropertyReady } from "../../server/b3-property";
import type { Session } from "../../server/types";
import { expiringLeases, failuresByRoom, renewalNeedsIntent } from "../v3/m/properties/overview-data";
import { rowUrgencies, type RoomUrgency } from "../v3/m/properties/overview-rules";
import type { Mgt172Rooms } from "../v3/m/properties/room-rows";

const readers = { readInviteFailureTurns, renewalLane, readRenewals };

/** Everything waiting on this property. The 3.0 page reads until it finds the most urgent thing and stops; this reads only
 * what that stop left out, through the same admitted readers. Nothing waiting, or only one thing possible: no read. */
export async function readPropertyTodos(session: Session, data: PropertyReady, rooms: Mgt172Rooms, found: RoomUrgency[], deps: typeof readers = readers, now = new Date()): Promise<RoomUrgency[]> {
  const local = rowUrgencies(rooms), first = found[0]?.kind;
  const stoppedAtRent = local.some(item => item.kind === "overdue" || item.kind === "reported");
  const failed = async (): Promise<RoomUrgency[]> => {
    if (!rooms.manage || !(stoppedAtRent || first === "inviteFailed")) return [];
    const failures = await deps.readInviteFailureTurns(session, data.id).catch(() => null);
    return failuresByRoom(failures, data.rows, rooms).map(({ failure, roomId }) => ({ kind: "inviteFailed", roomId, date: failure.failedAt }));
  };
  const renewals = async (): Promise<RoomUrgency[]> => {
    const leases = expiringLeases(data.rows, now);
    const unread = stoppedAtRent || first === "inviteFailed" || local.some(item => item.kind === "joined") || (first === "renewal" && leases.length > 1);
    if (!leases.length || !unread || await deps.renewalLane(session.orgId).catch(() => "off" as const) !== "v3") return [];
    const open = new Set((await deps.readRenewals(session, leases.map(row => row.leaseId!)).catch(() => [])).filter(renewalNeedsIntent).map(item => item.leaseId));
    return leases.filter(row => open.has(row.leaseId!)).map(row => ({ kind: "renewal", roomId: row.id, date: row.endDate!, href: `/m/leases/${row.leaseId}/renewal` }));
  };
  const more = (await Promise.all([failed(), renewals()])).flat();
  // What 3.0 found stays, also when the wider read fails.
  return [...local, ...found, ...more.filter(item => !found.some(known => known.kind === item.kind && known.roomId === item.roomId))];
}

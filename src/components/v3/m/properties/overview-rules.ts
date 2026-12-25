import type { PropertyRoom } from "../../../../server/b3-property-rules";
import type { Mgt172Room, Mgt172Rooms } from "./room-rows";

export const rentOrder = ["paid", "future", "due_today", "reported", "overdue"] as const;
export type RentWord = typeof rentOrder[number];

/** The word a room counts under, in both looks: the summary's number, the filter's number, the rows it finds and the things to do all ask here.
 * A room whose former tenant owes counts by that alone (`owed`): 「已回報・待確認」 while a payment is reported, else 「逾期未繳」 once one of those bills is past
 * its due day (MGT-231-AC4), before that under no word. */
export function roomRentWord(row: Pick<Mgt172Room, "rent" | "owed"> | undefined) {
  return row?.owed ? row.owed.reported ? "reported" as const : row.owed.late ? "overdue" as const : null : row?.rent?.status ?? null;
}

// MGT-173-AC1: the same one-target-per-row projection as MGT-172, not
// propertyTotals' active OR pending_signature occupancy or a second rent roll.
export function propertySummary(rows: PropertyRoom[], projection?: Mgt172Rooms) {
  const counts = rentOrder.map(status => ({
    status, count: projection?.money ? rows.filter(row =>
      roomRentWord(projection.rows.find(r => r.id === row.id)) === status).length : 0,
  })).filter(item => item.count > 0);
  return { occupied: rows.filter(row => row.leaseStatus === "active" && row.occupied).length, total: rows.length, counts };
}

export type UrgencyKind = "overdue" | "reported" | "inviteFailed" | "joined" | "renewal" | "missing";
export type RoomUrgency = {
  kind: Exclude<UrgencyKind, "missing">; roomId: string; date?: string; href?: string;
  /** Of a tenant who has left: said as in the room's row, without a month. */ owed?: { amount: string; currency: string; reported?: true };
};
export type Urgency = RoomUrgency & { label: string; tone: "danger" | "warn" } | {
  kind: "missing"; count: number; href: string; tone: "warn";
};
const priority = ["overdue", "reported", "inviteFailed", "joined", "renewal"] as const;
/** Every candidate, most urgent first. The page's one line is the first; the Brand 4.0 page lists them all. */
export function urgentList(rows: {id:string;label:string}[], candidates: RoomUrgency[]) {
  return candidates.filter(item => rows.some(row => row.id === item.roomId)).sort((a,b) =>
    priority.indexOf(a.kind) - priority.indexOf(b.kind)
    || (a.date ?? "\uffff").localeCompare(b.date ?? "\uffff")
    || rows.findIndex(row => row.id === a.roomId) - rows.findIndex(row => row.id === b.roomId))
    .map(item => ({...item, label: rows.find(row => row.id === item.roomId)!.label,
      tone: item.kind === "overdue" || item.kind === "inviteFailed" ? "danger" as const : "warn" as const}));
}
export function mostUrgent(rows: {id:string;label:string}[], candidates: RoomUrgency[]): Urgency | undefined {
  return urgentList(rows, candidates)[0];
}
/** The bills of a lease, in both looks. */
export const owedHref = (leaseId: string) => `/m/leases/${encodeURIComponent(leaseId)}?tab=ledger`;
/** What the room rows already say: overdue, reported, and joined without a lease. No read. */
export function rowUrgencies(projection: Mgt172Rooms | undefined): RoomUrgency[] {
  const candidates: RoomUrgency[] = [];
  for (const row of projection?.rows ?? []) {
    const status = projection?.money ? roomRentWord(row) : null;
    if (row.owed) { if (status === "overdue" || status === "reported") candidates.push({kind:status,roomId:row.id,date:row.owed.late,href:owedHref(row.owed.leaseId),
      owed:{amount:row.owed.amount,currency:row.owed.currency,...(row.owed.reported ? {reported:true as const} : {})}}); }
    else if (status === "overdue" || status === "reported") candidates.push({
      kind: status, roomId: row.id, date: row.rent?.dueDate,
      href: row.leaseId ? `/m/leases/${encodeURIComponent(row.leaseId)}` : undefined,
    });
    if (!row.leaseStatus && row.invite?.state === "joined") candidates.push({
      kind: "joined", roomId: row.id, date:row.invite.joinedAt, href: row.tenantHref ?? (projection?.manage ? `/m/tenants/${encodeURIComponent(row.invite.contactId)}` : undefined),
    });
  }
  return candidates;
}
export function propertyUrgency(rows: PropertyRoom[], projection: Mgt172Rooms | undefined, extra: RoomUrgency[], missing: number): Urgency | undefined {
  const matched = mostUrgent(rows.map(row => ({id:row.id,label:row.label || row.unitLabel})), [...extra, ...rowUrgencies(projection)]);
  if (matched) return matched;
  return missing ? {kind:"missing",count:missing,href:"#property-missing",tone:"warn"} : undefined;
}

export type MissingItem = { key: "roomType" | "address" | "owner" | "money"; href: string };
// MGT-173-AC3 「only what is not done」, judged on what the page shows (audit P-4, principle 6):
// 補屋主 when there is no CURRENT owner (callers pass the current owner, matching each row's ownerReady);
// 補地址／樓層 only when the shown address is empty or a 戶 has no 樓層. Without the floor fact (older
// callers) a row's combined address check stands.
export function missingPropertyItems(rows: PropertyRoom[], id: string, moneyMissing: boolean, ownerMissing: boolean, propertyAddressPresent: boolean): MissingItem[] {
  const edit = `/m/properties/${encodeURIComponent(id)}/edit`;
  const space = (row: PropertyRoom) => `/m/units/${row.kind === "room" ? "room" : "whole"}/${encodeURIComponent(row.id)}`;
  const room = rows.find(row => row.pending.includes("roomType"));
  const floor = rows.find(row => row.floorReady === false || (row.floorReady === undefined && row.pending.includes("address")));
  return [
    // MGT-178-AC8: 「補房型」 opens the first such room with the 房間資料 dialog open on 房型.
    ...(room ? [{key:"roomType" as const, href:`${space(room)}?edit=roomType`}] : []),
    ...(floor || !propertyAddressPresent ? [{key:"address" as const, href:floor && propertyAddressPresent && (floor.floorReady === false || (floor.propertyAddressReady ?? true)) ? space(floor) : edit}] : []),
    ...(ownerMissing || rows.some(row => row.pending.includes("owner")) ? [{key:"owner" as const,href:edit}] : []),
    ...(moneyMissing ? [{key:"money" as const,href:`/m/properties/${encodeURIComponent(id)}/financial`}] : []),
  ];
}

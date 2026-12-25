import type { RoomUrgency, Urgency } from "../properties/overview-rules";
import { propertyUrgency } from "../properties/overview-rules";
import type { PropertyRoom } from "../../../../server/b3-property-rules";
import type { Mgt172Rooms } from "../properties/room-rows";
import type { InviteCardData } from "../../../../server/invite-card";

export type Turn = "mine" | "waiting" | "rest";
export type ListTab = "all" | Exclude<Turn, "rest">;
export type TurnRow = { turn: Turn };
export function listTab(value?: string): ListTab {
  return value === "mine" || value === "waiting" ? value : "all";
}
export function listCounts(rows: readonly TurnRow[]) {
  return {all: rows.length, mine: rows.filter(r => r.turn === "mine").length, waiting: rows.filter(r => r.turn === "waiting").length};
}
export function rowsForTab<T extends TurnRow>(rows: readonly T[], tab: ListTab): T[] {
  return tab === "all" ? [...rows] : rows.filter(r => r.turn === tab);
}
export function fill(text: string, vars: Record<string, string | number>) {
  return Object.entries(vars).reduce((out, [key, value]) => out.replaceAll(`{${key}}`, String(value)), text);
}
export function listPhone(phone?: string | null) {
  if (!phone) return null;
  const tw = phone.match(/^(?:\+886|0)(9\d{2})(\d{3})(\d{3})$/);
  return tw ? `0${tw[1]}-${tw[2]}-${tw[3]}` : phone;
}

// AC1/AC2: preserve the MGT-173 priority within each turn, but never let an
// overdue rent (waiting) hide a manager's work. Missing is below room urgency.
export function propertyListTurn(rows: PropertyRoom[], projection: Mgt172Rooms, extra: RoomUrgency[], missing: number): {turn: Turn; urgency?: Urgency; vacant?: boolean} {
  const mine = propertyUrgency(rows, {...projection, rows:projection.rows.map(r => ({...r,rent:r.rent?.status === "overdue" ? undefined : r.rent,owed:r.owed?.reported ? r.owed : undefined}))}, extra.filter(r=>r.kind!=="overdue"), missing);
  if (mine) return {turn:"mine",urgency:mine};
  const vacant = projection.rows.some(r => !r.leaseStatus && !r.invite);
  if (vacant) return {turn:"mine",vacant:true};
  const waiting = propertyUrgency(rows, projection, extra, 0);
  return waiting ? {turn:"waiting",urgency:waiting} : projection.rows.some(r=>r.leaseStatus==="pending_signature"||r.invite?.state==="pending") ? {turn:"waiting"} : {turn:"rest"};
}

/** ended: the tenant has left, or the nightly job has ended the lease. The word is 「已結束」, never 「即將到期」, 「待補資料」 or 「逾期未繳」; what is still open keeps the lease in its part of the list. */
export function leaseListTurn(facts: {status: string; reported: boolean; overdue: boolean; renewal: boolean; gap: boolean; ended?: boolean}) {
  if (facts.reported) return {turn:"mine",status:"reported"} as const;
  if (facts.renewal && !facts.ended) return {turn:"mine",status:"renewal"} as const;
  if (facts.gap && !facts.ended) return {turn:"mine",status:"gap"} as const;
  if (facts.ended) return {turn:facts.overdue ? "waiting" : "rest",status:"ended"} as const;
  if (facts.overdue) return {turn:"waiting",status:"overdue"} as const;
  if (facts.status === "pending_signature") return {turn:"waiting",status:"pending_signature"} as const;
  return {turn:"rest",status:facts.status} as const;
}

export function tenantListTurn(facts: {former:boolean; joined:boolean; leaseStatus:string|null; phone?:string|null; canViewPhone:boolean; invite?:InviteCardData["state"]; failed?:boolean}): Turn {
  if (facts.former) return "rest";
  if (facts.failed || facts.invite === "none" || (facts.joined && !facts.leaseStatus) || (facts.canViewPhone && !facts.phone)) return "mine";
  return !facts.joined && (facts.invite === "pending" || facts.invite === "elsewhere") ? "waiting" : "rest";
}

export function roomListTurn(row: {leaseStatus:string|null;invite?:{state:"joined"|"pending"}}): Turn {
  if (row.leaseStatus === "pending_signature") return "waiting";
  if (row.leaseStatus) return "rest";
  return row.invite?.state === "pending" ? "waiting" : "mine";
}

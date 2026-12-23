import { daysBetween } from "@/lib/b071-renewal-ui";
import type { Locale } from "@/i18n";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { moneyLabel } from "@/server/format";
import type { PropertyRoom } from "@/server/b3-property-rules";
import { displaySampleName } from "@/server/sandbox-data";
import { mgt172RoomStatus } from "../v3/m/properties/room-row-rules";
import type { Mgt172Rooms } from "../v3/m/properties/room-rows";
import { listDate } from "../v3/m/wide-list-format";

export type RoomKind = "overdue" | "reported" | "vacant" | "";
export type RoomCell = {
  id: string; no: string; name: string; word: string; tone: "danger" | "warn" | "ok" | "mute";
  kind: RoomKind; ending: boolean; end: string; amount: string; href?: string; unit: string; floor: number | null;
};
export type Floor = { n: number; label: string; ids: string[] };

/** 樓層 is free text. Only a plain floor counts (「3F」「3」「3樓」「B1」「地下1樓」); anything else is not guessed. */
export function readFloor(text: string | null | undefined): number | null {
  const found = /^(B|地下)?\s*0*([1-9]\d{0,2})\s*(F|樓|層)?$/.exec((text ?? "").normalize("NFKC").trim().toUpperCase());
  return found ? (found[1] ? -1 : 1) * Number(found[2]) : null;
}
export const floorLabel = (n: number) => n < 0 ? `B${-n}` : `${n}F`;

/** The same room rows as 3.0 (MGT-172), one cell each. */
export function roomCells(rows: PropertyRoom[], rooms: Mgt172Rooms, { locale, today, hrefs }: { locale: Locale; today: string; hrefs?: Record<string, string> }): RoomCell[] {
  const m = moneyPageCopy(locale), p = propertyCopy(locale);
  const label = (row: PropertyRoom) => displaySampleName(row.label.trim() || row.unitLabel.trim()) || p.whole;
  // Two units may both have a room A: then every room also carries its unit.
  const twice = new Set(rows.map(label)).size < rows.length;
  return rows.flatMap(row => {
    const room = rooms.rows.find(item => item.id === row.id);
    if (!room) return [];
    const bill = rooms.money && row.leaseStatus === "active" ? room.rent?.status : null;
    const unit = displaySampleName(row.unitLabel.trim()), vacant = !row.leaseStatus && !room.invite;
    const floor = readFloor(row.floor);
    return [{
      id: row.id, unit, floor,
      no: twice && row.kind === "room" && unit ? `${unit} ${label(row)}` : label(row),
      name: displaySampleName(room.invite?.name ?? room.personName ?? ""),
      word: bill && bill !== "stopped" ? m[bill] : mgt172RoomStatus(room, locale).status,
      tone: bill === "overdue" ? "danger" : bill === "reported" || (!row.leaseStatus && room.invite?.state === "joined") ? "warn" : bill === "paid" ? "ok" : "mute",
      kind: bill === "overdue" || bill === "reported" ? bill : vacant ? "vacant" : "",
      ending: row.leaseStatus === "active" && !!row.endDate && daysBetween(today, row.endDate) >= 0 && daysBetween(today, row.endDate) <= 60,
      end: room.leaseId && room.endDate ? listDate(room.endDate, room.endDate, true) : "",
      amount: room.rent ? moneyLabel(room.rent.amount, room.rent.currency, locale) : "",
      href: hrefs?.[row.id],
    }];
  });
}

/** The building, top floor first; null when any room's floor cannot be read. */
export function floorPlan(cells: RoomCell[]): Floor[] | null {
  if (!cells.length || cells.some(cell => cell.floor === null)) return null;
  return [...new Set(cells.map(cell => cell.floor!))].sort((a, b) => b - a)
    .map(n => ({ n, label: floorLabel(n), ids: cells.filter(cell => cell.floor === n).map(cell => cell.id) }));
}

// MGT-179 物件頁「新增房間」 (hub 07-brand/brand-3.0-1113/stories.md MGT-179-AC1…AC4; room-1214 frame 6). Pure rules
// shared by the dialog (prefill, the entry's visibility, inline errors) and the server writer (which re-checks all of it).
import { B042B_MAX_ROOMS, B042B_WHOLE_LABEL } from "./b042b-property-new-rules";

/** MGT-178-AC4's 房型 options (the app's existing 3.0 words): 套房, 雅房, 獨立套房, 其他. Blank stores 'unspecified'. */
export const MGT179_ROOM_TYPES = ["suite", "shared_bath", "studio", "other"] as const;
export type Mgt179RoomType = (typeof MGT179_ROOM_TYPES)[number];
/** One active 分房 戶 of the property, with its active room names (R41's rows). */
export type Mgt179Unit = { id: string; label: string; rooms: readonly string[] };
/** What R41 needs to offer 「新增房間」; present only for admin/manager on a property with a 分房 戶. */
export type Mgt179AddRoom = { propertyId: string; propertyName: string; units: readonly Mgt179Unit[] };
/** roomType null: a value that is not one of the options (refused by the writer, never stored). */
export type Mgt179Input = { propertyId: string; unitId: string; label: string; roomType: Mgt179RoomType | "" | null; submitToken: string };
export type Mgt179LabelError = "required" | "taken";

/** MGT-179-AC1: the 戶 that can take another room (MGT-80-AC2, 30 per 戶). None left hides the entry. */
export function mgt179OpenUnits(units: readonly Mgt179Unit[]): Mgt179Unit[] {
  return units.filter(unit => unit.rooms.length < B042B_MAX_ROOMS);
}

/** MGT-179-AC2: a blank 單位號碼 reads 「整戶」 (MGT-79-AC7). B-042b stores a blank 分房 單位號碼 as the property's name
 * (OQ-B042-07), so that label reads 「整戶」 too. */
export function mgt179UnitName(label: string, propertyName: string) {
  const value = label.trim();
  return !value || value === propertyName.trim() ? B042B_WHOLE_LABEL : value;
}

/** MGT-179-AC2: the next letter when every room name of the 戶 is a single letter A–Z (A, B, C…); otherwise blank.
 * A 戶 with no room starts at A; after Z there is no next letter. */
export function mgt179NextRoomLabel(rooms: readonly string[]) {
  const names = rooms.map(room => room.trim());
  if (!names.every(name => /^[A-Z]$/.test(name))) return "";
  const last = names.reduce((max, name) => Math.max(max, name.charCodeAt(0)), 64);
  return last < 90 ? String.fromCharCode(last + 1) : "";
}

/** MGT-179-AC2 (as MGT-178-AC4): 房號 empty →「請輸入房號。」; already a room of this 戶 →「此房號已在使用。」. The server
 * also counts archived rooms (the unique (unit_id, label) key), which the dialog cannot see. */
export function mgt179LabelError(label: string, rooms: readonly string[] = []): Mgt179LabelError | null {
  const value = label.trim();
  if (!value) return "required";
  return rooms.some(room => room.trim() === value) ? "taken" : null;
}

const text = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";

/** Server actions receive untrusted values: rebuild the input from known fields only. Nothing names an org. */
export function mgt179InputFrom(raw: unknown): Mgt179Input {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const roomType = text(value.roomType, 40);
  return {
    propertyId: text(value.propertyId, 64).trim(),
    unitId: text(value.unitId, 64).trim(),
    label: text(value.label, 80),
    roomType: !roomType ? "" : (MGT179_ROOM_TYPES as readonly string[]).includes(roomType) ? roomType as Mgt179RoomType : null,
    submitToken: text(value.submitToken, 80).trim(),
  };
}

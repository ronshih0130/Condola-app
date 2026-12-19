// MGT-179 物件頁「新增房間」 (hub 07-brand/brand-3.0-1113/stories.md MGT-179-AC1…AC4; room-1214 frame 6). Pure rules
// shared by the dialog (prefill, the entry's visibility, inline errors) and the server writer (which re-checks all of it).
import { B042B_MAX_ROOMS, B042B_WHOLE_LABEL } from "./b042b-property-new-rules";

/** MGT-178-AC4's 房型 options (the app's existing 3.0 words): 套房, 雅房, 獨立套房, 其他. Blank stores 'unspecified'. */
export const MGT179_ROOM_TYPES = ["suite", "shared_bath", "studio", "other"] as const;
export type Mgt179RoomType = (typeof MGT179_ROOM_TYPES)[number];
/** One active 分房 戶 of the property: its active room names (R41's rows; they count toward 30) and its archived room
 * names (they count toward nothing, but their names stay taken by the unique (unit_id, label) key). */
export type Mgt179Unit = { id: string; label: string; rooms: readonly string[]; archived: readonly string[] };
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

/** Every name this 戶 has used, archived rooms included: the set the writer's uniqueness check reads. */
export function mgt179TakenNames(unit: Pick<Mgt179Unit, "rooms" | "archived">): string[] {
  return [...unit.rooms, ...unit.archived].map(name => name.trim());
}

/** MGT-179-AC2 prefill for a 戶: the series rule applied to every taken name, so it never suggests a name the server
 * refuses. Changing the series (e.g. 「房間 A」 → 「房間 B」) is a change to mgt179NextRoomLabel only. */
export function mgt179PrefillLabel(unit: Pick<Mgt179Unit, "rooms" | "archived">) {
  return mgt179NextRoomLabel(mgt179TakenNames(unit));
}

/** The series rules. MGT-179-AC2: the next letter when every name is a single letter A–Z (A, B, C…), or — CoS tier-2
 * ruling 12/18 (option A) — when every name is B-042b's 「房間 {letter}」 (b042bRoomLabels: 房間 A, 房間 B → 房間 C).
 * The two series never mix; anything else is blank. No name starts at A; after Z there is no next letter. */
const MGT179_SERIES = [{ pattern: /^([A-Z])$/, prefix: "" }, { pattern: /^房間 ([A-Z])$/, prefix: "房間 " }] as const;

export function mgt179NextRoomLabel(rooms: readonly string[]) {
  const names = rooms.map(room => room.trim());
  if (!names.length) return "A";
  const series = MGT179_SERIES.find(({ pattern }) => names.every(name => pattern.test(name)));
  if (!series) return "";
  const last = names.reduce((max, name) => Math.max(max, (series.pattern.exec(name)?.[1] ?? "@").charCodeAt(0)), 64);
  return last < 90 ? `${series.prefix}${String.fromCharCode(last + 1)}` : "";
}

/** MGT-179-AC2 (as MGT-178-AC4): 房號 empty →「請輸入房號。」; one of the 戶's taken names (mgt179TakenNames, archived
 * included) →「此房號已在使用。」. The writer re-checks under the 戶 lock. */
export function mgt179LabelError(label: string, taken: readonly string[] = []): Mgt179LabelError | null {
  const value = label.trim();
  if (!value) return "required";
  return taken.some(name => name.trim() === value) ? "taken" : null;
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

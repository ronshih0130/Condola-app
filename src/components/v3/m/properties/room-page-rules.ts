import { mgt174Copy } from "../../../../i18n/lanes/brand-v3-mgt174";
import { tenantOneCopy } from "../../../../i18n/lanes/brand-v3-tenant-one";
import { mgt178Copy } from "../../../../i18n/lanes/brand-v3-mgt178";
import type { Locale } from "../../../../i18n";
import type { Urgency } from "./overview-rules";
import type { Mgt172Room } from "./room-rows";

export type Mgt178Kind = "room" | "whole_unit";
/** The row's current lease (the MGT-172 row rule: current until it ends, then the next one). */
export type Mgt178Lease = { status: "active" | "pending_signature" | "draft"; startDate: string | null; endDate: string | null; tenant: string | null };

/** The lease before or after it, on one line of the page (MGT-202-AC5c). day: its start, or the day the tenant left. */
export type Mgt178Neighbour = { leaseId: string; day: string; tenant: string | null; owed?: string | null; reported?: true };
export type Mgt178Leases = { lease: Mgt178Lease | null; next: Mgt178Neighbour | null; former: Mgt178Neighbour | null;
  /** The bills of a tenant before `former`, who is the last one and owes nothing (MGT-231). */ earlier?: { leaseId: string; owed: string; reported?: true } | null };

/** MGT-178-AC1: CJK text next to a Latin/digit room name gets one space, as in the frames (「住 3G，」). */
export function placeIn(before: string, place: string, after: string) {
  const cjk = /[㐀-鿿]/;
  const lead = before && cjk.test(before.slice(-1)) && /^[A-Za-z0-9]/.test(place) ? " " : "";
  const tail = after && cjk.test(after[0]) && /[A-Za-z0-9]$/.test(place) ? " " : "";
  return `${before}${lead}${place}${tail}${after}`;
}
function fill(pattern: string, name: string, place: string, date = "") {
  const at = pattern.indexOf("{單位}");
  const named = (text: string) => text.replace("{姓名}", name).replace("{date}", date);
  return at < 0 ? named(pattern) : placeIn(named(pattern.slice(0, at)), place, named(pattern.slice(at + "{單位}".length)));
}

/** MGT-178-AC1 line 1: MGT-174-AC1's states, sentences and fallbacks for this room, plus the two room-only states. */
export function roomLine1({ kind, place, lease, invite, today, locale }: {
  kind: Mgt178Kind; place: string; lease: Mgt178Lease | null; invite?: Mgt172Room["invite"]; today: string; locale: Locale;
}): string | undefined {
  const c = mgt178Copy(locale);
  if (lease) {
    if (!lease.tenant) return kind === "room" ? c.noTenant : c.noTenantUnit;
    const notStarted = lease.status !== "active" || (!!lease.startDate && lease.startDate > today);
    // MGT-174-AC1 「將住」 needs the start date; 「住…租約到」 needs the end date. Otherwise no line 1 (its fallback).
    if (notStarted) return lease.startDate ? fill(mgt174Copy.future, lease.tenant, place, lease.startDate) : undefined;
    if (!lease.endDate) return undefined;
    const active = tenantOneCopy(locale).lead;
    return locale === "zh-TW" ? fill(active.replace("{name}", "{姓名}").replace("{unit}", "{單位}"), lease.tenant, place, lease.endDate)
      : active.replace("{name}", lease.tenant).replace("{unit}", place).replace("{date}", lease.endDate);
  }
  if (invite) return fill(invite.state === "joined" ? mgt174Copy.joined : mgt174Copy.invited, invite.name, place);
  return kind === "whole_unit" ? c.vacantUnit : c.vacantRoom;
}

/** MGT-178-AC1 line 2: MGT-173 items 1, 2, 3 and 5 only. Item 4 (joined) is line 1's job here. Item 3 links to the
 * lease page's invite card when there is a lease, otherwise to the tenant page's invite card (MGT-174-AC1). */
export function roomLine2(urgency: Urgency | undefined, row: Mgt172Room | undefined): Urgency | undefined {
  if (!urgency || urgency.kind === "missing" || urgency.kind === "joined") return undefined;
  if (urgency.kind === "inviteFailed" && !urgency.href && row?.tenantHref && !row.leaseId)
    return { ...urgency, href: `${row.tenantHref.split("#")[0]}#tenant-invite` };
  return urgency;
}

/** MGT-178-AC3/AC4 boundary (MGT-172-AC1): the list price shows only while the room has no lease that has not ended. */
export function showsListPrice(leaseStatus: string | null) {
  return leaseStatus === null;
}

export const MGT178_ROOM_TYPES = ["suite", "shared_bath", "studio", "other"] as const;
export const MGT178_ELECTRICITY = ["submeter", "by_reading", "shared", "tenant_direct"] as const;

/** How a room's electricity is charged, as the page says it. submeter and by_reading are billed the same, so they are one choice, 「各房獨立電表」
 * (a home let as a whole: 「依電表度數」); shared is 「屋主負擔（含在租金）」 of 編輯物件. A stored value is offered as it is stored, so saving something else
 * never rewrites it. Newly chosen it is submeter, for a home too: the official lease writes its electricity terms only for that one.
 * Three things, each said for itself (Ron 2026-12-29, through the CoS): the room's own way; the way of its home, which billing follows while
 * the room has none; and the import's mark 「含在租金」. A room without a way is 「未設定」. Nothing is guessed from the mark or from the home. */
export type Mgt178Way = "unset" | "meter" | "included" | "direct" | "even";
const METERED = ["submeter", "by_reading"], WAYS: Record<string, Mgt178Way> = { submeter: "meter", by_reading: "meter", shared: "included", tenant_direct: "direct", even: "even" };
export function electricityWay({ electricity }: { electricity: string | null; electricityIncluded?: boolean | null; unitElectricity?: string | null }): Mgt178Way | null {
  return electricity ? WAYS[electricity] ?? null : "unset";
}
/** The way of the room's home, for a room without one of its own: billing takes the room's way, else its home's. Only when the home has one. */
export function inheritedWay({ electricity, unitElectricity }: Parameters<typeof electricityWay>[0]): Mgt178Way | null {
  return !electricity && unitElectricity ? WAYS[unitElectricity] ?? null : null;
}
/** The import's mark 「含在租金」. It is no way of charging: nothing is billed, or left out, because of it. */
export const markedInRent = ({ electricityIncluded }: Parameters<typeof electricityWay>[0]) => electricityIncluded === true;
export function electricityChoices(space: Parameters<typeof electricityWay>[0]) {
  const stored = space.electricity ?? "";
  // The same four for every room, imported or not; an older way that is no longer offered (平均分攤) stays as a fifth while it is stored.
  return [{ value: "", way: "unset" as const }, { value: METERED.includes(stored) ? stored : "submeter", way: "meter" as const },
    { value: "shared", way: "included" as const }, { value: "tenant_direct", way: "direct" as const },
    ...(stored && !(MGT178_ELECTRICITY as readonly string[]).includes(stored) ? [{ value: stored, way: electricityWay(space) }] : [])];
}
/** The price counts only for a meter: the room's own way or, without one, its home's. */
export const chargedByMeter = (electricity: string, unitElectricity?: string | null) => METERED.includes(electricity || (unitElectricity ?? ""));

export type Mgt178Values = {
  label: string; roomType: string; area: string; rent: string; electricity: string; notes: string;
  rate: string; rateReason: string;
};
export type Mgt178FieldError = {
  label?: "required" | "taken"; area?: "positive"; rent?: "positive"; rate?: "invalid";
  /** Server only: a value outside the options (a tampered form). 「—」 keeps the stored value, never an error. */
  roomType?: "invalid"; electricity?: "invalid";
};

/** MGT-178-AC4 field rules, shared by the dialog and the server. Empty optional values clear. */
export function validateRoomValues(kind: Mgt178Kind, values: Mgt178Values, rentShown: boolean): Mgt178FieldError {
  const errors: Mgt178FieldError = {};
  if (kind === "room" && !values.label.trim()) errors.label = "required";
  const area = values.area.trim();
  if (area && !(Number.isFinite(Number(area)) && Number(area) > 0)) errors.area = "positive";
  const rent = values.rent.trim().replace(/,/g, "");
  if (rentShown && rent && !(/^\d+$/.test(rent) && Number(rent) > 0)) errors.rent = "positive";
  const rate = values.rate.trim();
  if (rate && !(Number.isFinite(Number(rate)) && Number(rate) >= 0)) errors.rate = "invalid";
  return errors;
}

/** MGT-178-AC8: the property page's rows open the room page (/m/units/room/{id} or /m/units/whole/{id}). */
export function mgt178RoomHrefs(rows: { id: string; kind: Mgt178Kind }[]) {
  return Object.fromEntries(rows.map(row => [row.id, `/m/units/${row.kind === "room" ? "room" : "whole"}/${encodeURIComponent(row.id)}`]));
}

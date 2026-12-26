import { daysBetween } from "@/lib/b071-renewal-ui";
import type { Locale } from "@/i18n";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { centerCopy } from "@/i18n/lanes/notification-center";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { mgt173Copy } from "@/i18n/lanes/brand-v3-mgt173";
import { brandV4PropertyCopy } from "@/i18n/lanes/brand-v4-property";
import { moneyLabel } from "@/server/format";
import type { PropertyRoom } from "@/server/b3-property-rules";
import { displaySampleName } from "@/server/sandbox-data";
import { roomRentWord, urgentList, type RoomUrgency } from "../v3/m/properties/overview-rules";
import { roomLine1 } from "../v3/m/properties/room-page-rules";
import { mgt172RoomStatus, owedWords, roomBills, roomDayWord } from "../v3/m/properties/room-row-rules";
import type { Mgt172Rooms } from "../v3/m/properties/room-rows";
import { listDate } from "../v3/m/wide-list-format";
import type { RoomPanel } from "./room-panel";
import type { TodoRow } from "./property-todos";

export type RoomKind = "overdue" | "reported" | "vacant" | "";
export type RoomCell = {
  id: string; no: string; name: string; word: string; tone: "danger" | "warn" | "ok" | "mute";
  /** MGT-231-AC4: a free room whose former tenant's bill is overdue or reported. Only for the filters: they find what the summary counts. */
  owed?: "overdue" | "reported";
  kind: RoomKind; ending: boolean; end: string;
  /** 「{date} 起租」 or 「{date} 搬離」, in place of the end date. */ day?: string; amount: string; href?: string; unit: string; floor: number | null;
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
    // Also after the nightly job: then the room has no lease any more, and room.tenantLeft still says whose bill is open.
    const left = row.tenantLeft || !!room.tenantLeft, month = rooms.money && (row.leaseStatus === "active" || left) ? roomRentWord(room) : null, bill = left ? null : month;
    // A room is free until somebody has a lease for it, also when the next tenant is already invited (MGT-231-AC4).
    const unit = displaySampleName(row.unitLabel.trim()), vacant = left || !row.leaseStatus;
    const floor = readFloor(row.floor), day = roomDayWord(room, locale);
    return [{
      id: row.id, unit, floor,
      no: twice && row.kind === "room" && unit ? `${unit} ${label(row)}` : label(row),
      name: displaySampleName(room.invite?.name ?? (left ? "" : room.personName) ?? ""),
      word: bill && bill !== "stopped" ? m[bill] : mgt172RoomStatus(room, locale).status,
      tone: bill === "overdue" ? "danger" : bill === "reported" || (!room.leaseStatus && room.invite?.state === "joined") ? "warn" : bill === "paid" ? "ok" : "mute",
      kind: bill === "overdue" || bill === "reported" ? bill : vacant ? "vacant" : "",
      ...(left && (month === "overdue" || month === "reported") ? { owed: month } : {}),
      ending: row.leaseStatus === "active" && !left && !room.startsOn && !!row.endDate && daysBetween(today, row.endDate) >= 0 && daysBetween(today, row.endDate) <= 60,
      end: room.leaseId && room.endDate && !day ? listDate(room.endDate, room.endDate, true) : "", ...(room.leaseId && day ? { day } : {}),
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

export type TodoWords = Record<"confirm" | "record" | "create" | "room" | "lease", string>;
/** The sentences and order of the 3.0 line (MGT-173), all of them, a bill named as a bill, each with the one place to deal with it. */
export function todoRows(todos: RoomUrgency[], cells: RoomCell[], rooms: Mgt172Rooms, words: TodoWords, locale: Locale): TodoRow[] {
  const own = brandV4PropertyCopy(locale), sentences = mgt173Copy(locale);
  const month = !rooms.month ? "—" : locale === "en" ? new Date(Date.UTC(2026, Number(rooms.month) - 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" }) : rooms.month;
  return urgentList(cells.map(cell => ({ id: cell.id, label: cell.no })), todos).map(item => {
    const cell = cells.find(entry => entry.id === item.roomId)!, known = rooms.rows.find(row => row.id === item.roomId), invite = known?.invite, waits = known?.rent?.waits;
    const money = item.kind === "overdue" || item.kind === "reported";
    const room = cell.href ? { label: words.room, href: cell.href } : undefined;
    const action = item.kind === "reported" && item.href ? { label: words.confirm, href: item.href }
      : item.kind === "renewal" && item.href ? { label: rooms.manage ? words.record : words.lease, href: item.href }
      : item.kind === "joined" && rooms.manage && invite ? { label: words.create, href: `/m/leases/new?roomId=${encodeURIComponent(item.roomId)}&tenantId=${encodeURIComponent(invite.contactId)}` }
      : (item.owed ? undefined : room) ?? (item.href ? { label: words.lease, href: item.href } : undefined);
    return {
      key: `${item.kind}-${item.roomId}`, roomId: item.roomId, tone: item.tone,
      text: item.owed ? `${cell.no} ${owedWords(item.owed, locale)}` : item.kind === "overdue" || item.kind === "reported" ? own[item.kind].replace("{month}", month).replace("{room}", () => cell.no)
        : sentences[item.kind].replace("{date}", item.date ?? "").replace("{房間}", () => cell.no),
      // The amount is what waits, not the monthly rent; unknown, it is left out.
      // Money still owed names who owes it, also after the tenant has left and when the next one is already invited.
      detail: [(!(money && cell.owed) && cell.name) || displaySampleName(known?.personName ?? ""), money && !item.owed && waits ? moneyLabel(waits.amount, waits.currency, locale) : ""].filter(Boolean).join(locale === "en" ? ", " : "，"),
      action: action && { ...action, about: `${action.label}${locale === "en" ? ", " : "，"}${cell.no}` },
    };
  });
}

export type PanelWords = Record<"tenant" | "rent" | "due" | "empty" | "create" | "lease" | "room" | "leases", string>;
/** What opens when a room is pressed (first-wave.md 「房間」): one sentence, the facts, one thing to do, and the way to the
 * full page. Only for rooms this person may open, and only from what the property page has already read. */
export function roomPanels(property: string, rows: PropertyRoom[], cells: RoomCell[], rooms: Mgt172Rooms, todos: TodoRow[], words: PanelWords, locale: Locale): Record<string, RoomPanel> {
  const m = moneyPageCopy(locale), month = mgt172Copy(locale).rentMonth.replace("{month}", rooms.month ?? "—");
  return Object.fromEntries(cells.flatMap(cell => {
    const room = rooms.rows.find(item => item.id === cell.id)!, row = rows.find(item => item.id === cell.id)!;
    if (!cell.href) return [];
    const bill = rooms.money && row.leaseStatus === "active" && !row.tenantLeft && room.rent?.status !== "stopped" ? room.rent?.status : null;
    const lease = rooms.manage && room.leaseId ? `/m/leases/${encodeURIComponent(room.leaseId)}` : undefined;
    // The room is free, and its former tenant's bill still waits: this link says so.
    const bills = rooms.money ? roomBills(room, locale) : undefined;
    const create = rooms.manage && !room.leaseStatus ? { label: words.create, href: `/m/leases/new?roomId=${encodeURIComponent(cell.id)}${room.invite ? `&tenantId=${encodeURIComponent(room.invite.contactId)}` : ""}` } : undefined;
    // The room's own first thing to do; 「看房間」 would only point back here, and the way to an amount still owed is its link. A reported payment has 「去確認」.
    const todo = todos.find(item => item.roomId === cell.id && item.action && item.action.href !== cell.href && (room.owed?.reported || item.action.href !== bills?.href))?.action;
    const main = todo ? { label: todo.label, href: todo.href } : room.invite?.state === "joined" ? create : undefined;
    return [[cell.id, {
      title: [property, cell.no].filter(Boolean).join(" "),
      say: bill ? `${month}${locale === "en" ? ": " : ""}${m[bill]}`
        : rooms.moneyUnread && row.leaseStatus === "active" && !row.tenantLeft && room.rent?.status !== "stopped" ? centerCopy(locale).unknown
        : row.leaseStatus && !row.tenantLeft ? cell.word : roomLine1({ kind: row.kind, place: cell.no, lease: null, invite: room.invite, today: "", locale }) ?? cell.word,
      tone: cell.tone === "mute" ? undefined : cell.tone,
      facts: [...(cell.name ? [[words.tenant, cell.name]] : []), ...(rooms.money ? [[words.rent, cell.amount || words.empty]] : []), ...(cell.day ? [[words.leases, cell.day]] : cell.end ? [[words.due, cell.end]] : [])] as [string, string][],
      main, invite: rooms.manage && room.inviteAvailable ? { targetId: cell.id, place: room.place, callingCode: room.callingCode } : undefined,
      links: [bills, lease && lease !== main?.href ? { label: words.lease, href: lease } : undefined, create && create.href !== main?.href ? create : undefined,
        rooms.manage && room.tenantHref ? { label: words.tenant, href: room.tenantHref } : undefined, { label: words.room, href: cell.href }].filter(link => !!link),
    } satisfies RoomPanel]];
  }));
}

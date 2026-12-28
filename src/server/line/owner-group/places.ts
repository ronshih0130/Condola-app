import { plain } from "../helper/ai-text";

/** One room, or a home let as a whole (`room` null), of the homes this group is about. The names stay on our server. */
export type OwnerPlace = { home: string; name: string; unit: string; unitLabel: string; room: string | null; roomLabel: string | null };
/** A name people may use here, and what it can stand for. `home` = a whole home, not one of its rooms. */
export type PlaceName = { pattern: RegExp; home: boolean; places: readonly OwnerPlace[] };
/** What a question is about. units and rooms side by side; null = no home was named, empty = one was that isn't here. one = a room was named that could be several, whole = only homes were named, no room. */
export type OwnerAbout = { units: string[] | null; rooms: (string | null)[] | null; one: boolean; whole: boolean };

const SEP = "[\\s_之-]*", HAN = "一二三四五六七八九";
/** 1 = 一, 12 = 十二, 25 = 二十五. */
const han = (n: number) => n < 1 || n > 99 ? "" : `${n >= 20 ? HAN[Math.floor(n / 10) - 1] : ""}${n >= 10 ? "十" : ""}${n % 10 ? HAN[n % 10 - 1] : ""}`;
const floorOf = (text: string) => /^[0-9]+$/.test(text) ? Number(text) : Array.from({ length: 99 }, (_, n) => n + 1).find(n => han(n) === text) ?? null;
const part = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
/** The name as people type it: capitals, spaces and dashes don't matter, and 3F is 3樓 and 三樓. Null when nothing is left that could be recognised. */
function loose(label: string): { source: string; key: string } | null {
  const parts = label.replace(/[<>[\]{}#【】〔〕「」『』\ue000-\uf8ff]/g, " ").match(/[0-9一二三四五六七八九十]+\s*(?:樓|[Ff](?![A-Za-z]))|[0-9]+|[A-Za-z]+|[^\s0-9A-Za-z_之-]+/gu) ?? [];
  if (!parts.some(one => /[\p{L}0-9]/u.test(one))) return null;
  const said = parts.map(one => {
    const floor = one.match(/^([0-9一二三四五六七八九十]+)\s*(?:樓|[Ff])$/), n = floor && floorOf(floor[1]);
    return n ? { source: `(?:${n}|${han(n) || n})\\s*(?:f(?![a-z])|樓)`, key: `${n}f` } : { source: part(one), key: one.toLowerCase() };
  });
  return { source: said.map(one => one.source).join(SEP), key: said.map(one => one.key).join("-") };
}
/** 302號, 302室 and 302房 are 302. */
const bare = (label: string) => plain(label).trim().replace(/\s*(?:號房|房間|號|室|房)$/u, "") || plain(label).trim();
const ROOM = "(?:\\s*(?:號房|房間|號|室|房))";
/** A room's name on its own. Too short to stand alone it needs 房 or 室: 「3」 is also a day, 「大」 any word, and 「a」 an English one. */
function roomName(label: string) {
  const name = loose(bare(label));
  if (!name) return null;
  const short = /^(?:[0-9]{1,2}|\p{Script=Han})$/u.test(name.key), letter = /^[a-z]$/.test(name.key);
  return { key: name.key, source: short ? `${name.source}\\s*(?:號房|房間|室|房)` : letter ? `${name.source}(?:${ROOM}|(?!\\s*[a-z']))` : `${name.source}${ROOM}?` };
}
/** A home's name may stand right before a number: 「範例小屋302」. */
const homeName = (label: string) => { const name = loose(plain(label)); return name && { ...name, source: name.source + (/[0-9a-z]$/i.test(name.source) ? "(?![0-9a-z])" : "") }; };
// Not a piece of a longer number, a date or an amount. 「302、305」 and 「302,305」 are two rooms.
const BEFORE = "(?<![0-9a-z]|[0-9][.,:/-]|[$]\\s*)", AFTER = "(?![0-9a-z]|[.:/-][0-9]|,000|[萬千百]|\\s*[元塊])";

/** Every name of these places, the longest first, so that 「範例小屋 302」 is tried before 「302」. */
export function placeNames(places: readonly OwnerPlace[]): PlaceName[] {
  const names = new Map<string, { source: string; home: boolean; places: Set<OwnerPlace> }>();
  const add = (name: { key: string; source: string } | null, place: OwnerPlace, home = false) => {
    if (!name) return;
    const one = names.get(name.key) ?? { source: name.source, home, places: new Set<OwnerPlace>() };
    one.home ||= home; one.places.add(place); names.set(name.key, one);
  };
  for (const place of places) {
    const home = homeName(place.name), unit = roomName(place.unitLabel), room = place.roomLabel === null ? null : roomName(place.roomLabel);
    // One sign is no name of a home.
    if (home && home.key.length > 1) add(home, place, true);
    add(unit, place);
    if (!room) continue;
    add(room, place);
    const flat = loose(bare(place.unitLabel)), last = loose(bare(place.roomLabel!));
    if (flat && last) add({ key: `${flat.key}-${last.key}`, source: `${flat.source}${ROOM}?${SEP}的?${SEP}${last.source}${ROOM}?` }, place);
  }
  return [...names].sort(([a], [b]) => b.length - a.length || a.localeCompare(b)).map(([, one]) => ({
    pattern: new RegExp(`${/^(?:\(\?:)?[0-9A-Za-z]/.test(one.source) ? BEFORE : ""}${one.source}${one.home ? "" : AFTER}`, "giu"), home: one.home, places: [...one.places] }));
}

/** The rooms that the names in one question stand for. `around` = every name in the message: a home beside a room says which one is meant. `elsewhere` = it also names a place that isn't one of ours. */
export function placesMeant(named: readonly PlaceName[], elsewhere: boolean, around: readonly PlaceName[] = named): OwnerAbout {
  const homes = named.filter(one => one.home), rooms = named.filter(one => !one.home), found = new Set<OwnerPlace>();
  let one = false;
  if (!named.length && !elsewhere) return { units: null, rooms: null, one, whole: false };
  // 「範例小屋的 999」: that home is here, the room isn't.
  if (!rooms.length && !elsewhere) homes.forEach(home => home.places.forEach(place => found.add(place)));
  for (const room of rooms) {
    // 「範例小屋 302」 is the 302 of that home, also when another home has one.
    const beside = around.filter(one => one.home), here = beside.length ? room.places.filter(place => beside.some(home => home.places.some(other => other.home === place.home))) : room.places;
    one ||= here.length > 1; here.forEach(place => found.add(place));
  }
  // In one order, whatever the order in the message: the same question is the same question.
  const all = [...found].sort((a, b) => `${a.unit}${a.room ?? ""}`.localeCompare(`${b.unit}${b.room ?? ""}`));
  return { units: all.map(place => place.unit), rooms: all.map(place => place.room), one, whole: !rooms.length };
}

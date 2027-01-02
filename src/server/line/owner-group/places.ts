import { plain } from "../helper/ai-text";

/** One room, or a home let as a whole (`room` null), of the homes this group is about. The names stay on our server. */
export type OwnerPlace = { home: string; name: string; unit: string; unitLabel: string; room: string | null; roomLabel: string | null };
/** A name people may use here, and what it can stand for; without a place it could also be something else. `home` = a whole home, not one of its rooms. */
export type PlaceName = { pattern: RegExp; home: boolean; places: readonly OwnerPlace[] };
/** What a question to the database is about. units and rooms side by side; null = all homes, empty = one that isn't here. */
export type OwnerAbout = { units: string[] | null; rooms: (string | null)[] | null };
/** One room, or a home let as a whole (`room` null), by its ids. */
export type OwnerSpace = { home: string; unit: string; room: string | null };
/** Which homes and rooms. homes null = all of the group; spaces null = all rooms of these homes. */
export type OwnerWhere = { homes: string[] | null; spaces: OwnerSpace[] | null };

const SEP = "[\\s_之-]", HAN = "一二三四五六七八九", SHORT = /^(?:[0-9]{1,2}|[一二三四五六七八九十]{1,3})$/, DASH = "\\s*[_之-]\\s*";
/** What stands between two parts of a name. 「1-2」 is never 12. And in 「302 8月」, 「5樓 2個」 the last number is no room: a short one after a number or a floor needs its dash, 「302-8」. */
const between = (a: string, b: string) => !/^[0-9一二三四五六七八九十]/.test(b) || !/(?:[0-9一二三四五六七八九十]|樓|[0-9]\s*[Ff])$/.test(a) ? `${SEP}*` : SHORT.test(b) ? DASH : /(?:樓|[Ff])$/.test(a) ? `${SEP}*` : `${SEP}+`;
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
  return { source: said.map((one, n) => (n ? between(parts[n - 1], parts[n]) : "") + one.source).join(""), key: said.map(one => one.key).join("-") };
}
/** 302號, 302室 and 302房 are 302. */
const bare = (label: string) => plain(label).trim().replace(/\s*(?:號房|房間|號|室|房)$/u, "") || plain(label).trim();
/** Not the 房 of 房租, and 「8號房租」 is a day. */
const NUMBERED = "(?:\\s*(?:號房|房間|室|房)(?![租客東屋]))", ROOM = `(?:${NUMBERED}|\\s*號)`;
/** A room's name on its own. Too short to stand alone it needs 房 or 室: 「3」 is also a day, 「大」 any word, and 「a」 an English one. */
function roomName(label: string) {
  const name = loose(bare(label));
  if (!name) return null;
  const short = /^(?:[0-9]{1,2}|\p{Script=Han})$/u.test(name.key), letter = /^[a-z]$/.test(name.key);
  return { key: name.key, source: short ? name.source + NUMBERED : letter ? `${name.source}(?:${ROOM}|(?!\\s*[a-z']))` : `${name.source}${ENDS_SHORT.test(name.key) ? NUMBERED : ROOM}?` };
}
const ENDS_SHORT = /(?:^|[^0-9一二三四五六七八九十])(?:[0-9]{1,2}|[一二三四五六七八九十]{1,3})$/, ENDS_NUMBER = /[0-9一二三四五六七八九十]$/;
/** A home's name may stand right before a number: 「範例小屋302」. */
const homeName = (label: string) => { const name = loose(plain(label)); return name && { ...name, source: name.source + (/[0-9a-z]$/i.test(name.source) ? "(?![0-9a-z])" : "") }; };
// Not a piece of a longer number, and no year or month: 「114年11月」 also where a room is called 114, 「套房2月」.
const NUM = "[0-9一二三四五六七八九十]", BEFORE = `(?<![0-9a-z])(?:(?<![一二三四五六七八九十])|(?![一二三四五六七八九十]))`, AFTER = "(?!(?<=[0-9a-z])[0-9a-z])", NO_TIME = "(?!\\s*[年月])";

/** Every name of these places, those of whole homes first and then the longest first, so that 「範例小屋 302」 is tried before 「302」. */
export function placeNames(places: readonly OwnerPlace[]): PlaceName[] {
  const names = new Map<string, { source: string; home: boolean; places: Set<OwnerPlace> }>();
  const add = (name: { key: string; source: string } | null, place: OwnerPlace, home = false) => {
    if (!name) return;
    const one = names.get(name.key) ?? { source: name.source, home, places: new Set<OwnerPlace>() };
    one.home ||= home; one.places.add(place); names.set(name.key, one);
  };
  for (const place of places) {
    // 「安和 302」 in the home 「安和」 is its 302.
    const own = place.unitLabel.startsWith(place.name) ? place.unitLabel.slice(place.name.length) : "", label = /[\p{L}0-9]/u.test(own) ? own : place.unitLabel;
    const home = homeName(place.name), unit = roomName(label), room = place.roomLabel === null ? null : roomName(place.roomLabel);
    // One sign is no name of a home.
    if (home && home.key.length > 1) add(home, place, true);
    add(unit, place);
    if (!room) continue;
    add(room, place);
    const flat = loose(bare(label)), last = loose(bare(place.roomLabel!));
    if (!flat || !last) continue;
    // 「302 8」 could be the start of anything; 「302 8房」 and 「302-8」 are the room.
    const number = bare(place.roomLabel!), gap = `(?:${ROOM}|${SEP}|的)${ENDS_NUMBER.test(bare(label)) && ENDS_NUMBER.test(number[0]) ? "+" : "*"}${last.source}`;
    add({ key: `${flat.key}-${last.key}`, source: flat.source + (between(bare(label), number) === DASH ? `(?:${gap}${NUMBERED}|${DASH}${last.source})` : `${gap}${ENDS_SHORT.test(last.key) ? NUMBERED : ROOM}?`) }, place);
  }
  return [...names].sort(([a, one], [b, two]) => Number(two.home) - Number(one.home) || b.length - a.length || a.localeCompare(b)).map(([key, one]) => ({ home: one.home, places: [...one.places],
    pattern: new RegExp(`${/^(?:\(\?:)?[0-9A-Za-z]/.test(one.source) ? BEFORE : new RegExp(`^${NUM}`).test(one.source) ? `(?<!${NUM})` : ""}${one.source}${one.home ? "" : AFTER}${ENDS_NUMBER.test(key) ? NO_TIME : ""}`, "giu") }));
}
/** Without what only the names are for, and in one order: the same rooms are the same question. */
export const spacesOf = (places: readonly OwnerPlace[]): OwnerSpace[] => [...new Map(places.map(({ home, unit, room }) => [`${unit}${room ?? ""}`, { home, unit, room }])).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, space]) => space);
/**
 * What the names in one message can stand for. A home beside a room says which one is meant. among = one room was named and several fit; nowhere = something was named that isn't here;
 * which = several rooms were named, and one of them fits several.
 */
export function placesMeant(named: readonly PlaceName[]): OwnerWhere | { among: OwnerSpace[] } | { lost: "nowhere" | "which" } {
  const homes = named.filter(one => one.home), rooms = named.filter(one => !one.home), ids = [...new Set(homes.flatMap(one => one.places.map(place => place.home)))].sort();
  if (!rooms.length) return { homes: homes.length ? ids : null, spaces: null };
  // 「範例小屋 302」 is the 302 of that home, also when another home has one. A room that isn't in the home beside it: rather nothing than only the others.
  const fit = rooms.map(room => homes.length ? room.places.filter(place => ids.includes(place.home)) : room.places), all = fit.flat();
  // 「範例小屋302和安和樓」: a home none of whose rooms was named is asked about as a whole, and one answer can't be both.
  if (fit.some(one => !one.length) || homes.some(home => !home.places.some(place => all.some(one => one.home === place.home)))) return { lost: "nowhere" };
  if (fit.some(one => one.length > 1)) return fit.length === 1 ? { among: spacesOf(all) } : { lost: "which" };
  const spaces = spacesOf(all);
  return { homes: [...new Set(spaces.map(one => one.home))].sort(), spaces };
}

import { plain } from "../helper/ai-text";

/** One room, or a home let as a whole (`room` null), of the homes this group is about. The names stay on our server. */
export type OwnerPlace = { home: string; name: string; unit: string; unitLabel: string; room: string | null; roomLabel: string | null };
/** A name people may use here, and what it can stand for; without a place it could also be something else. `home` = a whole home, not one of its rooms. */
export type PlaceName = { pattern: RegExp; home: boolean; places: readonly OwnerPlace[] };
/** What a question is about. units and rooms side by side; null = no home was named, empty = one was that isn't here. one = a room was named that could be several, whole = only homes were named, no room. */
export type OwnerAbout = { units: string[] | null; rooms: (string | null)[] | null; one: boolean; whole: boolean };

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
// Not a piece of a longer number; only 「3F8月」 is plain. Whatever else stands beside it is judged by the rule in assistant/clean.ts: nothing may be left over.
const NUM = "[0-9一二三四五六七八九十]", BEFORE = `(?<![0-9a-z])(?:(?<![一二三四五六七八九十])|(?![一二三四五六七八九十]))`, AFTER = "(?:(?<=[a-z])(?=(?:1[0-2]|0?[1-9])\\s*月)|(?!(?<=[0-9a-z])[0-9a-z]))";

/** 「114年11月」 is a year, also where a room is called 114. 「302年底」 is a room and a day. */
const YEAR_KEY = /^(?:1[0-3][0-9]|(?:19|20)[0-9]{2})$/;
/** A number that could be read as something else is nobody's room: 「302 120度」, and after a short one also a month, a day or the first of several months, 「A2月租金」, 「套房2號前」, 「302-1、2月」. A number right before 月 is always a month. */
const COUNTED = "(?!\\s*(?:[個件間筆期人位塊坪樓度倍隻顆盞扇組種]|元(?!月)|天(?!花)|戶(?!外)|次(?!臥)|點(?![交收])|層(?!板)|台(?![電北中南])|小時|分鐘|星期|禮拜|[%$]))", NO_TIME = `(?!\\s*(?:[月號]|日(?!光))|\\s*[、,/和跟與及到至~-]\\s*${NUM}{1,3}\\s*[月號日])`;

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
  return [...names].sort(([a, one], [b, two]) => Number(two.home) - Number(one.home) || b.length - a.length || a.localeCompare(b)).flatMap(([key, one]) => {
    const name = `${/^(?:\(\?:)?[0-9A-Za-z]/.test(one.source) ? BEFORE : new RegExp(`^${NUM}`).test(one.source) ? `(?<!${NUM})` : ""}${one.source}`, short = ENDS_SHORT.test(key), pattern = (end: string) => new RegExp(name + end, "giu");
    const said = { pattern: pattern(`${one.home ? "" : AFTER}${YEAR_KEY.test(key) ? "(?!\\s*年)" : ENDS_NUMBER.test(key) ? COUNTED + (short ? NO_TIME : "") : ""}`), home: one.home, places: [...one.places] };
    // 「套房2月」 is the room or the month, and nobody chooses: a name that stands for no place, so there is no answer.
    return short ? [said, { pattern: pattern(NO_TIME.replace("(?!", "(?=")), home: false, places: [] }] : [said];
  });
}

/** The rooms that were named, with their homes, as the answer says them. Null when none was. */
export const roomNames = (places: readonly OwnerPlace[], { units, rooms, whole }: OwnerAbout) => units?.length && !whole
  ? places.filter(one => units.some((unit, n) => unit === one.unit && (rooms![n] ?? null) === one.room)).map(one => [one.name, one.unitLabel, one.roomLabel].filter(Boolean).join(" ")) : null;
/** The rooms that the names in one question stand for. A home beside a room says which one is meant. */
export function placesMeant(named: readonly PlaceName[]): OwnerAbout {
  const homes = named.filter(one => one.home), rooms = named.filter(one => !one.home), found = new Set<OwnerPlace>();
  let one = false;
  if (!named.length) return { units: null, rooms: null, one: false, whole: false };
  if (!rooms.length) homes.forEach(home => home.places.forEach(place => found.add(place)));
  for (const room of rooms) {
    // 「範例小屋 302」 is the 302 of that home, also when another home has one.
    const here = homes.length ? room.places.filter(place => homes.some(home => home.places.some(other => other.home === place.home))) : room.places;
    // A room that isn't in the home beside it: rather nothing than only the others.
    if (!here.length) return { units: [], rooms: [], one: false, whole: false };
    one ||= here.length > 1; here.forEach(place => found.add(place));
  }
  // 「範例小屋302和安和樓」: a home none of whose rooms was named is asked about as a whole, and one answer can't be both.
  if (rooms.length && homes.some(home => !home.places.some(one => found.has(one)))) return { units: [], rooms: [], one: false, whole: false };
  // In one order, whatever the order in the message: the same question is the same question.
  const all = [...found].sort((a, b) => `${a.unit}${a.room ?? ""}`.localeCompare(`${b.unit}${b.room ?? ""}`));
  return { units: all.map(place => place.unit), rooms: all.map(place => place.room), one, whole: !rooms.length };
}

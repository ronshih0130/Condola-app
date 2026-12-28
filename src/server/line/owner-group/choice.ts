import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { cardMessage, textMessage } from "../helper/messages";
import { cardSeal } from "../group-link";
import type { LineReplyAction, LineReplyMessage } from "../transport";
import { spacesOf, type OwnerPlace, type OwnerSpace } from "./places";
import type { OwnerBroken, OwnerQuestion } from "./read";
import type { OwnerAsked, OwnerFacts } from "./store";
import { fill, monthName, roomRow, spanName } from "./words";

/** What a button stands for, as far as it goes. A part that is missing is still to be chosen. The button itself carries only a number; this stays in our database for a day. Ids and months, never a name or a word anybody wrote. */
export type OwnerPick = { question?: OwnerQuestion; /** null = all homes of the group. */ homes?: string[] | null; /** null = all rooms of these homes. */ spaces?: OwnerSpace[] | null; /** One room was named and these fit. */ among?: OwnerSpace[];
  /** YYYY-MM. null = a repair without a month. */ month?: string | null; until?: string; /** These months fit. */ months?: string[]; broken?: Exclude<OwnerBroken, "other">; /** The next page of this step's list. */ from?: readonly [step: "home" | "room" | "month", at: number]; /** The homes and rooms as they were on the card. */ seal?: string };
export type OwnerOption = { label: string; pick: OwnerPick };
type Shown = { text: string; options: OwnerOption[]; /** Side by side; undefined = plain buttons for a few short words. */ row?: number };
/** done = everything is known. */
export type OwnerStep = { done: OwnerPick } | Shown;
export type OwnerChoosing = { places: readonly OwnerPlace[]; today: string; /** May homes and rooms be listed for choosing? */ lists: boolean; /** Is more than one owner linked here? Then no report is about all homes. */ several: boolean };

/** THE ONE PLACE that decides whether the choice lists homes and rooms in front of the group: "every" = always, "one" = only where one owner is known, and with several the asker writes the home's name. Ron chose "every" on 2026-12-28. Only homes of owners linked in this group come here at all (app.owner_group_places). */
const LISTS: "every" | "one" = "every";
export const mayList = (owners: number) => (LISTS as string) === "every" || owners === 1;

/** Homes or older months on one card, and short rooms. */
const ROWS = 10, ROOMS = 12, NEWEST = 3, OLDEST = 60;
export const monthBy = (month: string, by: number) => { const at = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + by; return `${Math.floor(at / 12)}-${String(at % 12 + 1).padStart(2, "0")}`; };
/** What is meant without a month: this one for a payment, the last one that has ended for a report. */
export const usualMonth = (question: OwnerQuestion, today: string) => question === "repair" ? null : monthBy(today.slice(0, 7), question === "report" ? -1 : 0);
const labelOf = (place: OwnerPlace) => [place.unitLabel, place.roomLabel].filter(Boolean).join(" "), fullName = (place: OwnerPlace) => `${place.name} ${labelOf(place)}`;
const placesIn = (places: readonly OwnerPlace[], spaces: readonly OwnerSpace[]) => places.filter(one => spaces.some(space => space.unit === one.unit && space.room === one.room));
const sameName = (places: readonly OwnerPlace[], some: readonly OwnerPlace[]) => { const names = some.map(fullName); return places.filter(one => names.includes(fullName(one))); };
const inHomes = (places: readonly OwnerPlace[], homes: readonly string[] | null) => homes ? places.filter(one => homes.includes(one.home)) : places;
const distinct = (all: readonly string[]) => [...new Set(all)];
/** Chinese signs are twice as wide. */
const wide = (text: string) => [...text].reduce((sum, sign) => sum + (/[\u0000-\u00ff]/.test(sign) ? 1 : 2), 0);

/** The homes or rooms by name, so that everybody sees what a button is about: every one of them. */
function whereName({ question, homes, spaces }: OwnerPick, places: readonly OwnerPlace[]): string {
  if (spaces) { const room = roomRow(distinct(placesIn(places, spaces).map(fullName)), distinct(places.map(one => one.name)), Infinity); return question === "report" ? fill(copy.ownerOf, { room }) : room; }
  if (!homes) return copy.allHomes;
  const here = inHomes(places, homes), names = distinct(here.map(one => one.name)).join("、");
  return question === "report" ? names : here.length === 1 ? fullName(here[0]) : `${names}${copy.allRooms}`;
}
const matter = ({ question, broken }: OwnerPick) => question === "repair" ? `${broken && broken !== "quote" ? (copy.repairKinds as Record<string, string>)[broken === "heater" ? "熱水器" : broken] : ""}${copy.kinds.repair}` : copy.kinds[question!];
/** 「範例小屋 302 的 8 月繳款」, and without a place 「8 月繳款」. */
const phrase = (where: string, pick: OwnerPick, today: string) => { const what = `${pick.month ? spanName(pick.month, pick.until, today) : ""}${matter(pick)}`; return where ? `${where}${/[\u0021-\u007e]$/.test(where) ? " " : ""}的${pick.month ? " " : ""}${what}` : what; };

const without = ({ from: _, seal: __, ...pick }: OwnerPick): OwnerPick => pick;
/** Every button that wasn't asked for has the way out beside it. It starts from the beginning: what was understood was wrong. */
const OTHER: OwnerOption = { label: copy.other, pick: {} };
const say = (text: string): Shown => ({ text, options: [] });
/** Then there is no home to choose, and no sentence may ask for one. */
const oneName = (places: readonly OwnerPlace[]) => distinct(places.map(one => one.name)).length < 2;
export const start = (text: string = copy.choose): Shown => ({ text, options: (["report", "paid", "repair"] as const).map(question => ({ label: copy.kinds[question], pick: { question } })) });
export const confirm = (pick: OwnerPick, { places, today }: OwnerChoosing): Shown => ({ text: fill(copy.askThis, { what: phrase(whereName(pick, places), pick, today) }), options: [{ label: copy.yes, pick }, OTHER] });
/** A room that isn't in the home beside it, or names that fit in too many ways. Nothing else of the question is kept: nobody could see it on the card. */
export function lost(why: "nowhere" | "which", question: OwnerQuestion, at: OwnerChoosing): OwnerStep {
  if (!at.lists || why === "which" || oneName(at.places)) return say(copy[why]);
  const step = nextStep({ question }, at);
  return "text" in step ? { ...step, text: copy.nowhereHome } : step;
}

/** Nothing fits a question about the repairs of all homes: one home is chosen, and then all its repairs are asked about. Null = the answer itself says more: it names the home or the month that was asked about, or counts repairs without a room. */
export function noRepair(pick: OwnerPick, facts: OwnerFacts, at: OwnerChoosing): Shown | null {
  if (facts.kind !== "no_repair" || facts.month || facts.loose || pick.homes || !at.lists || oneName(at.places)) return null;
  const step = nextStep({ question: "repair" }, at);
  return "text" in step ? { ...step, text: copy.noRepairHome } : null;
}

/** The next card, or that everything is known. A step with one possibility is left out. */
export function nextStep(asked: OwnerPick, at: OwnerChoosing): OwnerStep {
  const { places, today, lists } = at, fromOf = (step: "home" | "room" | "month", length = Infinity) => asked.from?.[0] === step && asked.from[1] < length ? asked.from[1] : 0;
  if (!asked.question) return start();
  let pick = without(asked);
  const page = (step: "home" | "room", all: readonly OwnerOption[], size: number): OwnerOption[] => { const from = fromOf(step, all.length); return [...all.slice(from, from + size), ...all.length > from + size ? [{ label: copy.more, pick: { ...pick, from: [step, from + size] as const } }] : []]; };
  const names = distinct(places.map(one => one.name)), only = distinct(places.map(one => one.home)).length === 1, homesOf = (name: string) => distinct(places.filter(one => one.name === name).map(one => one.home)).sort();
  if (pick.among) {
    const fit = placesIn(places, pick.among), own = distinct(fit.map(one => one.name)), { among: _, ...rest } = pick;
    if (fit.length === 1) return nextStep({ ...rest, homes: [fit[0].home], spaces: spacesOf(fit) }, at);
    // Two homes of one name with the same room: nobody can choose between them, so it is asked about as one, and the answer says that these words can't tell.
    if (lists && fit.length > 1 && distinct(fit.map(fullName)).length === 1) return nextStep({ ...rest, homes: distinct(fit.map(one => one.home)).sort(), spaces: spacesOf(fit) }, at);
    // Only the same room in every home is a question about the home. 「302」 can also be 302 B in one of them, and then each stands there in full.
    const byHome = own.length === fit.length && distinct(fit.map(labelOf)).length === 1, labels = fit.map(byHome ? one => one.name : own.length === 1 ? labelOf : fullName);
    if (!lists || fit.length > ROWS || distinct(labels).length < fit.length) return say(copy.which);
    const text = own.length === 1 ? fill(copy.pickRoom, { what: phrase(own[0], rest, today) }) : byHome ? fill(copy.pickHome, { what: phrase(labelOf(fit[0]), rest, today) }) : fill(copy.pickRoom, { what: phrase("", rest, today) });
    return { text, row: 1,
      options: [...fit.map((one, n) => ({ label: labels[n], pick: { ...rest, homes: [one.home], spaces: spacesOf([one]) } })), OTHER] };
  }
  if (!only && !lists && !pick.homes) return say(copy.whichHome);
  if (only && !pick.homes) pick = { ...pick, homes: [places[0].home] };
  // Each owner has a report of their own, so with several one home is chosen, however many reports there are. What is known already stays, and one month stands in front. Homes of one name are asked about together, and what can't be told apart leads to the page.
  const each = pick.question === "report" && at.several;
  if (names.length === 1 && (pick.homes === undefined || (each && !pick.homes))) pick = { ...pick, homes: homesOf(names[0]) };
  if (each && pick.homes === null && pick.month) return { text: fill(copy.pickHome, { what: phrase("", pick, today) }), row: 1, options: [...page("home", names.map(name => ({ label: name, pick: { ...pick, homes: homesOf(name) } })), ROWS), OTHER] };
  if (pick.homes === undefined || (each && !pick.homes)) return { text: fill(copy.chooseHome, { what: copy.kinds[pick.question!] }), row: 1,
    options: [...pick.question === "report" && !each && !fromOf("home", names.length) ? [{ label: copy.allHomes, pick: { ...pick, homes: null } }] : [], ...page("home", names.map(name => ({ label: name, pick: { ...pick, homes: homesOf(name) } })), ROWS)] };
  if (pick.spaces === undefined) {
    const here = inHomes(places, pick.homes);
    if (pick.question === "report" || here.length < 2 || pick.homes!.length > 1) pick = { ...pick, spaces: null };
    else if (!lists) return say(copy.which);
    else {
      const shown = here.map(one => ({ label: labelOf(one), pick: { ...pick, spaces: spacesOf([one]) } })), short = shown.every(one => wide(one.label) <= 8);
      return { text: fill(copy.chooseRoom, { home: here[0].name }), row: short ? 3 : 1, options: [...fromOf("room", shown.length) ? [] : [{ label: copy.allRooms, pick: { ...pick, spaces: null } }], ...page("room", shown, short ? ROOMS : ROWS)] };
    }
  }
  // A home with one room is asked about by that room, and the button stands for it alone, also when another room comes.
  const here = pick.homes && !pick.spaces && pick.question !== "report" ? inHomes(places, pick.homes) : [];
  if (here.length === 1) pick = { ...pick, spaces: spacesOf(here) };
  if (pick.month === undefined) {
    const where = whereName(pick, places), { months, ...rest } = pick, twice = months && distinct(months.map(one => one.slice(5))).length < months.length;
    if (months) return { text: fill(copy.pickMonth, { what: phrase(where, rest, today) }), row: 1, options: [...months.map(month => ({ label: monthName(month, twice ? "" : today), pick: { ...rest, month } })), OTHER] };
    const first = usualMonth(pick.question!, today);
    if (first === null) pick = { ...pick, month: null };
    else {
      const from = fromOf("month"), size = from ? ROOMS : NEWEST;
      return { text: fill(copy.chooseMonth, { where }), row: from ? 2 : 1, options: [...Array.from({ length: size }, (_, n) => monthBy(first, -from - n)).map(month => ({ label: monthName(month, today), pick: { ...pick, month } })), ...from + size < OLDEST ? [{ label: copy.older, pick: { ...pick, from: ["month", from + size] as const } }] : []] };
    }
  }
  return { done: pick };
}

/** What the button names, by id and by name: rooms and every other one that is called so, every home that is called so, or all homes there are. A home that was named with all its rooms may get another one. */
const sealOf = ({ homes, spaces }: OwnerPick, places: readonly OwnerPlace[]) => cardSeal([...new Set((spaces ? sameName(places, placesIn(places, spaces)) : places.filter(one => !homes || inHomes(places, homes).some(home => home.name === one.name))).map(one => JSON.stringify(spaces ? [one.home, one.unit, one.room, fullName(one)] : [one.home, one.name])))].sort());
/** Nothing on it depends on which homes there are. The next page of the homes does: in another list it would leave some out. */
const loose = (pick: OwnerPick) => pick.homes === undefined && pick.from?.[0] !== "home";
export const sealed = (pick: OwnerPick, places: readonly OwnerPlace[]): OwnerPick => loose(pick) ? pick : { ...pick, seal: sealOf(pick, places) };
/** Would the button say the same now? Not when a home's owner has stopped, when a room is gone or called something else, or when 「全部物件」 are other ones. Then it is an old button. */
export const stillHere = (pick: OwnerPick, places: readonly OwnerPlace[]) => loose(pick) || pick.seal === sealOf(pick, places);
/** Was a home or room named that has left the group since the question was read? */
export function gone({ homes, spaces, among }: OwnerPick, places: readonly OwnerPlace[]): boolean {
  const here = (space: OwnerSpace) => placesIn(places, [space]).length > 0;
  return !!homes?.some(home => !places.some(one => one.home === home)) || !!spaces?.some(space => !here(space)) || (!!among && !among.some(here));
}
/** The question to the database. All rooms are those of this moment. Only for a pick that is done. */
export function askedOf(pick: OwnerPick, places: readonly OwnerPlace[]): OwnerAsked {
  // A repair of one kind is looked for room by room, also in all homes: otherwise the database would ask which one is meant.
  const every = !pick.homes && !pick.spaces && !(pick.question === "repair" && pick.broken), here = every ? [] : pick.spaces ? placesIn(places, pick.spaces) : inHomes(places, pick.homes ?? null), spaces = spacesOf(here);
  return { question: pick.question!, month: pick.month ?? null, ...pick.until && { until: pick.until }, broken: pick.broken ?? null, about: every ? { units: null, rooms: null } : { units: spaces.map(one => one.unit), rooms: spaces.map(one => one.room) } };
}
/** The rooms asked about that another home of the same name has as well, asked about or not. Nobody could tell the two apart in an answer. */
export const alike = ({ homes, spaces }: OwnerPick, places: readonly OwnerPlace[]): string[] => distinct((spaces ? placesIn(places, spaces) : inHomes(places, homes ?? null)).map(fullName)).filter(name => places.filter(one => fullName(one) === name).length > 1);
/** The rooms that were chosen one by one, as the answer names them. */
export const askedNames = ({ spaces }: OwnerPick, places: readonly OwnerPlace[]) => spaces ? distinct(placesIn(places, spaces).map(fullName)) : null;

const DATA = /^og:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):([0-9]{1,2})$/;
/** Which button of which card. Null = none of ours. */
export const pressedOf = (data: string) => { const got = data.match(DATA); return got && { card: got[1], button: Number(got[2]) }; };
/** The card itself. Names stand in boxes whose text goes on in a second line, because LINE cuts off what doesn't fit a button. A press posts nothing in the group. */
export function choiceMessage({ text, options, row }: Shown, id: string): LineReplyMessage {
  if (!options.length) return textMessage(text);
  const action = (n: number): LineReplyAction => ({ type: "postback", label: [...options[n].label].slice(0, 40).join(""), data: `og:${id}:${n}` });
  if (!row) return cardMessage([text], options.map((_, n) => action(n)), options.map((_, n) => options[n].pick === OTHER.pick ? "secondary" : options.length === 2 ? "primary" : "secondary"));
  const box = (n: number) => ({ type: "box", layout: "vertical", flex: 1, justifyContent: "center", paddingAll: "10px", cornerRadius: "8px", backgroundColor: "#E9ECF1", action: action(n), contents: [{ type: "text", text: options[n].label, wrap: true, align: "center", size: "md" }] });
  // Only what is chosen from stands side by side: 「全部房間」 before it and 「顯示更多」 after it have their own row.
  const rows: number[][] = [], alone = new Set<string>([copy.allRooms, copy.allHomes, copy.more, copy.older, copy.other]);
  options.forEach((one, n) => { const last = rows.at(-1); if (row > 1 && last && last.length < row && !alone.has(one.label) && !alone.has(options[last[0]].label)) last[last.length] = n; else rows[rows.length] = [n]; });
  // An empty place at the end keeps the last ones as wide as the others.
  const lines = rows.map(all => all.length === 1 && (row === 1 || alone.has(options[all[0]].label)) ? box(all[0]) : { type: "box", layout: "horizontal", spacing: "sm", contents: [...all.map(box), ...Array.from({ length: row - all.length }, () => ({ type: "filler" }))] });
  return { type: "flex", altText: text.slice(0, 400), contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "sm", contents: [{ type: "text", text, wrap: true, size: "md" }, ...lines] } } };
}

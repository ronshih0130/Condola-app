import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { cardMessage, textMessage } from "../helper/messages";
import type { LineReplyMessage } from "../transport";
import { moneyLabel } from "../../format";
import type { OwnerQuestion } from "./read";
import type { OwnerFacts, OwnerRepair, OwnerRoom } from "./store";

/** No answer to 「還有誰沒繳？」 names more rooms than this. */
export const ROOMS_NAMED = 5;
export const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");
/** 「11 月」, with the year only when it isn't this one. */
export const monthName = (month: string, today: string) => `${month.slice(0, 4) === today.slice(0, 4) ? "" : `${month.slice(0, 4)} 年 `}${Number(month.slice(5, 7))} 月`;
/** 「1 月到 3 月」. */
export const spanName = (month: string, until: string | undefined, today: string) => until ? `${monthName(month, today)}到 ${monthName(until, month.slice(0, 4) === until.slice(0, 4) ? today : "")}` : monthName(month, today);
/** With the year when it isn't that of `beside`: the month in the same sentence, or today. */
const dayName = (day: string, beside: string) => `${day.slice(0, 4) === beside.slice(0, 4) ? "" : `${day.slice(0, 4)}/`}${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
/** The page's own figure, with 元 as people write it: a minor unit is a hundredth, for the dollar here too. */
const sumName = (minor: string, currency: string) => { const shown = moneyLabel(minor, currency, "zh-TW"); return currency === "TWD" ? `${shown.replace(/^[^0-9-]+/, "")} 元` : shown; };
const due = (room: OwnerRoom, at: string) => room.today ? copy.dueToday : fill(copy.due, { day: dayName(room.day!, at) });
/** What is still open, when the owner's own page names it, and until when. */
const openPart = (room: OwnerRoom, at: string) => room.rest && room.currency ? fill(copy.rest, { sum: sumName(room.rest, room.currency), due: due(room, at).trimStart() }) : due(room, at).trimStart();
/** The owner's page has this month and the five before it. For an older one it can't help. */
const onPage = (month: string, today: string) => (Number(today.slice(0, 4)) - Number(month.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(month.slice(5, 7)) <= 5;

function roomLine(room: OwnerRoom, at: string, today: string, month = monthName(at, today)): string {
  const say = (text: string, more: Record<string, string> = {}) => fill(text, { room: room.name, month, ...more });
  if (room.state === "none") return say(copy.roomNone);
  // A state that needs its day never goes without it.
  if (room.state === "no_bill") return say(copy.roomNoBill);
  if (room.state === "vacant") return say(copy.roomVacant);
  if (!room.day || room.state === "unclear") return say(onPage(at, today) ? copy.roomUnclear : copy.roomUnclearOld);
  if (room.state === "paid") return say(copy.roomPaid, { day: dayName(room.day, at) });
  if (room.state === "reported") return say(copy.roomReported, { day: dayName(room.day, today) });
  if (room.state === "open") return say(copy.roomOpen, { due: due(room, at).trimStart() });
  return room.rest && room.currency ? say(copy.roomPartialSum, { rest: openPart(room, at) }) : say(copy.roomPartial, { due: due(room, at) });
}
const unclear = (room: OwnerRoom) => room.state === "unclear" || (!room.day && room.state !== "no_bill" && room.state !== "vacant" && room.state !== "none");

/** Names in one row, in an answer at most five. */
const row = (names: readonly string[], more: string = copy.placesMore, most = ROOMS_NAMED) => names.length > most ? fill(more, { names: names.slice(0, most).join("、"), n: String(names.length) }) : names.join("、");
/** Rooms in one row. Those of one home name it once: 「範例小屋 302、305」. */
export const roomRow = (names: readonly string[], where: readonly string[], most = ROOMS_NAMED) => { let before = ""; return row(names.map(name => { const home = where.filter(one => name.startsWith(`${one} `)).sort((a, b) => b.length - a.length)[0] ?? "", again = !!home && home === before; before = home; return again ? name.slice(home.length + 1) : name; }), copy.roomsMore, most); };
/** All rooms in one sentence: the paid ones as a number, the others with a name as long as there are few. It begins with the homes, so one home alone isn't said again. `more` = something is left for the signed-in page. */
function summary(rooms: readonly OwnerRoom[], at: string, today: string, where: readonly string[], asked: readonly string[] | null): { text: string; more: boolean } {
  const month = monthName(at, today), about = asked ? roomRow(asked, where) : row(where);
  const of = (state: OwnerRoom["state"]) => rooms.filter(room => room.state === state && !unclear(room)), items: string[] = [];
  let left = ROOMS_NAMED, more = rooms.some(unclear);
  const named = (list: readonly OwnerRoom[], text: string, day: boolean) => {
    if (!list.length) return;
    const shown = list.slice(0, left), byDay = new Map<string, string[]>();
    left -= shown.length; more ||= shown.length < list.length;
    for (const room of shown) { const when = day ? openPart(room, at) : ""; byDay.set(when, [...byDay.get(when) ?? [], where.length === 1 && room.name.startsWith(`${where[0]} `) ? room.name.slice(where[0].length + 1) : room.name]); }
    const names = [...byDay].map(([when, all]) => `${all.join("、")}${when && `，${when}`}`).join("；");
    items.push(fill(text, { n: String(list.length) }) + (names && `（${names}）`));
  };
  const paid = of("paid");
  if (paid.length) items.push(fill(copy.allPaid, { n: String(paid.length) }));
  // Named first come the rooms where something is open, then the ones that wait for the company.
  named(of("partial"), copy.allPartial, true); named(of("open"), copy.allOpen, true); named(of("reported"), copy.allReported, false);
  const counted = rooms.filter(room => !unclear(room) && !["vacant", "no_bill", "none"].includes(room.state));
  if (!counted.length) return { text: rooms.some(room => room.state === "no_bill") ? fill(copy.placed, { where: about, text: fill(copy.allNoBill, { month }) + (more ? copy.allMore : "") }) : "", more };
  // 「等 7 間」 already says how many, unless some of them have no bill. With a room nobody can speak about there is no total: it may have a bill as well.
  const head = !rooms.some(unclear) && counted.every(room => room.billed) && counted.length !== asked?.length ? fill(copy.all, { where: about, month, n: String(counted.length) }) : fill(copy.allMixed, { where: about, month });
  return { text: `${head}${items.join("，")}。${more ? copy.allMore : ""}`, more };
}

/** Null = a kind or a state these words don't know, and then nobody guesses. A day of another year says so: a repair can be open for long. */
function repairLine({ name, what, state, day }: OwnerRepair, today: string): string | null {
  const kind = (copy.repairKinds as Record<string, string>)[what], word = (copy.repairStates as Record<string, string>)[state];
  return kind && word ? fill(state === "resolved" || state === "closed" ? copy.repairDone : copy.repairOpen, { room: name, what: kind, state: word, day: dayName(day, today) }) : null;
}

/** One sentence, the same for whoever asks. A button stands only where the sentence can't answer: it opens the owner's sign-in and shows nothing to others.
 * `asked` = the rooms that were named. Each answer begins with its homes or rooms and says its month, so everybody sees what it is about.
 * `link` null = no page can be opened, and then nothing that needs one is said. `twins` = the rooms of these whose whole name another one has as well. */
export function ownerAnswer(question: OwnerQuestion, month: string | null, asked: readonly string[] | null, facts: OwnerFacts, link: ((next: string) => string) | null, today: string, twins: readonly string[] = []): LineReplyMessage | null {
  const say = (text: string) => textMessage(text), homes = "where" in facts ? facts.where ?? [] : [], placed = (text: string, names?: readonly string[] | null) => fill(copy.placed, { where: names ? roomRow(names, homes) : row(homes), text }), at = (value: string) => monthName(value, today);
  const card = (text: string) => { if (!link) return null; const report = question === "report";
    return cardMessage([text], [{ type: "uri", label: report ? copy.report : copy.homes, uri: link(!report ? "/o" : month ? `/o/statements?month=${month}` : "/o/statements") }]); };
  const button = () => card(question === "paid" ? copy.paid : question === "repair" ? copy.repair : month ? fill(copy.reportMonth, { month: at(month).replace(/ 月$/, "") }) : copy.reportAny);
  const loose = (n?: number) => n ? [fill(copy.repairsLoose, { n: String(n) })] : [];
  switch (facts.kind) {
    case "none": return say(placed(fill(copy.none, { month: spanName(facts.month, facts.until, today) }), asked));
    case "which_month": return say(copy.whichMonth);
    case "running": return say(placed(fill(copy.reportRunning, { month: at(facts.month) })));
    case "nowhere": return say(copy.nowhere);
    case "which": return say(copy.which);
    case "which_report": return say(copy.whichReport);
    case "report": return facts.state === "not_yet" ? say(placed(fill(copy.reportNotYet, { month: at(facts.month) })))
      : say(placed(fill(copy.reportReady, { month: at(facts.month), day: dayName(facts.day, facts.month) }) + (facts.sum && facts.currency ? fill(copy.reportSum, { sum: sumName(facts.sum, facts.currency) }) : "")));
    case "rooms": {
      const { month, where } = facts, names = facts.rooms.map(room => room.name), rooms = facts.rooms.filter((room, n) => names.indexOf(room.name) === n).map(room => names.indexOf(room.name) === names.lastIndexOf(room.name) && !twins.includes(room.name) ? room : { name: room.name, state: "unclear" as const });
      if (rooms.length === 1 || (asked && rooms.length <= ROOMS_NAMED)) {
        const text = rooms.map(room => roomLine(room, month, today)).join("\n");
        return rooms.some(unclear) && onPage(month, today) ? card(text) : say(text);
      }
      const { text, more } = summary(rooms, month, today, where, asked);
      return !text ? button() : more ? card(text) : say(text);
    }
    case "span": {
      const span = spanName(facts.month, facts.until, today);
      // Over several months nothing is counted then: a number would mix the two.
      if (twins.length) { const near = onPage(facts.month, today), text = fill(near ? copy.roomUnclear : copy.roomUnclearOld, { room: asked ? roomRow(asked, homes) : row(homes), month: span }); return near ? card(text) : say(text); }
      const one = facts.spaces === 1, all = !facts.n && !facts.blank && !facts.empty?.length;
      // A report that waits stands for every open month alike, so it is said once, with all of them.
      const alike = (room: OwnerRoom) => facts.rooms.filter(one => one === room || (room.state === "reported" && one.state === "reported" && one.name === room.name && one.day === room.day));
      const lines = facts.rooms.filter(room => alike(room)[0] === room).map(room => roomLine(room, room.month!, today, alike(room).map(one => monthName(one.month!, today)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).join("、"))), left = facts.n - facts.rooms.length;
      const empty = facts.empty?.length ? [fill(copy.roomNone, { room: roomRow(facts.empty, homes), month: span })] : [], rest = left > 0 ? [fill(copy.spanMore, { n: String(left) })] : [];
      if (one) return say([...facts.paid ? [fill(copy.spanRoom, { room: facts.name ?? "", span, n: String(facts.paid) })] : [], ...lines, ...facts.blank ? [fill(copy.spanBlank, { n: String(facts.blank) })] : [], ...empty, ...rest].join("\n"));
      // Of several rooms no months are counted: 「6 個月」 beside 「1 月到 3 月」 would mislead. And 「都已確認」 is said only of what has a bill, and only when everything else stands here.
      const several = [...facts.blank ? [copy.spanBlanks] : [], ...facts.paid && left <= 0 ? [copy.spanRest] : []].join(""), rooms = asked?.filter(name => !facts.empty?.includes(name));
      return say(all ? placed(fill(copy.spanAll, { span, rooms: String(facts.spaces) }), rooms) : [...lines, ...empty, ...several ? [placed(fill(copy.spanSome, { span, text: several }), rooms)] : [], ...rest].join("\n"));
    }
    case "repairs": {
      const lines = facts.repairs.map(repair => repairLine(repair, today)), rest = facts.n - lines.length;
      if (lines.includes(null)) return button();
      // 「沒有進行中的報修」 would be untrue beside one that stands for no room.
      const text = (lines.length && facts.month ? `${fill(copy.repairsIn, { month: spanName(facts.month, facts.until, today) })}\n` : "") + (!lines.length && facts.loose ? placed(fill(copy.repairsOnlyLoose, { n: String(facts.loose) })) : [...lines.length ? lines : [placed(copy.repairsNone)], ...rest > 0 ? [fill(copy.repairsMore, { n: String(rest) })] : [], ...loose(facts.loose)].join("\n"));
      return rest > 0 ? card(text) : say(text);
    }
    case "no_repair": { if (facts.month) return say([placed(fill(copy.repairNoneIn, { month: spanName(facts.month, facts.until, today) }), asked), ...loose(facts.loose)].join("\n"));
      return card([placed(copy.repairNotHere, asked), ...loose(facts.loose)].join("\n")); }
    default: return button();
  }
}

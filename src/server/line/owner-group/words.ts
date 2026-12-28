import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { cardMessage, textMessage } from "../helper/messages";
import type { LineReplyMessage } from "../transport";
import { moneyLabel } from "../../format";
import type { OwnerQuestion } from "./read";
import type { OwnerFacts, OwnerRepair, OwnerRoom } from "./store";

/** No answer to 「還有誰沒繳？」 names more rooms than this. */
export const ROOMS_NAMED = 5;
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");
/** 「11 月」, with the year only when it isn't this one. */
const monthName = (month: string, today: string) => `${month.slice(0, 4) === today.slice(0, 4) ? "" : `${month.slice(0, 4)} 年 `}${Number(month.slice(5, 7))} 月`;
const dayName = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
/** The page's own figure, with 元 as people write it: a minor unit is a hundredth, for the dollar here too. */
const sumName = (minor: string, currency: string) => { const shown = moneyLabel(minor, currency, "zh-TW"); return currency === "TWD" ? `${shown.replace(/^[^0-9-]+/, "")} 元` : shown; };
const due = (room: OwnerRoom) => room.today ? copy.dueToday : fill(copy.due, { day: dayName(room.day!) });

function roomLine(room: OwnerRoom, month: string): string {
  const say = (text: string, more: Record<string, string> = {}) => fill(text, { room: room.name, month, ...more });
  // A state that needs its day never goes without it.
  if (room.state === "no_bill") return say(copy.roomNoBill);
  if (room.state === "vacant") return say(copy.roomVacant);
  if (!room.day || room.state === "unclear") return say(copy.roomUnclear);
  if (room.state === "paid") return say(copy.roomPaid, { day: dayName(room.day) });
  if (room.state === "reported") return say(copy.roomReported, { day: dayName(room.day) });
  if (room.state === "open") return say(copy.roomOpen, { due: due(room).trimStart() });
  return room.rest && room.currency ? say(copy.roomPartialSum, { due: due(room).trimStart(), sum: sumName(room.rest, room.currency) }) : say(copy.roomPartial, { due: due(room) });
}
const unclear = (room: OwnerRoom) => room.state === "unclear" || (!room.day && room.state !== "no_bill" && room.state !== "vacant");

/** All rooms in one sentence: the paid ones as a number, the others with a name as long as there are few. `more` = something is left for the signed-in page. */
function summary(rooms: readonly OwnerRoom[], month: string): { text: string; more: boolean } {
  const of = (state: OwnerRoom["state"]) => rooms.filter(room => room.state === state && !unclear(room)), items: string[] = [];
  let left = ROOMS_NAMED, more = rooms.some(unclear);
  const named = (list: readonly OwnerRoom[], text: string, day: boolean) => {
    if (!list.length) return;
    const shown = list.slice(0, left), byDay = new Map<string, string[]>();
    left -= shown.length; more ||= shown.length < list.length;
    for (const room of shown) { const when = day ? due(room).trimStart() : ""; byDay.set(when, [...byDay.get(when) ?? [], room.name]); }
    const names = [...byDay].map(([when, all]) => `${all.join("、")}${when && `，${when}`}`).join("；");
    items.push(fill(text, { n: String(list.length) }) + (names && `（${names}）`));
  };
  const paid = of("paid");
  if (paid.length) items.push(fill(copy.allPaid, { n: String(paid.length) }));
  // Named first come the rooms where something is open, then the ones that wait for the company.
  named(of("partial"), copy.allPartial, true); named(of("open"), copy.allOpen, true); named(of("reported"), copy.allReported, false);
  const counted = rooms.filter(room => !unclear(room) && room.state !== "vacant" && room.state !== "no_bill");
  if (!counted.length) return { text: rooms.some(room => room.state === "no_bill") ? fill(copy.allNoBill, { month }) + (more ? copy.allMore : "") : "", more };
  const head = counted.every(room => room.billed) ? fill(copy.all, { month, n: String(counted.length) }) : fill(copy.allMixed, { month });
  return { text: `${head}${items.join("，")}。${more ? copy.allMore : ""}`, more };
}

/** Null = a kind or a state these words don't know, and then nobody guesses. A day of another year says so: a repair can be open for long. */
function repairLine({ name, what, state, day }: OwnerRepair, today: string): string | null {
  const kind = (copy.repairKinds as Record<string, string>)[what], word = (copy.repairStates as Record<string, string>)[state];
  return kind && word ? fill(state === "resolved" || state === "closed" ? copy.repairDone : copy.repairOpen, { room: name, what: kind, state: word, day: `${day.slice(0, 4) === today.slice(0, 4) ? "" : `${day.slice(0, 4)}/`}${dayName(day)}` }) : null;
}

/** One sentence, the same for whoever asks. A button stands only where the sentence can't answer: it opens the owner's sign-in and shows nothing to others.
 * `link` null = no page can be opened, and then nothing that needs one is said. */
export function ownerAnswer(question: OwnerQuestion, month: string | null, roomsNamed: boolean, facts: OwnerFacts, link: ((next: string) => string) | null, today: string): LineReplyMessage | null {
  const say = (text: string) => textMessage(text), at = (value: string) => monthName(value, today);
  const card = (text: string) => { if (!link) return null; const report = question === "report";
    return cardMessage([text], [{ type: "uri", label: report ? copy.report : copy.homes, uri: link(!report ? "/o" : month ? `/o/statements?month=${month}` : "/o/statements") }]); };
  const button = () => card(question === "paid" ? copy.paid : question === "repair" ? copy.repair : month ? fill(copy.reportMonth, { month: at(month).replace(/ 月$/, "") }) : copy.reportAny);
  const loose = (n?: number) => n ? [fill(copy.repairsLoose, { n: String(n) })] : [];
  switch (facts.kind) {
    case "months": return card(fill(copy.months, { from: at(facts.from), to: at(facts.to) }));
    case "running": return say(fill(copy.reportRunning, { month: at(facts.month) }));
    case "nowhere": return say(copy.nowhere);
    case "which": case "which_report": return say(copy.which);
    case "report": return facts.state === "not_yet" ? say(fill(copy.reportNotYet, { month: at(facts.month) }))
      : say(fill(copy.reportReady, { month: at(facts.month), day: dayName(facts.day) }) + (facts.sum && facts.currency ? fill(copy.reportSum, { sum: sumName(facts.sum, facts.currency) }) : ""));
    case "rooms": {
      const { rooms } = facts, name = at(facts.month);
      if (rooms.length === 1 || (roomsNamed && rooms.length <= ROOMS_NAMED)) {
        const text = rooms.map(room => roomLine(room, name)).join("\n");
        return rooms.some(unclear) ? card(text) : say(text);
      }
      const { text, more } = summary(rooms, name);
      return !text ? button() : more ? card(text) : say(text);
    }
    case "repairs": {
      const lines = facts.repairs.map(repair => repairLine(repair, today)), rest = facts.n - lines.length;
      if (lines.includes(null)) return button();
      // 「沒有進行中的報修」 would be untrue beside one that stands for no room.
      const text = !lines.length && facts.loose ? fill(copy.repairsOnlyLoose, { n: String(facts.loose) }) : [...lines.length ? lines : [copy.repairsNone], ...rest > 0 ? [fill(copy.repairsMore, { n: String(rest) })] : [], ...loose(facts.loose)].join("\n");
      return rest > 0 ? card(text) : say(text);
    }
    case "no_repair": { const text = [facts.room ? copy.repairNotHere : copy.repairNotFound, ...loose(facts.loose)].join("\n"); return facts.room ? card(text) : say(text); }
    default: return button();
  }
}

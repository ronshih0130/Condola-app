import type { OwnerPlace, OwnerWhere } from "./places";
import type { OwnerQuestion } from "./read";

/**
 * THE CLOSED LIST of sentences that are answered at once, when the AI reads them the same way. It understands nothing: a message is one of these sentences, whole, or it isn't.
 * A home (or none), a room (or none), a time (or none), one ending; 「的」 may stand after each of the first three, 「？」 at the end. Homes and rooms as the app writes them.
 * Nobody adds a piece without the yes of whoever approves these changes (2026-12-28): each one makes more sentences that nobody confirms.
 */
const PAID = ["繳了嗎", "繳了沒", "繳了沒有", "有繳嗎", "付了嗎", "付了沒"];
export const ENDINGS: readonly { question: OwnerQuestion; /** A room has to be named, or none may be. */ room: boolean; time: boolean; said: readonly string[] }[] = [
  { question: "paid", room: true, time: true, said: [...["", "房租", "租金"].flatMap(rent => PAID.map(one => rent + one)), "繳款了嗎"] },
  { question: "paid", room: false, time: true, said: ["都繳了嗎", "還有誰沒繳", "誰還沒繳"] },
  { question: "report", room: false, time: true, said: ["月報", "月報好了嗎", "月報好了沒", "月報出來了嗎", "月報完成了嗎"] },
  { question: "repair", room: true, time: false, said: ["修好了嗎", "修好了沒", "報修好了嗎", "報修進度"] },
];
/** this = 「這個月」, last = 「上個月」, otherwise the month's two digits. */
export type PlainMonth = "this" | "last" | string | null;
export const TIMES: readonly (readonly [said: string, month: PlainMonth])[] = [["", null], ["這個月", "this"], ["上個月", "last"], ...Array.from({ length: 12 }, (_, n) => [`${n + 1}月`, String(n + 1).padStart(2, "0")] as const)];
export type PlainQuestion = OwnerWhere & { question: OwnerQuestion; month: PlainMonth };

type Text = { said: string; /** Where a blank stands, counted in signs before it. */ gaps: readonly number[] };
/** The signs without their blanks. A blank inside a piece counts: 「3021 1月」 is not 「302」 and 「11月」. */
function bare(text: string): Text {
  const items: number[] = [];
  let said = "";
  for (const sign of text.normalize("NFKC").trim()) if (/\s/.test(sign)) items.push(said.length); else said += sign;
  return { said, gaps: items };
}
const OF = ["", "的"];
/** Null = not on the list, or it can be cut in two ways, also when one of them lacks its room: 「11月繳了嗎」 where a room is called 1. */
export function plainQuestion(text: string, places: readonly OwnerPlace[]): PlainQuestion | null {
  const all = bare(text.trim().replace(/[?？]$/, ""));
  // What may stand before the time: a home, a room, or both.
  const names = new Map<string, { where: OwnerWhere; room: boolean; ends: number[] }[]>([["", [{ where: { homes: null, spaces: null }, room: false, ends: [] }]]]), seen = new Set<string>();
  const add = (parts: readonly string[], where: OwnerWhere) => {
    let said = ""; const cuts: number[] = [];
    for (const one of parts) { const { said: own, gaps } = bare(one); if (!own) return; cuts.push(...gaps.map(at => said.length + at)); said += own; cuts.push(said.length); }
    const key = JSON.stringify([said, where]); if (seen.has(key)) return; seen.add(key);
    names.set(said, [...names.get(said) ?? [], { where, room: !!where.spaces, ends: cuts }]);
  };
  for (const { home, name, unit, unitLabel, room, roomLabel } of places) {
    const label = [unitLabel, roomLabel].filter(Boolean).join(" "), where = { homes: [home], spaces: [{ home, unit, room }] };
    add([name], { homes: [home], spaces: null }); add([label], where);
    for (const of of OF) add([name + of, label], where);
  }
  const kept: (PlainQuestion | null)[] = [];
  for (const { question, room, time, said } of ENDINGS) for (const ending of said) {
    if (!all.said.endsWith(ending)) continue;
    const rest = all.said.slice(0, -ending.length);
    for (const [when, month] of time ? TIMES : TIMES.slice(0, 1)) for (const after of when ? OF : OF.slice(0, 1)) {
      if (!rest.endsWith(when + after)) continue;
      const before = rest.slice(0, rest.length - when.length - after.length);
      for (const of of OF) if (before.endsWith(of) && (!of || before !== of)) for (const one of names.get(before.slice(0, before.length - of.length)) ?? []) {
        const ends = new Set([...one.ends, before.length - of.length, before.length, before.length + when.length, rest.length]);
        if (!all.gaps.every(at => ends.has(at))) continue;
        if (one.room !== room) { if (room) kept.push(null); continue; }
        kept.push({ question, ...one.where, month });
      }
    }
  }
  return kept.length === 1 ? kept[0] : null;
}

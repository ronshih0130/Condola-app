import { canonicalSlots, type SlotKind } from "../../b088-visit-rules";

/** The only four things that may come from a tenant's words (PLT-42-AC2). Null = not said. */
export type RepairFields = { item: string | null; symptom: string | null; started: string | null; slots: SlotKind[] };
/** `known` = what this draft already holds; `question` = what the helper asked last. Nothing else about the person or the lease. */
export type RepairContext = { question: "none" | "symptom" | "time"; known: RepairFields; signal: AbortSignal };
/** `broken` = the message is about something in the home that does not work; asked only for the added start words (PLT-78-AC8).
 * unclear = nothing usable was said. unavailable = off, failed, too slow or over budget. */
export type RepairExtraction = { status: "ok"; fields: RepairFields; broken?: boolean } | { status: "unclear"; broken?: boolean } | { status: "unavailable" };
export type ExtractRepair = (text: string, context: RepairContext) => Promise<RepairExtraction>;

export const NO_FIELDS: RepairFields = { item: null, symptom: null, started: null, slots: [] };
// PLT-42-AC2 and script section 1: phone numbers, amounts, addresses, door codes and names never reach the group.
const PRIVATE = /[0-9]{3,}|[0-9]+\s*(?:元|塊|萬|千|號(?!.{0,4}開始)|樓|巷|弄)|\$|https?:|www\.|@|密碼(?!鎖)|先生|小姐|太太|女士/i;
// Says that something is wrong, not what.
const VAGUE = /^(?:壞了?|壞掉了?|故障了?|報修|有問題|怪怪的)$/;
const clean = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const text = value.normalize("NFKC").replace(/[\s\p{C}]+/gu, " ").replace(/(?<=\p{Script=Han}),\s*/gu, "，").trim();
  return text && [...text].length <= max && !PRIVATE.test(text) ? text : null;
};
/** Every answer passes here, whoever wrote it: four fields, short, one line, nothing private. */
export function checkedFields(value: unknown): RepairFields {
  const from = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const symptom = clean(from.symptom, 60);
  return { item: clean(from.item, 30), symptom: symptom && !VAGUE.test(symptom) ? symptom : null, started: clean(from.started, 30),
    slots: Array.isArray(from.slots) ? canonicalSlots(from.slots) ?? [] : [] };
}

const SLOT_WORDS: [RegExp, SlotKind][] = [[/平日白天/g, "weekday_day"], [/平日晚上/g, "weekday_evening"], [/[週周]末/g, "weekend"]];
/** An answer made only of the three approved labels is read without AI. Anything more returns null. */
export function labelledSlots(text: string): SlotKind[] | null {
  let rest = text.normalize("NFKC").replace(/\s/g, "");
  const items: SlotKind[] = [];
  for (const [word, slot] of SLOT_WORDS) if (rest.search(word) >= 0) { items.push(slot); rest = rest.replace(word, "|"); }
  return items.length && /^(?:\||,|、|\/|;|\.|。|!|跟|和|與|及|或|都|也|可以|在家|我|喔|哦|的|是)*$/.test(rest) ? canonicalSlots(items) : null;
}

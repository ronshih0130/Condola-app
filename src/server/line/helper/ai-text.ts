import type { SlotKind } from "../../b088-visit-rules";
import type { RepairFields } from "./extract";

/** Longer reports go to the form: nobody describes one repair in more than this. */
export const AI_TEXT_MAX = 500;
const HIDDEN = "〇";
const NUMBER = "[0-9一二三四五六七八九十百兩]+", HAN = "\\p{Script=Han}";
// PLT-42-AC2: what a tenant may type but the model never gets. Fixed rules, so a name with neither a title nor an introduction is not caught.
const HIDE: [RegExp, string][] = [
  [/https?:\/\/\S+|www\.\S+/gi, HIDDEN],
  [/[^\s@，。]+@[^\s@，。]+\.[A-Za-z]{2,}/g, HIDDEN],
  [/@\S+/g, HIDDEN],
  [/(?:line|賴)\s*(?:id)?\s*[:：是]\s*[\w.-]+/gi, HIDDEN],
  [/\p{Script=Han}(?=先生|小姐|太太|女士)/gu, HIDDEN],
  [/(?<=我叫|名叫|姓名[:是]?|名字(?:是|叫)?)\s*\p{Script=Han}{2,4}/gu, HIDDEN],
  [/(?<=我是)\p{Script=Han}{2,4}(?=[\p{P}\s]|$)/gu, HIDDEN],
  // An address: city and district, or a road with its numbers.
  [new RegExp(`(?:${HAN}{1,3}[市縣])?(?:${HAN}{1,3}[區鄉鎮市])?${HAN}{1,4}(?:路|街|大道)(?:${NUMBER}段)?(?:${NUMBER}[巷弄號樓](?:之${NUMBER})?)+`, "gu"), HIDDEN],
  [new RegExp(`${HAN}{2}[市縣]${HAN}{1,3}[區鄉鎮市]`, "gu"), HIDDEN],
  [new RegExp(`${NUMBER}\\s*(?:號|巷|弄|樓|室)(?:之${NUMBER})?`, "g"), HIDDEN],
  [/(?<![A-Za-z0-9])[0-9]{1,2}[A-Za-z](?![A-Za-z0-9])/g, HIDDEN],
  [/(?:NT|\$|＄)+\s*[0-9][0-9,]*/gi, HIDDEN],
  [/[0-9][0-9,]*\s*(?:塊|萬|千)|[0-9一二三四五六七八九十百兩千萬,]+\s*(?:元|塊錢)/g, HIDDEN],
  [/[0-9](?:[\s-]?[0-9]){2,}/g, HIDDEN],
];
// Permission to enter comes only from the private card; the model never reads such a sentence.
const KEY = "(?:鑰匙|門禁卡|磁扣)", ENTRY = new RegExp("(?:可以|直接|自己|自行|讓|先|授權|同意|請|就)[^，。,!！？；;\\n]{0,8}進(?:來|去|門|屋|房|入|場)"
  + `|(?:來|去|幫我|自己|自行|直接)開門|入內|密碼|${KEY}[^，。,!！？；;\\n]{0,6}[給拿放借交寄]|[給拿用借交]\\S{0,4}${KEY}|備[用份]${KEY}`);

/** The only words that leave our server. Null = nothing left to read, or too long. */
export function textForAi(text: string): string | null {
  let value = text.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "").replace(/[<>]/g, " ");
  value = (value.match(/[^，。,!?！？；;\n]+[，。,!?！？；;\n]*/g) ?? []).filter(part => !ENTRY.test(part)).join("");
  for (const [pattern, to] of HIDE) value = value.replace(pattern, to);
  value = value.replace(/[^\S\n]+/g, " ").trim();
  return /[\p{L}]/u.test(value.replaceAll(HIDDEN, "")) && [...value].length <= AI_TEXT_MAX ? value : null;
}

const bare = (text: string) => text.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
const ASKING = /(?:會不會|是不是|能不能|有沒有)$/, NOT_BEFORE = /(?:不|沒|無|未|別|沒有|不會|不是|不能)$/;
const denied = (before: string, item: boolean) => !ASKING.test(before) && (item ? /不是$/ : NOT_BEFORE).test(before);
/** The tenant's own words, in one piece, and not something they said is not so. Anything else is the model's invention. */
function quoted(value: unknown, text: string, item = false): string | null {
  if (typeof value !== "string" || value.includes(HIDDEN)) return null;
  const words = bare(value), from = bare(text);
  if (!words) return null;
  let at = from.indexOf(words);
  if (at < 0) return null;
  for (; at >= 0; at = from.indexOf(words, at + 1)) if (denied(from.slice(0, at), item)) return null;
  return value.trim().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
}

const NOT_AFTER = "(?![^，。,!！；;\\s]{0,4}(?:不行|不在|不方便|不可以|沒空|沒辦法|沒人|不要|不能|要上班))";
const cue = (words: string) => new RegExp(`(?:${words})${NOT_AFTER}`);
const ANY = cue("隨時|都可以|都行|都在|每天|任何時間|什麼時候都|整天|全天");
const WEEKEND = cue("[週周]末|假日|(?:星期|禮拜|[週周]|拜)(?:六|日|天)|六日");
const WEEKDAY = cue("平日|(?:星期|禮拜|[週周]|拜)[一二三四五]|上班日");
const CLOCK = "[0-9一二三四五六七八九十兩]+\\s*點|[0-9]{1,2}:[0-9]{2}";
const DAY = cue(`白天|早上|上午|中午|下午|${CLOCK}`), EVENING = cue(`晚上|傍晚|下班|夜|晚一點|${CLOCK}`);
/** A time of day counts only when the tenant's words name it. 「週六晚上」 is a weekend, not a weekday evening. */
function saidSlot(slot: unknown, text: string): slot is SlotKind {
  const value = text.normalize("NFKC");
  if (slot === "weekend") return WEEKEND.test(value) || ANY.test(value);
  if (WEEKEND.test(value) && !WEEKDAY.test(value) && !/下班|每天|隨時|任何時間/.test(value)) return false;
  if (slot === "weekday_day") return DAY.test(value) || WEEKDAY.test(value) || ANY.test(value);
  return slot === "weekday_evening" && (EVENING.test(value) || WEEKDAY.test(value) || ANY.test(value));
}

/** What may be kept of the model's answer: only what `text`, the words it was given, really says. */
export function saidFields(answer: Record<keyof RepairFields, unknown>, text: string): RepairFields {
  const started = quoted(answer.started, text)?.replace(/^(?:自從|從|自|大概|大約)/, "").replace(/(?:開始|起)$/, "");
  return {
    item: quoted(answer.item, text, true), symptom: quoted(answer.symptom, text), started: started ? `${started}開始` : null,
    slots: (Array.isArray(answer.slots) ? answer.slots : []).filter((slot): slot is SlotKind => saidSlot(slot, text)),
  };
}

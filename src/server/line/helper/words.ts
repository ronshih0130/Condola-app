export const plainText = (text: string) => text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
/** PLT-60-AC5 and script section 「What starts a repair」. Fixed words, no AI. The last seven since 2026-12-23 (PLT-78-AC8): 瓦斯 alone and words about people start nothing. */
export const REPAIR_WORDS = ["壞了", "不冷", "沒熱水", "沒電", "不通", "塞住", "打不開", "關不起來", "不會動", "怪聲", "故障", "報修", "漏水", "點不著", "淹水", "漏電", "瓦斯味", "冒煙", "燒焦"] as const;
/** PLT-78-AC8. Ordinary talk as well (「車子卡住了」), so alone they start a repair only when the AI finds something broken in the home; otherwise silence. */
export const ADDED_WORDS = ["壞掉", "破掉", "破了", "沒反應", "卡住", "堵住", "不亮", "不會亮", "滴水", "沒水", "水不熱", "不涼", "不太冷", "不夠冷", "開不了", "關不掉", "鎖不起來", "鬆了", "掉下來"] as const;
// 「不能用」 only where the clause ends: 「洗衣機不能用了」, not 「不能用洗衣機嗎」. A space, a new line, a sign or an emoji ends it as well.
const END = "[了啦喔哦耶啊欸呢]{0,3}", UNUSABLE = new RegExp(`不能用(?=${END}(?:[\\p{P}\\p{S}]|$))`, "u"), SPACED = new RegExp(`(不能用${END})\\s+`, "gu");
/** 「沒有漏水」 and 「有沒有漏水」 report nothing. 「沒有」 counts as 「沒」, and a question (「冷不冷」, 「能不能用」, 「有沒有熱水」) is no report. */
const forStart = (text: string) => plainText(text.replace(SPACED, "$1，")).replace(/(?:有沒有|沒有?|不會|不再)漏水/g, "").replace(/有沒有/g, "").replace(/沒有/g, "沒").replace(/(\p{Script=Han})不\1(?:用)?/gu, "");
function firstStart(value: string): { word: string; index: number } | null {
  const earliest = (found: { word: string; index: number }[]) => found.filter(one => one.index >= 0).sort((a, b) => a.index - b.index)[0] ?? null;
  const at = (words: readonly string[]) => words.map(word => ({ word, index: value.indexOf(word) }));
  // One of REPAIR_WORDS decides, wherever it stands: 「車子卡住了，冷氣也壞了」 is about the 冷氣.
  return earliest(at(REPAIR_WORDS)) ?? earliest([...at(ADDED_WORDS), { word: "不能用", index: value.search(UNUSABLE) }]);
}
/**
 * What one offer a day is counted by: the clause up to its first start word (「廚房的燈壞了」). Different words count as different
 * repairs, because one offer too many is better than silence. A clause that names nothing (「壞了」) counts with its whole message,
 * and asking to report (「我要報修」) is answered again in the next hour.
 */
export function repairMatter(text: string, at: Date): string {
  const value = forStart(text), first = firstStart(value);
  if (!first) return value;
  if (first.word === "報修") return `${value} ${at.toISOString().slice(0, 13)}`;
  const before = value.slice(0, first.index).split(/\p{P}/u).at(-1)!;
  return before.length < 2 ? value : before + first.word;
}
/** Script section 5: money, promises, disputes, the law, or asking for a person. Only read when the helper is called by name. */
const PERSON_WORDS = ["繳", "租金", "房租", "押金", "費用", "多少錢", "退錢", "退款", "扣", "賠", "減免", "折扣", "延期", "寬限", "解約", "退租", "續約", "搬走",
  "違約", "合約", "契約", "法律", "律師", "提告", "告你", "調解", "投訴", "檢舉", "吵架", "糾紛", "保證", "答應", "同意", "可以養", "真人", "管理員", "管理方", "客服", "找人"];
/** sure = one of REPAIR_WORDS. maybe = only added ones. */
export function startsRepair(text: string): "sure" | "maybe" | null {
  const value = forStart(text);
  return REPAIR_WORDS.some(word => value.includes(word)) ? "sure" : firstStart(value) ? "maybe" : null;
}
export const needsPerson = (text: string) => { const value = plainText(text); return PERSON_WORDS.some(word => value.includes(word)); };
/** The whole message is this word, with or without quotes and a closing mark. */
export const says = (text: string, word: string) => plainText(text).replace(/^[「"“]|[」"”。.!]+$/g, "").replace(/[」"”]$/, "") === word;

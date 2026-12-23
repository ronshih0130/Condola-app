/** PLT-60-AC5 and script section 「What starts a repair」. Fixed words, no AI. */
export const REPAIR_WORDS = ["壞了", "不冷", "沒熱水", "沒電", "不通", "塞住", "打不開", "關不起來", "不會動", "怪聲", "故障", "報修"] as const;
/**
 * What one offer a day is counted by: the clause up to its first start word (「廚房的燈壞了」). Different words count as different
 * repairs, because one offer too many is better than silence. A clause that names nothing (「壞了」) counts with its whole message,
 * and asking to report (「我要報修」) is answered again in the next hour.
 */
export function repairMatter(text: string, at: Date): string {
  const value = text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
  const first = REPAIR_WORDS.map(word => ({ word, index: value.indexOf(word) })).filter(one => one.index >= 0).sort((a, b) => a.index - b.index)[0];
  if (!first) return value;
  if (first.word === "報修") return `${value} ${at.toISOString().slice(0, 13)}`;
  const before = value.slice(0, first.index).split(/\p{P}/u).at(-1)!;
  return before.length < 2 ? value : before + first.word;
}
/** Script section 5: money, promises, disputes, the law, or asking for a person. Only read when the helper is called by name. */
const PERSON_WORDS = ["繳", "租金", "房租", "押金", "費用", "多少錢", "退錢", "退款", "扣", "賠", "減免", "折扣", "延期", "寬限", "解約", "退租", "續約", "搬走",
  "違約", "合約", "契約", "法律", "律師", "提告", "告你", "調解", "投訴", "檢舉", "吵架", "糾紛", "保證", "答應", "同意", "可以養", "真人", "管理員", "管理方", "客服", "找人"];
const plain = (text: string) => text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
export const startsRepair = (text: string) => { const value = plain(text); return REPAIR_WORDS.some(word => value.includes(word)); };
export const needsPerson = (text: string) => { const value = plain(text); return PERSON_WORDS.some(word => value.includes(word)); };
/** The whole message is this word, with or without quotes and a closing mark. */
export const says = (text: string, word: string) => plain(text).replace(/^[「"“]|[」"”。.!]+$/g, "").replace(/[」"”]$/, "") === word;

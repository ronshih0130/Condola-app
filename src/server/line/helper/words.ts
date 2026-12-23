/** PLT-60-AC5 and script section 「What starts a repair」. Fixed words, no AI. */
export const REPAIR_WORDS = ["壞了", "不冷", "沒熱水", "沒電", "不通", "塞住", "打不開", "關不起來", "不會動", "怪聲", "故障", "報修"] as const;
/** What a message is about, as far as fixed words can tell: the start word and the two characters before it (「冷氣」壞了, 「馬桶」塞住). */
export function repairMatter(text: string): string {
  const value = text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
  const at = REPAIR_WORDS.map(word => ({ word, index: value.indexOf(word) })).filter(one => one.index >= 0).sort((a, b) => a.index - b.index)[0];
  return at ? value.slice(0, at.index).split(/\p{P}/u).at(-1)!.slice(-2) + at.word : "";
}
/** Script section 5: money, promises, disputes, the law, or asking for a person. Only read when the helper is called by name. */
const PERSON_WORDS = ["繳", "租金", "房租", "押金", "費用", "多少錢", "退錢", "退款", "扣", "賠", "減免", "折扣", "延期", "寬限", "解約", "退租", "續約", "搬走",
  "違約", "合約", "契約", "法律", "律師", "提告", "告你", "調解", "投訴", "檢舉", "吵架", "糾紛", "保證", "答應", "同意", "可以養", "真人", "管理員", "管理方", "客服", "找人"];
const plain = (text: string) => text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
export const startsRepair = (text: string) => { const value = plain(text); return REPAIR_WORDS.some(word => value.includes(word)); };
export const needsPerson = (text: string) => { const value = plain(text); return PERSON_WORDS.some(word => value.includes(word)); };
/** The whole message is this word, with or without quotes and a closing mark. */
export const says = (text: string, word: string) => plain(text).replace(/^[「"“]|[」"”。.!]+$/g, "").replace(/[」"”]$/, "") === word;

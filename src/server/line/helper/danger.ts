import { helperGroupCopy as copy } from "@/i18n/lanes/line-helper";

/** PLT-65-AC1 and script section 3: highest row first; exactly one first line, whatever else the message says. */
export const DANGER_ROWS = [
  { words: ["瓦斯", "一氧化碳", "爆炸"], line: copy.dangerGas },
  { words: ["受傷", "觸電", "昏倒", "沒有呼吸"], line: copy.dangerInjury },
  { words: ["漏電"], line: copy.dangerLeakage },
  { words: ["起火", "失火", "著火", "冒煙", "燒焦"], line: copy.dangerOther },
  { words: ["漏水"], line: copy.dangerOther },
] as const;
export type DangerWord = (typeof DANGER_ROWS)[number]["words"][number];
export type Danger = { row: number; word: DangerWord; line: string };

/** Fixed words only, no model. Spaces and invisible characters inside a word do not hide it. */
export function findDanger(text: string): Danger | null {
  const plain = text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
  for (const [index, row] of DANGER_ROWS.entries()) {
    const word = row.words.find(value => plain.includes(value));
    if (word) return { row: index + 1, word, line: row.line };
  }
  return null;
}

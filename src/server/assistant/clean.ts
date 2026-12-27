import { AI_TEXT_MAX, PEOPLE_AND_PLACES, plain, withoutEntry } from "../line/helper/ai-text";

/** One number the person typed. The model gets only its place, `[#1]`; what stands behind it stays here. */
export type Kept = {
  /** The digits exactly as typed, without separators. Null for an amount written with words or a comma. */
  digits: string | null;
  /** The number itself, when it can be read. */
  value: number | null;
};
export type Cleaned =
  | { status: "ok"; words: string; numbers: readonly Kept[]; held: boolean }
  /** Nothing left to read: only numbers, signs or hidden parts. */
  | { status: "empty" }
  /** A sentence about being let in was all there was. It isn't sent. */
  | { status: "held" }
  /** Too long, or a number is left that these rules don't know. It isn't sent. */
  | { status: "refused" };

const HIDDEN = "〇";
// Private characters while the rules run, so that nothing a person types can look like our own marks.
const GONE = "\ue000", OPEN = "\ue001", CLOSE = "\ue002";
const DIGIT: Record<string, number> = { 零: 0, "○": 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 貳: 2, 兩: 2, 三: 3, 參: 3, 四: 4, 肆: 4, 五: 5, 伍: 5, 六: 6, 陸: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9 };
const UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1_000, 萬: 10_000 };
const HAN_DIGIT = "[零○〇一二三四五六七八九壹貳參肆伍陸柒捌玖]", ANY_DIGIT = "[0-9零○〇一二三四五六七八九壹貳參肆伍陸柒捌玖]";
/** 「星期一二三四五」 are days, not a number. */
const NOT_WEEKDAYS = "(?<!(?:[週周]|星期|禮拜|拜)[一二三四五六日天到至、,\\s]*)";
const MONTH = "(?:1[0-2]|0?[1-9])", DAY = "(?:3[01]|[12][0-9]|0?[1-9])", YEAR = "(?:20[0-9]{2}|1[01][0-9])";

/** Tried in this order at each place. Dates, months and hours stay as they are; everything else becomes a mark. */
const NUMBER = new RegExp([
  `(?<date>(?<![0-9/.-])(?:${YEAR}(?:[/.-]|\\s?年\\s?))?${MONTH}(?:[/-]|\\.|\\s?月\\s?)${DAY}(?![0-9/-]|[.,][0-9]))`,
  // 「10、11、12月」, and hours: 19:30, 10-12點.
  `(?<months>(?<![0-9])${MONTH}(?:[\\s、,和跟到~-]+${MONTH}){1,11}(?=\\s*月))`,
  "(?<clock>(?<![0-9:])(?:[0-2]?[0-9]:[0-5][0-9](?![0-9:])|[0-2]?[0-9]\\s*[-~到]\\s*[0-2]?[0-9](?=\\s*點)))",
  "(?<amount>[0-9][0-9,.]*\\s*[萬千百][0-9一二三四五六七八九兩十百千萬]*|[一二三四五六七八九兩十][一二三四五六七八九兩十零]*[百千萬][一二三四五六七八九兩十百千萬零]*|[0-9]{1,3}(?:,[0-9]{3})+(?:\\.[0-9]+)?(?![0-9]))",
  // Three digits or more in one word: a number, a code, an account with its dashes.
  "(?<code>(?=(?:[A-Za-z-]*[0-9]){3})[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)",
  // Short groups in a row: 1.2.3.4.5 or 12 34 56. Not 「10、11、12月」.
  "(?<groups>[0-9]{1,2}(?:[\\s.,、·_/*-]+[0-9]{1,2}){2,}(?![0-9]*\\s*[月號日點]))",
  `(?<han>${NOT_WEEKDAYS}${HAN_DIGIT}{3,}(?![月樓天次個]|${HAN_DIGIT}))`,
  `(?<spread>${NOT_WEEKDAYS}${HAN_DIGIT}(?:[\\s、,.·-]+${HAN_DIGIT}){3,})`,
].join("|"), "gu");
/** What may never be left: five digits near each other, in any writing. */
const LEFT = new RegExp(`${NOT_WEEKDAYS}(?:${ANY_DIGIT}[\\s\\p{P}\\p{S}]*){5,}`, "u");
/** Digits of other scripts, and numbers drawn as one sign. */
const FOREIGN = /[^\P{N}0-9〇]/u;
const HOUSE = /(?<!月\s*)(?:([0-9]+)-)?([0-9]+|[一二三四五六七八九十]+)(\s*號)(之[0-9一二三四五六七八九十]+)?/gu;

/** 一萬二 = 12,000, 三千五 = 3,500, 1萬2 = 12,000, 1.2萬 = 12,000, 12,345. Null when it isn't one plain amount. */
export function amountOf(text: string): number | null {
  const bare = text.replace(/[\s,]/g, "");
  if (/^[0-9]+(?:\.[0-9]+)?$/.test(bare)) return Number.isInteger(Number(bare)) ? Number(bare) : null;
  let total = 0, part = 0, digit: number | null = null, last = 0, zero = false;
  for (const token of bare.match(/[0-9]+(?:\.[0-9]+)?|./gu) ?? []) {
    if (token in UNIT) {
      const unit = UNIT[token];
      if (unit === 10_000) { total = (part + (digit ?? 0)) * unit; part = 0; if (!total) return null; }
      else { if (digit === null && unit !== 10) return null; part += (digit ?? 1) * unit; }
      digit = null; last = unit; zero = false;
    } else {
      const value = token in DIGIT ? DIGIT[token] : /^[0-9]/.test(token) ? Number(token) : null;
      if (value === null || digit !== null) return null;
      if (value === 0) { zero = true; continue; }
      digit = value;
    }
  }
  // 「一萬二」: a single last digit counts in the next smaller unit, unless a zero stands before it.
  if (digit !== null) part += digit < 10 && !zero && last >= 100 ? digit * (last / 10) : digit;
  const sum = total + part;
  return Number.isInteger(sum) && sum > 0 ? sum : null;
}

/**
 * The only words of a person that may leave our server for the assistant's reader. Names, addresses and accounts are taken out, every longer
 * number is replaced by its place, and a sentence that could be leave to enter is kept back. What these rules don't know isn't sent.
 */
export function clean(text: string): Cleaned {
  const all = plain(text).replace(/[\ufe0f\u20e3]/g, "").replace(/[<>[\]{}#【】〔〕「」『』\ue000-\uf8ff]/g, " ");
  if ([...all].length > 2 * AI_TEXT_MAX || FOREIGN.test(all)) return { status: "refused" };
  const { text: open, held } = withoutEntry(all);
  let words = open;
  for (const [pattern] of PEOPLE_AND_PLACES) words = words.replace(pattern, GONE);
  // 「24號」 alone is a day. A house number has a road before it (taken out by now), a dash or 之.
  words = words.replace(HOUSE, (whole, dash: string | undefined, number: string, _sign, of: string | undefined, at: number) => {
    const day = /^[0-9]+$/.test(number) ? Number(number) : amountOf(number) ?? 0;
    return dash || of || day < 1 || day > 31 || /\ue000\s*$/.test(words.slice(0, at)) ? GONE : whole;
  });
  const numbers: Kept[] = [];
  words = words.replace(NUMBER, (whole, ...rest) => {
    const kind = rest.at(-1) as Record<"date" | "months" | "clock" | "amount" | "code" | "groups" | "han" | "spread", string | undefined>;
    if (kind.date || kind.months || kind.clock) return whole;
    const digits = kind.amount ? null : kind.code && /[^0-9]/.test(whole) ? null
      : [...whole].map(sign => sign in DIGIT ? String(DIGIT[sign]) : /[0-9]/.test(sign) ? sign : "").join("");
    numbers.push({ digits, value: kind.amount ? amountOf(whole) : kind.code && digits ? Number(digits) : null });
    return `${OPEN}${"x".repeat(numbers.length)}${CLOSE}`;
  });
  // Dates and times are known by now; whatever else still looks like a long number isn't ours to send.
  if (LEFT.test(words.replace(NUMBER, "|"))) return { status: "refused" };
  words = words.replace(/[^\S\n]+/g, " ").trim();
  if (!/\p{L}/u.test(words.replace(/\ue001x+\ue002/g, "").replaceAll(HIDDEN, ""))) return { status: held ? "held" : "empty" };
  words = words.replace(/\ue001(x+)\ue002/g, (_, count: string) => `[#${count.length}]`).replaceAll(GONE, HIDDEN);
  return [...words].length > AI_TEXT_MAX ? { status: "refused" } : { status: "ok", words, numbers, held };
}

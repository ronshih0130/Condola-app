import { AI_TEXT_MAX, PEOPLE_AND_PLACES, plain, withoutEntry, NO_NAME, SURNAME } from "../line/helper/ai-text";

/** One number the person typed. The model gets only its place and its kind, `[#1 5 digits]`; what stands behind it stays here. */
export type Kept = {
  /** The digits exactly as typed, without separators. Null for an amount written with words or a comma. */
  digits: string | null;
  /** The number itself, when it can be read. */
  value: number | null;
};
export type Cleaned =
  | { status: "ok"; words: string; numbers: readonly Kept[]; held: boolean }
  /** Nothing to read: only signs or hidden parts. */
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
const MONTH = "(?:1[0-2]|0?[1-9])", DAY = "(?:3[01]|[12][0-9]|0?[1-9])";
/** Only the years a rent can be about: 2020 to 2039, 109 to 128. An older one is a birthday and doesn't leave. */
const YEAR = "(?:20[23][0-9]|109|11[0-9]|12[0-8])";
const WEEK = "(?:[週周]|星期|禮拜|拜)", HAN_UNIT = "[十百千萬]", TAIL = "(?:[一二三四五六七八九兩十百千萬零]|[0-9]+(?![0-9/:.月號日-]))*";

/** Tried in this order at each place. Dates, days, months and hours stay as they are; everything else becomes a mark. */
const NUMBER = new RegExp([
  // 2026/12/24, 115年12月24日, 12/24/2026, 12/24, 12-24, 12月24日; then with dots, which may also be an amount (1.2萬).
  `(?<date>(?<![0-9/.-])(?:${YEAR}(?:[/-]|\\s?年\\s?)${MONTH}(?:[/-]|\\s?月\\s?)${DAY}|${MONTH}/${DAY}/20[23][0-9]|(?<!年\\s?)${MONTH}(?:[/-]|\\s?月\\s?)${DAY})(?![0-9/-]|\\.[0-9])`,
  `|(?<![0-9/.,-])(?:${YEAR}\\.)?${MONTH}\\.${DAY}(?![0-9/.-]|,[0-9]|\\s*[萬千百元塊]))`,
  `|(?<yearMonth>(?<![0-9/.-])${YEAR}(?:\\s?年\\s?${MONTH}(?=\\s?月)|[/-]${MONTH}(?![0-9/-])))`,
  // Any other year with a month: 80年1月2日, 1991/1/2.
  `|(?<born>(?<![0-9/.-])[0-9]{2,4}(?:\\s?年\\s?${MONTH}\\s?月(?:\\s?${DAY})?|[/.-]${MONTH}[/.-]${DAY}(?![0-9])))`,
  // 「10、11、12月」, and hours: 19:30, 15:32:08, 10-12點.
  `|(?<months>(?<![0-9])${MONTH}(?:[\\s、,和跟到~-]+${MONTH}){1,11}(?=\\s*月))`,
  "|(?<clock>(?<![0-9:])(?:[0-2]?[0-9]:[0-5][0-9](?::[0-5][0-9])?(?![0-9:])|[0-2]?[0-9]\\s*[-~到]\\s*[0-2]?[0-9](?=\\s*點)))",
  // 「星期一二三四五」 and 「週一、二、三」 are days. 「禮拜二一萬二」 is a day and an amount.
  `|(?<week>${WEEK}(?=[一二三四五六日天])一?二?三?四?五?六?[日天]?(?!${HAN_UNIT})(?:[、到至和跟]${WEEK}?[一二三四五六日天](?![零一二三四五六七八九十百千萬]))*)`,
  `|(?<amount>[0-9][0-9,.]*\\s*[萬千百]${TAIL}|[一二三四五六七八九兩十][一二三四五六七八九兩十零]*[百千萬]${TAIL}|[0-9]{1,3}(?:,[0-9]{3})+(?:\\.[0-9]+)?(?![0-9]))`,
  // An account or a phone typed in groups is one number, so its last group is never taken for the last five digits.
  // 「12000 500 12345」 are three numbers: an account begins like a bank's number (0, 7, 8), stands after its word, is written in fours, or has four groups.
  "|(?<account>(?<![0-9])(?:[0-9]+(?:[ -]+[0-9]+){3,}|[078][0-9]{2}(?:[ -]+[0-9]+){2,}|[0-9]{4}[ -]+[0-9]{4}[ -]+[0-9]{4,}|0[0-9]{1,3}(?:[ -]+[0-9]+)+|(?<=(?:帳號|帳戶|電話|手機|卡號)[:是\\s]*)(?![0-9]{5} )[0-9]+(?:[ -]+[0-9]+)+)(?![0-9/:]|\\s*[月號日點]))",
  // Three digits or more in one word: a number, a code, an account with its dashes.
  "|(?<code>(?=(?:[A-Za-z-]*[0-9]){3})[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)",
  // Short groups in a row: 1.2.3.4.5. Not 「3、4、5號」.
  "|(?<groups>(?<![0-9])[0-9]{1,2}(?:[\\s.,、·_/*-]+[0-9]{1,2}){2,}(?![0-9]|\\s*[月號日點]))",
  `|(?<han>${HAN_DIGIT}{3,}(?![月樓天次個]|${HAN_DIGIT}))`,
  `|(?<spread>${HAN_DIGIT}(?:[\\s、,.·-]+${HAN_DIGIT}){3,})`,
].join(""), "gu");
const STAYS = ["date", "yearMonth", "months", "clock", "week"] as const;
type Kind = typeof STAYS[number] | "born" | "amount" | "account" | "code" | "groups" | "han" | "spread";
/** What may never be left: five digits near each other, in any writing. */
const LEFT = new RegExp(`(?:${ANY_DIGIT}[\\s\\p{P}\\p{S}]*){5,}`, "u");
/** Digits of other scripts, and numbers drawn as one sign. */
const FOREIGN = /[^\P{N}0-9〇]/u;
const HOUSE = /(?<![0-9]|月\s*)(?:([0-9]+)-)?([0-9]+|[一二三四五六七八九十]+)(\s*號)(之[0-9一二三四五六七八九十]+)?/gu;
const ON_ROAD = /(?<=(?<![網線電水管迴馬一短通迷])(?:路|街|大道|巷|弄|段)\s*)(?:[0-9]+-)?(?:[0-9]+|[一二三四五六七八九十]+)\s*號/gu;
/** Two capitalised words: a name, or a bank's, which nobody needs either. */
const LATIN_NAME = /(?<![A-Za-z])(?!(?:Paid|Rent|Please|Hello|Hi|Thanks?|Good|When|What|How|The|My|Is|Can|Air|Water)\b)[A-Z][a-z]+ [A-Z][a-z]+(?![A-Za-z])/g;

/**
 * A full name in a message about paying, where nobody writes 「我叫」: 「302林大文已匯」, 「用林大文的帳戶匯的」, 「已匯 林大文」. Runs after the shared
 * rules and only here: about a repair the same shape is a thing, 「石膏板 裂了」.
 */
const FULL_NAME = `(?!康是美|[伍陸][十百千萬])${NO_NAME}(?:(?:歐陽|司馬|上官|諸葛|張簡|范姜)\\p{Script=Han}{1,2}|${SURNAME}(?![款錢租])\\p{Script=Han}(?![了嗎呢的吧喔啊是沒嘛匯轉付繳已剛昨今前末後房租款錢])\\p{Script=Han})`;
const PAYER = new RegExp([
  `(?<=^|[\\s\\p{P}0-9${GONE}客是用我幫替])${FULL_NAME}(?=[\\s\\p{P}${GONE}]*(?:已|剛|昨|今天|前天|匯|轉|付|繳|房租|租金|[0-9]|末|後五|帳|的?(?:這|上)個月|的(?:帳|戶頭|名義|房租|租金)))`,
  `(?<=[匯轉付繳款帳租][了款]?[\\s\\p{P}]+|[0-9]\\s*)${FULL_NAME}(?=$|[\\s\\p{P}])`,
].join("|"), "gu");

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
export const clean = (text: string): Cleaned => scrub(typed(text));
/** Without our own signs, so nothing a person types can look like one. */
const typed = (text: string) => plain(text).replace(/[\ufe0f\u20e3]/g, "").replace(/[<>[\]{}#【】〔〕「」『』\ue000-\uf8ff]/g, " ");
function scrub(all: string): Cleaned {
  if ([...all].length > 2 * AI_TEXT_MAX || FOREIGN.test(all)) return { status: "refused" };
  const { text: open, held } = withoutEntry(all);
  let words = open.replace(/U[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, GONE)
    .replace(/(?:(?![給到把向跟由匯付轉帳繳款租碼已])[\p{Script=Han}A-Za-z]){2,10}(?=有限公司|物業公司|物業管理公司)/gu, GONE)
    .replace(ON_ROAD, GONE).replace(LATIN_NAME, GONE);
  for (const [pattern] of PEOPLE_AND_PLACES) words = words.replace(pattern, GONE);
  words = words.replace(PAYER, GONE);
  // 「24號」 alone is a day. A house number has a road before it, a dash or 之.
  words = words.replace(HOUSE, (whole, dash: string | undefined, number: string, _sign, of: string | undefined) => {
    const day = /^[0-9]+$/.test(number) ? Number(number) : amountOf(number) ?? 0;
    return dash || of || day < 1 || day > 31 ? GONE : whole;
  });
  const numbers: Kept[] = [], tells: string[] = [];
  words = words.replace(NUMBER, (whole, ...rest) => {
    const kind = rest.at(-1) as Partial<Record<Kind, string>>;
    if (STAYS.some(one => kind[one])) return whole;
    if (kind.born) return GONE;
    const plainly = kind.code ? /^[0-9]+$/.test(whole) : kind.han || kind.spread ? true
      // 「1 2 3 4 5」 is five digits typed apart. Longer groups are an account.
      : (kind.groups || kind.account) && whole.split(/[^0-9]+/).every(group => group.length === 1);
    const digits = plainly ? [...whole].map(sign => sign in DIGIT ? String(DIGIT[sign]) : /[0-9]/.test(sign) ? sign : "").join("") : null;
    numbers.push({ digits, value: kind.amount ? amountOf(whole) : kind.code && digits ? Number(digits) : null });
    tells.push(kind.amount ? "amount" : digits ? `${digits.length} digits` : "code");
    return `${OPEN}${"x".repeat(numbers.length)}${CLOSE}`;
  });
  // Dates and times are known by now; whatever else still looks like a long number isn't ours to send.
  if (LEFT.test(words.replace(NUMBER, "|"))) return { status: "refused" };
  words = words.replace(/[^\S\n]+/g, " ").trim();
  if (!/[\p{L}0-9\ue001]/u.test(words.replaceAll(HIDDEN, ""))) return { status: held ? "held" : "empty" };
  words = words.replace(/\ue001(x+)\ue002/g, (_, count: string) => `[#${count.length} ${tells[count.length - 1]}]`).replaceAll(GONE, HIDDEN);
  return [...words].length > AI_TEXT_MAX ? { status: "refused" } : { status: "ok", words, numbers, held };
}
/** Our marks in cleaned words. */
export const MARK = /\[#\d+ (?:amount|code|\d+ digits)\]/g;

// ---- A question in a group of owners ----

/** How long a message is without the blanks nobody reads. */
export const lengthOf = (text: string) => [...typed(text).replace(/\s+/g, " ").trim()].length;
/** The names our server knows, whole ones first, then without the family name. A family name alone is also a word. */
function knownNames(people: readonly string[]): RegExp[] {
  const whole = new Set<string>(), given = new Set<string>();
  for (const one of people) {
    for (const [name] of plain(one).matchAll(/\p{Script=Han}{2,}/gu)) { whole.add([...name].join("\\s*")); const own = name.replace(/^(?:歐陽|司馬|上官|諸葛|張簡|范姜|.)/u, ""); for (const word of [own, [...name].slice(-2).join("")]) if ([...word].length > 1 && word !== name) given.add([...word].join("\\s*")); }
    for (const [name] of plain(one).matchAll(/\p{Script=Latin}[\p{Script=Latin}'-]+(?: \p{Script=Latin}[\p{Script=Latin}'-]*)*/gu)) { const alone = (word: string) => `(?<!\\p{Script=Latin})${word}(?!\\p{Script=Latin})`; whole.add(alone(name)); for (const word of name.split(" ")) if (word.length > 2) given.add(alone(word)); }
  }
  return [whole, given].flatMap(names => [...names].sort((a, b) => b.length - a.length).map(name => new RegExp(name, "giu")));
}
/** Numbers and our rooms one after the other, 「12.302.34.56」. */
const RUN = /(?:[0-9]+|[\ue100-\uf8ff])(?:[\s.,_/-]*(?:[0-9]+|[\ue100-\uf8ff]))+/g, SMALL_SUM = /(?<![0-9])[0-9]{1,2}\s*[元塊]/g;
/** 「2025/8」 and 「8/5」 are a date beside a room. */
const DATE = /(?<![0-9/.-])(?:20[0-9]{2}[/.-](?:0?[1-9]|1[0-2])|(?:1[0-9]{2}\/)?(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12][0-9]|3[01]))(?![0-9/.-])/g;
/** Is each number in it a thing of its own? 「302 305」 and 「302 8月」 are, 「帳號 45-302-67」 and 「末碼 55 66」 aren't: only the last number may say what it counts. */
function apart(run: string, after: string): boolean {
  const numbers = run.replace(DATE, "").match(/[0-9]+/g) ?? [], counts = /[0-9]$/.test(run) && /^\s*[年月日號元塊萬千百樓Ff個間天次]/.test(after) ? 1 : 0;
  return /[\ue100-\uf8ff]/.test(run) ? numbers.length === counts : counts > 0 || !/^[0-9]+(?: [0-9]+)+$/.test(run);
}
/**
 * The words of a question that may leave. Each of our homes and rooms becomes a mark, [P1], and `named` says which names they are; the names our server knows go, and then
 * the rules above take out everybody else's name, address, account and long number. Null = nothing is sent. Whether the question is understood is not decided here.
 * `names` are our homes and rooms, the longest first.
 */
export function question(text: string, names: readonly RegExp[], people: readonly string[]): { words: string; named: number[] } | null {
  // An account or a phone number written in groups is one number, also when one of the groups looks like a room of ours.
  const all = typed(text).replace(/\s+/g, " ").replace(/請問/g, "").replace(/[0-9](?:[\s-]?[0-9]){7,}/g, one => one.replace(/[\s-]/g, "")), found: number[] = [];
  if (withoutEntry(all).held) return null;
  const marked = names.reduce((left, name, index) => left.replace(name, () => ` ${String.fromCharCode(0xe100 + found.push(index) - 1)} `), all);
  const left = scrub(knownNames(people).reduce((rest, name) => rest.replace(name, GONE), marked).replace(RUN, (run, at: number, whole: string) => apart(run, whole.slice(at + run.length)) ? run : GONE).replace(SMALL_SUM, GONE));
  if (left.status !== "ok" || left.held) return null;
  const named = [...new Set([...left.words].map(one => found[one.charCodeAt(0) - 0xe100]).filter(one => one !== undefined))];
  return { named, words: left.words.replace(/ ?([\ue100-\uf8ff]) ?/g, (_, one: string) => `[P${named.indexOf(found[one.charCodeAt(0) - 0xe100]) + 1}]`) };
}

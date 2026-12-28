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
  `|(?<months>(?<![0-9])${MONTH}(?:[\\s、,和跟到至~-]+${MONTH}){1,11}(?=\\s*月))`,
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
/**
 * The names our server knows, whole ones first, then without the family name. A family name alone is also a word. Last 阿 before one sign of a name, but no numeral, so that no account is cut in two, and not in 「阿上個月」 or 「阿明年」.
 * 小 and 老 before a sign, 哥 and 姐 after it and a doubled sign were measured and left out (2026-12-28): they are everyday words too often. Those nicknames still go to the AI.
 */
function knownNames(people: readonly string[]): RegExp[] {
  const whole = new Set<string>(), given = new Set<string>(), signs = new Set<string>(), person = new RegExp(`^${SURNAME}\\p{Script=Han}{1,3}$`, "u");
  for (const one of people) {
    for (const [name] of plain(one).matchAll(/\p{Script=Han}{2,}/gu)) { if (person.test(name)) for (const sign of name) if (!(sign in DIGIT)) signs.add(sign); whole.add([...name].join("\\s*")); const own = name.replace(/^(?:歐陽|司馬|上官|諸葛|張簡|范姜|.)/u, ""); for (const word of [own, [...name].slice(-2).join("")]) if ([...word].length > 1 && word !== name) given.add([...word].join("\\s*")); }
    for (const [name] of plain(one).matchAll(/\p{Script=Latin}[\p{Script=Latin}'-]+(?: \p{Script=Latin}[\p{Script=Latin}'-]*)*/gu)) { const alone = (word: string) => `(?<!\\p{Script=Latin})${word}(?!\\p{Script=Latin})`; whole.add(alone(name)); for (const word of name.split(" ")) if (word.length > 2) given.add(alone(word)); }
  }
  return [whole, given].flatMap(names => [...names].sort((a, b) => b.length - a.length).map(name => new RegExp(name, "giu"))).concat(signs.size ? [new RegExp(`阿[${[...signs].join("")}](?!個|月|年)`, "gu")] : []);
}
const COUNTED = "\\s*(?:[年月號塊樓Ff個間天次點週周時]|期(?!貨)|日(?!盛)|元(?!大)|台(?![新銀灣北中企])|分(?!行)|小時)", SHORT_GROUP = "[0-9]{1,2}", HAN_SMALL = "[一二兩三四五六七八九十壹貳參肆伍陸柒捌玖拾]{1,4}";
/** 「3樓」, 「2台」, 「3、4、5號」: numbers that say what they count. Dates, lists of months and hours are known to NUMBER. */
const SAYS = new RegExp(`(?<![0-9]|[0-9]\\s*[.,:/*~+–—、_-]\\s*)${SHORT_GROUP}(?:[、和跟到至~-]${SHORT_GROUP})*(?=${COUNTED})`, "g");
/**
 * Numbers, our rooms and what was taken out already, beside each other: 「12.302.34.56」. Two numbers that aren't ours are an account, and then none of its groups is a room. A single long one becomes a mark
 * below; a short one would stay as it is.
 */
const RUN = /(?:(?<![0-9])[0-9]+(?![0-9])|[\ue000\ue100-\uf8ff])(?:[^\p{L}\p{N}\ue001-\uf8ff]{0,6}[和跟與及之到至再ー丶]?[^\p{L}\p{N}\ue001-\uf8ff]{0,6}(?:(?<![0-9])[0-9]+(?![0-9])|[\ue000\ue100-\uf8ff]))+/gu;
const SMALL_SUM = new RegExp([`(?<![0-9.,])${SHORT_GROUP}(?:\\.[0-9]+)?\\s*[多幾]?\\s*(?:[元塊圓块]|(?:USD|NTD?)(?![A-Za-z]))`, `${HAN_SMALL}\\s*(?:元|圓|塊|块)`, `(?:\\$|(?<![A-Za-z])(?:NTD?|USD)|台幣)\\s*${SHORT_GROUP}(?:\\.[0-9]+)?(?![0-9]|\\s*月)`,
  `(?<=(?:欠|差|押金)[了款]?\\s*)(?:${SHORT_GROUP}(?:\\.[0-9]+)?|${HAN_SMALL})(?![0-9一二兩三四五六七八九十萬千百]|${COUNTED}|/[0-9]|(?:\\s*[、,和跟到至~/-]\\s*(?:${SHORT_GROUP}|${HAN_SMALL})){1,11}\\s*月)`].join("|"), "gi");
/** Right after such a word comes a number of an account. Further on, and after some verbs, it is only spoken of: 「有打電話 8/5 報修」, 「帳號換了 8、9月」. The code of a door is none. */
const WORDS_FOR = "(?:帳號|帳戶|戶頭|卡號|電話|手機|尾數|(?<!密)碼|密碼(?!鎖))", ACCOUNT_WORD = new RegExp(`(?<![打接換改])${WORDS_FOR}[\\s\\p{P}是為]{0,4}$`, "u"), NEAR_ACCOUNT = new RegExp(`${WORDS_FOR}[^月0-9]{0,6}$`);
/** 「末五碼 1 2 3 4 5 8月」: after such a word, or typed apart and not one after the other, only the last number is a month. */
function monthsApart(list: string, before: string): boolean {
  // One of our rooms between the word and the numbers is a piece of the account as well.
  const months = (list.match(/[0-9]+/g) ?? []).map(Number), near = before.match(NEAR_ACCOUNT)?.[0];
  return ACCOUNT_WORD.test(before) || (near !== undefined && months.length > (/[\ue100-\uf8ff]/.test(near) ? 2 : 3)) || (months.length > 2 && /[0-9][\s-]+[0-9]/.test(list) && months.some((month, n) => n > 0 && month !== months[n - 1] % 12 + 1));
}
/** Without the short pieces of an account and without small sums, which the rules above leave as they are. Our rooms stay, and so do dates and whatever says what it counts. */
function shortened(text: string): string {
  const kept: string[] = [], keep = (whole: string) => { kept.push(whole); return "\ue003"; };
  const open = text.replace(SMALL_SUM, GONE).replace(NUMBER, (whole, ...rest) => {
    const kind = rest.at(-1) as Partial<Record<Kind, string>>, before = (rest.at(-2) as string).slice(0, rest.at(-3) as number);
    if (kind.months && monthsApart(whole, before)) return `${GONE} ${keep(whole.match(/[0-9]+$/)![0])}`;
    if (kind.date && !whole.includes("月") && ACCOUNT_WORD.test(before)) return GONE;
    return kind.amount || STAYS.some(one => kind[one]) ? keep(whole) : whole;
  });
  // Not a piece of an account: 「末碼 55、66 期」, 「[P1]~34~56 天」, 「34 月租」. One month alone always stays.
  const counts = (whole: string, at: number) => {
    const before = open.slice(0, at), month = /^\s*月/.test(open.slice(at + whole.length)), last = Number(whole.match(/[0-9]+$/)![0]);
    return month && whole === String(last) && last > 0 ? last < 13 : !(month && last > 12) && !NEAR_ACCOUNT.test(before.replace(/[\s\p{P}0-9]+$/u, "")) && !(/[^0-9]/.test(whole) && /[\ue100-\uf8ff]\s*[.:/*~+–—_-]\s*$/.test(before));
  };
  return open.replace(SAYS, (whole, at: number) => !counts(whole, at) ? whole : whole.replace(/[0-9]/g, digit => String.fromCharCode(0xe010 + Number(digit))))
    .replace(RUN, run => /[\ue100-\uf8ff]/.test(run) && (run.match(/[0-9]+/g) ?? []).length > 1 ? GONE : run.replace(/(?<![0-9])[0-9]{1,2}(?![0-9])/g, GONE)).replace(/[\ue010-\ue019]/g, digit => String(digit.charCodeAt(0) - 0xe010)).replace(/\ue003/g, () => kept.shift()!);
}
/** 「2025年305都有繳嗎」, 「in March 2026」: a year says which months are meant. */
const YEAR_ALONE = /\[#(\d+) [34] digits\](?=\s?年)|(?<=\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? )\[#(\d+) 4 digits\]/gi;
/**
 * The words of a question that may leave. Each of our homes and rooms becomes a mark, [P1], and `named` says which names they are; the names our server knows go, and then
 * the rules above take out everybody else's name, address, account and long number. Null = nothing is sent. Whether the question is understood is not decided here.
 * `names` are our homes and rooms, the longest first.
 */
export function question(text: string, names: readonly RegExp[], people: readonly string[]): { words: string; named: number[] } | null {
  const all = typed(text).replace(/\s+/g, " ").replace(/請問/g, ""), found: number[] = [];
  if (withoutEntry(all).held) return null;
  const marked = names.reduce((left, name, index) => left.replace(name, () => ` ${String.fromCharCode(0xe100 + found.push(index) - 1)} `), all);
  const left = scrub(shortened(knownNames(people).reduce((rest, name) => rest.replace(name, GONE), marked)));
  if (left.status !== "ok" || left.held) return null;
  const named = [...new Set([...left.words].map(one => found[one.charCodeAt(0) - 0xe100]).filter(one => one !== undefined))];
  return { named, words: left.words.replace(YEAR_ALONE, (whole, one?: string, other?: string) => { const { digits } = left.numbers[Number(one ?? other) - 1]; return digits && new RegExp(`^${YEAR}$`).test(digits) ? digits : whole; }).replace(/ ?([\ue100-\uf8ff]) ?/g, (_, one: string) => `[P${named.indexOf(found[one.charCodeAt(0) - 0xe100]) + 1}]`) };
}

import { AI_TEXT_MAX, PEOPLE_AND_PLACES, PLACES, plain, withoutEntry, NO_NAME, SURNAME } from "../line/helper/ai-text";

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
export function clean(text: string): Cleaned {
  const all = plain(text).replace(/[\ufe0f\u20e3]/g, "").replace(/[<>[\]{}#【】〔〕「」『』\ue000-\uf8ff]/g, " ");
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

const M = "(?:1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九])", D = "(?:3[01]|[12][0-9]|0?[1-9]|三十一?|二?十[一二三四五六七八九]?|[一二三四五六七八九])", ON = `(?:\\s?(?:份|[底初]|中(?!秋)|${D}\\s?[日號]))?`;
const Y = "(?:20[1-3][0-9]|(?:民國\\s?)?1[0-3][0-9])\\s?年|[今去前明]年", MON = "[Jj]an(?:uary)?|[Ff]eb(?:ruary)?|[Mm]ar(?:ch)?|[Aa]pr(?:il)?|May(?! (?:I|we)\\b)|[Jj]une?|[Jj]uly?|[Aa]ug(?:ust)?|[Ss]ept?(?:ember)?|[Oo]ct(?:ober)?|[Nn]ov(?:ember)?|[Dd]ec(?:ember)?";
/** The times this file can work out itself, and a few words that only look like one. Every other sign of a time is a loss. */
const TIME = new RegExp(`(?<![0-9零〇一二兩三四五六七八九十百千萬][.,/:~-]?|[A-Za-z]|[./:]\\s?)(?:${[
  `(?<listYear>(?:${Y})(?:度)?\\s?的?\\s?)?(?<list>${M}(?:\\s?[、,/和跟與及到至~-]\\s?${M})+|一二|二三|三四|四五|五六|六七|七八|八九)\\s?月(?:\\s?份)?`,
  `(?<monthYear>(?:${Y})(?:度)?\\s?的?\\s?)?(?<month>${M}|元)\\s?月${ON}`, `(?<numericYear>20[1-3][0-9]|1[0-3][0-9])[/-](?<numeric>1[0-2]|0?[1-9])(?:[/-](?:3[01]|[12][0-9]|0?[1-9]))?(?![0-9/-])`,
  "(?<dated>1[0-2]|0?[1-9])\\/(?:3[01]|[12][0-9]|0?[1-9])(?![0-9/-])", `(?<halfYear>(?:${Y})\\s?的?\\s?)?(?<half>[上下])半年`, `(?<year>${Y})(?:度|一?整年|全年)?`,
  "(?:最近|近)\\s?(?<recent>[2-9]|1[0-2]|[二兩三四五六七八九十])\\s?個月", `(?<![上下])(?<near>上上|[上這本當下])個?月${ON}`, "(?<![年月]的?\\s?)今[天日早晚]|剛[才剛]", "(?<every>每個?月)", "(?<yesterday>昨[天日晚])",
].join("|")})|(?<![A-Za-z])(?:(?<name>${MON})\\.?(?: (?<nameYear>20[1-3][0-9]))?|(?<which>[Tt]his|[Ll]ast|[Nn]ext) (?<unit>month|year)|[Tt]oday)(?![A-Za-z0-9])|(?<![個每那這哪幾前後次同隔整單雙]\\s?)月(?:報表?|租金?|結單)|日光燈|天花板`, "g");
/** What may not be left once the rooms, the times and the names are taken away: a number, any other sign of a time, or an exception. */
const LOST = new RegExp([
  "[0-9零○〇二兩三四五六七八九十百千萬壹貳參肆伍陸柒捌玖$%元塊號]|第一|一\\s?(?:[一年月季週日天樓棟巷弄段期半]|個(?:月|星期|禮拜))", "[年月季週日節假旦期宵昨今初]|[前明後每幾整當隔半白冬夏春秋]天|周[一日末年]|[上下這本每]周|禮拜|星期|民國|除夕|中秋|端午|清明|聖誕|尾牙",
  "之[前後]|以[前後來]|[先從]前|[上前]次|上回|當時|那[時陣]|最近|近期|過去|歷來|至今|開始|耶誕|國慶|[農陰舊]曆",
  "除了?|以外|之外|其[他它餘]|剩|不[包含算]|扣[掉除]|排除|前(?:房|租|任|陣)|[上前]一|[前明後]晚|(?<![A-Za-z])(?:except|without|besides|excluding|other|others|rest)(?![A-Za-z])", "(?<=(?:for|in) )may(?![a-z])", "(?<![A-Za-z])(?:q[1-4]|(?:last|this|next|past|previous|prior|before|after|since|until|ago|every|each|weeks?|months?|years?|quarters?|yesterday|tomorrow)(?![A-Za-z]))",
].join("|"), "iu");
/** 「從 8 月」, 「8 月以前」 and 「除了 8 月」 are more than that month. */
const OPEN_BEFORE = /(?:從|自|到|至|~|-|除了?|不[是含]|(?<![a-z])(?:from|to|till|thru|through|by))\s*$/i, OPEN_AFTER = /^\s*(?:起(?!來)|前|後|到|至|~|-|以|(?:to|on|onwards?|till|thru|through)(?![a-z]))/i;
/** Somebody's city, road, building or floor: whatever is left of an address once our own homes and rooms are marks. */
const ADDRESS = /[棟層巷段苑]|隔壁|對面|頂加|地下|車位|店面|倉庫|弄(?![好壞到得完了丟])|樓|(?<![網線電水管迴馬短通迷])路(?!由|燈|人|過|口)|街|大道|社區|公寓|[大華]廈|[市縣](?!場|價|面|話)|[鄉鎮村]|區(?!分)|莊(?!先生|小姐|太太|女士)|宅(?!配)|園/;
/** One blank for every run of them, and none of our own signs: some rules try every way of splitting a run. */
const typed = (text: string) => plain(text).replace(/[\ufe0f\u20e3]/g, "").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[<>[\]{}#【】〔〕「」『』\ue000-\uf8ff]/g, " ").replace(/个/g, "個").replace(/\s+/g, " ").trim();
/** How long a message is without the blanks nobody reads. */
export const lengthOf = (text: string) => [...typed(text)].length;
/** The names our server knows, whole and without the family name. A family name alone is also a word. */
function knownNames(people: readonly string[]): { whole: RegExp[]; given: RegExp[] } {
  const whole = new Set<string>(), given = new Set<string>();
  for (const one of people) {
    for (const [name] of plain(one).matchAll(/\p{Script=Han}{2,}/gu)) { whole.add([...name].join("\\s?")); const own = name.replace(/^(?:歐陽|司馬|上官|諸葛|張簡|范姜|.)/u, ""); for (const word of [own, [...name].slice(-2).join("")]) if ([...word].length > 1 && word !== name) given.add(word); }
    for (const [name] of plain(one).matchAll(/\p{Script=Latin}[\p{Script=Latin}'-]+(?: \p{Script=Latin}[\p{Script=Latin}'-]*)*/gu)) { const alone = (word: string) => `(?<!\\p{Script=Latin})${word}(?!\\p{Script=Latin})`; whole.add(alone(name)); for (const word of name.split(" ")) if (word.length > 2) given.add(alone(word)); }
  }
  const all = (names: Set<string>) => [...names].sort((a, b) => b.length - a.length).map(name => new RegExp(name, "giu"));
  return { whole: all(whole), given: all(given) };
}
type Span = { month: string; until?: string };
/** What is asked, in words that may leave: each home and room is a mark, [P1], and `named` says which names they are. `span` = the months the message itself names, YYYY-MM or MM; null = none. */
export type Question = { words: string; named: number[]; span: Span | null };
/**
 * THE RULE for a group of owners: nothing of the message may be lost, or nobody is answered about anything. Every number has to be one of our rooms, written as the app
 * writes it, or a time this file can work out; every other sign of a time, every address that isn't ours and every sentence that could be leave to enter ends it. So no list
 * has to know what a wrong month or a wrong home looks like. Null = the fixed reply.
 * `names` are our homes and rooms, the longest first. `people` are the names our server knows; they go before anything leaves.
 */
export function question(text: string, names: readonly RegExp[], people: readonly string[], today: string): Question | null {
  const all = typed(text);
  if (FOREIGN.test(all) || withoutEntry(all.replace(/請問/g, "")).held) return null;
  // Each home, room and time becomes one sign of ours with a blank on both sides, so that no later rule can take a part of it.
  const kept: string[] = [], named: number[] = [], spans: { span: Span | null; sign: string; whole: boolean; every: boolean; undated: boolean }[] = [];
  const sign = (shown: string) => String.fromCharCode(0xe100 + kept.push(shown) - 1);
  let view = all, lost = false;
  const rooms = new Map<number, string>();
  names.forEach((name, index) => { view = view.replace(name, whole => { const one = sign(""); rooms.set(one.charCodeAt(0) - 0xe100, whole.trim()); named.push(index); return ` ${one} `; }); });
  const order = [...view].filter(one => rooms.has(one.charCodeAt(0) - 0xe100)).map(one => one.charCodeAt(0) - 0xe100), first = [...new Set(order.map(one => named[one]))];
  for (const one of order) kept[one] = `[P${first.indexOf(named[one]) + 1}]`;
  // 「301到305」 is more than these two, and 「302-1」 one that isn't ours.
  if (/[\ue100-\uefff]\s*(?:[-_~之]\s*[0-9零一二三四五六七八九十]|[-~到至]\s*[\ue100-\uefff])/.test(view)) return null;
  view = view.replace(TIME, (whole, ...rest) => { const kind = rest.at(-1) as Record<string, string | undefined>, got = spanOf(kind, today); if (got === undefined || (kind.list && names.some(name => kind.list!.search(name) >= 0))) lost = true; const one = sign(whole); spans.push({ span: got ?? null, sign: one, whole: /月(?:\s?份)?$/.test(whole), every: !!kind.every, undated: got?.month.length === 2 || (!!kind.half && !kind.halfYear) }); return ` ${one} `; });
  const span = lost || (spans.some(one => one.every) && !spans.some(one => one.span?.until)) ? undefined : together(spans.filter(one => one.span) as { span: Span; sign: string; whole: boolean }[], view);
  if (span === undefined) return null;
  // A room called 114 right before a month that says no year may be the year. 「114室」 is the room.
  for (const [one, whole] of rooms) if (new RegExp(`^${YEAR}$`).test(whole) && spans.some(time => time.undated && new RegExp(`${String.fromCharCode(0xe100 + one)}[\\s的,]*${time.sign}`).test(view))) return null;
  const { whole, given } = knownNames(people), without = whole.reduce((left, name) => left.replace(name, " "), view).replace(/(?<=^|[\s的])(?:大樓|社區)的?(?=管理費)/g, "");
  // 「那間繳了嗎」 without a room is about one that was named before, and nobody here knows which.
  if ((!first.length && /[那這另]一?[間戶]|姓|[他她它](?!們)/.test(without)) || LOST.test(without) || ADDRESS.test(without) || PLACES.some(([place]) => without.search(place) >= 0)) return null;
  let words = [...whole, ...given, LATIN_NAME, ...PEOPLE_AND_PLACES.map(([one]) => one), PAYER].reduce((left, rule) => left.replace(rule, HIDDEN), view);
  words = words.replace(/ ?([\ue100-\uefff]) ?/g, (_, one: string) => kept[one.charCodeAt(0) - 0xe100]).replace(/\s+/g, " ").trim();
  return /\p{L}/u.test(words.replaceAll(HIDDEN, "").replace(/\[P\d+\]/g, "")) ? { words, named: first, span } : null;
}
const monthOf = (text: string) => String(text === "元" ? 1 : /^[0-9]+$/.test(text) ? Number(text) : amountOf(text)).padStart(2, "0");
const moved = (month: string, by: number) => { const at = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + by; return `${Math.floor(at / 12)}-${String(at % 12 + 1).padStart(2, "0")}`; };
/** The month after `a`, as far as the two say it. */
const follows = (a: string, b: string) => a.length < 3 ? b.length < 3 && Number(b) === Number(a) % 12 + 1 : b.length < 3 ? moved(a, 1).slice(5) === b : moved(a, 1) === b;
/** The months one time names. Null = a day of this month or no time at all, undefined = it can't be said. */
function spanOf(got: Record<string, string | undefined>, today: string): Span | null | undefined {
  const now = today.slice(0, 7), year = (text: string) => { const n = Number(text.replace(/\D/g, "")); return String(n ? n < 1000 ? n + 1911 : n : Number(today.slice(0, 4)) + { 今: 0, 去: -1, 前: -2, 明: 1 }[text[0]]!); }, dated = (from: string | undefined, month: string) => from ? `${year(from)}-${month}` : month;
  if (got.list) {
    const months = got.list.match(new RegExp(M, "g"))!.map(monthOf), range = /[到至~-]/.test(got.list);
    if (range ? months.length > 2 : months.slice(1).some((one, n) => !follows(months[n], one))) return undefined;
    return { month: dated(got.listYear, months[0]), until: months.at(-1)! };
  }
  if (got.month) return { month: dated(got.monthYear, monthOf(got.month)) };
  if (got.numeric) return { month: dated(got.numericYear, monthOf(got.numeric)) };
  if (got.dated) return { month: monthOf(got.dated) };
  if (got.half) { const from = got.halfYear ? year(got.halfYear) : now.slice(0, 4); return got.half === "上" ? { month: `${from}-01`, until: `${from}-06` } : { month: `${from}-07`, until: `${from}-12` }; }
  if (got.year) return { month: `${year(got.year)}-01`, until: `${year(got.year)}-12` };
  if (got.recent) return { month: moved(now, 1 - (Number(got.recent) || amountOf(got.recent)!)), until: now };
  if (got.near) return { month: moved(now, { 上上: -2, 上: -1, 下: 1 }[got.near] ?? 0) };
  if (got.name) return { month: `${got.nameYear ? `${got.nameYear}-` : ""}${String(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(got.name.slice(0, 3).toLowerCase()) + 1).padStart(2, "0")}` };
  if (got.which) { const by = { this: 0, last: -1, next: 1 }[got.which.toLowerCase()]!, from = Number(now.slice(0, 4)) + by; return got.unit === "month" ? { month: moved(now, by) } : { month: `${from}-01`, until: `${from}-12` }; }
  return got.yesterday && today.endsWith("-01") ? undefined : null;
}
/** Several times in one message are one question only when they follow each other or say the same. `whole` = a month without a day: only two of them stand side by side with nothing between, 「8月9月」. */
function together(times: readonly { span: Span; sign: string; whole: boolean }[], view: string): Span | null | undefined {
  let all: Span | null = null, end = 0, before = false;
  for (const { span, sign, whole } of times) {
    const at = view.indexOf(sign), gap = view.slice(end, at), after = view.slice(at + 1), range = all && /^\s*(?:到|至|~|-|to)\s*$/i.test(gap), beside = /^\s*(?:[、,和跟與及&]|and)\s*$/i.test(gap) || (!gap.trim() && whole && before);
    if ((!range && OPEN_BEFORE.test(view.slice(0, at))) || (OPEN_AFTER.test(after) && !new RegExp(`^\\s*(?:到|至|~|-|to)\\s*[${times.map(one => one.sign).join("")}]`, "i").test(after))) return undefined;
    const last = all && (all.until ?? all.month);
    if (!all) all = span;
    else if (range && !all.until && !span.until) all = { month: all.month, until: span.month };
    else if (!span.until && !range && last!.slice(-2) === span.month.slice(-2) && (span.month.length < 3 || span.month === last)) { /* Said twice. */ }
    else if (!span.until && beside && follows(last!, span.month)) all = { month: all.month, until: span.month };
    // 「這個月和上個月」. Without their years nobody knows which January 「1月和12月」 means.
    else if (!span.until && !all.until && beside && span.month.length > 2 && all.month.length > 2 && follows(span.month, all.month)) all = { month: span.month, until: all.month };
    else return undefined;
    end = at + 1; before = whole;
  }
  return all;
}

import { AI_TEXT_MAX, PEOPLE_AND_PLACES, PLACES, plain, withoutEntry, NO_NAME, SURNAME } from "../line/helper/ai-text";

/** One number the person typed. The model gets only its place and its kind, `[#1 5 digits]`; what stands behind it stays here. */
export type Kept = {
  /** The digits exactly as typed, without separators. Null for an amount written with words or a comma. */
  digits: string | null;
  /** The number itself, when it can be read. */
  value: number | null;
};
export type Cleaned =
  | { status: "ok"; words: string; numbers: readonly Kept[]; held: boolean; /** Only with `names`: which of them stands behind [P1], [P2] and so on. */ named?: readonly number[]; /** Only with `names`: a floor, a house number or a room is named that none of them stands for. */ elsewhere?: boolean; /** Only with `names`: a date was hidden, or a number that may be its year, so the words no longer say when. */ undated?: boolean; /** Only with `names`: a hidden number could be a year or a date, whatever stands beside it. An answer about a month isn't safe then. */ unsure?: boolean }
  /** Nothing to read: only signs or hidden parts. */
  | { status: "empty" }
  /** A sentence about being let in was all there was. It isn't sent. */
  | { status: "held" }
  /** Too long, or a number is left that these rules don't know. It isn't sent. */
  | { status: "refused" };

const HIDDEN = "〇";
// Private characters while the rules run, so that nothing a person types can look like our own marks.
const GONE = "\ue000", OPEN = "\ue001", CLOSE = "\ue002", PLACE = "\ue003", END = "\ue004";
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
  // A year alone: 「2025年都有繳嗎」, "March 2026". It leaves only where the caller has names of places; elsewhere it is a number like any other.
  `|(?<year>(?<![0-9/.-])${YEAR}(?=\\s?[整全]?年(?!\\s?[0-9]))|(?<=(?<![A-Za-z])(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.? )20[23][0-9](?![0-9/.-]))`,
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
type Kind = typeof STAYS[number] | "year" | "born" | "amount" | "account" | "code" | "groups" | "han" | "spread";
/** Was the year of a question hidden? 「2024上半年」, 「8月 2024」, 「二〇二五年八月」, 「民國113 8月」, 「113的8月」, 「113 1到3月」, 「2024Q1」, 「202411」, 「一百一十三的八月」, 「113以前」. Without it the words would name another year.
 * A sum or the end of an account isn't one. Three digits are one where a rent can be about that year and a place of ours is named too, or a month stands beside them: 「101 3月」 is a room we don't know.
 * When in doubt it is one: then nobody is answered, instead of about another month. */
const ONE_MONTH = "(?:1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九])";
const YEARLY = "[\\s,./的那~-]*(?:(?:一整|[整全一])?年|每個?月|元月|[上下前後]半年|第?[一二三四1-4]季|[Qq][1-4](?![0-9])|[到至]\\s*[0-9]{3,4}\\s*年|[到至](?:現在|今)|至今|[以之][前後]|以來|起(?!來))";
const MONTHLY = `[\\s,./的那~-]*${ONE_MONTH}(?:\\s*(?:月\\s*)?[、,到至~和跟-]\\s*${ONE_MONTH})*\\s*月|[./-](?:1[0-2]|0?[1-9])(?![0-9])`;
const NEXT_YEARLY = new RegExp(`^(?:${YEARLY})`), NEXT_MONTHLY = new RegExp(`^(?:${MONTHLY})`), ANY_YEAR = /^(?:(?:19|20)[0-9]{2}|9[0-9]|1[0-3][0-9])$/, RENT_YEAR = /^(?:20[1-3][0-9]|109|11[0-9]|12[0-8])$/;
/** `value` = a number with its unit, 「一百一十三」 as well as 「一萬二」; -1 = nobody can read it, like 「一百一三」. `beside` = a place of ours is named too, so a number is rather no room. */
function hiddenYear(whole: string, digits: string | null, value: number | null, beside: boolean, before: string, after: string): boolean {
  if (value !== null) return (value < 0 || ANY_YEAR.test(String(value))) && !/[元塊$]/.test(whole) && (NEXT_YEARLY.test(after) || NEXT_MONTHLY.test(after));
  // 「8/20-9/5」 are days and months, and none of them is left.
  if (whole.includes("/") || /[0-9]\.[0-9]+\s*-\s*[0-9]+\.[0-9]/.test(whole)) return true;
  if (!digits) return /(?<![0-9])(?:(?:19|20)[0-9]{2}(?![0-9])|(?:9[0-9]|1[0-3][0-9]|2[0-9])[Qq][1-4]|[1-4][Qq](?:20)?2[0-9](?![0-9]))/.test(whole);
  if (/^(?:(?:19|20)[0-9]{2}|1[0-3][0-9])(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])?$/.test(digits)) return true;
  if (ANY_YEAR.test(digits) && (/民國\s*$/.test(before) || NEXT_YEARLY.test(after))) return true;
  if (/(?:碼|帳號|[匯轉付繳]了?|[$])[是為:\s]*$/.test(before) || /^\s*(?:元(?!月)|塊)/.test(after)) return false;
  // 「302 2408」. Alone it is rather a room on the 24th floor.
  if (beside && /^2[0-9](?:0[1-9]|1[0-2])$/.test(digits)) return true;
  return RENT_YEAR.test(digits) && (digits.length === 4 || beside || NEXT_MONTHLY.test(after) || /月\s*$/.test(before));
}
/** The same question without looking at the words beside it, except for money: could it be a year or a date at all? The list of words above can't be complete. 「有沒有繳113的房租」 is about a year, so paying alone doesn't make it a sum. */
function maybeWhen(whole: string, digits: string | null, value: number | null, before: string, after: string): boolean {
  if (/[元塊$]/.test(whole) || /(?:碼|帳號|[$])[是為:\s]*$/.test(before) || /^\s*(?:元(?!月)|塊)/.test(after)) return false;
  if (value !== null) return value < 0 || ANY_YEAR.test(String(value));
  // 「匯了2000收到了嗎」 is a sum. 「匯2024的房租」 and 「匯了2024 8月」 aren't.
  if (digits?.length === 4 && /[匯轉]了?\s*$/.test(before) && !NEXT_YEARLY.test(after) && !NEXT_MONTHLY.test(after) && !/^\s*(?:的|年|房租|租金|月)/.test(after)) return false;
  return !digits || ANY_YEAR.test(digits) || /^(?:(?:(?:19|20)[0-9]{2}|1[0-3][0-9])(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])?|2[0-9](?:0[1-9]|1[0-2]))$/.test(digits);
}
/**
 * What tells a month, a season or a year, counted as signs and not as spellings, because no list of spellings is complete: the signs themselves, a number standing
 * before one, and the Latin words. When fewer are left than the person wrote, 「連八月都」, 「1148月」, one went away with a name, a number or a sentence that was held
 * back, and the rest of the question would be about another month. 月 behind a family name is a name, 「林月英」.
 */
const COUNT = "[0-9零〇一二兩三四五六七八九十百半幾]", TIMES = [
  new RegExp(`[年季期節假]|(?<!${SURNAME})月|月(?!\\p{Script=Han})|月[底初中份報]`, "gu"),
  new RegExp(`${COUNT}(?=個?[月年季])|(?<!${COUNT})${ONE_MONTH}(?=\\s+個?月)`, "g"),
  /(?<![A-Za-z])(?:[Jj]an(?:uary)?|[Ff]eb(?:ruary)?|[Mm]ar(?:ch)?|[Aa]pr(?:il)?|May|[Jj]une?|[Jj]uly?|[Aa]ug(?:ust)?|[Ss]ept?(?:ember)?|[Oo]ct(?:ober)?|[Nn]ov(?:ember)?|[Dd]ec(?:ember)?|[Mm]onths?|[Yy]ears?|[Qq]uarter|[Tt]his|[Ll]ast|[Nn]ext|[Pp]ast|[Pp]revious|[Cc]urrent|[Ee]very|[Ee]ach)(?![a-z])|[Qq][1-4]|[1-4][Qq]/g,
], times = (text: string) => TIMES.map(one => text.match(one)?.length ?? 0), fewer = (left: number[], had: number[]) => left.some((one, n) => one < had[n]);
/** An account or a link may begin a month too: 「@小明2025/8」. */
const GLUED = /(?:@|https?:\/\/|www\.)\S*[0-9]/;
const MONTH_WORDS = `[0-9一二三四五六七八九十]月|(?<![0-9一二三四五六七八九十百千萬])${ONE_MONTH}\\s+月|元月|[去今前明]年|[上下這本當前後]+一?個?月|[0-9一二兩三四五六七八九十半幾]+\\s*個\\s*月|[上下前後]半年|第?[一二三四1-4]\\s*季`;
/** 「這個月陳小姐」, 「8月大樓管理費」: the rules for people take up to four signs before a title or a building, and the month with them. A space between the two keeps it. Before a title every sign of a time counts, before a building only a plain month: 「藍天大樓」 is a name. Not behind a family name: 「王八月英小姐」 is one name. */
const TIME_BEFORE = new RegExp(`(?<!${SURNAME})[年月季期天日號節假週底初](?:的)?(?=\\p{Script=Han}{1,3}(?:先生|小姐|太太|女士))|(?<!${SURNAME})(?:${MONTH_WORDS}|[0-9]\\s*[年日號])(?:的)?(?=\\p{Script=Han}{0,3}(?:社區|公寓|大廈|華廈|大樓)|\\p{Script=Han}{0,8}(?:有限公司|物業公司|物業管理公司))`, "gu");
function apart(text: string, names: readonly RegExp[]): string {
  const taken = names.flatMap(name => [...text.matchAll(name)].map(one => [one.index, one.index + one[0].length]));
  return text.replace(TIME_BEFORE, (whole: string, ...rest) => { const end = (rest.find(one => typeof one === "number") as number) + whole.length; return taken.some(([from, to]) => from < end && end < to) ? whole : `${whole} `; });
}
/** 「24-08」, 「24/8」, 「24.8」 and 「24Q1」: the first can't be a month. 「8月20-9月5日」 goes with them, because its second month would be hidden and only half of the question left. */
const SHORT_YEAR = /(?<![0-9/.-])(?:2[0-9](?:\/(?:1[0-2]|0?[1-9])|\.(?:1[0-2]|0?[1-9])(?!\s*[度萬千百元塊坪%])|-(?:1[0-2]|0[1-9]|[1-9](?=\s*月)))(?![0-9/.-])|2[0-9]\s*[Qq][1-4](?![0-9])|[1-4]\s*[Qq]\s*2[0-9](?![0-9]))/;
/** A room's name that is rather the year beside another room: 「112 8月302繳了嗎」, 「113整年302都繳了嗎」. No year when they stand in one row, 「302和112 11月」 and 「110、111、112」, when each has its own month, 「112 11月跟114 12月」, or when nothing says a time at all, 「302繳了嗎?112呢」. */
function roomYear(text: string, rooms: readonly { from: number; to: number; index: number }[]): boolean {
  const spots = [...rooms].sort((a, b) => a.from - b.from), ROW = /^\s*(?:和|跟|與|及|或|還有|、|,|\/)*\s*$/;
  const row = (from: number, to: number) => { const inside = spots.filter(one => one.from >= from && one.to <= to); return inside.slice(1).every((one, n) => { const gap = text.slice(inside[n].to, one.from); return ROW.test(gap) && gap.trim() !== ""; }); };
  const time = new RegExp(`${YEARLY}|${MONTHLY}|[0-9]\\s*[./-]\\s*[0-9]|月|(?<![到徹])底(?![下部])|初|[春夏秋冬][天季]|過年|[暑寒]假|時候|當時|當年|那[年時陣段]`).test(text), of = (one: { to: number }) => /^\s*的\s*$/.test(text.slice(one.to, spots.find(next => next.from >= one.to)?.from ?? one.to));
  const timed = (at: number) => NEXT_YEARLY.test(text.slice(at)) || NEXT_MONTHLY.test(text.slice(at)), AND = "(?:和|跟|與|及|還有|、|,)\\s*$";
  return rooms.some(one => RENT_YEAR.test(text.slice(one.from, one.to).trim()) && (time || of(one)) && rooms.some(other => {
    if (other.index === one.index) return false;
    const [first, second] = one.from < other.from ? [one, other] : [other, one], between = text.slice(first.to, second.from);
    return !row(first.from, second.to) && !(timed(first.to) && timed(second.to) && new RegExp(AND).test(between));
  }));
}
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
  `(?<=^|[\\s\\p{P}0-9${GONE}${END}客是用我幫替])${FULL_NAME}(?=[\\s\\p{P}${GONE}]*(?:${PLACE}|已|剛|昨|今天|前天|匯|轉|付|繳|房租|租金|[0-9]|末|後五|帳|的?(?:這|上)個月|的(?:帳|戶頭|名義|房租|租金)))`,
  `(?<=[匯轉付繳款帳租][了款]?[\\s\\p{P}]+|[0-9${END}]\\s*)${FULL_NAME}(?=$|[\\s\\p{P}])`,
].join("|"), "gu");

/** Somebody who asks about other people names them in the middle of a sentence: 「請問林大文繳了嗎」, 「這個月林大文的 302 有匯嗎」. Only where the caller has names of places. */
const ASKED = new RegExp(`${FULL_NAME}(?=[\\s\\p{P}]*(?:的\\s*)?(?:${PLACE}|已|剛|有|還|都|繳|匯|付|轉|住|在|那|房租|租金|這個月|上個月|[0-9]))`, "gu");
/** The same right before a time, whatever the time is called: 「林大文八月」, 「林大文去年」, 「林大文Q1」. Not where the name itself would be the time, 「連上個月」. */
const BEFORE_TIME = new RegExp(`(?!${SURNAME}\\p{Script=Han}?(?:[0-9一二兩三四五六七八九十百半幾上下這那本當同去今前每整元個年月季期]|最近|過[去年]|中秋|[寒暑]假|民國))${FULL_NAME}(?=\\s*(?:[^\\s\\p{P}A-Za-z]{0,6}[年月季期節假]|[一二兩三四五六七八九十]|[A-Za-z]|[^\\s\\p{P}]{0,2}${GONE}))`, "gu");
/** A place none of the names stands for: a floor, a house number, a building, a room, or one of these behind a name. 「三樓的 302」 is about the 302, and 「5 號」 alone is a day. */
const PLACE_NO = "[0-9一二三四五六七八九十]", UNKNOWN_PLACE = new RegExp([
  `(?<![0-9A-Za-z]|${PLACE_NO})${PLACE_NO}+\\s*(?:樓|[Ff](?![A-Za-z]))(?!\\s*的?\\s*${PLACE})`,
  `(?:${PLACE}|[0-9號樓])\\s*之\\s*${PLACE_NO}`, `(?:${PLACE_NO}|[A-Za-z])\\s*棟`, `${PLACE_NO}\\s*(?:巷|弄\\s*${PLACE_NO}|號房|室)`,
].join("|"), "u");
/** A room behind somebody else's road, district or building: 「板橋區的302」. The rules for our own names leave it out. 「我們社區302」 may be ours. */
const STRANGER = /(?<!(?:我們?|咱們|這個?|本)(?:社|大|公|整)?)(?:[棟巷弄街路段廈區寓園苑村院]|大樓)\s*的?\s*[0-9]{2,4}(?![0-9]|\s*[年月日號點元塊度,.:/-])/;

/** A city, a road, a community or a building that is none of ours, wherever it stands in the message. 「大樓管理費」 and 「這個月社區的公告」 name none. */
const NAMED_BUILDING = /\p{Script=Han}{2}(?<![年月季期日號了的嗎呢和跟是在有繳付匯這那本全整個我們你他她]|[今昨明前後每幾整]天)(?:社區|公寓|大廈|華廈|大樓)/u;
const placeOfOthers = (seen: string) => NAMED_BUILDING.test(seen) || PLACES.some(([one]) => seen.search(one) >= 0);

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

/** One blank for every run of them. Some rules try every way of splitting a run, and a message of a thousand tabs took seconds. */
const oneBlank = (text: string) => text.replace(/\s+/g, run => run.includes("\n") ? "\n" : " ");
/** How long a message is without the blanks nobody reads. */
export const lengthOf = (text: string) => [...oneBlank(plain(text)).trim()].length;
const IDS = /U[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
/**
 * Puts our marks in the place of the names, and hides what the rules for people hide in the same message without a mark: a name or an account doesn't
 * come out because a part of it, or its neighbour, is also a room. A number that is only a piece of a longer code, account or amount isn't a room.
 */
function withMarks(text: string, names: readonly RegExp[], homes: number): { text: string; named: number[]; elsewhere: boolean; /** roomYear */ yearly: boolean; /** Signs of a time beside the places. */ times: number[] } {
  const blank = (whole: string) => GONE.repeat(whole.length);
  let people = text, view = text;
  // The house number while its road can still be seen: 「和平路 12 號」.
  for (const pattern of [IDS, ON_ROAD, LATIN_NAME, ...PEOPLE_AND_PLACES.map(([one]) => one)]) people = people.replace(pattern, blank);
  let found: { from: number; to: number; index: number }[] = [], cut = false;
  names.forEach((name, index) => { view = view.replace(name, (whole: string, ...rest) => {
    const from = rest.find(one => typeof one === "number") as number;
    found.push({ from, to: from + whole.length, index });
    return PLACE.repeat(whole.length);
  }); });
  for (const match of text.matchAll(NUMBER)) {
    if (!match.groups?.account && !match.groups?.code && !match.groups?.spread && !match.groups?.amount) continue;
    const from = match.index, to = from + match[0].length, inside = found.filter(one => one.from < to && one.to > from);
    if ([...match[0]].some((sign, n) => /[0-9a-z]/i.test(sign) && !inside.some(one => one.from <= from + n && from + n < one.to))) {
      found = found.filter(one => !inside.includes(one));
      // 「302,808」 reads like an amount, and may be our 302 and a room that isn't ours.
      cut ||= !!match.groups.amount && match[0].includes(",") && inside.some(one => one.from === from);
    }
  }
  // With our marks in their places, so that a name is known by the room behind it, whatever the room is called.
  const over = (whole: string) => { let out = whole; for (const { from, to } of found) out = out.slice(0, from) + PLACE.repeat(to - from) + out.slice(to); return out; }, seen = over(text);
  people = over(people).replace(PAYER, blank).replace(ASKED, blank).replace(BEFORE_TIME, blank);
  const named: number[] = [];
  let out = "", at = 0;
  // One sign for each hidden part, however long it was.
  const rest = (to: number) => { for (const from = at; at < to; at++) if (people[at] !== GONE) out += text[at]; else if (at === from || people[at - 1] !== GONE) out += GONE; };
  for (const one of found.sort((a, b) => a.from - b.from)) {
    rest(one.from);
    if (!named.includes(one.index)) named.push(one.index);
    out += `${PLACE}${GONE.repeat(named.indexOf(one.index) + 1)}${END}`;
    at = one.to;
  }
  rest(text.length);
  const yearly = roomYear(text, found.filter(one => one.index >= homes));
  return { text: out, named, yearly, times: times(seen), elsewhere: cut || STRANGER.test(seen) || found.some(one => one.index >= homes) && placeOfOthers(seen) || UNKNOWN_PLACE.test(seen) || seen.search(ON_ROAD) >= 0 };
}

/**
 * The only words of a person that may leave our server for the assistant's reader. Names, addresses and accounts are taken out, every longer
 * number is replaced by its place, and a sentence that could be leave to enter is kept back. What these rules don't know isn't sent.
 * `names` are places the caller knows: each one becomes a mark, [P1], before any other rule could take it for a number or an address. The first
 * `homes` of them are whole homes, the others rooms.
 */
export function clean(text: string, names?: readonly RegExp[], homes = 0): Cleaned {
  const all = oneBlank(plain(text).replace(/[\ufe0f\u20e3]/g, "").replace(/[<>[\]{}#【】〔〕「」『』\ue000-\uf8ff]/g, " "));
  if ([...all].length > 2 * AI_TEXT_MAX || FOREIGN.test(all)) return { status: "refused" };
  // Another writing of the dash, 「24–8」.
  const { text: open, held } = withoutEntry(names ? apart(all.replace(/[\u2010-\u2015\u2212]/g, "-"), names) : all);
  const { text: marked, named, elsewhere, yearly, times: asked } = names ? withMarks(open, names, homes) : { text: open, named: [], elsewhere: false, yearly: false, times: [0, 0, 0] };
  let words = marked;
  words = words.replace(IDS, GONE)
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
  // 「21-5」 alone may be a room we don't know. Beside one of ours it is May 2021.
  let undated = yearly || SHORT_YEAR.test(marked) || named.length > 0 && /(?<![0-9/.-])2[0-9]-[1-9](?![0-9/.-])/.test(marked);
  let unsure = false;
  words = words.replace(NUMBER, (whole, ...rest) => {
    const kind = rest.at(-1) as Partial<Record<Kind, string>>;
    if (STAYS.some(one => kind[one])) return whole;
    if (kind.year && names) return whole;
    if (kind.born) { undated = true; return GONE; }
    const plainly = kind.year ? true : kind.code ? /^[0-9]+$/.test(whole) : kind.han || kind.spread ? true
      // 「1 2 3 4 5」 is five digits typed apart. Longer groups are an account.
      : (kind.groups || kind.account) && whole.split(/[^0-9]+/).every(group => group.length === 1);
    const digits = plainly ? [...whole].map(sign => sign in DIGIT ? String(DIGIT[sign]) : /[0-9]/.test(sign) ? sign : "").join("") : null;
    numbers.push({ digits, value: kind.amount ? amountOf(whole) : (kind.code || kind.year) && digits ? Number(digits) : null });
    const at = rest.find(one => typeof one === "number") as number;
    const value = kind.amount ? amountOf(whole) ?? -1 : null, before = words.slice(0, at), after = words.slice(at + whole.length);
    undated ||= hiddenYear(whole, digits, value, named.length > 0, before, after); unsure ||= maybeWhen(whole, digits, value, before, after);
    tells.push(kind.amount ? "amount" : digits ? `${digits.length} digits` : "code");
    return `${OPEN}${"x".repeat(numbers.length)}${CLOSE}`;
  });
  unsure ||= fewer(times(words), asked) || fewer(times(open), times(all)) || GLUED.test(open);
  // Dates and times are known by now; whatever else still looks like a long number isn't ours to send.
  if (LEFT.test(words.replace(NUMBER, "|"))) return { status: "refused" };
  words = words.replace(/[^\S\n]+/g, " ").trim();
  if (!/[\p{L}0-9\ue001\ue003]/u.test(words.replaceAll(HIDDEN, ""))) return { status: held ? "held" : "empty" };
  words = words.replace(/\ue003(\ue000+)\ue004/g, (_, count: string) => `[P${count.length}]`);
  words = words.replace(/\ue001(x+)\ue002/g, (_, count: string) => `[#${count.length} ${tells[count.length - 1]}]`).replaceAll(GONE, HIDDEN);
  return [...words].length > AI_TEXT_MAX ? { status: "refused" } : { status: "ok", words, numbers, held, ...names && { named, elsewhere, undated, unsure } };
}
/** Our marks in cleaned words. */
export const MARK = /\[#\d+ (?:amount|code|\d+ digits)\]/g;

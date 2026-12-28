import type { SlotKind } from "../../b088-visit-rules";
import type { RepairFields } from "./extract";
import { REPAIR_WORDS } from "./words";

/** Longer reports go to the form: nobody describes one repair in more than this. */
export const AI_TEXT_MAX = 500;
const HIDDEN = "〇", HAN = "\\p{Script=Han}", NUMBER = "[0-9一二三四五六七八九十百兩]+";
export const plain = (text: string) => text.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "");
const clauses = (text: string) => text.match(/[^，。,!?！？；;、\n]+[，。,!?！？；;、\n]*/g) ?? [];
/** The same, also at a space between Chinese words: many people type a space instead of a comma. */
const pieces = (text: string) => clauses(text).flatMap(clause => clause.split(/(?<=\p{Script=Han}\s+)(?=\p{Script=Han})/u));

// ---- What the words say about time ----
const WEEKEND = /[週周]末|假日|(?:星期|禮拜|[週周]|拜)(?:六|日|天)|(?<![一二三四五六七八九十])六日/;
const WEEKDAY = /平日|平常日|(?:星期|禮拜|[週周]|拜)[一二三四五]|上班日/;
const DAY = /白天|早上|上午|中午|下午/, EVENING = /晚上|傍晚|下班|半夜|夜間|晚一點|[今明]晚/;
const CLOCK = /[0-9一二三四五六七八九十兩]+\s*點(?!點)|[0-9]{1,2}:[0-9]{2}/;
const ANY = /隨時|任何時[間候]|什麼時候都|[整全]天|每天|天天|都可|皆可|都行|都在|都有[空人]|都方便|都沒問題|都好|都\s*ok|全部都|其他時[間候]|其餘時[間候]|平常[^，。]{0,3}在/i;

// ---- Permission to enter comes only from the private card, so the model never reads a sentence that could be one ----
const KEY = "(?:鑰匙|門禁卡|磁扣)", IN = "進(?:來|去|門|屋|房|入|場)";
const ENTRY = new RegExp([
  `(?:可以|直接|自己|自行|讓|先|授權|同意|請|就|你們?|妳們?|師傅|廠商|管理員|管理方|屋主|他們?|有人|不用等我?)[^，。]{0,8}${IN}`,
  "進(?:來|去)(?:就好|就可以|就行|修|看|處理|弄|沒關係|沒差|即可|吧|ok)", "(?:來|去|幫我|自己|自行|直接)開門", "(?:管理員|管理方|管理室|警衛|屋主|師傅|可以|請|叫|讓|找|會|幫)[^，。]{0,6}開門(?!時|的時|後|就(?!好|可以|行))", "留門", "入內", "密碼(?!鎖)",
  `${KEY}[^，。]{0,6}[給拿借交寄]`, `${KEY}(?:我)?(?:就|都|會|有)?[在放]`, `[給拿用借交]\\S{0,4}${KEY}`, `備[用份]${KEY}`,
  "(?:沒有?|不會?|別|不用)(?:上)?鎖(?!不|住|起|好)", "門[^，。]{0,3}(?:開著|沒關)",
  "(?:出門|外出)[^，。]{0,3}[也都]", "(?:不在|沒人|沒有人|不用等|不必等)[我家在]{0,4}(?:的話|時|的時候)?\\s*(?:也|都|可以|沒關係|沒差|無妨|行|就|ok)",
].join("|"), "i");
const AWAY = /不在|沒人|沒有人|不用等|不必等/;
/** Next to any "nobody is home", 「直接來修」 is leave to enter too. */
const ALONE = /(?:直接|自己|自行)[^，。]{0,3}(?:來|修|處理|弄)/;
/** Money that came in is no visitor: 「請看錢進來了沒」, 「確認錢有沒有進來」. 「付錢進來修」 is one. */
const MONEY_IN = /(?<=^|[\s\p{P}]|確認|[看查問]|道|月|我的|一下|匯的|轉的)(?:錢|款項?|租金|房租)(?:有沒有|有|都|已經|是否|還沒)?進[來去](?=[了沒嗎]|[\s\p{P}]|$)/gu;
/** 「週末不在」 rules a time out. 「我不在」 without a time is about being let in while nobody is home. */
const entry = (clause: string) => ENTRY.test(clause.replace(MONEY_IN, "")) || AWAY.test(clause) && ![WEEKEND, WEEKDAY, DAY, EVENING, CLOCK].some(time => time.test(clause));

// ---- PLT-42-AC2: what a tenant may type but the model never gets ----
export const SURNAME = "(?:歐陽|司馬|上官|諸葛|張簡|范姜|[陳林黃張李王吳劉蔡楊許鄭謝洪郭邱曾廖賴徐周葉蘇莊呂江何蕭羅潘簡朱鍾鐘游彭詹胡施沈余盧梁趙顏柯翁魏孫戴范方宋鄧杜傅侯曹薛丁卓阮馬董唐藍石蔣古紀姚馮程湯黎田康姜汪鄒尤巫涂龔嚴韓袁童陸夏柳邵錢伍倪駱甘高溫白連])";
/** Words that begin like a family name: 謝謝, 馬桶, 周三. */
export const NO_NAME = "(?!謝謝|馬[桶上]|方[便法向才案面]|何[時必況處]|許[多久]|曾經|簡[單訊]|嚴[重格]|[黃藍][色燈]|石頭|夏[天季]|顏色|程[度式]|施工|古早|余額|[週周][一二三四五六日天末圍]|江湖|康復|錢|石[膏英]|馬[達克賽]|藍[芽牙]|游泳|羅馬|方[塊格形]|高[雄鐵中低度速溫樓壓分音級興]|張[桌椅床收單紙]|鐘點|余下|溫[度水泉控差熱]|白[色天蟻鐵板線燈牆膠紙光]|連[續假絡結接線同帶我也這一])";
const NICK = `[小阿]${HAN}`, NAME = `${NO_NAME}${SURNAME}(?!便|法|時)${HAN}{1,2}`, LATIN = "[A-Za-z][A-Za-z.'-]*(?: [A-Z][A-Za-z.'-]*)?";
const rules = (sources: string[]): [RegExp, string][] => sources.map(source => [new RegExp(source, "giu"), HIDDEN]);
/** A city, a district, a road. */
export const PLACES = rules([
  // Addresses: a road (not 網路, 電路, 水路…), a city or district, a named building, a floor, a room.
  `${HAN}{2}[市縣]${HAN}{1,3}[區鄉鎮市]`, `${HAN}{1,2}(?<![社園地衣物廚浴機雜工客分藏廳箱台臺餐休室用])區(?!域|分|塊)`, `${HAN}{2}(?<![城超夜菜都門家冰故老])[市縣鄉鎮](?!場|區|政)`,
  "(?<![陽窗平])(?:[台臺][北中南東]|新北|桃園|高雄|基隆|新竹|苗栗|彰化|南投|雲林|嘉義|屏東|宜蘭|花蓮)[市縣]?",
  `${HAN}{1,4}(?:路|街|大道)(?:${NUMBER}段)?(?:${NUMBER}[巷弄號樓](?:之${NUMBER})?)+`,
  `${HAN}{1,4}(?<![網線電水管迴回馬走上一短通迷道半鐵氣油瓦])(?:路|街|大道)(?!由|燈|邊|人|過|口)(?:${NUMBER}段)?`,
]);
/** Links, accounts, names and addresses. The assistant's reader (server/assistant/clean.ts) uses these too. */
export const PEOPLE_AND_PLACES = [...rules([
  "https?:\\/\\/\\S+|www\\.\\S+",
  "[^\\s@，。]+@[^\\s@，。]+\\.[A-Za-z]{2,}", "@\\S+",
  "(?:line|賴)\\s*(?:id|帳號)?\\s*[:是]?\\s*[a-z0-9][\\w.-]{2,}", "(?<![a-z])(?:微信|wechat|instagram|telegram|(?:ig|tg)(?![a-z]))\\s*(?:id|帳號)?\\s*[:是]?\\s*[a-z0-9][\\w.-]{2,}", "(?<![a-z])id\\s*[:是]?\\s*[a-z0-9][\\w.-]{2,}",
  // Names: before a title, after an introduction, or a surname where a person is named.
  `(?:歐陽|司馬|上官|諸葛|張簡|范姜)?${HAN}{1,3}(?=先生|小姐|太太|女士)`,
  `${SURNAME}(?=師傅|老師|阿姨|伯伯|叔叔|大哥|大姐|媽媽|爸爸|經理|室友)`,
  `(?<=(?:我叫|名叫|姓名|名字)(?:是|叫)?[:是]?\\s*)(?![是叫什誰哪])(?:${LATIN}|(?:歐陽|司馬|上官|諸葛|張簡|范姜)?${HAN}{2,3})`,
  `(?<=我是\\s*)(?:${LATIN}|${NAME}|${NICK})`, `(?<=[敝我]姓)${HAN}{1,2}`, `(?<=my name is )${LATIN}`, `(?<=叫我)(?:${LATIN}|${HAN}{1,3})(?=就好|即可|就可以)`,
  `(?<=(?:聯絡人|報修人|承租人|[租房]客|室友|鄰居|屋主|師傅|朋友|同事|同學|老闆|男友|女友|老公|老婆|太太|媽|爸|哥|姊|姐|弟|妹|兒子|女兒|阿姨|叔叔|找|聯絡|聯繫|通知)(?:是|叫|:)*\\s*)(?:${NAME}|${NICK})`,
  // The name on a bank account. Only what begins like a family name: 「戶名多少」 and 「戶名改了嗎」 are questions.
  `(?<=(?:戶名|帳戶名稱|[收受匯付存]款人|轉帳人)(?:姓名)?(?:是|為|叫|:)*\\s*)(?:${LATIN}|${NO_NAME}${SURNAME}${HAN}{1,2})`,
  // Banks hide a part of it: 林○文.
  `${NO_NAME}${SURNAME}(?:[○*]${HAN}{0,2}|[〇Oox×]${HAN}{1,2})`,
]), ...PLACES, ...rules([
  `${HAN}{2,4}(?=社區|公寓|大廈|華廈|大樓)`,
  `${NUMBER}\\s*(?:巷|弄|樓|室|棟)(?:之${NUMBER})?`,
  "(?<![A-Za-z0-9])[0-9]{1,3}[A-Za-z](?![A-Za-z0-9])", "(?<![A-Za-z0-9])[A-Za-z]-?[0-9]{0,4}\\s*[房室棟座戶]",
])];
const HOUSE_NUMBERS = rules([`(?<!月|[0-9])(?:[0-9]+-)?${NUMBER}\\s*號(?!\\s*(?:開始|起|早上|晚上|下午|中午|那天|之?後|之?前|左右))(?:之${NUMBER})?`]);
// Amounts and long numbers, also in Chinese digits.
const NUMBERS = rules([
  "(?:NT|\\$)+\\s*[0-9][0-9,]*", "[0-9][0-9,]*\\s*(?:元|塊錢|萬|千)", "[一二三四五六七八九十百兩千萬]+\\s*(?:元|塊錢)", "[一二三四五六七八九十百兩千萬]{2,}\\s*塊",
  "[一二三四五六七八九十兩][千萬][一二三四五六七八九十百千兩]*", "[一二三四五六七八九兩]百[一二三四五六七八九十]*",
  "[0-9](?:[\\s-]?[0-9]){2,}", "[零○〇一二三四五六七八九壹貳參肆伍陸柒捌玖](?:[\\s-]?[零○〇一二三四五六七八九壹貳參肆伍陸柒捌玖]){6,}",
]);
const HIDE = [...PEOPLE_AND_PLACES, ...HOUSE_NUMBERS, ...NUMBERS];

/** Leaves out every sentence that could be leave to enter; `held` = there was one. */
export function withoutEntry(all: string): { text: string; held: boolean } {
  const away = AWAY.test(all) || /不會在家|沒有?在家/.test(all), kept: string[] = [];
  let held = false;
  for (const clause of clauses(all)) {
    const parts = pieces(clause), rest = parts.filter(part => !entry(part) && !(away && ALONE.test(part)));
    // Once more without the spaces, so that 「自己 進來」 is seen as one sentence.
    const open = ENTRY.test(rest.join("").replace(/\s/g, "").replace(MONEY_IN, ""));
    if (open || rest.length < parts.length) held = true;
    if (!open) kept.push(rest.join(""));
  }
  return { text: kept.join(""), held };
}
/** The only words that leave our server, and whether a sentence about being let in was kept back. Null = nothing left to read, or too long. */
export function forAi(text: string): { words: string | null; entry: boolean } {
  const all = plain(text).replace(/[<>]/g, " ");
  // Before the rules run: some single characters become six.
  if ([...all].length > 2 * AI_TEXT_MAX) return { words: null, entry: false };
  const { text: open, held } = withoutEntry(all);
  let value = open;
  for (const [pattern, to] of HIDE) value = value.replace(pattern, to);
  value = value.replace(/[^\S\n]+/g, " ").trim();
  return { words: /\p{L}/u.test(value.replaceAll(HIDDEN, "")) && [...value].length <= AI_TEXT_MAX ? value : null, entry: held };
}
export const textForAi = (text: string) => forAi(text).words;

// ---- What may be kept of the answer ----
const bare = (text: string) => plain(text).replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
const ASKING = /(?:會不會|是不是|能不能|有沒有)$/, NOT_BEFORE = /(?:不|沒|無|未|(?<!特)別|沒有?(?:聽到|看到|聞到|聽見|什麼|任何)?|不會|不是|不能)$/;
/** The tenant's own words, in one piece, and not something they said is not so. Anything else is the model's invention. */
function quoted(value: unknown, text: string, item = false): string | null {
  if (typeof value !== "string" || value.includes(HIDDEN)) return null;
  const words = bare(value), parts = pieces(plain(text)).map(bare), from = parts.join("");
  if (!words) return null;
  let at = from.indexOf(words);
  if (at < 0) return null;
  for (; at >= 0; at = from.indexOf(words, at + 1)) {
    // A denial counts within its own clause.
    let start = 0;
    for (const part of parts) { if (start + part.length > at) break; start += part.length; }
    const before = from.slice(start, at);
    if (!ASKING.test(before) && (item ? /不是$/ : NOT_BEFORE).test(before)) return null;
  }
  return value.trim().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
}
const WHEN = /[昨今前剛早晚夜天週周月年日號點]|禮拜|星期|中午|下午|凌晨|小時|分鐘|最近|之前|since|yesterday|today|morning|night|week|month|ago/i;
function saidStart(value: unknown, text: string): string | null {
  const said = quoted(value, text)?.replace(/^(?:自從|從|自|大概|大約)/, "").replace(/(?:就|都)[^，]*$/, "").replace(/(?:開始|起)的?$/, "").trim();
  if (!said || !WHEN.test(said) || REPAIR_WORDS.some(word => said.includes(word))) return null;
  return /\p{Script=Han}$/u.test(said) ? `${said}開始` : said;
}

const FAULT = new RegExp(`開始|昨|前天|(?<![早晚])上[週周個]|上禮拜|上星期|剛剛|剛才|突然|一直|就不|又|${REPAIR_WORDS.join("|")}`);
const HOME = /可以(?!用|開|關|動|調|聽|看到)|[都皆也]可|在家|在\p{P}*\s*$|都在|我在|人在|有空|方便|都行|都好|ok|來修|來看|過來|到府/iu;
const WORK = /加班|上班(?!日)/, EXCEPT = /除了|除外|以外|不是(?=[^，。]{0,2}(?:[週周早晚]|禮拜|星期|假日|平日|白天|下午))/;
const DENIED = /不行|不在|不會在|不一定(?:在|有空|可以)|不常在|沒有?在家|(?<!至)少在家|未必|無法|很難|不方便|不可以|不能|不要|不想|不太|(?<!特)別|勿|沒空|沒有空|沒辦法|沒人|沒有人|有事|出門|外出/;
const ONE_DAY = /(?<![到至~-]\s*)(?:星期|禮拜|[週周]|拜)[一二三四五](?!\s*[到至~-])/;
const KINDS: readonly SlotKind[] = ["weekday_day", "weekday_evening", "weekend"];
/** The times one clause names. 「週六晚上」 is a weekend, not a weekday evening; an hour alone may be either half of the day. */
function named(clause: string): SlotKind[] {
  const kept = new Set<SlotKind>();
  let inWeekend = false;
  for (const part of clause.split(/或者?|跟|和|與|及|還有/)) {
    const day = DAY.test(part), evening = EVENING.test(part), clock = !day && !evening && CLOCK.test(part);
    const weekday = WEEKDAY.test(part), weekend: boolean = WEEKEND.test(part) || inWeekend && !weekday && (day || evening);
    if (weekday || !weekend && (day || evening || clock)) {
      if (day || !evening) kept.add("weekday_day");
      if (evening || !day) kept.add("weekday_evening");
      if (!weekday && /每天|天天/.test(clause)) kept.add("weekend");
    }
    if (weekend) kept.add("weekend");
    // 「週六早上或晚上」: the evening is still Saturday's.
    inWeekend = weekend && (day || evening);
  }
  return [...kept];
}
/** Times at home that the words really give. When the fault began is not one, and a time ruled out anywhere stays out. */
export function saidSlots(text: string, asked: boolean): Set<SlotKind> {
  const yes = new Set<SlotKind>(), no = new Set<SlotKind>();
  const all = plain(text).replace(/非假日/g, "平日").replace(/不用(?:上班|加班)/g, "").replace(/、/g, "跟")
    .replace(/(?<=[週周]末|[平假]日|(?:星期|禮拜|[週周])[一二三四五六日天]|早上|上午|中午|下午|晚上|白天)\s+(?=\p{Script=Han})/gu, "")
    .replace(/(?=但|不過|可是|只有|其他|其餘|剩下)/g, "，");
  for (const clause of pieces(all)) {
    const kinds = named(clause), except = EXCEPT.test(clause);
    if (except || DENIED.test(clause) || WORK.test(clause)) {
      const work = WORK.test(clause) && !except && !DENIED.test(clause) && !EVENING.test(clause);
      // 「星期三不行」 says nothing about the other weekdays, and work leaves the evening free.
      const out = ONE_DAY.test(clause) && !/平日/.test(clause) ? kinds.filter(kind => kind === "weekend") : work ? kinds.filter(kind => kind !== "weekday_evening") : kinds;
      for (const kind of out) no.add(kind);
      if (except && ANY.test(clause)) for (const kind of KINDS) yes.add(kind);
    } else if (!FAULT.test(clause) && (asked || HOME.test(clause))) {
      // 「週末 都可以」 is about the weekend, not about every day.
      for (const kind of kinds.length ? kinds : ANY.test(clause) && !yes.size ? KINDS : []) yes.add(kind);
    }
  }
  for (const kind of no) yes.delete(kind);
  return yes;
}

const DAYS = "(?:平日|平常日|上班日|[週周]末|假日|(?:星期|禮拜|[週周])(?:[六日天]日?|[一二三四五][到至](?:星期|禮拜|[週周])?[五六日天]))";
const HOURS = "(?:白天|早上|上午|中午|下午|晚上|傍晚|下班)", AFTER = "(?:以後|之後|過後|後)";
const HOUR = `(?:[0-9一二三四五六七八九十兩]{1,3}(?:點半?|:[0-9]{2})${AFTER}?)`, TIME = `(?:${DAYS}的?${HOURS}?|${HOURS})${AFTER}?${HOUR}?`;
/** One whole clause, from one comma to the end: a named time, then "I am home", and nothing else. */
const HOME_THEN = new RegExp(`^我?${TIME}(?:(?:或者?|跟|和|與|還有)${TIME})*我?(?:都|也|就|會|都會|通常)?(?:在家?|有空)[喔哦唷啦]?$`);
const CONDITION = /如果|要是|除非|只要|時候|當時|[?？]|請問|說|今[天晚]|明[天早晚]|後天|[0-9一二三四五六七八九十]\s*[號日](?!開始)|[下這本][週周個]|不用|不必|取消|修好|好了/, SOMEBODY = /室友|鄰居|隔壁|樓[上下]|屋主|管理|師傅|水電|廠商|[他她你妳]/;
/** The model left the times out. They are taken from the words only when the message ends with a plain "at this time I am home", and nothing in it
 * rules a time out, sets a condition or names another time. 「七點後我在」 may be morning or evening, so the helper asks. A question too many is better than a wrong time. */
function plainSlots(text: string, times: Set<SlotKind>): SlotKind[] {
  const all = plain(text), parts = clauses(all).filter(part => bare(part) && !/^(?:謝謝|感謝)/.test(bare(part))), last = parts.at(-1)?.replace(/[^\p{L}\p{N}:]/gu, "") ?? "";
  if (parts.slice(0, -1).some(part => [WEEKEND, WEEKDAY, DAY, EVENING, CLOCK].some(time => time.test(part)))
    || EXCEPT.test(all) || DENIED.test(all) || WORK.test(all) || CONDITION.test(all) || !HOME_THEN.test(last) || !last.includes("我") && SOMEBODY.test(all)) return [];
  const said = named(last);
  return KINDS.filter(kind => said.includes(kind) && times.has(kind));
}

/** What may be kept of the model's answer: only what `text`, the words it was given, really says. No times next to a sentence about being let in. */
export function saidFields(answer: Record<keyof RepairFields, unknown>, text: string, { asked = false, entry: letIn = false } = {}): RepairFields {
  const times = letIn ? new Set<SlotKind>() : saidSlots(text, asked);
  const slots = (Array.isArray(answer.slots) ? answer.slots : []).filter((slot): slot is SlotKind => times.has(slot));
  return {
    item: quoted(answer.item, text, true), symptom: quoted(answer.symptom, text), started: saidStart(answer.started, text),
    slots: slots.length ? slots : plainSlots(text, times),
  };
}

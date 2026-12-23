/**
 * PLT-65-AC1 as Ron amended it on 2026-12-23: what counts as clear danger, by fixed words and without a model. The sentences in
 * danger.test.ts are the approved list; a new word comes in only after a real message was missed or raised a false alarm.
 * Danger taken for an ordinary repair is the worse mistake, so whatever is unclear counts as danger.
 */
/** What the manager's item shows. The table's CHECK takes these and nothing else. */
export const DANGER_WORDS = ["瓦斯", "一氧化碳", "爆炸", "受傷", "觸電", "昏倒", "沒有呼吸", "漏電", "起火", "失火", "著火", "冒煙", "燒焦", "淹水", "漏水", "中毒", "受困", "掉落"] as const;
export type DangerWord = (typeof DANGER_WORDS)[number];
export type Danger = { word: DangerWord };

/** 瓦斯 in everyday talk: the stove, the bill, the meter, the supplier, a new bottle. Every 瓦斯 in the message has to be one of these. */
const GAS_TALK = /(?:沒有?|叫|換)瓦斯(?!味)|瓦斯(?:[爐費表錶桶]|抄表|度數|公司|用完)/g;
const GAS_SIGN = /味|臭|漏|暈|不舒服|想吐|聲|關不|在轉|一直轉|警報|怪/;
const gas = (text: string) => text.includes("瓦斯") && (text.replace(GAS_TALK, "").includes("瓦斯") || GAS_SIGN.test(text));
/** 「沒有人受傷」 and 「沒受傷」, but not 「有沒有人受傷」. */
const hurt = (text: string) => text.replace(/(?<!有)沒(?:有人|有|人)?受傷/g, "").includes("受傷");
const flood = (text: string) => text.replace(/沒有?淹水/g, "").includes("淹水");
const WATER = /漏水|滲水|滴水|進水|噴水/, MUCH = /噴|大量|止不住|一直流/;
/** 開關 alone does not count: a tap has one too. */
const ELECTRIC = /插座|插頭|電線|電箱|電表|電錶|電器|延長線|(?:電燈|電源|牆上的)開關|燈|跳電/;
const water = (text: string) => { const said = text.replace(/沒有?漏水/g, ""); return WATER.test(said) && (MUCH.test(said) || ELECTRIC.test(said)); };

/** The first rule that fits names the item. */
const RULES: readonly (readonly [DangerWord, RegExp | ((text: string) => boolean)])[] = [
  ["瓦斯", gas], ["一氧化碳", /一氧化碳/], ["爆炸", /爆炸/],
  ["觸電", /觸電|電到/], ["受傷", hurt], ["受傷", /流.{0,3}血|燙傷/], ["昏倒", /昏倒|叫不醒/], ["沒有呼吸", /沒有?呼吸|喘不過氣/], ["中毒", /(?<!電腦|手機)中毒/],
  ["漏電", /漏電|走火|短路|火花|摸.{0,8}麻(?!煩)/],
  ["起火", /起火|燒起來|火災/], ["失火", /失火/], ["著火", /著火/], ["冒煙", /冒煙|好多煙/],
  ["燒焦", /燒焦|焦味|(?:插座|插頭|電線|延長線).{0,3}(?:燙|[發變燒]黑)/],
  ["受困", /(?:困在|被關在).{0,4}(?:電梯|房間|廁所|浴室|陽台|頂樓|裡面)|反鎖在(?!外|門外)/],
  ["掉落", /(?:天花板|磁磚|窗戶|吊燈|吊扇|冷氣)[^水]{0,3}(?:掉下|快掉|要掉)/],
  ["淹水", flood], ["淹水", /水淹|都是水/], ["漏水", /水管爆|水噴出|水一直噴|(?<!熱)水關不掉/], ["漏水", water],
];

/** Spaces and invisible characters inside a word do not hide it. */
export function findDanger(text: string): Danger | null {
  const plain = text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
  const rule = RULES.find(([, fits]) => fits instanceof RegExp ? fits.test(plain) : fits(plain));
  return rule ? { word: rule[0] } : null;
}

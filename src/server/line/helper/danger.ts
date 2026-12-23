/**
 * PLT-65-AC1 as Ron amended it on 2026-12-23: what counts as clear danger, by fixed words and without a model. The sentences in
 * danger.test.ts are the approved list; a new word comes in only after a real message was missed or raised a false alarm.
 * Danger taken for an ordinary repair is the worse mistake, so whatever is unclear counts as danger.
 */
/** What the manager's item shows. The table's CHECK takes these and nothing else. */
export const DANGER_WORDS = ["瓦斯", "一氧化碳", "爆炸", "受傷", "觸電", "昏倒", "沒有呼吸", "漏電", "起火", "失火", "著火", "冒煙", "燒焦", "淹水", "漏水", "中毒", "受困", "掉落危險"] as const;
export type DangerWord = (typeof DANGER_WORDS)[number];
export type Danger = { word: DangerWord };

/**
 * 瓦斯, 受傷 and 漏水 are danger unless the message is plainly ordinary. The words below only narrow those exceptions: none of them raises an alarm by itself.
 * 瓦斯 in everyday talk: the stove, the bill, the meter, the supplier, a new bottle. Every 瓦斯 in the message has to be one of these.
 */
const GAS_TALK = /(?:(?<!有)沒有?|叫|換)瓦斯(?!味)|瓦斯(?:[爐費表錶桶]|抄表|度數|公司|用完)/g;
const GAS_SIGN = new RegExp(["味|臭|嗆|刺鼻|漏|洩|嘶|噴|冒|爆|砰|竄|燙|燒(?!不)|聲|警報|怪|疏散|危險", "暈|昏|頭很?痛|想睡|不舒服|想吐", "關不|熄不|有氣|有火|裂|炸|沒關(?!係)|忘(?:了|記)關",
  "在轉|(?:一直|很快|都在|自己)[在]?[轉跑走]|[轉跑走]得?(?:很|好|超)快", "管.{0,4}[破斷裂鬆洞]|桶.{0,3}[倒凹]"].join("|"));
const gas = (text: string) => text.includes("瓦斯") && (text.replace(GAS_TALK, "").includes("瓦斯") || GAS_SIGN.test(text));
/** 「沒有人受傷」 and 「沒受傷」, but not 「有沒有人受傷」 or 「沒有人受傷嗎」. */
const hurt = (text: string) => text.includes("受傷") && (text.replace(/(?<![有是])沒(?:有人|有|人)?受傷(?!嗎)/g, "").includes("受傷") || /骨折|撞到頭/.test(text));
const flood = (text: string) => text.replace(/(?<!有)沒有?淹水|會?不會淹水|會淹水嗎|淹水保?險/g, "").includes("淹水");
const WATER = /漏水|滲水|滴水|進水|噴水/, MUCH = /噴|大量|止不|停不|不停|一直流|越來越|嚴重|很大|誇張|狂|灌|瀑布|好多水|很多水|整[間個]|管.{0,2}[斷破裂]|塌|掉下來|快掉|砸|跳閘|會麻/;
/** Anything with 電 (a panel, a cut, an appliance), but not 電話, 電費, 電子, 電影 or a 水電 fitter. A 開關 counts unless the message names a tap, which has one too. */
const ELECTRIC = /(?<!水)電(?![話費子影])|插座|插頭|延長線|(?:牆上的|總)開關|燈/, TAP = /水龍頭|蓮蓬頭|馬桶|水槽/;
const water = (text: string) => { const said = text.replace(/(?<!有)沒有?漏水/g, ""); return WATER.test(said) && (MUCH.test(said) || ELECTRIC.test(said) || said.includes("開關") && !TAP.test(said)); };

/** The first rule that fits names the item. */
const RULES: readonly (readonly [DangerWord, RegExp | ((text: string) => boolean)])[] = [
  ["瓦斯", gas], ["一氧化碳", /一氧化碳/], ["爆炸", /爆炸/],
  ["觸電", /觸電|(?<![停充斷來沒家筆繳送回])電到(?!期)/], ["受傷", hurt], ["受傷", /流.{0,3}血|燙傷/], ["昏倒", /昏倒|叫不醒/], ["沒有呼吸", /沒有?呼吸|喘不過氣/], ["中毒", /(?<!電腦|手機|筆電|系統)中毒(?!太深)/],
  ["漏電", /漏電|走火|(?<!腦袋?)短路|火花|摸.{0,8}麻(?![煩將辣])/],
  ["起火", /起火|燒起來|火災(?!保?險|演|警報器(?:測試|沒電))/], ["失火", /失火/], ["著火", /著火/], ["冒煙", /冒煙|好多煙(?!蒂)/],
  ["燒焦", /燒焦|焦味|(?:插座|插頭|電線|延長線).{0,3}(?:燙|[發變燒]黑)/],
  ["受困", /(?:困在|被關在).{0,4}(?:電梯|房間|廁所|浴室|陽台|頂樓|裡面)|反鎖在(?!外|門外)/],
  ["掉落危險", /(?:天花板|磁磚|窗戶|吊燈|吊扇|冷氣)(?!.{0,2}(?:遙控|濾網))[^水]{0,3}(?:掉下|[快要]掉(?![漆水]))/],
  ["淹水", flood], ["淹水", /水淹|都是水(?![垢漬管泥])/], ["漏水", /水管爆|水噴出|水一直噴|(?<!熱)水關不掉/], ["漏水", water],
];

/** Spaces and invisible characters inside a word do not hide it. */
export function findDanger(text: string): Danger | null {
  const plain = text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
  const rule = RULES.find(([, fits]) => fits instanceof RegExp ? fits.test(plain) : fits(plain));
  return rule ? { word: rule[0] } : null;
}

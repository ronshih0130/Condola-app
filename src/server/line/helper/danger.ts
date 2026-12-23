import { startsRepair } from "./words";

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
const GAS_TALK = /(?:(?<!有)沒有?|叫|送|換)瓦斯(?!味)|瓦斯(?:[爐費表錶桶]|抄表|度數|公司|行|快?用完)/g;
const GAS_SIGN = new RegExp(["(?<![冷暖天生客口脾])氣(?![候溫])|呼吸|撤|(?:叫|請|要|趕快|馬上).{0,4}離開|接頭|軟管|管子|味|臭|嗆|刺鼻|漏|洩|嘶|噴|(?<!感)冒|爆|砰|竄|燙|燒(?!不)|(?<![說講]一?)聲|警報|怪|疏散|危險|停用|住人|立刻|總開關|自己會", "暈|昏|頭很?痛|想睡|不舒服|想吐|[腳手頭]麻", "關不|熄不|有氣|有火|裂|炸|火.{0,3}(?:開著|還在)|一直(?:開|出|動|增加)|[衝嗤倒撞摔]|封閉|往外|沒辦法關|鎖緊|沒關(?!係)|忘(?:了|記)關",
  "在轉|(?:一直|很快|都在|自己)[在]?[轉跑走]|[轉跑走]得?(?:很|好|超)快", "管.{0,4}[破斷裂鬆洞]|桶.{0,3}[倒凹]"].join("|"));
/** The stove, the meter and the bottle are ordinary only with an ordinary word beside them: 「瓦斯爐忘關了」 has none. */
const GAS_THING: readonly (readonly [RegExp, RegExp])[] = [
  [/瓦斯爐/, /(?:^|:)瓦斯爐$|[點打開]不|不能用|沒反應|壞|報修|故障|修|不會?動|旋鈕|電池|清|髒|舊|新|換|買|型號|怎麼用|怎麼開|火很?小/],
  [/瓦斯[表錶]/, /(?:^|:)瓦斯[表錶]$|哪|號碼|抄|度數|幾度|多少|看不|換|壞|照片|拍/],
  [/瓦斯桶/, /(?:^|:)瓦斯桶$|叫|送|換|用完|沒了|空|多少|買/],
];
/** Every other part of a message about gas has to be calm as well: a time, being home, a call, a visit, thanks, another repair. 「…，火一直開著」 is not. */
const CALM = /瓦斯|報修|送出|來之前|電池|換過|修過|[點打開]不|家|在|[週周]|禮拜|星期|平日|假日|[早晚]上|白天|[上下]午|下班|今天|明天|後天|昨天|\d點|[一二兩三四五六七八九十]點|時間|時候|謝|麻煩|可以|方便|請|幫|急|電話|聯絡|打給我|來看|過來|開門|門鈴|管理|師傅|多少|怎麼|[嗎呢?]|壞|不亮|不冷|漏水|沒關係|^.{0,3}$/;
const calm = (text: string) => text.split(/[,.、。!;:~\n]/).every(part => !part || CALM.test(part));
const gas = (text: string) => text.includes("瓦斯") && (text.replace(GAS_TALK, "").includes("瓦斯") || GAS_SIGN.test(text) || !calm(text)
  || GAS_THING.some(([thing, ordinary]) => thing.test(text) && !ordinary.test(text)));
/** 「沒有人受傷，但…」 is ordinary only when a repair follows. */
const contrast = (text: string) => { const after = text.split(/受傷.{0,2}?(?:但|可是|不過|只是)/)[1]; return after !== undefined && !startsRepair(after); };
/** 「沒有人受傷」 and 「沒受傷」, but not 「有沒有人受傷」 or 「沒有人受傷嗎」. */
const hurt = (text: string) => text.includes("受傷") && (text.replace(/(?<![有是])沒(?:有人|有|人)?受傷(?![嗎吧?])/g, "").includes("受傷") || contrast(text) || /骨折|撞到頭|站不起|不能動|動不了|走不了|意識|壓[住到]|想吐|倒了/.test(text));
const flood = (text: string) => text.replace(/(?<!有)沒有?淹水|會?不會淹水|會淹水嗎|淹水保?險/g, "").includes("淹水");
const WATER = /漏水|滲水|滴水|進水|噴水|水(?:[漏滲]|流到|滴到)/, MUCH = /噴|大量|止不|停不(?!到)|不停|一直流|越來越|(?<![不沒].{0,2})嚴重|(?<!雨)很大|誇張|狂|灌|瀑布|好多水|很多水|整[間個](?!週|下班|禮拜|星期|月|早|上午|下午|晚|白天|假)|管.{0,2}[斷破裂]|塌|[鼓凹兇]|水柱|像下雨|接不完|嘩啦|滋滋|閥.*關不|掉下來|快掉|砸|跳閘|麻(?![煩將辣])|垮|裂|積水|(?<!熱)水關不|湧|整[塊片]|大洞|膝蓋|滿出來|倒下來|擋不住|漏[到去進].{0,2}樓|[漏流][到去進].{0,4}(?:鄰居|隔壁|別人家|別戶)|(?:樓下|鄰居|隔壁|別人家|別戶).{0,8}(?:漏|滴|濕|溼|水|反[應映]|抱怨|投訴)/;
/** Anything with 電 (a panel, a cut, an appliance), but not 電話, 來電, 電鈴, 電費 or a 水電 fitter. Water from the 冷氣 is ordinary, water into it is not. A 開關 counts unless the message names a tap, which has one too. */
export const TAP = /水龍頭|蓮蓬頭|馬桶|水槽|洗手台|洗臉台|洗衣機|冰箱/;
const ELECTRIC = /(?<![水來致打回去])電(?![話費子影鈴郵聯梯池])|插座|插頭|延長線|線路|配線|管線|[漏滴流][到進].{0,3}(?:冷氣|主機|洗衣機|冰箱|熱水器|對講機)|(?:牆上的|總)開關|燈/;
const water = (text: string) => { const said = text.replace(/(?<!有)沒有?漏水|手機.{0,3}沒電/g, ""); return WATER.test(said) && (MUCH.test(said) || ELECTRIC.test(said) || said.includes("開關") && !TAP.test(said)); };

/** Water at a socket or a switch, crackling electricity, and a smell at a water heater, which may be gas: urgent whichever way the sentence is meant (CoS 2026-12-23). */
const WET = /(?:插座|插頭|電線|電箱|配電盤|延長線|開關).{0,5}[濕溼]|[濕溼].{0,5}(?:插座|插頭|電線|電箱|配電盤|延長線|開關)/;
const wet = (text: string) => WET.test(text) && !TAP.test(text);

/** The first rule that fits names the item. */
const RULES: readonly (readonly [DangerWord, RegExp | ((text: string) => boolean)])[] = [
  ["瓦斯", gas], ["瓦斯", /熱水器.{0,20}(?:臭|異味|怪味|味道)/], ["一氧化碳", /一氧化碳/], ["爆炸", /爆炸/],
  ["觸電", /觸電|(?<![停充斷來沒家筆繳送回])電到(?!期)/], ["受傷", hurt], ["受傷", /流.{0,3}血|燙傷/], ["昏倒", /昏倒|叫不醒/], ["沒有呼吸", /沒有?呼吸|喘不過氣/], ["中毒", /(?<!電腦|手機|筆電|系統)中毒(?!太深)/],
  ["漏電", /漏電|走火|(?<!腦袋?)短路|火花|(?:電(?![話影])|燈|插座|插頭|開關|延長線).{0,20}(?:滋滋|劈啪|啪啪)|摸.{0,8}麻(?![煩將辣])/],
  ["起火", /起火|燒起來|火災(?!保?險|演|警報器(?:測試|沒電))/], ["失火", /失火/], ["著火", /(?<!不)著火/], ["冒煙", /冒煙|好多煙(?!蒂)/],
  ["燒焦", /燒焦|焦味|(?:插座|插頭|電線|延長線).{0,3}(?:燙|[發變燒]黑)/],
  ["受困", /(?:困在|被關在).{0,4}(?:電梯|房間|廁所|浴室|陽台|頂樓|裡面)|反鎖在(?!外|門外)/],
  ["掉落危險", /(?:天花板|磁磚|窗戶|吊燈|吊扇|冷氣)(?!.{0,2}(?:遙控|濾網))[^水]{0,5}(?:掉[下到]|[快要]掉(?![漆水]))/],
  ["淹水", flood], ["淹水", /水淹|都是水(?![垢漬管泥])/], ["漏水", /水管爆|水噴出|水一直噴|(?<!熱)水關不掉/], ["漏水", water], ["漏水", wet],
];

/** Spaces and invisible characters inside a word do not hide it. */
export function findDanger(text: string): Danger | null {
  const plain = text.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "");
  const rule = RULES.find(([, fits]) => fits instanceof RegExp ? fits.test(plain) : fits(plain));
  return rule ? { word: rule[0] } : null;
}

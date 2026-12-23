import assert from "node:assert/strict";
import { test } from "node:test";
import { DANGER_WORDS, findDanger } from "./danger";
import { startsRepair } from "./words";

// The 120 made-up sentences, agreed by the Chief of Staff and Design on 2026-12-23 (PLT-65-AC1). The list is closed: a new one comes in only after
// a real message was missed or raised a false alarm.
const URGENT = [
  "廚房有瓦斯味", "瓦斯怪怪的", "瓦斯好像漏了", "瓦斯爐點不著，而且有臭味", "沒有瓦斯味，只是瓦斯爐點不著", "瓦斯爐關不掉", "瓦斯桶那邊有嘶嘶聲", "聞到瓦斯，頭有點暈", "瓦斯表一直在轉，可是家裡沒人在用", "瓦斯警報器在叫", "熱水器一開就有瓦斯味",
  "一氧化碳警報器響了", "剛剛廚房爆炸了一聲", "有人在浴室滑倒受傷", "我爸昏倒了", "他好像沒有呼吸", "師傅觸電了", "沒有人受傷，可是電線在冒煙", "還不知道有沒有人受傷", "剛剛沒受傷，現在有人受傷了", "門把壞掉，害我差點受傷", "洗衣機漏電",
  "插座燒焦了", "延長線冒煙", "冷氣好像起火了", "廚房失火了", "樓下著火了", "沒有冒煙，只是有燒焦的味道", "家裡淹水了", "浴室淹水，水流到客廳", "水管爆開，水一直噴", "天花板大量漏水", "廚房漏水止不住", "天花板漏水，水一直流下來", "漏水漏到插座",
  "天花板漏水，燈一閃一閃", "插座進水了", "冷氣漏水，剛剛跳電", "電箱旁邊在漏水", "浴室漏水，地上都是水", "我剛剛被電到", "摸到水龍頭會麻", "插座有火花", "電線走火", "開關短路了", "延長線燒起來了", "房間有焦味", "插座很燙", "插座發黑",
  "廚房好多煙", "樓上火災", "他沒呼吸了", "室友叫不醒", "我媽喘不過氣", "他流很多血", "被熱水燙傷了", "好像食物中毒", "困在電梯裡", "被關在廁所", "小孩反鎖在房間", "水管爆了", "水噴出來了", "水淹進來了", "整間都是水", "水關不掉",
  "天花板掉下來", "磁磚掉下來", "窗戶快掉下去了", "牆上的開關旁邊漏水", "電表旁邊漏水", "瓦斯怪怪的，要叫瓦斯公司嗎", "瓦斯桶換好以後有味道",
];
const ORDINARY = [
  "天花板漏水", "牆壁漏水", "冷氣有點漏水，平日晚上在家", "冷氣漏水", "水龍頭漏水", "馬桶底座漏水", "洗手台下面漏水，週末在家", "洗衣機漏水", "冰箱漏水", "下雨時窗戶會漏水", "蓮蓬頭漏水", "熱水器漏水", "陽台漏水三天了",
  "上次修過的地方又漏水", "冷氣漏水，但沒有淹水", "水龍頭漏水，一直滴", "天花板滴水", "瓦斯爐點不著", "瓦斯爐打不開", "瓦斯爐左邊那口壞了，週末都在", "瓦斯爐點不著，平日白天在家", "瓦斯爐沒反應", "沒有人受傷，只是燈不亮", "玻璃破了，沒受傷",
  "沒人受傷，不過門打不開", "蓮蓬頭開關漏水", "水龍頭滴水，開關鬆了", "冷氣插頭鬆了", "窗簾掉下來", "門打不開，我在外面", "水龍頭關不掉，一直滴", "黑色的插座壞了",
];
const NEITHER = [
  "瓦斯費怎麼繳？", "這個月瓦斯費多少", "瓦斯表在哪裡", "昨天的事沒有人受傷，謝謝", "瓦斯抄表", "瓦斯度數是多少", "瓦斯公司幾點來", "瓦斯用完了", "沒瓦斯了", "要叫瓦斯", "今天換瓦斯桶", "手機沒電了，插座很遠", "外套在滴水", "電腦中毒了",
  "我被反鎖在外面", "我困在公司走不開，師傅可以改天嗎",
];

test("PLT-65-AC1 the 120 sentences: no clear danger is taken for an ordinary repair", () => {
  assert.deepEqual([URGENT.length, ORDINARY.length, NEITHER.length, new Set([...URGENT, ...ORDINARY, ...NEITHER]).size], [72, 32, 16, 120]);
  assert.deepEqual(URGENT.filter(text => !findDanger(text)), []);
});
test("PLT-65-AC1 the 120 sentences: a small leak, a stove, the gas bill and 「沒有人受傷」 raise no alarm, and a repair gets an answer", () => {
  assert.deepEqual([...ORDINARY, ...NEITHER].filter(text => findDanger(text)), []);
  assert.deepEqual(ORDINARY.filter(text => !startsRepair(text)), []);
  // Two of the last group hold a start word, as before: 滴水 is an added one (PLT-78-AC8), 沒電 one of the first twelve. The AI decides there.
  assert.deepEqual(NEITHER.filter(text => startsRepair(text)).map(text => [text, startsRepair(text)]), [["手機沒電了，插座很遠", "sure"], ["外套在滴水", "maybe"]]);
});
test("PLT-65-AC1 the manager's item names the danger by a fixed word", () => {
  for (const [text, word] of [["廚房有瓦斯味", "瓦斯"], ["我剛剛被電到", "觸電"], ["被熱水燙傷了", "受傷"], ["室友叫不醒", "昏倒"], ["我媽喘不過氣", "沒有呼吸"], ["好像食物中毒", "中毒"],
    ["插座有火花", "漏電"], ["樓上火災", "起火"], ["廚房好多煙", "冒煙"], ["插座發黑", "燒焦"], ["困在電梯裡", "受困"], ["天花板掉下來", "掉落危險"], ["一氧化碳中毒", "一氧化碳"], ["磁磚掉下來，有人受傷", "受傷"], ["整間都是水", "淹水"],
    ["水管爆了", "漏水"], ["漏水漏到插座", "漏水"], ["有人受傷，也有瓦斯味", "瓦斯"]] as const) assert.equal(findDanger(text)?.word, word, text);
  for (const text of URGENT) assert.ok(DANGER_WORDS.includes(findDanger(text)!.word), text);
});
// Found by the independent review: what the 14 words caught before 2026-12-23 stays urgent unless the message is plainly ordinary.
test("PLT-65-AC1 the exceptions are narrow: a sign of danger beside the stove, the bill or the leak keeps the alarm", () => {
  for (const text of ["瓦斯費很高，是不是哪裡在外洩", "有沒有瓦斯外洩", "瓦斯公司說我們家外洩要疏散", "瓦斯桶一直嘶嘶叫", "換瓦斯後接頭噴氣", "瓦斯爐一開我就頭昏", "瓦斯爐噴火", "瓦斯爐沒關，人都出門了",
    "瓦斯表一直跑，沒人用", "瓦斯爐熄不掉", "瓦斯爐軟管斷了", "漏水漏到配電盤", "漏水滴到總開關", "漏水，家裡突然停電", "漏水，摸牆壁會被電", "天花板漏水，天花板快塌了", "漏水停不下來", "有沒有漏水漏到插座",
    "漏水滴到開關", "漏水漏到整個客廳", "沒有人受傷嗎", "弟弟沒受傷，姊姊手骨折"]) assert.ok(findDanger(text), text);
  for (const text of ["停電到幾點", "手機充電到一半", "家電到了嗎", "繳電到期了", "火災保險怎麼保", "火災警報器沒電了", "颱風會不會淹水", "這區會淹水嗎", "水管裡都是水垢", "樓下好多煙蒂", "筆電中毒", "窗戶快掉漆",
    "冷氣遙控器要掉了", "摸摸我家的貓，麻將桌借一下", "水龍頭開關漏水", "廚房漏水，我再打電話", "漏水要找水電嗎", "瓦斯爐可以換新的嗎", "瓦斯費多少，沒關係晚點說"]) assert.equal(findDanger(text), null, text);
});
test("PLT-65-AC1 near misses: a plain no counts only where it stands, and a hidden word is found", () => {
  for (const text of ["瓦 斯\u200b味", "淹\n水了", "沒有人受傷，但是瓦斯味很重", "有沒有人受傷", "沒有淹水，可是漏水漏到插座", "廚房沒有漏水，浴室漏水漏到插座", "沒有觸電"]) assert.ok(findDanger(text), text);
  for (const text of ["", "冷氣不冷", "電燈壞了", "沒有漏水，只是燈不亮", "摸起來怪怪的，麻煩來看", "熱水關不掉", "冷氣的水滴掉下來"]) assert.equal(findDanger(text), null, text);
  for (const text of ["沒有漏水", "有沒有漏水", "不會漏水"]) assert.equal(startsRepair(text), null, text);
  // LINE takes messages of up to 5000 characters.
  const long = "漏水沒瓦斯摸困在".repeat(700), begin = performance.now(); findDanger(long); assert.ok(performance.now() - begin < 500);
});

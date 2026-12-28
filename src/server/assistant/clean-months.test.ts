import assert from "node:assert/strict";
import test from "node:test";
import { plain } from "../line/helper/ai-text";
import { placeNames, type OwnerPlace } from "../line/owner-group/places";
import { clean } from "./clean";

// No list of spellings is complete, so the cases are built: every way we know of naming a month or a year, between everything our rules hide. For each one there are two
// outcomes and no third: the month leaves whole, or the message is marked and read.ts says nothing about a month (undated, unsure, or not sent at all).
const place = (label: string): OwnerPlace => ({ home: "h", name: "範例小屋", unit: label, unitLabel: label, room: null, roomLabel: null });
const HAN = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];
/** Spellings that have to be understood in a plain question, so that the table can't be passed by silence. */
const PLAIN = [...HAN.map((_, n) => `${n + 1}月`), ...HAN.map(one => `${one}月`), "08月", "8 月", "８月", "8月份", "元月", "這個月", "本月", "當月", "上個月", "上月", "上上個月", "上一個月", "下個月", "最近三個月", "近3個月", "前兩個月", "過去半年", "今年", "去年", "前年", "今年度", "今年8月", "去年八月", "上半年", "下半年", "第一季",
  "1到3月", "1月到3月", "1、2月", "一月到三月", "2025年", "2025年8月", "2025/8", "2025/08", "114年", "114年8月", "8月5日", "8月底", "月底", "月初", "每個月", "整年", "8/5", "2025年8月5日"];
const OTHER = ["1-3月", "1~3月", "三、四月", "七八月", "第3季", "Q1", "2024Q1", "Q3 2024", "1Q24", "2025-08", "2025.8", "民國114年8月", "114/8", "114.8", "114 8月", "114的8月", "113", "2024", "2024 8月", "2024的8月", "113年", "2019年8月", "二〇二五年八月", "一一四年八月", "一百一十四年八月", "一百一四年八月", "兩千零二十五年八月", "202508", "11408", "20250805", "25年8月", "25/8", "24-08", "08-2024",
  "8月 2024", "8/2025", "2025/8/5", "8月20-9月5日", "8/20-9/5", "8.20-9.5", "那個月", "同個月", "前個月", "上一期", "本期", "上一季", "過年那個月", "中秋節", "寒假", "暑假", "8月中", "八月初", "這八個月", "一整年", "半年", "兩年", "August", "Aug", "Aug 2025", "August 2025", "2025 August", "March", "last month", "this month", "last year"];
const PEOPLE = ["陳小姐", "陳大文先生", "林大文", "林大文的房租", "歐陽大文", "阿明小姐", "屋主林大文"];
const BEFORE = ["", "302", "302 ", "302的", "302連", "三樓的302 ", ...PEOPLE.map(one => `302${one}`), "林大文 ", "租客林大文", "0912345678 302 ", "302 0912345678 ", "302 0912-345-678 ", "302 12000 ", "302 12000元 ", "302末五碼12345 ", "302匯了12000元 ", "302 一萬二 ", "@小明 302 ", "302@小明", "範例小屋302"];
const AFTER = ["繳了嗎", "的房租繳了嗎", "房租繳了嗎", "的月報好了嗎", "月報好了嗎", "冷氣修好了嗎", "302繳了嗎", "的302繳了嗎", ...PEOPLE.map(one => `${one}繳了嗎`), "大樓管理費繳了嗎", "幸福社區管理費繳了嗎", "物業公司收到了嗎", "新北市板橋區的302繳了嗎", " 0912345678 繳了嗎", " 0912-345-678 繳了嗎", "匯了12000元收到了嗎", "12000元繳了嗎", "一萬二收到了嗎", "2000元電費繳了嗎", "末五碼12345收到了嗎", "@小明 繳了嗎"];
const ENDS = ["繳了嗎", "陳小姐繳了嗎"], STARTS = ["", "302", "302林大文"];
/** 〇 is our own sign for something hidden, so it is no numeral here. */
const some = (all: string[]) => all.filter((_, n) => n % Math.ceil(all.length / 20) === 0).join("\n");
const bare = (text: string) => text.replace(/\s/g, ""), NUMERAL = "[0-9零一二兩三四五六七八九十百]";

for (const [title, rooms] of [["", ["302", "305"]], [", with rooms that are called like years", ["302", "305", "112", "113", "114"]]] as const)
  test(`PLT-60 a month leaves whole or nothing is said about one: every spelling between names, rooms, phone numbers and sums${title}`, () => {
    const names = placeNames(rooms.map(place)), patterns = names.map(one => one.pattern), homes = names.filter(one => one.home).length;
    const whole = (text: string, month: string): "whole" | "silent" | "lost" => {
      const got = clean(text, patterns, homes); if (got.status !== "ok" || got.undated || got.unsure || got.elsewhere) return "silent";
      // 「8月份」, 「8月底」 and 「今年度」 without their last sign are still that month and that year, and so is 114年 without 民國.
      const words = bare(got.words), wanted = bare(plain(month)).replace(/(?<=[月年])[份中度底初]$|^民國/g, "");
      for (let at = words.indexOf(wanted); at >= 0; at = words.indexOf(wanted, at + 1)) if (!new RegExp(`^${NUMERAL}`).test(wanted) || !new RegExp(`${NUMERAL}$`).test(words.slice(0, at))) return "whole";
      return "lost";
    };
    const seen = { whole: 0, silent: 0, lost: 0 }, lost: string[] = [], people: string[] = [];
    for (const month of [...PLAIN, ...OTHER]) for (const before of BEFORE) for (const after of AFTER) {
      // Everything before a month with two endings, and every ending with three beginnings.
      if (!ENDS.includes(after) && !STARTS.includes(before)) continue;
      // Two numbers without anything between them are one number. A month right behind a room, 「3028月」, is kept.
      const gap = /[0-9]$/.test(before) && /^[0-9]/.test(month) && !/^[0-9]{1,2}月/.test(month) ? " " : "", next = /[0-9A-Za-z]$/.test(month) && /^[0-9]/.test(after) ? " " : "", text = `${before}${gap}${month}${next}${after}`;
      const sent = clean(text, patterns, homes); if (sent.status === "ok" && /大文|[小阿]明/.test(sent.words)) people.push(`${text} -> ${sent.words}`);
      // Where a room is called 114, 「114 8月」 is that room in August, and 「113」 only the room. Beside another room it is the year again, and hidden.
      const room = /^(11[234])(?=$|[\s的])/.exec(month)?.[1], own = room !== undefined && (rooms as readonly string[]).includes(room); if (own && month === room) continue;
      const how = whole(text, own && !/302/.test(before + after) ? month.replace(/^11[234][\s的]*/, "") : month); seen[how]++; if (how === "lost") lost.push(`${text} -> ${JSON.stringify(clean(text, patterns, homes))}`);
    }
    assert.ok(seen.whole + seen.silent + seen.lost > 10_000);
    assert.equal(lost.length, 0, `${lost.length} lost:\n${some(lost)}`);
    assert.equal(people.length, 0, `${people.length} with a name left:\n${some(people)}`);
    const quiet = PLAIN.filter(month => whole(`302 ${month}繳了嗎`, month) !== "whole" || whole(`302 ${month}陳小姐繳了嗎`, month) !== "whole"); assert.deepEqual(quiet, [], "ordinary questions are answered");
    assert.ok(seen.whole > seen.silent / 2, JSON.stringify(seen));
  });

const OTHERS = ["新北市板橋區", "台中市", "台中", "高雄市左營區", "板橋區", "竹北市", "中山路", "中山路12號", "中山路二段12號", "和平東路一段100巷5弄3號", "民生街", "市民大道", "幸福社區", "幸福大樓", "藍天大廈", "遠雄華廈", "快樂公寓", "B棟", "板橋區中山路", "台中市幸福社區"];
test("PLT-60 a room number of ours beside somebody else's address, community or building is never answered as our room", () => {
  const names = placeNames(["302", "305", "3樓", "114"].map(place)), patterns = names.map(one => one.pattern), homes = names.filter(one => one.home).length, wrong: string[] = [], silent: string[] = []; let count = 0;
  const answered = (text: string) => { const got = clean(text, patterns, homes); return got.status === "ok" && !got.undated && !got.elsewhere && !got.unsure; };
  const told = (text: string) => `${text} -> ${JSON.stringify(clean(text, patterns, homes))}`;
  for (const other of OTHERS) for (const room of ["302", "302室", "3樓", "305"]) for (const month of ["", "8月", "上個月", "2025年8月", "今年"]) for (const tail of ["繳了嗎", "的房租繳了嗎", "的月報好了嗎", "冷氣修好了嗎"])
    for (const both of [`${other}${room}`, `${other} ${room}`, `${other}的${room}`, `${other}，${room}`, `${room}${other}`, `${room} ${other}`, `${room}的${other}`, `${room}在${other}`, `${room}，${other}`]) for (const text of [`${month}${both}${tail}`, `${month} ${both}${tail}`, `${both}${month}${tail}`, `${both} ${month}${tail}`]) { count++; if (answered(text)) wrong.push(told(text)); }
  assert.ok(count > 50_000); assert.equal(wrong.length, 0, `${wrong.length} answered as our room:\n${some(wrong)}`);
  // What names no other place is answered as before.
  for (const text of ["302大樓管理費繳了嗎", "302社區管理費繳了嗎", "302 這個月大樓管理費繳了嗎", "302上個月的社區管理費繳了嗎", "302網路修好了嗎", "302電路修好了嗎", "302 水管線路修好了嗎", "302 8月繳了嗎", "範例小屋302 8月繳了嗎", "302跟305 8月繳了嗎", "3樓冷氣修好了嗎", "302樓上漏水修好了嗎", "302 馬路噪音處理了嗎", "302 浴室區域修好了嗎", "302房東收到了嗎".replace("房東", "屋主")]) if (!answered(text)) silent.push(told(text));
  assert.equal(silent.length, 0, silent.join("\n"));
});

import assert from "node:assert/strict";
import test from "node:test";
import { question } from "../../assistant/clean";
import { OWNER_CHECK_LIST, OWNER_CHECK_PLACES, OWNER_CHECK_TODAY } from "./check-list";
import { placeNames, placesMeant, type OwnerPlace } from "./places";
import { monthsMeant } from "./read";

// The rule: nothing of a message may be lost, or the reply is the fixed one. No list of spellings is complete, so the cases are built, and every built case says itself which months, rooms and
// people stand in it. For each one there are two outcomes and no third: exactly those months and rooms and no name, or null.
const today = "2026-12-26", KNOWN = ["林大文", "陳小明", "王美", "歐陽大海", "David Lin"];
const place = (label: string): OwnerPlace => ({ home: "h", name: "範例小屋", unit: label, unitLabel: label, room: null, roomLabel: null });
const HAN = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"], two = (n: number) => String(n).padStart(2, "0");
type Said = [text: string, month: string | null, until?: string];
/** Spellings that have to be understood, with what they mean on 26 December 2026. */
const PLAIN: Said[] = [...HAN.map((_, n): Said => [`${n + 1}月`, two(n + 1)]), ...HAN.map((one, n): Said => [`${one}月`, two(n + 1)]), ["08月", "08"], ["8 月", "08"], ["８月", "08"], ["8月份", "08"], ["元月", "01"], ["這個月", "2026-12"], ["本月", "2026-12"], ["當月", "2026-12"], ["上個月", "2026-11"], ["上月", "2026-11"], ["上上個月", "2026-10"], ["下個月", "2027-01"],
  ["最近三個月", "2026-10", "2026-12"], ["近3個月", "2026-10", "2026-12"], ["今年", "2026-01", "2026-12"], ["去年", "2025-01", "2025-12"], ["前年", "2024-01", "2024-12"], ["今年度", "2026-01", "2026-12"], ["今年8月", "2026-08"], ["去年八月", "2025-08"], ["上半年", "2026-01", "2026-06"], ["下半年", "2026-07", "2026-12"], ["去年下半年", "2025-07", "2025-12"], ["1到3月", "01", "03"], ["1月到3月", "01", "03"], ["1、2月", "01", "02"], ["一月到三月", "01", "03"],
  ["2025年", "2025-01", "2025-12"], ["2025年8月", "2025-08"], ["2025/8", "2025-08"], ["2025/08", "2025-08"], ["114年", "2025-01", "2025-12"], ["114年8月", "2025-08"], ["民國114年8月", "2025-08"], ["8月5日", "08"], ["8月底", "08"], ["8/5", "08"], ["2025年8月5日", "2025-08"], ["2025-08", "2025-08"], ["1-3月", "01", "03"], ["1~3月", "01", "03"]];
/** Others may be understood or not. Null = nobody can say which month that is, so only the fixed reply is right. */
const OTHER: Said[] = [["三、四月", "03", "04"], ["七八月", "07", "08"], ["七、八月", "07", "08"], ["8月 9月", "08", "09"], ["11月、12月", "11", "12"], ["第一季", "2026-01", "2026-03"], ["第3季", "2026-07", "2026-09"], ["Q1", "2026-01", "2026-03"], ["2024Q1", "2024-01", "2024-03"], ["Q3 2024", "2024-07", "2024-09"], ["1Q24", "2024-01", "2024-03"], ["2025.8", "2025-08"], ["114/8", "2025-08"], ["114.8", "2025-08"], ["114 8月", "2025-08"], ["114的8月", "2025-08"], ["2024 8月", "2024-08"], ["2024的8月", "2024-08"], ["113年", "2024-01", "2024-12"], ["2019年8月", "2019-08"],
  ["二〇二五年八月", "2025-08"], ["一一四年八月", "2025-08"], ["一百一十四年八月", "2025-08"], ["一百一四年八月", "2025-08"], ["兩千零二十五年八月", "2025-08"], ["202508", "2025-08"], ["11408", "2025-08"], ["20250805", "2025-08"], ["25年8月", "2025-08"], ["25/8", "2025-08"], ["24-08", "2024-08"], ["08-2024", "2024-08"], ["8月 2024", "2024-08"], ["8/2025", "2025-08"], ["2025/8/5", "2025-08"], ["8月20-9月5日", "08", "09"], ["8/20-9/5", "08", "09"], ["8.20-9.5", "08", "09"], ["7/1-9/30", "07", "09"], ["8月13日", "08"], ["十二月底", "12"], ["8月中", "08"], ["八月初", "08"], ["月底", "2026-12"], ["月初", "2026-12"],
  ["上一個月", "2026-11"], ["前兩個月", "2026-10", "2026-11"], ["過去半年", "2026-07", "2026-12"], ["一整年", "2026-01", "2026-12"], ["今年每個月", "2026-01", "2026-12"], ["August", "08"], ["Aug 2025", "2025-08"], ["August 2025", "2025-08"], ["2025 August", "2025-08"], ["last month", "2026-11"], ["this month", "2026-12"], ["last year", "2025-01", "2025-12"], ["下下個月", "2027-02"], ["7、8、9月", "07", "09"], ["7、8、9", "07", "09"], ["11-5號", "11"],
  ...["113", "2024", "那個月", "同個月", "前個月", "上一期", "本期", "上一季", "過年那個月", "中秋節", "寒假", "暑假", "這八個月", "半年", "兩年", "每個月", "整年", "8月以前", "8月以後", "8月起", "從8月", "到8月", "除了8月", "3月和8月", "上週", "禮拜三", "前天", "上次", "之前", "那時候", "三個月", "8月跟去年8月", "月中", "春節", "Q5", "August or May", "two months ago", "since May", "農曆八月", "去年的今天", "去年8月的今天"].map((one): Said => [one, null])];
const NAMES = ["林大文", "大文", "林大文先生", "陳小明的房租", "王美", "歐陽大海", "David Lin", "屋主林大文"];
/** Text, and the rooms that stand in it. */
const BEFORE: [string, string[]][] = [["", []], ["A", ["A"]], ["A ", ["A"]], ["A的", ["A"]], ["A連", ["A"]], ["A室 ", ["A"]], ...NAMES.map((one): [string, string[]] => [`A${one}`, ["A"]]), ["林大文 ", []], ["租客林大文", []], ["請問A", ["A"]], ["A、B ", ["A", "B"]], ["A和B", ["A", "B"]], ["範例小屋A", ["A"]], ["範例小屋的A ", ["A"]], ["A有繳", ["A"]]];
const AFTER: [string, string[]][] = [["繳了嗎", []], ["的房租繳了嗎", []], ["房租繳了嗎", []], ["的月報好了嗎", []], ["月報好了嗎", []], ["冷氣修好了嗎", []], ["B繳了嗎", ["B"]], ["的B繳了嗎", ["B"]], ...NAMES.map((one): [string, string[]] => [`${one}繳了嗎`, []]), ["林大文說匯了，有收到嗎", []], ["林大文會準時繳嗎", []], ["大樓管理費繳了嗎", []], ["社區管理費繳了嗎", []], [" 繳了嗎？謝謝", []]];
/** Numbers and sentences that are neither: with one of them only the fixed reply is right. */
const LOST = ["0912345678", "0912-345-678", "12000元", "12,000 ", "一萬二", "末五碼12345", "888", "第3間", "5樓", "A棟", "B1", "和平路12號", "@小明3 ", "有2筆", "除了", "其他間", "隔壁", "車位"];
const some = (all: string[]) => all.filter((_, n) => n % Math.ceil(all.length / 20) === 0).join("\n");
const sorted = (all: readonly string[]) => [...new Set(all)].sort().join("|");

for (const [title, rooms] of [["three digits", ["302", "305"]], ["called like years", ["112", "114"]], ["called like months", ["1-1", "1-2"]], ["called like months too", ["2-3", "11-5"]], ["floors", ["3樓", "12F"]], ["letters", ["A2", "B3"]]] as const)
  test(`PLT-60 the rule: every month between rooms, names and words is answered as it stands or not at all (rooms ${title})`, () => {
    const names = placeNames([...rooms, "201", "305"].map(place)), patterns = names.map(one => one.pattern), wrong: string[] = [], people: string[] = []; let answered = 0, count = 0;
    const put = (text: string) => text.replaceAll("A室", /[樓F]$/.test(rooms[0]) ? rooms[0] : `${rooms[0]}室`).replace(/A(?!u|棟)/g, rooms[0]).replace(/B(?!1)/g, rooms[1]);
    for (const [month, from, until] of [["", null] as Said, ...PLAIN, ...OTHER]) for (const [before, one] of BEFORE) for (const [after, other] of AFTER) {
      // Two numbers without anything between them are one number.
      const gap = /[0-9A-Za-z]$/.test(put(before)) && /^[0-9A-Za-z８]/.test(month) || /[0-9A-Za-z]$/.test(put(before) + month) && /^[0-9A-Za-z]/.test(put(after)) ? " " : "";
      const text = `${put(before)}${gap}${month}${gap}${put(after)}`, got = question(text, patterns, KNOWN, today); count++;
      if (!got) continue;
      answered++; if (/大文|小明|王美|大海|David/i.test(got.words)) people.push(`${text} -> ${got.words}`);
      // 「114」 where a room is called 114 is that room.
      const own = month === "113" || month === "2024" ? [] : (rooms as readonly string[]).includes(month.replace("號", "")) ? [month.replace("號", "")] : [];
      const want = month && !own.length ? monthsMeant(from, until ?? null, today) : { month: null }, is = monthsMeant(got.span?.month ?? null, got.span?.until ?? null, today);
      const heard = got.named.map(index => names[index]).filter(name => !name.home).map(name => name.places[0].unit), meant = [...one, ...other].map(put).concat(own);
      if ((month && !own.length && !from) || !is || is.month !== want!.month || is.until !== want!.until || sorted(heard) !== sorted(meant)) wrong.push(`${text} -> ${JSON.stringify([got.words, got.span, heard])}`);
    }
    assert.ok(count > 50_000, `${count}`); assert.equal(wrong.length, 0, `${wrong.length} answered as something else:\n${some(wrong)}`); assert.equal(people.length, 0, `${people.length} with a name left:\n${some(people)}`);
    // Silence alone would pass. So whatever people write every day has to be answered.
    const quiet = PLAIN.flatMap(([month]) => ["A ", "A", "A的", ""].flatMap(before => ["繳了嗎", "房租繳了嗎", "月報好了嗎", "林大文繳了嗎"].map(after => `${put(before)}${/[0-9A-Za-z]$/.test(put(before)) && /^[0-9８]/.test(month) ? " " : ""}${month}${/[0-9]$/.test(month) ? " " : ""}${after}`))).filter(text => !/\/5 月報/.test(text) && !question(text, patterns, KNOWN, today));
    assert.deepEqual(quiet.filter(text => title !== "called like years" || !/^11[24][ 的]*(?:[0-9８]{1,2}[ 月到、/~-]|[一二三四五六七八九十元]|上半|下半)/.test(text)), [], "ordinary questions are answered"); assert.ok(answered > count / 4, `${answered} of ${count}`);
  });

test("PLT-60 the rule: a number, an amount, an account or another floor that is nobody's room or month ends it", () => {
  const patterns = placeNames(["302", "3樓", "1-2"].map(place)).map(one => one.pattern), wrong: string[] = [];
  for (const lost of LOST) for (const month of ["", "8月", "上個月", "2025年8月"]) for (const text of [`302 ${month} ${lost}繳了嗎`, `${lost} 302 ${month}繳了嗎`, `302${month}繳了嗎，${lost}`, `${month}${lost}都繳了嗎`, `${lost}，${month}月報好了嗎`]) { const got = question(text, patterns, KNOWN, today); if (got) wrong.push(`${text} -> ${got.words}`); }
  // A sentence that could be leave to enter is held back, and what it said would be missing.
  for (const text of ["請問幸福社區可以進來嗎？302繳了嗎", "8月可以進來修，302繳了嗎", "302八月可以自己開門進來嗎"]) if (question(text, patterns, KNOWN, today)) wrong.push(text);
  for (const text of ["那間繳了嗎", "這一間修好了嗎", "姓王的繳了嗎", "另一間繳了嗎"]) if (question(text, patterns, KNOWN, today)) wrong.push(text);
  assert.deepEqual(wrong, []); assert.ok(question("那間302繳了嗎", patterns, KNOWN, today)); assert.equal(question("May I ask if 302 has paid?", patterns, KNOWN, today)?.span, null);
});
const OTHERS = ["新北市板橋區", "台中市", "台中", "高雄市左營區", "板橋區", "竹北市", "中山路", "中正一路", "中山路12號", "中山路二段12號", "和平東路一段100巷5弄3號", "民生街", "市民大道", "幸福社區", "祥和社區", "幸福大樓", "藍天大廈", "遠雄華廈", "快樂公寓", "綠野山莊", "國宅", "B棟", "板橋區中山路", "台中市幸福社區"];
test("PLT-60 the rule: a room of ours beside another address, community or building isn't answered as ours, and neither is that place alone", () => {
  const patterns = placeNames(["302", "305", "3樓", "1-2"].map(place)).map(one => one.pattern), wrong: string[] = [], silent: string[] = []; let count = 0;
  const ask = (text: string) => { count++; const got = question(text, patterns, KNOWN, today); if (got) wrong.push(`${text} -> ${got.words}`); };
  for (const other of OTHERS) for (const tail of ["繳了嗎", "的房租繳了嗎", "的月報好了嗎", "冷氣修好了嗎", "都收齊了嗎"]) for (const month of ["", "8月", "上個月", "2025年8月"]) { ask(`${month}${other}${tail}`); ask(`302${other}管理費繳了嗎`); ask(`${other}${month}${tail}`);
    for (const room of ["302", "302室", "3樓", "1-2", "那間302"]) for (const both of [`${other}${room}`, `${other} ${room}`, `${other}的${room}`, `${other}，${room}`, `${room}${other}`, `${room} ${other}`, `${room}在${other}`, `${room}，${other}`]) { ask(`${month}${both}${tail}`); ask(`${both}${month}${tail}`); } }
  assert.ok(count > 30_000, `${count}`); assert.equal(wrong.length, 0, `${wrong.length} answered:\n${some(wrong)}`);
  for (const text of ["302大樓管理費繳了嗎", "302社區管理費繳了嗎", "302 這個月大樓管理費繳了嗎", "302網路修好了嗎", "302電路修好了嗎", "302 水管線路修好了嗎", "302跟305 8月繳了嗎", "3樓冷氣修好了嗎", "302 馬路噪音處理了嗎", "302到底繳了沒", "302天花板修好了嗎", "302日光燈修好了嗎", "302弄好了嗎", "302路由器修好了嗎", "還有哪一間沒繳"]) if (!question(text, patterns, KNOWN, today)) silent.push(text);
  assert.deepEqual(silent, []);
});
test("PLT-60 the rule: of the ordinary questions on the list at most one in twenty gets the fixed reply", () => {
  const names = placeNames(OWNER_CHECK_PLACES), fixed: string[] = [], wrong: string[] = []; let count = 0;
  for (const one of OWNER_CHECK_LIST) { if (!["report", "paid", "repair"].includes(one.wish)) continue;
    count++; const got = question(one.text, names.map(name => name.pattern), KNOWN, OWNER_CHECK_TODAY); if (!got) { fixed.push(one.text); continue; }
    const when = monthsMeant(got.span?.month ?? null, got.span?.until ?? null, OWNER_CHECK_TODAY), about = placesMeant(got.named.map(index => names[index])).units;
    if (!when || when.month !== one.month || when.until !== one.until || when.open !== one.open || (typeof one.about === "object" && !one.about.every(room => about?.some(unit => room.startsWith(unit))))) wrong.push(`${one.text} -> ${JSON.stringify(got)}`); }
  assert.deepEqual(wrong, []); assert.ok(count > 70 && fixed.length <= count / 20, `${fixed.length} of ${count}:\n${fixed.join("\n")}`);
});
test("PLT-60 the rule: a long message and a hundred rooms take no time", () => {
  const names = placeNames(Array.from({ length: 100 }, (_, n) => place(n % 9 ? `${100 + n}` : `${n + 1}樓`))).map(one => one.pattern), people = Array.from({ length: 200 }, (_, n) => `林大${String.fromCharCode(0x4e00 + n)}`);
  for (const text of ["302".repeat(100), "\t".repeat(990) + "8月", "8月、".repeat(75), "一".repeat(300), "(".repeat(300), "8/".repeat(150), "陳".repeat(300), "a ".repeat(150), "1-".repeat(150), "月".repeat(300)]) { const from = performance.now(); question(text, names, people, today); assert.ok(performance.now() - from < 400, `${text.slice(0, 6)}: ${performance.now() - from}`); }
});

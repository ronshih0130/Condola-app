import assert from "node:assert/strict";
import test from "node:test";
import { OWNER_CHECK_PLACES } from "./check-list";
import type { OwnerPlace } from "./places";
import { ENDINGS, plainQuestion, TIMES, type PlainQuestion } from "./plain";

// The closed list as it was approved, written out here once more, so that a sentence added in plain.ts alone is seen.
const PAID = ["繳了嗎", "繳了沒", "繳了沒有", "有繳嗎", "付了嗎", "付了沒", "房租繳了嗎", "房租繳了沒", "房租繳了沒有", "房租有繳嗎", "房租付了嗎", "房租付了沒", "租金繳了嗎", "租金繳了沒", "租金繳了沒有", "租金有繳嗎", "租金付了嗎", "租金付了沒", "繳款了嗎"];
const ALL = ["都繳了嗎", "還有誰沒繳", "誰還沒繳"], REPORT = ["月報", "月報好了嗎", "月報好了沒", "月報出來了嗎", "月報完成了嗎"], REPAIR = ["修好了嗎", "修好了沒", "報修好了嗎", "報修進度"];
const MONTHS: [string, string | null][] = [["", null], ["這個月", "this"], ["上個月", "last"], ["1月", "01"], ["2月", "02"], ["3月", "03"], ["4月", "04"], ["5月", "05"], ["6月", "06"], ["7月", "07"], ["8月", "08"], ["9月", "09"], ["10月", "10"], ["11月", "11"], ["12月", "12"]];
const place = (name: string, unitLabel: string, roomLabel: string | null = null, home = name): OwnerPlace => ({ home, name, unit: `${home} ${unitLabel}`, unitLabel, room: roomLabel, roomLabel });
const ask = (text: string, places: readonly OwnerPlace[] = OWNER_CHECK_PLACES) => plainQuestion(text, places);
const shown = (got: PlainQuestion | null) => got && JSON.stringify([got.question, got.homes, got.spaces?.map(one => [one.unit, one.room]) ?? null, got.month]);

/** What each sentence means for the homes of the check list, built from the words above and from nothing in plain.ts. */
function every(): Map<string, string> {
  const said = new Map<string, string>(), of = ["", "的"];
  const spaces: [string, string, string, string | null][] = [["範例小屋", "201", "範例小屋 201", null], ["範例小屋", "302", "範例小屋 302", null], ["範例小屋", "305", "範例小屋 305", null], ["範例小屋", "A2", "範例小屋 A2", null], ["安和樓", "3FA", "安和樓 3F", "A"], ["安和樓", "3FB", "安和樓 3F", "B"], ["安和樓", "302", "安和樓 302", null]];
  const put = (before: string, times: typeof MONTHS, endings: string[], mean: (month: string | null) => unknown) => {
    for (const one of before ? of : [""]) for (const [time, month] of times) for (const two of time ? of : [""]) for (const ending of endings) said.set(`${before}${one}${time}${two}${ending}`, JSON.stringify(mean(month)));
  };
  for (const [home, label, unit, room] of spaces) for (const before of [...label === "302" ? [] : [label], `${home}${label}`, `${home}的${label}`]) {
    put(before, MONTHS, PAID, month => ["paid", [home], [[unit, room]], month]); put(before, MONTHS.slice(0, 1), REPAIR, () => ["repair", [home], [[unit, room]], null]);
  }
  for (const [before, homes] of [["", null], ["範例小屋", ["範例小屋"]], ["安和樓", ["安和樓"]]] as const) { put(before, MONTHS, ALL, month => ["paid", homes, null, month]); put(before, MONTHS, REPORT, month => ["report", homes, null, month]); }
  return said;
}
test("PLT-84-AC4c the closed list: the code holds the approved words and no other", () => {
  const of = (question: string, room: boolean) => ENDINGS.filter(one => one.question === question && one.room === room);
  for (const [question, room, words, time] of [["paid", true, PAID, true], ["paid", false, ALL, true], ["report", false, REPORT, true], ["repair", true, REPAIR, false]] as const) { const got = of(question, room); assert.equal(got.length, 1); assert.deepEqual([...got[0].said], [...words]); assert.equal(got[0].time, time); }
  assert.equal(ENDINGS.length, 4); assert.deepEqual(TIMES.map(one => [...one]), MONTHS);
});
test("PLT-84-AC4c the closed list: every sentence means what it says, and the same with one sign more, less or changed means nothing, unless that is a sentence of the list too", t => {
  const said = every(), wrong: string[] = []; let near = 0;
  const check = (text: string) => { const got = shown(ask(text)), want = said.get(text) ?? null; if (got !== want) wrong.push(`${text}: ${got} instead of ${want}`); };
  for (const [text, want] of said) for (const form of [text, `${text}？`, `${text}?`, ` ${text} ？ `]) if (shown(ask(form)) !== want) wrong.push(`${form}: ${shown(ask(form))} instead of ${want}`);
  const all = [...said.keys()];
  for (let n = 0; n < all.length; n += 5) { const signs = [...all[n]];
    for (let at = 0; at <= signs.length; at++) { const extra = [..."的都沒不誰1235月年上前房A樓跟和大"][(n / 5 + at) % 21]; near += 3; check([...signs.slice(0, at), extra, ...signs.slice(at)].join("")); if (at < signs.length) { check(signs.filter((_, i) => i !== at).join("")); check(signs.map((sign, i) => i === at ? extra : sign).join("")); } } }
  assert.equal(wrong.length, 0, `${wrong.length}:\n${wrong.slice(0, 20).join("\n")}`); t.diagnostic(`${said.size} sentences, ${near} beside them`);
});
test("PLT-84-AC4c the closed list: blanks may stand between the pieces, never inside one", () => {
  for (const text of ["範例小屋 302 8月 房租繳了嗎", "範例小屋302的 8月的 房租繳了嗎？", "　範例小屋　302　8月　房租繳了嗎　", "範例小屋３０２的８月的房租繳了嗎"]) assert.equal(shown(ask(text)), '["paid",["範例小屋"],[["範例小屋 302",null]],"08"]', text);
  assert.equal(shown(ask("安和樓 3F A 繳了嗎")), shown(ask("安和樓3FA繳了嗎")));
  for (const text of ["範例小屋30 2繳了嗎", "範例小屋302繳 了嗎", "範例小屋302 1 1月繳了嗎", "範例 小屋302繳了嗎", "範例小屋302繳了 嗎"]) assert.equal(ask(text), null, text);
});
test("PLT-84-AC4c the closed list: what can be read in two ways is on nobody's list", () => {
  const one = [place("範例小屋", "1"), place("範例小屋", "11")];
  for (const text of ["11月繳了嗎", "111月繳了嗎", "範例小屋11月繳了嗎", "範例小屋111月繳了嗎", "112月繳了嗎"]) assert.equal(ask(text, one), null, text);
  assert.equal(shown(ask("1 1月繳了嗎", one)), '["paid",["範例小屋"],[["範例小屋 1",null]],"01"]'); assert.equal(shown(ask("11 1月繳了嗎", one)), '["paid",["範例小屋"],[["範例小屋 11",null]],"01"]'); assert.equal(shown(ask("11的1月繳了嗎", one)), '["paid",["範例小屋"],[["範例小屋 11",null]],"01"]');
  assert.equal(ask("302繳了嗎"), null, "two homes have a 302"); assert.equal(ask("302修好了嗎"), null);
  const twins = [place("範例小屋", "1F", null, "a"), place("範例小屋", "2F", null, "b")]; assert.equal(ask("範例小屋月報好了嗎", twins), null, "two homes of one name"); assert.equal(ask("範例小屋1F繳了嗎", twins)?.homes?.[0], "a");
  const like = [place("範例小屋", "302"), place("範例小屋3", "02")]; assert.equal(ask("範例小屋302繳了嗎", like), null, "a home and its room written like another home and its room"); assert.ok(ask("範例小屋 302繳了嗎", like)); assert.equal(ask("月報好了嗎", [place("月報", "1")])?.homes, null);
  for (const odd of ["", " ", "的", "(.*)", "\\"]) assert.doesNotThrow(() => ask("繳了嗎", [place(odd, odd)]));
});
test("PLT-84-AC4c the closed list: ordinary questions that aren't on it", () => {
  for (const text of ["", "？", "繳了嗎", "8月繳了嗎", "修好了嗎", "報修進度", "範例小屋302月報好了嗎", "範例小屋繳了嗎", "範例小屋8月繳了嗎", "範例小屋302都繳了嗎", "範例小屋302的8月修好了嗎", "範例小屋302冷氣修好了嗎", "範例小屋302和305繳了嗎", "範例小屋302八月繳了嗎", "範例小屋302 08月繳了嗎", "範例小屋302 13月繳了嗎", "範例小屋302 8月份繳了嗎", "範例小屋302去年8月繳了嗎", "範例小屋302下個月繳了嗎",
    "請問範例小屋302繳了嗎", "範例小屋302繳了嗎謝謝", "範例小屋302繳了嗎？？", "範例小屋302繳了嗎，305呢", "範例小屋302沒繳了嗎", "範例小屋302繳了", "範例小屋302陳先生繳了嗎", "範例小屋302的陳先生房租繳了嗎", "除了範例小屋302都繳了嗎", "範例大屋302繳了嗎", "範例小屋303繳了嗎", "範例小屋3F繳了嗎", "範例小屋a2繳了嗎", "還有誰沒繳8月", "8月8月都繳了嗎", "範例小屋範例小屋月報", "的月報"]) assert.equal(ask(text), null, text);
});
test("PLT-84-AC4c the closed list: a hundred rooms and a long message take no time", () => {
  const many = Array.from({ length: 100 }, (_, n) => place(`範例${n % 10}`, `${100 + n}`));
  for (const text of ["範例3 103的8月的房租繳了嗎", "的".repeat(300), "繳了嗎".repeat(100), " ".repeat(300), "1月".repeat(150)]) { const from = performance.now(); ask(text, many); assert.ok(performance.now() - from < 200, text.slice(0, 6)); }
});

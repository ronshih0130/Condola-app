import assert from "node:assert/strict";
import test from "node:test";
import { alike, askedNames, askedOf, choiceMessage, confirm, gone, lost, mayList, monthBy, nextStep, noRepair, pressedOf, sealed, start, stillHere, type OwnerOption, type OwnerPick, type OwnerStep } from "./choice";
import type { OwnerPlace, OwnerSpace } from "./places";
import type { OwnerFacts } from "./store";

const place = (name: string, unitLabel: string, roomLabel: string | null = null, home = name): OwnerPlace => ({ home, name, unit: `${home}/${unitLabel}`, unitLabel, room: roomLabel, roomLabel });
const space = (home: string, unit: string, room: string | null = null): OwnerSpace => ({ home, unit: `${home}/${unit}`, room });
const places = [place("安和樓", "101"), place("安和樓", "302"), place("範例小屋", "302"), place("範例小屋", "305"), place("獨棟", "1F")], today = "2026-12-26";
const at = (over: { places?: OwnerPlace[]; today?: string; lists?: boolean; several?: boolean } = {}) => ({ places, today, lists: true, several: false, ...over });
const card = (step: OwnerStep) => { assert.ok("text" in step, JSON.stringify(step)); return step; };
const labels = (step: OwnerStep) => card(step).options.map(one => one.label), press = (step: OwnerStep, label: string) => { const got = card(step).options.find(one => one.label === label); assert.ok(got, `${label}: ${labels(step)}`); return got.pick; };
const paid = (over: OwnerPick = {}): OwnerPick => ({ question: "paid", homes: ["範例小屋"], spaces: [space("範例小屋", "302")], month: "2026-08", ...over });
const at302 = [space("安和樓", "302"), space("範例小屋", "302")];

test("PLT-84-AC4c what was understood is said back whole, with 「是」 and 「選其他」", () => {
  for (const [pick, text] of [[paid(), "範例小屋 302 的 8 月繳款"], [paid({ spaces: null }), "範例小屋全部房間的 8 月繳款"], [paid({ homes: null, spaces: null }), "全部物件的 8 月繳款"], [paid({ spaces: [space("範例小屋", "302"), space("範例小屋", "305")] }), "範例小屋 302、305 的 8 月繳款"],
    [paid({ homes: ["安和樓", "範例小屋"], spaces: at302 }), "安和樓 302、範例小屋 302 的 8 月繳款"], [paid({ month: "2026-01", until: "2026-03" }), "範例小屋 302 的 1 月到 3 月繳款"], [paid({ month: "2025-08" }), "範例小屋 302 的 2025 年 8 月繳款"], [paid({ month: "2025-11", until: "2026-02" }), "範例小屋 302 的 2025 年 11 月到 2026 年 2 月繳款"],
    [{ question: "report", homes: ["範例小屋"], spaces: null, month: "2026-11" }, "範例小屋的 11 月月報"], [{ question: "report", homes: ["安和樓", "範例小屋"], spaces: null, month: "2026-11" }, "安和樓、範例小屋的 11 月月報"], [{ question: "report", homes: null, spaces: null, month: "2026-11" }, "全部物件的 11 月月報"], [{ question: "report", homes: ["範例小屋"], spaces: [space("範例小屋", "305")], month: "2026-11" }, "範例小屋 305 屋主的 11 月月報"],
    [paid({ question: "repair", month: null }), "範例小屋 302 的報修"], [paid({ question: "repair", month: null, broken: "hvac" }), "範例小屋 302 的冷氣報修"], [paid({ question: "repair", month: null, broken: "heater" }), "範例小屋 302 的熱水器報修"], [paid({ question: "repair", month: null, broken: "quote" }), "範例小屋 302 的報修"], [paid({ question: "repair", month: "2026-11" }), "範例小屋 302 的 11 月報修"]] as [OwnerPick, string][]) {
    assert.deepEqual(nextStep(pick, at()), { done: pick }); assert.equal(stillHere(sealed(pick, places), places), true); const got = confirm(pick, at()); assert.equal(got.text, `你要問的是${text}嗎？`); assert.deepEqual(got.options, [{ label: "是", pick }, { label: "選其他", pick: {} }]);
  }
  const six = Array.from({ length: 6 }, (_, n) => place("範例小屋", `30${n}`)); assert.equal(confirm(paid({ spaces: six.map(one => space("範例小屋", one.unitLabel)) }), at({ places: six })).text, "你要問的是範例小屋 300、301、302、303、304、305 的 8 月繳款嗎？", "every room that will be answered is named");
  // A home with one room: the button stands for that room, and not for whatever the home has at the press.
  const one = nextStep(paid({ homes: ["獨棟"], spaces: null }), at()), alone = paid({ homes: ["獨棟"], spaces: [space("獨棟", "1F")] }); assert.deepEqual(one, { done: alone }); assert.equal(confirm(alone, at()).text, "你要問的是獨棟 1F 的 8 月繳款嗎？"); const more = [...places, place("獨棟", "2F")]; assert.equal(stillHere(sealed(alone, places), more), true); assert.deepEqual(askedOf(alone, more).about, { units: ["獨棟/1F"], rooms: [null] }); assert.equal(stillHere(sealed(alone, places), more.filter(one => one.unitLabel !== "1F")), false);
});
test("PLT-84-AC4c several fit: only that step is asked, with what is understood in front of it", () => {
  const { homes: _, spaces: __, ...open } = paid(), where = nextStep({ ...open, among: at302 }, at()); assert.equal(card(where).text, "302 的 8 月繳款，請選擇物件。"); assert.deepEqual(labels(where), ["安和樓", "範例小屋", "選其他"]); assert.deepEqual(press(where, "範例小屋"), paid());
  const when = nextStep({ ...paid({ month: undefined }), months: ["2026-01", "2027-01"] }, at()); assert.equal(card(when).text, "範例小屋 302 的繳款，請選擇月份。"); assert.deepEqual(labels(when), ["2026 年 1 月", "2027 年 1 月", "選其他"]); assert.deepEqual(press(when, "2027 年 1 月"), paid({ month: "2027-01" })); assert.deepEqual(press(when, "選其他"), {});
  const report = nextStep({ question: "report", homes: null, spaces: null, months: ["2026-12", "2026-11"] }, at()); assert.deepEqual(labels(report), ["12 月", "11 月", "選其他"]);
  const rooms = [place("安和樓", "3F", "A"), place("安和樓", "3F", "B")], one = nextStep({ ...open, among: rooms.map(one => space("安和樓", "3F", one.room)) }, at({ places: rooms })); assert.equal(card(one).text, "安和樓的 8 月繳款，請選擇房號。"); assert.deepEqual(labels(one), ["3F A", "3F B", "選其他"]);
  // 「302」 is a room in one home and a flat with rooms in the other: each one stands there in full, and none is asked about under the other one's name.
  const mixed = [place("安和樓", "302", "B"), place("範例小屋", "302")], unlike = nextStep({ ...open, among: [space("安和樓", "302", "B"), space("範例小屋", "302")] }, at({ places: mixed })); assert.equal(card(unlike).text, "8 月繳款，請選擇房號。"); assert.deepEqual(labels(unlike), ["安和樓 302 B", "範例小屋 302", "選其他"]);
  // Two homes of one name, each with a 302: one card, and one room in it.
  const same = [place("範例小屋", "302", null, "a"), place("範例小屋", "302", null, "b"), place("範例小屋", "305", null, "b")], pair = nextStep({ ...open, among: [space("a", "302"), space("b", "302")].map((one, n) => ({ ...one, unit: same[n].unit })) }, at({ places: same })); assert.ok("done" in pair);
  assert.equal(confirm(pair.done, at({ places: same })).text, "你要問的是範例小屋 302 的 8 月繳款嗎？"); assert.deepEqual([alike(pair.done, same), alike({ question: "paid", homes: null }, same), alike({ question: "paid", homes: ["b"] }, same), alike(paid(), places)], [["範例小屋 302"], ["範例小屋 302"], ["範例小屋 302"], []]);
  // The button was made when there was only one 302. Then another home of the same name came.
  const lone = [same[0], same[2]].map((one, n) => n ? { ...one, home: "a", unit: "a305" } : one), first = sealed({ question: "paid", homes: ["a"], spaces: [{ home: "a", unit: same[0].unit, room: null }], month: "2026-08" }, lone); assert.equal(stillHere(first, lone), true); assert.equal(stillHere(first, [...lone, same[1]]), false); assert.equal(stillHere(first, [...lone, same[2]]), true, "another room"); assert.deepEqual(alike(first, [...lone, same[1]]), ["範例小屋 302"]); assert.deepEqual(askedNames(pair.done, same), ["範例小屋 302"]);
  // First the home, then the month, and then the answer.
  const both = nextStep({ question: "paid", among: at302, months: ["2026-01", "2027-01"] }, at()); assert.equal(card(both).text, "302 的繳款，請選擇物件。"); assert.deepEqual(labels(nextStep(press(both, "安和樓"), at())), ["2026 年 1 月", "2027 年 1 月", "選其他"]);
});
test("PLT-84-AC4d the choice, step by step: what, which home, which room, which month, and a step with one answer is left out", () => {
  const first = start(); assert.equal(first.text, "請選擇要查詢的項目。"); assert.deepEqual(labels(first), ["月報", "繳款", "報修"]); assert.deepEqual(nextStep({}, at()), first, "「選其他」 starts from the beginning");
  const home = nextStep(press(first, "繳款"), at()); assert.equal(card(home).text, "請選擇要查詢繳款的物件。"); assert.deepEqual(labels(home), ["安和樓", "範例小屋", "獨棟"]);
  const room = nextStep(press(home, "範例小屋"), at()); assert.equal(card(room).text, "範例小屋，請選擇房號。"); assert.deepEqual(labels(room), ["全部房間", "302", "305"]);
  const month = nextStep(press(room, "302"), at()); assert.equal(card(month).text, "範例小屋 302，請選擇月份。"); assert.deepEqual(labels(month), ["12 月", "11 月", "10 月", "更早的月份"]); assert.deepEqual(nextStep(press(month, "11 月"), at()), { done: paid({ month: "2026-11" }) });
  assert.equal(card(nextStep(press(room, "全部房間"), at())).text, "範例小屋全部房間，請選擇月份。"); assert.equal(card(nextStep(press(home, "獨棟"), at())).text, "獨棟 1F，請選擇月份。");
  const older = nextStep(press(month, "更早的月份"), at()); assert.deepEqual(labels(older), ["9 月", "8 月", "7 月", "6 月", "5 月", "4 月", "3 月", "2 月", "1 月", "2025 年 12 月", "2025 年 11 月", "2025 年 10 月", "更早的月份"]);
  let last = older; for (let n = 0; n < 9 && labels(last).includes("更早的月份"); n++) last = nextStep(press(last, "更早的月份"), at()); assert.ok(!labels(last).includes("更早的月份"), "it ends");
  const report = nextStep(press(first, "月報"), at()); assert.equal(card(report).text, "請選擇要查詢月報的物件。"); assert.deepEqual(labels(report), ["全部物件", "安和樓", "範例小屋", "獨棟"]); const all = nextStep(press(report, "全部物件"), at()); assert.equal(card(all).text, "全部物件，請選擇月份。"); assert.deepEqual(labels(all), ["11 月", "10 月", "9 月", "更早的月份"]);
  const repair = nextStep(press(first, "報修"), at()); assert.equal(card(repair).text, "請選擇要查詢報修的物件。"); assert.deepEqual(nextStep(press(nextStep(press(repair, "範例小屋"), at()), "305"), at()), { done: { question: "repair", homes: ["範例小屋"], spaces: [space("範例小屋", "305")], month: null } });
  assert.deepEqual(labels(nextStep(press(first, "繳款"), at({ places: [place("範例小屋", "302"), place("範例小屋", "305")] }))), ["全部房間", "302", "305"], "one home"); assert.deepEqual(labels(nextStep(press(first, "繳款"), at({ places: [place("獨棟", "1F")] }))), ["12 月", "11 月", "10 月", "更早的月份"], "one home let as a whole");
  const twins = [place("範例小屋", "1F", null, "a"), place("範例小屋", "2F", null, "b")], same = nextStep({ question: "report" }, at({ places: [...twins, place("獨棟", "1F")] })); assert.deepEqual(press(same, "範例小屋"), { question: "report", homes: ["a", "b"] }, "homes of one name are one button, and the answer is about both");
});
test("PLT-84-AC4d many homes and rooms: ten homes, twelve short rooms or ten long ones on a card, the rest behind 「顯示更多」", () => {
  const homes = Array.from({ length: 23 }, (_, n) => place(`範例${n}`, "1F")), first = nextStep({ question: "report" }, at({ places: homes })); assert.equal(labels(first).length, 12); assert.equal(labels(first).at(-1), "顯示更多");
  const second = nextStep(press(first, "顯示更多"), at({ places: homes })); assert.equal(card(second).text, card(first).text); assert.deepEqual(labels(second), [...Array.from({ length: 10 }, (_, n) => `範例${n + 10}`), "顯示更多"]); assert.deepEqual(labels(nextStep(press(second, "顯示更多"), at({ places: homes }))), ["範例20", "範例21", "範例22"]);
  // The list has changed since: it starts from the front again, or the next step does.
  const less = press(second, "顯示更多"); assert.equal(labels(nextStep(less, at({ places: homes.slice(0, 12) }))).length, 12); assert.deepEqual(labels(nextStep(less, at({ places: homes.slice(0, 1) }))), ["11 月", "10 月", "9 月", "更早的月份"]);
  const rooms = Array.from({ length: 14 }, (_, n) => place("範例公寓", `${201 + n}`)), short = nextStep({ question: "paid" }, at({ places: rooms })); assert.equal(labels(short).length, 14); assert.equal(card(short).row, 3); assert.deepEqual(labels(nextStep(press(short, "顯示更多"), at({ places: rooms }))), ["213", "214"]);
  const long = nextStep({ question: "paid" }, at({ places: rooms.map(one => place("範例公寓", `${one.unitLabel} 靠馬路的大套房`)) })); assert.equal(labels(long).length, 12); assert.equal(card(long).row, 1);
});
test("PLT-84-AC4d homes and rooms are listed however many owners are linked (Ron, 2026-12-28)", () => {
  assert.deepEqual([1, 2, 5].map(mayList), [true, true, true]);
});
test("PLT-84-AC4d several owners: a report is one home's, so 「全部物件」 isn't offered, and a question about all of them gets the homes with its month kept", () => {
  const many = at({ several: true }), homes = ["安和樓", "範例小屋", "獨棟"], menu = nextStep({ question: "report" }, many); assert.equal(card(menu).text, "請選擇要查詢月報的物件。"); assert.deepEqual(labels(menu), homes); assert.deepEqual(labels(nextStep({ question: "report" }, at())), ["全部物件", ...homes], "one owner: as before");
  const all: OwnerPick = { question: "report", homes: null, spaces: null }, asked = nextStep({ ...all, month: "2026-11" }, many); assert.equal(card(asked).text, "11 月月報，請選擇物件。"); assert.deepEqual(labels(asked), [...homes, "選其他"]); assert.deepEqual(nextStep(press(asked, "範例小屋"), many), { done: { question: "report", homes: ["範例小屋"], spaces: null, month: "2026-11" } }); assert.deepEqual(nextStep({ ...all, month: "2026-11" }, at()), { done: { ...all, month: "2026-11" } });
  const months = nextStep({ ...all, months: ["2026-11", "2026-12"] }, many); assert.equal(card(months).text, "請選擇要查詢月報的物件。"); assert.deepEqual(labels(months), homes); assert.deepEqual(labels(nextStep(press(months, "獨棟"), many)), ["11 月", "12 月", "選其他"]); assert.deepEqual(labels(nextStep(all, many)), homes, "an old button of all homes");
  const long = at({ several: true, places: Array.from({ length: 13 }, (_, n) => place(`範例${n}`, "1F")) }), first = nextStep({ ...all, month: "2026-11" }, long), next = nextStep(press(first, "顯示更多"), long); assert.equal(labels(first).length, 12); assert.equal(card(next).text, "11 月月報，請選擇物件。"); assert.deepEqual(labels(next), ["範例10", "範例11", "範例12", "選其他"]);
  // Two homes of one name can't be told apart on a card: asked about together, and never asked back again.
  const twins = [place("範例小屋", "1F", null, "a"), place("範例小屋", "2F", null, "b")]; assert.deepEqual(nextStep({ ...all, month: "2026-11" }, at({ several: true, places: twins })), { done: { ...all, homes: ["a", "b"], month: "2026-11" } }); assert.deepEqual(nextStep(press(nextStep({ ...all, month: "2026-11" }, at({ several: true, places: [...twins, ...places.slice(0, 2)] })), "範例小屋"), at({ several: true, places: [...twins, ...places.slice(0, 2)] })), { done: { ...all, homes: ["a", "b"], month: "2026-11" } });
  for (const question of ["report", "paid", "repair"] as const) for (const several of [true, false]) assert.doesNotMatch(card({ text: "", options: [], ...nextStep({ question }, at({ several, places: twins })) }).text, /的物件。/, "one name is no choice");
  for (const question of ["paid", "repair"] as const) assert.deepEqual(nextStep({ ...all, question, month: "2026-11" }, many), { done: { ...all, question, month: "2026-11" } }, "the others are about all homes at once");
});
test("PLT-84-AC4c with one home no sentence asks to choose a home", () => {
  const small = at({ places: places.slice(2, 4) }); for (const question of ["report", "paid", "repair"] as const) assert.deepEqual(lost("nowhere", question, small), { text: "在此群組查不到這一間，請確認物件名稱和房號。", options: [] });
  assert.equal(noRepair({ question: "repair", homes: null, spaces: null, month: null, broken: "hvac" }, { kind: "no_repair", where: ["範例小屋"] }, small), null);
});
test("PLT-84-AC4c a repair that fits nowhere in all homes: a home is chosen, and then all its repairs are asked about", () => {
  const none: OwnerFacts = { kind: "no_repair", where: ["安和樓", "範例小屋", "獨棟"] }, all: OwnerPick = { question: "repair", homes: null, spaces: null, month: null, broken: "hvac" }, got = noRepair(all, none, at()); assert.ok(got);
  assert.equal(got.text, "找不到符合的報修，請選擇物件。"); assert.deepEqual(labels(got), ["安和樓", "範例小屋", "獨棟"]); const home = nextStep(press(got, "範例小屋"), at()); assert.equal(card(home).text, "範例小屋，請選擇房號。"); assert.deepEqual(nextStep(press(home, "302"), at()), { done: { question: "repair", homes: ["範例小屋"], spaces: [space("範例小屋", "302")], month: null } }, "without the kind"); assert.equal(noRepair({ question: "repair", homes: ["範例小屋"], spaces: [space("範例小屋", "302")], month: null }, { ...none, room: true }, at()), null, "so it can't end here again");
  for (const [pick, facts, over] of [[{ ...all, homes: ["範例小屋"] }, none, {}], [all, { ...none, month: "2026-11" }, {}], [all, { ...none, loose: 1 }, {}], [all, { kind: "repairs", n: 0, repairs: [], where: [] }, {}], [all, { kind: "nowhere" }, {}], [all, none, { lists: false }]] as [OwnerPick, OwnerFacts, { lists?: boolean }][]) assert.equal(noRepair(pick, facts, at(over)), null, JSON.stringify([pick, facts]));
});
test("PLT-84-AC4d where homes may not be listed no home and no room is, the asker writes the name", () => {
  const off = at({ lists: false }), say = (pick: OwnerPick, over = off) => { const got = card(nextStep(pick, over)); return [got.text, got.options.length]; };
  assert.deepEqual(say({ question: "paid" }), ["有多個物件符合。請再次 @我，並加上物件名稱。", 0]); assert.deepEqual(say({ question: "paid", homes: null, spaces: null, month: "2026-12" }), ["有多個物件符合。請再次 @我，並加上物件名稱。", 0], "a question about all homes as well"); assert.deepEqual(say({ question: "report", homes: null, spaces: null, month: "2026-11" }), ["有多個物件符合。請再次 @我，並加上物件名稱。", 0]);
  const both = "有多間符合。請再次 @我，並加上物件名稱和房號。"; assert.deepEqual(say({ question: "paid", among: at302 }), [both, 0]); assert.deepEqual(say({ question: "paid", homes: ["範例小屋"] }), [both, 0]);
  assert.deepEqual(nextStep(paid(), off), { done: paid() }, "a home that was written is no list"); assert.equal(confirm(paid(), off).options.length, 2); assert.equal(labels(nextStep({ ...paid({ month: undefined }), months: ["2026-01", "2027-01"] }, off)).length, 3, "months are none either");
  assert.deepEqual(nextStep({ question: "paid", homes: null, spaces: null, month: "2026-12" }, { ...off, places: [place("範例小屋", "302"), place("範例小屋", "305")] }), { done: { question: "paid", homes: ["範例小屋"], spaces: null, month: "2026-12" } }, "one home in all");
  assert.deepEqual(lost("nowhere", "paid", off), { text: "在此群組查不到這一間，請確認物件名稱和房號。", options: [] }); assert.deepEqual(lost("which", "paid", at()), { text: both, options: [] });
  const list = lost("nowhere", "paid", at()); assert.equal(card(list).text, "在此群組查不到這一間，請選擇物件。"); assert.deepEqual(labels(list), ["安和樓", "範例小屋", "獨棟"]); 
});
test("PLT-84-AC4c every button stands for what it says: pressed until the end, the answer is about the home, room and month that were on the buttons", () => {
  let ends = 0; const walk = (step: OwnerStep, said: string[], depth: number) => {
    if ("done" in step) { ends++; const { question, homes, spaces, month } = step.done, got = askedOf(step.done, places), [what, ...rest] = said, names = askedNames(step.done, places), here = places.filter(one => got.about.units === null || got.about.units.includes(one.unit));
      assert.equal(what, { report: "月報", paid: "繳款", repair: "報修" }[question!]); assert.deepEqual([...new Set(here.map(one => one.name))], rest[0] === "全部物件" ? ["安和樓", "範例小屋", "獨棟"] : [rest[0]], said.join());
      const room = rest.find(one => /^(?:302|305|101)$/.test(one)); if (room) { assert.deepEqual(here.map(one => one.unitLabel), [room]); assert.deepEqual(names, [`${rest[0]} ${room}`]); } else assert.deepEqual(names, rest[0] === "獨棟" && what !== "月報" ? ["獨棟 1F"] : null);
      if (question !== "repair") { const last = rest.at(-1)!, year = last.match(/^(\d{4}) 年/)?.[1] ?? "2026"; assert.equal(month, `${year}-${last.match(/(\d+) 月$/)![1].padStart(2, "0")}`); } else assert.equal(month, null);
      assert.ok(homes || rest[0] === "全部物件"); assert.ok(!spaces || spaces.length === 1); return; }
    for (const one of step.options) { if (["顯示更多", "更早的月份"].includes(one.label) && depth > 4) continue; walk(nextStep(JSON.parse(JSON.stringify(one.pick)) as OwnerPick, at()), ["顯示更多", "更早的月份"].includes(one.label) ? said : [...said, one.label], depth + 1); }
  };
  walk(start(), [], 0); assert.ok(ends > 150, `${ends}`);
});
test("PLT-84-AC4d with several owners too every path of buttons ends, and no card has more buttons than the database keeps", () => {
  const twins = [...places, place("範例小屋", "302", null, "b")], many = Array.from({ length: 27 }, (_, n) => place(`範例${n}`, `${n % 3}F`)), big = Array.from({ length: 30 }, (_, n) => place("範例公寓", `${201 + n}`));
  for (const homes of [places, twins, many, [...big, ...places], places.slice(0, 1), twins.slice(2)]) for (const several of [true, false]) {
    let ends = 0; const by = at({ places: homes, several }), names = new Set<string>(), walk = (step: OwnerStep, depth: number) => { assert.ok(depth < 14, "no loop"); if ("done" in step) { ends++; for (const one of homes) if (!step.done.homes || step.done.homes.includes(one.home)) names.add(one.name); assert.ok(!several || step.done.question !== "report" || step.done.homes); return; } assert.ok(step.options.length > 0 && step.options.length <= 16);
      for (const one of step.options) if (one.label !== "選其他" && one.label !== "更早的月份") { const kept = JSON.parse(JSON.stringify(sealed(one.pick, homes))) as OwnerPick; assert.ok(stillHere(kept, homes)); walk(nextStep(kept, by), depth + 1); } };
    for (const first of [start(), nextStep({ question: "report", homes: null, spaces: null, month: "2026-11" }, by), nextStep({ question: "report", homes: null, spaces: null, months: ["2026-11", "2026-12"] }, by)]) walk(first, 0); assert.ok(ends); assert.equal(names.size, new Set(homes.map(one => one.name)).size, "every home can be reached");
  }
});
test("PLT-84-AC4c what was named and has left the group since is found nowhere; one that is left of several is meant", () => {
  const { homes: _, spaces: __, ...open } = paid(), among = { ...open, among: at302 }, without = (name: string) => places.filter(one => one.name !== name);
  for (const [pick, left, is] of [[paid(), places, false], [paid(), without("範例小屋"), true], [paid(), places.filter(one => one.unitLabel !== "302"), true], [paid({ homes: null, spaces: null }), [], false], [among, without("安和樓"), false], [among, [place("獨棟", "1F")], true], [{ question: "paid" }, places, false]] as [OwnerPick, OwnerPlace[], boolean][]) assert.equal(gone(pick, left), is, JSON.stringify([pick, left.length]));
  for (const lists of [true, false]) assert.deepEqual(nextStep(among, at({ lists, places: without("安和樓") })), { done: paid() });
});
test("PLT-84-AC4c the next page belongs to its list: when the homes are other ones it is an old button", () => {
  const homes = Array.from({ length: 14 }, (_, n) => place(`範例${String(n).padStart(2, "0")}`, "1F")), next = sealed(press(nextStep({ question: "paid" }, at({ places: homes })), "顯示更多"), homes); assert.equal(stillHere(next, homes), true); assert.equal(stillHere(next, homes.slice(2)), false); assert.doesNotMatch(JSON.stringify(next), /範例/);
});
test("PLT-60 the question to the database: the rooms of this moment, and for one kind of repair every room by itself", () => {
  const about = (pick: OwnerPick) => askedOf(pick, places).about; assert.deepEqual(about(paid()), { units: ["範例小屋/302"], rooms: [null] }); assert.deepEqual(about(paid({ spaces: null })), { units: ["範例小屋/302", "範例小屋/305"], rooms: [null, null] }); assert.deepEqual(about(paid({ homes: null, spaces: null })), { units: null, rooms: null });
  assert.equal(about({ question: "repair", homes: null, spaces: null, month: null, broken: "hvac" }).units!.length, 5); assert.equal(about({ question: "repair", homes: null, spaces: null, month: null }).units, null); assert.deepEqual(askedOf(paid({ until: "2026-10" }), places), { question: "paid", month: "2026-08", until: "2026-10", broken: null, about: { units: ["範例小屋/302"], rooms: [null] } });
  const all: OwnerPick = { question: "report", homes: null, spaces: null, month: "2026-11" }, called = (label: string) => places.map(one => one.home === "範例小屋" && one.unitLabel === "302" ? { ...one, unitLabel: label } : one);
  for (const [pick, now, still] of [[paid(), places, true], [paid(), places.filter(one => one.home !== "範例小屋"), false], [paid(), places.filter(one => one.unitLabel !== "302"), false], [paid(), called("305"), false], [paid(), [...places, place("新的", "1F")], true], [{ question: "report", homes: ["安和樓", "獨棟"] }, places.slice(0, 4), false],
    [paid({ spaces: null }), [...places, place("範例小屋", "306")], true], [all, places, true], [all, places.slice(0, 4), false], [all, [place("別人的", "1F")], false], [all, [...places, place("新的", "1F")], false], [{}, [], true], [{ question: "paid" }, [], true]] as [OwnerPick, OwnerPlace[], boolean][]) assert.equal(stillHere(JSON.parse(JSON.stringify(sealed(pick, places))) as OwnerPick, now), still, JSON.stringify([pick, now.length]));
  assert.equal(stillHere(paid(), places), false, "a button without its seal is none of ours"); const twins = [place("範例小屋", "1F", null, "a"), place("範例小屋", "2F", null, "b")]; assert.equal(stillHere(sealed({ question: "report", homes: ["a", "b"], month: "2026-11" }, twins), [...twins, place("範例小屋", "3F", null, "c")]), false, "a third home of that name"); assert.doesNotMatch(JSON.stringify(sealed({ question: "report", homes: ["a"], spaces: null }, [place("範例小屋", "302", null, "a")])), /範例|302/);
  assert.deepEqual(["2026-01", "2026-12", "2026-06"].map(one => [monthBy(one, -1), monthBy(one, 1), monthBy(one, 12)]), [["2025-12", "2026-02", "2027-01"], ["2026-11", "2027-01", "2027-12"], ["2026-05", "2026-07", "2027-06"]]);
});
test("PLT-84-AC4c the card: each button carries a number and nothing else, a press posts nothing, and long names go on in a second line", () => {
  const id = "0a000000-0000-4000-8000-000000000001", inside = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.flatMap(inside) : value && typeof value === "object" ? [value as Record<string, unknown>, ...Object.values(value).flatMap(inside)] : [];
  const name = `${"很長的名字".repeat(12)}公寓`, many = Array.from({ length: 14 }, (_, n) => place(n ? `範例${n}` : name, `${201 + n}`)), rooms = Array.from({ length: 14 }, (_, n) => place("範例公寓", `${201 + n}`));
  for (const [step, wrapped] of [[confirm(paid(), at()), false], [start(), false], [nextStep({ question: "paid" }, at({ places: many })), true], [nextStep({ question: "paid" }, at({ places: rooms })), true], [nextStep({ ...paid({ month: undefined }), months: ["2026-01", "2027-01"] }, at()), true], [nextStep(paid({ month: undefined, from: ["month", 3] }), at()), true]] as [OwnerStep, boolean][]) {
    const { options, text } = card(step) as { options: OwnerOption[]; text: string }, message = choiceMessage(card(step), id), all = inside(message), actions = all.filter(one => one.type === "postback");
    assert.deepEqual(actions.map(one => one.data), options.map((_, n) => `og:${id}:${n}`)); assert.ok(actions.every(one => Object.keys(one).sort().join() === "data,label,type" && [...String(one.label)].length <= 40)); assert.ok(JSON.stringify(message).includes(text)); assert.ok(Buffer.byteLength(JSON.stringify(message)) < 30_000); assert.doesNotMatch(JSON.stringify(message), /displayText|quickReply|uri|homes|unit/);
    if (wrapped) for (const one of options) assert.ok(all.some(part => part.type === "text" && part.text === one.label && part.wrap === true), one.label);
  }
  const grid = JSON.parse(JSON.stringify(choiceMessage(card(nextStep({ question: "paid" }, at({ places: rooms }))), id))).contents.body.contents as { layout?: string; contents?: { type: string }[] }[];
  assert.deepEqual(grid.slice(1).map(one => one.layout === "horizontal" ? one.contents!.length : 1), [1, 3, 3, 3, 3, 1], "「全部房間」, three in a row, 「顯示更多」"); assert.deepEqual(choiceMessage({ text: "範例", options: [] }, id), { type: "text", text: "範例" });
  assert.deepEqual(pressedOf(`og:${id}:12`), { card: id, button: 12 }); for (const odd of ["", "x", `og:${id}`, `og:${id}:-1`, `og:${id}:123`, `og:${id}:1 `, `xog:${id}:1`, `og:${id.toUpperCase()}:1`]) assert.equal(pressedOf(odd), null, odd);
});

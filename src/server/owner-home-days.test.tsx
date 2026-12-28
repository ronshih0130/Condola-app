import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OwnerUnitView as Unit3 } from "../components/v3/owner/unit";
import { OwnerUnitsView, statusText } from "../components/v3/owner/units";
import { OwnerUnitView as Unit4 } from "../components/v4/owner-unit";
import { OwnerUnitsV4 } from "../components/v4/owner-units";
import { ownerUnit, type OwnerUnitDetail } from "./b092-owner-unit";
import { ownerUnits, type OwnerUnitRow } from "./b092-owner-units";
import { finishedRepairs, paymentDays, type PaymentDay } from "./owner-home-days";
import type { Session } from "./types";

const P = "00000000-0000-4000-8000-000000000001", U = "00000000-0000-4000-8000-000000000002", R = "00000000-0000-4000-8000-000000000003", O = "00000000-0000-4000-8000-000000000004";
const owner = { kind: "owner", orgId: O, liveOrgId: O, userId: P, sessionId: R, environment: "live", role: null, locale: "zh-TW", calendar: "gregorian" } as unknown as Session;
const row = (over: Partial<OwnerUnitRow> = {}): OwnerUnitRow => ({ propertyId: P, property: "範例小屋", unitId: U, roomId: null, space: "302", tenant: "範例租客", rentMinor: "1200000", currency: "TWD", status: "overdue", remainingMinor: null, vacantDays: null, ...over });
const day = (state: PaymentDay["state"], today = false): PaymentDay => ({ state, day: "2026-12-05", today });
const text = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<[^>]+>/g, " ");

test("PLT-60 我的物件: a payment with its day, in both designs; without the switch the page keeps its words", () => {
  for (const [payment, words3, words4] of [[undefined, "逾期未繳", "逾期未繳"], [day("open"), "尚未確認繳款，2026年12月5日 到期", "尚未確認繳款，2026/12/5 到期"], [day("open", true), "尚未確認繳款，今日到期", "尚未確認繳款，今日到期"], [day("reported"), "已回報 2026年12月5日 繳款，待確認", "已回報 2026/12/5 繳款，待確認"], [day("paid"), "已確認繳款，2026年12月5日", "已確認繳款，2026/12/5"]] as const) {
    const one = row({ ...payment && { payment } }), three = text(<OwnerUnitsView result={{ state: "ready", rows: [one] }} locale="zh-TW" calendar="gregorian" />), four = text(<OwnerUnitsV4 result={{ state: "ready", rows: [one] }} locale="zh-TW" calendar="gregorian" />);
    assert.ok(three.includes(statusText(one, "zh-TW")!), three); assert.equal(statusText(one, "zh-TW")!.replace(/\s/g, "").replace(/\d{4}[年/]\d+[月/]\d+日?/, "D"), words3.replace(/\s/g, "").replace(/\d{4}[年/]\d+[月/]\d+日?/, "D")); assert.ok(four.includes(words4), four);
    if (payment) assert.doesNotMatch(three + four, /逾期/, "never beside a day");
  }
  const part = row({ status: "partial", remainingMinor: "400000", payment: day("partial") }); assert.match(text(<OwnerUnitsV4 result={{ state: "ready", rows: [part] }} locale="zh-TW" />), /部分已繳，還差 [^，]*4,000[^，]*，2026\/12\/5 到期/);
  // Past its day the page names no sum. The part that is confirmed is said all the same, as the group says it.
  for (const View of [OwnerUnitsView, OwnerUnitsV4]) assert.match(text(<View result={{ state: "ready", rows: [row({ payment: day("partial") })] }} locale="zh-TW" calendar="gregorian" />), /已確認部分繳款，其餘 .+ 到期/);
  assert.match(statusText({ ...part, payment: day("partial", true) }, "en")!, /to go, due today$/); assert.match(statusText(row({ payment: day("reported") }), "en")!, /^Reported as paid on .+, waiting for confirmation$/);
  assert.match(renderToStaticMarkup(<OwnerUnitsV4 result={{ state: "ready", rows: [row({ payment: day("reported") })] }} locale="zh-TW" />), /b4-st mute/, "a waiting report is no alarm");
});
test("PLT-60 one home: each month with its day", () => {
  const unit = (payment?: PaymentDay): OwnerUnitDetail => ({ property: "範例小屋", space: "302", vacant: false, tenant: null, phone: null, startDate: "2026-01-01", endDate: null, rentMinor: "1200000", currency: "TWD", repairs: [],
    months: [{ month: "2026-12", status: "overdue", remainingMinor: null, ...payment && { payment } }, { month: "2026-11", status: "paid", remainingMinor: null, ...payment && { payment: { state: "paid", day: "2026-11-03", today: false } } }] });
  const four = text(<Unit4 unit={unit(day("reported"))} locale="zh-TW" calendar="gregorian" />); assert.equal(four.match(/已回報 2026\/12\/5 繳款，待確認/g)!.length, 2, "on top and in its month"); assert.match(four, /已確認繳款，2026\/11\/3/); assert.doesNotMatch(four, /逾期/);
  const three = text(<Unit3 unit={unit(day("open"))} locale="zh-TW" calendar="gregorian" />); assert.match(three, /尚未確認繳款，.*到期/); assert.doesNotMatch(three, /逾期/); for (const View of [Unit3, Unit4]) assert.match(text(<View unit={unit()} locale="zh-TW" calendar="gregorian" />), /逾期未繳/);
});
test("PLT-60 one home: what was repaired lately, with its day, in both designs", async () => {
  const unit = (finished?: OwnerUnitDetail["finished"]): OwnerUnitDetail => ({ property: "範例小屋", space: "302", vacant: false, tenant: null, phone: null, startDate: "2026-01-01", endDate: null, rentMinor: "1200000", currency: "TWD", months: [], repairs: [], ...finished && { finished } });
  const done = [{ id: R, title: "範例冷氣不冷", status: "resolved" as const, day: "2026-12-20" }];
  assert.match(text(<Unit4 unit={unit(done)} locale="zh-TW" calendar="gregorian" />), /最近完成的報修\s+範例冷氣不冷\s+2026\/12\/20 已解決/); assert.match(text(<Unit3 unit={unit(done)} locale="zh-TW" calendar="gregorian" />), /最近完成的報修\s+範例冷氣不冷\s+2026.+已解決/); assert.match(text(<Unit4 unit={unit(done)} locale="en" calendar="gregorian" />), /Recently finished maintenance/);
  for (const View of [Unit3, Unit4]) for (const none of [undefined, []]) assert.doesNotMatch(text(<View unit={unit(none)} locale="zh-TW" calendar="gregorian" />), /最近完成/);
  const asked: unknown[][] = [], client = { query: async (sql: string, values: unknown[]) => { if (sql.includes("owner_space_repairs")) asked.push(values); return { rows: done }; } } as never;
  assert.deepEqual(await finishedRepairs(client, owner, U, null), done); assert.deepEqual(asked, [[O, "owner_home_days", U, null, P]]); assert.deepEqual(await finishedRepairs({ query: async () => assert.fail("not asked") } as never, { ...owner, kind: "staff" } as Session, U, null), []);
});
test("PLT-60 the readers ask for the days only for homes the gateway admitted, and a state without a day changes nothing", async () => {
  const asked: unknown[][] = [], answer = (rows: object[]) => (async (_user: string, work: (c: unknown) => Promise<unknown>) => work({ query: async (sql: string, values: unknown[]) => {
    if (sql.includes("owner_space_month")) { asked.push(values); return { rows }; }
    const { payment: _, ...plain } = row(); return { rows: sql.includes("b092_owner_units") ? [{ result: { rows: [plain] } }] : sql.includes("b092_owner_unit(") ? [{ result: { property: "範例小屋", space: "302", vacant: false, tenant: null, phone: null, startDate: "2026-01-01", endDate: null, rentMinor: "1200000", currency: "TWD", repairs: [], months: [{ month: "2026-12", status: "overdue", remainingMinor: null }] } }] : [] };
  } })) as never, v3 = async () => true, said = { unitId: U, roomId: null, month: "2026-12", state: "reported", day: "2026-12-26", today: false };
  const list = await ownerUnits(owner, { v3, transaction: answer([said]) }); assert.ok(list.state === "ready"); assert.deepEqual(list.rows[0].payment, { state: "reported", day: "2026-12-26", today: false }); assert.deepEqual(asked[0], [O, "owner_home_days", [P], null, null]);
  const one = await ownerUnit(owner, U, null, { v3, transaction: answer([said]) }); assert.ok(one.state === "ready"); assert.equal(one.unit.months[0].payment?.state, "reported"); assert.deepEqual(asked[1], [O, "owner_home_days", null, U, ["2026-12-01"]]);
  for (const rows of [[], [{ ...said, state: "unclear", day: null }], [{ ...said, state: "no_bill", day: null }], [{ ...said, unitId: R }]]) { const got = await ownerUnits(owner, { v3, transaction: answer(rows) }); assert.ok(got.state === "ready"); assert.ok(!("payment" in got.rows[0])); }
  const never = { query: async () => assert.fail("not asked") } as never; assert.equal((await paymentDays(never, { ...owner, kind: "staff" } as Session, { unitId: U }, null)).size, 0); assert.equal((await paymentDays(never, owner, { unitId: U }, [])).size, 0);
});

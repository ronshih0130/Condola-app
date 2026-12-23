import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { todayFitsV4, TodayV4 } from "../components/v4/today";
import { todayGroups } from "../components/v4/today-rules";
import type { TodayTurns } from "../lib/b3-today";
import { todayDate } from "../i18n/lanes/brand-v4-today";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const NOW = new Date("2026-12-22T02:00:00Z");
const session = { kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "陳安禾", email: "a@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian" } as unknown as Session;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const payment = (n: number, holder: "manager" | "tenant") => ({ id: uuid(n), rule: holder === "manager" ? "P1" : "P2", holder, step: "confirm_payment", since: "2026-12-20T00:00:00Z", sinceExact: true, timezone: "Asia/Taipei",
  amountMinor: 980000, currency: "TWD", paidOn: "2026-12-20", leaseId: uuid(900 + n), place: "永和中正路公寓 3C", tenantName: "張志明" });
const late = (n: number) => ({ leaseId: uuid(n), currency: "TWD", amountMinor: "950000", oldestDueDate: "2026-12-05", oldestMonth: 12, singleRentInvoice: true, dayNumber: 17, tenantName: "林家豪", place: `永和中正路公寓 3A-${n}`, reminderCount: null });
const repair = (n: number, holder: "manager" | "owner" | "vendor", step: string, extra: object = {}) => ({ ticketId: uuid(n), rule: "R2", holder, step, viewerCanAct: holder === "manager", since: "2026-12-20T00:00:00Z", sinceExact: true, timezone: "Asia/Taipei",
  place: "中和景平路套房 406", title: "冷氣不冷", why: null, dayNumber: 2, ...extra });
const rental = (n: number, kind: string) => ({ kind, targetKind: "unit", targetId: uuid(n), propertyId: uuid(1), place: `中和景平路套房 ${n}`, tenantName: kind === "vacant" ? null : "鄭俊宏", leaseId: uuid(500 + n), date: "2027-01-15", dayNumber: 21, rentMinor: null, rentCurrency: null, reason: kind === "early_vacancy" ? "declined" : null });
const ready = (extra: object = {}) => ({
  payments: { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }, { holder: "tenant", step: "re_report", count: 1 }], yourTurn: 1, mine: [payment(11, "manager")], others: [payment(12, "tenant")] },
  overdue: { state: "ready", count: 2, others: [late(21), late(22)] },
  bank: { state: "ready", count: 4, oldestMonth: "2026-11", since: "2026-11-28" }, monthClose: { state: "ready", row: { period: "2026-11", month: 11, owners: 2, since: "2026-12-01" } },
  repairs: { state: "ready", counts: [{ holder: "manager", step: "dispatch", canAct: true, count: 2 }, { holder: "owner", step: "approve_estimate", canAct: false, count: 1 }], yourTurn: 2,
    mine: [repair(31, "manager", "dispatch"), repair(32, "manager", "dispatch", { why: "declined" })], others: [repair(33, "owner", "approve_estimate")] },
  reply: { state: "ready", threads: 3, oldest: "2026-12-20T01:00:00Z" },
  rentals: { state: "ready", counts: { vacant: 1, renewalAsk: 1, earlyVacancy: 1 }, mine: [rental(43, "vacant"), rental(41, "renewal_ask"), rental(42, "early_vacancy")] },
  roomUnits: {}, snoozes: { state: "ready", today: "2026-12-22", matched: [] }, ...extra,
}) as unknown as TodayTurns;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (turns: TodayTurns, extra: Partial<Parameters<typeof TodayV4>[0]> = {}) =>
  renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayV4 session={session} turns={turns} query={{}} remind now={NOW} {...extra} /></AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const count = (text: string, part: string) => text.split(part).length - 1;
const groups = (turns: TodayTurns) => { const view = todayGroups(turns, { session, year: "2026", remind: true, wait: () => "2 天" }); assert.ok(view.state === "ready"); return view; };

test("four groups in the approved order; a late bill counts as the manager's, everything else keeps its count", () => {
  const view = groups(ready());
  assert.deepEqual(view.groups.map(group => [group.key, group.count, group.rows.map(row => row.kind)]), [
    ["money", 5, ["overdue", "overdue", "P1", "bank", "month-close"]], ["repairs", 2, ["repair-dispatch", "repair-dispatch"]],
    ["messages", 1, ["reply"]], ["leasing", 3, ["renewal_ask", "vacant", "early_vacancy"]]]);
  assert.equal(view.mineCount, 11);
  assert.equal(view.othersCount, 2);
  assert.deepEqual(view.others.map(line => [line.kind, line.wait]), [["P2", "等租客張志明重新回報"], ["repair-approve_estimate", "等屋主核准估價"]]);
});

test("the page: the date, one headline, three rows a group, one solid button, and no number that isn't known", () => {
  const page = html(ready());
  assert.match(page, /12 月 22 日，星期二<\/p><h1[^>]*>今天有 11 件事待你處理</);
  assert.equal(count(page, "b4-btn pri"), 1);
  assert.match(page, /<b>永和中正路公寓 3A-21<\/b><br\/><span class="b4-m">林家豪，NT\$9,500，<span class="b4-st danger">逾期 17 天/);
  assert.equal(count(page.split('data-testid="b4-today-repairs"')[0], "data-turn-kind"), 3);
  assert.match(page, />再看 2 件</);
  assert.match(page, /等待他人 <span class="b4-m num">2 件/);
  assert.match(page, /待你回覆<\/b><br\/><span class="b4-m">3 則，最久 2 天/);
});

test("each button goes where that work is done today, and a declined repair says so", () => {
  const rows = groups(ready()).groups.flatMap(group => group.rows);
  const go = (kind: string) => rows.filter(row => row.kind === kind).map(row => [row.action, row.href, row.detail]);
  assert.deepEqual(go("overdue")[0], ["提醒租客", `/m/rent/remind/${uuid(21)}`, "林家豪，NT$9,500"]);
  assert.deepEqual(go("P1")[0], ["去確認", "/m/payments", "張志明，已回報 NT$9,800"]);
  assert.deepEqual(go("bank")[0].slice(0, 2), ["去對帳", "/m/bank?month=2026-11"]);
  assert.deepEqual(go("repair-dispatch"), [["派工", `/m/tickets/${uuid(31)}`, "冷氣不冷，第 2 天"], ["重新派工", `/m/tickets/${uuid(32)}`, "冷氣不冷，廠商沒有接，第 2 天"]]);
  assert.deepEqual(go("renewal_ask")[0].slice(0, 2), ["記下意向", `/m/leases/${uuid(541)}/renewal`]);
  assert.deepEqual(go("vacant")[0], ["找新租客", `/m/units/${uuid(43)}/invite`, "待出租，空了 21 天"]);
  const without = todayGroups(ready(), { session, year: "2026", remind: false, wait: () => "" });
  assert.ok(without.state === "ready");
  assert.deepEqual([without.groups[0].rows[0].action, without.groups[0].rows[0].href], ["看租約", `/m/leases/${uuid(21)}`], "no reminder button where the company cannot send one");
});

test("only the rows the 3.0 page lets you put away offer it; a put-away row leaves its group and the total", () => {
  const rows = groups(ready()).groups.flatMap(group => group.rows);
  assert.deepEqual(rows.filter(row => row.snooze?.length).map(row => row.kind).sort(), ["bank", "early_vacancy", "month-close", "renewal_ask", "repair-dispatch", "repair-dispatch", "vacant"]);
  const opens = (page: string) => [...page.matchAll(/data-turn-kind="([^"]+)"><a[^>]*aria-haspopup="dialog"/g)].map(m => m[1]);
  const four = ready({ payments: { state: "off" }, overdue: { state: "off" } });
  assert.deepEqual(opens(html(four)), ["bank", "month-close", "repair-dispatch", "repair-dispatch", "renewal_ask", "vacant", "early_vacancy"], "a summary row that can be put away opens too; messages goes straight on");
  assert.ok(!opens(html({ ...four, snoozes: undefined } as TodayTurns)).includes("bank"));
  const hidden = ready({ snoozes: { state: "ready", today: "2026-12-22", matched: [{ key: `repair:${uuid(31)}`, until: "2026-12-23" }] } });
  const view = groups(hidden);
  assert.equal(view.mineCount, 10);
  assert.deepEqual(view.groups.find(group => group.key === "repairs")!.rows.map(row => row.key), [`repair:${uuid(32)}`]);
  assert.match(html(hidden), /已收起 1 件/);
});

test("a source that can't be read: its group says so, with a retry, and no total is given", () => {
  const page = html(ready({ repairs: { state: "unavailable" } }));
  assert.match(page, /today-headline">陳安禾早。</);
  assert.match(page, /b4-today-repairs.*維修目前無法載入，請再試一次。.*再試一次/);
  assert.doesNotMatch(page, /件事待你處理|等待他人 <span/);
  assert.match(page, /等待他人/);
});

test("more than the page reads: the rest is one link away; nothing to do is said plainly", () => {
  const view = groups(ready({ overdue: { state: "ready", count: 80, others: [late(21)] } }));
  assert.deepEqual(view.groups[0].all[0], { href: "/m/rent", count: 80 });
  const none = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, overdue: { state: "ready", count: 0, others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] }, roomUnits: {} } as unknown as TodayTurns;
  const page = html(none);
  assert.match(page, /今天沒有待你處理的事項。/);
  assert.equal(count(page, "b4-btn"), 0);
  assert.doesNotMatch(html(none, { signing: <p>待簽</p> }), /沒有待你處理/, "a lease waits for the viewer's signature");
  assert.match(html(none, { signing: <p>待簽</p> }), /出租與租約.*待簽/);
});

test("the month: confirmed and due, and no NT$0 as an achievement", () => {
  const month = (received: string) => html(ready(), { monthly: { month: 12, defaultCurrency: "TWD", rows: [{ currency: "TWD", due: "74250000", received }] } });
  assert.match(month("69470000"), /12 月帳單已確認繳款 <b class="num">NT\$694,700<\/b><\/span><span class="b4-m num">應繳 NT\$742,500/);
  assert.match(month("0"), /尚無已確認的繳款/);
});

test("setting up, off and unreadable stay in 3.0", () => {
  const setup = (extra: object) => ({ hasUnits: true, checklistOn: true, checklist: { completedAt: "2026-12-01", steps: [], total: 4, completed: 4 }, permissions: [], ...extra }) as never;
  assert.equal(todayFitsV4(session, ready(), setup({}), false), true);
  assert.equal(todayFitsV4(session, ready(), setup({ hasUnits: false }), false), false);
  assert.equal(todayFitsV4(session, ready(), setup({ checklist: { completedAt: null, steps: [{ index: 2, done: false }], total: 4, completed: 1 } }), false), false);
  assert.equal(todayFitsV4(session, ready(), undefined, true), false);
  for (const state of ["off", "unavailable"]) assert.equal(todayFitsV4(session, { payments: { state }, rentals: { state }, overdue: { state }, roomUnits: {} } as unknown as TodayTurns, undefined, false), false, state);
});

test("the date is Taipei's", () => {
  assert.equal(todayDate(new Date("2026-12-31T17:00:00Z"), "zh-TW"), "1 月 1 日，星期五");
});

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { todayFitsV4, TodayV4 } from "../components/v4/today";
import { todayGroups } from "../components/v4/today-rules";
import { readFileSync } from "node:fs";
import type { LeaseStepRow, TodayTurns } from "../lib/b3-today";
import type { OpenSigningRow } from "./esign/v3";
import { rowKey, todayRowHref } from "../lib/b3-today";
import { can, type PermKey } from "./perms";
import { todayDate } from "../i18n/lanes/brand-v4-today";
import { makeT } from "../i18n";
import { TodayPage } from "../components/v3/m/today/today";
import type { SetupProgress } from "./onboarding-progress";
import { setupChecklist } from "./onboarding-progress-rules";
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
  renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayV4 session={session} turns={turns} query={{}} now={NOW} {...extra} /></AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const count = (text: string, part: string) => text.split(part).length - 1;
const groups = (turns: TodayTurns, locale: "zh-TW" | "en" = "zh-TW") => { const view = todayGroups(turns, { session: { ...session, locale }, year: "2026", wait: () => "2 天" }); assert.ok(view.state === "ready"); return view; };

test("four groups in the approved order; a late bill counts as the manager's, everything else keeps its count", () => {
  const view = groups(ready());
  assert.deepEqual(view.groups.map(group => [group.key, group.count, group.rows.map(row => row.kind)]), [
    ["money", 5, ["overdue", "overdue", "P1", "bank", "month-close"]], ["repairs", 2, ["repair-dispatch", "repair-dispatch"]],
    ["messages", 1, ["reply"]], ["leasing", 3, ["renewal_ask", "vacant", "early_vacancy"]]]);
  assert.equal(view.mineCount, 11);
  assert.equal(view.othersCount, 2);
  assert.deepEqual(view.others.map(line => [line.kind, line.wait]), [["P2", "等租客張志明重新回報"], ["repair-approve_estimate", "等屋主核准估價，第\u00a02\u00a0天"]]);
});

test("the page: the date, one headline, three rows a group, one solid button, and no number that isn't known", () => {
  const page = html(ready());
  assert.match(page, /12 月 22 日，星期二<\/p><h1[^>]*>今天有 11 件事待你處理</);
  assert.equal(count(page, "b4-btn pri"), 1);
  assert.match(page, /<b>永和中正路公寓 3A-21<\/b><br\/><span class="b4-m">林家豪，12 月帳單 NT\$9,500，<span class="b4-st danger">逾期 17 天/);
  assert.equal(count(page.split('data-testid="b4-today-repairs"')[0], "data-turn-kind"), 3);
  assert.match(page, />再看 2 件</);
  assert.match(page, /等待他人 <span class="b4-m num">2 件/);
  assert.match(page, /待你回覆<\/b><br\/><span class="b4-m">3 則，最久 2 天/);
});

test("each button goes where that work is done today, and a declined repair says so", () => {
  const rows = groups(ready()).groups.flatMap(group => group.rows);
  const go = (kind: string) => rows.filter(row => row.kind === kind).map(row => [row.action, row.href, row.detail]);
  assert.deepEqual(go("overdue")[0], ["看租約", `/m/leases/${uuid(21)}`, "林家豪，12 月帳單 NT$9,500"], "no reminder is offered while the app cannot send one by hand");
  const several = groups(ready({ overdue: { state: "ready", count: 1, others: [{ ...late(21), singleRentInvoice: false }] } })).groups[0].rows[0];
  assert.equal(several.detail, "林家豪，NT$9,500", "more than one bill, or more than rent on it: the reader doesn't say whose month");
  assert.deepEqual(go("P1")[0], ["去確認", "/m/payments?tab=yours", "張志明，已回報 NT$9,800"]);
  assert.deepEqual(go("bank")[0].slice(0, 2), ["去對帳", "/m/bank?month=2026-11"]);
  assert.deepEqual(go("repair-dispatch"), [["派工", `/m/tickets/${uuid(31)}`, "冷氣不冷，待派工，第\u00a02\u00a0天"], ["重新派工", `/m/tickets/${uuid(32)}`, "冷氣不冷，廠商未接此案，第\u00a02\u00a0天"]]);
  assert.deepEqual(go("renewal_ask")[0].slice(0, 2), ["記下意向", `/m/leases/${uuid(541)}/renewal`]);
  assert.deepEqual(go("vacant")[0], ["找新租客", `/m/units/${uuid(43)}/invite`, "待出租，空了 21 天"]);
});

const signing = (n: number, patch: Partial<OpenSigningRow> = {}): OpenSigningRow => ({ leaseId: uuid(600 + n), versionId: uuid(700 + n), place: `永和中正路公寓 5${n}`, tenantName: "陳怡君", signBy: "2026-12-26T16:00:00.000Z",
  timezone: "Asia/Taipei", mine: false, companySigner: null, missing: [{ role: "tenant", name: "陳怡君" }], ...patch });
const step = (kind: LeaseStepRow["kind"], n: number, patch: Partial<LeaseStepRow> = {}): LeaseStepRow => ({ kind, leaseId: kind === "create" ? null : uuid(800 + n), targetId: kind === "create" ? uuid(850 + n) : null, contactId: uuid(870 + n),
  name: "黃冠宇", place: `永和中正路公寓 6${n}`, room: kind === "create" ? "6A" : null, lapsed: false, since: "2026-12-18T00:00:00Z", signingOpen: false, ...patch });

test("the steps to a signed lease stand in 出租與租約, the company's own signature first, and count once", () => {
  const view = groups(ready({ signings: { state: "ready", rows: [signing(1, { mine: true, companySigner: "陳安禾" }), signing(2)] },
    leaseSteps: { state: "ready", rows: [step("sign", 1), step("invite", 2, { lapsed: true }), step("create", 3), step("join", 4)] } }));
  const leasing = view.groups.find(group => group.key === "leasing")!;
  assert.deepEqual(leasing.rows.map(row => row.kind), ["sign-company", "renewal_ask", "vacant", "early_vacancy", "lease-create", "lease-invite", "lease-sign"]);
  assert.equal(leasing.count, 7);
  assert.equal(view.groups.find(group => group.key === "repairs")!.count, 2, "no other group takes them");
  assert.equal(view.mineCount, 15);
  assert.equal(view.groups.reduce((sum, group) => sum + group.count, 0), view.mineCount);
  const row = (kind: string) => { const r = leasing.rows.find(x => x.kind === kind)!; return [r.title, r.detail, r.action, r.href]; };
  assert.deepEqual(row("sign-company"), ["永和中正路公寓 51", "陳怡君，簽署期限 12/26（六）", "代表公司簽署", `/m/leases/${uuid(601)}/esign`]);
  assert.deepEqual(row("lease-create"), ["永和中正路公寓 63", "黃冠宇已加入，6A", "建立租約", `/m/leases/new?roomId=${uuid(853)}&tenantId=${uuid(873)}`]);
  assert.deepEqual(row("lease-invite"), ["永和中正路公寓 62", "黃冠宇的邀請已失效", "邀請租客", `/m/leases/${uuid(802)}#tenant-invite`]);
  assert.deepEqual(row("lease-sign"), ["永和中正路公寓 61", "黃冠宇已加入，尚未簽約", "簽約", `/m/leases/${uuid(801)}#lease-signing`]);
  assert.deepEqual(view.others.map(line => [line.kind, line.wait]).slice(-3), [["lease-join", "待黃冠宇加入"], ["signing", "等待陳怡君簽署"], ["repair-approve_estimate", "等屋主核准估價，第\u00a02\u00a0天"]]);
  assert.equal(view.othersCount, 4);
});

test("a reported payment opens its own bill for who may record it", () => {
  const bill = { month: "2026-12", only: true }, turns = ready({ payments: { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }], yourTurn: 1, mine: [{ ...payment(11, "manager"), bill }], others: [] } });
  const href = (who: Session) => { const view = todayGroups(turns, { session: who, year: "2026", wait: () => "" }); assert.ok(view.state === "ready"); return view.groups[0].rows.find(row => row.kind === "P1")!.href; };
  assert.equal(href(session), todayRowHref({ type: "payment", row: { ...payment(11, "manager"), bill } } as never, {}, true));
  assert.equal(href({ ...session, role: "manager" } as Session), todayRowHref({ type: "payment", row: { ...payment(11, "manager"), bill } } as never, {}, can("manager", "pay.record")));
});

test("the route: 4.0 only with the company's switch on and rows to group; otherwise the 3.0 page, with the same answers", () => {
  const page = readFileSync("src/app/m/page.tsx", "utf8");
  assert.match(page, /if \(await pageBrandV4\(session\.orgId\) && todayFitsV4\(session, all, steps\)\) return <TodayV4 /); assert.match(page, /return <TodayV4 [^;]*setup=\{steps\} unread=\{setupFailed\}/);
  assert.equal(page.match(/readTodayPage\(/g)?.length, 1, "nothing more is read");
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
  assert.match(html(hidden), /已收起 1 件/); assert.doesNotMatch(html(hidden), /已暫時收合/, "there is still something to do");
});

test("everything put away: the line under the heading says so, but not when something couldn't be read", () => {
  const away = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, overdue: { state: "ready", count: 0, others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] }, repairs: { state: "ready", counts: [{ holder: "manager", step: "dispatch", canAct: true, count: 1 }], yourTurn: 1, mine: [repair(31, "manager", "dispatch")], others: [] },
    snoozes: { state: "ready", today: "2026-12-22", matched: [{ key: `repair:${uuid(31)}`, until: "2026-12-23" }] }, roomUnits: {} } as unknown as TodayTurns;
  const page = html(away); assert.deepEqual([groups(away).mineCount, groups(away).collapsed.length], [0, 1]);
  assert.match(page, /today-headline">陳安禾早。<\/h1><p class="b4-m" data-testid="today-all-snoozed">待你處理的事項已暫時收合。<\/p>/); assert.match(page, /已收起 1 件/); assert.doesNotMatch(page, /今天沒有待你處理的事項/);
  assert.doesNotMatch(html({ ...away, rentals: { state: "unavailable" } } as unknown as TodayTurns), /已暫時收合/); assert.doesNotMatch(html(away, { unread: true }), /已暫時收合/);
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
  assert.deepEqual(view.groups[0].all, [{ href: "/m/rent", name: "收款", count: 80 }], "only the kind that is cut short");
  assert.match(html(ready({ overdue: { state: "ready", count: 80, others: [late(21)] } })), />看全部 80 件</);
  const many = ready({ leaseSteps: { state: "ready", rows: Array.from({ length: 57 }, (_, n) => step("invite", 100 + n)) }, rentals: { state: "ready", counts: { vacant: 60, renewalAsk: 70, earlyVacancy: 0 }, mine: [rental(43, "vacant"), rental(41, "renewal_ask")] } });
  const leasing = groups(many).groups.find(group => group.key === "leasing")!;
  assert.deepEqual([leasing.count, leasing.rows.length, ...leasing.rows.slice(0, 3).map(row => row.kind)], [187, 59, "renewal_ask", "vacant", "lease-invite"], "57 invitations push nothing out");
  assert.match(html(many), />詢問續約意願・看全部 70 件<\/a><a[^>]*>找新租客・看全部 60 件</);
  const none = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, overdue: { state: "ready", count: 0, others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] }, roomUnits: {} } as unknown as TodayTurns;
  const page = html(none);
  assert.match(page, /今天沒有待你處理的事項。/);
  assert.equal(count(page, "b4-btn"), 0);
});

test("等待他人 keeps every row that was read when many bills are late, and links to the whole lists", () => {
  const owners = (n: number) => ({ state: "ready", counts: [{ holder: "owner", step: "approve_estimate", canAct: false, count: n }], yourTurn: 0, mine: [], others: Array.from({ length: Math.min(n, 50) }, (_, i) => repair(300 + i, "owner", "approve_estimate")) });
  const lates = { state: "ready", count: 50, others: Array.from({ length: 50 }, (_, i) => late(100 + i)) }, off = { state: "off" };
  const few = groups(ready({ payments: off, overdue: lates, repairs: owners(3) }));
  assert.deepEqual([few.othersCount, few.others.length, few.othersAll], [3, 3, []]);
  const many = ready({ payments: off, overdue: lates, repairs: owners(60) }), view = groups(many);
  assert.deepEqual([view.othersCount, view.others.length, view.othersAll], [60, 50, [{ href: "/m/tickets", name: "維修", count: 60 }]]);
  assert.match(html(many), />看全部 60 件<\/a><\/details>/);
});

test("a role that may not open leases keeps the 3.0 link to the bill", () => {
  const first = (...keys: string[]) => { const who = { ...session, customRole: { nativeRole: "admin", orgId: "org", userId: "user", sessionId: "session", keys: ["dash.view", "pay.record", ...keys] } } as unknown as Session;
    const view = todayGroups(ready(), { session: who, year: "2026", wait: () => "" }); assert.ok(view.state === "ready"); return view.groups[0].rows[0]; };
  assert.equal(first("props.view").href, `/m/leases/${uuid(21)}`);
  const row = first();
  assert.deepEqual([row.kind, row.href, row.action, row.facts], ["overdue", todayRowHref({ type: "overdue", row: late(21) } as never, {}), undefined, undefined]);
});

test("the panel's words: whole sentences, nothing said twice, and the linked list's own number after a snooze", () => {
  const status = (turns: TodayTurns, kind: string, locale = "zh-TW") => { const view = todayGroups(turns, { session: { ...session, locale } as Session, year: "2026", wait: () => "" }); assert.ok(view.state === "ready");
    const row = view.groups.flatMap(group => group.rows).find(entry => entry.kind === kind)!; return [row.detail, row.facts!.at(-1)![1]]; };
  assert.deepEqual(status(ready(), "vacant"), ["待出租，空了 21 天", "待出租，空了 21 天"]);
  assert.deepEqual(status(ready(), "vacant", "en"), ["Vacant for 21 days", "Vacant for 21 days"]);
  assert.match(status(ready(), "renewal_ask")[0], /^鄭俊宏，租約 .* 到期$/);
  assert.doesNotMatch(status(ready(), "renewal_ask")[1], /鄭俊宏/);
  const unshared = ready({ repairs: { state: "ready", counts: [{ holder: "manager", step: "dispatch", canAct: true, count: 1 }], yourTurn: 1, mine: [repair(31, "manager", "dispatch", { why: "unshared" })], others: [] } });
  const [detail, panel] = status(unshared, "repair-dispatch");
  const share = groups(unshared).groups.flatMap(group => group.rows).find(row => row.kind === "repair-dispatch");
  assert.equal(share?.action, "確認分享內容", "not 「派工」 a second time"); assert.match(share?.href ?? "", /^\/m\/tickets\/[^?]+\?sheet=sharing$/, "the same form as from 維修");
  assert.match(detail, /^冷氣不冷，第\u00a02\u00a0天。[^，]+。$/); assert.match(panel, /^第\u00a02\u00a0天。[^，]+。$/);
  const cut = ready({ rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 70, earlyVacancy: 0 }, mine: [rental(41, "renewal_ask"), rental(42, "renewal_ask")] }, snoozes: { state: "ready", today: "2026-12-22", matched: [{ key: rowKey({ type: "rental", row: rental(42, "renewal_ask") } as never), until: "2026-12-23" }] } });
  const leasing = groups(cut).groups.find(group => group.key === "leasing")!;
  assert.deepEqual([leasing.count, leasing.rows.length, leasing.all.map(entry => entry.count)], [69, 1, [70]]);
});

test("a repair says where it stands, in the row and in its panel, and how long it waits on somebody else", () => {
  const one = (holder: "manager" | "owner" | "vendor", step: string, extra: object = {}, locale: "zh-TW" | "en" = "zh-TW") => {
    const row = repair(31, holder, step, extra), mine = row.viewerCanAct;
    const view = groups(ready({ repairs: { state: "ready", counts: [{ holder, step, canAct: mine, count: 1 }], yourTurn: mine ? 1 : 0, mine: mine ? [row] : [], others: mine ? [] : [row] } }), locale);
    const line = mine ? view.groups.find(group => group.key === "repairs")!.rows[0] : view.others.find(entry => entry.kind.startsWith("repair-"))!;
    return [line.detail, line.wait ?? line.facts!.at(-1)![1]];
  };
  assert.deepEqual(one("manager", "dispatch"), ["冷氣不冷，待派工，第\u00a02\u00a0天", "待派工，第\u00a02\u00a0天"]);
  assert.deepEqual(one("manager", "dispatch", { dayNumber: null }), ["冷氣不冷，待派工", "待派工"], "no start that is certain: no number of days, but still a state");
  assert.deepEqual(one("manager", "in_progress", { dayNumber: null }), ["冷氣不冷，處理中", "處理中"]);
  assert.deepEqual(one("manager", "confirm_cost"), ["冷氣不冷，費用待核對，第\u00a02\u00a0天", "費用待核對，第\u00a02\u00a0天"]);
  assert.deepEqual(one("manager", "re_estimate"), ["冷氣不冷，待重新估價，第\u00a02\u00a0天", "待重新估價，第\u00a02\u00a0天"]);
  assert.deepEqual(one("manager", "dispatch", { why: "declined" }), ["冷氣不冷，廠商未接此案，第\u00a02\u00a0天", "廠商未接此案，第\u00a02\u00a0天"], "the reason is the state");
  assert.deepEqual(one("vendor", "do_repair", { dayNumber: 3 }), ["冷氣不冷", "等廠商到場維修，第\u00a03\u00a0天"]);
  assert.deepEqual(one("vendor", "do_repair", { dayNumber: null }), ["冷氣不冷", "等廠商到場維修"]);
  assert.deepEqual(one("owner", "approve_estimate", {}, "en"), ["冷氣不冷", "Waiting for the owner to approve the estimate, day\u00a02"]);
});

test("the panel of a repair names its tenant, when there is one", () => {
  const panel = (extra: object) => {
    const view = groups(ready({ repairs: { state: "ready", counts: [{ holder: "manager", step: "dispatch", canAct: true, count: 1 }], yourTurn: 1, mine: [repair(31, "manager", "dispatch", extra)], others: [] } }));
    const row = view.groups.find(group => group.key === "repairs")!.rows[0];
    return [row.detail, row.facts!.map(([name, value]) => `${name} ${value}`)];
  };
  const line = "冷氣不冷，待派工，第\u00a02\u00a0天", state = "狀態 待派工，第\u00a02\u00a0天";
  assert.deepEqual(panel({ tenant: "王小明" }), [line, ["房間 中和景平路套房 406", "租客 王小明", state]], "in the panel only, never in the row");
  assert.deepEqual(panel({}), [line, ["房間 中和景平路套房 406", state]]);
  const waiting = ready({ repairs: { state: "ready", counts: [{ holder: "vendor", step: "do_repair", canAct: false, count: 1 }], yourTurn: 0, mine: [], others: [repair(33, "vendor", "do_repair", { tenant: "王小明" })] } });
  assert.match(html(waiting), /等廠商到場維修/); assert.doesNotMatch(html(waiting), /王小明/, "a row that waits for somebody else names no tenant");
  assert.doesNotMatch(JSON.stringify(groups(waiting)), /王小明/, "and doesn't send the name to the browser");
});

test("the month: confirmed and due, and no NT$0 as an achievement", () => {
  const month = (received: string) => html(ready(), { monthly: { month: 12, defaultCurrency: "TWD", rows: [{ currency: "TWD", due: "74250000", received }] } });
  assert.match(month("69470000"), /12 月帳單已確認繳款 <b class="num">NT\$694,700<\/b><\/span><span class="b4-m num">應繳 NT\$742,500/);
  assert.match(month("0"), /尚無已確認的繳款/);
});

// hub wave6 `f-*` (N1): steps, links, rights and the number still left are those of 3.0 (MGT-54-AC8 to AC10, MGT-210).
const nothing = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, overdue: { state: "ready", count: 0, others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] }, roomUnits: {} } as unknown as TodayTurns;
const every = (state: "off" | "unavailable") => ({ payments: { state }, rentals: { state }, overdue: { state }, roomUnits: {} }) as unknown as TodayTurns;
/** `n` steps done, as the server hands them over. */
const setupAt = (n: number, o: { completedAt?: string; rights?: (key: PermKey) => boolean; extra?: object } = {}) => { const rights = o.rights ?? (() => true);
  return { step: Math.min(n, 4), checklistOn: true, hasUnits: n > 0, inviteMode: "lease", inviteHref: "/m/tenants?invite=lease-1", unmappedEntryOk: true, customAuthority: false, v3: true, tenantJoined: n > 3,
    permissions: (["props.edit", "props.view", "leases.edit", "settings.edit", "tenants.contact"] as PermKey[]).filter(rights), checklist: setupChecklist([n > 0, n > 1, n > 2, n > 3] as never, o.completedAt ?? null, rights, true), ...o.extra } as unknown as SetupProgress; };
const solid = (page: string) => [...page.matchAll(/class="b4-btn pri[^"]*"[^>]* href="([^"]*)"[^>]*>([^<]*)</g)].map(m => [m[2], m[1].replaceAll("&amp;", "&")]);

test("setting up, nothing else to do: the steps as a list, the number left, and the next step's one button", () => {
  const at = (n: number) => { assert.equal(todayFitsV4(session, nothing, setupAt(n)), true); return html(nothing, { setup: setupAt(n) }); };
  const zero = at(0);
  assert.match(zero, /today-headline">陳安禾，還有 4 個設定步驟尚未完成。/); assert.match(zero, /開始使用 <span class="b4-m">0／4</);
  // A computer imports, a phone adds one property; the width shows one of the two.
  assert.deepEqual(solid(zero), [["匯入物件與租約", "/m/import"], ["新增物件", "/m/properties/new"]]); assert.match(zero, /手動新增<.*先看看範例公司<.*匯入多筆請用電腦開啟租多啦。/);
  assert.deepEqual([1, 2, 3].map(n => solid(at(n))), [[["建立租約", "/m/leases/new"]], [["邀請租客", "/m/tenants?invite=lease-1"]], [["邀請租客", "/m/tenants?invite=lease-1"]]]);
  const three = at(3); assert.match(three, /還有 1 個設定步驟/); assert.equal(count(three, 'class="dn"'), 3); assert.equal(count(three, 'aria-current="step"'), 1); assert.match(three, /租客加入<br\/><span class="b4-m">等租客用邀請加入/);
  assert.doesNotMatch(at(2), /等租客用邀請加入|今天沒有待你處理|b4-steps/);
  // No name: the same sentence without it.
  assert.match(renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayV4 session={{ ...session, name: " " }} turns={nothing} setup={setupAt(2)} query={{}} now={NOW} /></AppRouterContext.Provider>), /today-headline">還有 2 個設定步驟尚未完成。/);
});

test("setting up: the same steps, links and number as the 3.0 page, for each step and right", () => {
  const links = (page: string, from: string) => [...page.slice(page.indexOf(from)).matchAll(/href="([^"]*)"/g)].map(m => m[1]).sort();
  for (const n of [0, 1, 2, 3]) for (const rights of [() => true, (key: PermKey) => key !== "props.edit", (key: PermKey) => key !== "leases.edit"]) {
    const setup = setupAt(n, { rights }), props = { session, turns: nothing, setup, query: {}, now: NOW };
    if (!setup.checklist!.steps.some(step => !step.done)) continue;
    const old = renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayPage {...props} /></AppRouterContext.Provider>).replaceAll("<!-- -->", ""), next = html(nothing, { setup });
    const name = (page: string) => page.match(/today-headline">([^<]*)</)![1], at = `${n} done, ${setup.permissions}`;
    assert.equal(name(next), name(old), at); assert.deepEqual(links(next, "live-onboarding"), links(old, "live-onboarding"), at); assert.equal(count(next, "aria-current"), count(old, "aria-current"), at);
    for (const step of setup.checklist!.steps) assert.ok(next.includes(makeT("zh-TW")(step.key)), at);
  }
});

test("setting up: a lease that waits for a signature stands above the steps, mine first, and the others are not folded", () => {
  const turns = { ...nothing, signings: { state: "ready", rows: [signing(2), signing(1, { mine: true, companySigner: "陳安禾" })] } } as TodayTurns, page = html(turns, { setup: setupAt(2) });
  assert.match(page, /還有 2 個設定步驟/); assert.ok(page.indexOf('data-turn-kind="sign-company"') > 0);
  assert.ok(page.indexOf('data-turn-kind="sign-company"') < page.indexOf("等待他人")); assert.ok(page.indexOf('data-turn-kind="signing"') < page.indexOf("live-onboarding")); assert.doesNotMatch(page, /<details/);
  assert.deepEqual(solid(page).map(([name]) => name), ["邀請租客"], "one solid button");
  assert.match(html(turns, { setup: setupAt(2), unread: true }), /data-missing-source="setup"/);
});

test("setting up, with work to do: the steps are one strip above the groups, and theirs is the solid button", () => {
  const page = html(ready(), { setup: setupAt(3) });
  assert.match(page, /today-headline">今天有 \d+ 件事待你處理/); assert.match(page, /<ol class="b4-steps" role="list"><li class="dn">新增物件<\/li>/); assert.match(page, /<\/ol><p class="b4-m b4-setup-wait">等租客用邀請加入<\/p>/); assert.doesNotMatch(page, /b4-setup-no/);
  assert.ok(page.indexOf("live-onboarding") < page.indexOf("b4-today-money")); assert.deepEqual(solid(page).map(([name]) => name), ["邀請租客"]);
  // Nobody has a button for the next step: the first row keeps it.
  const without = setupAt(1, { extra: { permissions: [] } }); assert.deepEqual(solid(html(ready(), { setup: without })).length, 1); assert.ok(html(ready(), { setup: without }).includes("live-onboarding"));
  assert.equal(solid(html(ready())).length, 1);
});

test("finished: one folded line at the end of the page; other roles have no list", () => {
  const page = html(nothing, { setup: setupAt(4, { completedAt: "2026-12-01T00:00:00Z" }), monthly: { month: 12, defaultCurrency: "TWD", rows: [{ currency: "TWD", due: "74250000", received: "0" }] } });
  assert.match(page, /今天沒有待你處理的事項。/); assert.match(page, /<details class="b4-fold b4-setup-done"[^>]*><summary><span><b>設定完成<\/b><br\/><span class="b4-m">第一位租客已加入，清單先收起來/);
  assert.ok(page.indexOf("設定完成") > page.indexOf("confirmed-bills")); assert.equal(count(page, 'class="dn"'), 4); assert.equal(solid(page).length, 0);
  // Every folded line shows that it opens.
  for (const [at, folds] of [[page, 1], [html(ready(), { setup: setupAt(4, { completedAt: "2026-12-01T00:00:00Z" }) }), 2]] as const) { assert.equal(count(at, "<details"), folds); assert.equal(count(at, '<path d="M9 6l6 6-6 6"></path></svg></summary>'), folds); }
  const page2 = renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayV4 session={{ ...session, role: "accountant" } as unknown as Session} turns={nothing} setup={setupAt(2)} query={{}} now={NOW} /></AppRouterContext.Provider>); assert.doesNotMatch(page2, /live-onboarding|設定步驟/);
});

test("今天 can't be read: no number, never 'nothing to do', and the steps stay when they were read", () => {
  for (const [turns, extra] of [[every("unavailable"), {}], [nothing, { unread: true }]] as const) {
    const page = html(turns, extra); assert.match(page, /today-headline">陳安禾早。/); assert.match(page, /today-failure"[^>]*><div><p class="b4-say">待辦暫時讀不到。<\/p><p class="b4-m">你的資料均已保留，請稍後再試。<\/p><\/div><button[^>]*>再試一次</); assert.doesNotMatch(page, /沒有待你處理|件事待你處理/);
  }
  assert.match(renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayV4 session={{ ...session, environment: "sandbox" } as Session} turns={every("unavailable")} query={{}} now={NOW} /></AppRouterContext.Provider>), /today-supporting.*today-failure/, "a test company says so here too");
  const both = html(every("unavailable"), { setup: setupAt(2) }); assert.ok(both.indexOf("live-onboarding") > 0 && both.indexOf("live-onboarding") < both.indexOf("today-failure")); assert.match(both, /b4-steps/);
  const month = html(every("unavailable"), { monthlyFailed: true, setup: setupAt(4, { completedAt: "2026-12-01T00:00:00Z" }) }); assert.match(month, /data-missing-source="monthly"/); assert.match(month, /設定完成/);
  const failed = html(ready(), { unread: true });
  assert.match(failed, /data-missing-source="setup"[^>]*><p[^>]*>目前無法載入，請再試一次。/);
  assert.doesNotMatch(failed, /件事待你處理|等待他人 <span/);
});

test("still 3.0: no list of steps and no unit, and a 今天 with nothing this person may see", () => {
  assert.equal(todayFitsV4(session, ready(), setupAt(0, { extra: { checklistOn: false, checklist: null } })), false);
  assert.equal(todayFitsV4(session, ready(), setupAt(4, { completedAt: "2026-12-01T00:00:00Z", extra: { hasUnits: false } })), false);
  assert.equal(todayFitsV4(session, every("off"), undefined), false); assert.equal(todayFitsV4(session, every("off"), setupAt(1)), true, "the steps are there");
  for (const setup of [undefined, setupAt(0), setupAt(4, { completedAt: "2026-12-01T00:00:00Z" })]) { assert.equal(todayFitsV4(session, ready(), setup), true); assert.equal(todayFitsV4(session, every("unavailable"), setup), true); }
});

test("the date is Taipei's", () => {
  assert.equal(todayDate(new Date("2026-12-31T17:00:00Z"), "zh-TW"), "1 月 1 日，星期五");
});

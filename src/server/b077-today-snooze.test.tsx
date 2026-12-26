import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { TodayPage, snoozedRows } from "../components/v3/m/today/today";
import { brandV3SnoozeCopy } from "../i18n/lanes/brand-v3";
import { rowKey, todayOverview, type TodayRow, type TodayTurns } from "../lib/b3-today";
import { addDays, nextMonday, returnLabel, SNOOZE_KEY, snoozeChoices, snoozeFacts, snoozable } from "../lib/b077-today-snooze";
import { clearTodaySnooze, parseSnoozeList, readTodaySnoozes, saveTodaySnooze, snoozeCandidates, snoozeFactDigest } from "./b077-today-snooze";
import * as capped from "./read-capped-json";
import { readTodayTurns } from "./today-v3";
import type { PaymentTurnMatter, StaffPaymentTurns } from "./b3-payment-turns";
import type { RentalTurnRow, StaffRentalTurns } from "./b3-rental-turns";
import type { StaffOverdueTurns } from "./b3-overdue-turns";
import type { RepairMatter } from "./b3-repair-turns";
import type { TodayRepairRow, TodayRepairs } from "./b3-today-repairs";
import type { Session } from "./types";
import { appReact, launchMountedBrowser } from "./mounted-browser";
Object.assign(globalThis, { React });

// B-077 / MGT-142-AC1…AC9 今天「稍後再說」 (design note r3.1). Synthetic fixtures only; no DB, nothing outbound.
const read = (p: string) => readFileSync(p, "utf8");
const T = "2026-11-21"; // a Saturday, the org's today in these fixtures
const NOW = new Date("2026-11-21T02:00:00Z");
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session: Session = { kind: "staff", role: "admin", orgId: uid(9001), liveOrgId: uid(9001), userId: uid(9002), sessionId: uid(9003), name: "王怡君",
  email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
function payment(n: number, rule: "P1" | "P2" = "P1"): PaymentTurnMatter {
  return { id: uid(n), rule, holder: rule === "P1" ? "manager" : "tenant", step: rule === "P1" ? "confirm_payment" : "re_report", since: "2026-11-12T00:00:00Z",
    sinceExact: true, timezone: "Asia/Taipei", amountMinor: 1200000, currency: "TWD", paidOn: "2026-11-11", leaseId: uid(n + 500), place: "民生 3F 房間 A", tenantName: "王小明" };
}
function rental(kind: RentalTurnRow["kind"], n: number, date: string | null = "2026-12-31"): RentalTurnRow {
  return { kind, targetKind: "room", targetId: uid(n), propertyId: uid(9100), place: `松仁匯 7F ${n}`, tenantName: kind === "vacant" ? null : "陳先生",
    leaseId: kind === "vacant" ? null : uid(n + 1000), date, dayNumber: 10, rentMinor: null, rentCurrency: null, reason: kind === "early_vacancy" ? "declined" : null };
}
function repair(n: number, step: RepairMatter["step"] = "dispatch", extra: Partial<TodayRepairRow> = {}): TodayRepairRow {
  return { ticketId: uid(n), rule: "R6", holder: "manager", step, viewerCanAct: true, since: "2026-11-10T00:00:00Z", sinceExact: false, timezone: "Asia/Taipei",
    place: "信義路 2 樓", title: "浴室天花板滴水", why: null, dayNumber: null, ...extra };
}
function repairs(mine: TodayRepairRow[], others: TodayRepairRow[] = []): TodayRepairs {
  const counts = new Map<string, { holder: RepairMatter["holder"]; step: RepairMatter["step"]; canAct: boolean; count: number }>();
  for (const row of [...mine, ...others]) {
    const key = `${row.holder}:${row.step}:${row.viewerCanAct}`;
    const current = counts.get(key) ?? { holder: row.holder, step: row.step, canAct: row.viewerCanAct, count: 0 };
    current.count++; counts.set(key, current);
  }
  return { state: "ready", counts: [...counts.values()], yourTurn: mine.length, mine, others };
}
const payments: StaffPaymentTurns = { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }, { holder: "tenant", step: "re_report", count: 1 }],
  yourTurn: 1, mine: [payment(1)], others: [payment(2, "P2")] };
function rentalsOf(mine: RentalTurnRow[]): StaffRentalTurns {
  return { state: "ready", counts: { vacant: mine.filter(r => r.kind === "vacant").length, renewalAsk: mine.filter(r => r.kind === "renewal_ask").length,
    earlyVacancy: mine.filter(r => r.kind === "early_vacancy").length }, mine };
}
const noOverdue: StaffOverdueTurns = { state: "ready", count: 0, others: [] };
const bank = { state: "ready" as const, count: 3, oldestMonth: "2026-10", since: "2026-10-28" };
const monthClose = { state: "ready" as const, row: { period: "2026-10", month: 10, owners: 2, since: "2026-11-01" } };
const reply = { state: "ready" as const, threads: 2, oldest: "2026-11-20T00:00:00Z" };
const roomUnits = (rows: RentalTurnRow[]) => Object.fromEntries(rows.map(r => [r.targetId, uid(9200)]));
const R = { vacant: rental("vacant", 11, "2026-11-01"), renewal: rental("renewal_ask", 12, "2026-12-31"), early: rental("early_vacancy", 13, "2026-11-25") };
const full = (): TodayTurns => ({ payments, rentals: rentalsOf([R.vacant, R.renewal, R.early]), overdue: noOverdue, repairs: repairs([repair(21)], [repair(22, "approve_estimate", { holder: "owner", viewerCanAct: false })]),
  bank, monthClose, reply, roomUnits: roomUnits([R.vacant, R.renewal, R.early]) });
const item = {
  payment: { type: "payment", row: payment(1) } as TodayRow, reply: { type: "reply", row: { threads: 2, oldest: null } } as TodayRow,
  bank: { type: "bank", row: { count: 3, oldestMonth: "2026-10", since: "2026-10-28" } } as TodayRow,
  monthClose: { type: "monthClose", row: monthClose.row } as TodayRow, repair: { type: "repair", row: repair(21) } as TodayRow,
  vacant: { type: "rental", row: R.vacant } as TodayRow, renewal: { type: "rental", row: R.renewal } as TodayRow,
};
const ready = (matched: { key: string; until: string }[], today: string | null = T) => ({ state: "ready" as const, today, matched });
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const render = (turns: TodayTurns) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>
  <TodayPage session={session} turns={turns} query={{}} now={NOW} /></AppRouterContext.Provider>);
const text = (html: string) => html.replace(/<[^>]+>/g, "");

test("MGT-142-AC1/AC5/AC8, AC9 Q50/Q51: choices per row; never a payment report or 待你回覆", () => {
  assert.deepEqual(snoozeChoices(item.payment, T), []);
  assert.deepEqual(snoozeChoices(item.reply, T), []);
  assert.deepEqual(snoozeChoices({ type: "overdue", row: {} } as unknown as TodayRow, T), []);
  assert.deepEqual(snoozeChoices({ type: "repair", row: repair(23, "dispatch", { viewerCanAct: false }) }, T), [], "等別人 repair");
  for (const x of [item.repair, item.vacant, item.bank, item.monthClose]) assert.deepEqual(snoozeChoices(x, T), ["tomorrow", "monday"], x.type);
  const dated = (date: string) => ({ type: "rental", row: rental("renewal_ask", 30, date) }) as TodayRow;
  assert.deepEqual(snoozeChoices(dated(addDays(T, 8)), T), ["tomorrow", "monday", "before_due"], "8 days away: offered (AC9 Q51)");
  assert.deepEqual(snoozeChoices(dated(addDays(T, 7)), T), ["tomorrow", "monday"], "7 days away: not offered");
  assert.deepEqual(snoozeChoices(dated(addDays(T, 30)), null), ["tomorrow", "monday"], "today unknown: never 到期前 7 天");
  assert.deepEqual(snoozeChoices({ type: "rental", row: rental("early_vacancy", 31, addDays(T, 9)) }, T), ["tomorrow", "monday", "before_due"]);
  assert.equal(SNOOZE_KEY.test("reply"), false); assert.equal(SNOOZE_KEY.test(`payment:${uid(1)}`), false); assert.equal(SNOOZE_KEY.test("bank"), true);
});

test("MGT-142-AC9 Q47: return text is 明天回來 / 下週一回來 / {M}/{D} 回來 against the org's today", () => {
  assert.equal(nextMonday("2026-11-21"), "2026-11-23"); assert.equal(nextMonday("2026-11-23"), "2026-11-30"); assert.equal(nextMonday("2026-11-22"), "2026-11-23");
  assert.deepEqual(returnLabel("2026-11-22", T), { kind: "tomorrow" });
  assert.deepEqual(returnLabel("2026-11-23", T), { kind: "monday" });
  assert.deepEqual(returnLabel("2026-11-24", T), { kind: "date", month: 11, day: 24 });
  assert.deepEqual(returnLabel("2026-11-23", "2026-11-22"), { kind: "tomorrow" }, "Sunday: Monday is tomorrow");
  const rows = snoozedRows([{ item: item.bank, until: "2026-11-22" }, { item: item.monthClose, until: "2026-11-23" },
    { item: { type: "rental", row: rental("early_vacancy", 40) }, until: "2026-11-24" }, { item: item.repair, until: "2026-12-01" }], T, "zh-TW");
  assert.deepEqual(rows.map(r => [r.label, r.back]), [["銀行對帳", "明天回來"], ["月結", "下週一回來"], ["松仁匯 7F 40・提早找租客", "11/24 回來"],
    ["信義路 2 樓・派工", "12/1 回來"]]);
});

test("MGT-142-AC3: the fact digest ignores time-relative and display fields and changes with turn facts", () => {
  const base = snoozeFactDigest(item.repair);
  assert.match(base ?? "", /^[0-9a-f]{64}$/);
  assert.equal(snoozeFactDigest({ type: "repair", row: repair(21, "dispatch", { dayNumber: 4, title: "改了標題", place: "別處" }) }), base);
  for (const extra of [{ step: "in_progress" as const }, { holder: "vendor" as const }, { since: "2026-11-11T00:00:00Z" }, { why: "declined" as const }])
    assert.notEqual(snoozeFactDigest({ type: "repair", row: repair(21, "dispatch", extra) }), base, JSON.stringify(extra));
  assert.notEqual(snoozeFactDigest({ type: "rental", row: { ...R.renewal, date: "2027-01-31" } }), snoozeFactDigest(item.renewal));
  assert.equal(snoozeFactDigest({ type: "rental", row: { ...R.renewal, dayNumber: 99, tenantName: "別人" } }), snoozeFactDigest(item.renewal));
  assert.equal(snoozeFacts(item.payment), null); assert.equal(snoozeFacts(item.reply), null);
});

test("MGT-142-AC5/AC8: candidates come from the reader-returned 輪到你 rows only, with count and lease", () => {
  const list = snoozeCandidates(full()).map(x => x.candidate);
  assert.deepEqual(list.map(c => c.key).sort(), [`rental:vacant:room:${uid(11)}`, `rental:renewal_ask:room:${uid(12)}`, `rental:early_vacancy:room:${uid(13)}`,
    `repair:${uid(21)}`, "bank", "month-close:2026-10"].sort());
  assert.ok(list.every(c => SNOOZE_KEY.test(c.key) && /^[0-9a-f]{64}$/.test(c.digest)));
  assert.equal(list.find(c => c.key === "bank")!.count, 3); assert.equal(list.find(c => c.key === "month-close:2026-10")!.count, 2);
  assert.equal(list.find(c => c.key.startsWith("rental:renewal_ask"))!.ref, uid(1012)); assert.equal(list.find(c => c.key.startsWith("rental:vacant"))!.ref, null);
  assert.equal(list.find(c => c.key.startsWith("repair"))!.ref, null);
});

test("MGT-142-AC2: matched rows collapse before the cap and leave the headline, the kind counts and the supporting line", () => {
  const turns: TodayTurns = { ...full(), snoozes: ready([{ key: "bank", until: "2026-11-22" }, { key: `rental:renewal_ask:room:${uid(12)}`, until: "2026-11-23" },
    { key: `repair:${uid(21)}`, until: "2026-11-24" }]) };
  const before = todayOverview(full()), after = todayOverview(turns);
  assert.ok(before.state === "ready" && after.state === "ready");
  if (before.state !== "ready" || after.state !== "ready") return;
  assert.equal(after.mineCount, before.mineCount - 3);
  assert.deepEqual(after.collapsed.map(x => rowKey(x.item)).sort(), ["bank", `rental:renewal_ask:room:${uid(12)}`, `repair:${uid(21)}`].sort());
  assert.equal(after.counts.bank, 0); assert.equal(after.counts.renewal, 0); assert.equal(after.counts.dispatch, 0);
  assert.equal(after.mine.length, before.mine.length - 3);
  assert.ok(!after.mine.some(x => ["bank", `repair:${uid(21)}`].includes(rowKey(x))));
  const html = render(turns);
  assert.match(html, /今天有 5 件待你處理。/);
  assert.match(text(html), /確認 1 筆繳款、回覆 2 則、月結 1 個月、提早找租客 1 件、找新租客 1 件。/);
  assert.doesNotMatch(text(html), /對帳 3 筆|詢問 1 份續約|派工 1 件/);
});

test("MGT-142-AC5/AC8: a matched key on a payment or 待你回覆 row never collapses", () => {
  const view = todayOverview({ ...full(), snoozes: ready([{ key: `payment:${uid(1)}`, until: "2026-11-22" }, { key: "reply", until: "2026-11-22" }]) });
  assert.ok(view.state === "ready");
  if (view.state !== "ready") return;
  assert.equal(view.collapsed.length, 0);
  assert.equal(view.mineCount, (todayOverview(full()) as { mineCount: number }).mineCount);
});

test("MGT-142 cap edge: a snooze on a row the readers did not return is neither subtracted nor listed; 看全部 stays when collapsing hides truncated rows", () => {
  const view = todayOverview({ ...full(), snoozes: ready([{ key: `rental:vacant:room:${uid(777)}`, until: "2026-11-22" }]) });
  assert.ok(view.state === "ready" && view.collapsed.length === 0 && view.mineCount === (todayOverview(full()) as { mineCount: number }).mineCount);
  // 60 renewals, the reader returned 50; ten snoozed → 50 left, 40 shown: the links must still appear.
  const rows = Array.from({ length: 50 }, (_, i) => rental("renewal_ask", 100 + i, "2026-12-31"));
  const rentals: StaffRentalTurns = { state: "ready", counts: { vacant: 0, renewalAsk: 60, earlyVacancy: 0 }, mine: rows };
  const base: TodayTurns = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, rentals, overdue: noOverdue, roomUnits: roomUnits(rows) };
  const snoozed = todayOverview({ ...base, snoozes: ready(rows.slice(0, 10).map(r => ({ key: rowKey({ type: "rental", row: r }), until: "2026-11-22" }))) });
  assert.ok(snoozed.state === "ready");
  if (snoozed.state !== "ready") return;
  assert.equal(snoozed.mineCount, 50); assert.equal(snoozed.mine.length, 40);
  assert.deepEqual(snoozed.mineMore, [{ kind: "renewal", href: "/m/leases", count: 60 }]);
  const plain = todayOverview(base);
  assert.ok(plain.state === "ready" && plain.mineMore.length === 1, "unchanged without snoozes");
});

test("MGT-142-AC7 zero-snooze equivalence: absent, off, unavailable and ready-with-no-match give the same overview, and the page adds only the controls", () => {
  const rows = Array.from({ length: 55 }, (_, i) => rental("renewal_ask", 300 + i, "2026-12-31"));
  const fixtures: [string, TodayTurns][] = [
    ["all kinds", full()],
    ["50+ cap", { payments, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 55, earlyVacancy: 0 }, mine: rows.slice(0, 50) }, overdue: noOverdue, roomUnits: roomUnits(rows) }],
    ["empty", { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, rentals: rentalsOf([]), overdue: noOverdue, roomUnits: {} }],
    ["waiting only", { payments: { state: "ready", counts: [{ holder: "tenant", step: "re_report", count: 1 }], yourTurn: 0, mine: [], others: [payment(2, "P2")] },
      rentals: rentalsOf([]), overdue: noOverdue, roomUnits: {} }],
  ];
  const strip = (html: string) => html.replace(/<div class="v3-today-snooze" data-snooze="" data-testid="today-snooze"><button[^>]*>稍後再說<\/button><\/div>/g, "");
  for (const [name, turns] of fixtures) {
    const plain = todayOverview(turns);
    for (const snoozes of [{ state: "off" as const }, { state: "unavailable" as const }, ready([]), ready([], null)]) {
      // snoozeToday is the only field allowed to differ (the org's today when the list was read).
      const withoutToday = (value: unknown) => ({ ...(value as Record<string, unknown>), snoozeToday: null });
      assert.deepEqual(withoutToday(todayOverview({ ...turns, snoozes })), withoutToday(plain), `${name} ${JSON.stringify(snoozes)}`);
    }
    assert.equal(strip(render({ ...turns, snoozes: ready([]) })), render(turns), `${name}: only the controls are added`);
    assert.equal(render({ ...turns, snoozes: { state: "off" } }), render(turns), `${name}: off renders exactly as before`);
  }
});

test("MGT-142-AC1/AC4/AC5: the control is on snoozable 輪到你 rows only and 已收起 {n} 件 is the last line of 輪到你", () => {
  const html = render({ ...full(), snoozes: ready([{ key: "month-close:2026-10", until: "2026-11-23" }, { key: `rental:vacant:room:${uid(11)}`, until: "2026-11-22" }]) });
  const mine = html.split('data-testid="today-mine"')[1].split("</section>")[0];
  const items = mine.split("<li ").slice(1);
  const kinds = items.map(li => [li.match(/data-turn-kind="([^"]+)"/)?.[1], li.includes('data-testid="today-snooze"')]);
  assert.deepEqual(kinds, [["P1", false], ["dispatch", true], ["reply", false], ["bank", true], ["renewal_ask", true], ["early_vacancy", true]].map(([k, v]) => [k === "dispatch" ? "repair-dispatch" : k, v]));
  assert.match(mine, /data-testid="today-snoozed-toggle">已收起 2 件<\/button><\/div>$/);
  assert.equal((html.match(/data-testid="today-snooze"/g) ?? []).length, 4, "never in 等別人");
});

test("MGT-142-AC7: a failed snooze read shows every row and 已收起・暫時讀不到", () => {
  const html = render({ ...full(), snoozes: { state: "unavailable" } });
  assert.match(html, /今天有 8 件待你處理。/);
  assert.match(html, /data-testid="today-snoozed-failed">已收起・暫時讀不到</);
  assert.equal((html.match(/<li data-turn-kind=/g) ?? []).length, 10);
});

test("MGT-142-AC9 Q49: every 輪到你 row snoozed → 待你處理的事項已暫時收合。 with 已收起 {n} 件, never a completion claim", () => {
  const rows = [R.vacant];
  const turns: TodayTurns = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, rentals: rentalsOf(rows), overdue: noOverdue,
    bank, roomUnits: roomUnits(rows), snoozes: ready([{ key: "bank", until: "2026-11-22" }, { key: `rental:vacant:room:${uid(11)}`, until: "2026-11-23" }]) };
  const html = render(turns);
  assert.match(html, /<h1 data-testid="today-headline">王怡君早。<\/h1>/);
  assert.match(html, /data-testid="today-all-snoozed"><p>待你處理的事項已暫時收合。<\/p>.*已收起 2 件/);
  for (const claim of ["今天的事項皆已處理完成", "都看過了", "今天沒有待你處理的事項", "today-clear", "today-mine"]) assert.ok(!html.includes(claim), claim);
  // With others waiting, 等別人 still renders and the supporting line names only them.
  const waiting = render({ ...turns, payments: { state: "ready", counts: [{ holder: "tenant", step: "re_report", count: 1 }], yourTurn: 0, mine: [], others: [payment(2, "P2")] } });
  assert.match(waiting, /data-testid="today-others"/); assert.match(waiting, /另外 1 件在等租客。/); assert.doesNotMatch(waiting, /今天沒有待你處理的事項/);
});

test("MGT-142 copy: zh-TW verbatim from PR-023, Round 7 G-EMPTY, AC7 and AC9; en has the same keys", () => {
  const c = brandV3SnoozeCopy("zh-TW");
  assert.deepEqual([c.later, c.tomorrow, c.monday, c.beforeDue, c.explain, c.collapsed, c.putBack], ["稍後再說", "明天", "下週一", "到期前 7 天",
    "只對你收起，其他同事的今天不受影響；有新進展會提早放回來。", "已收起 {count} 件", "現在放回來"]);
  assert.deepEqual([c.empty, c.saving, c.saveFailed, c.retry, c.collapsedFailed, c.backTomorrow, c.backMonday, c.backDate, c.allSnoozed],
    ["沒有收起的事。", "收起中…", "沒有存成功，請再試一次。", "再試一次", "已收起・暫時讀不到", "明天回來", "下週一回來", "{month}/{day} 回來", "待你處理的事項已暫時收合。"]);
  assert.deepEqual(Object.keys(brandV3SnoozeCopy("en")).sort(), Object.keys(c).sort());
});

type Seen = { sql: string; args?: unknown[] }[];
function client(result: unknown, seen: Seen) {
  return (async (_u: string, cb: (c: unknown) => Promise<unknown>) =>
    cb({ query: async (sql: string, args?: unknown[]) => { seen.push({ sql, args }); return { rows: sql.includes("app.b077_") ? [{ result }] : [] }; } })) as never;
}
const failing = (error: unknown) => (async () => { throw error; }) as never;

test("MGT-142-AC5/AC8: refused keys never reach the re-read or the database", async () => {
  for (const key of [`payment:${uid(1)}`, "reply", `overdue:${uid(1)}:TWD`]) {
    const seen: Seen = [];
    let reads = 0;
    const result = await saveTodaySnooze(session, { key, choice: "tomorrow" }, { turns: async () => { reads++; return full(); }, transaction: client(null, seen) });
    assert.deepEqual(result, { ok: false, reason: "refused" }, key); assert.equal(reads, 0); assert.deepEqual(seen, []);
  }
  for (const body of [null, {}, { key: "bank" }, { key: "bank", choice: "forever" }, { key: "x".repeat(201), choice: "tomorrow" }, { key: "repair:nope", choice: "tomorrow" }])
    assert.deepEqual(await saveTodaySnooze(session, body, { turns: async () => assert.fail("no re-read"), transaction: client(null, []) }), { ok: false, reason: "invalid" });
});

test("MGT-142-AC1/AC3/AC6: save re-reads the viewer's own 輪到你 and sends only server-computed facts", async () => {
  const turns = { ...full(), snoozes: ready([]) };
  // A key that is not in the viewer's 輪到你 right now (another viewer's row, a stale tab): refused, no write.
  let seen: Seen = [];
  assert.deepEqual(await saveTodaySnooze(session, { key: `repair:${uid(999)}`, choice: "tomorrow" }, { turns: async () => turns, transaction: client(null, seen) }),
    { ok: false, reason: "refused" });
  assert.deepEqual(seen, []);
  // 到期前 7 天 only where offered (AC6 / AC9 Q51): the early vacancy is 4 days away, the renewal 40.
  assert.deepEqual(await saveTodaySnooze(session, { key: `rental:early_vacancy:room:${uid(13)}`, choice: "before_due" }, { turns: async () => turns, transaction: client(null, []) }),
    { ok: false, reason: "invalid" });
  assert.deepEqual(await saveTodaySnooze(session, { key: "bank", choice: "before_due" }, { turns: async () => turns, transaction: client(null, []) }), { ok: false, reason: "invalid" });
  seen = [];
  const result = await saveTodaySnooze(session, { key: `rental:renewal_ask:room:${uid(12)}`, choice: "before_due", digest: "f".repeat(64), count: 0, ref: uid(1), due: "2030-01-01" },
    { turns: async () => turns, transaction: client({ status: "saved", until: "2026-12-24" }, seen) });
  assert.deepEqual(result, { ok: true, status: "saved", until: "2026-12-24" });
  const call = seen.find(s => s.sql.includes("app.b077_snooze_save"))!;
  assert.deepEqual(call.args, [session.orgId, session.liveOrgId, "live", session.sessionId, `rental:renewal_ask:room:${uid(12)}`, uid(1012),
    snoozeFactDigest(item.renewal), null, "before_due", "2026-12-31"], "client digest, count, ref and due are ignored");
  assert.ok(seen.some(s => /set_config\('app.active_org_id'/.test(s.sql)));
  seen = [];
  await saveTodaySnooze(session, { key: "bank", choice: "monday" }, { turns: async () => turns, transaction: client({ status: "saved", until: "2026-11-23" }, seen) });
  assert.deepEqual(seen.find(s => s.sql.includes("app.b077_snooze_save"))!.args!.slice(4), ["bank", null, snoozeFactDigest(item.bank), 3, "monday", null]);
  // Results and failures.
  for (const [answer, expected] of [[{ status: "refused" }, "refused"], [{ status: "invalid" }, "invalid"], [{ status: "odd" }, "failed"]] as const)
    assert.deepEqual(await saveTodaySnooze(session, { key: "bank", choice: "tomorrow" }, { turns: async () => turns, transaction: client(answer, []) }), { ok: false, reason: expected });
  assert.deepEqual(await saveTodaySnooze(session, { key: "bank", choice: "tomorrow" }, { turns: async () => turns, transaction: failing(Object.assign(new Error("x"), { code: "42501" })) }),
    { ok: false, reason: "forbidden" });
  assert.deepEqual(await saveTodaySnooze(session, { key: "bank", choice: "tomorrow" }, { turns: async () => turns, transaction: failing(new Error("down")) }), { ok: false, reason: "failed" });
  // Without a known today the server decides 到期前 7 天 (AC9 Q51 is enforced in SQL).
  seen = [];
  await saveTodaySnooze(session, { key: `rental:renewal_ask:room:${uid(12)}`, choice: "before_due" }, { turns: async () => ({ ...turns, snoozes: { state: "unavailable" } }),
    transaction: client({ status: "saved", until: "2026-12-24" }, seen) });
  assert.equal(seen.filter(s => s.sql.includes("app.b077_snooze_save")).length, 1);
});

test("MGT-142-AC4: clear checks the key shape and maps the gateway result", async () => {
  const seen: Seen = [];
  assert.deepEqual(await clearTodaySnooze(session, { key: "reply" }, { transaction: client(null, seen) }), { ok: false, reason: "invalid" });
  assert.equal(seen.length, 0);
  assert.deepEqual(await clearTodaySnooze(session, { key: "bank" }, { transaction: client({ status: "cleared" }, seen) }), { ok: true, status: "cleared" });
  assert.deepEqual(seen.find(s => s.sql.includes("app.b077_snooze_clear"))!.args, [session.orgId, session.liveOrgId, "live", session.sessionId, "bank"]);
  assert.deepEqual(await clearTodaySnooze(session, { key: "bank" }, { transaction: failing(Object.assign(new Error("x"), { cause: { code: "42501" } })) }), { ok: false, reason: "forbidden" });
});

test("MGT-142-AC7 overflow: more than 200 candidates fails the read (never truncated) and 今天 fails open", async () => {
  assert.deepEqual(await readTodaySnoozes(session, [], { transaction: failing(new Error("no DB call expected")) }), { state: "ready", today: null, matched: [] });
  const many = Array.from({ length: 201 }, (_, i) => ({ key: `repair:${uid(5000 + i)}`, digest: "a".repeat(64), count: null, ref: null }));
  await assert.rejects(readTodaySnoozes(session, many, { transaction: failing(new Error("no DB call expected")) }), /Too many snooze candidates/);
  const rows = Array.from({ length: 201 }, (_, i) => repair(6000 + i));
  const off = { state: "off" } as const;
  const turns = await readTodayTurns(session, { enabled: async () => true, payments: async () => off as never, rentals: async () => off as never, overdue: async () => off as never,
    roomUnits: async () => ({}), repairs: async () => repairs(rows), bank: async () => off, monthClose: async () => off, reply: async () => off,
    snoozes: (s, candidates) => readTodaySnoozes(s, candidates, { transaction: failing(new Error("no DB call expected")) }) });
  assert.deepEqual(turns.snoozes, { state: "unavailable" });
  const html = render(turns);
  assert.match(html, /已收起・暫時讀不到/); assert.equal((html.match(/<li data-turn-kind=/g) ?? []).length, 50, "the normal 50-row cap, nothing hidden");
  // The list parser rejects anything malformed.
  for (const bad of [null, { today: T }, { today: "x", matched: [] }, { today: T, matched: [{ key: "reply", until: "2026-11-22" }] },
    { today: T, matched: [{ key: "bank", until: T }] }, { today: T, matched: [{ key: "bank", until: "2026-11-22" }, { key: "bank", until: "2026-11-23" }] }])
    assert.throws(() => parseSnoozeList(bad), JSON.stringify(bad));
  assert.deepEqual(parseSnoozeList({ today: T, matched: [{ key: "bank", until: "2026-11-22", extra: 1 }] }), ready([{ key: "bank", until: "2026-11-22" }]));
});

test("MGT-142 snoozable is only 輪到你 rows the viewer can act on", () => {
  assert.equal(snoozable(item.payment), false); assert.equal(snoozable(item.reply), false);
  assert.equal(snoozable({ type: "repair", row: repair(1, "dispatch", { holder: "owner", viewerCanAct: false }) }), false);
  assert.equal(snoozable(item.repair), true);
});

// The route: JSON only, a 1 KiB body, and result → status mapping (flag OFF is covered in b073-flag-off-endpoints).
function compile(sourceText: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
test("MGT-142 route: 415 / 413 / 422 / 409 / 403 / 503 and the saved or cleared JSON; save re-reads through readTodayTurns", async () => {
  const calls: unknown[][] = [];
  let next: unknown = { ok: true, status: "saved", until: "2026-11-22" };
  const readTurns = async () => full();
  const route = compile(read("src/app/api/today-snooze/route.ts"), {
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/flag-gate": { withFlagGate: (_spec: unknown, handler: (r: Request, s: Session) => Promise<Response>) => (r: Request) => handler(r, session) },
    "@/server/read-capped-json": capped,
    "@/server/today-v3": { readTodayTurns: readTurns },
    "@/server/b077-today-snooze": {
      saveTodaySnooze: async (...args: unknown[]) => { calls.push(["save", ...args]); return next; },
      clearTodaySnooze: async (...args: unknown[]) => { calls.push(["clear", ...args]); return next; },
    },
  });
  const POST = route.POST as (r: Request) => Promise<Response>;
  const req = (body: string, type = "application/json") => new Request("http://localhost/api/today-snooze", { method: "POST", headers: { "content-type": type, "content-length": String(Buffer.byteLength(body)) }, body });
  assert.equal((await POST(req("{}", "text/plain"))).status, 415);
  assert.equal((await POST(req(JSON.stringify({ action: "save", key: "x".repeat(2000) })))).status, 413);
  assert.equal((await POST(req(JSON.stringify({ action: "other" })))).status, 422);
  const saved = await POST(req(JSON.stringify({ action: "save", key: "bank", choice: "tomorrow" })));
  assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { status: "saved", until: "2026-11-22" });
  assert.equal(saved.headers.get("cache-control"), "private, no-store");
  assert.equal(calls[0][0], "save"); assert.deepEqual((calls[0][3] as { turns: unknown }).turns, readTurns);
  next = { ok: true, status: "cleared" };
  const cleared = await POST(req(JSON.stringify({ action: "clear", key: "bank" })));
  assert.deepEqual(await cleared.json(), { status: "cleared" });
  for (const [reason, status] of [["refused", 409], ["invalid", 422], ["forbidden", 403], ["failed", 503]] as const) {
    next = { ok: false, reason };
    assert.equal((await POST(req(JSON.stringify({ action: "save", key: "bank", choice: "tomorrow" })))).status, status, reason);
  }
});

// Mounted: the real TodayPage and snooze controls in a local headless browser. next/navigation is a stub whose
// refresh() re-renders the same root with the next server fixture (as an RSC refresh reconciles the tree); every
// request is local and /api/today-snooze is answered by the test. Skips (explicitly) when no browser exists.
test("MGT-142-AC4/AC7, AC9 Q48 mounted: 收起中… while saving, failure and retry; open → 現在放回來 on the last row → refresh → 沒有收起的事。", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const { existsSync } = await import("node:fs");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted 今天 test"); return; }
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { TodayPage } from "./src/components/v3/m/today/today";
      const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
      const session = { kind: "staff", role: "admin", orgId: id(1), liveOrgId: id(1), userId: id(2), sessionId: id(3), name: "王怡君", email: "",
        locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
      const vacant = { kind: "vacant", targetKind: "unit", targetId: id(11), propertyId: id(9), place: "復興 88 號", tenantName: null, leaseId: null,
        date: "2026-11-01", dayNumber: 20, rentMinor: null, rentCurrency: null, reason: null };
      const noPay = { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] };
      const bank = { state: "ready", count: 3, oldestMonth: "2026-10", since: "2026-10-28" };
      const base = (rentals, snoozes) => ({ payments: noPay, rentals: { state: "ready", counts: { vacant: rentals.length, renewalAsk: 0, earlyVacancy: 0 }, mine: rentals },
        overdue: { state: "ready", count: 0, others: [] }, bank, roomUnits: {}, snoozes });
      window.fixtures = {
        // A: 復興 88 號 in 輪到你, 待對帳 collapsed. B: both in 輪到你, nothing collapsed.
        A: base([vacant], { state: "ready", today: "2026-11-21", matched: [{ key: "bank", until: "2026-11-23" }] }),
        B: base([vacant], { state: "ready", today: "2026-11-21", matched: [] }),
        // C: every 輪到你 row collapsed (AC9 Q49). D: after putting 待對帳 back, 復興 88 號 still collapsed.
        C: base([vacant], { state: "ready", today: "2026-11-21", matched: [{ key: "bank", until: "2026-11-23" }, { key: "rental:vacant:unit:" + id(11), until: "2026-11-22" }] }),
        D: base([vacant], { state: "ready", today: "2026-11-21", matched: [{ key: "rental:vacant:unit:" + id(11), until: "2026-11-22" }] }),
      };
      window.queue = []; window.refreshes = 0; window.next = [];
      let root;
      window.show = name => root.render(<TodayPage session={session} turns={window.fixtures[name]} query={{}} now={new Date("2026-11-21T02:00:00Z")} />);
      window.mount = name => { const el = document.createElement("div"); document.getElementById("root").replaceChildren(el); root = createRoot(el); window.show(name); };
      window.afterRefresh = () => { window.refreshes++; const name = window.next.shift(); if (name) window.show(name); };
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, logLevel: "silent",
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/(navigation|link)$/ }, a => ({ path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /^next\/navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ refresh: () => window.afterRefresh(), push() {} });", loader: "js" }));
      b.onLoad({ filter: /^next\/link$/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link({ href, children, ...p }) { return React.createElement('a', { href, ...p }, children); }", loader: "js", resolveDir: process.cwd() }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const answers: ((status: number) => void)[] = [];
  const posted: unknown[] = [];
  await page.route("**/*", async route => {
    const url = route.request().url();
    if (url === "http://127.0.0.1/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url === "http://127.0.0.1/api/today-snooze") {
      posted.push(JSON.parse(route.request().postData() ?? "null"));
      const status = await new Promise<number>(resolve => answers.push(resolve));
      return route.fulfill({ status, contentType: "application/json", body: status === 200 ? '{"status":"saved"}' : "" });
    }
    return route.abort();
  });
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const answer = async (status: number) => {
    for (let i = 0; !answers.length && i < 500; i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(answers.length, "a request reached /api/today-snooze"); answers.shift()!(status);
  };
  const textOf = (sel: string) => page.locator(sel).first().textContent();

  // AC7 / AC9 Q48: 收起中… on the chosen button, every choice disabled, the row in place; failure → message and 再試一次.
  await page.evaluate(() => (window as unknown as { mount: (n: string) => void }).mount("B"));
  const control = page.locator('li[data-turn-kind="bank"] [data-testid="today-snooze"]');
  await control.locator('[data-testid="today-snooze-later"]').click();
  assert.equal(await control.locator('[data-testid="today-snooze-choices"] p').textContent(), "只對你收起，其他同事的今天不受影響；有新進展會提早放回來。");
  await control.locator('button[data-choice="tomorrow"]').click();
  await page.waitForFunction(() => document.querySelector('li[data-turn-kind="bank"] button[data-choice="tomorrow"]')?.textContent === "收起中…");
  assert.deepEqual(await control.locator("[data-choice]").evaluateAll(els => els.map(e => [(e as HTMLButtonElement).disabled, e.textContent])),
    [[true, "收起中…"], [true, "下週一"]]);
  assert.equal(await page.locator('li[data-turn-kind="bank"]').count(), 1, "the row stays in place while saving");
  await answer(503);
  await page.waitForSelector('[data-testid="today-snooze-failed"]');
  assert.match((await textOf('[data-testid="today-snooze-failed"]')) ?? "", /^沒有存成功，請再試一次。 再試一次$/);
  assert.equal(await page.evaluate(() => (window as unknown as { refreshes: number }).refreshes), 0);
  await page.evaluate(() => { (window as unknown as { next: string[] }).next.push("A"); });
  await control.locator(".v3-today-snooze-retry").click();
  await answer(200);
  await page.waitForFunction(() => !document.querySelector('li[data-turn-kind="bank"]'));
  assert.deepEqual(posted, [{ action: "save", key: "bank", choice: "tomorrow" }, { action: "save", key: "bank", choice: "tomorrow" }]);

  // AC4 G-EMPTY through the real lifecycle: open 已收起 1 件 → 現在放回來 → refresh with the row back → 沒有收起的事。
  await page.locator('[data-testid="today-snoozed-toggle"]').click();
  assert.match((await textOf('[data-testid="today-snoozed-list"]')) ?? "", /^銀行對帳下週一回來現在放回來$/);
  await page.evaluate(() => { (window as unknown as { next: string[] }).next.push("B"); });
  await page.locator('[data-testid="today-snoozed-list"] button').click();
  await answer(200);
  await page.waitForSelector('[data-testid="today-snoozed-empty"]');
  assert.equal(await textOf('[data-testid="today-snoozed-empty"]'), "沒有收起的事。");
  assert.equal(await page.locator('li[data-turn-kind="bank"]').count(), 1, "the row is back in 輪到你");
  assert.deepEqual(posted.at(-1), { action: "clear", key: "bank" });

  // From the all-snoozed slot: the row moves into the 輪到你 group and the open state survives the move.
  await page.evaluate(() => (window as unknown as { mount: (n: string) => void }).mount("C"));
  assert.equal(await textOf('[data-testid="today-all-snoozed"] p'), "待你處理的事項已暫時收合。");
  await page.locator('[data-testid="today-snoozed-toggle"]').click();
  await page.evaluate(() => { (window as unknown as { next: string[] }).next.push("D"); });
  await page.locator('[data-snoozed-key="bank"] button').click();
  await answer(200);
  await page.waitForFunction(() => !document.querySelector('[data-testid="today-all-snoozed"]'));
  assert.match((await textOf('[data-testid="today-snoozed-list"]')) ?? "", /^復興 88 號・找新租客明天回來現在放回來$/, "still open after moving groups");
  await page.evaluate(() => { (window as unknown as { next: string[] }).next.push("B"); });
  await page.locator('[data-snoozed-key^="rental:"] button').click();
  await answer(200);
  await page.waitForSelector('[data-testid="today-snoozed-empty"]');

  // A fresh load with nothing collapsed shows no 已收起 line at all.
  await page.evaluate(() => (window as unknown as { mount: (n: string) => void }).mount("B"));
  assert.equal(await page.locator('[data-testid="today-snoozed"], [data-testid="today-snoozed-empty"], [data-testid="today-snoozed-toggle"]').count(), 0);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { MONEY_FILTERS_V4, moneyParamsV4, StaffMoneyV4, type StaffMoneyPropsV4 } from "../components/v4/staff-money";
import { MoneyPage } from "../components/v3/m/money/money";
import { leaseEndUi } from "../components/v3/m/money/lease-end";
import type { MoneyMonthBill, MoneyMonthReport } from "./b3-money-month";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
// Made-up data only.
type P = StaffMoneyPropsV4;
type Bills = Extract<P["bills"], { state: "ready" }>;
type Reports = Extract<P["reports"], { state: "ready" }>;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const session = (role = "manager") => ({ kind: "staff", role, orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "陳安禾", email: "fixture@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian" }) as Session;
const bill = (status: MoneyMonthBill["status"], leaseId: string = status, extra: Partial<MoneyMonthBill> = {}): MoneyMonthBill => ({ leaseId, status, month: "2026-12", place: `示範公寓 ${leaseId}`, tenantName: "王小明", currency: "TWD", dueDate: "2026-12-05",
  propertyToday: "2026-12-22", totalMinor: "950000", confirmedMinor: status === "paid" ? "950000" : "0", remainingMinor: status === "paid" ? "0" : "950000", billInvoiceId: null, ...extra });
const report = (id: string, extra: Partial<MoneyMonthReport> = {}) => ({ id, leaseId: "reported", place: "示範公寓 reported", tenantName: "王小明", amountMinor: "950000", currency: "TWD", paidOn: "2026-12-21", submittedAt: "2026-12-20T18:00:00Z",
  source: "tenant_portal", bankTransactionId: null, proofFileId: null, billRows: [{ leaseId: "reported", month: "2026-12" }], ...extra }) as MoneyMonthReport;
const bills = (rows: MoneyMonthBill[], extra: Partial<Bills> = {}): Bills => ({ state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived", counts: { all: 6, paid: 2, reported: 1, overdue: 2, due_today: 1, future: 0 },
  filteredCount: rows.length, totals: [], overdue: [{ currency: "TWD", amountMinor: "1800000" }], outstanding: { leaseCount: 3, currencies: [{ currency: "TWD", amountMinor: "4780000", leaseCount: 3 }] }, rows, nextCursor: null, ...extra });
const reports = (attached: MoneyMonthReport[], other: MoneyMonthReport[] = []): Reports => ({ state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", yourTurn: attached.length + other.length, attachedCount: attached.length, otherCount: other.length, otherScope: "all_pending", attached, other, nextCursor: null });
const page = (extra: Partial<P> = {}) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><StaffMoneyV4 session={session()} month="2026-12" tab="all" bills={bills([bill("overdue"), bill("reported"), bill("paid")])} reports={reports([report("r1")])} payConfirm {...extra} /></AppRouterContext.Provider>).replaceAll("<!-- -->", "").replaceAll("&amp;", "&");
const row = (html: string, id: string) => new RegExp(`<li id="bill-${id}".*?</li>`).exec(html)?.[0] ?? assert.fail(`no row ${id}`);
const selected = (html: string) => [...html.matchAll(/<a[^>]*aria-current="page"[^>]*>([^<]*)/g)].map(match => match[1].trim());

test("one row of six filters; the old addresses still open the right one", () => {
  const html = page();
  assert.deepEqual([...html.matchAll(/data-testid="money-tab-[a-z_]+"[^>]*>([^<]*)<span class="num">([^<]*)/g)].map(match => `${match[1]}${match[2]}`), ["全部 6", "待你處理 1", "逾期未繳 2", "待繳 1", "未到期 0", "已繳 2"]);
  for (const [tab, label] of [["all", "全部"], ["yours", "待你處理"], ["needs_reported", "待你處理"], ["overdue", "逾期未繳"], ["needs_overdue", "逾期未繳"], ["needs_due_today", "待繳"], ["future", "未到期"], ["paid", "已繳"]] as const) assert.deepEqual(selected(page({ tab })), [label]);
  assert.equal(new Set(MONEY_FILTERS_V4.flatMap(item => item.on)).size, 8);
  // 「待你處理」 pages through reports, the old address through bills.
  assert.deepEqual(moneyParamsV4({ tab: "needs_reported", cursor: "x", month: "2026-12" }), { tab: "yours", cursor: undefined, month: "2026-12" });
  assert.deepEqual(moneyParamsV4({ tab: "needs_overdue", cursor: "x" }), { tab: "needs_overdue", cursor: "x" });
  assert.doesNotMatch(page({ reports: { state: "forbidden" } }), /待你處理/);
});

test("MGT-127-AC2 in both looks and languages: the balance of all months; a part that is 0 or unread goes with its separator", () => {
  const V3 = MoneyPage as unknown as React.ComponentType<P>;
  const line = (look: string, extra: Partial<P>, locale: "zh-TW" | "en") => { const props = { session: { ...session(), locale }, month: "2026-12", tab: "all", bills: bills([]), reports: reports([report("r1")]), payConfirm: true, ...extra } as P;
    const html = renderToStaticMarkup(<AppRouterContext.Provider value={router}>{look === "3.0" ? <V3 {...props} /> : <StaffMoneyV4 {...props} />}</AppRouterContext.Provider>);
    return /data-testid="money-supporting">([^<]*)</.exec(html)?.[1] ?? null; };
  const owed = (leaseCount: number, amountMinor = "4780000") => bills([], { outstanding: { leaseCount, currencies: [{ currency: "TWD", amountMinor, leaseCount }] } });
  for (const look of ["3.0", "4.0"]) {
    for (const [extra, zh, en] of [
      [{}, "1 筆待你核對・所有月份未結餘額 NT$47,800（3 份租約）", "1 awaiting your confirmation · Outstanding, all months: NT$47,800 (3 leases)"],
      [{ bills: owed(1) }, "1 筆待你核對・所有月份未結餘額 NT$47,800（1 份租約）", "1 awaiting your confirmation · Outstanding, all months: NT$47,800 (1 lease)"],
      [{ reports: reports([]) }, "所有月份未結餘額 NT$47,800（3 份租約）", "Outstanding, all months: NT$47,800 (3 leases)"],
      [{ reports: { state: "unavailable" } }, "所有月份未結餘額 NT$47,800（3 份租約）", "Outstanding, all months: NT$47,800 (3 leases)"],
      [{ bills: owed(0, "0") }, "1 筆待你核對", "1 awaiting your confirmation"],
      [{ bills: { state: "unavailable" } }, "1 筆待你核對", "1 awaiting your confirmation"],
      [{ bills: owed(0, "0"), reports: reports([]) }, null, null],
    ] as [Partial<P>, string | null, string | null][]) assert.deepEqual([line(look, extra, "zh-TW"), line(look, extra, "en")], [zh, en], look);
  }
});

test("the head says the month, what waits and what is late; nothing late, no red line", () => {
  const html = page();
  assert.match(html, /12 月 6 筆應繳，2 筆已確認繳款。/);
  // Spec-Change: MGT-127-AC2 (Design, 2026-12-24): the open balance says that it counts all months, and leases.
  assert.match(html, /money-supporting">1 筆待你核對・所有月份未結餘額 NT\$47,800（3 份租約）</);
  // Spec-Change: MGT-127-AC2 (Design, 2026-12-24): the late amount names its month.
  assert.match(html, /money-late">12 月逾期未繳 NT\$18,000・2 筆/);
  assert.doesNotMatch(page({ bills: bills([], { overdue: [], counts: { all: 0, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0 } }) }), /money-late/);
});

test("the phone's row shows the whole bill, and below it what is paid and what is left", () => {
  const part = row(page({ bills: bills([bill("overdue", "a", { confirmedMinor: "500000", remainingMinor: "450000" })]) }), "a");
  assert.match(part, /<div class="b4-due"><b class="num">NT\$9,500<\/b>/); assert.match(part, /已繳 NT\$5,000・還差 NT\$4,500/); assert.match(part, /逾期未繳<\/span><span class="num"> 17 天/); assert.match(part, /等租客繳款/);
  const english = { ...session(), locale: "en" } as Session, late = row(page({ session: english }), "overdue");
  assert.match(late, /, 17 days late</); assert.doesNotMatch(late, /17 天|days overdue/);
  assert.doesNotMatch(row(page(), "paid"), /還差|等租客繳款|確認已繳款/);
});

test("MGT-157-AC9/AC13: a bill that the deposit settled says so and is never 「已繳」; with a part taken, the row shows what is still open", () => {
  const rows = [bill("settled", "all", { remainingMinor: "0" }), bill("overdue", "rest", { remainingMinor: "450000" })], html = page({ bills: bills(rows) }), all = row(html, "all"), rest = row(html, "rest");
  assert.match(all, /<span class="b4-st mute">已用押金扣抵<\/span>/); assert.match(all, /<div class="b4-due"><b class="num">NT\$9,500<\/b>/); assert.doesNotMatch(all, /已繳|還差|等租客繳款|確認已繳款/);
  assert.match(rest, /<div class="b4-due"><b class="num">NT\$4,500<\/b>/); assert.match(rest, /逾期未繳/); assert.match(rest, /等租客繳款/); assert.doesNotMatch(rest, /已繳/);
  // On the computer: billed, nothing received, nothing open, and nobody's turn.
  const wide = page({ bills: bills(rows, { filteredTotals: [] }) }), line = /<tr[^>]*id="bill-all".*?<\/tr>/.exec(wide)?.[0] ?? assert.fail("no line");
  assert.deepEqual([...line.matchAll(/<td class="r num">([^<]*)/g)].map(match => match[1]), ["NT$9,500", "NT$0", "NT$0"]); assert.match(line, /已用押金扣抵/); assert.match(line, /<td class="r">—<\/td>/);
});

test("every report opens its own panel; the amount is written only when it isn't the whole rest", () => {
  const one = row(page(), "reported");
  // Reported at 02:00 on 12/21 in Taipei.
  assert.match(one, />租客回報 12\/21</); assert.match(one, /href="\/m\/payments\?month=2026-12&tab=all&confirm=r1"/); assert.doesNotMatch(one, /<form/);
  // Each of several reports has its own line, and its button stands on that line.
  const several = reports([report("r2", { amountMinor: "300000", submittedAt: "2026-12-21T18:00:00Z", bankTransactionId: "bank" }), report("r1", { amountMinor: "650000" })]);
  const both = page({ reports: several }), pairs = (html: string) => [...html.matchAll(/data-testid="money-report-line"><span class="b4-m">([^<]*)<\/span><a [^>]*confirm=(r\d)"/g)].map(match => `${match[1]} ${match[2]}`);
  assert.deepEqual(pairs(row(both, "reported")), ["NT$6,500・租客回報 12/21 r1", "NT$3,000・租客回報 12/22・銀行明細 r2"]); assert.equal(row(both, "reported").match(/confirm=/g)?.length, 2); assert.doesNotMatch(one, /money-report-line/);
  const table = /<table class="b4-tb.*?<\/table>/.exec(page({ reports: several, bills: bills([bill("reported")], { filteredTotals: [] }) }))![0];
  assert.match(table, /<td colSpan="2">/i); assert.equal(pairs(table).length, 2); assert.equal(table.match(/data-row-link/g)?.length, 1);
  assert.doesNotMatch(page({ session: session("maintenance") }), /confirm=|\/m\/payments\/list/);
});

test("「其他回報」 stand first in 「待你處理」 only, and a report without its bill on this page stays reachable", () => {
  const other = report("other", { billRows: [], leaseId: "z", place: "示範公寓 Z" }), all = reports([report("r1"), report("r3", { leaseId: "gone", place: "示範公寓 G", billRows: [{ leaseId: "gone", month: "2026-12" }] as never })], [other]);
  const html = page({ tab: "yours", bills: bills([bill("reported")]), reports: all }), at = (text: string) => { const n = html.indexOf(text); assert.ok(n >= 0, text); return n; };
  assert.ok(at('data-testid="money-other"') < at('data-testid="money-report-only"') && at('data-testid="money-report-only"') < at('data-testid="money-bill"'));
  assert.doesNotMatch(page({ reports: all }), /money-other|money-report-only/);
});

test("the computer has seven columns, and the total is the filter's, not the page's", () => {
  const html = page({ bills: bills([bill("overdue"), bill("reported"), bill("paid")], { filteredTotals: [{ status: "paid", currency: "TWD", count: 60, totalMinor: "69470000", confirmedMinor: "69470000", remainingMinor: "0" }, { status: "overdue", currency: "TWD", count: 5, totalMinor: "4780000", confirmedMinor: "0", remainingMinor: "4780000" }] }) });
  const table = /<table class="b4-tb.*?<\/table>/.exec(html)![0];
  assert.deepEqual([...table.matchAll(/<th scope="col"[^>]*>([^<]*)/g)].map(match => match[1]), ["物件・租客", "應繳", "已繳", "差額", "到期日", "狀態", "輪到誰"]);
  assert.match(table, /合計（65 筆）<\/th><td class="r num">NT\$742,500<\/td><td class="r num">NT\$694,700<\/td><td class="r num">NT\$47,800/);
  assert.match(table, /data-clickable="".*data-row-link=""/);
  assert.doesNotMatch(page(), /<table/);
});

test("「看紀錄」 opens a panel and never lines inside the row", () => {
  const changes = { withdrawn: {}, edited: {}, rejected: { overdue: "2026-12-22T06:20:00Z" }, rejectedLog: ["overdue"] };
  const closed = page({ changes });
  assert.match(row(closed, "overdue"), /回報未通過・12\/22/); assert.match(row(closed, "overdue"), /&rlog=overdue#bill-overdue"/); assert.doesNotMatch(closed, /<dialog/);
  const open = page({ changes, rejectedHistory: { leaseId: "overdue", data: { state: "ready", lines: [{ id: "l1", tenant: "王小明", amountMinor: "950000", currency: "TWD", at: "2026-12-22T06:20:00Z", reason: "銀行明細沒有這筆款項。" }] } } });
  assert.match(open, /<dialog.*看紀錄<\/h2>.*王小明送出回報 NT\$9,500.*未通過.*銀行明細沒有這筆款項。.*12\/22 14:20.*<\/dialog>/); assert.doesNotMatch(row(open, "overdue"), /銀行明細沒有/);
  const stop = { ended: false, endDate: null, bills: [], canStop: false, canVoid: false, counted: false, stop: { count: 1, amountMinor: "950000", kind: "written_off", items: [{ charge: "rent", kind: "written_off" }] } } as unknown as MoneyMonthBill["leaseEnd"];
  const ended = page({ bills: bills([bill("stopped", "s", { leaseEnd: stop })]), leaseEnd: { ui: leaseEndUi, canStop: true, canRead: true, remind: true, history: { leaseId: "s", data: { state: "ready", lines: [{ at: "2026-12-20T14:20:00", actor: "陳安禾", charge: "rent", month: "2026-12", kind: "written_off", reason: "已經搬走。" }] } as never } } });
  assert.match(row(ended, "s"), /已轉呆帳/); assert.match(row(ended, "s"), /NT\$9,500/); assert.doesNotMatch(row(ended, "s"), /已經搬走/); assert.match(ended, /<dialog.*陳安禾把12 月租金轉呆帳・原因：已經搬走。/);
});

test("MGT-157-AC15: a bill written off after a part was paid says what was received, on the phone and on the computer, under 「已繳」 too", () => {
  const facts = { ended: true, endDate: "2026-12-10", bills: [], canStop: false, canVoid: false, counted: false, stop: { count: 1, amountMinor: "500000", kind: "written_off", items: [{ charge: "rent", kind: "written_off" }] } } as unknown as MoneyMonthBill["leaseEnd"];
  const some = bill("stopped", "some", { leaseEnd: facts, totalMinor: "400000", confirmedMinor: "400000", remainingMinor: "0" }), none = bill("stopped", "none", { leaseEnd: facts, totalMinor: "0", remainingMinor: "0" });
  const filteredTotals = [{ status: "paid" as const, currency: "TWD", count: 1, totalMinor: "400000", confirmedMinor: "400000", remainingMinor: "0" }], leaseEnd = { ui: leaseEndUi, canStop: true, canRead: true, remind: true, history: null };
  const cells = (html: string, id: string) => [...(new RegExp(`<tr[^>]*id="bill-${id}".*?</tr>`).exec(html)?.[0] ?? assert.fail(`no line ${id}`)).matchAll(/<td class="r num">([^<]*)/g)].map((m) => m[1]);
  const html = page({ bills: bills([some, none], { filteredTotals }), leaseEnd });
  assert.match(row(html, "some"), /已轉呆帳.*data-testid="money-received-amount">已繳 NT\$4,000</); assert.doesNotMatch(row(html, "none"), /money-received-amount/);
  assert.deepEqual([cells(html, "some"), cells(html, "none")], [["—", "NT$4,000", "—"], ["—", "—", "—"]]); assert.doesNotMatch(html, /寄提醒|不再收這筆/);
  const paid = page({ tab: "paid", bills: bills([some, none], { filteredTotals }), leaseEnd }); assert.match(paid, /id="bill-some"/); assert.doesNotMatch(paid, /id="bill-none"/);
  // The same row in 3.0, on the computer.
  const old = renderToStaticMarkup(<AppRouterContext.Provider value={router}><MoneyPage session={session()} month="2026-12" tab="all" bills={bills([some, none], { filteredTotals })} reports={reports([])} leaseEnd={leaseEnd} /></AppRouterContext.Provider>);
  const line = (id: string) => [...(new RegExp(`<tr[^>]*id="bill-${id}".*?</tr>`).exec(old.slice(old.indexOf("data-testid=\"money-wide\"")))?.[0] ?? assert.fail(id)).matchAll(/<td class="v3-wide-number">([^<]*)/g)].map((m) => m[1]).slice(0, 3);
  assert.deepEqual([line("some"), line("none")], [["—", "NT$4,000", "—"], ["—", "—", "—"]]);
});

test("「不再收這筆」 is the same button with the same dialog in 3.0 and in 4.0", () => {
  const leaseEnd = { ended: true, endDate: "2026-12-10", stop: null, bills: [{ id: "i", charge: "rent", amountMinor: "950000", paid: false }], canStop: true, canVoid: true, counted: true } as unknown as MoneyMonthBill["leaseEnd"];
  const props = { session: session(), month: "2026-12", tab: "all" as const, bills: bills([bill("overdue", "a", { leaseEnd })]), reports: reports([]), payConfirm: true, leaseEnd: { ui: leaseEndUi, canStop: true, canRead: true, remind: true, history: null } };
  const old = renderToStaticMarkup(<AppRouterContext.Provider value={router}><MoneyPage {...props} /></AppRouterContext.Provider>), button = /<button type="button" class="btn txt" data-focus-key="a:stop" data-testid="money-stop">不再收這筆<\/button>/;
  assert.match(old, button); assert.match(page(props), button);
});

test("a failed read says so with 「再試一次」 and shows no zero; no permission says so", () => {
  const failed = page({ bills: { state: "unavailable" }, reports: { state: "unavailable" } });
  assert.match(failed, /目前無法載入，請再試一次。/); assert.match(failed, />再試一次</); assert.doesNotMatch(failed, /NT\$0|0 筆|money-tab/);
  const half = page({ reports: { state: "unavailable" } });
  assert.match(half, /待你處理：目前無法載入/); assert.match(half, /待你處理 <span class="num">—/); assert.doesNotMatch(row(half, "reported"), /已回報|confirm=/);
  assert.match(page({ bills: { state: "forbidden" }, reports: { state: "forbidden" } }), /這個身分不能做這件事/);
});

test("the switch: 4.0 needs brand_v4 and the panel's own switch, and reads what 3.0 reads", () => {
  const source = readFileSync("src/components/v3/m/money/page.tsx", "utf8");
  assert.match(source, /const v4 = payConfirm && await pageBrandV4\(session\.orgId\);\n  const params = v4 \? moneyParamsV4\(given\) : given;/); assert.match(source, /const page = ops && v4\n    \? <StaffMoneyV4 /);
  assert.equal(source.match(/readMoneyPage\(session/g)?.length, 1);
});

test("the phone's row names a report's amount unless the amount beside it is the same", () => {
  const part = bill("reported", "reported", { confirmedMinor: "500000", remainingMinor: "450000" });
  const phone = (one: MoneyMonthBill, amountMinor: string) => row(page({ bills: bills([one]), reports: reports([report("r1", { amountMinor })]) }), "reported");
  assert.match(phone(part, "450000"), /<b class="num">NT\$9,500<\/b>/); assert.match(phone(part, "450000"), /NT\$4,500・租客回報 12\/21/);
  assert.match(phone(bill("reported"), "950000"), />租客回報 12\/21/); assert.doesNotMatch(phone(bill("reported"), "950000"), /NT\$9,500・/);
});

test("without the right to see reports nothing in the row says that one came in; bills one may not see don't hide a failed read", () => {
  assert.match(row(page(), "reported"), /data-status="reported"/);
  assert.doesNotMatch(row(page({ reports: { state: "forbidden" } }), "reported"), /data-status=/); assert.match(row(page({ reports: { state: "forbidden" } }), "paid"), /data-status="paid"/);
  const html = page({ bills: { state: "forbidden" }, reports: { state: "unavailable" } });
  assert.match(html, /money-bills-forbidden/); assert.match(html, /data-testid="money-reports-unavailable"/);
});

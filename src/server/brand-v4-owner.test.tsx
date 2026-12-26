// Brand 4.0 屋主的首頁和月報: the rows, amounts and actions are 3.0's; only the drawing differs. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OwnerHomeV4, PaymentPanelV4 } from "../components/v4/owner-home";
import { OwnerReportRows, OwnerUnitsV4 } from "../components/v4/owner-units";
import { OwnerReportViewV4 } from "../components/v4/owner-report";
import type { PaymentDrawing, PaymentRow } from "../components/v3/owner/payment";
import type { OwnerUnitRow } from "./b092-owner-units";
import { openingMonth, type OwnerReportData } from "./owner-report-v3";

(globalThis as { React?: typeof React }).React = React;
const router = { refresh() {}, replace() {}, push() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const count = (text: string, part: string) => text.split(part).length - 1;
const row = (id: string): PaymentRow => ({ id, property: `測試公寓 ${id}`, amountMinor: "980000", currency: "TWD", paidOn: "2026-12-21", last5: "48213", rejectionVersion: id, moreThanRent: ["2"],
  preview: { version: "a", plan: [{ invoiceId: "1", periodStart: "2026-12-01", amountMinor: "900000", remainingMinor: "0", status: "paid" }, { invoiceId: "2", periodStart: "2026-12-01", amountMinor: "80000", remainingMinor: "0", status: "paid" }] } });
const home = (rows: PaymentRow[], more: Partial<React.ComponentProps<typeof OwnerHomeV4>> = {}) => html(<OwnerHomeV4 name="測試屋主" locale="zh-TW" state={{ status: "ready", rows: [] }} payments={{ state: "ready", rows }} {...more} />);

test("one payment has one solid button below it; several each have their own and none is solid", () => {
  const one = home([row("p1")]);
  assert.match(one, /測試屋主，有 1 件事項待你處理。/); assert.match(one, /租客回報 12\/21 已繳/); assert.match(one, /12 月帳單/);
  assert.equal(count(one, "b4-btn pri wide"), 1); assert.match(one, /href="\/o\?payment=p1"/);
  const two = home([row("p1"), row("p2")]);
  assert.match(two, /有 2 件事項/); assert.equal(count(two, "b4-btn pri"), 0); assert.equal(count(two, "確認已收到"), 2);
});
test("nothing waits: the list of tasks is absent; a failed read says so and never says there is nothing to do", () => {
  const calm = home([]); assert.match(calm, /目前沒有待你處理的事項/); assert.doesNotMatch(calm, /<h2[^>]*>待你處理/);
  const failed = home([], { payments: { state: "unavailable" } });
  assert.match(failed, /role="alert"/); assert.match(failed, /再試一次/); assert.doesNotMatch(failed, /目前沒有待你處理的事項/);
});

const panel = (over: Partial<PaymentDrawing>) => { const p = row("p1"); return html(<PaymentPanelV4 locale="zh-TW" view={{ dialog: { current: null }, title: "x", row: p, plan: p.preview!.plan as PaymentDrawing["plan"], question: null, same: false, reject: false, reason: "", message: "",
  saveFailed: false, busy: false, blocked: false, escape() {}, cancel() {}, toReject() {}, toSame() {}, toOther() {}, back() {}, setReason() {}, submit() {}, submitSame() {}, refresh() {}, ...over }} />); };
const buttons = (text: string) => [...text.matchAll(/<button[^>]*class="b4-(?:btn|lk)[^>]*>([^<]*)</g)].map(m => m[1]);
test("the payment panel: what it settles, then confirm or reject; after a refusal only read again or cancel (OWN-38-AC10)", () => {
  const open = panel({}); assert.deepEqual(buttons(open), ["確認已收到", "不通過"]);
  assert.match(open, /此筆會沖抵/); assert.match(open, /NT\$9,000/); assert.match(open, /NT\$800/); assert.match(open, /48213/);
  const refused = panel({ blocked: true, message: "此筆已有變動，請重新整理後查看。" });
  assert.deepEqual(buttons(refused), ["重新整理", "取消"]); assert.doesNotMatch(refused, /此筆會沖抵/);
  assert.deepEqual(buttons(panel({ reject: true, blocked: true, reason: "原因" })), ["重新整理", "取消"]);
  assert.deepEqual(buttons(panel({ row: undefined, plan: [] })), ["重新整理"]);
  const reject = panel({ reject: true }); assert.deepEqual(buttons(reject), ["確認不通過", "取消"]); assert.match(reject, /租客會看到這段原因。/);
});
test("OWN-38-AC11: the unit in the row; unit and tenant first in the panel, also in 不通過 and in the question", () => {
  const known = { ...row("p1"), property: "測試公寓", space: "4F 401", tenant: "測試甲" }, facts = /<dl class="b4-facts"><div><dt>物件<\/dt><dd>測試公寓 4F\u00a0401<\/dd><\/div><div><dt>租客<\/dt><dd>測試甲<\/dd><\/div><div><dt>/;
  assert.match(home([known]), /<b>測試公寓 4F\u00a0401<\/b><span class="b4-m">12 月帳單/); assert.doesNotMatch(home([known]), /測試甲/);
  for (const view of [{}, { reject: true }, { blocked: true, message: "x" }, { question: { company: "測試公司" } }, { question: { company: "測試公司" }, same: true }]) assert.match(panel({ row: known, ...view }), facts, JSON.stringify(view));
  assert.doesNotMatch(panel({ row: { ...known, tenant: undefined } }), /租客<\/dt>/);
  assert.match(panel({}), /<dt>物件<\/dt><dd>測試公寓 p1<\/dd>/); assert.match(panel({ reject: true, row: known }), /12 月帳單/);
});
test("a payment that may already be recorded is asked about first (MGT-226): no confirm button before the answer", () => {
  assert.deepEqual(buttons(panel({ question: { company: "測試公司" } })), ["是同一筆", "是另一筆", "不通過", "取消"]);
  const same = panel({ question: { company: "測試公司" }, same: true });
  assert.deepEqual(buttons(same), ["確認是同一筆", "返回"]); assert.match(same, /測試公司已記錄此筆付款/);
});

const unit = (space: string, status: OwnerUnitRow["status"], more: Partial<OwnerUnitRow> = {}): OwnerUnitRow => ({ propertyId: "a", property: "測試公寓", unitId: space, roomId: null, space, tenant: "測試租客", rentMinor: "980000", currency: "TWD", status, remainingMinor: null, vacantDays: null, ...more });
test("我的物件: every home is there, the paid ones fold into one row, and a hidden name stays hidden", () => {
  const list = html(<OwnerUnitsV4 locale="zh-TW" result={{ state: "ready", rows: [unit("1F", "paid"), unit("2F", "overdue", { tenant: null, remainingMinor: "980000" }), unit("3F", "paid"), unit("4F", "vacant", { tenant: null, rentMinor: null, vacantDays: 21 })] }} />);
  for (const space of ["1F", "2F", "3F", "4F"]) assert.equal(count(list, `測試公寓 ${space}`), 1, space);
  assert.match(list, /<summary>.*已確認繳款.*2 間/); assert.match(list, /空租 21 天/); assert.equal(count(list, "測試租客"), 2);
  assert.ok(list.indexOf("2F") < list.indexOf("<details"), "what needs a look stands before the fold");
  const other = html(<OwnerUnitsV4 locale="zh-TW" result={{ state: "ready", rows: [unit("5F", "partial", { remainingMinor: "350000" }), unit("6F", "vacant", { next: { current: false, waitingFor: null, tenant: "何宇軒", startDate: "2027-01-11", endDate: "2028-01-10", rentMinor: "900000", currency: "TWD" } as never }),
    unit("7F", "vacant", { next: { current: false, waitingFor: { who: "tenant", name: "瑪麗亞・桑托斯" }, tenant: "瑪麗亞・桑托斯", startDate: "2027-01-11", endDate: "2028-01-10", rentMinor: "900000", currency: "TWD" } as never })] }} />);
  assert.match(other, /等待瑪麗亞・桑托斯簽署/, "a name keeps its dot");
  assert.match(other, /部分已繳，還差 NT\$3,500/); assert.match(other, /已簽約，2027\/1\/11 起租/);
  // The rent says that it is the rent, also of the next lease; what is still open stays in the words.
  assert.equal(count(list, "月租\u00a0NT$9,800<"), 3); assert.equal(count(list, "NT$"), 3); assert.equal(count(other, "月租\u00a0NT$9,000<"), 2);
  assert.match(html(<OwnerUnitsV4 locale="en" result={{ state: "ready", rows: [unit("5F", "overdue")] }} />), /Rent\u00a0NT\$9,800</);
  assert.match(html(<OwnerUnitsV4 locale="zh-TW" result={{ state: "unavailable" }} />), /role="alert"/);
  assert.equal(html(<OwnerUnitsV4 locale="zh-TW" result={{ state: "forbidden" }} />), "");
});

const S3 = { period_start: "2026-12-01", currency: "TWD", opening: "5930000", rent: "6300000", other: "355000", directRent: "900000", fee: "720000", expenses: "600000", prepayDraws: "0", payouts: "5930000", closing: "5335000", deposit: "0", calculationPolicy: "calc-s3-v1",
  versionId: null, versionNo: 1, feeKind: "percent", feePercentBp: "1000", feeLimited: false, status: "issued" };
const view = (over: Record<string, unknown> = {}, more: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => html(<OwnerReportViewV4 locale="zh-TW" data={{ month: "2026-12", previous: "2026-11", next: undefined,
  reports: [{ id: "s", properties: "測試公寓", openingMonth: "2026-11", row: { ...S3, ...over }, lines: [], source: null, rentPayments: [], ledger: null, replies: null, ...more }], ...data } as unknown as OwnerReportData} />);
const sum = (text: string) => [...text.match(/<dl class="b4-facts b4-owner-lines"[\s\S]*?<\/dl>/)![0].matchAll(/<dt>([^<]*)[\s\S]*?<dd class="num">([^<]*)</g)].map(m => [m[1], Number(m[2].replace("−", "-").replace(/[^0-9-]/g, ""))] as const);
test("月報: one amount, and the lines under it add up to exactly that amount", () => {
  for (const over of [{}, { opening: "0", payouts: "0", closing: "5335000" }, { opening: "0", rent: "4600000", other: "0", fee: "460000", expenses: "0", payouts: "4600000", closing: "-460000" }]) {
    const text = view(over), lines = sum(text), total = lines.at(-1)!;
    assert.equal(lines.slice(0, -1).reduce((all, [, amount]) => all + amount, 0), total[1], JSON.stringify(lines));
    assert.match(text, new RegExp(`data-testid="report-amount">${total[1] < 0 ? "−" : ""}NT\\$${Math.abs(total[1]).toLocaleString("en")}<`));
    assert.ok(!lines.some(([label]) => label === "屋主直收"), "outside the sum");
  }
  assert.match(view(), /屋主直收[\s\S]*不計入應匯[\s\S]*NT\$9,000/); assert.match(view(), /11 月應匯/);
  assert.doesNotMatch(view({}, { openingMonth: null }), /月應匯/, "the opening amount is named after a month only when that month's report stands before it");
});
test("the month under 期初 is the same owner's, in the same currency, and only while that report closes with this amount", () => {
  const list = (over: Record<string, unknown>) => [{ owner_id: "o", currency: "TWD", status: "issued", period_start: "2026-11-01", closing: "5930000", ...over }] as unknown as Parameters<typeof openingMonth>[0];
  const report = { owner_id: "o", currency: "TWD", period_start: "2026-12-01" };
  assert.equal(openingMonth(list({}), report, "5930000"), "2026-11");
  assert.equal(openingMonth(list({ period_start: "2025-12-01" }), { ...report, period_start: "2026-01-01" }, "5930000"), "2025-12");
  for (const over of [{ owner_id: "other" }, { currency: "USD" }, { status: "draft" }, { period_start: "2026-10-01" }, { closing: "1" }, { unavailable: true, closing: undefined }]) assert.equal(openingMonth(list(over), report, "5930000"), null, JSON.stringify(over));
});
test("the note about a negative month stands where 3.0 has it, never for a minus carried over; an unreadable report shows no amount; no report says when there will be one", () => {
  const ledger = (negative: boolean) => ({ ledger: { statementId: "s", latest: { lines: [], net: null, negative, reconciles: true, hasDirectRent: false, versionNo: 1 }, latestVersionId: null, versions: [] } });
  assert.match(view({}, ledger(true)), /並非付款通知/); assert.doesNotMatch(view({}, ledger(false)), /並非付款通知/); assert.doesNotMatch(view(), /並非付款通知/);
  const carried = view({ opening: "-500000", rent: "300000", other: "0", directRent: "0", fee: "0", expenses: "0", payouts: "0", closing: "-200000" }, ledger(false));
  assert.doesNotMatch(carried, /並非付款通知/); assert.deepEqual(sum(carried).at(0), ["期初", -5000]); assert.deepEqual(sum(carried).at(-1)![1], -2000);
  const broken = html(<OwnerReportViewV4 locale="zh-TW" data={{ month: "2026-12", previous: undefined, next: undefined, reports: [{ id: "z", currency: "TWD", unavailable: true, rentPayments: [] }] } as unknown as OwnerReportData} />);
  assert.match(broken, /role="alert"/); assert.doesNotMatch(broken, /NT\$/);
  assert.match(html(<OwnerReportViewV4 locale="zh-TW" data={{ month: undefined, previous: undefined, next: undefined, reports: [] } as unknown as OwnerReportData} />), /尚無月報/);
});
test("MGT-236-AC7, AC12, AC15: what a move-out settlement adds has its own name, also as the only rent; what is taken back is said as in 3.0, never with the deposit", () => {
  const rent = (more: object = {}) => ({ lines: [{ line_type: "rent", description: "測試公寓", amount: "6300000", ...more }] });
  assert.doesNotMatch(view({}, rent()), /data-group="rent"/, "one ordinary row only repeats the sum");
  assert.match(view({}, rent({ settled: "rent", month: "2026-12" })), /data-group="rent"[\s\S]*12 月租金（退租結算）/);
  const text = view({ settledTaken: ["甲屋"], settledOpen: [{ property: "乙屋", rent: "300000", fee: true, taken: true }] });
  const notes = [...text.matchAll(/data-testid="statement-settled-note">([^<]*)</g)].map(found => found[1]);
  assert.equal(notes.length, 2); assert.match(notes[0], /^甲屋的退租結算已更正/); assert.match(notes[1], /^乙屋的退租結算已更正[\s\S]*NT\$3,000/); assert.doesNotMatch(notes.join(), /押金/);
  assert.doesNotMatch(view(), /statement-settled-note/);
  const back = view({ fee: "-30000", feeKind: "fixed", feePercentBp: null, feeReturned: "30000" }, { lines: [{ line_type: "management_fee", description: "fee", amount: "-30000" }] });
  assert.equal(count(back, "管理費退回"), 1, "once, as the name of the line");
});
test("the home's report row shows the report's own amount, and none when the report can't be read", () => {
  const rows = [{ id: "s", ...S3 }, { id: "z", currency: "TWD", period_start: "2026-12-01", unavailable: true }] as unknown as React.ComponentProps<typeof OwnerReportRows>["rows"];
  const text = html(<OwnerReportRows rows={rows} month="2026-12" locale="zh-TW" />);
  assert.equal(count(text, 'href="/o/statements?month=2026-12"'), 2); assert.deepEqual(text.match(/NT\$[\d,]+/g), ["NT$53,350"]);
});
test("several reports for one month each name their homes in full, and the currency only where two rows would read the same; one report reads as before", () => {
  type Rows = React.ComponentProps<typeof OwnerReportRows>["rows"];
  const said = (...rows: object[]) => [...html(<OwnerReportRows rows={rows as unknown as Rows} month="2026-12" locale="zh-TW" />).matchAll(/<span class="b4-m">([^<]*)</g)].map(m => m[1]);
  assert.deepEqual(said({ id: "a", ...S3 }), ["應匯（期末）"]);
  const long = "永和中正路公寓、中和景平路套房、松山民生社區三樓";
  assert.deepEqual(said({ id: "a", ...S3, properties: long }, { id: "b", ...S3, properties: "測試公寓", currency: "USD" }), [`${long}，應匯（期末）`, "測試公寓，應匯（期末）"]);
  assert.deepEqual(said({ id: "a", ...S3, properties: "測試公寓" }, { id: "b", ...S3, properties: "測試公寓", currency: "USD" }), ["測試公寓・TWD，應匯（期末）", "測試公寓・USD，應匯（期末）"]);
});

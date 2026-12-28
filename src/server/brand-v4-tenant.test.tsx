import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { TenantHomeV4, tenantHomeFitsV4 } from "../components/v4/tenant-home";
import { TenantPayV4 } from "../components/v4/tenant-pay";
import type { TenantHomeView } from "./b090-tenant-home";
import { tenantHomeFacts, tenantHomeWaiting, type TenantHomeBill, type TenantHomeFacts } from "./b090-tenant-home-rules";
import { tenantPayState } from "./b090-tenant-pay-rules";
import type { TenantPayView } from "./b090-tenant-pay";

(globalThis as { React?: typeof React }).React = React;
type Home = Extract<TenantHomeView, { state: "ready" }>;
type Pay = Extract<TenantPayView, { state: "ready" }>;
const detail = { month: "2027-01", dueOn: "2027-01-05", overdueDays: 0, balanceMinor: 996000, pendingMinor: 0, totalMinor: 996000,
  rows: [{ month: "2027-01", key: "rent" as const, amountMinor: 900000 }, { month: "2027-01", key: "utility" as const, amountMinor: 96000 }, { month: "2027-01", key: "deposit" as const, amountMinor: 0 }] };
const due = { kind: "due" as const, month: "2027-01", amountMinor: 996000, dueOn: "2027-01-05" };
const home = (extra: Partial<Home> = {}): Home => ({ state: "ready", headline: due, detail, waiting: false, redo: false, currency: "TWD", repairs: [], ...extra });
const account = { kind: "account" as const, holder: "示範物業", bank: "示範銀行", bankCode: "000", number: "000000000000", swift: null, routing: null, payee: "company" as const };
const pay = (extra: Partial<Pay> = {}, state: Partial<Pay["pay"]> = {}): Pay => ({ state: "ready", currency: "TWD", detail, today: "2026-12-23", lastLast5: null, redo: null, account, history: [], olderMonths: false,
  pay: { headline: due, badge: { kind: "due" }, owedMinor: 996000, pendingMinor: 0, restMinor: 996000, canReport: true, waiting: null, ...state } as Pay["pay"], ...extra });
const mode = { report: false, errorKey: undefined, renderId: "r1" }, owner = { userId: "u", orgId: "o", leaseId: "l" };
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const text = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const homeHtml = (view: Home) => text(<TenantHomeV4 view={view} locale="zh-TW" company="示範物業" />);
type Mode = Parameters<typeof TenantPayV4>[0]["mode"];
const change = { edit: async () => {}, withdraw: async () => {} };
const payHtml = (view: Pay, m: Mode = mode, extra: Partial<Parameters<typeof TenantPayV4>[0]> = {}) =>
  text(<TenantPayV4 view={view} locale="zh-TW" company="示範物業" brand="租多啦" owner={owner} mode={m} action={async () => {}} change={change} screenshots={false} {...extra} />);
const count = (html: string, part: string) => html.split(part).length - 1;
const solids = (html: string) => (html.match(/b4-btn pri|t-pay-solid/g) ?? []).length;

test("home: the amount and date, one solid 「去繳款」, only the charges that exist", () => {
  const html = homeHtml(home());
  assert.match(html, /<h1><span class="b4-say">1 月帳單應繳<\/span> <span class="b4-amt num">NT\$9,960<\/span><\/h1><p class="b4-m">1\/5 前繳。/);
  assert.match(html, /href="\/t\/pay"[^>]*>去繳款</);
  assert.equal(solids(html), 1);
  assert.match(html, /租金<\/dt><dd class="num">NT\$9,000/);
  assert.match(html, /電費<\/dt><dd class="num">NT\$960/);
  assert.doesNotMatch(html, /押金|合計/, "no empty rows, and no total that repeats the amount");
});

test("home: a rent-only bill has no breakdown and keeps its approved sentence; late and reported say so", () => {
  const rent = homeHtml(home({ detail: undefined }));
  assert.match(rent, /1 月租金<\/span> <span class="b4-amt num">NT\$9,960<\/span><span class="b4-bill-by"> 1\/5 前繳。/);
  assert.doesNotMatch(rent, /tenant-bill-facts/);
  assert.match(homeHtml(home({ detail: undefined, headline: { kind: "overdue", month: "2026-12", days: 4 } })), /b4-st danger">12 月帳單尚未繳納，已逾期 4 天。/);
  assert.match(homeHtml(home({ headline: { kind: "overdue", month: "2027-01", days: 3 } })), /b4-say b4-st danger">1 月帳單已逾期 3 天，應繳<\/span> <span class="b4-amt num">NT\$9,960/);
  const sent = homeHtml(home({ headline: { kind: "reported", amountMinor: 996000 }, waiting: true }));
  assert.match(sent, /已回報 NT\$9,960，等待確認。/);
  assert.match(sent, /確認後此處會打勾。/);
  assert.equal(solids(sent), 0);
});

test("after-start 12/24: a finished repair stands below the open ones, with a text link", () => {
  const html = homeHtml(home({ repairs: [{ id: "a", title: "熱水器不熱", step: "working" }], finished: [{ id: "b c", name: "浴室漏水" }, { name: "給排水" }] }));
  assert.match(html, /報修・熱水器不熱.*<p>浴室漏水已完成。<\/p><a class="b4-lk" href="\/t\/repair\?id=b%20c">查看報修<\/a>.*<p>給排水已完成。<\/p><a class="b4-lk" href="\/t\/repair">查看報修<\/a>/);
  assert.equal(solids(html), 1);
});

test("home: a repair keeps its words and link; the five-step line is not drawn yet", () => {
  const html = homeHtml(home({ repairs: [{ id: "a b", title: "熱水器不熱", step: "dispatched", time: { state: "question", date: "12/24", time: "14:00" } }] }));
  assert.match(html, /報修・熱水器不熱/);
  assert.match(html, /師傅想 12\/24 14:00 到，可以嗎？/);
  assert.match(html, /href="\/t\/repair\?id=a%20b"[^>]*>去確認</);
  assert.doesNotMatch(html, /b4-steps/);
});

test("home: a task card, a read that failed and the gate being off stay in 3.0; every bill state is drawn", () => {
  assert.equal(tenantHomeFitsV4(home(), [null, undefined, false]), true);
  assert.equal(tenantHomeFitsV4(home(), [<p key="x" />]), false);
  assert.equal(tenantHomeFitsV4({ state: "off" }, []), false);
  assert.equal(tenantHomeFitsV4({ state: "error" }, []), false);
});

const months = { ...detail, month: null, dueOn: "2026-12-05", overdueDays: 17, balanceMinor: 1992000, totalMinor: 1992000,
  rows: ["2027-01", "2026-12"].flatMap(month => [{ month, key: "rent" as const, amountMinor: 900000 }, { month, key: "utility" as const, amountMinor: 96000 }]) };
const lateMonths = { kind: "overdue" as const, month: "2026-12", days: 17 };

test("home: nothing to pay, paid, not signed and a refused report each say so, without NT$0 or a button that does nothing", () => {
  const none = homeHtml(home({ headline: { kind: "none", state: "no_invoice" }, detail: undefined }));
  assert.match(none, /目前沒有已開立的帳單。.*href="\/t\/pay"[^>]*>看繳款紀錄</);
  const paid = homeHtml(home({ headline: { kind: "paid", month: "2027-01" }, detail: undefined }));
  assert.match(paid, /b4-done.*1 月已繳清。.*看繳款紀錄/);
  const unsigned = homeHtml(home({ headline: { kind: "none", state: "unsigned" }, detail: undefined }));
  assert.match(unsigned, /示範物業正在準備租約，會與你確認簽約方式。.*簽約完成後，帳單會顯示在這裡。/);
  assert.doesNotMatch(unsigned, /看繳款紀錄/);
  for (const html of [none, paid, unsigned]) { assert.equal(solids(html), 0); assert.doesNotMatch(html, /NT\$/); }
  const redo = homeHtml(home({ redo: true }));
  assert.match(redo, /href="\/t\/pay"[^>]*>待你處理，重新回報</);
  assert.equal(solids(redo), 1);
});

test("two unpaid months: one total, then each month, oldest first; the same on both pages", () => {
  for (const html of [homeHtml(home({ headline: lateMonths, detail: months })), payHtml(pay({ detail: months }, { headline: lateMonths, owedMinor: 1992000, restMinor: 1992000 }))]) {
    assert.match(html, /應繳總額<\/span> <span class="b4-amt num">NT\$19,920<.*12 月已逾期 17 天.*<dt>12 月<\/dt><dd class="num">NT\$9,960<\/dd>.*<dt>1 月<\/dt><dd class="num">NT\$9,960/);
    assert.equal(solids(html), 1);
  }
});

test("pay: the amount, the account with 「複製」, one solid 「回報已繳」", () => {
  const html = payHtml(pay());
  assert.match(html, /1 月帳單應繳/);
  for (const part of ["戶名</dt><dd>示範物業", "銀行</dt><dd>示範銀行（000）", "000000000000", "複製", "直接匯給管理方，租多啦不經手款項。", "查看明細"]) assert.ok(html.includes(part), part);
  assert.match(html, /href="\/t\/pay\?report=1"[^>]*>回報已繳</);
  assert.equal(solids(html), 1);
  assert.doesNotMatch(html, /<dialog/);
});

test("pay: the report form is the 3.0 one, in a sheet that is open without scripts", () => {
  const html = payHtml(pay(), { ...mode, report: true });
  assert.match(html, /<dialog open=""[^>]*aria-labelledby="b4-sheet-title"/);
  for (const field of ['name="leaseId" value="l"', 'name="returnTo" value="tenant"', 'name="amount" value="9960"', 'name="paidOn"', 'name="last5"', 'name="reference"']) assert.ok(html.includes(field), field);
  assert.match(html, /<a[^>]*href="\/t\/pay"[^>]*aria-label="關閉"|<a[^>]*aria-label="關閉"[^>]*href="\/t\/pay"/);
  const failed = payHtml(pay(), { ...mode, errorKey: "errors.amountOverUnreported" });
  assert.match(failed, /<dialog open=""/, "a refused send comes back to the form");
  assert.match(failed, /金額超過尚未回報的部分。/);
});

const own = { id: "p1", amountMinor: 996000, currency: "TWD", paidOn: "2026-12-23", last5: "12345", reference: "1 月房租" } as NonNullable<Pay["ownPending"]>[number];
const sent = (extra: Partial<Pay> = {}, state: Partial<Pay["pay"]> = {}) => pay({ editEnabled: true, ownPending: [own], ...extra },
  { headline: { kind: "reported", amountMinor: 996000 }, pendingMinor: 996000, restMinor: 0, canReport: false, waiting: { pendingMinor: 996000, restMinor: 0 }, ...state });
const report = (extra: object) => ({ id: "h1", status: "confirmed", amountMinor: 996000, currency: "TWD", paidOn: "2026-12-04", rejectionReason: null, ...extra }) as Pay["history"][number]["reports"][number];
const line = (month: string, reports: Pay["history"][number]["reports"]) => ({ month, status: "confirmed" as const, amountMinor: 996000, currency: "TWD", reason: null, count: reports.length, reports });

test("pay: while a report waits, 「修改」 and 「撤回」 stand beside it, and nothing is solid", () => {
  const html = payHtml(sent());
  assert.match(html, /<h1 class="b4-h1">1 月帳單已回報<\/h1>.*NT\$9,960<\/b><br\/><span class="b4-m">12\/23 匯款，末五碼 12345<.*等待示範物業確認。/);
  assert.match(html, /href="\/t\/pay\?edit=p1"[^>]*>修改</);
  assert.match(html, /href="\/t\/pay\?withdraw=p1"[^>]*>撤回</);
  assert.equal(solids(html), 0);
  assert.match(payHtml(sent({ account: { ...account, payee: "owner" }, ownerConfirms: true })), /等待屋主確認。.*直接匯給屋主/);
  // The owner's account, but staff confirm: the page names the company, and still says where the money goes.
  const byStaff = payHtml(sent({ account: { ...account, payee: "owner" } }));
  assert.match(byStaff, /等待示範物業確認。.*直接匯給屋主/); assert.doesNotMatch(byStaff, /屋主確認/);
  const rent = payHtml(sent({ detail: undefined }));
  assert.match(rent, /已回報 NT\$9,960，等示範物業確認。/);
  assert.doesNotMatch(rent, /tenant-pay-wait/, "the same thing is not said twice");
  for (const html of [payHtml(sent({ editEnabled: false })), payHtml(sent(), mode, { change: undefined })]) assert.doesNotMatch(html, /edit=|withdraw=/);
});

test("pay: two reports each keep their own actions; the rest can still be reported; a co-tenant's part is in the total only", () => {
  const two = payHtml(sent({ ownPending: [{ ...own, amountMinor: 400000, last5: null }, { ...own, id: "p2", amountMinor: 200000, last5: null }] }, { headline: { kind: "partial", month: "2027-01", restMinor: 396000 }, pendingMinor: 600000, restMinor: 396000, canReport: true, waiting: { pendingMinor: 600000, restMinor: 396000 } }));
  assert.match(two, /已回報 NT\$6,000，還差 NT\$3,960/);
  for (const id of ["p1", "p2"]) assert.ok(two.includes(`edit=${id}`) && two.includes(`withdraw=${id}`));
  assert.equal(solids(two), 1);
  const shared = payHtml(sent({ ownPending: [{ ...own, amountMinor: 100000 }] }));
  assert.match(shared, /已回報 NT\$9,960，等示範物業確認。.*NT\$1,000/);
});

/** Both pages over the real state rules, so no test shows a state that cannot occur. */
function both(o: { months?: 1 | 2; paid?: number; pending?: number; late?: boolean; total?: boolean; own?: Pay["ownPending"]; settled?: boolean }) {
  const { months: n = 1, paid = 0, pending = 0, late = false } = o, today = late ? "2026-12-22" : "2026-12-01", total = 996000 * n;
  const balance = o.settled ? 0 : total - paid, bill: TenantHomeBill = { state: o.settled ? "paid" : paid ? "partial" : "due", overdue: late, balanceMinor: balance, paidMinor: total - balance, currency: "TWD" };
  const facts: TenantHomeFacts = { ...tenantHomeFacts(o.settled ? [{ status: "paid", balance: 0, dueOn: "2026-12-05", periodStart: "2026-12-01" }]
    : ["2026-12", "2027-01"].slice(0, n).map((ym, i) => ({ status: "open", balance: i ? 996000 : 996000 - paid, dueOn: `${ym}-05`, periodStart: `${ym}-01` })), today, pending), ...(o.total && { leaseTotalOnly: true as const }) };
  const shown = o.total || o.settled ? undefined : { ...months, month: n === 1 ? "2026-12" : null, overdueDays: late ? 17 : 0, balanceMinor: balance, pendingMinor: pending, totalMinor: total, rows: months.rows.filter(row => n === 2 || row.month === "2026-12") };
  const state = tenantPayState(bill, facts, true);
  return { state, home: homeHtml(home({ headline: state.headline, detail: shown, waiting: tenantHomeWaiting(state.headline, facts) })),
    pay: payHtml(pay({ editEnabled: true, detail: shown, today, ownPending: o.own ?? [], pay: state })) };
}

test("a total whose payment is all reported says so, whoever reported it: nobody pays twice (TEN-52-AC3)", () => {
  const roommate = both({ total: true, pending: 996000 });
  assert.equal(roommate.state.headline.kind, "reported");
  for (const html of [roommate.home, roommate.pay]) { assert.match(html, /<h1[^>]*>已回報 NT\$9,960，等/); assert.doesNotMatch(html, /應繳|前繳|去繳款/); assert.equal(solids(html), 0); }
  assert.match(both({ total: true, pending: 996000, own: [own] }).pay, /<h1[^>]*>已回報 NT\$9,960，等示範物業確認。.*修改</);
  assert.match(both({ total: true, pending: 600000 }).pay, /已回報 NT\$6,000，還差 NT\$3,960.*等待示範物業確認。/);
  assert.doesNotMatch(both({ total: true }).pay, /tenant-pay-wait/);
  for (const o of [{}, { pending: 600000 }]) assert.equal(solids(both({ total: true, ...o }).home), 1, "part of it is still to be paid");
});

test("part paid or part reported: both pages still say when it is due, or that it is late", () => {
  const at = (html: string) => /tenant-bill-when">([^<]*)</.exec(html.replaceAll("<!-- -->", ""))?.[1];
  for (const n of [1, 2] as const) for (const o of [{ paid: 100000 }, { pending: 600000 }]) {
    const soon = both({ months: n, ...o }), late = both({ months: n, late: true, ...o });
    assert.equal(soon.state.headline.kind, "partial");
    for (const html of [soon.home, soon.pay]) { assert.equal(at(html), "12/5 前繳。"); assert.equal(solids(html), 1); }
    // The days are said once: in the heading of one part-paid bill, else on the line below it.
    for (const html of [late.home, late.pay]) {
      assert.equal(count(html, "已逾期 17 天"), 1); assert.equal(at(html), n === 1 && !("pending" in o) ? "12/5 前繳。" : "12 月已逾期 17 天");
    }
    // Spec-Change: Design 2026-12-24 — once part of it is paid, 帳單金額, 已繳 and 還差 stand in the place of 合計.
    assert.match(soon.home, "paid" in o ? /<dt>帳單金額<\/dt>.*<dt>已繳<\/dt><dd class="num b4-st">−NT\$1,000<.*<dt>還差<\/dt>/ : /<dt>合計<\/dt>/, "the charges add up to a named total"); assert.doesNotMatch(soon.home + soon.pay, /tenant-bill-months/);
  }
  assert.match(both({ pending: 600000 }).home, /已回報 NT\$6,000，還差 NT\$3,960.*合計<\/dt><dd class="num b4-st">NT\$9,960/);
  for (const n of [1, 2] as const) {
    const all = { months: n, pending: 996000 * n, own: [{ ...own, amountMinor: 996000 * n }] };
    for (const html of [both({ ...all, late: true }).home, both({ ...all, late: true }).pay]) assert.equal(at(html), n === 1 ? "12 月已逾期 17 天" : "逾期未繳", "several months: no fact says which one is late");
    for (const html of [both(all).home, both(all).pay]) assert.equal(at(html), undefined, "all reported and in time: nothing left to do");
  }
});

test("a late bill with nothing paid says the days in its heading and the due date below, on both pages", () => {
  const late = both({ late: true });
  for (const html of [late.home, late.pay]) { assert.match(html, /12 月帳單已逾期 17 天，應繳<.*NT\$9,960<\/span><\/h1><p class="b4-m">12\/5 前繳。<\/p>/); assert.doesNotMatch(html, /逾期未繳/); }
});

test("pay: nothing is owed any more but own reports still wait: each can still be changed", () => {
  const { state, pay: html } = both({ settled: true, pending: 996000, own: [{ ...own, amountMinor: 600000 }, { ...own, id: "p2", amountMinor: 396000 }] });
  assert.equal(state.waiting, null);
  assert.match(html, /12 月已繳清。.*edit=p1.*withdraw=p1.*edit=p2.*withdraw=p2.*tenant-pay-wait">等待示範物業確認。/);
});

test("pay: edit opens the 3.0 form with that report's values and its own limit; withdraw names the report first", () => {
  const edit = payHtml(sent(), { ...mode, edit: "p1" });
  assert.match(edit, /b4-sheet-title"[^>]*>修改回報</);
  for (const part of ['name="paymentId" value="p1"', 'name="requestId" value="r1"', 'name="amount" value="9960"', 'value="2026-12-23"', 'value="12345"', 'value="1 月房租"', "最多 NT$9,960（尚未回報的部分加上此筆）。"]) assert.ok(edit.includes(part), part);
  const withdraw = payHtml(sent(), { ...mode, withdraw: "p1" });
  assert.match(withdraw, /撤回此筆回報？.*12\/23 匯款<\/dt><dd class="num">NT\$9,960.*撤回後此筆不計入，可重新回報。.*name="paymentId" value="p1".*name="requestId" value="r1".*確定撤回.*取消/);
  assert.match(payHtml(sent(), { ...mode, withdraw: "p1", errorKey: "errors.generic" }), /tenant-withdraw-failed.*再試一次/);
  for (const m of [{ ...mode, edit: "other" }, { ...mode, withdraw: "other" }]) assert.doesNotMatch(payHtml(sent(), m), /<dialog/, "only the caller's own waiting report");
  assert.doesNotMatch(payHtml(sent({ editEnabled: false }), { ...mode, edit: "p1" }), /<dialog/);
});

test("pay: the company confirmed first, so the change is refused in words and nothing opens", () => {
  const paid = pay({ editEnabled: true, detail: undefined, history: [line("2026-12", [report({ id: "p1" })])] }, { headline: { kind: "paid", month: "2026-12" }, owedMinor: null, restMinor: 0, canReport: false });
  const race = payHtml(paid, { ...mode, edit: "p1", errorKey: "errors.reportConfirmed" });
  assert.match(race, /role="alert"[^>]*>示範物業已確認此筆，無法再修改。.*12 月已繳清。.*已確認。如需更正，請傳訊息給示範物業。.*href="\/t\/messages"/);
  assert.match(payHtml(paid, { ...mode, withdraw: "p1" }), /tenant-pay-notice">已確認。如需更正/);
  for (const html of [race, payHtml(paid, { ...mode, withdraw: "p1" })]) assert.doesNotMatch(html, /<dialog/);
  assert.match(payHtml(sent(), { ...mode, errorKey: "errors.amountOverUnreported" }), /tenant-pay-notice">金額超過尚未回報的部分。/, "nothing left to report: no form, but the reason is said");
});

test("pay: a refused report gives its reason first; without an account the page says who to ask", () => {
  assert.match(payHtml(pay({ redo: { reason: "金額與銀行明細不符。" } })), /待你處理，重新回報<\/b><br\/>未通過原因：金額與銀行明細不符。.*1 月帳單應繳/);
  assert.match(payHtml(pay({ redo: { reason: null } })), /未通過原因無法顯示。/);
  const none = payHtml(pay({ account: { kind: "none" } }));
  assert.match(none, /管理方尚未提供匯款帳戶，請直接向管理方確認。.*href="\/t\/messages"[^>]*>傳訊息</);
  assert.equal(solids(none), 1);
  assert.match(payHtml(pay({ account: { kind: "error" } })), /role="alert"><p>目前無法載入，請再試一次。/);
  assert.doesNotMatch(payHtml(pay({ account: null })), /匯到這個帳戶/);
});

test("pay: the records keep every report, say what became of it, and never repeat the ones waiting above", () => {
  const html = payHtml(sent({ history: [
    line("2026-12", [report({ id: "p1", status: "submitted" }), report({ id: "w", status: "withdrawn", paidOn: "2026-12-10" }), report({ id: "r", status: "replaced" }), report({ id: "n", status: "rejected", rejectionReason: "金額不符" })]),
    line("2025-11", [report({ id: "c", paidOn: "2025-11-04" }), report({ id: "v", status: "reversed", paidOn: "2025-11-02" })])] }), mode, { anchorMonth: "2025-11" });
  const list = html.slice(html.indexOf("tenant-pay-history"));
  assert.equal(count(list, "<li "), 5);
  assert.match(list, /<s>NT\$9,960<\/s><\/b><br\/><span class="b4-m">12\/10 匯款，已撤回，不計入已繳。/);
  assert.match(list, /未通過原因：金額不符.*b4-st danger">未通過/);
  assert.match(list, /id="pay-month-2025-11" data-month="2025-11"><h3[^>]*>2025 年 11 月<\/h3>.*data-status="confirmed".*2025\/11\/4 匯款，你回報的.*b4-st ok">已確認/);
  assert.match(list, /已修改.*確認已撤銷/);
  assert.doesNotMatch(list, /已繳清/, "a report is not tied to a bill");
});

test("pay: TEN-52-AC3, each month says how a payment was recorded; a roommate's has only its amount; who didn't sign reads the line", () => {
  const history = [line("2026-12", [report({ id: "o", by: "own" }), report({ id: null, by: "company", paidOn: "2026-12-05" }), report({ id: null, by: "bank", paidOn: "2026-12-06" }), report({ id: null, by: "roommate", paidOn: null })])];
  const list = (html: string) => html.slice(html.indexOf("tenant-pay-history"));
  const signer = list(payHtml(sent({ history, ownOnly: false, editEnabled: true })));
  assert.match(signer, /12\/4 匯款，你回報的.*12\/5 由[^<]+記錄.*12\/6 銀行對帳/);
  assert.match(signer, /<li data-status="confirmed"><div><b class="num">NT\$9,960<\/b><\/div><span class="b4-st ok">已確認<\/span><\/li>/);
  assert.doesNotMatch(signer, /tenant-pay-own-only/); assert.match(signer, /如需更正，請傳訊息給/, "the caller's own confirmed payment");
  assert.doesNotMatch(list(payHtml(sent({ history: [line("2026-12", [report({ id: null, by: "roommate", paidOn: null })])], editEnabled: true }))), /href="\/t\/messages"/, "nothing of the caller's to correct");
  for (const own of [[], history]) assert.match(list(payHtml(sent({ history: own, ownOnly: true }))), /data-testid="tenant-pay-own-only">此處只列出記在你名下的繳款。/, "also with an empty list");
  assert.doesNotMatch(payHtml(sent({ history: [], ownOnly: false })), /tenant-pay-history/);
  // Design 2026-12-24: for whoever signed, one line with the total that waits for the lease, also with an empty list.
  for (const own of [[], history]) assert.match(list(payHtml(sent({ history: own, leaseWaitingMinor: 1_000_000 }))), /<\/h2><p class="b4-m" data-testid="tenant-pay-lease-waiting">此份租約已回報 NT\$10,000，等待確認。<\/p>/);
  assert.doesNotMatch(signer, /tenant-pay-lease-waiting/);
});

test("home and pay: a bill issued late says why its deadline differs (MGT-203-AC1)", () => {
  assert.match(payHtml(pay({ lateDay: 5 })), /data-testid="tenant-bill-late">這張帳單的期限是開立後 7 天。之後每月 5 日前繳。/);
  assert.doesNotMatch(payHtml(pay()), /tenant-bill-late/);
});

test("the routes ask for the switch only after the data fits, and fall through to the 3.0 page", () => {
  for (const [file, fits, old] of [["home-route", "tenantHomeFitsV4(view, [intent, ...handover])", "return <TenantHomeState"], ["pay-route", 'view.state === "ready"', "<TenantPayState"]]) {
    const source = readFileSync(`src/components/v3/tenant/${file}.tsx`, "utf8");
    const at = source.indexOf(`if (${fits} && await pageBrandV4(session.orgId)) return`);
    assert.ok(at > 0 && at < source.lastIndexOf(old), file);
  }
});

test("TEN-64-AC4: the line about ended leases stands after the running lease's bill and before its account", () => {
  const line = <p data-testid="ended-line">LINE</p>, html = payHtml(pay(), mode, { endedLine: line });
  assert.equal(count(html, "LINE"), 1);
  assert.ok(html.indexOf("NT$9,960") < html.indexOf("LINE") && html.indexOf("LINE") < html.indexOf("000000000000"));
  assert.equal(count(payHtml(pay()), "LINE"), 0);
});

test("繳款 opened by a rent mail for another home: it names the home, and its links open that lease first", () => {
  const waiting = [{ id: "p1", amountMinor: 1000, currency: "TWD", paidOn: "2026-12-20", last5: "12345", reference: null }] as unknown as Pay["ownPending"];
  const view = pay({ ownPending: waiting, editEnabled: true }), other = payHtml(view, mode, { place: "示範公寓 5A", openFirst: "l" }), same = payHtml(view, mode, { place: "示範公寓 5A" });
  const links = (html: string) => [...html.matchAll(/<a[^>]*data-testid="tenant-(?:pay-report|report-edit|report-withdraw)"[^>]*>/g)].map(match => /href="([^"]*)"/.exec(match[0])![1].replaceAll("&amp;", "&")).sort();
  assert.match(other, /data-testid="tenant-pay-place">物件：示範公寓 5A</); assert.doesNotMatch(same, /tenant-pay-place/);
  assert.deepEqual(links(same), ["/t/pay?edit=p1", "/t/pay?report=1", "/t/pay?withdraw=p1"]);
  assert.deepEqual(links(other), links(same).map(to => `/t/lease/open?${new URLSearchParams({ lease: "l", to })}`));
});

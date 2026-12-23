import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { TenantHomeV4, tenantHomeFitsV4 } from "../components/v4/tenant-home";
import { TenantPayV4, tenantPayFitsV4 } from "../components/v4/tenant-pay";
import type { TenantHomeView } from "./b090-tenant-home";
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
const homeHtml = (view: Home) => text(<TenantHomeV4 view={view} locale="zh-TW" />);
const payHtml = (view: Pay, m: Parameters<typeof tenantPayFitsV4>[1] = mode) => {
  assert.ok(tenantPayFitsV4(view, m));
  return text(<TenantPayV4 view={view as Pay & { account: typeof account }} locale="zh-TW" company="示範物業" brand="租多啦" owner={owner} mode={m} action={async () => {}} screenshots={false} />);
};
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
  assert.match(homeHtml(home({ detail: undefined, headline: { kind: "overdue", month: "2026-12", days: 4 } })), /b4-st danger">12 月租金尚未繳納，已逾期 4 天。/);
  assert.match(homeHtml(home({ headline: { kind: "overdue", month: "2027-01", days: 3 } })), /b4-say b4-st danger">1 月帳單已逾期 3 天，應繳<\/span> <span class="b4-amt num">NT\$9,960/);
  const sent = homeHtml(home({ headline: { kind: "reported", amountMinor: 996000 }, waiting: true }));
  assert.match(sent, /已回報 NT\$9,960，等待確認。/);
  assert.match(sent, /確認後此處會打勾。/);
  assert.equal(solids(sent), 0);
});

test("home: a repair keeps its words and link; the five-step line is not drawn yet", () => {
  const html = homeHtml(home({ repairs: [{ id: "a b", title: "熱水器不熱", step: "dispatched", time: { state: "question", date: "12/24", time: "14:00" } }] }));
  assert.match(html, /報修・熱水器不熱/);
  assert.match(html, /師傅想 12\/24 14:00 到，可以嗎？/);
  assert.match(html, /href="\/t\/repair\?id=a%20b"[^>]*>去確認</);
  assert.doesNotMatch(html, /b4-steps/);
});

test("states Ron has not seen stay in 3.0", () => {
  assert.equal(tenantHomeFitsV4(home(), [null, undefined]), true);
  for (const [name, view, extras] of [
    ["several bills", home({ detail: { ...detail, month: null } }), []], ["paid", home({ headline: { kind: "paid", month: "2027-01" }, detail: undefined }), []],
    ["no bill", home({ headline: { kind: "none", state: "no_invoice" }, detail: undefined }), []], ["total only", home({ headline: { kind: "total_due", amountMinor: 1 }, detail: undefined }), []],
    ["refused report", home({ redo: true }), []], ["a task card", home(), [<p key="x" />]], ["off", { state: "off" }, []], ["error", { state: "error" }, []],
  ] as [string, TenantHomeView, unknown[]][]) assert.equal(tenantHomeFitsV4(view, extras), false, name);
  assert.equal(tenantPayFitsV4(pay(), mode), true);
  for (const [name, view, m] of [
    ["several bills", pay({ detail: { ...detail, month: null } }), mode], ["refused report", pay({ redo: { reason: null } }), mode], ["edit", pay(), { ...mode, edit: "x" }], ["withdraw", pay(), { ...mode, withdraw: "x" }],
    ["no account", pay({ account: { kind: "none" } }), mode], ["account read failed", pay({ account: { kind: "error" } }), mode], ["an error with nothing left to report", pay({}, { canReport: false }), { ...mode, errorKey: "errors.x" }], ["error", { state: "error" }, mode],
  ] as [string, TenantPayView, typeof mode][]) assert.equal(tenantPayFitsV4(view, m), false, name);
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

test("pay: while a report waits, 「修改」 and 「撤回」 stay, and nothing is solid", () => {
  const own = { id: "p1", amountMinor: 996000, currency: "TWD", paidOn: "2026-12-23", last5: "12345", reference: null } as NonNullable<Pay["ownPending"]>[number];
  const html = payHtml(pay({ editEnabled: true, ownPending: [own] }, { headline: { kind: "reported", amountMinor: 996000 }, pendingMinor: 996000, restMinor: 0, canReport: false, waiting: { pendingMinor: 996000, restMinor: 0 } }));
  assert.match(html, /已回報 NT\$9,960，等示範物業確認。/);
  assert.match(html, /href="\/t\/pay\?edit=p1"[^>]*>修改</);
  assert.match(html, /href="\/t\/pay\?withdraw=p1"[^>]*>撤回</);
  assert.equal(solids(html), 0);
});

test("the routes ask for the switch only after the data fits, and fall through to the 3.0 page", () => {
  for (const [file, fits, old] of [["home-route", "tenantHomeFitsV4(view, [signing, intent, ...handover])", "return <TenantHomeState"], ["pay-route", "tenantPayFitsV4(view, mode)", "<TenantPayState"]]) {
    const source = readFileSync(`src/components/v3/tenant/${file}.tsx`, "utf8");
    const at = source.indexOf(`if (${fits} && await pageBrandV4(session.orgId)) return`);
    assert.ok(at > 0 && at < source.lastIndexOf(old), file);
  }
});

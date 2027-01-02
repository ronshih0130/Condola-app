import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantHomeV3 } from "../components/v3/tenant/home";
import { TenantPayState, type TenantPayMode } from "../components/v3/tenant/pay";
import { tenantHomeView } from "./b090-tenant-home";
import type { TenantPayView } from "./b090-tenant-pay";
import { payHistoryLines, tenantPayState, type PayReport } from "./b090-tenant-pay-rules";
import type { Session } from "./types";

const bill = { state: "due", overdue: false, balanceMinor: 1_850_000, paidMinor: 0, currency: "TWD" } as const;
const facts = (pendingMinor: number) => ({
  pendingMinor, nextDue: { month: "2026-12", dueOn: "2026-12-05" }, overdue: null, paidMonth: null,
});
const company = "測試公司";
const noop = async () => {};
function pay(payee: "owner" | "company", pending: number, mode: Partial<TenantPayMode> = {}, history: ReturnType<typeof payHistoryLines> = [], ownerConfirms = payee === "owner") {
  const view: TenantPayView = {
    state: "ready", currency: "TWD", pay: tenantPayState(bill, facts(pending), true),
    today: "2026-12-01", lastLast5: null, redo: null, history, olderMonths: false,
    account: { kind: "account", payee, holder: null, bank: null, bankCode: null, number: "12345", swift: null, routing: null },
    ...(ownerConfirms && { ownerConfirms: true as const }), editEnabled: true, ownPending: [{ id: "p", amountMinor: pending, currency: "TWD", paidOn: "2026-12-01", last5: null, reference: null }],
  };
  return renderToStaticMarkup(React.createElement(TenantPayState, {
    view, locale: "zh-TW", place: "A", company, brand: "B",
    owner: { orgId: "o", userId: "u", leaseId: "l" }, mode: { report: false, errorKey: undefined, renderId: "r", ...mode },
    action: noop, change: { edit: noop, withdraw: noop }, legacy: null,
  }));
}

test("TEN-51-AC5: payment wait follows the current collector", () => {
  const html = pay("owner", 1_850_000);
  const line = (s: string) => s.match(/data-testid="tenant-pay-wait".*?<span>([^<]+)<\/span>/)?.[1];
  assert.equal(line(html), "已回報 NT$18,500・等待屋主確認", "TEN-51-AC5 owner wait must name 屋主");
  assert.doesNotMatch(html, /測試公司確認/);
  assert.equal(line(pay("company", 1_850_000)), "已回報 NT$18,500・等待測試公司確認");
  // Review LOW: each mode must render its own screen, not fall back to the main pay screen.
  for (const [mode, marker] of [[{}, "tenant-pay-v3"], [{ report: true }, "tenant-report-v3"],
    [{ edit: "p" }, "tenant-edit-v3"], [{ withdraw: "p" }, "tenant-withdraw-v3"]] as const) {
    const screen = pay("owner", 1_500_000, mode);
    assert.ok(screen.includes(`data-testid="${marker}"`), "screen not rendered: " + marker);
    assert.equal(line(screen), "已回報 NT$15,000・等待屋主確認；還差 NT$3,500");
  }
});

test("TEN-51-AC5: with the owner's account but staff who confirm, the wait names the company, and the money still goes to the owner", () => {
  for (const [pending, says] of [[1_850_000, "已回報 NT$18,500・等待測試公司確認"], [1_500_000, "已回報 NT$15,000・等待測試公司確認；還差 NT$3,500"]] as const) {
    const html = pay("owner", pending, {}, [], false);
    assert.ok(html.includes(`<span>${says}</span>`)); assert.doesNotMatch(html, /屋主確認/); assert.match(html, /直接匯給屋主/);
  }
  assert.match(pay("owner", 0, { edit: "c", errorKey: "errors.reportConfirmed" }, [], false), /data-testid="tenant-pay-notice">測試公司已確認此筆，無法再修改。</);
});

test("TEN-51-AC5 (CoS 12/21): home names no party and never reads the audited payee gateway", async () => {
  const source = readFileSync(join(__dirname, "b090-tenant-home.ts"), "utf8");
  assert.doesNotMatch(source, /from "\.\/payee"|tenantPayee\(/, "home must not call the disclosure-auditing payee gateway");
  const session = { orgId: "o", locale: "zh-TW" } as Session;
  async function home(pending: number) {
    const view = await tenantHomeView(session, "l", {
      read: async () => ({ state: "ready", bill, facts: facts(pending), redo: false }),
      repairs: async () => [], shared: async () => [],
    });
    assert.equal(view.state, "ready");
    return renderToStaticMarkup(React.createElement(TenantHomeV3, { view, locale: "zh-TW", name: "", company }));
  }
  const full = await home(1_850_000);
  assert.match(full, /<h1 class="t-home-lead">已回報 NT\$18,500，等待確認。<\/h1>/, "TEN-51-AC5 home must not name the company");
  assert.match(full, /data-testid="tenant-home-wait">.*確認後此處會打勾。<\/p>/);
  assert.doesNotMatch(full, /測試公司|屋主/);
  const part = await home(1_500_000);
  assert.match(part, /還差 NT\$3,500/);
  assert.doesNotMatch(part, /測試公司|屋主/);
  assert.doesNotMatch(await home(0), /tenant-home-wait/);
});

test("TEN-51-AC5 (CoS 12/21): the race notice names the current payee; corrections go through the company", () => {
  const confirmed: PayReport = { id: "c", status: "confirmed", paidOn: "2026-11-05", amountMinor: 1_850_000, currency: "TWD", rejectionReason: null };
  const history = payHistoryLines([{ month: "2026-11", count: 1, countedMinor: 1_850_000, anySubmitted: false, anyConfirmed: true,
    newestStatus: "confirmed", newestAmountMinor: 1_850_000, currency: "TWD", newestRejectedReason: null, reports: [confirmed],
    newestLiveStatus: "confirmed", newestLiveAmountMinor: 1_850_000 }], []);
  for (const [payee, party] of [["owner", "屋主"], ["company", company]] as const) {
    const other = payee === "owner" ? company : "屋主";
    const page = (mode: Partial<TenantPayMode>) => pay(payee, 0, mode, history);
    const line = page({}).match(/data-testid="tenant-report-confirmed-line">([^<]+)</)?.[1];
    assert.equal(line, `已確認。如需更正，請傳訊息給${company}。`, "corrections go through the company (CoS 12/21)");
    const race = page({ edit: "c", errorKey: "errors.reportConfirmed" }).match(/data-testid="tenant-pay-notice">([^<]+)</)?.[1];
    assert.equal(race, `${party}已確認此筆，無法再修改。`);
    const stale = page({ withdraw: "c" }).match(/data-testid="tenant-pay-notice">([^<]+)</)?.[1];
    assert.equal(stale, `已確認。如需更正，請傳訊息給${company}。`);
    assert.ok(!race.includes(other), "the race notice must not name " + other);
  }
});

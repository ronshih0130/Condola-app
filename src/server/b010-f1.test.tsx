import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { readFileSync } from "node:fs";
import ts from "typescript";
import postcss from "postcss";
import { PayConfirmDrawer, moneyConfirmBannerError } from "../components/v3/m/money/confirm-panel";
import { MoneyPage } from "../components/v3/m/money/money";
import type { PayConfirmPanel } from "./b057-pay-confirm";
import type { MoneyMonthBills, MoneyMonthReports } from "./b3-money-month";
import { ERRORS } from "../i18n/errors";
import { FlowError } from "./errors";
import { paymentReturnTo } from "./payment-return-to";
import { can } from "./perms";
import { readProxyOwnerConfirmed } from "./b010-proxy-confirm-rules";
import { confirmedHref } from "./mgt195-after-confirm";
import type { Session } from "./types";

const id = "00000000-0000-4000-8000-000000000001";
const session: Session = { userId: id, sessionId: id, orgId: id, liveOrgId: id, environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "陳先生", email: "" };
const standard: Extract<PayConfirmPanel, { state: "ready" }> = { state: "ready", id, status: "submitted",
  amountMinor: "1200000", currency: "TWD", paidOn: "2026-12-08", last5: "54321", note: "備註", place: "民生 3F", tenant: "王小明" };
const proxy = { ...standard, proxyOwner: "林淑芬", proxyOwnerContactId: id };
const back = "/m/payments?month=2026-12&tab=all";
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
const drawer = (panel: PayConfirmPanel, error?: string, reject = false) => renderToStaticMarkup(
  <AppRouterContext.Provider value={router as never}><PayConfirmDrawer session={session} panel={panel} closeHref={back}
    retryHref={back + "&confirm=" + id} returnTo={back} error={error} action={async () => {}}
    reject={reject ? { doneHref: back + "&done=rejected" } : undefined} /></AppRouterContext.Provider>);

test("F1 AC9: owner panel submits explicit proxy only, standard panel unchanged", () => {
  for (const reject of [false, true]) {
    const html = drawer(proxy, undefined, reject);
    assert.match(html, /代屋主確認收款．王小明/, "F1 owner title from AC9");
    assert.match(html, /收款帳戶是屋主的/, "F1 owner explanation from AC9");
    // Spec-Change: MGT-120-AC9 — the row says whose account the payment goes to, and still names the owner once.
    assert.match(html, /data-testid="pay-confirm-rows"><dt>收款人<\/dt><dd>林淑芬（屋主）<\/dd>/, "F1 owner display");
    assert.doesNotMatch(html, /<dt>屋主<\/dt>/);
    assert.match(html, /name="proxyOwnerConfirmed" value="true"/, "F1 explicit hidden proxy acknowledgement");
    assert.match(html, /name="proxyOwnerContactId" value="00000000-0000-4000-8000-000000000001"/, "F1 drawer carries the owner shown");
    assert.match(html, /data-testid="confirm-payment">代為確認<\/button>/, "F1 only solid proxy action");
    assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /type="checkbox"/);
    const ordinary = drawer(standard, undefined, reject);
    assert.match(ordinary, /確認已繳款．王小明/);
    assert.match(ordinary, /data-testid="confirm-payment">確認已繳款<\/button>/);
    assert.doesNotMatch(ordinary, /proxyOwnerConfirmed|代為確認|林淑芬/, "F1 company path has no proxy field");
  }
});

// When the panel asks 「此筆款項由誰收到？」 (MGT-254), that question takes the place of this row. That case gets its test
// when both are in one branch.
test("PAYEE_ROW: the first row says whose account it is, the company's or the owner's; no row when that isn't known", () => {
  const rows = (panel: PayConfirmPanel, reject: boolean) => [...drawer(panel, undefined, reject).matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)/g)].map(row => [row[1], row[2]]);
  for (const reject of [false, true]) {
    assert.deepEqual(rows({ ...standard, companyPayee: true }, reject), [["收款人", "公司"], ["金額", "NT$12,000"], ["繳款日期", "2026年12月8日"], ["匯款人帳號末五碼", "54321"], ["備註", "備註"]]);
    assert.deepEqual(rows(proxy, reject).map(row => row[0]), ["收款人", "金額", "繳款日期", "匯款人帳號末五碼", "備註"]);
    assert.deepEqual(rows(proxy, reject)[0], ["收款人", "林淑芬（屋主）"]);
    assert.equal(rows(standard, reject)[0][0], "金額", "not known: no row, and never the company as a guess");
    assert.doesNotMatch(drawer(standard, undefined, reject), /收款人|公司/);
  }
  const english = renderToStaticMarkup(<AppRouterContext.Provider value={router as never}><PayConfirmDrawer session={{ ...session, locale: "en" }} panel={{ ...standard, companyPayee: true }}
    closeHref={back} retryHref={back} returnTo={back} action={async () => {}} /></AppRouterContext.Provider>);
  assert.match(english, /<dt>Paid to<\/dt><dd>The company<\/dd>/); assert.match(english, /<dt>Payer&#x27;s last five digits<\/dt>/);
});

test("PAYEE_ROW: a closed report keeps 屋主 with the owner's name, never 收款人: the name may be the lease's collector of today", () => {
  for (const status of ["confirmed", "rejected", "replaced", "other"] as const) for (const reject of [false, true]) {
    const html = drawer({ ...proxy, status }, undefined, reject);
    assert.match(html, /data-testid="pay-confirm-rows"><dt>屋主<\/dt><dd>林淑芬<\/dd>/, `PAYEE_ROW closed: ${status}`);
    assert.doesNotMatch(html, /收款人/, `PAYEE_ROW closed: ${status}`);
  }
});

test("F1 AC11: terminal state shows approved already-confirmed copy and no submit", () => {
  const html = drawer({ ...proxy, status: "confirmed" }, "errors.proxyAlreadyConfirmed");
  assert.match(html, /此筆已確認，無法重複操作。/, "F1 approved already-confirmed text");
  assert.doesNotMatch(html, /<form|btn pri|reject-report/);
  assert.match(html, /取消/);
});
test("F1 AC11: failed write keeps report values and retries the proxy acknowledgement", () => {
  const html = drawer(proxy, "errors.proxySaveFailed");
  assert.match(html, /沒有存成功，請再試一次。/, "F1 save failure text");
  assert.match(html, /data-testid="confirm-payment">再試一次<\/button>/);
  assert.match(html, /NT\$12,000/); assert.match(html, /54321/);
  assert.match(html, /name="proxyOwnerConfirmed" value="true"/);
});
test("F1 AC11: replaced report uses Q39 text with no submission", () => {
  const html = drawer({ ...proxy, status: "replaced" }, "errors.paymentChangedByTenant");
  assert.match(html, /租客已修改此筆回報，請重新整理後查看。/, "F1 Q39 changed report text");
  assert.doesNotMatch(html, /<form|btn pri/);
});

/** Run the actual form adapter with just I/O stubbed, so the redirect and form parsing are exercised. */
async function submit(proxyFlag: boolean, result: unknown, fail = false, ownerContactId?: string, extra: Record<string, string> = {}) {
  const code = ts.transpileModule(readFileSync("src/server/actions.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, unknown> = {};
  let path = "", options: unknown, logs = 0;
  const mocks: Record<string, unknown> = {
    "../i18n/errors": { ERRORS },
    "./errors": { FlowError, logServerError: () => { logs++; } }, "./payment-return-to": { paymentReturnTo },
    "./session": { getSession: async () => session },
    "./consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => session },
    "./domain": { confirmPayment: async (_s: unknown, _id: unknown, opts: unknown) => {
      options = opts; if (fail) throw result; return result;
    } },
    "./b010-proxy-confirm-rules": { readProxyOwnerConfirmed },
    "./mgt195-after-confirm": { confirmedHref: (s: Session, to: string, payment: string, proxied: boolean) =>
      confirmedHref(s, to, payment, proxied, { reports: (async () => ({ state: "ready", attachedCount: 1 })) as never }) },
    "next/navigation": { redirect: (href: string) => { path = href; throw Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT" }); } },
  };
  new Function("require", "exports", code)((name: string) => mocks[name] ?? {}, exports);
  const form = new FormData(); form.set("paymentId", id); form.set("returnTo", back); form.set("confirmPanel", "1");
  if (proxyFlag) form.set("proxyOwnerConfirmed", "true");
  if (ownerContactId) form.set("proxyOwnerContactId", ownerContactId);
  for (const [name, value] of Object.entries(extra)) form.set(name, value);
  await assert.rejects((exports.actionConfirmPayment as (data: FormData) => Promise<void>)(form), { message: "redirect" });
  return { path, options, logs };
}
test("F1 AC10: action passes panel marker and proxy acknowledgement; success redirects only with actual proxy receipt", async () => {
  const result = await submit(true, { status: "confirmed", proxied: true });
  assert.deepEqual(result.options, { proxyOwnerConfirmed: true, source: "staff_ui", confirmPanel: true }, "F1 action forwards proxy acknowledgement");
  assert.equal(result.path, back + "&proxyDone=" + id, "F1 proxy success toast redirect");
  // Spec-Change: MGT-195-AC2 (CoS 2026-12-22) — the list now says which payment was confirmed.
  assert.equal((await submit(false, { status: "confirmed" })).path, back + "&confirmed=" + id, "standard success names the payment");
});
test("MGT-120-AC13: the action passes on what the owner's dialog said about the deposit, and a refusal reopens the dialog with its reason", async () => {
  const shown = { depositShown: "4000000:paid:company:new" };
  const sent = await submit(true, { status: "confirmed", proxied: true }, false, id, shown);
  assert.deepEqual(sent.options, { proxyOwnerConfirmed: true, source: "staff_ui", confirmPanel: true, proxyOwnerContactId: id, ...shown });
  assert.deepEqual((await submit(false, { status: "confirmed" }, false, undefined, shown)).options, { proxyOwnerConfirmed: false, source: "staff_ui", confirmPanel: true });
  assert.equal((await submit(true, new FlowError("errors.paymentPlanChanged"), true, id, shown)).path, back + "&confirm=" + id + "&error=errors.paymentPlanChanged");
});
test("F1 AC11: both collector flips reopen the panel silently", async () => {
  for (const [proxyFlag, key] of [[false, "errors.proxyOwnerConfirmRequired"], [true, "errors.proxyCollectorChanged"]] as const) {
    assert.equal((await submit(proxyFlag, new FlowError(key), true)).path, back + "&confirm=" + id, "F1 collector flip silent reopen: " + key);
  }
});
test("F1 AC11: failed save and already-confirmed retain panel route", async () => {
  for (const [key, expected] of [["errors.generic", "errors.proxySaveFailed"], ["errors.proxyAlreadyConfirmed", "errors.proxyAlreadyConfirmed"], ["errors.paymentChangedByTenant", "errors.paymentChangedByTenant"]]) {
    const result = await submit(true, new FlowError(key), true);
    const params = new URL(result.path, "http://localhost").searchParams;
    assert.equal(params.get("confirm"), id, "F1 state retains review panel: " + key);
    assert.equal(params.get("error"), expected);
  }
});

test("F1 fix1 AC11: known refusal closes the drawer, unknown save errors retry", async () => {
  for (const key of ["errors.paymentState", "errors.forbidden", "errors.notFound", "errors.amountTooHigh"]) {
    const result = await submit(true, new FlowError(key), true);
    assert.equal(result.path, back + "&error=" + key, "F1 mapped refusal closes drawer: " + key);
    assert.equal(result.logs, 0, "F1 expected refusal is not logged as a save failure: " + key);
  }
  const failed = await submit(true, new Error("synthetic failure"), true);
  assert.equal(failed.path, back + "&confirm=" + id + "&error=errors.proxySaveFailed", "F1 genuine failure reopens");
  assert.equal(failed.logs, 1, "F1 actual save failure is logged once");
  const result = await submit(true, { status: "confirmed", proxied: true }, false, "ABCDEF01-0000-4000-8000-000000000001");
  assert.equal((result.options as { proxyOwnerContactId?: string }).proxyOwnerContactId, "abcdef01-0000-4000-8000-000000000001", "F1 action forwards normalized displayed owner");
  const malformed = await submit(true, { status: "confirmed" }, false, "invalid");
  assert.equal((malformed.options as { proxyOwnerContactId?: string }).proxyOwnerContactId, undefined, "F1 action discards malformed owner contact");
});
test("F1 fix1 AC11: only suppress a banner when the drawer actually renders its error", () => {
  assert.equal(moneyConfirmBannerError(session, proxy, "errors.proxySaveFailed"), undefined, "F1 submitted proxy renders retry alert");
  for (const panel of [standard, { ...proxy, status: "rejected" } as const, { state: "unavailable" } as const, undefined]) {
    assert.equal(moneyConfirmBannerError(session, panel, "errors.proxySaveFailed"), "errors.paymentState", "F1 stale retry key has mapped fallback");
  }
  assert.equal(moneyConfirmBannerError(session, { ...proxy, status: "confirmed" }, "errors.proxyAlreadyConfirmed"), undefined);
  assert.equal(moneyConfirmBannerError(session, { state: "not_found" }, "errors.proxyAlreadyConfirmed"), "errors.paymentState");
  assert.equal(moneyConfirmBannerError(session, { ...proxy, status: "replaced" }, "errors.paymentChangedByTenant"), undefined);
  assert.equal(moneyConfirmBannerError(session, { state: "unavailable" }, "errors.paymentChangedByTenant"), "errors.paymentChangedByTenant");
});

test("F1 fix1 audit: viewers without pay.record do not call the reader or log errors", async () => {
  const code = ts.transpileModule(readFileSync("src/server/b010-f1-audit.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let calls = 0, logs = 0;
  const exports: Record<string, unknown> = {};
  const mocks: Record<string, unknown> = {
    "./perms": { can },
    "./b017-custom-role-governance": { guardEffectiveSession: async () => { calls++; throw new FlowError("errors.forbidden"); } },
    "./errors": { logServerError: () => { logs++; } },
    "./db": { tx: () => { calls++; assert.fail("viewer must not call the database"); } },
  };
  new Function("require", "exports", code)((name: string) => mocks[name] ?? {}, exports);
  const read = exports.proxyMoneyAudit as (s: Session, leases: string[], month: string, done: string) => Promise<unknown>;
  assert.equal(await read({...session,role:"maintenance"},[id],"2026-12",id),undefined);
  assert.equal(calls,0,"F1 unauthorized viewer does not call effective authority or SQL reader");
  assert.equal(logs,0,"F1 unauthorized viewer does not produce audit error noise");
});

const bills: Extract<MoneyMonthBills, { state: "ready" }> = { state:"ready", month:"2026-12", today:"2026-12-08", timezone:"Asia/Taipei", population:"rent_roll_active_unarchived",
  counts:{ all:1, paid:0, reported:1, overdue:0, future:0, due_today:0 }, filteredCount:1, totals:[], outstanding:{leaseCount:1,currencies:[]},
  rows:[{leaseId:id,month:"2026-12",place:"民生 3F",tenantName:"王小明",currency:"TWD",dueDate:"2026-12-10",propertyToday:"2026-12-08",totalMinor:"1200000",confirmedMinor:"0",remainingMinor:"1200000",status:"reported"}], nextCursor:null };
const reports: Extract<MoneyMonthReports, { state: "ready" }> = { state:"ready",month:"2026-12",today:"2026-12-08",timezone:"Asia/Taipei",yourTurn:1,attachedCount:1,otherCount:0,otherScope:"all_pending",nextCursor:null,other:[],
  attached:[{id,leaseId:id,place:"民生 3F",tenantName:"王小明",amountMinor:"1200000",currency:"TWD",paidOn:"2026-12-08",submittedAt:"2026-12-08T01:00:00Z",source:"tenant_portal",bankTransactionId:null,proofFileId:null,billRows:[{leaseId:id,month:"2026-12"}],attachment:"oldest_unpaid"}] };
test("F1 AC7: maintenance has no confirmation action even if supplied a pending row", () => {
  for (const wide of [false,true]) {
    const render = (role: Session["role"]) => renderToStaticMarkup(<MoneyPage session={{...session,role}} month="2026-12" tab="all" bills={wide ? {...bills,filteredTotals:[]} : bills} reports={reports} payConfirm />);
    assert.match(render("manager"), /data-testid="confirm-payment"/);
    assert.doesNotMatch(render("maintenance"), /data-testid="confirm-payment"|&amp;confirm=/, "F1 P-MNT no confirmation link");
  }
});
test("F1 AC10: row displays persisted proxy attribution and success toast", () => {
  const html = renderToStaticMarkup(<MoneyPage session={session} month="2026-12" tab="all" bills={{...bills,rows:[{...bills.rows[0],status:"paid",remainingMinor:"0",confirmedMinor:"1200000"}]}} reports={{...reports,attached:[]}} payConfirm
    proxyAudit={{doneOwner:"林淑芬",byLease:{[id]:[{payment_id:id,lease_id:id,owner_name:"林淑芬",actor_id:id,actor_role:"manager",actor_name:"陳先生",confirmed_at:"2026-12-08T01:02:00Z",allocated:true}]}}}/>);
  assert.match(html, /經理陳先生於 2026-12-08 09:02 代確認/, "F1 persisted audit line");
  assert.match(html, /已代林淑芬記下此筆收款。/, "F1 approved owner toast");
});
test("F1 R45 §7: table layout aligns header and rows; card padding, header height, border and numeric alignment", () => {
  const css = postcss.parse(readFileSync("public/brand/v3/money.css","utf8"));
  const decl = (selector:string, property:string) => {
    let value: string | undefined;
    css.walkRules(rule => { if (rule.selector === `html[data-brand="v2"][data-brand-v3] ${selector}`) rule.walkDecls(property, d => { value=d.value; }); });
    return value;
  };
  assert.equal(decl(".v3-money-card","padding"),"0");
  assert.equal(decl(".v3-money-card","overflow"),"clip","F1 data table card clips without scroll container");
  for (const table of [".v3-money-table",".v3-wide-money"]) {
    // MGT-166-AC1 (PR-092): the wide money table keeps auto layout so 8-digit totals widen it and the
    // .v3-wide-only region scrolls; header and rows are one table, so their columns still share widths.
    assert.equal(decl(table,"table-layout"),table===".v3-wide-money" ? undefined : "fixed","F1 table layout: " + table);
    assert.equal(decl(table+" th","height"),"44px");
    assert.equal(decl(table+" th","padding-block"),"0","F1 header resets vertical padding: " + table);
    assert.equal(decl(table+" th","vertical-align"),"middle","F1 header vertical alignment: " + table);
    assert.equal(decl(table+" th","border-bottom"),"1px solid var(--c-border)");
  }
  assert.equal(decl(".v3-money-table :is(th,td):nth-child(2)","text-align"),"right");
  assert.equal(decl(".v3-money-table :is(th,td)","text-align"),"left");
  const wide = renderToStaticMarkup(<MoneyPage session={session} month="2026-12" tab="all" bills={{...bills,filteredTotals:[]}} reports={reports} payConfirm />);
  assert.match(wide, /<colgroup>(?:<col[^>]*>){9}<\/colgroup>/, "F1 wide widths declared once for all nine columns");
});

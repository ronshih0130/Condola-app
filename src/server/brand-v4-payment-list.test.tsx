import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import { PaymentListV4, type PaymentListData } from "../components/v4/payment-list";
import { FlowError } from "./errors";
import * as perms from "./perms";
import { isUuid } from "./repair-rules";
import { makeT } from "../i18n";
import { EMPTY_ACTIONS, resolveEmptyCta } from "../lib/empty-cta";
import { paymentListHref, paymentMark } from "../lib/payment-list-href";

(globalThis as { React?: typeof React }).React = React;
type Ready = Extract<PaymentListData, { state: "ready" }>;
const AT = "1798128000000000", NEXT = { way: "after", at: AT, id: "00000000-0000-4000-8000-000000000007" } as const, PREVIOUS = { way: "before", at: AT, id: "00000000-0000-4000-8000-000000000001" } as const;
// Made-up data only.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number, status: string, extra = {}) => ({ id: id(n), status, amount: "850000", currency: "TWD", paid_on: "2026-12-22", last5: "60217", tenant: `租客${n}`, place: `示範公寓 ${n}`, ...extra });
const ROWS = [row(1, "submitted"), row(2, "submitted"), row(3, "rejected"), row(4, "rejected"), row(5, "confirmed", { last5: null, paid_on: "2025-12-05" }), row(6, "withdrawn"), row(7, "reversed")];
const ready = (extra: Partial<Ready> = {}): Ready => ({ state: "ready", rows: ROWS, waiting: 2, here: null, previous: null, next: null, picked: null, today: "2026-12-24", links: new Map([[id(1), "/m/payments?month=2026-12&tab=yours&confirm=1"], [id(2), "/m/payments?tab=yours&confirm=2"]]),
  recorded: new Set([id(4)]), canConfirm: true, canReverse: true, reverseRoles: "管理員、會計", ...extra });
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (data: PaymentListData, props: { error?: string; sameSaved?: boolean; locale?: "en" } = {}) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><PaymentListV4 data={data} locale={props.locale ?? "zh-TW"} error={props.error} sameSaved={props.sameSaved} reverseAction={async () => {}} /></AppRouterContext.Provider>).replaceAll("<!-- -->", "").replaceAll("&amp;", "&");
const text = (out: string) => out.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const cards = (out: string) => out.split('data-testid="payment-card"').slice(1).map(part => part.slice(0, part.indexOf("</li>")));

test("the title counts every report that waits; each row says its state and has at most one thing to do", () => {
  const out = html(ready({ waiting: 43 })), phone = cards(out);
  assert.match(out, /<h1[^>]*>43 筆待你核對<\/h1><p class="b4-m">繳款紀錄，待核對的排在最前面。<\/p>/);
  assert.deepEqual(phone.map(card => /class="b4-st (\w+)">([^<]+)/.exec(card)!.slice(1).join(" ")), ["warn 已回報・待確認", "warn 已回報・待確認", "mute 未通過", "mute 已記錄", "ok 已確認繳款", "mute 已撤回", "mute 已沖銷"]);
  assert.deepEqual(phone.map(card => /<a [^>]*href="([^"]*)"[^>]*>([^<]*)</.exec(card)?.slice(1).join(" ") ?? ""), ["/m/payments?month=2026-12&tab=yours&confirm=1 確認已繳款", "/m/payments?tab=yours&confirm=2 確認已繳款", "", "", `/m/payments/list?reverse=${id(5)} 沖銷`, "", ""]);
  assert.match(text(`<p ${phone[0]}`), /示範公寓 1 租客1 匯款日期 12\/22 帳號末五碼 60217 已回報・待確認 NT\$8,500 確認已繳款/); assert.match(text(`<p ${phone[4]}`), /匯款日期 2025\/12\/5 已確認繳款/);
  assert.equal(out.match(/data-testid="payment-row"/g)?.length, 7, "the table on a wide screen has the same rows");
  assert.doesNotMatch(out, /<form|<input|<button/, "nothing on the list itself takes effect");
  assert.match(html(ready({ waiting: 0, rows: [row(5, "confirmed")] })), /<h1[^>]*>繳款紀錄<\/h1><\/header>/); assert.match(html(ready(), { locale: "en" }), /2 awaiting your confirmation/);
});

test("pages: back and on, and the open panel keeps its page", () => {
  const nav = (extra: Partial<Ready>) => [...(html(ready(extra)).split('<nav class="b4-row"')[1] ?? "").matchAll(/href="([^"]*)"[^>]*>([^<]*)</g)].map(m => m.slice(1).join(" "));
  assert.deepEqual([nav({}), nav({ next: NEXT }), nav({ here: NEXT, previous: PREVIOUS, next: NEXT }), nav({ here: NEXT, previous: PREVIOUS })], [[], [`/m/payments/list?after=${AT}.${id(7)} 下一頁`], [`/m/payments/list?before=${AT}.${id(1)} 上一頁`, `/m/payments/list?after=${AT}.${id(7)} 下一頁`], [`/m/payments/list?before=${AT}.${id(1)} 上一頁`]]);
  assert.ok(html(ready({ here: NEXT })).includes(`href="/m/payments/list?after=${AT}.${id(7)}&reverse=${id(5)}"`));
  // What a link says is what the page reads; anything else is the first page.
  for (const mark of [NEXT, PREVIOUS]) assert.deepEqual(paymentMark(Object.fromEntries(new URL(paymentListHref(mark), "http://x").searchParams)), mark);
  for (const after of ["", "2", `${AT}.x`, `${AT}.${id(7)}x`, `-${AT}.${id(7)}`, `9${AT}.${id(7)}`, [`${AT}.${id(7)}`]]) assert.equal(paymentMark({ after }), null); assert.equal(paymentMark({}), null);
});

test("reversing: its own panel names the payment and asks for the reason; only for a payment that still counts, and only with the right", () => {
  const picked = ROWS[4], out = html(ready({ picked, here: NEXT })), panel = out.slice(out.indexOf("<dialog"));
  assert.match(text(panel), /沖銷此筆繳款 租客 租客5，示範公寓 5 金額 NT\$8,500 匯款日期 2025\/12\/5 沖銷原因 沖銷 取消/);
  assert.ok(panel.includes(`name="paymentId" value="${id(5)}"`)); assert.ok(panel.includes(`name="returnTo" value="/m/payments/list?after=${AT}.${id(7)}&reverse=${id(5)}"`)); assert.match(panel, /<textarea[^>]*name="reason" required/);
  const missing = html(ready({ picked }), { error: "errors.required" }); assert.match(missing, /<span class="b4-err" id="b4-reverse-error" role="alert">還有必填欄位沒有填。/); assert.match(missing, /aria-describedby="b4-reverse-error"/); assert.equal(missing.match(/role="alert"/g)?.length, 1);
  // The payment still counts, but something else went wrong: the panel covers the page, so it is said in the panel.
  const busy = html(ready({ picked }), { error: "errors.generic" }), said = busy.indexOf('data-testid="error-banner"'); assert.ok(said > busy.indexOf("<dialog") && said < busy.indexOf("<form")); assert.equal(busy.match(/role="alert"/g)?.length, 1); assert.doesNotMatch(busy, /b4-reverse-error/);
  // Somebody was faster, or it has just been reversed: no panel any more, and a refusal stands above the list.
  const gone = html(ready({ picked: { ...picked, status: "reversed" } }), { error: "errors.paymentState" }); assert.doesNotMatch(gone, /<dialog/); assert.match(gone, /<p class="b4-note danger" role="alert"[^>]*>這筆繳款不能再變更。/);
  for (const n of [0, 2, 3]) assert.doesNotMatch(html(ready({ picked: ROWS[n] })), /<dialog/);
  const manager = html(ready({ picked, canReverse: false })); assert.doesNotMatch(manager, /<dialog|reverse=/); assert.match(manager, /沖銷需要以下角色：管理員、會計/);
  assert.doesNotMatch(html(ready({ canReverse: false, rows: [ROWS[0]] })), /沖銷/, "nothing to reverse here: nothing is said about it");
});

test("empty, failed, no right, and the answer 「是同一筆」", () => {
  const nothing = (empty: Ready["empty"]) => html(ready({ rows: [], waiting: 0, empty })), rent = nothing({ primary: EMPTY_ACTIONS.rent, links: [], showAdminHint: false });
  assert.match(rent, /<h1[^>]*>沒有要確認的繳款<\/h1><p class="b4-m">租客回報繳租後，會列在此處，待你確認。<\/p>/); assert.match(rent, /href="\/m\/rent"[^>]*>查看租金紀錄/);
  const step = nothing({ primary: EMPTY_ACTIONS.newLease, links: [EMPTY_ACTIONS.rent], showAdminHint: false }); assert.match(step, /b4-btn" href="\/m\/leases\/new".*b4-lk" href="\/m\/rent"/);
  const hint = nothing({ primary: null, links: [], showAdminHint: true }); assert.ok(hint.includes(makeT("zh-TW")("es_common_admin_hint"))); assert.doesNotMatch(hint, /b4-btn/);
  assert.match(html({ state: "failed", here: NEXT }), /資料載入失敗.*href="\/m\/payments\/list\?after=[^"]+">再試一次/); assert.match(html({ state: "forbidden" }), /這個身分不能做這件事。/);
  assert.match(html(ready(), { sameSaved: true }), /role="status" data-testid="same-saved">已確認是同一筆款項，此筆回報不計入帳單。/);
  for (const data of [ready(), ready({ rows: [] }), { state: "failed", here: null } as const, { state: "forbidden" } as const]) assert.equal(html(data).match(/<h1/g)?.length, 1);
});

test("the page: 4.0 only with brand_v4 and a panel that can reject; otherwise the 3.0 list with the same input as today", async () => {
  const real = createRequire(import.meta.url);
  const compile = (file: string, stubs: Record<string, unknown>) => { const exports: Record<string, unknown> = {};
    new Function("require", "exports", ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText)((name: string) => name.startsWith("react") ? real(name) : stubs[name] ?? assert.fail(name), exports); return exports; };
  const page = async ({ v3 = true, panel = true, v4 = true, reject = true, role = "admin", list = async () => ({ rows: ROWS, waiting: 2, here: null, previous: null, next: null, picked: null }) as unknown }: { v3?: boolean; panel?: boolean; v4?: boolean; reject?: boolean; role?: string; list?: (...a: unknown[]) => Promise<unknown> } = {}, params = {}) => {
    const calls: unknown[] = [], session = { kind: "staff", role, orgId: id(90), locale: "zh-TW" };
    const stubs: Record<string, unknown> = {
      "@/components/legacy-payments-list": { LegacyPaymentsList: (props: object) => ({ old: props }) }, "@/components/recorded-row": { recordedStep: () => undefined }, "@/server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: async () => panel }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
      "@/server/brand-v4": { pageBrandV4: async () => { calls.push("v4"); return v4; } }, "@/server/b169-reject": { quietRejectAvailable: async () => { calls.push("reject"); return reject; } }, "@/server/consent-gate": { requireCurrentConsent: async () => {} }, "@/server/session": { getSession: async () => session },
      "@/i18n": { makeT }, "@/server/auth-actions": { actionReversePayment: "ACTION" }, "@/server/errors": { FlowError, logServerError: (tag: string) => { calls.push(tag); } }, "@/lib/payment-list-href": { paymentMark }, "@/server/paid-date": { companyToday: async () => "2026-12-24" }, "@/server/perms": perms, "@/server/repair-rules": { isUuid }, "@/lib/empty-cta": { resolveEmptyCta }, "@/server/onboarding-progress": { readSetupStep: async () => { calls.push("setup"); return { step: 1, checklistOn: true, hasUnits: true, inviteMode: "no_lease", inviteHref: "/m/leases/new", unmappedEntryOk: true, customAuthority: false, v3: true, permissions: ["props.view", "leases.edit", "stmt.view", "tenants.contact", "pay.record"] }; } },
      "@/server/payment-panel-links": { paymentPanelLinks: async (_: unknown, ids: string[]) => { calls.push(["links", ids]); return new Map(ids.map(x => [x, x])); } }, "@/server/waiting-report-rows": { recordedReportIds: async (_: unknown, ids: string[]) => { calls.push(["recorded", ids]); return new Set([ids[1]]); } },
      "@/server/payment-list-page": { paymentListPage: async (_: unknown, ...rest: unknown[]) => { calls.push(["list", ...rest]); return list(); } }, "./payment-list": { PaymentListV4: "V4" } };
    stubs["@/components/v4/payment-list-route"] = compile("src/components/v4/payment-list-route.tsx", stubs);
    const out = await (compile("src/app/m/payments/list/page.tsx", stubs).default as (p: object) => Promise<{ old?: Record<string, unknown>; type?: (p: unknown) => Promise<{ props: Record<string, unknown> }>; props?: unknown }>)({ searchParams: Promise.resolve(params) });
    return { old: out.old, now: out.type ? (await out.type(out.props)).props as { data: PaymentListData; error?: string; reverseAction: unknown } : null, calls };
  };
  const off = await page({ v4: false }, { error: "errors.x" }); assert.deepEqual(Object.keys(off.old!), ["session", "v3", "error", "returnTo", "recorded", "sameSaved", "panelLinks"]); assert.equal(off.old!.returnTo, "/m/payments/list"); assert.deepEqual(off.calls, ["v4"]);
  for (const setting of [{ panel: false }, { v3: false }]) { const out = await page(setting); assert.equal(out.now, null); assert.ok(!("panelLinks" in out.old!)); assert.deepEqual(out.calls, [], "no question more than today"); }
  assert.equal((await page({ reject: false })).now, null, "without 「不通過」 in the panel, rejecting stays on the row");
  const on = await page({}, { after: `${AT}.${id(7)}`, reverse: id(5) }); assert.deepEqual(on.calls, ["v4", "reject", ["list", NEXT, id(5)], ["links", [id(1), id(2)]], ["recorded", [id(3), id(4)]]]); assert.equal(on.now!.reverseAction, "ACTION"); assert.ok(on.now!.data.state === "ready" && on.now!.data.canReverse && on.now!.data.recorded.has(id(4)));
  // A manager confirms and doesn't reverse; an address that is no payment opens nothing.
  const manager = await page({ role: "manager" }, { reverse: id(5) }); assert.deepEqual(manager.calls[2], ["list", null, undefined]); assert.ok(manager.now!.data.state === "ready" && !manager.now!.data.canReverse && manager.now!.data.canConfirm); assert.deepEqual((await page({}, { reverse: "x" })).calls[2], ["list", null, undefined]);
  // A new company with nothing to list is offered its next step, as in 3.0; the step is read only then.
  const fresh = await page({ list: async () => ({ rows: [], waiting: 0, here: null, previous: null, next: null, picked: null }) }); assert.ok(fresh.calls.includes("setup") && !on.calls.includes("setup")); assert.ok(fresh.now!.data.state === "ready" && fresh.now!.data.empty?.primary?.href === "/m/leases/new", JSON.stringify(fresh.now!.data));
  assert.deepEqual((await page({ list: async () => { throw new FlowError("errors.forbidden"); } })).now!.data, { state: "forbidden" });
  const failed = await page({ list: async () => { throw new Error("db"); } }, { after: `${AT}.${id(7)}` }); assert.deepEqual(failed.now!.data, { state: "failed", here: NEXT }); assert.ok(failed.calls.includes("payment_list_v4"));
});

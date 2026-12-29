// Spec-Change: PLT-59 PR 3 — both explicit checkboxes required.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { LineJoinNotice } from "../../components/line-join-notice";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { inviteJoinPanel } from "./invite-join-panel";
import { inviteAcceptCopy } from "../../i18n/lanes/brand-v3-invite-accept";
import { lineEntryPanel } from "./entry";
const script = readFileSync("public/line-bootstrap.js", "utf8");
test("PLT-59 AC7: approved R38 card has identity, consent and solid LINE join, no password/code", () => {
 const html = inviteJoinPanel({ verified: true, joinWithoutCredentials: true, company: "安居物業", joinIdentity: "信義路 2 樓" }, "zh-TW")!;
 for (const copy of ["LINE 已確認，最後一步", "安居物業邀請你加入租多啦。", "身分", "租客・信義路 2 樓", "加入後用這個 LINE 登入，通知也會傳到這個 LINE。", "同意並加入"]) assert.ok(html.includes(copy), copy);
 assert.doesNotMatch(html, /用 LINE 加入/, "PLT-76-AC1: not the start again");
 assert.match(html, /id="line-consent-missing"[^>]*role="alert" hidden>請先勾選兩項，才能加入。</);
 assert.match(html, /type="checkbox" name="consent" required/);
 assert.match(html, /type="checkbox" name="portalConsent" required/);
 assert.match(html, /class="inv-v3-btn pri"/);
 assert.doesNotMatch(html, /name="password"|name="secondFactor"|驗證碼|type="password"/);
 assert.ok(inviteJoinPanel({ verified: true, joinWithoutCredentials: true, company: '<script>alert("x")</script>' }, "zh-TW")!.includes("&lt;script&gt;"));
});
test("PLT-59 AC0: unverified NEW/EXISTING render identically; OFF and EXISTING keep v2 form", () => {
 const base = { unified: true as const, liffId: "liff", orgId: "org", persona: "tenant" as const, csrf: "csrf", flow: "flow", purpose: "invite", company: "公司" };
 assert.equal(lineEntryPanel({ ...base, verified: false, joinWithoutCredentials: true }, "zh-TW"), lineEntryPanel({ ...base, verified: false, joinWithoutCredentials: false }, "zh-TW"));
 for (const config of [base, { ...base, verified: true, lineJoin: true as const, joinWithoutCredentials: false }]) {
  const html = lineEntryPanel(config, "zh-TW");
  assert.match(html, /name="password"/); assert.match(html, /name="secondFactor"/); assert.doesNotMatch(html, /plt59-line-new/);
 }
});
// Spec-Change: 1124b #319 LINE parity — pin the unchanged PR 3 OFF HTML.
test("PLT-59 flag OFF invitation panel retains PR 3 bytes", () => {
 const base = { unified: true as const, liffId: "liff", orgId: "org", persona: "tenant" as const, csrf: "csrf", flow: "flow", purpose: "invite", company: "公司" };
 for (const [locale, hash] of [
  ["zh-TW", "6c97b1d8a0a68f4b4f4fd5d540a5cf15bc57a6fe5bc41cc9fc17091d4fe5587b"],
  ["en", "424451d8024aa8d27f0cef9c066bc979d91cf2fa4179b75aa97190b18ef575c0"],
 ] as const) {
  // Spec-Change: PLT-34, the status line also carries the text for a person who has to wait. Nothing else changes.
  const panel = lineEntryPanel(base, locale), wait = ` data-wait="${locale === "en" ? "Too many attempts. Try again in 15 minutes." : "嘗試次數過多，請 15 分鐘後再試"}"`;
  assert.equal(panel.split(wait).length, 2);
  // Spec-Change: PLT-74, the consent ends after its first sentence. Nothing else changes.
  const [now, rest] = locale === "en" ? ["receive its notifications.", " Email recovery remains available."] : ["並接收通知。", "仍可使用 Email 復原帳號。"];
  assert.equal(panel.split(now).length, 2); assert.ok(!panel.includes(rest));
  assert.equal(createHash("sha256").update(panel.replace(wait, "").replace(now, now + rest)).digest("hex"), hash);
 }
});
test("PLT-59 AC7: verified OAuth joins without absent inputs, still requires explicit consent", async () => {
 const calls: { path: string; body: Record<string, unknown> }[] = [], next: string[] = [];
 const form = { elements: { consent: { checked: false }, portalConsent: { checked: false } }, onsubmit: undefined as undefined | ((e: { preventDefault(): void }) => Promise<void>) };
 const nodes: Record<string, unknown> = {
  "line-bootstrap": { textContent: JSON.stringify({ persona: "tenant", purpose: "invite", flow: "opaque", csrf: "proof", verified: true, lineJoin: true, joinWithoutCredentials: true }) },
  "line-confirm": form, "line-submit": { disabled: true }, "line-status": { hidden: true },
 };
 await runInNewContext(script, { document: { getElementById: (id: string) => nodes[id] }, window: {}, location: { assign: (path: string) => next.push(path) },
  fetch: async (path: string, options: { body?: string }) => { calls.push({ path, body: options.body ? JSON.parse(options.body) : {} }); return { ok: true, json: async () => ({ next: "/t" }) }; } });
 await form.onsubmit!({ preventDefault() {} }); assert.equal(calls.length, 0);
 form.elements.consent.checked = true;
 await form.onsubmit!({ preventDefault() {} }); assert.equal(calls.length, 0);
 form.elements.portalConsent.checked = true;
 await form.onsubmit!({ preventDefault() {} });
 assert.deepEqual(calls, [{ path: "/api/line/invites/accept", body: { flow: "opaque", consentTextKey: "line.binding.v1", portalConsent: "true", csrf: "proof" } }, { path: "/api/line/links", body: {} }]);
 assert.deepEqual(next, ["/t"]);
});
test("PLT-59 AC0: LIFF verifies flow before reloading a branch; token never enters navigation", async () => {
 const calls: { path: string; body: Record<string, unknown> }[] = [], next: string[] = [];
 const config = { persona: "tenant", purpose: "invite", flow: "opaque", csrf: "proof", verified: false, lineJoin: true };
 await runInNewContext(script, { document: { getElementById: (id: string) => id === "line-bootstrap" ? { textContent: JSON.stringify(config) } : {} },
  window: { liff: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "ephemeral-test-token" } }, history: { replaceState() {} },
  location: { pathname: "/t/liff", assign: (path: string) => next.push(path) },
  fetch: async (path: string, options: { body: string }) => { calls.push({ path, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ action: "account_required" }) }; } });
 assert.deepEqual(calls, [{ path: "/api/line/session", body: { flow: "opaque", idToken: "ephemeral-test-token", csrf: "proof" } }]);
 assert.deepEqual(next, ["/t/liff?flow=opaque"]);
});

test("PLT-59 AC7 hub #324: R38 consent is required to join, and PLT-76-AC2 an empty box says so, for legacy and unified entry", async () => {
 const html = inviteJoinPanel({ verified: true, joinWithoutCredentials: true }, "zh-TW")!;
 assert.doesNotMatch(html.match(/<input[^>]*name="consent"[^>]*>/)![0], /\bchecked\b/);
 assert.match(html, /<button[^>]*id="line-submit"[^>]*\bdisabled\b/);
 for (const unified of [false, true]) {
  const calls: string[] = [];
  const consent = { checked: false, onchange: undefined as undefined | (() => void) };
  const portalConsent = { checked: false, onchange: undefined as undefined | (() => void) };
  const form = { noValidate: false, elements: { consent, portalConsent }, onsubmit: undefined as undefined | ((e: { preventDefault(): void }) => Promise<void>) };
  const submit = { disabled: true }, missing = { hidden: true };
  const nodes: Record<string, unknown> = { "line-confirm": form, "line-submit": submit, "line-status": { hidden: true }, "line-consent-missing": missing };
  const context = { document: { getElementById: (id: string) => nodes[id] }, window: {},
   location: { assign() {} }, fetch: async (path: string) => { calls.push(path); return { ok: true, json: async () => ({ next: "/t" }) }; } };
  // Both entry renderers invoke this shared portal handler after installing the server card.
  await runInNewContext(script + `\nrunLinePortal(${JSON.stringify({ persona: "tenant", purpose: "invite", verified: true, lineJoin: true, joinWithoutCredentials: true, unified, flow: "opaque", csrf: "proof" })}, null);`, context);
  assert.equal(submit.disabled, false, "PLT-76-AC2: the button can always be pressed");
  assert.equal(form.noValidate, true, "our sentence, not the browser's bubble");
  assert.equal(missing.hidden, true);
  await form.onsubmit!({ preventDefault() {} });
  assert.equal(consent.checked, false, "submitting is not consent");
  assert.equal(missing.hidden, false, "an empty box shows the sentence");
  assert.deepEqual(calls, []);
  consent.checked = true; consent.onchange!();
  assert.equal(missing.hidden, false, "one box is not enough");
  await form.onsubmit!({ preventDefault() {} });
  assert.deepEqual(calls, []);
  portalConsent.checked = true; portalConsent.onchange!();
  assert.equal(missing.hidden, true, "both boxes clear the sentence");
  consent.checked = false; consent.onchange!();
  await form.onsubmit!({ preventDefault() {} });
  assert.equal(missing.hidden, false, "revoking consent stops the join again");
  assert.deepEqual(calls, []);
  consent.checked = true; consent.onchange!();
  await form.onsubmit!({ preventDefault() {} });
  assert.deepEqual(calls, ["/api/line/invites/accept", "/api/line/links"]);
 }
});

test("PLT-59 AC7: tenant home renders the approved joined message only for its authenticated org", async () => {
 const source = readFileSync("src/app/t/page.tsx", "utf8");
 const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
 const company = "安居物業";
 for (const flash of [undefined, "foreign-org", "org"]) {
  const mocks: Record<string, unknown> = {
   "next/headers": { cookies: async () => ({ get: () => flash ? { value: flash } : undefined }) },
   "@/lib/cookie-names": await import("../../lib/cookie-names"),
   "@/lib/lease-open": { openLeaseCompany: () => {} },
   "@/components/line-join-notice": { LineJoinNotice },
   "@/server/consent-gate": { requireCurrentConsent: async () => {} },
   "@/server/session": { getSession: async () => ({ orgId: "org", locale: "zh-TW", leaseId: "lease" }) },
   "@/server/brand-v2": { brandV2EnabledForOrg: async () => true },
   "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
   "@/i18n": { makeT: () => (key: string) => key },
   "@/server/tenant-account": { tenantHomeLeases: async () => ({
    leases: [{ lease_id: "lease", firm_name: company }], accountAllowed: false,
   }) },
   "@/components/v3/tenant/home-route": { TenantHomeV3Route: () => React.createElement("main", null, "首頁") },
  };
  const exports: { default?: () => Promise<React.ReactNode> } = {};
  new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, exports, React);
  const html = renderToStaticMarkup(await exports.default!());
  assert.equal(html.includes("已加入安居物業"), flash === "org");
  assert.ok(html.includes("首頁"));
 }
});

test("PLT-59 AC8 legacy invitation shows G3 via textContent, otherwise generic", async () => {
 const { lineTenantCopy } = await import("../../i18n/line-tenant");
 for (const [error, expected] of [
  [{ error: "contact_company", company: "<b>公司" }, "請聯絡<b>公司。"],
  [{ error: "contact_company" }, "請重新登入或開啟邀請。"],
  [{ error: "account_mismatch", company: "<b>" }, "請重新登入或開啟邀請。"],
  [{ error: "rate_limited" }, "嘗試次數過多，請 15 分鐘後再試"],
 ] as const) {
  const status = { hidden: true, textContent: "", dataset: { ...lineTenantCopy("zh-TW"), wait: "嘗試次數過多，請 15 分鐘後再試" } };
  const form = { elements: { consent: { checked: true } }, onsubmit: undefined as undefined | ((event: { preventDefault(): void }) => Promise<void>) };
  const nodes: Record<string, unknown> = {
   "line-bootstrap": { textContent: JSON.stringify({ persona: "tenant", purpose: "invite", verified: true, flow: "opaque", csrf: "proof" }) },
   "line-confirm": form, "line-submit": { disabled: false }, "line-status": status,
  };
  await runInNewContext(script, { document: { getElementById: (id: string) => nodes[id] }, window: {},
   location: { assign() { assert.fail("unexpected navigation"); } }, fetch: async () => ({ ok: false, json: async () => error }) });
  await form.onsubmit!({ preventDefault() {} });
  assert.equal(status.textContent, expected);
  assert.equal(status.hidden, false);
 }
});

test("PLT-76 AC11: boxes ticked before LINE finish the join with no further card; a refusal never offers a button that cannot work", async () => {
 const slot = "a".repeat(24), flow = "line-" + slot;
 const view = { lineJoin: true as const, verified: true, joinWithoutCredentials: true, company: "Example" };
 const plain = inviteJoinPanel(view, "zh-TW")!, ticked = inviteJoinPanel({ ...view, joinTicked: true }, "zh-TW")!;
 assert.doesNotMatch(plain, /line-finishing|<form id="line-confirm"[^>]* hidden/);
 assert.match(ticked, /id="line-finishing" aria-busy="true"/);
 assert.match(ticked, /<form id="line-confirm"[^>]* hidden>/);
 for (const [error, expected] of [
  [null, { calls: 2, to: "/t", form: true, status: true }],
  ["consent_required", { calls: 1, to: "", form: false, status: false }],
  ["line_unavailable", { calls: 1, to: "", form: false, status: false }],
  ["identity_conflict", { calls: 1, to: "", form: true, status: false }],
  ["contact_company", { calls: 1, to: "", form: true, status: false }],
  ["account_mismatch", { calls: 1, to: "/accept/" + flow + "?line=incomplete", form: true, status: true }],
  ["flow_expired", { calls: 1, to: "/accept/" + flow, form: true, status: true }],
  ["already_consumed", { calls: 1, to: "/accept/" + flow, form: true, status: true }],
 ] as const) {
  const calls: { path: string; body?: unknown }[] = [];
  let to = "";
  const form = { hidden: true, elements: { consent: {}, portalConsent: {} } }, waiting = { hidden: false };
  const status = { hidden: true, textContent: "", dataset: { unavailable: "請重新登入或開啟邀請。" } };
  const nodes: Record<string, unknown> = { "line-confirm": form, "line-finishing": waiting, "line-status": status, "line-submit": { disabled: true } };
  const go = (path: string) => { to = path; };
  await runInNewContext(script + `\nrunLinePortal(${JSON.stringify({ persona: "tenant", purpose: "invite", unified: true, flow, csrf: "proof", ...view, joinTicked: true })}, null);`, {
   document: { getElementById: (id: string) => nodes[id] }, window: {}, location: { assign: go, replace: go },
   fetch: async (path: string, init: RequestInit) => {
    calls.push({ path, body: init.body && JSON.parse(String(init.body)) });
    return error ? { ok: false, json: async () => ({ error }) } : { ok: true, json: async () => ({ next: "/t" }) };
   },
  });
  assert.deepEqual(calls[0], { path: "/api/line/invites/accept", body: { flow, ticked: "true", csrf: "proof" } });
  assert.deepEqual({ calls: calls.length, to, form: form.hidden, status: status.hidden }, expected, String(error));
 }
});

const linkedText = {
 "zh-TW": "這個 LINE 帳號已連結另一個租多啦帳號。請改用你自己的 LINE，或用 Email 加入。",
 en: "This LINE account is already linked to another Condola account. Please use your own LINE account, or join with email.",
};
const slotFlow = "line-" + "a".repeat(24);
const lastSteps = {
 consent: { lineJoin: true as const, verified: true, joinWithoutCredentials: true, company: "Example" },
 ticked: { lineJoin: true as const, verified: true, joinWithoutCredentials: true, joinTicked: true as const, company: "Example" },
 emailCode: { lineJoin: true as const, verified: true, company: "Example", emailCode: { state: "code" as const, maskedEmail: "m***@example.test", requiresTotp: false } },
};
/** The rendered last step, with just enough of a document for the script: the card's own children, in order. */
async function refusedLastStep(kind: keyof typeof lastSteps, flow: string, refusal: Record<string, unknown>, locale: "zh-TW" | "en" = "zh-TW") {
 const config = { ...lastSteps[kind], persona: "tenant", purpose: "invite", unified: true, flow, csrf: "proof" };
 const html = inviteJoinPanel(config as Parameters<typeof inviteJoinPanel>[0], locale)!;
 const data = Object.fromEntries([...html.match(/<p id="line-status"[^>]*>/)![0].matchAll(/data-([a-z-]+)="([^"]*)"/g)].map(m => [m[1].replace(/-(.)/g, (_, c: string) => c.toUpperCase()), m[2]]));
 const box = () => ({ checked: true });
 const form = { id: "line-confirm", hidden: kind === "ticked", elements: { consent: box(), portalConsent: box(), emailCode: { value: "123456" } },
  onsubmit: undefined as undefined | ((e: { preventDefault(): void }) => Promise<void>) };
 const waiting = { id: "line-finishing", hidden: false }, extra = { id: "", hidden: false }, email = { id: "line-email-way", hidden: true };
 const status = { id: "line-status", hidden: true, textContent: "", dataset: data, parentElement: { children: [] as unknown[] }, after: (part: Record<string, unknown>) => { status.parentElement.children.push(part); } };
 status.parentElement.children = [extra, ...(kind === "ticked" ? [waiting] : []), form, status, ...(html.includes('id="line-email-way"') ? [email] : [])];
 const nodes: Record<string, unknown> = { "line-confirm": form, "line-status": status, "line-submit": { disabled: false }, ...(kind === "ticked" ? { "line-finishing": waiting } : {}) };
 const went: string[] = [];
 await runInNewContext(script + `\nrunLinePortal(${JSON.stringify(config)}, null);`, {
  document: { getElementById: (id: string) => nodes[id] ?? (id === "line-email-way" && html.includes(`id="${id}"`) ? email : undefined), createElement: () => ({ hidden: false }) },
  window: {}, location: { assign: (to: string) => went.push(to), replace: (to: string) => went.push(to) },
  setInterval: () => 0, clearInterval() {}, fetch: async () => ({ ok: false, json: async () => refusal }),
 });
 if (kind !== "ticked") await form.onsubmit!({ preventDefault() {} });
 return { html, went, status, form, waiting, extra, email };
}
test("PLT-76 AC11: a LINE account linked to another login says so, with the way to Email beside it and nothing else to press", async () => {
 for (const kind of ["consent", "ticked", "emailCode"] as const) {
  const r = await refusedLastStep(kind, slotFlow, { error: "identity_conflict", linked: true });
  assert.equal(r.status.hidden, false, kind);
  assert.equal(r.status.textContent, linkedText["zh-TW"], kind);
  assert.deepEqual([r.form.hidden, r.extra.hidden, r.email.hidden, r.went], [true, true, false, []], kind);
  assert.ok(r.html.includes(`<a id="line-email-way" class="inv-v3-btn pri" href="/accept/${slotFlow}?mode=create" hidden>用 Email 加入</a>`), kind);
  // Any other conflict keeps the general sentence: it may not be about another login.
  const other = await refusedLastStep(kind, slotFlow, { error: "identity_conflict" });
  assert.equal(other.status.textContent, "請重新登入或開啟邀請。", kind);
  assert.equal(other.email.hidden, true, kind);
  // Without an invitation address of its own there is no link to offer.
  const inLine = await refusedLastStep(kind, "opaque", { error: "identity_conflict", linked: true });
  assert.equal(inLine.status.textContent, linkedText["zh-TW"], kind);
  assert.doesNotMatch(inLine.html, /line-email-way/, kind);
 }
 assert.ok(inviteJoinPanel(lastSteps.consent, "en")!.includes(`data-linked="${linkedText.en}"`));
});
test("PLT-59-AC10: a LINE that was disconnected says that Email works, with the way to the same invitation and nothing else to press", async () => {
 for (const [locale, text] of [["zh-TW", "邀請仍然有效，你可以直接用 Email 加入。"], ["en", "Your invitation still works, and you can join with Email right away."]] as const) for (const kind of ["consent", "ticked", "emailCode"] as const) {
  const refusal = { error: "join_by_email", company: "Example" };
  const phone = await refusedLastStep(kind, slotFlow, { ...refusal, way: slotFlow }, locale);
  assert.deepEqual([phone.status.textContent, phone.status.hidden, phone.form.hidden, phone.extra.hidden, phone.email.hidden, phone.went], [text, false, true, true, false, []], kind);
  // Inside LINE the answer brings the address.
  const inLine = await refusedLastStep(kind, "opaque", { ...refusal, way: "line-" + "b".repeat(24) }, locale);
  const shown = (inLine.status.parentElement.children as { id: string; hidden: boolean; href?: string; className?: string; textContent?: string }[]).filter(part => !part.hidden);
  assert.deepEqual(shown.map(part => part.id), ["line-status", "line-email-way"], kind);
  assert.deepEqual([shown[1].href, shown[1].className, shown[1].textContent], [`/accept/line-${"b".repeat(24)}?mode=create`, "inv-v3-btn pri", inviteAcceptCopy(locale).email], kind);
  // Only an address of this kind becomes a link.
  const other = await refusedLastStep(kind, "opaque", { ...refusal, way: "https://example.test/" }, locale);
  assert.equal(other.status.parentElement.children.some(part => (part as { id: string }).id === "line-email-way"), false, kind);
 }
});
test("PLT-76 AC11: signed in as another person, every last step goes to the page with the sign-out button", async () => {
 for (const kind of ["consent", "ticked", "emailCode"] as const) {
  const r = await refusedLastStep(kind, slotFlow, { error: "account_mismatch" });
  assert.deepEqual([r.went, r.status.hidden], [["/accept/" + slotFlow + "?line=incomplete"], true], kind);
 }
});

// OWN-37-AC4 / TEN-60-AC8: the invitation page of a pending signing, and the addresses a LINE join may land on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const here = createRequire(import.meta.url), src = new URL("../", import.meta.url);
const TOKEN = "T".repeat(43);

async function page(kind: "owner" | "tenant", signing: unknown, locale: "zh-TW" | "en" = "zh-TW", places = kind === "tenant" ? ["信義路 2 樓 A 房"] : []) {
  const asked: unknown[] = [];
  const mocks: Record<string, unknown> = {
    "next/headers": { headers: async () => new Headers(), cookies: async () => new Map() },
    "@/server/auth": { describeInviteForPage: async () => ({ view: { state: "ready", kind, email: "a@example.invalid", firm: "安居物業", collectEmail: false },
      page: { orgId: "org", firm: "安居物業", brandV3: true } }) },
    "@/server/session": { readSession: async () => null, requestPrefs: async () => ({ locale }) },
    "@/server/auth-actions": { actionAccept: async () => {}, actionAcceptInviteV3: async () => {} },
    "@/server/shown-terms": { shownTerms: async () => "shown" },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => null },
    "@/server/invite-identity": { describeInviteIdentity: async () => ({ role: kind, places }) },
    "@/server/signing-invite": { describeInviteSigning: async (...args: unknown[]) => { asked.push(args); return signing; } },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("app/accept/[token]/page.tsx", src), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } });
  const exports: { default?: typeof import("../app/accept/[token]/page").default } = {};
  new Function("require", "exports", "React", outputText)((name: string) => mocks[name]
    ?? here(name.startsWith("@/") ? fileURLToPath(new URL(name.slice(2), src)) : name), exports, React);
  const html = renderToStaticMarkup(await exports.default!({ params: Promise.resolve({ token: TOKEN }), searchParams: Promise.resolve({}) }));
  return { html, text: html.replace(/<[^>]*>/g, "|"), asked };
}
const open = { property: "信義路 2 樓", signBy: "2026-12-24T16:00:00.000Z", timezone: "Asia/Taipei" };

test("OWN-37-AC4 the invitation of a pending signing says so, with the property, the deadline and what comes next", async () => {
  const owner = await page("owner", open);
  assert.deepEqual(owner.asked, [[TOKEN, "owner"]]);
  assert.match(owner.text, /安居物業邀請你加入租多啦並簽署租約/);
  assert.match(owner.text, /身分\|+屋主・信義路 2 樓\|/);
  assert.match(owner.text, /簽署期限\|+12\/24（四）\|/);
  assert.match(owner.text, /加入後將直接進入簽署步驟。/);
  const tenant = await page("tenant", open);
  assert.match(tenant.text, /安居物業邀請你加入租多啦並簽署租約/);
  assert.match(tenant.text, /身分\|+租客・信義路 2 樓 A 房\|/);
  assert.match(tenant.text, /簽署期限\|+12\/24（四）\|/);
});

test("OWN-37-AC4 without an open signing, and in a language without the approved sentences, it is today's page", async () => {
  for (const locale of ["zh-TW", "en"] as const) for (const kind of ["owner", "tenant"] as const) {
    const today = await page(kind, null, locale);
    assert.doesNotMatch(today.text, /簽署/);
    if (kind === "owner") assert.doesNotMatch(today.text, /信義路/);
    if (locale === "en") assert.equal((await page(kind, open, locale)).html, today.html);
  }
});

const lease = "11111111-1111-4111-8111-111111111111", owner = `/o/leases/${lease}/esign`, tenant = `/t/lease/signing?caseId=${lease}&versionId=${lease}`;
const wrap = (path: string) => `/consent/portal?next=${encodeURIComponent(path)}`;
const bootstrap = () => {
  const visited: string[] = [];
  const sandbox: Record<string, unknown> = { URL, URLSearchParams, document: { getElementById: () => null }, window: {},
    location: { href: "https://local.test/liff", pathname: "/liff", origin: "https://local.test", assign: (path: string) => visited.push(path) }, history: { replaceState() {} } };
  runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
  return { sandbox, visited };
};

test("OWN-37-AC4 a LINE join may land on the signing of its own portal, and on nothing next to it", () => {
  const { sandbox } = bootstrap();
  const allowed = (persona: string, path: string) => runInNewContext(`lineLandingAllowed(${JSON.stringify(persona)},${JSON.stringify(path)})`, sandbox) as boolean;
  for (const [persona, mine, other] of [["owner", owner, tenant], ["tenant", tenant, owner]] as const) {
    for (const form of [mine, wrap(mine), `${wrap(mine)}&v=3`]) assert.equal(allowed(persona, form), true, form);
    for (const form of [other, wrap(other), `${wrap(other)}&v=3`, `${mine}/x`, `${mine}${mine.includes("?") ? "&" : "?"}step=sign`, `//evil.test${mine}`, wrap(`//evil.test${mine}`), wrap(wrap(mine)), `${wrap(mine)}&v=2`])
      assert.equal(allowed(persona, form), false, `${persona} ${form}`);
  }
  for (const form of [owner, tenant]) assert.equal(allowed("vendor", form), false);
  assert.equal(allowed("owner", "/o/leases/not-an-id/esign"), false);
});

test("OWN-37-AC4 the invitation form follows the server to the signing in both LINE entries", async () => {
  for (const unified of [true, false]) for (const [persona, path, expected] of [["owner", `${wrap(owner)}&v=3`, true], ["tenant", `${wrap(tenant)}&v=3`, true], ["tenant", wrap(owner), false]] as const) {
    const { sandbox, visited } = bootstrap();
    const form = { elements: { consent: { checked: true }, password: { value: "local-test-password" }, secondFactor: { value: "" } },
      onsubmit: undefined as undefined | ((event: { preventDefault(): void }) => Promise<void>) };
    Object.assign(sandbox, { document: { getElementById: (id: string) => id === "line-confirm" ? form : null },
      fetch: async () => ({ ok: true, json: async () => ({ next: path }) }),
      config: { unified, persona, purpose: "invite", verified: true, csrf: "proof", flow: "opaque", liffId: "id" },
      sdk: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "unused" } });
    await runInNewContext("runLinePortal(config,sdk)", sandbox);
    assert.ok(form.onsubmit); await form.onsubmit({ preventDefault() {} });
    // Joined and signed in, but the address is another role's: LINE's own entry goes to the person's start page.
    assert.deepEqual(visited, expected ? [path] : unified ? ["/t"] : [], `${unified ? "unified" : "separate"} ${persona} ${path}`);
  }
});

test("PLT-60 after a LINE join, an unknown address leads to the start page; without a confirmed session nothing opens", async () => {
  type Submit = { preventDefault(): void };
  for (const way of ["invite", "bind", "email code"] as const) for (const [next, session, expected] of [
    ["/unknown", "ok", ["/t"]], [wrap(owner), "ok", ["/t"]], [wrap(tenant), "ok", [wrap(tenant)]], ["/unknown", "refused", []], ["/unknown", "offline", []], ["/t", "refused", []]] as const) {
    const { sandbox, visited } = bootstrap(), checked: string[] = [];
    const status = { hidden: true, textContent: "", dataset: {} };
    const form = { elements: { consent: { checked: true }, portalConsent: { checked: true }, emailCode: { value: "123456" }, password: { value: "local-test-password" } },
      onsubmit: undefined as undefined | ((event: Submit) => Promise<void>) };
    Object.assign(sandbox, { document: { getElementById: (id: string) => id === "line-confirm" ? form : id === "line-status" ? status : id === "line-submit" ? { disabled: true } : null },
      setInterval: () => 1, clearInterval: () => {},
      fetch: async (path: string) => {
        checked.push(path);
        if (path !== "/api/line/links") return { ok: true, json: async () => ({ next }) };
        if (session === "offline") throw new Error("offline");
        return { ok: session === "ok", json: async () => ({}) };
      },
      config: { unified: true, persona: "tenant", purpose: way === "bind" ? "bind" : "invite", verified: true, csrf: "proof", flow: "opaque", liffId: "id", emailCode: { state: "code" } },
      sdk: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "unused" } });
    await runInNewContext(way === "email code" ? "runInviteEmailCode(config)" : "runLinePortal({...config,emailCode:undefined},sdk)", sandbox);
    assert.ok(form.onsubmit, way); await form.onsubmit({ preventDefault() {} });
    assert.deepEqual(visited, expected, `${way} ${next} ${session}`);
    assert.equal(checked.at(-1), "/api/line/links", `${way}: the session is checked last`);
  }
});

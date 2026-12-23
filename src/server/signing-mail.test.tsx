// TEN-63-AC3: a tenant's signing mail opens the lease it is about, also after signing in. No database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import ts from "typescript";
import { middleware } from "../middleware";
import { landingResponse } from "./b064-notification-landing";
import { consentGateTarget, consentNextPath } from "./consent-gate";
import { sessionEntryPath } from "./sign-out";

const here = createRequire(import.meta.url), src = new URL("../", import.meta.url);
const caseId = "11111111-1111-4111-8111-111111111111", versionId = "22222222-2222-4222-8222-222222222222";
const lease = "33333333-3333-4333-8333-333333333333";
const query = `caseId=${caseId}&versionId=${versionId}`, target = `/t/lease/signing?${query}`, opened = `/t/lease?${query}&opened=1`;
class Moved extends Error { constructor(readonly to: string) { super("redirect"); } }
const redirect = (to: string): never => { throw new Moved(to); };

function load(path: string, mocks: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, src), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } });
  const exports: Record<string, (...args: never[]) => Promise<unknown>> = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name]
    ?? here(name.startsWith("@/") ? fileURLToPath(new URL(name.slice(2), src)) : name), exports);
  return exports;
}
type State = { session?: Record<string, unknown> | null; consent?: boolean; v3?: boolean; ownV3?: boolean; found?: string | null; fail?: boolean };
/** The signing belongs to "firm"; the reader's open company is "org". `v3` is the signing's company, `ownV3` the reader's. */
async function open(address: string, state: State = {}) {
  const session = state.session === undefined ? { kind: "tenant", orgId: "org", userId: "user" } : state.session, reads: unknown[] = [];
  const { GET } = load("app/t/lease/signing/route.ts", {
    "next/navigation": { redirect },
    "@/server/session": { readSession: async () => session },
    "@/server/consent-gate": { requireCurrentConsent: async () => state.consent === false ? new Response(null, { status: 403 }) : null },
    "@/server/brand-v3": { brandV3EnabledForOrg: async (id: string) => (id === "firm" ? state.v3 : state.ownV3) !== false },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "@/server/errors": { logServerError() {} },
    "@/server/b064-notification-landing": { landingResponse },
    "@/server/signing-mail": { signingMailLease: async (_s: unknown, ids: unknown) => { reads.push(ids); if (state.fail) throw Error("private"); return state.found ? { leaseId: state.found, orgId: "firm" } : null; } },
  });
  try {
    const answer = await (GET as unknown as (r: Request) => Promise<Response>)(new Request(`https://app.test${address}`));
    return { status: answer.status, to: answer.headers.get("location"), cookie: answer.headers.get("set-cookie"), cache: answer.headers.get("cache-control"), reads };
  } catch (error) { assert.ok(error instanceof Moved); return { status: 307, to: error.to, cookie: null, cache: null, reads }; }
}

test("TEN-63-AC3 the mail's address selects the signing's lease like the picker does, then opens the lease page", async () => {
  const answer = await open(target, { found: lease });
  assert.deepEqual([answer.status, answer.to, answer.cache], [303, opened, "private, no-store"]);
  assert.equal(answer.cookie, landingResponse({ location: "/", leaseCookie: lease }, {}).headers.get("set-cookie"));
  assert.deepEqual(answer.reads, [{ caseId, versionId }]);
});

test("TEN-63-AC3 not yours, unknown and malformed get one answer: no access, no cookie, nothing about the lease", async () => {
  const unknown = await open(target, { found: null });
  assert.deepEqual([unknown.status, unknown.to, unknown.cookie], [303, "/t/notifications?denied=1", null]);
  for (const address of ["/t/lease/signing", `/t/lease/signing?caseId=${caseId}`, `/t/lease/signing?caseId=x&versionId=${versionId}`, `/t/lease/signing?lease=${lease}`]) {
    const answer = await open(address, { found: lease });
    assert.deepEqual([answer.status, answer.to, answer.cookie, answer.reads], [303, unknown.to, null, []], address);
  }
  const failed = await open(target, { fail: true });
  assert.deepEqual([failed.to, failed.cookie], ["/t/notifications?busy=1", null]);
});

test("TEN-63-AC3 the setting of the signing's company decides, whichever company the reader has open", async () => {
  const theirsOff = await open(target, { ownV3: false, found: lease });
  assert.equal(theirsOff.to, opened);
  assert.equal(theirsOff.cookie, landingResponse({ location: "/", leaseCookie: lease }, {}).headers.get("set-cookie"));
  for (const ownV3 of [true, false]) {
    // OFF for the signing's company: today's page, and the lease choice stays.
    const off = await open(target, { v3: false, ownV3, found: lease });
    assert.deepEqual([off.to, off.cookie], [opened, null]);
    // Not yours, unknown and malformed stay one answer, whatever either company has switched on.
    for (const v3 of [true, false]) for (const address of [target, "/t/lease/signing?caseId=x&versionId=y"]) {
      const none = await open(address, { v3, ownV3, found: null });
      assert.deepEqual([none.status, none.to, none.cookie], [303, "/t/notifications?denied=1", null]);
    }
  }
});

const forwarded = (address: string, sent: Record<string, string> = {}) => {
  const headers = middleware(new NextRequest(`https://app.test${address}`, { headers: sent })).headers;
  return { mail: headers.get("x-middleware-request-x-signing-mail"), link: headers.get("x-middleware-request-x-esign-link") };
};
test("TEN-63-AC3 a mail sent earlier points at the route once; the page it returns to stays", () => {
  assert.deepEqual(forwarded(`/t/lease?${query}`), { mail: target, link: `${caseId}/${versionId}` });
  // The voided sentence still reads the ids on the page the route returns to.
  assert.deepEqual(forwarded(opened), { mail: null, link: `${caseId}/${versionId}` });
  for (const address of ["/t/lease", `/t/lease?caseId=${caseId}`, target, `/t?${query}`, `/o/leases/${lease}/esign?${query}`])
    assert.equal(forwarded(address, { "x-signing-mail": "https://evil.test" }).mail, null, address);
  assert.equal(forwarded("/t/lease?caseId=//evil.test&versionId=%0a").mail, "/t/lease/signing?caseId=&versionId=");
});

async function layout(mail: string | null, state: { session?: unknown; consent?: boolean; v3?: boolean } = {}) {
  const session = state.session === undefined ? { kind: "tenant", orgId: "org", locale: "zh-TW" } : state.session;
  const { default: Layout } = load("app/t/layout.tsx", {
    "next/navigation": { redirect }, "next/headers": { headers: async () => new Headers({ "x-pathname": "/t/lease", ...(mail ? { "x-signing-mail": mail } : {}) }) },
    "@/components/link": () => null, "@/components/brand": { BrandImage: () => null },
    "@/server/session": { readSession: async () => session, getSession: async () => session ?? redirect("/login") },
    "@/server/consent-gate": { requireCurrentConsent: async (_s: unknown, _m: unknown, next: string) => { if (state.consent === false) redirect(`/consent/portal?next=${encodeURIComponent(consentNextPath(next, "/t"))}`); } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => state.v3 !== false },
    "@/server/line/tenant-entry": { tenantLineEntryEnabled: async () => false }, "@/server/line/shell-switch": { readLineSwitchForShell: async () => null },
    "@/server/b090-tenant-shell": { tenantShellView: async () => ({}) }, "@/components/v3/tenant/shell": { TenantShellV3: () => null },
  });
  try { await (Layout as unknown as (p: unknown) => Promise<unknown>)({ children: null }); return null; }
  catch (error) { if (error instanceof Moved) return error.to; throw error; }
}
test("TEN-63-AC3 the earlier mail keeps its target when signed out, before consent, and once signed in", async () => {
  assert.equal(await layout(target, { session: null }), `/login?next=${encodeURIComponent(target)}`);
  assert.equal(await layout(target, { consent: false }), `/consent/portal?next=${encodeURIComponent(target)}`);
  assert.equal(await layout(target), target);
  // Without the link, and with the flag OFF, the layout is as before.
  assert.equal(await layout(null, { session: null }), "/login");
  assert.equal(await layout(null), null);
  assert.equal(await layout(target, { v3: false }), null);
});

test("TEN-63-AC3 signed out, then back in: the whole address with its query survives sign-in and consent", async () => {
  const out = new URL((await open(target, { session: null })).to!, "https://app.test");
  assert.equal(out.pathname, "/login");
  const next = out.searchParams.get("next")!;
  assert.equal(next, target);
  // The sign-in form posts `next` back; run the real action with a sign-in that succeeds.
  let landed = "";
  const cookies = { set() {}, delete() {}, get: () => undefined };
  const any: unknown = new Proxy(() => undefined, { get: (_t, key) => key === "then" ? undefined : any });
  const real = new Set(["./public-origin", "./sign-out", "@/lib/cookie-names"]);
  const source = readFileSync(new URL("server/auth-actions.ts", src), "utf8");
  const mocks = Object.fromEntries([...source.matchAll(/from "([^"]+)"/g)].map(m => m[1]).filter(name => !real.has(name)).map(name => [name, any]));
  const actions = load("server/auth-actions.ts", { ...mocks,
    "next/navigation": { redirect: (to: string) => { landed = to; throw Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT" }); } },
    "next/headers": { cookies: async () => cookies, headers: async () => new Headers() },
    "./auth": { signIn: async () => ({ ok: true, token: "t", remember: false, destination: "app" }), sessionCookie: () => ({ name: "s", value: "v", options: {} }), CHALLENGE_COOKIE: "c", normalizeEmail: (v: string) => v } });
  const form = new FormData(); form.set("next", next); form.set("email", "a@example.invalid"); form.set("password", "local-test-password");
  await assert.rejects((actions.actionSignIn as unknown as (f: FormData) => Promise<void>)(form), /redirect/);
  assert.equal(landed, sessionEntryPath(target));
  // /auth/enter sends them on, through the consent page when that is still needed.
  const entry = new URL(landed, "https://app.test").searchParams.get("next")!;
  const consent = new URL(consentGateTarget(null, "portal", entry)!, "https://app.test");
  assert.deepEqual([consent.pathname, consentNextPath(consent.searchParams.get("next")!, "/t")], ["/consent/portal", target]);
  assert.equal(new URL((await open(target, { consent: false })).to!, "https://app.test").searchParams.get("next"), target);
});

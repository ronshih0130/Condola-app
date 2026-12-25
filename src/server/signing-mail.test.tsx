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
import { buildStoredConsent } from "./consent";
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
const ownerTarget = `/o/leases/signing?${query}`, ownerPage = `/o/leases/${lease}/esign`, ownerOpened = `${ownerPage}?${query}&opened=1`;
type State = { session?: Record<string, unknown> | null; consent?: boolean; v3?: boolean; ownV3?: boolean; found?: string | null; fail?: boolean };
/** The signing belongs to "firm"; the reader's open company is "org". `v3` is the signing's company, `ownV3` the reader's. */
async function open(address: string, state: State = {}) {
  const owner = address.startsWith("/o/");
  const session = state.session === undefined ? { kind: owner ? "owner" : "tenant", orgId: "org", userId: "user" } : state.session, reads: unknown[] = [];
  const find = async (_s: unknown, ids: unknown) => { reads.push(ids); if (state.fail) throw Error("private"); return state.found ? { leaseId: state.found, orgId: "firm" } : null; };
  const { GET } = load(owner ? "app/o/leases/signing/route.ts" : "app/t/lease/signing/route.ts", {
    "next/navigation": { redirect },
    "@/server/session": { readSession: async () => session },
    "@/server/consent-gate": { requireCurrentConsent: async () => state.consent === false ? new Response(null, { status: 403 }) : null },
    "@/server/brand-v3": { brandV3EnabledForOrg: async (id: string) => (id === "firm" ? state.v3 : state.ownV3) !== false },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "@/server/errors": { logServerError() {} },
    "@/server/b064-notification-landing": { landingResponse },
    "@/server/signing-mail": owner ? { signingMailOwnerLease: find } : { signingMailLease: find },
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
  // Spec-Change: OWN-37-AC1 — an owner's earlier mail (/o/leases/<lease>/esign with both ids) is passed on too; tested below.
  for (const address of ["/t/lease", `/t/lease?caseId=${caseId}`, target, `/t?${query}`, `/m/leases/${lease}/esign?${query}`])
    assert.equal(forwarded(address, { "x-signing-mail": "https://evil.test" }).mail, null, address);
  assert.equal(forwarded("/t/lease?caseId=//evil.test&versionId=%0a").mail, "/t/lease/signing?caseId=&versionId=");
});

async function layout(mail: string | null, state: { session?: unknown; consent?: boolean; v3?: boolean; pay?: string } = {}) {
  const session = state.session === undefined ? { kind: "tenant", orgId: "org", locale: "zh-TW" } : state.session;
  const { default: Layout } = load("app/t/layout.tsx", {
    "next/navigation": { redirect }, "next/headers": { headers: async () => new Headers({ "x-pathname": "/t/lease", ...(mail ? { "x-signing-mail": mail } : {}), ...(state.pay ? { "x-pay-link": state.pay } : {}) }) },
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

/** The sign-in form posts `next` back; the real action with a sign-in that succeeds. Where it lands. */
async function signInWith(next: string): Promise<string> {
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
  return landed;
}
test("TEN-63-AC3 signed out, then back in: the whole address with its query survives sign-in and consent", async () => {
  const out = new URL((await open(target, { session: null })).to!, "https://app.test");
  assert.equal(out.pathname, "/login");
  const next = out.searchParams.get("next")!;
  assert.equal(next, target);
  const landed = await signInWith(next);
  assert.equal(landed, sessionEntryPath(target));
  // /auth/enter sends them on, through the consent page when that is still needed.
  const entry = new URL(landed, "https://app.test").searchParams.get("next")!;
  const consent = new URL(consentGateTarget(null, "portal", entry)!, "https://app.test");
  assert.deepEqual([consent.pathname, consentNextPath(consent.searchParams.get("next")!, "/t")], ["/consent/portal", target]);
  assert.equal(new URL((await open(target, { consent: false })).to!, "https://app.test").searchParams.get("next"), target);
});

/** The owner's shell. Everything after the redirect is another page's business, so reaching it is "stays". */
async function ownerLayout(mail: string | null, state: { session?: unknown; consent?: boolean; v3?: boolean; pay?: string } = {}) {
  const session = state.session === undefined ? { kind: "owner", orgId: "org", locale: "zh-TW" } : state.session;
  const any: unknown = new Proxy(() => undefined, { get: (_t, key) => key === "then" ? undefined : any });
  const source = readFileSync(new URL("app/o/layout.tsx", src), "utf8");
  const mocks = Object.fromEntries([...source.matchAll(/from "(@\/(?:server|components)\/[^"]+)"/g)].map(m => [m[1], any]));
  const { default: Layout } = load("app/o/layout.tsx", { ...mocks,
    "next/navigation": { redirect }, "next/headers": { headers: async () => new Headers({ "x-pathname": state.pay ? "/o" : ownerPage, ...(mail ? { "x-signing-mail": mail } : {}), ...(state.pay ? { "x-pay-link": state.pay } : {}) }) },
    "@/server/session": { readSession: async () => session, getSession: async () => session ?? redirect("/login") },
    "@/server/consent-gate": { requireCurrentConsent: async (_s: unknown, _m: unknown, next: string) => { if (state.consent === false) redirect(`/consent/portal?next=${encodeURIComponent(consentNextPath(next, "/o"))}`); } },
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => state.v3 !== false },
    "@/server/b062-owner-overview": { ownerOverviewLayoutBypass: async () => true },
  });
  try { await (Layout as unknown as (p: unknown) => Promise<unknown>)({ children: null }); return "stays"; }
  catch (error) { if (error instanceof Moved) return error.to; throw error; }
}

test("OWN-37-AC1 an owner's signing mail opens the signing in its own company, whichever company is open", async t => {
  const before = process.env.CONDOLA_ENV; t.after(() => { if (before === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = before; });
  process.env.CONDOLA_ENV = "production";
  for (const ownV3 of [true, false]) {
    const answer = await open(ownerTarget, { found: lease, ownV3 });
    // The remembered company, for this host only; no lease choice, no session.
    assert.deepEqual([answer.status, answer.to, answer.cookie, answer.cache], [303, ownerOpened, "condola_org=firm; Path=/; SameSite=Lax; HttpOnly; Secure", "private, no-store"]);
    assert.deepEqual(answer.reads, [{ caseId, versionId }]);
    const off = await open(ownerTarget, { found: lease, v3: false, ownV3 });
    assert.deepEqual([off.to, off.cookie], [ownerOpened, null], "the signing's company has 3.0 off: the page, and nothing written");
  }
});

test("OWN-37-AC1 owner: not yours, unknown and malformed get one answer; a failed read says so and writes nothing", async () => {
  const none = await open(ownerTarget, { found: null });
  assert.deepEqual([none.status, none.to, none.cookie, none.cache], [303, "/o/notifications?denied=1", null, "private, no-store"]);
  for (const address of ["/o/leases/signing", `/o/leases/signing?caseId=${caseId}`, `/o/leases/signing?caseId=x&versionId=${versionId}`]) {
    const { reads, ...answer } = await open(address, { found: lease });
    assert.deepEqual([answer, reads], [{ status: none.status, to: none.to, cookie: none.cookie, cache: none.cache }, []], address);
  }
  const failed = await open(ownerTarget, { fail: true });
  assert.deepEqual([failed.to, failed.cookie], ["/o/notifications?busy=1", null]);
});

test("OWN-37-AC1 an owner's mail sent earlier still works: signed out, before consent, and with any company open", async () => {
  assert.deepEqual(forwarded(`${ownerPage}?${query}`, { "x-signing-mail": "https://evil.test" }), { mail: ownerTarget, link: `${caseId}/${versionId}` });
  assert.deepEqual(forwarded(ownerOpened), { mail: null, link: `${caseId}/${versionId}` }, "the page the route opens stays");
  for (const address of [ownerPage, `${ownerPage}?caseId=${caseId}`, ownerTarget, `/o/leases/${lease}/settlement?${query}`]) assert.equal(forwarded(address).mail, null, address);
  assert.equal(await ownerLayout(ownerTarget, { session: null }), `/login?next=${encodeURIComponent(ownerTarget)}`);
  assert.equal(await ownerLayout(ownerTarget, { consent: false }), `/consent/portal?next=${encodeURIComponent(ownerTarget)}`);
  // The open company may be another one, so its own 3.0 setting doesn't matter.
  for (const v3 of [true, false]) assert.equal(await ownerLayout(ownerTarget, { v3 }), ownerTarget);
  // Without such a link the layout is as before, and a tenant's address is never followed here.
  assert.equal(await ownerLayout(null, { session: null }), "/login");
  assert.equal(await ownerLayout(null, { consent: false }), `/consent/portal?next=${encodeURIComponent(ownerPage)}`);
  for (const mail of [null, target]) assert.equal(await ownerLayout(mail), "stays");
  assert.equal(await layout(ownerTarget), null);
  // Signed out on the route itself, and before consent: the whole address survives.
  assert.equal((await open(ownerTarget, { session: null })).to, `/login?${new URLSearchParams({ next: ownerTarget })}`);
  assert.equal(new URL((await open(ownerTarget, { consent: false })).to!, "https://app.test").searchParams.get("next"), ownerTarget);
});

// The same for the link in a rent reminder, which names the lease whose bill it is about.
const bill = `/t/pay?lease=${lease}&via=n`;
const payLink = (address: string, sent: Record<string, string> = {}) =>
  middleware(new NextRequest(`https://app.test${address}`, { headers: sent })).headers.get("x-middleware-request-x-pay-link");
test("a reminder's link is passed on as one lease of the tenant's payment page, and nothing else", () => {
  assert.equal(payLink(bill), bill);
  assert.equal(payLink(`/t/pay?via=n&lease=${lease.toUpperCase()}&report=1&error=x&next=//evil.test`), bill);
  assert.equal(payLink(`/t/pay?lease=${lease}&via=https://evil.test`), `/t/pay?lease=${lease}`);
  // TEN-68-AC1: with the bill of the reminder; its id alone, and only in a reminder's link.
  const invoice = "22222222-2222-4222-8222-222222222222";
  assert.equal(payLink(`${bill}&invoice=${invoice}`), `${bill}&invoice=${invoice}`);
  assert.equal(payLink(`/t/pay?invoice=${invoice}&report=1&via=n&lease=${lease}&next=//evil.test`), `${bill}&invoice=${invoice}`);
  assert.equal(payLink(`${bill}&invoice=//evil.test`), bill);
  assert.equal(payLink(`/t/pay?lease=${lease}&invoice=${invoice}`), `/t/pay?lease=${lease}`);
  const other = ["/t/pay", "/t/pay?lease=//evil.test", "/t/pay?lease=/%5Cevil.test", "/t/pay?lease=%252F%252Fevil.test", `/t/pay?lease=${lease}%2F..%2Fm`, `/t/pay?lease=${lease}%0a`,
    `/t/pay/x?lease=${lease}`, `/%74/pay?lease=//evil.test`, `/t?lease=${lease}`, `/m/pay?lease=${lease}`, `/o/pay?lease=${lease}`];
  // A header the browser sends itself never counts.
  for (const address of other) assert.equal(payLink(address, { "x-pay-link": "https://evil.test" }), null, address);
});
for (const bill of [`/t/pay?lease=${lease}&via=n`, `/t/pay?lease=${lease}&via=n&invoice=22222222-2222-4222-8222-222222222222`]) test(`a reminder's link keeps its bill when signed out and before consent, and signing in leads there (${bill.split("?")[1].split("&").length} keys)`, async () => {
  assert.equal(await layout(null, { session: null, pay: bill }), `/login?next=${encodeURIComponent(bill)}`);
  assert.equal(await layout(null, { consent: false, pay: bill }), `/consent/portal?next=${encodeURIComponent(bill)}`);
  assert.equal(await layout(null, { pay: bill }), null, "signed in: the page itself opens");
  assert.equal(await signInWith(bill), sessionEntryPath(bill));
  const entry = new URL(sessionEntryPath(bill), "https://app.test").searchParams.get("next")!;
  assert.equal(consentGateTarget(buildStoredConsent("portal"), "portal", entry), null, "terms accepted: /auth/enter goes on to the bill");
  const consent = new URL(consentGateTarget(null, "portal", entry)!, "https://app.test");
  assert.equal(consentNextPath(consent.searchParams.get("next")!, "/t"), bill);
});
test("a reminder's link leads nowhere else: another host, or the staff and owner side", async () => {
  for (const pay of ["https://evil.test", "//evil.test", "/\\evil.test", "\\\\evil.test", "/\tevil.test", "javascript:alert(1)"]) assert.equal(await layout(null, { session: null, pay }), "/login", pay);
  // Somebody else signs in on that device: staff and owners are sent to their own side, as from any tenant page.
  for (const kind of ["staff", "owner"]) assert.equal(await layout(null, { session: { kind, orgId: "org", locale: "zh-TW" }, pay: bill }), "/m", kind);
});

// And for the link in the owner's reminder, which names the payment to be confirmed.
const paid = `/o?payment=${lease}`;
test("PLT-55-AC8 the owner's reminder is passed on as one payment, and nothing else", () => {
  assert.equal(payLink(paid), paid);
  assert.equal(payLink(`/o?payment=${lease.toUpperCase()}`, { "x-pay-link": "https://evil.test" }), paid);
  for (const address of ["/o", "/o?payment=", "/o?payment=1", "/o?payment=//evil.test", `${paid}&payment=${lease}`, `${paid}&next=/m`, `${paid}&paymentRecords=1`, `/o?Payment=${lease}`, `/o?payments=${lease}`, `${paid}%0a`,
    `/o/statements?payment=${lease}`, `/t?payment=${lease}`, `/m?payment=${lease}`]) assert.equal(payLink(address, { "x-pay-link": "https://evil.test" }), null, address);
});
test("PLT-55-AC8 the owner's reminder keeps its payment when signed out and before the terms, and signing in leads there", async () => {
  assert.equal(await ownerLayout(null, { session: null, pay: paid }), `/login?next=${encodeURIComponent(paid)}`);
  assert.equal(await ownerLayout(null, { consent: false, pay: paid }), `/consent/portal?next=${encodeURIComponent(paid)}`);
  assert.equal(await ownerLayout(null, { pay: paid }), "stays", "signed in: the page itself opens");
  assert.equal(await signInWith(paid), sessionEntryPath(paid));
  const entry = new URL(sessionEntryPath(paid), "https://app.test").searchParams.get("next")!;
  assert.equal(consentGateTarget(buildStoredConsent("portal"), "portal", entry), null, "terms accepted: /auth/enter goes on to the payment");
  const consent = new URL(consentGateTarget(null, "portal", entry)!, "https://app.test");
  assert.equal(consentNextPath(consent.searchParams.get("next")!, "/o"), paid);
});
test("PLT-55-AC8 the owner's reminder leads nowhere else, whoever signs in on that device", async () => {
  for (const pay of ["https://evil.test", "//evil.test", `//evil.test${paid}`, `${paid}&x=1`, `/o/statements?payment=${lease}`, bill, "/o", "?"]) assert.equal(await ownerLayout(null, { session: null, pay }), "/login", pay);
  for (const kind of ["staff", "tenant"]) assert.equal(await ownerLayout(null, { session: { kind, orgId: "org", locale: "zh-TW" }, pay: paid }), "/m", kind);
});

// TEN-64-AC7: one of the tenant's own leases in another company opens that company. No database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { landingResponse } from "./b064-notification-landing";

const here = createRequire(import.meta.url), src = new URL("../", import.meta.url);
const A = "00000000-0000-4000-8000-0000000000a1", B = "00000000-0000-4000-8000-0000000000b2";
class Moved extends Error { constructor(readonly to: string) { super("redirect"); } }
const redirect = (to: string): never => { throw new Moved(to); };
function load(path: string, mocks: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, src), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  const exports: Record<string, (...args: never[]) => Promise<unknown>> = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? here(name.startsWith("@/") ? fileURLToPath(new URL(name.slice(2), src)) : name), exports);
  return exports;
}
type State = { session?: Record<string, unknown> | null; consent?: boolean; found?: { ended: boolean } | null; fail?: boolean };
async function open(address: string, state: State = {}) {
  const asked: string[] = [];
  const { GET } = load("app/t/lease/open/route.ts", {
    "next/navigation": { redirect },
    "@/server/session": { readSession: async () => state.session === undefined ? { kind: "tenant", orgId: "org", userId: "user", leaseId: A } : state.session },
    "@/server/consent-gate": { requireCurrentConsent: async () => state.consent === false ? new Response(null, { status: 403 }) : null },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "@/server/errors": { logServerError() {} }, "@/server/b064-notification-landing": { landingResponse },
    "@/server/tenant-own-lease": { tenantOwnLease: async (_s: unknown, id: string) => { asked.push(id); if (state.fail) throw Error("private"); return state.found ? { leaseId: id, orgId: "firm", ...state.found } : null; } },
  });
  try {
    const answer = await (GET as unknown as (r: Request) => Promise<Response>)(new Request(`https://app.test${address}`));
    return { status: answer.status, to: answer.headers.get("location"), cookies: answer.headers.getSetCookie(), cache: answer.headers.get("cache-control"), asked };
  } catch (error) { assert.ok(error instanceof Moved); return { status: 307, to: error.to, cookies: [], cache: null, asked }; }
}
const href = async (lease: string, to: string) => (await import("../lib/lease-open")).leaseOpenHref(lease, to);
const cookies = (landing: object) => landingResponse({ location: "/", ...landing }, {}).headers.getSetCookie();

test("TEN-64-AC7 a running lease becomes the chosen one, as in the picker; the page keeps its link and is not sent here again", async () => {
  const answer = await open(await href(B, `/t/pay?lease=${B}&via=n&month=2026-12`), { found: { ended: false } });
  assert.deepEqual([answer.status, answer.to, answer.cache], [303, `/t/pay?lease=${B}&via=n&month=2026-12&opened=1&switched=1`, "private, no-store"]);
  assert.deepEqual(answer.cookies, cookies({ leaseCookie: B }));
  const plain = await open(await href(B, "/t/repair"), { found: { ended: false } });
  assert.equal(plain.to, "/t/repair"); assert.deepEqual(plain.cookies, cookies({ leaseCookie: B }));
  const first = await open(await href(B, `/t/pay?lease=${B}&via=n`), { found: { ended: false }, session: { kind: "tenant", orgId: "org", leaseId: null } });
  assert.equal(first.to, `/t/pay?lease=${B}&via=n&opened=1`, "nothing was chosen before, so nothing is said");
});

test("TEN-64-AC7 a lease that has ended opens its company and leaves no lease chosen", async () => {
  const answer = await open(await href(B, `/t/pay?lease=${B}&via=n`), { found: { ended: true } });
  assert.equal(answer.to, `/t/pay?lease=${B}&via=n&opened=1`);
  assert.deepEqual(answer.cookies, cookies({ noLease: true, orgCookie: "firm" }));
  assert.match(answer.cookies[0], /^condola_lease=; .*Max-Age=0/); assert.match(answer.cookies[1], /^condola_org=firm; .*HttpOnly/);
});

test("TEN-64-AC7 not yours, unknown and malformed get one answer; a failure says to try again; nothing is written", async () => {
  for (const [address, state] of [[await href(B, "/t/pay"), { found: null }], ["/t/lease/open", {}], ["/t/lease/open?lease=x&to=%2Ft%2Fpay", { found: { ended: false } }]] as [string, State][]) {
    const answer = await open(address, state); assert.deepEqual([answer.status, answer.to, answer.cookies], [303, "/t/notifications?denied=1", []]);
  }
  const failed = await open(await href(B, "/t/pay"), { fail: true });
  assert.deepEqual([failed.to, failed.cookies], ["/t/notifications?busy=1", []]);
});

test("TEN-64-AC7 it leads to tenant pages only, about the lease it opened", async () => {
  for (const to of ["https://example.test/t/pay", "//example.test/t/pay", "/m", "/t/../m", "/t/pay/../../m", "/t/history/x", "t/pay", ""])
    assert.equal((await open(await href(B, to), { found: { ended: false } })).to, "/t", to);
  assert.equal((await open(await href(B, `/t/pay?lease=${A}`), { found: { ended: false } })).to, `/t/pay?lease=${B}&opened=1`);
});

test("TEN-64-AC7 a page that needs a lease first says where the choice leads: 繳款, its report form, 訊息, the repair form", async () => {
  const { selectedLease } = load("lib/tenant-lease.ts", { "next/navigation": { redirect }, "@/server/session": {}, "@/server/queries": { tenantLeases: async () => [{ lease_id: A }, { lease_id: B }] } }) as unknown as { selectedLease: (s: object, to?: string) => Promise<{ lease: { lease_id: string } }> };
  const asks = async (to?: string) => selectedLease({ leaseId: null }, to).then(() => null, error => { assert.ok(error instanceof Moved); return error.to; });
  assert.equal(await asks(), "/t");
  for (const to of ["/t/pay", "/t/pay?report=1", "/t/messages", "/t/repair?new=1"]) {
    assert.deepEqual([...new URL((await asks(to))!, "https://app.test").searchParams], [["to", to]]);
    const answer = await open(await href(B, to), { found: { ended: false } });
    assert.equal(answer.to, to); assert.deepEqual(answer.cookies, cookies({ leaseCookie: B }));
  }
  assert.equal((await selectedLease({ leaseId: B }, "/t/pay")).lease.lease_id, B);
});

test("TEN-64-AC7 signed out or before consent, the whole address comes back", async () => {
  const address = await href(B, `/t/pay?lease=${B}&via=n`);
  for (const [state, page] of [[{ session: null }, "/login"], [{ consent: false }, "/consent/portal"]] as [State, string][]) {
    const answer = await open(address, state), url = new URL(answer.to!, "https://app.test");
    assert.equal(url.pathname, page); assert.equal(url.searchParams.get("next"), address); assert.deepEqual(answer.asked, []);
  }
});

test("TEN-64-AC7 a page never shows a lease of a company that isn't open; the chosen lease and one company stay as they are", async () => {
  const { openLeaseCompany } = load("lib/lease-open.ts", { "next/navigation": { redirect } }) as unknown as { openLeaseCompany: (...args: unknown[]) => void };
  const run = (leaseId: string | null, org: string) => {
    try { openLeaseCompany({ orgId: "org", leaseId }, { lease_id: B, org_id: org }, "/t/repair"); return null; }
    catch (error) { assert.ok(error instanceof Moved); return error.to; }
  };
  const there = await href(B, "/t/repair");
  assert.equal(run(null, "firm"), there); assert.equal(run(A, "firm"), there, "the chosen lease is no longer a running one");
  assert.equal(run(B, "firm"), null, "chosen already: never sent round again"); assert.equal(run(null, "org"), null); assert.equal(run(A, "org"), null);
  for (const [file, page] of [["page", "/t"], ["pay/page", "/t/pay"], ["repair/page", "/t/repair"], ["lease/page", "/t/lease"], ["messages/page", "/t/messages"]])
    assert.ok(readFileSync(new URL(`app/t/${file}.tsx`, src), "utf8").includes(`openLeaseCompany(session, lease, "${page}")`), file);
});

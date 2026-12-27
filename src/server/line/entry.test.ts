import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { chooseBoundContext, createUnifiedLiffHandlers, lineEntryPanel, type BoundContext, type EntryAdmission } from "./entry";
import { handoffReturnPath, TENANT_PAGES } from "./handoff-return";
import { parseLiffSelectors } from "./liff-url";
import type { LinePersona } from "./login-token";
import { phoneCookieNames } from "./phone-return";
import { switchReference, switchReferenceMatches, sortSwitchContexts } from "./switch";
import { LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_JOIN_RECOVERY_COOKIE } from "./login-routes";
const org = "00000000-0000-4000-8000-000000000001", otherOrg = "00000000-0000-4000-8000-000000000002";
const ctx = (persona: BoundContext["persona"], org_id = org): BoundContext => ({ persona, org_id, user_id: "user", identity_id: "identity" });
const proof = { browser: "b".repeat(43), csrf: "c".repeat(43) };
const admission: EntryAdmission = { scopes: [{ org_id: org, persona: "tenant" }], channel: { id: "channel", liff_id: "1234567890-Shared", login_channel_id: "public", login_channel_secret_ref: "ref", line_provider_id: "provider" } };
test("PLT-34-AC4 single, last-used, first open and stale preference route only current contexts", () => {
 assert.equal(chooseBoundContext([]), null);
 assert.deepEqual(chooseBoundContext([ctx("owner")]), { context: ctx("owner"), showSwitch: false });
 assert.deepEqual(chooseBoundContext([ctx("vendor"), ctx("owner"), ctx("tenant")]), { context: ctx("tenant"), showSwitch: true });
 assert.deepEqual(chooseBoundContext([ctx("owner"), ctx("tenant")], ctx("owner")), { context: ctx("owner"), showSwitch: false });
 assert.equal(chooseBoundContext([ctx("tenant"), ctx("tenant")])?.showSwitch, false);
 assert.equal(chooseBoundContext([ctx("tenant"), ctx("tenant", otherOrg)])?.showSwitch, true);
 assert.equal(chooseBoundContext([ctx("tenant"), ctx("owner")], ctx("vendor"))?.context.persona, "tenant");
 assert.equal(chooseBoundContext([ctx("tenant"), { ...ctx("owner"), user_id: "foreign" }]), null);
});
test("PLT-34-AC4 opaque selection references expire and isolate browser, session and identity", () => {
 const at = 1_700_000_000_000, row = ctx("tenant"), reference = switchReference(row, proof, "session", at);
 assert.equal(switchReferenceMatches(reference, row, proof, "session", at + 1000), true);
 for (const [scope, browser, session, now] of [[{ ...row, identity_id: "foreign" }, proof, "session", at], [row, { ...proof, browser: "z".repeat(43) }, "session", at], [row, proof, "foreign-session", at], [row, proof, "session", at + 300_000]] as const) assert.equal(switchReferenceMatches(reference, scope, browser, session, now), false);
});
test("PLT-34-AC4 SH-SWITCH order is staff, tenant, owner, vendor; current company first within role", () => {
 const rows = [ctx("vendor"), ctx("owner"), ctx("tenant", otherOrg), ctx("tenant")].map(row => ({ ...row, staff: false, sample: false, company: row.org_id }));
 assert.deepEqual(sortSwitchContexts([...rows, { ...ctx("owner"), persona: "manager", staff: true, company: "staff" }], org).map(row => [row.persona,row.org_id]), [["manager",org],["tenant",org],["tenant",otherOrg],["owner",org],["vendor",org]]);
 assert.equal(sortSwitchContexts([{ ...rows[0], staff: true, sample: true }, ...rows], org).at(-1)?.sample, true);
});
test("PLT-34-AC4 neutral GET ignores primary query and reuses proof cookies", async () => {
 const request = new Request("https://local.test/liff", { headers: { cookie: `${LINE_BROWSER_COOKIE}=${proof.browser}; ${LINE_CSRF_COOKIE}=${proof.csrf}` } });
 Object.defineProperty(request, "url", { get() { throw new Error("primary URL read before SDK init"); } });
 const response = await createUnifiedLiffHandlers({ admission: async () => admission }).GET(request);
 assert.equal(response.status, 200); assert.match(response.headers.get("set-cookie")!, new RegExp(proof.browser));
 const html = await response.text(); assert.match(html, /1234567890-Shared/); assert.doesNotMatch(html, /data-line-portal|line-confirm/);
 assert.equal(response.headers.get("cache-control"), "no-store");
});
test("PLT-34-AC4 neutral GET never replaces missing flow proof, including an SDK primary URL", async () => {
 for (const suffix of [`?portal=tenant&flow=${"a".repeat(43)}`, "?liff.state=opaque", ""]) {
  const request = new Request(`https://local.test/liff${suffix}`);
  Object.defineProperty(request, "url", { get() { throw new Error("primary URL inspection"); } });
  const response = await createUnifiedLiffHandlers({ admission: async () => admission }).GET(request);
  assert.equal(response.status, 200); assert.equal(response.headers.get("set-cookie"), null);
 }
});
test("PLT-34-AC4 fresh proof starts after restored non-flow input with same-origin JSON; lost flow and foreign origin deny", async () => {
 let calls = 0;
 const handler = createUnifiedLiffHandlers({ admission: async () => admission, resolve: async input => {
  calls++; assert.match(input.proof.browser, /^[\w-]{43}$/);
  return { kind: "portal", config: { unified: true, persona: "tenant", orgId: org, flow: null, csrf: input.proof.csrf, liffId: "1234567890-Shared" } };
 } });
 for (const [query, origin, allowed] of [[`?portal=tenant&org=${org}`, "https://local.test", true],
  [`?portal=tenant&flow=${"a".repeat(43)}`, "https://local.test", false], [`?portal=tenant&org=${org}`, "https://foreign.test", false],
  ["?liff.state=opaque", "https://local.test", false]] as const) {
  const response = await handler.POST(new Request("https://local.test/api/line/entry", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ query, csrf: "" }) }));
  assert.equal(response.status === 200, allowed);
  if (allowed) assert.match(response.headers.get("set-cookie")!, /condola_line_browser=.*HttpOnly/);
  else assert.equal(response.headers.get("set-cookie"), null);
 }
 assert.equal(calls, 1);
});
test("PLT-34-AC4 explicit links go directly to the requested portal and never invoke discovery", async () => {
 let resolved = false;
 const response = await createUnifiedLiffHandlers({ admission: async () => admission, resolve: async input => {
  assert.deepEqual(input.selectors, { kind: "portal", portal: "tenant", org }); resolved = true;
  return { kind: "portal", config: { unified: true, liffId: admission.channel.liff_id, orgId: org, persona: "tenant", csrf: proof.csrf, flow: null } };
 } }).POST(new Request("https://local.test/api/line/entry", { method: "POST", headers: { origin: "https://local.test", "content-type": "application/json", cookie: `${LINE_BROWSER_COOKIE}=${proof.browser}; ${LINE_CSRF_COOKIE}=${proof.csrf}` }, body: JSON.stringify({ query: `?portal=tenant&org=${org}`, csrf: proof.csrf }) }));
 assert.equal(response.status, 200); assert.equal(resolved, true); assert.equal((await response.json()).config.persona, "tenant");
});
test("PLT-34-AC4 panel escapes company text and retains approved invite form without role picker", () => {
 const html = lineEntryPanel({ unified: true, persona: "owner", liffId: "id", orgId: org, flow: "flow", csrf: "csrf", purpose: "invite", company: '<script>alert(1)</script>' }, "zh-TW");
 assert.match(html, /&lt;script&gt;/); assert.match(html, /line-confirm/); assert.doesNotMatch(html, /<script|data-line-portal/);
});
const script = readFileSync("public/line-bootstrap.js", "utf8");
function client(config: Record<string, unknown>, sdk: Record<string, unknown>, search = "", response?: Response, initialPanel = "") {
 const events: string[] = [], children: { tag: string; textContent?: string; href?: string; className?: string }[] = [];
 const panel = { innerHTML: initialPanel, replaceChildren(...nodes: typeof children) { this.innerHTML = ""; children.splice(0, children.length, ...nodes); } };
 const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : null, createElement: (tag: string) => ({ tag }) }, window: {},
  location: { href: `https://local.test/liff${search}`, origin: "https://local.test", assign: (path: string) => events.push(path) },
  fetch: async (path: string, options: { body: string }) => { events.push(path); const b = JSON.parse(options.body); assert.equal(b.query, search); return response ?? { ok: true, json: async () => ({ kind: "portal", config: { persona: "tenant" }, panel: "<p>existing copy</p>" }) }; }, config, sdk,
 };
 runInNewContext(script, sandbox);
 return { events, panel, children, run: () => runInNewContext("runUnifiedEntry(config,sdk)", sandbox) };
}
async function reauthClient(search: string, response: Response, lineLoggedIn = true) {
 const html = await (await createUnifiedLiffHandlers({ admission: async () => admission }).GET(new Request("https://local.test/liff"))).text();
 const config = JSON.parse(/id="line-bootstrap">(.*?)<\/script>/.exec(html)![1]);
 const initialPanel = /id="line-panel">(.*?)<\/div>/.exec(html)![1];
 return { ...client(config, { init: async () => {}, isLoggedIn: () => lineLoggedIn, getIDToken: () => "in-memory" }, search, response, initialPanel), initialPanel };
}
test("PLT-34-AC4 signed-out manage entry displays approved LIFF-REAUTH copy and login with manage return path", async () => {
 for (const [lineLoggedIn, suffix] of [[true, ""], [false, "&next=%2Ft"]] as const) {
  const search = `?portal=tenant&org=${org}&mode=manage${suffix}`;
  const fixture = await reauthClient(search + "&liff.example=provider-state&code=fixture&state=fixture", Response.json({ error: "reauth_required" }, { status: 401 }), lineLoggedIn);
  assert.equal(await fixture.run(), null);
  assert.deepEqual(fixture.children, [
   { tag: "p", textContent: "尚未登入租多啦，請先登入後再繼續。" },
   { tag: "a", textContent: "登入", className: "line-primary", href: `/login?next=${encodeURIComponent("/liff" + search)}` },
  ]);
  assert.equal(fixture.panel.innerHTML, "");
  assert.deepEqual(fixture.events, ["/api/line/entry"]);
 }
});
test("PLT-34-AC4 somebody else is signed in: the sentence and 登出, never whose account; any other conflict keeps today's panel", async () => {
 const other = await reauthClient("?portal=tenant", Response.json({ error: "account_mismatch" }, { status: 409 }));
 assert.equal(await other.run(), null);
 assert.equal(other.panel.innerHTML, '<p role="status">此瀏覽器目前登入的是另一個帳號。請先登出，再從 LINE 重新開啟。</p><form method="post" action="/api/auth/sign-out"><button type="submit">登出</button></form>');
 for (const [status, error] of [[409, "already_consumed"], [401, "account_mismatch"], [500, "account_mismatch"]] as const) {
  const fixture = await reauthClient("?portal=tenant", Response.json({ error }, { status }));
  assert.equal(await fixture.run(), null);
  assert.match(fixture.panel.innerHTML, /使用 Email 登入/); assert.doesNotMatch(fixture.panel.innerHTML, /登出/);
 }
 // The button may send its form: only to this site.
 const page = await createUnifiedLiffHandlers({ admission: async () => admission }).GET(new Request("https://local.test/liff"));
 assert.match(page.headers.get("Content-Security-Policy") ?? "", /(^|; )form-action 'self'(;|$)/);
 const en = await (await createUnifiedLiffHandlers({ admission: async () => admission }).GET(new Request("https://local.test/liff", { headers: { Cookie: "condola_locale=en" } }))).text();
 assert.match(JSON.parse(/id="line-bootstrap">(.*?)<\/script>/.exec(en)![1]).otherAccountPanel, /Another account is signed in on this browser\. Please sign out, then open this again from LINE\..*Sign out/);
});
test("PLT-34-AC4 other entry failures retain the existing error panel", async () => {
 for (const [search, status, error] of [
  [`?portal=tenant&org=${org}&mode=manage`, 500, "reauth_required"],
  [`?portal=tenant&org=${org}&mode=manage`, 401, "line_unavailable"],
  [`?portal=tenant&org=${org}`, 401, "reauth_required"],
  [`?portal=tenant&flow=${"a".repeat(43)}`, 401, "reauth_required"],
 ] as const) {
  const fixture = await reauthClient(search, Response.json({ error }, { status }));
  assert.equal(await fixture.run(), null);
  // Spec-Change: docs/plt59/line-reentry-fix.md (Bug A: fallback only after failure).
  assert.doesNotMatch(fixture.initialPanel, /使用 Email 登入|請重新登入或開啟邀請。/);
  assert.match(fixture.panel.innerHTML, /使用 Email 登入/);
  assert.match(fixture.panel.innerHTML, /請重新登入或開啟邀請。/);
  assert.deepEqual(fixture.children, []);
 }
});
test("PLT-34-AC4 successful unified login and bind entries retain their server panels", async () => {
 for (const purpose of ["login", "bind"] as const) {
  const config = { unified: true as const, persona: "tenant" as const, liffId: "id", orgId: org, flow: purpose === "bind" ? "a".repeat(43) : null, csrf: "proof", purpose };
  const panel = lineEntryPanel(config, "zh-TW");
  const search = purpose === "bind" ? `?portal=tenant&flow=${config.flow}` : `?portal=tenant&org=${org}`;
  const fixture = await reauthClient(search, Response.json({ kind: "portal", config, panel }));
  assert.deepEqual(JSON.parse(JSON.stringify(await fixture.run())), config);
  assert.equal(fixture.panel.innerHTML, panel);
  assert.deepEqual(fixture.children, []);
 }
});
test("PLT-34-AC4 primary SDK redirect never becomes bare discovery; secondary resolves after init", async () => {
 for (const search of ["?liff.state=%3Fportal%3Dtenant", `?portal=tenant&org=${org}`]) {
  const events: string[] = []; const fixture = client({ liffId: "id", csrf: "proof" }, { init: async () => { events.push("init"); }, isLoggedIn: () => true, getIDToken: () => "in-memory" }, search);
  await fixture.run(); assert.deepEqual(events, ["init"]);
  assert.deepEqual(fixture.events, search.includes("liff.state") ? [] : ["/api/line/entry"]);
 }
});
test("PLT-34-AC4 staff opens the constant /m externally after endpoint SDK initialization", async () => {
 const events: unknown[] = [];
 const fixture = client({ liffId: "id", externalStaff: true }, { init: async () => { events.push("init"); }, isInClient: () => true, openWindow: (input: unknown) => events.push(JSON.parse(JSON.stringify(input))) });
 await fixture.run(); assert.deepEqual(events, ["init", { url: "https://local.test/m", external: true }]); assert.deepEqual(fixture.events, []);
});
test("PLT-34-AC4 SDK failure performs no discovery or navigation", async () => {
 const fixture = client({ liffId: "id" }, { init: async () => { throw new Error("SDK unavailable"); } });
 await assert.rejects(fixture.run()); assert.deepEqual(fixture.events, []);
});

test("PLT-55-AC1 a payment without one month: the browser and the server accept the lease and the payment, and nothing beside them", () => {
 const id = "11111111-1111-4111-8111-111111111111", path = `/t/pay?lease=${id}&payment=${id}`;
 const sandbox = { URL, URLSearchParams, document: { getElementById: () => null, querySelectorAll: () => [] }, window: {} };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 const both = (persona: LinePersona, value: string) => [handoffReturnPath(persona, value), runInNewContext(`handoffReturnPath(${JSON.stringify(persona)},${JSON.stringify(value)})`, sandbox) as string | null];
 assert.deepEqual(both("tenant", path), [path, path]);
 for (const persona of ["owner", "vendor"] as const) assert.deepEqual(both(persona, path), [null, null], persona);
 for (const bad of [`/t/pay?lease=${id}`, `/t/pay?payment=${id}`, `/t/pay?lease=${id}&payment=1`, `/t/pay?lease=1&payment=${id}`, `/t/pay?lease=${id}&payment=`, `${path}&payment=${id}`, `${path}&lease=${id}`,
  `${path}&month=`, `${path}&month=2026-13`, `${path}&x=1`, `${path}&next=/m`, `${path}#x`, `${path}?`, `/t/pay?Lease=${id}&payment=${id}`, `/t/payment?lease=${id}&payment=${id}`, `/t/pay/x?lease=${id}&payment=${id}`, `/${path}`, ` ${path}`, `${path}\n`, path.replace("e", "%65")])
  assert.deepEqual(both("tenant", bad), [null, null], bad);
 // New terms come in between: the page may lead over the terms to this address, and to no changed one.
 const overTerms = (inner: string) => { const value = `/consent/portal?next=${encodeURIComponent(inner)}`; return runInNewContext(`[handoffReturnPath("tenant",${JSON.stringify(value)}) !== null,lineLandingAllowed("tenant",${JSON.stringify(value)})].join()`, sandbox) as string; };
 assert.equal(overTerms(path), "true,true");
 for (const bad of [`/t/pay?lease=${id}`, `${path}&payment=${id}`, `${path}&x=1`, `/t/pay?lease=${id}&payment=1`, `/consent/portal?next=${encodeURIComponent(path)}`]) assert.equal(overTerms(bad), "false,false", bad);
});
test("PLT-34-AC4 unified owner adapter does not initialize twice and rejects tenant landing", async () => {
 const calls: string[] = [], navigations: string[] = [];
 const sandbox = { URL, URLSearchParams, document: { getElementById: () => null, querySelectorAll: () => [] }, window: {},
  location: { href: "https://local.test/liff?portal=owner", pathname: "/liff", origin: "https://local.test", assign: (path: string) => navigations.push(path) }, history: { replaceState() {} },
  fetch: async () => ({ ok: true, json: async () => ({ next: "/t" }) }),
  config: { unified: true, persona: "owner", csrf: "proof", flow: "opaque", liffId: "id" },
  sdk: { init: async () => { calls.push("init"); }, isLoggedIn: () => true, getIDToken: () => "memory-only" },
 };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 await runInNewContext("runLinePortal(config,sdk)", sandbox);
 assert.deepEqual(calls, []); assert.deepEqual(navigations, ["/o/statements"], "never the tenant page: the owner's own start page");
});
test("PLT-34-AC4 OAuth-verified invitation reuses verified flow without sending an SDK token", async () => {
 const sent: Record<string, unknown>[] = [];
 const form = { elements: { consent: { checked: true }, password: { value: "local-test-password" }, secondFactor: { value: "" } }, onsubmit: undefined as undefined | ((event: { preventDefault(): void }) => Promise<void>) };
 const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-confirm" ? form : null }, window: {},
  location: { href: "https://local.test/liff", pathname: "/liff", origin: "https://local.test", assign() {} }, history: { replaceState() {} },
  fetch: async (_path: string, options: { body?: string }) => { if (options.body) sent.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ next: "/t" }) }; },
  config: { unified: true, persona: "tenant", purpose: "invite", verified: true, csrf: "proof", flow: "opaque", liffId: "id" },
  sdk: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "should-not-send" },
 };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 await runInNewContext("runLinePortal(config,sdk)", sandbox); assert.ok(form.onsubmit); await form.onsubmit({ preventDefault() {} });
 assert.equal("idToken" in sent[0], false);
});

test("PLT-34-AC4 consent wrappers remain single-layer and persona-specific, including approved invite v3", () => {
 const sandbox = { document: { getElementById: () => null }, window: {} };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 for (const [persona, path, allowed] of [["tenant", "/consent/portal?next=%2Ft&v=3", true], ["tenant", "/consent/portal?next=%2Fo%2Fstatements", false], ["owner", "/consent/portal?next=%2Fo%2Fstatements", true], ["vendor", "/consent?next=%2Fvendor-account", true], ["tenant", "/consent/portal?next=%2F%2Fevil.test", false], ["tenant", "/consent/portal?next=%2Fconsent%3Fnext%3D%2Ft", false]] as const) {
  assert.equal(runInNewContext(`lineLandingAllowed(${JSON.stringify(persona)},${JSON.stringify(path)})`, sandbox), allowed);
 }
});
test("PLT-60 the browser and the server accept exactly the same return addresses, and a signed-in tenant is taken to each of the fixed pages", async () => {
 const script = readFileSync("public/line-bootstrap.js", "utf8"), id = "11111111-1111-4111-8111-111111111111";
 const loaded = () => { const sandbox = { URL, URLSearchParams, document: { getElementById: () => null, querySelectorAll: () => [] }, window: {} }; runInNewContext(script, sandbox); return sandbox; };
 const browser = (persona: string, value: string) => runInNewContext(`handoffReturnPath(${JSON.stringify(persona)},${JSON.stringify(value)})`, loaded()) as string | null;
 const helper = [...TENANT_PAGES, "/t/helper", "/t/repair?new=helper", "/t/repair?view=list", `/t/repair/new?group=${id}`, `/t/repair/new?group=${id}&card=${id}`];
 assert.equal(browser("tenant", "/t/repair?new=1"), "/t/repair?new=1");
 assert.equal(browser("tenant", "/t/repair?new=1&view=list"), null);
 const good: [LinePersona, string][] = [...helper.map((path): [LinePersona, string] => ["tenant", path]), ["tenant", `/t/repair?id=${id}`], ["tenant", `/t/pay?lease=${id}&payment=${id}&month=2026-12`], ["tenant", `/t/pay?lease=${id}&via=n&invoice=${id}`],
  ["tenant", `/t/handover/${id}?phase=move_in&version=${id}`], ["owner", `/o?property=${id}&ticket=${id}&version=${id}`], ["owner", `/o?payment=${id}`]];
 const bad = ["", "/", "/t", "/t/helper/", "/t/helper/x", "/t/helperx", "/T/helper", "/t/repair", "/t/repair?new=", "/t/repair?new=other", "/t/repair?view=", "/t/repair?view=all", "/t/repair?new=helper&view=list",
  "/t/repair?id=1", "/t/repair/new", `/t/repair/new?card=${id}`, "/t/repair/new?group=1", `/t/repair/new?group=${id}&card=1`, `/t/repair/new?group=${id}&group=${id}`, `/t/repair/new?group=${id}&card=${id}&card=${id}`, "/t/pay/", "/t/pay?report=0", "/T/pay", "/t/messages/1", "/t/messages?error=x", "/o", "/m", "/login", "https://evil.test/t/helper", "javascript:alert(1)"];
 // TEN-68-AC1 a rent reminder's bill: exactly these three keys, once each, both ids, no other `via`.
 bad.push(`/t/pay?lease=${id}&via=n`, `/t/pay?lease=${id}&invoice=${id}`, `/t/pay?via=n&invoice=${id}`, `/t/pay?lease=${id}&via=x&invoice=${id}`, `/t/pay?lease=${id}&via=N&invoice=${id}`, `/t/pay?lease=${id}&via=&invoice=${id}`, `/t/pay?lease=1&via=n&invoice=${id}`,
  `/t/pay?lease=${id}&via=n&invoice=1`, `/t/pay?lease=${id}&via=n&invoice=${id}&invoice=${id}`, `/t/pay?lease=${id}&via=n&invoice=${id}&report=1`, `/t/pay?lease=${id}&via=n&invoice=${id}&payment=${id}&month=2026-12`, `/t/pay/x?lease=${id}&via=n&invoice=${id}`);
 const changed = (path: string) => [`${path}${path.includes("?") ? "&" : "?"}x=1`, `${path}#x`, `${path}?`, `${path}&id=${id}`, `/${path}`, ` ${path}`, `${path} `, `${path}\n`, path.replace("/t/", "/t/../m/"), path.replace(/[ey]/, sign => `%${sign.charCodeAt(0).toString(16)}`), path.replace("/", "\\"), path + "x".repeat(500)];
 for (const [persona, path] of good) { assert.equal(handoffReturnPath(persona, path), path); assert.equal(browser(persona, path), path); }
 // One list for both. An address that only one side knows fails here, whichever side it is.
 for (const persona of ["tenant", "owner", "vendor"] as const) for (const value of [...good.map(one => one[1]), ...bad, ...good.flatMap(one => changed(one[1]))])
  assert.equal(browser(persona, value), handoffReturnPath(persona, value), `${persona} ${value}`);
 for (const path of good.flatMap(one => changed(one[1])).concat(bad)) assert.equal(handoffReturnPath("tenant", path), null, path);
 // After sign-in: `next` is the page, or the terms page with that page inside.
 const opened = async (persona: string, next: string, refused?: string) => {
  const navigations: string[] = [];
  const sandbox = { ...loaded(), location: { href: "https://local.test/liff", pathname: "/liff", origin: "https://local.test", assign: (path: string) => navigations.push(path) }, history: { replaceState() {} },
   fetch: async (path: string) => ({ ok: path !== refused, status: path === refused ? 401 : 200, json: async () => path === refused ? { error: "refused" } : { next } }),
   config: { unified: true, persona, purpose: "login", csrf: "proof", flow: "opaque", liffId: "id" }, sdk: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "memory-only" } };
  runInNewContext(script, sandbox);
  await runInNewContext("runLinePortal(config,sdk)", sandbox);
  return navigations;
 };
 for (const path of helper) {
  const terms = `/consent/portal?next=${encodeURIComponent(path)}`;
  for (const next of [path, terms]) { assert.deepEqual(await opened("tenant", next), [next]); for (const [persona, start] of [["owner", "/o/statements"], ["vendor", "/consent?next=%2Fvendor-account"]]) assert.deepEqual(await opened(persona, next), [start], `${persona} ${next}`); }
  for (const next of [...changed(path), `${terms}&x=1`, `/consent/portal?next=${encodeURIComponent(terms)}`, `/consent/portal?next=${encodeURIComponent(`${path}#x`)}`]) assert.deepEqual(await opened("tenant", next), ["/t"], next);
 }
 // Signed in, but the address is unknown: the person's own start page, never "sign in again" and never that address.
 for (const [persona, start] of [["tenant", "/t"], ["owner", "/o/statements"], ["vendor", "/consent?next=%2Fvendor-account"]]) for (const next of ["https://evil.test/", "//evil.test", "/m", "javascript:alert(1)"])
  assert.deepEqual(await opened(persona, next), [start], `${persona} ${next}`);
 // Not signed in after all (the session answer is refused, or the cookie did not stay): no navigation.
 for (const persona of ["tenant", "owner", "vendor"]) for (const refused of ["/api/line/session", "/api/line/links"]) assert.deepEqual(await opened(persona, "/unknown", refused), [], `${persona} ${refused}`);
});
test("PLT-34-AC4 missing SDK cannot reinterpret primary state or bare open as web OAuth", async () => {
 for (const query of ["", "?liff.state=%3Fflow%3Dx", `?portal=tenant&flow=${"a".repeat(43)}&liff.state=x`]) {
  const sandbox = { URL, URLSearchParams, document: { getElementById: () => null }, window: {}, location: { href: `https://local.test/liff${query}` }, fetch: () => { throw new Error("unexpected fallback request"); } };
  runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
  assert.equal(await runInNewContext("resumeUnifiedFlow({csrf:'proof'})", sandbox), null);
 }
});

test("PLT-34-AC4 stored flow can resume without SDK, using proof-bound server config only", async () => {
 const events: string[] = [], panel = { innerHTML: "" };
 const query = `?portal=owner&flow=${"a".repeat(43)}`;
 const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : null }, window: {}, location: { href: `https://local.test/liff${query}` },
  fetch: async (path: string, options: { body: string }) => {
   events.push(path); assert.deepEqual(JSON.parse(options.body), { query, csrf: "proof" });
   return { ok: true, json: async () => ({ kind: "portal", config: { persona: "owner", flow: "a".repeat(43), verified: true }, panel: "<p>approved existing fallback</p>" }) };
  },
 };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 const result = await runInNewContext("resumeUnifiedFlow({csrf:'proof'})", sandbox);
 assert.equal(result.persona, "owner"); assert.equal(result.verified, true); assert.deepEqual(events, ["/api/line/entry"]);
});

test("PLT-34-AC4 selected-portal OFF denies before channel, identity or business work while another portal is ON", async () => {
 const ts = await import("typescript"), { createRequire } = await import("node:module");
 const requireHere = createRequire(import.meta.url), exports: Record<string, unknown> = {};
 const code = ts.transpileModule(readFileSync("src/server/line/entry.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
 let channelReads = 0, reads = 0;
 const real = await import("./login-link");
 new Function("require", "exports", code)((name: string) => name === "./login-link" ? { ...real,
  lineTransaction: async (fn: (c: unknown) => Promise<unknown>) => fn({ query: async () => { reads++; throw new Error("business lookup before selected-portal admission"); } }),
  channelOn: async () => { channelReads++; throw new Error("channel lookup before selected-portal admission"); },
 } : requireHere(name), exports);
 const resolve = exports.resolveLiffEntry as typeof import("./entry").resolveLiffEntry;
 await assert.rejects(resolve({ selectors: { kind: "portal", portal: "owner", org }, admission, proof }), /not_found/);
 assert.equal(channelReads, 0); assert.equal(reads, 0);
});
test("PLT-34-AC4 rollout OFF aliases retain their legacy adapter with no unified input parsing", async () => {
 const { createLegacyLiffAlias } = await import("./alias");
 for (const persona of ["tenant", "owner", "vendor"] as const) {
  let calls = 0;
  const response = await createLegacyLiffAlias(persona, { admission: async () => true, unified: async () => null, legacy: async () => { calls++; return new Response("legacy", { status: 200 }); } })(new Proxy({}, { get() { throw new Error("new unified work while rollout OFF"); } }) as Request);
  assert.equal(response.status, 200); assert.equal(calls, 1);
 }
});

test("PLT-34-AC4 old URLs forward only validated fixed-persona links and initialize old SDK redirects before forwarding", async () => {
 const ts = await import("typescript"), { createRequire } = await import("node:module");
 const requireHere = createRequire(import.meta.url), exports: Record<string, unknown> = {};
 let persona = "tenant", flowReads = 0, lost = false;
 const proofError = () => { throw new (requireHere("./login-token").LineError)(403, "csrf"); };
 const code = ts.transpileModule(readFileSync("src/server/line/alias.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
 new Function("require", "exports", code)((name: string) => {
  if (name === "./login-link") return { ...requireHere(name), lineTransaction: async (fn: (c: unknown) => Promise<unknown>) => fn({ query: async () => ({ rows: [{ org_id: org, persona, kind: "login", enabled: true }] }) }),
   flowOn: async () => { flowReads++; if (lost) proofError(); return { org_id: org, persona }; }, channelOn: async () => ({ mode: "unified" }) };
  if (name === "./entry") return { ...requireHere(name), createUnifiedLiffHandlers: (options: { legacyPersona: string }) => ({ GET: async (req: Request) => new Response(options.legacyPersona, { headers: { "x-fixture-query": new URL(req.url).search } }) }) };
  return requireHere(name);
 }, exports);
 const factory = exports.createLegacyLiffAlias as typeof import("./alias").createLegacyLiffAlias;
 for (const [role, prefix] of [["tenant", "t"], ["owner", "o"], ["vendor", "v"]] as const) {
  persona = role;
  const handle = factory(role, { admission: async () => true, unified: async () => admission, legacy: async () => new Response("legacy") });
  const request = (query: string) => new Request(`https://local.test/${prefix}/liff${query}`, { headers: { cookie: `${LINE_BROWSER_COOKIE}=${proof.browser}; ${LINE_CSRF_COOKIE}=${proof.csrf}` } });
  const response = await handle(request(`?org=${org}`)); assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), `/liff?org=${org}&portal=${role}`);
  // Spec-Change: docs/plt59/line-reentry-fix.md (Gemini r1 A1).
  for (const selectors of ["", `org=${org}&`]) {
   for (const key of ["code", "state", "liffClientId", "liffRedirectUri", "error", "error_description", "friendship_status_changed"]) {
    const query = `?${selectors}${key}=fixture`;
    const callback = await handle(request(query));
    assert.equal(callback.status, 200);
    assert.equal(callback.headers.get("location"), null);
    assert.equal(callback.headers.get("x-fixture-query"), query);
    assert.equal(await callback.text(), role);
   }
  }
  const flow = await handle(request(`?flow=${"a".repeat(43)}`)); assert.equal(flow.status, 303);
  if (role !== "vendor") {
   const bare = await handle(request(""));
   assert.equal(bare.status, 303);
   assert.equal(bare.headers.get("location"), "/liff?portal=" + role);
   assert.equal((await handle(request("?unknown=x"))).status, 400);
   assert.equal((await handle(request("?portal=staff"))).status, 400);
  }
  if (role === "vendor") assert.equal(await (await handle(request(""))).text(), "legacy");
  const readsBefore = flowReads;
  const primary = await handle(request("?liff.state=opaque")); assert.equal(await primary.text(), role); assert.equal(flowReads, readsBefore);
  assert.equal((await handle(request(`?portal=staff&org=${org}`))).status, 400);
  assert.equal((await handle(request(`?org=${org}&next=//evil.test`))).status, 400);
  lost = true; const denied = await handle(request(`?flow=${"a".repeat(43)}`)); lost = false;
  assert.equal(denied.headers.get("location"), "/login"); assert.equal(denied.headers.get("set-cookie"), null);
 }
});

test("PLT-34-AC4 invitation starts after neutral fetch without SDK, keeping the invitation credential body-only", async () => {
 const ts = await import("typescript"), exports: Record<string, unknown> = {};
 const document = { body: { dataset: { lineCsrfCookie: "staging_condola_line_csrf" } }, cookie: "" }, calls: { path: string; body?: Record<string, string> }[] = [], destinations: string[] = [];
 const fetch = async (path: string, options?: { body?: string }) => {
  const body = options?.body ? JSON.parse(options.body) : undefined; calls.push({ path, body });
  if (path.startsWith("/t/liff")) return { ok: true, url: `https://local.test/liff?portal=tenant&org=${org}` };
  if (path === "/api/line/entry") { document.cookie = `condola_line_csrf=foreign; staging_condola_line_csrf=${proof.csrf}`; return { ok: true }; }
  return { ok: true, json: async () => ({ flow: "a".repeat(43) }) };
 };
 const code = ts.transpileModule(readFileSync("src/components/line-invite-entry.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
 new Function("require", "exports", "fetch", "document", "window", code)(() => ({}), exports, fetch, document, { location: { assign: (path: string) => destinations.push(path) } });
 await (exports.startLineInvite as (args: { token: string; orgId: string }) => Promise<void>)({ token: "fixture-invitation", orgId: org });
 assert.deepEqual(calls.map(call => call.path), [`/t/liff?org=${org}`, "/api/line/entry", "/api/line/flows"]);
 assert.deepEqual(calls[1].body, { query: `portal=tenant&org=${org}`, csrf: "" });
 assert.equal(calls[2].body?.csrf, proof.csrf);
 assert.equal(calls[2].body?.inviteToken, "fixture-invitation");
 assert.deepEqual(destinations, [`/api/line/login/start?flow=${"a".repeat(43)}`]);
 assert.equal(calls.some(call => call.path.includes("fixture-invitation")), false);
});

test("PLT-59 recovery-only neutral entry never reissues ordinary proof on expired render", async () => {
 const recovery = `${LINE_JOIN_RECOVERY_COOKIE}=${proof.browser}.${proof.csrf}`;
 const handler = createUnifiedLiffHandlers({ admission: async () => admission, resolve: async input => {
  assert.equal(input.recovered, true);
  return { kind: "portal", config: { unified: true, persona: "tenant", orgId: org, flow: "flow", csrf: input.proof.csrf,
   liffId: admission.channel.liff_id, lineJoin: true, joinExpired: true } };
 } });
 const get = await handler.GET(new Request("https://local.test/liff", { headers: { cookie: recovery } }));
 assert.equal(get.status, 200);
 assert.equal(get.headers.get("set-cookie"), null);
 const post = await handler.POST(new Request("https://local.test/api/line/entry", {
  method: "POST", headers: { origin: "https://local.test", "content-type": "application/json", cookie: recovery },
  body: JSON.stringify({ query: `?portal=tenant&flow=${"a".repeat(43)}`, csrf: proof.csrf }),
 }));
 assert.equal(post.status, 200);
 assert.equal(post.headers.get("set-cookie"), null);
 assert.match((await post.json()).panel, /plt59-restart/);
});

test("PLT-59 persona-only discovery restricts bound context preference and preserves principal guard", () => {
 const rows = [ctx("owner", otherOrg), ctx("tenant")];
 assert.equal(chooseBoundContext(rows, ctx("owner", otherOrg), 0, "tenant")?.context.persona, "tenant");
 assert.equal(chooseBoundContext(rows, undefined, 0, "vendor"), null);
 assert.equal(chooseBoundContext([ctx("tenant"), { ...ctx("owner"), user_id: "foreign" }], undefined, 0, "tenant"), null);
});

test("fixed tenant pages carry the selected company and verified identity into the login flow", async () => {
 const ts = await import("typescript"), { createRequire } = await import("node:module");
 const requireHere = createRequire(import.meta.url), exports: Record<string, unknown> = {};
 const code = ts.transpileModule(readFileSync("src/server/line/entry.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
 const tenant = { ...ctx("tenant"), company: "A Company" }, second = { ...ctx("tenant", otherOrg), company: "B Company" };
 const owner = ctx("owner"), vendor = ctx("vendor");
 const scope = { ...admission, scopes: [tenant, second, owner, vendor] };
 const flow = "a".repeat(43), idToken = "fixture-token";
 let rows: BoundContext[] = [], last: BoundContext | undefined, browserUser: string | undefined;
 let identities = 0, staffReads = 0, staffOnly = false;
 const flows: unknown[] = [], captured: unknown[] = [];
 new Function("require", "exports", code)((name: string) => {
  if (name === "./login-token") return { ...requireHere(name), verifyLoginToken: async (token: string) => { assert.equal(token, idToken); identities++; return "fixture-subject"; } };
  if (name === "./recipient") return { rememberVerifiedRecipientOn: async (_c: unknown, context: { orgId: string; persona: string }) => { captured.push([context.orgId, context.persona]); } };
  if (name !== "./login-link") return requireHere(name);
  return { ...requireHere(name),
   lineTransaction: async (fn: (c: unknown) => Promise<unknown>) => fn({ query: async (sql: string, args: unknown[]) => {
    if (sql.includes("app.b033_liff_bound")) { assert.equal(args[0], scope.channel.id); return { rows }; }
    if (sql.includes("app.b033_liff_preference")) return { rows: last ? [last] : [] };
    if (sql.includes("FROM org_members")) { staffReads++; return { rows: staffOnly ? [{ org_id: org, persona: "manager" }] : [] }; }
    if (sql.startsWith("WITH company")) return { rows: [{ name: "A Company" }] };
    if (sql.includes("app.b101_enabled")) return { rows: [{ enabled: false }] };
    throw new Error(`unexpected query: ${sql}`);
   } }),
   sessionOn: async (_c: unknown, token?: string) => { assert.equal(token, "fixture-session"); return browserUser ? { user_id: browserUser } : null; },
   channelOn: async () => ({ ...scope.channel, mode: "unified" }),
   createLineFlow: async (...args: unknown[]) => { flows.push(args); return { flow }; },
  };
 }, exports);
 const resolve = exports.resolveLiffEntry as typeof import("./entry").resolveLiffEntry;
 const open = (params: Record<string, string>, admitted = scope) => resolve({ selectors: parseLiffSelectors("?" + new URLSearchParams(params)),
  admission: admitted, proof, idToken, sessionToken: "fixture-session" }, async () => ({ secret: "fixture", identityPepper: "fixture", destination: "fixture" }));
 const discovered = (next: string) => open({ portal: "tenant", next });
 for (const next of TENANT_PAGES) {
  const explicit = await open({ portal: "tenant", org, next });
  assert.equal(explicit.kind, "portal");
  assert.equal(explicit.config.returnPath, next);
  assert.equal(explicit.config.flow, null);
  rows = [tenant]; browserUser = tenant.user_id;
  const named = await discovered(next);
  assert.equal(named.kind, "portal");
  assert.deepEqual([named.config.persona, named.config.orgId, named.config.returnPath, named.config.flow], ["tenant", org, next, flow]);
  assert.deepEqual(flows.pop(), [{ purpose: "login", orgId: org, persona: "tenant", returnPath: next }, proof, { identityId: tenant.identity_id, showSwitch: false }]);
 }
 const next = "/t/pay?report=1";
 rows = [second, tenant];
 for (const preferred of [undefined, second]) {
  last = preferred;
  const company = preferred ?? tenant, result = await discovered(next);
  assert.equal(result.kind, "portal");
  assert.equal(result.config.orgId, company.org_id);
  assert.deepEqual(flows.pop(), [{ purpose: "login", orgId: company.org_id, persona: "tenant", returnPath: next }, proof,
   { identityId: company.identity_id, showSwitch: !preferred }]);
 }
 rows = [owner, tenant]; last = owner;
 const both = await discovered(next);
 assert.equal(both.kind, "portal");
 assert.equal(both.config.persona, "tenant");
 assert.deepEqual(flows.pop(), [{ purpose: "login", orgId: org, persona: "tenant", returnPath: next }, proof, { identityId: tenant.identity_id, showSwitch: false }]);
 assert.equal(staffReads, 0);
 for (const context of [owner, vendor]) {
  rows = [context]; last = undefined;
  const verified = identities, result = await discovered(next);
  assert.equal(identities, verified + 1);
  assert.equal(result.kind, "portal");
  assert.equal(result.config.persona, context.persona);
  assert.equal(result.config.returnPath, undefined);
  assert.deepEqual(flows.pop(), [{ purpose: "login", orgId: org, persona: context.persona }, proof, { identityId: context.identity_id, showSwitch: false }]);
  assert.deepEqual(result, await open({}));
  flows.pop();
 }
 rows = []; last = undefined;
 staffOnly = true;
 const beforeStaff = staffReads;
 assert.deepEqual(await discovered(next), await open({}));
 assert.deepEqual(await discovered(next), { kind: "unavailable" });
 assert.equal(staffReads, beforeStaff);
 staffOnly = false; browserUser = undefined;
 assert.deepEqual(await discovered(next), await open({ portal: "tenant" }));
 assert.deepEqual(await discovered(next), { kind: "unavailable" });
 rows = [tenant]; browserUser = "other-user";
 const before = captured.length;
 await assert.rejects(discovered(next), /account_mismatch/);
 assert.equal(captured.length, before);
 browserUser = undefined;
 await assert.rejects(open({ portal: "tenant", next }, { ...scope, scopes: [owner] }), /not_found/);
 assert.equal(captured.length, before);
 assert.deepEqual(flows, []);
});

test("PLT-59 stale SDK entry retries logout/login once, expires guard and clears on success", async () => {
 const search = "?portal=tenant&code=fixture&state=fixture&liffClientId=fixture&liffRedirectUri=fixture&error=fixture&error_description=fixture&friendship_status_changed=fixture";
 const calls: string[] = [], values = new Map<string, string>();
 let now = 1_700_000_000_000, loggedIn = true, response = Response.json({ error: "invalid_line_token" }, { status: 401 });
 const panel = { innerHTML: "<span>loading</span>" };
 const sandbox = { URL, URLSearchParams, Date: { now: () => now }, document: { getElementById: (id: string) => id === "line-panel" ? panel : null }, window: {}, history: { replaceState() {} },
  location: { href: "https://local.test/liff" + search, origin: "https://local.test" },
  sessionStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
  fetch: async () => response.clone(), config: { liffId: "id", csrf: "", fallbackPanel: "<a>使用 Email 登入</a>" },
  sdk: { init: async () => {}, isInClient: () => false, isLoggedIn: () => loggedIn, getIDToken: () => "fixture", logout: () => calls.push("logout"),
   login: ({ redirectUri }: { redirectUri: string }) => calls.push("login:" + redirectUri) },
 };
 runInNewContext(script, sandbox);
 const run = () => runInNewContext("runUnifiedEntry(config,sdk)", sandbox);
 await run(); assert.deepEqual(calls, ["logout", "login:https://local.test/liff?portal=tenant"]);
 assert.deepEqual([...values.values()], [String(now)]);
 assert.doesNotMatch(panel.innerHTML, /使用 Email 登入/);
 // Spec-Change: refused again, the page also signs out of LINE (never inside LINE) and says so. The next opening is a new press.
 sandbox.sdk.isInClient = () => true; await run(); assert.equal(calls.length, 2); assert.match(panel.innerHTML, /使用 Email 登入/);
 sandbox.sdk.isInClient = () => false; await run(); assert.deepEqual(calls.splice(2), ["logout"]); assert.match(panel.innerHTML, /使用 Email 登入/); assert.equal(values.size, 0);
 values.set("condola-line-entry-retry", String(now)); now -= 1_000; await run(); assert.deepEqual(calls.splice(2), ["logout"]); assert.match(panel.innerHTML, /使用 Email 登入/);
 values.set("condola-line-entry-retry", String(now)); now += 301_000; await run(); assert.equal(calls.length, 4);
 response = Response.json({ kind: "portal", config: { persona: "tenant" }, panel: "<p>existing</p>" });
 await run(); assert.equal(values.size, 0);
 response = Response.json({ error: "invalid_line_token" }, { status: 401 });
 await run(); assert.equal(calls.length, 6);
 values.clear();
 for (const [status, error] of [[401, "reauth_required"], [400, "invalid_request"], [500, "invalid_line_token"]] as const) {
  response = Response.json({ error }, { status }); await run(); assert.equal(calls.length, 6);
 }
 // Spec-Change: a chosen account (flow) has the same one trip as the other addresses, and comes back to that flow.
 // Logged out it doesn't retry; ordinary logged-out entry logs in.
 sandbox.location.href = "https://local.test/liff?portal=tenant&flow=" + "a".repeat(43);
 response = Response.json({ error: "invalid_line_token" }, { status: 401 });
 panel.innerHTML = "pending";
 await run(); assert.deepEqual(calls.splice(6), ["logout", "login:" + sandbox.location.href]); assert.equal(panel.innerHTML, "pending");
 await run(); assert.deepEqual(calls.splice(6), ["logout"]); assert.equal(panel.innerHTML, sandbox.config.fallbackPanel);
 loggedIn = false; panel.innerHTML = "pending";
 await run(); assert.equal(calls.length, 6); assert.equal(panel.innerHTML, sandbox.config.fallbackPanel);
 sandbox.location.href = "https://local.test/liff?portal=tenant";
 await run(); assert.deepEqual(calls.slice(6), ["login:https://local.test/liff?portal=tenant"]);
 loggedIn = true; panel.innerHTML = "pending";
 sandbox.sessionStorage.getItem = () => { throw new Error("storage unavailable"); };
 await run(); assert.deepEqual(calls.splice(7), ["logout"]); assert.equal(panel.innerHTML, sandbox.config.fallbackPanel);
});

test("PLT-59 canonical SDK login returns from legacy portals with only app selectors", async () => {
 for (const [prefix, alias] of [["t", "tenant"], ["o", "owner"], ["v", "vendor"]] as const) {
  for (const selectors of ["", `org=${org}&`, `portal=${alias}&org=${org}&`]) {
   const calls: string[] = [];
   const sandbox = { URL, URLSearchParams, document: { getElementById: () => null }, window: {},
    location: { origin: "https://local.test", pathname: `/${prefix}/liff`, href: `https://local.test/${prefix}/liff?${selectors}liff.referrer=fixture&code=fixture&unknown=fixture` },
    config: { alias, liffId: "id" },
    sdk: { init: async () => {}, isLoggedIn: () => false, login: ({ redirectUri }: { redirectUri: string }) => calls.push(redirectUri) },
    fetch: () => { throw new Error("logged-out entry must start login"); },
   };
   runInNewContext(script, sandbox);
   await runInNewContext("runUnifiedEntry(config,sdk)", sandbox);
   const target = new URL(calls[0]);
   assert.equal(target.pathname, "/liff");
   assert.equal(target.searchParams.get("portal"), alias);
   assert.equal(target.searchParams.get("org"), selectors.includes("org=") ? org : null);
   assert.deepEqual([...target.searchParams.keys()].sort(), selectors.includes("org=") ? ["org", "portal"] : ["portal"]);
  }
 }
});

test("PLT-59 tenant SDK login completes canonical entry and lands on tenant home", async () => {
 const calls: string[] = [], panel = { innerHTML: "" };
 let loggedIn = false;
 const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : null }, window: {},
  location: { origin: "https://local.test", pathname: "/t/liff", href: "https://local.test/t/liff?liff.referrer=fixture", assign: (path: string) => calls.push(path) },
  history: { replaceState() {} },
  config: { alias: "tenant", liffId: "id", csrf: "fixture" } as { alias?: string; liffId: string; csrf: string },
  sdk: { init: async () => {}, isLoggedIn: () => loggedIn, getIDToken: () => "fixture", login: ({ redirectUri }: { redirectUri: string }) => calls.push(redirectUri) },
  fetch: async (path: string) => {
   calls.push(path);
   if (path === "/api/line/entry") return Response.json({ kind: "portal", config: { persona: "tenant", purpose: "login", flow: "fixture", csrf: "fixture" }, panel: "<p>existing</p>" });
   if (path === "/api/line/session") return Response.json({ next: "/t" });
   if (path === "/api/line/links") return Response.json({});
   throw new Error("unexpected request");
  },
 };
 runInNewContext(script, sandbox);
 await runInNewContext("runUnifiedEntry(config,sdk)", sandbox);
 assert.deepEqual(calls, ["https://local.test/liff?portal=tenant"]);
 sandbox.location.href = calls[0] + "&code=fixture&state=fixture";
 sandbox.location.pathname = "/liff";
 sandbox.config = { liffId: "id", csrf: "fixture" };
 sandbox.sdk.init = async () => {
  const callback = new URL(sandbox.location.href);
  assert.equal(callback.pathname, "/liff");
  assert.equal(callback.searchParams.get("portal"), "tenant");
  assert.ok(callback.searchParams.has("code") && callback.searchParams.has("state"));
  loggedIn = true;
 };
 await runInNewContext("runUnifiedEntry(config,sdk).then(resolved => runLinePortal(resolved,sdk))", sandbox);
 assert.deepEqual(calls.slice(1), ["/api/line/entry", "/api/line/session", "/api/line/links", "/t"]);
});

test("PLT-59 alias SDK init failure retains its own retry path", async () => {
 for (const [prefix, alias] of [["t", "tenant"], ["o", "owner"], ["v", "vendor"]] as const) {
  const panel = { innerHTML: "" }, retry = { href: "" };
  const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : id === "line-load-retry" ? retry : null }, window: {},
   location: { href: `https://local.test/${prefix}/liff?org=${org}&liff.referrer=fixture`, origin: "https://local.test" },
   config: { alias, liffId: "id", loadFailedPanel: "fixture" },
   loadSdk: async () => ({ init: async () => { throw new Error("init unavailable"); } }),
  };
  runInNewContext(script, sandbox);
  await runInNewContext("startUnifiedEntry(config,loadSdk)", sandbox);
  assert.equal(retry.href, `/${prefix}/liff?org=${org}`);
  assert.equal(panel.innerHTML, sandbox.config.loadFailedPanel);
 }
});

test("PLT-59 Bug A keeps fallback absent while entry is pending and reveals it only on failure", async () => {
 const html = await (await createUnifiedLiffHandlers({ admission: async () => admission }).GET(new Request("https://local.test/liff"))).text();
 const config = JSON.parse(/id="line-bootstrap">(.*?)<\/script>/.exec(html)![1]);
 const panel = { innerHTML: /id="line-panel">(.*?)<\/div>/.exec(html)![1] };
 assert.match(panel.innerHTML, /line-entry-skeleton/);
 assert.doesNotMatch(panel.innerHTML, /使用 Email 登入|請重新登入或開啟邀請。/);
 assert.match(html, /<noscript>.*使用 Email 登入.*請重新登入或開啟邀請。.*<\/noscript>/);
 let finish!: (response: Response) => void;
 const pending = new Promise<Response>(resolve => { finish = resolve; });
 const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : null }, window: {},
  location: { href: "https://local.test/liff", origin: "https://local.test" }, config,
  sdk: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "fixture" }, fetch: () => pending,
 };
 runInNewContext(script, sandbox);
 const work = runInNewContext("runUnifiedEntry(config,sdk)", sandbox);
 await Promise.resolve();
 assert.doesNotMatch(panel.innerHTML, /使用 Email 登入|請重新登入或開啟邀請。/);
 finish(Response.json({ kind: "unavailable" }));
 await work;
 assert.match(panel.innerHTML, /使用 Email 登入/);
 assert.match(panel.innerHTML, /請重新登入或開啟邀請。/);
});

test("PLT-59 SDK startup failure uses localized retry panel; entry failure keeps email fallback", async () => {
 const html = await (await createUnifiedLiffHandlers({ admission: async () => admission }).GET(new Request("https://local.test/liff"))).text();
 const config = JSON.parse(/id="line-bootstrap">(.*?)<\/script>/.exec(html)![1]);
 const search = "?portal=tenant&code=x&state=x&liffClientId=x&liffRedirectUri=x&error=x&error_description=x&friendship_status_changed=x&liff.state=x&liff.example=x";
 for (const mode of ["init", "module", "entry", "resume"] as const) {
  const panel = { innerHTML: "" }, retry = { href: "" };
  let requests = 0;
  const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : id === "line-load-retry" ? retry : null }, window: {},
   location: { href: "https://local.test/liff" + (mode === "entry" ? "?portal=tenant" : mode === "resume" ? "?portal=tenant&flow=" + "a".repeat(43) : search), origin: "https://local.test" },
   config, loadSdk: async () => {
    if (mode === "module") throw new Error("module unavailable");
    return { init: async () => { if (mode === "init" || mode === "resume") throw new Error("init unavailable"); }, isLoggedIn: () => true, getIDToken: () => "fixture" };
   },
   fetch: async () => { requests++; return Response.json(mode === "resume" ? { kind: "portal", config: { persona: "tenant" }, panel: "<p>existing flow panel</p>" } : { kind: "unavailable" }); },
  };
  runInNewContext(script, sandbox);
  const started = await runInNewContext("startUnifiedEntry(config,loadSdk)", sandbox);
  if (mode === "resume") {
   assert.equal(started.sdk, null);
   assert.equal(started.config.persona, "tenant");
   assert.equal(panel.innerHTML, "<p>existing flow panel</p>");
   assert.equal(requests, 1);
  } else if (mode === "entry") {
   assert.equal(panel.innerHTML, config.fallbackPanel);
   assert.equal(requests, 1);
  } else {
   assert.equal(panel.innerHTML, config.loadFailedPanel);
   assert.match(panel.innerHTML, /目前無法載入，請再試一次。/);
   assert.match(panel.innerHTML, />再試一次<\/a>/);
   assert.equal(retry.href, "/liff?portal=tenant");
   assert.equal(requests, 0);
  }
 }
});

test("PLT-59 handoff waits for SDK login, POSTs only after login and cleans the URL; recovery is explicit", async () => {
 const code = "a".repeat(43), flow = "b".repeat(43);
 const calls: string[] = [], bodies: Record<string, string>[] = [];
 const button = { disabled: false, onclick: undefined as (() => Promise<void>) | undefined };
 const panel = { innerHTML: "" };
 let loggedIn = false;
 const sdk = { init: async () => {}, isLoggedIn: () => loggedIn, getIDToken: () => "in-memory", login: ({ redirectUri }: { redirectUri: string }) => calls.push(redirectUri) };
 const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : id === "plt59-restart" ? button : null }, window: {},
  location: { href: "https://local.test/liff?handoff=" + code + "&code=fixture", origin: "https://local.test", assign: (path: string) => calls.push(path) },
  history: { replaceState: (_a: unknown, _b: unknown, path: string) => calls.push(path) },
  fetch: async (path: string, options: {body: string}) => {
   calls.push(path); bodies.push(JSON.parse(options.body));
   return Response.json(bodies.length === 1 ? { kind: "expired", csrf: "proof", restartAllowed: true, panel: "<p>操作時間已過，請重新開始</p>" } : { kind: "flow", flow });
  }, config: { liffId: "id", csrf: "" }, sdk };
 runInNewContext(script, sandbox);
 const run = () => runInNewContext("runUnifiedEntry(config,sdk)", sandbox);
 await run(); assert.equal(bodies.length, 0); assert.equal(calls[0], "https://local.test/liff?handoff=" + code);
 loggedIn = true; await run(); assert.equal(calls[1], "/api/line/handoff/redeem"); assert.equal(calls[2], "/liff");
 assert.deepEqual(bodies[0], { code, csrf: "", idToken: "in-memory" }); assert.match(panel.innerHTML, /操作時間已過/);
 assert.equal(bodies.length, 1); await button.onclick!(); assert.equal(bodies[1].restart, "true"); assert.equal(bodies[1].csrf, "proof");
 assert.equal(calls.at(-1), "/liff?portal=tenant&flow=" + flow);
});

test("PLT-59 invite CTA renders without fetching or navigating; only its tapped callback follows handoff mint", async () => {
 const ts = await import("typescript"), exports: Record<string, unknown> = {};
 const source = ts.transpileModule(readFileSync("src/components/line-invite-entry.tsx","utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 const calls: string[] = [], navigations: string[] = [], bodies: Record<string,string>[] = [], code = "a".repeat(43);
 const url = "https://liff.line.me/1234567890-Shared?handoff=" + code;
 const document = {body: { dataset: { lineCsrfCookie: LINE_CSRF_COOKIE } }, cookie: "condola_line_csrf=fixture"};
 const jsx = (type: string, props: Record<string, unknown>) => ({type, props});
 const requireMock = (name: string) => name === "react" ? {useState: (initial: unknown) => [initial, () => {}]} :
  name === "react/jsx-runtime" ? {jsx, jsxs: jsx} : {lineTenantCopy: () => ({bind: "用 LINE 加入", unavailable: "unavailable"})};
 let legacy = false;
 const flow = "b".repeat(43);
 const fetch = async (path: string, options?: {body?:string}) => {
  calls.push(path);
  if (options?.body) bodies.push(JSON.parse(options.body));
  return {ok: true, json: async () => legacy ? {flow} : {handoffUrl: url}};
 };
 new Function("require","exports","fetch","document","window",source)(requireMock,exports,fetch,document,{location:{assign:(path: string) => navigations.push(path)}});
 const root = (exports.LineInviteEntry as (p: unknown) => {props:{children: {props:{onClick: () => Promise<void>}}[]}})({token: "fixture", orgId:org, locale:"zh-TW"});
 assert.deepEqual(calls, []); assert.deepEqual(navigations, []);
 await root.props.children[0].props.onClick();
 assert.deepEqual(calls, ["/t/liff?org=" + org, "/api/line/flows"]); assert.deepEqual(navigations,[url]);
 assert.deepEqual(bodies[0],{purpose:"invite",inviteToken:"fixture",csrf:"fixture",handoff:"true"});
 // The DB integration covers the real flag-OFF response and no handoff row.
 legacy = true;
 await root.props.children[0].props.onClick();
 assert.deepEqual(bodies[1],bodies[0]);
 assert.deepEqual(navigations,[url,"/api/line/login/start?flow="+flow]);
});

test("PLT-59 handoff invalid cached LINE token retries once, cleaning the address bar before retry", async () => {
 const code = "a".repeat(43), calls: string[] = [];
 const stored = new Map<string,string>();
 const panel = {innerHTML: ""};
 const sandbox = {URL,URLSearchParams,document:{getElementById:(id:string)=>id==="line-panel"?panel:null},window:{},
  location:{origin:"https://local.test",href:"https://local.test/liff?handoff="+code+"&state=provider",assign:()=>assert.fail("unexpected navigation")},
  history:{replaceState:(_a:unknown,_b:unknown,path:string)=>calls.push(path)},
  sessionStorage:{getItem:(k:string)=>stored.get(k),setItem:(k:string,v:string)=>stored.set(k,v),removeItem:(k:string)=>stored.delete(k)},
  fetch:async()=>Response.json({error:"invalid_line_token"},{status:401}),
  config:{liffId:"id",csrf:"",fallbackPanel:"<p>existing fallback</p>"},
  sdk:{init:async()=>{},isLoggedIn:()=>true,getIDToken:()=>"fixture",logout:()=>calls.push("logout"),login:({redirectUri}:{redirectUri:string})=>calls.push(redirectUri)}};
 runInNewContext(script,sandbox);
 await runInNewContext("runUnifiedEntry(config,sdk)",sandbox);
 // Spec-Change: what LINE added is cleaned as before; the invitation stays in the address until LINE's proof is accepted.
 assert.deepEqual(calls,["/liff?handoff="+code,"logout","https://local.test/liff?handoff="+code]);
 await runInNewContext("runUnifiedEntry(config,sdk)",sandbox);
 // Spec-Change: refused again, the page also signs out of LINE. It still makes no second trip.
 assert.deepEqual(calls.slice(3),["/liff?handoff="+code,"logout"]);
 assert.equal(panel.innerHTML,"<p>existing fallback</p>");
});

test("PLT-59 handoff selectors are exclusive to the dedicated redemption endpoint", async () => {
 const { createLegacyLiffAlias } = await import("./alias");
 const { resolveLiffEntry } = await import("./entry");
 const code = "a".repeat(43);
 for (const persona of ["tenant", "owner", "vendor"] as const) {
  const alias = createLegacyLiffAlias(persona, { admission: async () => true, unified: async () => admission,
   legacy: async () => assert.fail("handoff must not reach legacy adapter") });
  for (const value of ["", code]) {
   const r = await alias(new Request("https://local.test/t/liff?handoff="+value));
   assert.equal(r.status,400); assert.equal(r.headers.get("location"),null);
  }
 }
 const handler = createUnifiedLiffHandlers({admission:async()=>admission, resolve:async()=>assert.fail("handoff must not reach ordinary resolver")});
 const r = await handler.POST(new Request("https://local.test/api/line/entry", {method:"POST", headers:{"Content-Type":"application/json",Origin:"https://local.test"},
  body:JSON.stringify({query:"?handoff="+code,csrf:""})}));
 assert.equal(r.status,400);
 await assert.rejects(resolveLiffEntry({selectors:{kind:"handoff",handoff:code},admission,proof}),/invalid_request/);
});

test("PLT-59 terminal handoff errors remove the selector from browser history", async () => {
 const code = "a".repeat(43);
 for (const mode of ["alias","extra","http-error","rate-limited","throw"] as const) {
  const panel = {innerHTML:""}, historyCalls:string[] = [];
  let requests = 0;
  const sandbox = {URL,URLSearchParams,document:{getElementById:(id:string)=>id==="line-panel"?panel:null},window:{},
   location:{origin:"https://local.test",href:"https://local.test/liff?handoff="+code+(mode==="extra"?"&portal=tenant":"")},
   history:{replaceState:(_a:unknown,_b:unknown,path:string)=>historyCalls.push(path)},
   fetch:async()=>{
    requests++;
    if (mode==="throw") throw new Error("network unavailable");
    return mode==="rate-limited" ? Response.json({error:"rate_limited"},{status:429}) : Response.json({error:"not_found"},{status:404});
   },
   config:{liffId:"id",csrf:"",fallbackPanel:"<p>fallback</p>",...(mode==="alias"?{alias:"tenant"}:{})},
   sdk:{init:async()=>{},isLoggedIn:()=>true,getIDToken:()=>"fixture"}};
  runInNewContext(script,sandbox);
  await runInNewContext("runUnifiedEntry(config,sdk)",sandbox);
  assert.deepEqual(historyCalls,["/liff"]);
  assert.equal(panel.innerHTML,"<p>fallback</p>");
  assert.equal(requests,["http-error","rate-limited","throw"].includes(mode)?1:0);
 }
});

test("Next incoming request logger suppresses handoff and LIFF redirect URLs", async () => {
 const { default: config } = await import("../../../next.config");
 const logging = config.logging;
 assert.ok(logging && typeof logging.incomingRequests === "object");
 const ignore = logging.incomingRequests.ignore;
 assert.ok(ignore?.length);
 for (const path of [
  "/liff?handoff=fixture", "/liff?liff.state=%3Fhandoff%3Dfixture",
  "/t/liff?handoff=fixture", "/v/liff?handoff=fixture", "/o/liff?handoff=fixture",
  "https://local.test/liff?handoff=fixture", "/other?handoff=fixture",
  "/liff/sheet?code=fixture&state=fixture", "https://local.test/liff/sheet/?liff.state=fixture",
 ]) assert.ok(ignore.some(pattern => pattern.test(path)), "sensitive request excluded");
 assert.equal(ignore.some(pattern => pattern.test("/api/line/handoff/redeem")), false);
 assert.equal(ignore.some(pattern => pattern.test("/login")), false);
 assert.equal(ignore.some(pattern => pattern.test("/liff")), false);
});

const SHEET = "1234567890-Sheet", sheetNext = `/t/repair/new?group=${org}&card=${otherOrg}`;
test("PLT-78-AC4 /liff/sheet: no address without its setting, its own id only, and nothing of an invitation or of staff", async () => {
 const cookies = { headers: { cookie: `${LINE_BROWSER_COOKIE}=${proof.browser}; ${LINE_CSRF_COOKIE}=${proof.csrf}` } };
 let asked = 0;
 const none = await createUnifiedLiffHandlers({ admission: async () => { asked++; return admission; }, sheet: () => null }).GET(new Request("https://local.test/liff/sheet", cookies));
 assert.equal(none.status, 404); assert.equal(asked, 0);
 assert.equal((await createUnifiedLiffHandlers({ admission: async () => null, sheet: () => SHEET }).GET(new Request("https://local.test/liff/sheet", cookies))).status, 404);
 const html = await (await createUnifiedLiffHandlers({ admission: async () => admission, sheet: () => SHEET }).GET(new Request("https://local.test/liff/sheet", cookies))).text();
 const payload = JSON.parse(html.match(/id="line-bootstrap">(.*?)<\/script>/)![1]);
 assert.deepEqual([payload.liffId, payload.entry, payload.externalStaff, payload.joinCsrfPrefix], [SHEET, "sheet", false, undefined]); assert.doesNotMatch(html, /1234567890-Shared/);
 const main = await (await createUnifiedLiffHandlers({ admission: async () => admission }).GET(new Request("https://local.test/liff", cookies))).text();
 assert.doesNotMatch(main, /"entry"|1234567890-Sheet/);
});
test("PLT-78-AC4 the sheet's entry takes a tenant to the helper's form and nothing else", async () => {
 const calls: unknown[] = [];
 const post = (query: string, more: object = { entry: "sheet" }, sheet: () => string | null = () => SHEET) => createUnifiedLiffHandlers({ admission: async () => admission, sheet, resolve: async input => {
  calls.push(input.selectors); return { kind: "portal", config: { unified: true, liffId: admission.channel.liff_id, orgId: org, persona: "tenant", csrf: proof.csrf, flow: null } };
 } }).POST(new Request("https://local.test/api/line/entry", { method: "POST", headers: { origin: "https://local.test", "content-type": "application/json", cookie: `${LINE_BROWSER_COOKIE}=${proof.browser}; ${LINE_CSRF_COOKIE}=${proof.csrf}` }, body: JSON.stringify({ query, csrf: proof.csrf, ...more }) }));
 const next = `&next=${encodeURIComponent(sheetNext)}`, good = `?portal=tenant&org=${org}${next}`;
 const opened = await post(good); assert.equal(opened.status, 200); assert.equal((await opened.json()).config.liffId, SHEET, "its own id only"); assert.deepEqual(calls.splice(0), [{ kind: "portal", portal: "tenant", org, next: sheetNext }]);
 for (const query of ["", "?portal=tenant", `?portal=tenant&org=${org}`, `?portal=tenant&flow=${"a".repeat(43)}`, `?handoff=${"a".repeat(43)}`, `?portal=owner&org=${org}`, `${good}&mode=manage`,
  `?join=${"a".repeat(24)}`, `?portal=tenant&org=${org}&next=${encodeURIComponent("/t/helper")}`, `?portal=tenant&org=${org}&next=${encodeURIComponent("/t/repair/new")}`, `?portal=owner&org=${org}${next}`]) assert.notEqual((await post(query)).status, 200, query);
 // An invitation finished in this browser, with every proof it needs: the sheet does not pick it up.
 const slot = "a".repeat(24), names = phoneCookieNames(slot);
 const join = (more: object) => createUnifiedLiffHandlers({ admission: async () => admission, sheet: () => SHEET, resolve: async () => { calls.push("join"); return { kind: "portal", config: { persona: "tenant", purpose: "invite", unified: true,
  lineJoin: true, flow: "f".repeat(43), csrf: proof.csrf, verified: true, joinWithoutCredentials: true, liffId: "fixture" } }; } }).POST(new Request("https://local.test/api/line/entry", { method: "POST",
  headers: { origin: "https://local.test", "content-type": "application/json", cookie: `${names.browser}=${proof.browser}; ${names.csrf}=${proof.csrf}; ${names.flow}=${"f".repeat(43)}` }, body: JSON.stringify({ query: `?join=${slot}`, csrf: proof.csrf, ...more }) }));
 assert.equal((await join({})).status, 200); assert.deepEqual(calls.splice(0), ["join"]); assert.equal((await join({ entry: "sheet" })).status, 400); assert.deepEqual(calls, []);
 for (const more of [{ entry: "other" }, { entry: "" }, { entry: "sheet", alias: "tenant" }]) assert.notEqual((await post(good, more)).status, 200);
 assert.equal((await post(good, undefined, () => null)).status, 404); assert.deepEqual(calls, []);
 // The first LIFF app opens the same page while there is no second one.
 assert.equal((await post(good, {})).status, 200);
});
test("PLT-78-AC4 a sign-in returns to the address it began at, from a list of two; the sheet refuses a flow and a handoff before any request", async () => {
 const start = async (pathname: string, entry: string | undefined, search: string, loggedIn = false) => {
  const calls: string[] = [], panel = { innerHTML: "" };
  const sandbox = { URL, URLSearchParams, document: { getElementById: (id: string) => id === "line-panel" ? panel : null }, window: {}, history: { replaceState() {} },
   location: { origin: "https://local.test", pathname, href: `https://local.test${pathname}${search}`, assign: (path: string) => calls.push(path) },
   config: { liffId: "id", csrf: "fixture", fallbackPanel: "fallback", ...(entry === undefined ? {} : { entry }) },
   sdk: { init: async () => {}, isLoggedIn: () => loggedIn, getIDToken: () => "fixture", login: ({ redirectUri }: { redirectUri: string }) => { calls.push(redirectUri); } },
   fetch: async (path: string, init?: { body: string }) => { calls.push(path + (path === "/api/line/entry" ? ` ${JSON.parse(init!.body).entry}` : ""));
    return Response.json(path === "/api/line/entry" ? { kind: "portal", config: { persona: "tenant", purpose: "login", orgId: org, returnPath: sheetNext, flow: null, csrf: "fixture" }, panel: "<p></p>" } : { next: sheetNext, flow: "fixture" }); } };
  runInNewContext(script, sandbox);
  await runInNewContext("runUnifiedEntry(config,sdk).then(resolved => resolved && runLinePortal(resolved,sdk))", sandbox);
  return { calls, panel: panel.innerHTML };
 };
 const query = `?portal=tenant&org=${org}&next=${encodeURIComponent(sheetNext)}`;
 for (const [pathname, entry, path] of [["/liff/sheet", "sheet", "/liff/sheet"], ["/liff", undefined, "/liff"], ["/elsewhere", "sheet", "/liff/sheet"], ["/liff/sheet", undefined, "/liff"], ["/elsewhere", "/evil", "/liff"]] as const) {
  const target = new URL((await start(pathname, entry, query)).calls[0]); assert.equal(target.pathname, path); assert.equal(target.searchParams.get("next"), sheetNext);
 }
 const signedIn = (await start("/liff/sheet", "sheet", query, true)).calls;
 assert.equal(signedIn[0], "/api/line/entry sheet"); assert.equal(signedIn.at(-1), sheetNext); assert.equal((await start("/liff", undefined, query, true)).calls[0], "/api/line/entry undefined");
 for (const search of [`?portal=tenant&flow=${"a".repeat(43)}`, `?handoff=${"a".repeat(43)}`]) for (const loggedIn of [true, false])
  assert.deepEqual(await start("/liff/sheet", "sheet", search, loggedIn), { calls: [], panel: "fallback" }, search);
});
test("PLT-55-AC8 the owner's payment is allowed with exactly one payment id, for an owner only, on both sides", () => {
 const id = "11111111-1111-4111-8111-111111111111", path = `/o?payment=${id}`, sandbox = { document: { getElementById: () => null }, window: {}, URLSearchParams };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 const both = (persona: LinePersona, value: string) => [handoffReturnPath(persona, value), runInNewContext(`handoffReturnPath(${JSON.stringify(persona)},${JSON.stringify(value)})`, sandbox)];
 assert.deepEqual(both("owner", path), [path, path]);
 for (const persona of ["tenant", "vendor"] as const) assert.deepEqual(both(persona, path), [null, null], persona);
 for (const value of [`${path}&payment=${id}`, `${path}&x=1`, `${path}&property=${id}`, `${path}&paymentRecords=1`, `/o?Payment=${id}`, `/o?payments=${id}`, `/o?payment%20=${id}`, "/o?payment=", "/o?payment=1", `/o?payment=${id}0`,
  `/o?payment=${id},${id}`, `/o?payment=${id}/`, `/o/?payment=${id}`, `/o/statements?payment=${id}`, `/m?payment=${id}`, `${path}#x`, `${path}%0a`, `//evil.test${path}`, `https://evil.test${path}`]) assert.deepEqual(both("owner", value), [null, null], value);
});

test("PLT-34-AC4 when LINE's keys can't be read the answer is the general one, and every refused proof has the same answer", async () => {
 const { generateKeyPairSync, sign } = await import("node:crypto"), { verifyLoginToken, rejectLine } = await import("./login-token"), { lineResponse } = await import("./login-routes");
 const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), at = Math.floor(Date.now() / 1000);
 const token = (claims: object = {}) => {
  const raw = [{ alg: "ES256", kid: "fixture" }, { iss: "https://access.line.me", aud: "channel", sub: "U" + "a".repeat(32), iat: at - 1, exp: at + 300, ...claims }].map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
  return `${raw}.${sign("sha256", Buffer.from(raw), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
 };
 const keys = (async () => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture" }] })) as unknown as typeof fetch;
 const answer = async (idToken: string, fetcher: typeof fetch) => { const r = await lineResponse(async () => Response.json(await verifyLoginToken(idToken, "x", "channel", undefined, Date.now(), fetcher))); return [r.status, await r.text(), [...r.headers]]; };
 const general = await lineResponse(async () => rejectLine(503, "line_unavailable")), unread = [general.status, await general.text(), [...general.headers]];
 for (const fetcher of [async () => { throw new Error("no answer"); }, async () => new Response("", { status: 500 }), async () => new Response("no json")]) assert.deepEqual(await answer(token(), fetcher as unknown as typeof fetch), unread);
 assert.equal((await answer(token(), keys))[0], 200);
 const refused = await answer(token({ iat: at - 7200, exp: at - 3600 }), keys); assert.deepEqual(refused.slice(0, 2), [401, '{"error":"invalid_line_token"}']);
 for (const other of [token({ aud: "another" }), token().slice(0, -4) + "AAAA", "not.a.proof", ""]) assert.deepEqual(await answer(other, keys), refused);
});

test("PLT-60 the two pages for a group of owners: the start page and the reports of one month, for an owner only, on both sides", () => {
 const sandbox = { document: { getElementById: () => null }, window: {}, URLSearchParams };
 runInNewContext(readFileSync("public/line-bootstrap.js", "utf8"), sandbox);
 const both = (persona: LinePersona, value: string) => [handoffReturnPath(persona, value), runInNewContext(`handoffReturnPath(${JSON.stringify(persona)},${JSON.stringify(value)})`, sandbox)];
 for (const path of ["/o", "/o/statements?month=2026-11"]) { assert.deepEqual(both("owner", path), [path, path]); for (const persona of ["tenant", "vendor"] as const) assert.deepEqual(both(persona, path), [null, null], `${persona} ${path}`); }
 for (const value of ["/o?", "/o/", "/o#x", "/o?x=1", "/o/statements?month=", "/o/statements?month=2026-13", "/o/statements?month=2026-1", "/o/statements?month=2026-11&month=2026-12", "/o/statements?month=2026-11&x=1", "/o/statements?month=2026-11#x", "/o/statements?month=2026-11\n",
  "/o/statements/x?month=2026-11", "/m?month=2026-11", "//evil.test/o", "https://evil.test/o"]) assert.deepEqual(both("owner", value), [null, null], value);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createInviteHandoff, phoneOutsideLine, preparePhoneInvite, type HandoffAnchorState } from "../../components/line-invite-entry";
import { HandoffAnchor } from "../../components/v3/invite/invite-accept";
import { lineTenantCopy } from "../../i18n/line-tenant";
import { randomProof } from "./login-link";
import { createLineHandlers, createLineReadHandlers } from "./login-routes";
import { lineAuthorizationUrl } from "./oauth-authorize";

const origin = "https://example.test";
const redirectUri = origin + "/api/line/login/callback";
const input = () => ({ channelId: "fixture", redirectUri, state: "p75_" + randomProof(), nonce: randomProof(), verifier: randomProof() });
const prepared = (expiresIn = 900) => ({ url: lineAuthorizationUrl(input()), expiresIn });

test("PLT-75 AC1/5 only phone browsers outside LINE change destination", () => {
 for (const ua of ["Mozilla/5.0 (iPhone) Mobile Safari", "Android 14 Chrome Mobile", "iPod touch"]) {
  assert.equal(phoneOutsideLine(ua), true);
  for (const marker of [" Line/14.0", " LINE/15.1.0"]) assert.equal(phoneOutsideLine(ua + marker), false);
 }
 for (const ua of ["", "Macintosh Safari", "Windows Chrome", "iPad Mobile", "Linux"]) assert.equal(phoneOutsideLine(ua), false);
});

test("PLT-75 AC3 web retry is independent of max_age and keeps fresh callers unchanged", () => {
 const base = input();
 const plain = lineAuthorizationUrl(base);
 assert.ok(!plain.includes(base.verifier));
 assert.equal(lineAuthorizationUrl({ ...base, fresh: true }), plain + "&max_age=0");
 assert.equal(lineAuthorizationUrl({ ...base, fresh: true, disableAutoLogin: true }), plain + "&max_age=0&disable_auto_login=true");
 assert.equal(lineAuthorizationUrl({ ...base, disableAutoLogin: true }), plain + "&disable_auto_login=true");
});

test("PLT-75 AC1/2 one no-referrer POST before the native tap, only the finished LINE address", async t => {
 const token = randomProof(), csrf = randomProof();
 const g = globalThis as unknown as Record<string, unknown>;
 const saved = { document: g.document, location: g.location };
 t.after(() => { Object.assign(g, saved); });
 g.document = { cookie: "condola_line_csrf=" + csrf };
 g.location = { origin };
 const calls: RequestInit[] = [];
 const ok = prepared();
 let result = ok;
 t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
  assert.equal(path, "/api/line/flows");
  calls.push(init);
  return Response.json(result, { status: 201 });
 });
 const value = await preparePhoneInvite(token, false);
 assert.equal(calls.length, 1);
 assert.equal(calls[0].method, "POST");
 assert.equal(calls[0].referrer, "");
 assert.equal(calls[0].referrerPolicy, "origin");
 assert.equal(calls[0].credentials, "same-origin");
 assert.deepEqual(JSON.parse(String(calls[0].body)), { purpose: "invite", inviteToken: token, handoff: "authorize", csrf });
 const anchor = HandoffAnchor({ href: value.url, label: "LINE" });
 assert.equal(anchor.props.href, ok.url);
 assert.equal(anchor.props.referrerPolicy, "no-referrer");
 anchor.props.onClick({ preventDefault: () => assert.fail("native anchor navigation required") });
 assert.equal(calls.length, 1);
 assert.ok(!value.url.includes(token));
 result = { ...ok, url: lineAuthorizationUrl({ ...input(), disableAutoLogin: true }) };
 const retry = await preparePhoneInvite(token, true);
 assert.equal(JSON.parse(String(calls[1].body)).retry, "true");
 assert.equal(new URL(retry.url).searchParams.get("disable_auto_login"), "true");
 assert.equal(new URL(retry.url).searchParams.has("max_age"), false);
 for (const url of [ok.url.replace("access.line.me", "example.test"), ok.url + "&next=bad", ok.url + "#bad",
  ok.url.replace(encodeURIComponent(redirectUri), encodeURIComponent("https://example.invalid")), ok.url + "&state=duplicate"]) {
  result = { ...ok, url };
  await assert.rejects(preparePhoneInvite(token, false));
 }
});

test("PLT-75 AC1 a used address cannot be tapped twice, pageshow, foreground and expiry share a single mint", async t => {
 const g = globalThis as unknown as Record<string, unknown>;
 const saved = g.location;
 t.after(() => { g.location = saved; });
 g.location = { origin };
 const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
 const page = new EventTarget();
 let time = Date.now(), calls = 0, state: HandoffAnchorState = { href: null, failed: false };
 let finish!: (value: ReturnType<typeof prepared>) => void;
 const controller = createInviteHandoff(() => { calls++; return new Promise<ReturnType<typeof prepared>>(resolve => { finish = resolve; }); }, () => time, () => time);
 const listen = (next: HandoffAnchorState) => { state = next; };
 controller.connect(doc, listen, page)();
 t.after(controller.connect(doc, listen, page));
 const first = prepared(10);
 finish(first); await Promise.resolve();
 assert.ok(state.href === first.url);
 assert.equal(controller.activate(first.url), true);
 assert.equal(controller.activate(first.url), false);
 page.dispatchEvent(new Event("pageshow")); doc.dispatchEvent(new Event("visibilitychange"));
 assert.equal(calls, 2);
 const second = prepared(10);
 finish(second); await Promise.resolve();
 assert.ok(state.href === second.url);
 assert.equal(controller.activate(first.url), false);
 time += 10001;
 assert.equal(controller.activate(second.url), false);
 assert.equal(calls, 3);
 finish(prepared(0)); await Promise.resolve();
 assert.equal(state.href, null);
});

test("PLT-75 AC3 no binding never trusts query targets or exchanges a code", async t => {
 const old = process.env.LINE_PLATFORM_ENABLED;
 t.after(() => { if (old === undefined) delete process.env.LINE_PLATFORM_ENABLED; else process.env.LINE_PLATFORM_ENABLED = old; });
 process.env.LINE_PLATFORM_ENABLED = "true";
 let calls = 0;
 const handlers = createLineReadHandlers({ exchangeCode: async () => { calls++; return ""; } });
 const url = new URL(redirectUri);
 url.search = new URLSearchParams({ state: input().state, code: "fixture", next: "/accept/untrusted" }).toString();
 const response = await handlers.callback(new Request(url));
 assert.equal(response.status, 303);
 assert.equal(new URL(response.headers.get("location")!, origin).pathname, "/login");
 assert.equal(response.headers.get("referrer-policy"), "no-referrer");
 assert.equal(calls, 0);
 assert.equal(lineTenantCopy("zh-TW").incomplete, "LINE 登入沒有完成，請再試一次，或用 Email 登入。");
});

test("PLT-75 AC2 verified phone joins skip SDK startup for consent and Email code", async () => {
 const script = readFileSync("public/line-bootstrap.js", "utf8");
 const slot = "a".repeat(24), search = "?join=" + slot;
 for (const branch of [{ joinWithoutCredentials: true }, { emailCode: { state: "send" } }]) {
  const calls: string[] = [], panel = { innerHTML: "" };
  const config = { persona: "tenant", purpose: "invite", lineJoin: true, verified: true, flow: "line-" + slot, ...branch };
  const started = await runInNewContext(script + '\nstartUnifiedEntry(initial, load)', {
   URL, location: { search, href: origin + "/liff" + search }, initial: { joinCsrfPrefix: "csrf_" },
   load: async () => { calls.push("sdk"); throw Error(); },
   document: { cookie: "csrf_" + slot + "=fixture", getElementById: (key: string) => key === "line-panel" ? panel : null },
   fetch: async (path: string, init: RequestInit) => {
    calls.push(path);
    assert.deepEqual(JSON.parse(String(init.body)), { query: search, csrf: "fixture" });
    return Response.json({ kind: "portal", config, panel: "<form></form>" });
   },
  });
  assert.deepEqual(calls, ["/api/line/entry"]);
  assert.equal(started.sdk, null);
  assert.equal(started.config.verified, true);
  assert.equal(panel.innerHTML, "<form></form>");
 }
});

test("PLT-75 AC2 resume retries transient failures in place and recovers gone attempts privately", async () => {
 const script = readFileSync("public/line-bootstrap.js", "utf8");
 const slot = "a".repeat(24), search = "?join=" + slot;
 for (const status of [0, 503, 429, 403, 404, 409, 410]) {
  const panel = { innerHTML: "" }, retry = { href: "" }, destinations: string[] = [];
  await runInNewContext(script + "\nstartUnifiedEntry(initial, null)", {
   URL, location: { search, href: origin + "/liff" + search, replace: (path: string) => destinations.push(path) },
   initial: { joinCsrfPrefix: "csrf_", loadFailedPanel: "retry panel" },
   document: { cookie: "csrf_" + slot + "=fixture", getElementById: (key: string) =>
    key === "line-panel" ? panel : key === "line-load-retry" ? retry : null },
   fetch: async () => { if (!status) throw Error(); return new Response(null, { status }); },
  });
  if (!status || status === 503 || status === 429) {
   assert.deepEqual(destinations, []);
   assert.equal(panel.innerHTML, "retry panel");
   assert.equal(retry.href, "/liff" + search);
  } else assert.deepEqual(destinations, ["/accept/line-" + slot]);
 }
});

test("PLT-75 AC3 only the original slot opens a private return, even with lost OAuth cookies", async t => {
 const { phoneCookieNames, phoneSlot, openPhoneReturn, sealPhoneReturn, phoneLoginFailure } = await import("./phone-return");
 const env = { LINE_PLATFORM_ENABLED: process.env.LINE_PLATFORM_ENABLED, ESIGN_EMAIL_SECRET: process.env.ESIGN_EMAIL_SECRET };
 t.after(() => { for (const [key, value] of Object.entries(env)) {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
 } });
 process.env.LINE_PLATFORM_ENABLED = "true";
 process.env.ESIGN_EMAIL_SECRET = randomProof();
 const state = input().state, slot = phoneSlot(state), token = randomProof();
 const other = phoneSlot(input().state);
 const sealed = sealPhoneReturn(slot, token);
 const changed = (sealed.startsWith("x") ? "y" : "x") + sealed.slice(1);
 assert.ok(!sealed.includes(token));
 // Spec-Change: PLT-75-AC3 — retain mint time alongside the recovered invitation.
 assert.ok(openPhoneReturn(slot, sealed)?.token === token);
 assert.equal(openPhoneReturn(other, sealed), null);
 assert.equal(openPhoneReturn(slot, changed), null);
 const first = phoneCookieNames(slot).recovery + "=" + sealed;
 const second = phoneCookieNames(other).recovery + "=" + sealPhoneReturn(other, randomProof());
 const callback = createLineReadHandlers().callback;
 const destination = async (cookie: string, returned: string) => {
  const url = new URL(redirectUri);
  url.search = new URLSearchParams({ state: returned, error: "access_denied", next: "https://untrusted.invalid" }).toString();
  const response = await callback(new Request(url, { headers: { cookie } }));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const target = new URL(response.headers.get("location")!, origin);
  assert.ok(!target.href.includes(token));
  assert.equal(target.origin, origin);
  return target.pathname + target.search;
 };
 assert.equal(await destination(first, randomProof()), "/accept/line-" + slot);
 assert.equal(await destination(first + "; " + second, state), "/accept/line-" + slot);
 const sameInvite = phoneCookieNames(other).recovery + "=" + sealPhoneReturn(other, token);
 assert.equal(await destination(first + "; " + sameInvite, randomProof()), "/accept/line-" + slot);
 assert.equal(await destination(first + "; " + second, randomProof()), phoneLoginFailure);
 assert.equal(await destination(phoneCookieNames(slot).flow + "=" + randomProof() + "; " + second, state), phoneLoginFailure);
 assert.equal(await destination(first + "; " + first, state), phoneLoginFailure);
 assert.equal(await destination(phoneCookieNames(slot).recovery + "=" + changed, state), phoneLoginFailure);
 t.mock.method(Date, "now", () => new Date().getTime() + 1800001);
 assert.equal(await destination(first, state), phoneLoginFailure);
});

test("PLT-75 AC1 pageshow alone replaces a tapped address, and a late stale tap cannot navigate", async t => {
 const g = globalThis as unknown as Record<string, unknown>, saved = g.location;
 t.after(() => { g.location = saved; });
 g.location = { origin };
 const page = new EventTarget(), doc = Object.assign(new EventTarget(), { visibilityState: "visible" as const });
 const first = prepared(), second = prepared();
 let calls = 0;
 const controller = createInviteHandoff(async () => ++calls === 1 ? first : second);
 t.after(controller.connect(doc, () => {}, page));
 await Promise.resolve();
 assert.equal(controller.activate(first.url), true);
 page.dispatchEvent(new Event("pageshow"));
 page.dispatchEvent(new Event("pageshow"));
 assert.equal(calls, 2);
 await Promise.resolve();
 assert.equal(controller.activate(first.url), false);
 assert.equal(controller.activate(second.url), true);
});

test("PLT-75 AC5 OFF stops before body, callback proof and cookie writes", async t => {
 const old = process.env.LINE_PLATFORM_ENABLED;
 t.after(() => { if (old === undefined) delete process.env.LINE_PLATFORM_ENABLED; else process.env.LINE_PLATFORM_ENABLED = old; });
 process.env.LINE_PLATFORM_ENABLED = "false";
 const handlers = createLineHandlers();
 const post = new Request(origin + "/api/line/flows", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
 const get = new Request(redirectUri);
 Object.defineProperty(get, "url", { get() { throw Error("read while off"); } });
 for (const response of [await handlers.flows(post), await handlers.callback(get)]) {
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "not_found" });
  assert.equal(response.headers.has("set-cookie"), false);
 }
 assert.equal(post.bodyUsed, false);
});

test("PLT-75 AC2 entry requires the selected tab's CSRF and verified server flow, never serializes its handle", async () => {
 const { createUnifiedLiffHandlers } = await import("./entry");
 const { phoneCookieNames, phoneSlot } = await import("./phone-return");
 const slot = phoneSlot(input().state), names = phoneCookieNames(slot);
 const browser = randomProof(), csrf = randomProof(), flow = randomProof();
 let verified = false, reads = 0;
 const handlers = createUnifiedLiffHandlers({
  admission: async () => ({ scopes: [], channel: { id: "fixture", liff_id: "fixture", login_channel_id: "fixture",
   login_channel_secret_ref: "fixture", line_provider_id: "fixture" } }),
  resolve: async args => {
   reads++;
   assert.ok(args.selectors.kind === "flow" && args.selectors.flow === flow);
   assert.ok(args.proof.browser === browser && args.proof.csrf === csrf && args.proof.phoneSlot === slot);
   return { kind: "portal", config: { persona: "tenant", purpose: "invite", unified: true, lineJoin: true,
    flow, csrf, verified, joinWithoutCredentials: true, liffId: "fixture" } };
  },
 });
 const request = (value: string, key = slot) => new Request(origin + "/api/line/entry", { method: "POST",
  headers: { origin, "content-type": "application/json", cookie: [names.browser + "=" + browser, names.csrf + "=" + csrf, names.flow + "=" + flow].join("; ") },
  body: JSON.stringify({ query: "?join=" + key, csrf: value }) });
 assert.equal((await handlers.POST(request(randomProof()))).status, 403);
 assert.equal((await handlers.POST(request(csrf, phoneSlot(input().state)))).status, 403);
 assert.equal(reads, 0);
 assert.equal((await handlers.POST(request(csrf))).status, 404);
 verified = true;
 const response = await handlers.POST(request(csrf));
 assert.equal(response.status, 200);
 const text = await response.text();
 assert.ok(!text.includes(flow) && !text.includes(browser));
 const data = JSON.parse(text);
 assert.equal(data.config.flow, "line-" + slot);
 assert.match(data.panel, /name="consent"/);
 assert.match(data.panel, /name="portalConsent"/);
});

for (const skew of [-20, 20]) test("PLT-75 AC1 elapsed lifetime with phone clock offset " + skew + " minutes", async t => {
 const g = globalThis as unknown as Record<string, unknown>, saved = g.location;
 t.after(() => { g.location = saved; });
 g.location = { origin };
 const serverTime = Date.now();
 let elapsed = 0;
 const value = { url: lineAuthorizationUrl(input()), expiresIn: 10, expiresAt: new Date(serverTime + 10000).toISOString() };
 const controller = createInviteHandoff(async () => value, () => serverTime + skew * 60000 + elapsed, () => elapsed);
 const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" as const });
 let href: string | null = null;
 t.after(controller.connect(doc, state => { href = state.href; }));
 await Promise.resolve();
 assert.ok(href === value.url);
 elapsed = 10000;
 assert.equal(controller.activate(value.url), false);
});

for (const email of [true, false]) for (const error of ["csrf", "flow_expired", "not_found", "already_consumed", "invite_expired", "rate_limited"]) {
 test("PLT-75 AC2/3 " + (email ? "Email code" : "consent") + " recovers on " + error, async () => {
  const script = readFileSync("public/line-bootstrap.js", "utf8");
  const flow = "line-" + "a".repeat(24);
  const config = { flow, persona: "tenant", purpose: "invite", verified: true, lineJoin: true,
   ...(email ? { emailCode: { state: "enter" } } : { joinWithoutCredentials: true }) };
  const form = { elements: { consent: { checked: true }, portalConsent: { checked: true }, emailCode: { value: "123456" } },
   onsubmit: async (event: { preventDefault(): void }) => event.preventDefault() };
  const submit = {}, destinations: string[] = [], status = { hidden: true, dataset: { unavailable: "retry" }, textContent: "" };
  await runInNewContext(script + "\nrunLinePortal(config, null)", {
   config, location: { replace: (path: string) => destinations.push(path) },
   document: { getElementById: (id: string) => id === "line-confirm" ? form : id === "line-submit" ? submit : id === "line-status" ? status : null },
   fetch: async () => Response.json({ error }, { status: error === "rate_limited" ? 429 : error === "csrf" ? 403 : 410 }),
  });
  await form.onsubmit({ preventDefault() {} });
  if (error === "rate_limited") {
   assert.deepEqual(destinations, []);
   assert.equal(status.hidden, false);
   assert.equal(status.textContent, "retry");
  } else assert.deepEqual(destinations, ["/accept/" + flow]);
 });
}

test("PLT-75 AC3 a valid cancellation consumes the locked phone flow without admission", async () => {
 const ts = (await import("typescript")).default;
 const token = await import("./login-token");
 const state = input().state, verifier = randomProof(), browser = randomProof(), csrf = randomProof();
 const proof = { browser, csrf, phoneSlot: token.lineHash(state).slice(0, 24) };
 const row = { contact_id: "contact", kind: "invite", persona: "tenant", org_id: "fixture", line_channel_id: "channel", entry_unified: true,
  oauth_started_at: new Date(), expires_at: new Date(Date.now() + 60000), attempts: 0,
  browser_hash: token.lineHash(browser), csrf_hash: token.lineHash(csrf), state_hash: token.lineHash(state), pkce_hash: token.lineHash(verifier) };
 const statements: string[] = [];
 const client = { query: async (sql: string) => {
  statements.push(sql);
  if (sql.includes("FROM app.b033_line_flows")) return { rows: [row] };
  if (sql.includes("FROM line_channels")) return { rows: [{ id: "channel", mode: "unified", liff_id: true,
   tenant_config_verified_at: true, login_channel_id: true, login_channel_secret_ref: true }] };
  return { rows: [{ attempts: 1 }] };
 } };
 const mocks: Record<string, unknown> = { "../portal-tenant-gate": { portalTenantPartyAllowedOn: async () => true }, "./login-token": token, "./config": { readLineConfig: () => ({ platformEnabled: true }) },
  "./invite-join": { lineJoinEnabledOn: async () => true }, "./invite-handoff": { lineHandoffBrandOn: async () => true },
  "../db": { withClient: (work: (c: typeof client) => unknown) => work(client) } };
 const code = ts.transpileModule(readFileSync("src/server/line/login-link.ts", "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
 const link = {} as typeof import("./login-link");
 new Function("require", "exports", code)((name: string) => mocks[name] ?? {}, link);
 await link.callbackLineLogin({ flow: randomProof(), state, verifier, origin, error: "cancelled" }, proof,
  async () => assert.fail(), async () => assert.fail(), { ip: null, ua: null }, {});
 assert.ok(statements.some(sql => sql.includes("FOR UPDATE") && sql.includes("b033_line_flows")));
 assert.ok(statements.some(sql => sql.includes("SET consumed_at=")));
 assert.ok(!statements.some(sql => /b033_line_limits|attempts=attempts/.test(sql)));
 assert.equal(statements.at(-1), "COMMIT");
 for (const field of ["state", "browser", "csrf", "verifier"]) {
  statements.length = 0;
  const changed = { state, verifier, ...proof, [field]: randomProof() };
  await assert.rejects(link.callbackLineLogin({ flow: randomProof(), state: changed.state, verifier: changed.verifier, origin, error: "cancelled" },
   changed, async () => assert.fail(), async () => assert.fail(), { ip: null, ua: null }, {}), { code: "invalid_line_token" });
  assert.ok(statements.some(sql => sql.includes("attempts=attempts+1")), field);
  assert.ok(!statements.some(sql => sql.includes("SET consumed_at=")), field);
  assert.equal(statements.at(-1), "COMMIT", field);
 }
 // PLT-75-AC3: replay after verification only reopens the same unconsumed join.
 Object.assign(row, { verified_hash: randomProof() });
 statements.length = 0;
 const replay = (returned: string, binding = proof) => link.callbackLineLogin(
  { flow: randomProof(), state: returned, verifier: "", origin, code: "fixture" }, binding,
  async () => assert.fail(), async () => assert.fail(), { ip: null, ua: null }, {});
 assert.deepEqual(await replay(state), { next: "/liff?join=" + proof.phoneSlot });
 await assert.rejects(replay(randomProof()), { code: "invalid_line_token" });
 for (const key of ["browser", "csrf"]) await assert.rejects(replay(state, { ...proof, [key]: randomProof() }), { code: "invalid_line_token" });
 Object.assign(row, { consumed_at: new Date() });
 await assert.rejects(replay(state), { code: "already_consumed" });
 assert.ok(!statements.some(sql => /INSERT|UPDATE app\.|DELETE/.test(sql)));
});

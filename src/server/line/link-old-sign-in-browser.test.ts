// A message or a chosen account opens the page with its company in the address. In a browser that is signed in to LINE for
// longer than an hour: our own page script, the panel, LINE's own file and the check of LINE's proof.
// LINE's side and our server's answers are made up; no network, no database (line-old-proof.integration.test.ts has that part).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { webkit, type Page } from "playwright";
import { lineTenantCopy } from "../../i18n/line-tenant";
import { launchMountedBrowser, mountedBrowserAvailable } from "../mounted-browser";
import { createUnifiedLiffHandlers, lineEntryPanel, type EntryAdmission, type PortalBootstrap } from "./entry";
import { handoffLiffUrl } from "./handoff-pushes";
import { parseLiffSelectors } from "./liff-url";
import { LineError, verifyLoginClaims, type LinePersona } from "./login-token";
import { rentPushLiffUrl } from "./rent-pushes";
import { repairLiffLink } from "./repair-push";

const origin = "https://app.condola.app", channel = "1234567890", liffId = channel + "-Fixture0", copy = lineTenantCopy("zh-TW");
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`, org = id(1), flow = "f".repeat(43);
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), kid = "fixture";
const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] };
const certs = (async () => Response.json(keys)) as unknown as typeof fetch, noCerts = (async () => { throw new Error("no answer"); }) as unknown as typeof fetch;
const person = () => "U" + randomBytes(16).toString("hex");
function signed(claims: object) {
 const raw = [{ alg: "ES256", typ: "JWT", kid }, claims].map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
 return `${raw}.${sign("sha256", Buffer.from(raw), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const proof = (sub: string, age = 0) => { const at = Math.floor(Date.now() / 1000) - age; return signed({ iss: "https://access.line.me", aud: channel, sub, iat: at - 1, exp: at + 3600 }); };
const home = { tenant: "/t", owner: "/o/statements", vendor: "/vendor-account" };
const pay = `/t/pay?lease=${id(2)}&payment=${id(3)}&month=2026-12`, repair = `/t/repair?id=${id(4)}`, approve = `/o?property=${id(5)}&ticket=${id(4)}&version=${id(6)}`;
/** What the messages really carry, from the functions that make their links, and the page each one ends on. */
const links: [string, LinePersona, string, string][] = [
 ["rent reminder", "tenant", rentPushLiffUrl(liffId, org, "unified"), home.tenant],
 ["repair status, tenant", "tenant", repairLiffLink(liffId, org, "tenant", "unified"), home.tenant],
 ["repair status, owner", "owner", repairLiffLink(liffId, org, "owner", "unified"), home.owner],
 ["payment result", "tenant", handoffLiffUrl(liffId, org, pay, "tenant", "unified"), pay],
 ["visit time", "tenant", handoffLiffUrl(liffId, org, repair, "tenant", "unified"), repair],
 ["owner's answer needed", "owner", handoffLiffUrl(liffId, org, approve, "owner", "unified"), approve],
 ["vendor", "vendor", `https://liff.line.me/${liffId}?portal=vendor&org=${org}`, home.vendor],
 ["chosen account", "owner", `https://liff.line.me/${liffId}?portal=owner&flow=${flow}`, home.owner],
];
const link = (name: string) => links.find(row => row[0] === name)!;

/** What somebody had in hand when LINE was asked: name, role, address, where it ends, and what kind of flow it is. */
const sheet = `/t/repair/new?group=${id(7)}`;
const matters: [string, LinePersona, string, string, "" | "flow" | "invite" | "join" | "job"][] = [
 ["a tenant's invitation", "tenant", `/liff?portal=tenant&flow=${flow}`, "", "invite"],
 ["an owner's invitation", "owner", `/liff?portal=owner&flow=${flow}`, "", "invite"],
 ["a tenant joining with LINE only", "tenant", `/liff?portal=tenant&flow=${flow}`, "", "join"],
 ["an invitation from another window", "tenant", `/liff?handoff=${flow}`, "", "join"],
 ["a vendor's job", "vendor", `/liff?portal=vendor&flow=${flow}`, "/v/liff/job", "job"],
 ["a tenant's chosen account", "tenant", `/liff?portal=tenant&flow=${flow}`, home.tenant, "flow"],
 ["an owner's chosen account", "owner", `/liff?portal=owner&flow=${flow}`, home.owner, "flow"],
 ["the way in for one role", "tenant", "/liff?portal=tenant", home.tenant, ""],
 ["a message's link", "tenant", `/liff?${new URLSearchParams({ portal: "tenant", org, next: pay })}`, pay, ""],
 ["the helper's sheet", "tenant", `/liff/sheet?${new URLSearchParams({ portal: "tenant", org, next: sheet })}`, sheet, ""],
];

/** What the page carries for the ways that end without a sign-in, from the page itself. */
async function panels() {
 const served = await createUnifiedLiffHandlers({ admission: async () => ({ channel: { liff_id: liffId }, scopes: [] }) as unknown as EntryAdmission }).GET(new Request(origin + "/liff"));
 const { fallbackPanel, incompletePanel, incompleteJoinPanel, otherAccountPanel, loadFailedPanel, reauthCopy } = JSON.parse(/id="line-bootstrap">(.*?)<\/script>/.exec(await served.text())![1]);
 return { fallbackPanel, incompletePanel, incompleteJoinPanel, otherAccountPanel, loadFailedPanel, reauthCopy };
}

/** One browser. `member` is the LINE account that belongs to the company; `line.who` the one that answers at LINE. */
async function browserOf(t: TestContext, engine: string, inLine = false) {
 const launched = engine === "chromium" ? await launchMountedBrowser() : await webkit.launch({ timeout: 60000 });
 t.after(() => launched.close());
 const context = await launched.newContext({ viewport: { width: 390, height: 850 }, userAgent: "iPhone Mobile Safari" });
 const member = person(), line = { who: member, asked: 0, back: "" }, server = { refuse: false, keys: true, used: false, once: false, invite: false, join: false, verified: false, job: false, other: false, opened: 0, fault: "" }, asking = { stay: false }, calls: string[] = [], failures: string[] = [];
 const checked = (token: string) => verifyLoginClaims(server.refuse ? "not.a.proof" : token, "unused", channel, undefined, Date.now(), server.keys ? certs : noCerts);
 await context.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url()), path = url.pathname;
  const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(value) });
  const html = (body: string) => route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "cache-control": "private, no-store" }, body });
  if (url.origin === origin) {
   const body = request.postData() ? JSON.parse(request.postData()!) as Record<string, string> : {};
   if (path === "/liff" || path === "/liff/sheet") server.opened++;
   if (path === "/liff" || path === "/liff/sheet") return html(`<meta charset="utf-8"><link rel="stylesheet" href="/line-bootstrap.css"><main id="line-panel"></main><script type="application/json" id="line-bootstrap">${JSON.stringify({ unified: true, liffId, csrf: "proof", ...(path === "/liff/sheet" ? { entry: "sheet" } : {}), ...await panels() })}</script><script src="/line-bootstrap.js"></script>`);
   if (path === "/line-bootstrap.css") return route.fulfill({ contentType: "text/css", body: readFileSync("public" + path, "utf8") });
   if (path === "/line-liff-sdk.js" && server.fault === "no file") return route.abort();
   if (path === "/line-bootstrap.js" || path === "/line-liff-sdk.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync("public" + path, "utf8") });
   if (path === "/api/auth/sign-out") { calls.push("sign-out"); server.other = false; return html("<main>signed out</main>"); }
   if (!path.startsWith("/api/")) return html("<main>page</main>");
   const answer = async () => {
    if (path === "/api/line/entry") {
     const route = parseLiffSelectors(body.query);
     if (route.kind !== "portal" && route.kind !== "flow" && route.kind !== "persona") throw new LineError(400, "invalid_request");
     if (route.kind === "flow" && server.used) throw new LineError(409, "already_consumed");
     if (body.idToken) await checked(body.idToken);
     // As in resolveBoundLineEntry: without a company in the address the entry itself finds whose LINE it is.
     if (server.other && route.kind === "persona") throw new LineError(409, "account_mismatch");
     const config: PortalBootstrap = { unified: true, liffId, orgId: org, persona: route.portal, csrf: "proof", flow: route.kind === "flow" ? route.flow : null, purpose: server.invite || server.join ? "invite" : "login", company: "Example",
      ...(server.join ? { lineJoin: true, joinWithoutCredentials: true, verified: server.verified } : {}),
      ...(route.kind === "portal" && route.next ? { returnPath: route.next } : {}) };
     return { kind: "portal", config, panel: lineEntryPanel(config, "zh-TW") };
    }
    if (path === "/api/line/handoff/redeem") { await checked(body.idToken); return { kind: "flow", flow: body.code }; }
    if (path === "/api/line/flows") { assert.equal(body.orgId, org); asked = body; return { flow }; }
    // The company in the address is only asked for. This is where it is decided, as in exchangeLineSession.
    if (path === "/api/line/session") { if ((await checked(body.idToken)).sub !== member) return { action: "account_required" }; if (server.other) throw new LineError(409, "account_mismatch"); if (server.join) server.verified = true; else if (server.once && body.flow === flow) server.used = true; return { next: server.job ? "/v/liff/job" : asked.returnPath ?? home[asked.persona as LinePersona] }; }
    if (path === "/api/line/links") return { links: [] };
    throw new LineError(404, "not_found");
   };
   calls.push(path.split("/")[3]);
   if (server.fault) return json({ error: server.fault }, 401);
   try { return await json(await answer()); } catch (error) { return error instanceof LineError ? json({ error: error.unchecked ? "line_unavailable" : error.code }, error.unchecked ? 503 : error.status) : json({}, 500); }
  }
  if (path === "/liff/v1/authorize") {
   line.asked++; line.back = url.searchParams.get("redirect_uri")!;
   const to = new URL(line.back);
   for (const [key, value] of Object.entries({ code: "fixture", state: url.searchParams.get("state")!, liffClientId: channel, liffRedirectUri: line.back })) to.searchParams.set(key, value);
   if (asking.stay) {
    const no = new URL(to); no.searchParams.delete("code"); no.searchParams.set("error", "access_denied");
    return html(`<main>LINE</main><a id="allow" href="${to.href.replaceAll("&", "&amp;")}">allow</a> <a id="no" href="${no.href.replaceAll("&", "&amp;")}">no</a>`);
   }
   return html(`<script>location.replace(${JSON.stringify(to.href)})</script>`);
  }
  if (path === "/oauth2/v2.1/token") return json({ access_token: "fixture", expires_in: 43200, token_type: "Bearer", id_token: proof(line.who) });
  if (path === "/oauth2/v2.1/certs") return json(keys);
  if (path.endsWith("/contextToken")) return json({ contextToken: signed({ type: "external", liffId, endpointUrl: origin + "/liff", permanentLinkPattern: "concat", scope: ["openid"], availability: {} }) });
  return route.abort();
 });
 if (inLine) await context.route("**/line-liff-sdk.js", route => route.fulfill({ contentType: "text/javascript", body: `const no = name => () => { document.title += name; };
  export default { init: async () => {}, isInClient: () => true, isLoggedIn: () => true, getIDToken: () => "not.a.proof", login: no("login"), logout: no("logout") };` }));
 let asked: Record<string, string> = { persona: "owner" };
 const page = await context.newPage();
 page.setDefaultTimeout(10_000); page.on("pageerror", error => failures.push(error.message));
 return { page, context, line, server, asking, calls, failures, as: (persona: LinePersona) => { asked = { persona }; } };
}
type At = Awaited<ReturnType<typeof browserOf>>;
/** The address behind a LINE link, as a browser without the LINE app is led to it. */
const open = (page: Page, url: string) => page.goto(origin + "/liff" + new URL(url).search);
const ended = async (page: Page, target: string) => { await page.waitForURL(origin + target); assert.equal(await page.locator("main").innerText(), "page"); };
/** The one thing to press is solid: its surface and its words. */
const solid = (page: Page, one: string) => page.locator(one).evaluateAll(all => all.map(node => getComputedStyle(node)).map(style => [style.backgroundColor, style.color]));
const solidBlue = [["rgb(20, 50, 92)", "rgb(255, 255, 255)"]];
const status = async (page: Page, text: string) => { await page.locator("#line-status:visible").waitFor(); assert.equal(await page.locator("#line-status").innerText(), text); assert.deepEqual(await page.locator('a[href="/login"]').allInnerTexts(), text === copy.incompleteLineOnly ? [] : [copy.fallback]);
 assert.deepEqual(await solid(page, "#line-again"), text === copy.unavailable ? [] : solidBlue); };
/** Signed in to LINE here, more than an hour ago. */
async function longAgo({ page, line, calls }: At) {
 await open(page, link("rent reminder")[2]); await ended(page, home.tenant); assert.equal(line.asked, 1);
 await older(page); line.asked = 0; calls.length = 0;
}
const older = (page: Page) => page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [`LIFF_STORE:${liffId}:IDToken`, proof(person(), 3700)]);
const signedIn = (page: Page) => page.evaluate(key => localStorage.getItem(key) !== null, `LIFF_STORE:${liffId}:accessToken`);

for (const engine of ["chromium", "webkit"]) {
 const run = (name: string, work: (at: At) => Promise<void>, inLine = false) => test(`PLT-34-AC4 a link with its company, ${engine}: ${name}`, { timeout: 90_000 }, async t => {
  if (engine === "chromium" ? !await mountedBrowserAvailable() : !existsSync(webkit.executablePath())) return t.skip("browser not installed");
  const at = await browserOf(t, engine, inLine);
  await work(at);
  assert.deepEqual(at.failures, []);
 });
 run("a LINE sign-in older than an hour goes to LINE once and ends where the message leads", async at => {
  const { page, line, calls } = at;
  await longAgo(at);
  for (const [name, , url, target] of links) {
   await older(page); line.asked = 0; calls.length = 0;
   await open(page, url); await ended(page, target);
   assert.equal(line.asked, 1, name); assert.deepEqual(calls.slice(0, 2), ["entry", "entry"], name);
   assert.equal(new URL(line.back).searchParams.get("portal"), new URL(url).searchParams.get("portal"), name);
   // Healed a moment ago: the next link needs no LINE, and an old sign-in is healed again.
   await open(page, url); await ended(page, target); assert.equal(line.asked, 1, name);
  }
 });
 run("another LINE account comes back: it isn't let in here, and the page says what to do", async at => {
  const { page, line, calls } = at;
  await longAgo(at); line.who = person();
  for (const name of ["payment result", "owner's answer needed", "vendor"]) {
   await older(page); line.asked = 0; calls.length = 0;
   // The tenant's page leads to the sign-in page, as it does today; the others say it here, beside the way by Email.
   await open(page, link(name)[2]); await (name === "payment result" ? ended(page, "/login") : status(page, copy.unavailable));
   assert.deepEqual([line.asked, calls], [1, ["entry", "entry", "flows", "session"]], name);
  }
 });
 run("somebody else is signed in here: the page says so without a name, and 登出 is the one thing to press", async at => {
  const { page, server, calls } = at;
  for (const [name, url, asked] of [["rent reminder", link("rent reminder")[2], ["flows", "session"]], ["owner's answer needed", link("owner's answer needed")[2], ["flows", "session"]],
   ["vendor", link("vendor")[2], ["flows", "session"]], ["the way in for one role", "https://liff.line.me/x?portal=tenant", []]] as const) {
   server.other = true; calls.length = 0;
   await open(page, url); await page.locator('form[action="/api/auth/sign-out"] button:visible').waitFor();
   assert.equal((await page.locator("#line-panel").innerText()).replace(/\s+/g, " ").trim(), "此瀏覽器目前登入的是另一個帳號。請先登出，再從 LINE 重新開啟。 登出", name);
   assert.deepEqual([calls.filter(call => call !== "entry"), await page.locator("#line-panel a").count()], [asked, 0], name);
   assert.deepEqual(await solid(page, "#line-panel button"), solidBlue);
   await page.click("#line-panel button"); await page.getByText("signed out").waitFor(); assert.equal(calls.at(-1), "sign-out");
  }
  // Signed out, the same link leads in.
  await open(page, link("rent reminder")[2]); await ended(page, home.tenant);
 });
 run("the proof is refused again: one trip, then the sentence with both ways", async at => {
  const { page, line, server, calls } = at;
  await longAgo(at);
  for (const [name, , url] of links) {
   server.refuse = false; await open(page, link("rent reminder")[2]); await ended(page, home.tenant); await older(page);
   server.refuse = true; line.asked = 0; calls.length = 0;
   await open(page, url); await status(page, copy.incomplete); await page.waitForTimeout(300);
   assert.deepEqual([line.asked, calls], [1, ["entry", "entry"]], name);
   assert.equal(await signedIn(page), false, "the refused sign-in is given up");
   // The next trip starts from the press, and leads to the same page.
   await page.click("#line-again"); await page.waitForURL("**/liff?**code=**"); await status(page, copy.incomplete); await page.waitForTimeout(300); assert.equal(line.asked, 2, name);
  }
  server.refuse = false; await open(page, link("visit time")[2]); await ended(page, repair);
 });
 run("the one trip is shared with the sign-in page, and nobody is left without a word", async at => {
  const { page, line } = at;
  await longAgo(at);
  // Healed on the sign-in page, then a link from a message, at once and with a sign-in that is old again.
  await page.goto(origin + "/liff?portal=tenant"); await ended(page, home.tenant); assert.equal(line.asked, 1);
  for (const [name, , url, target] of links) { await open(page, url); await ended(page, target); assert.equal(line.asked, 1, name); }
  await older(page); await open(page, link("payment result")[2]); await ended(page, pay); assert.equal(line.asked, 2);
  // The trip was begun two minutes ago and not finished: the sentence, and in when the link is opened again.
  for (const [name, , url, target] of links) {
   await older(page); line.asked = 0; await page.evaluate(() => sessionStorage.setItem("condola-line-entry-retry", String(Date.now() - 120_000)));
   await open(page, url); await status(page, copy.incomplete); assert.equal(line.asked, 0, name);
   await open(page, url); await ended(page, target); assert.equal(line.asked, 1, name);
  }
 });
 for (const [name, persona, address, target, kind] of matters) run(`Back, a reload and a no at LINE keep the matter: ${name}`, async at => {
  const { page, line, server, asking, calls } = at;
  asking.stay = true; server.once = true; server.invite = kind === "invite"; server.join = kind === "join"; server.job = kind === "job"; at.as(persona);
  const atLine = async (trips: number) => { await page.locator("#allow").waitFor(); assert.equal(line.asked, trips); };
  // Somebody who can only join with LINE isn't sent to an Email they don't have here (PLT-75-AC3).
  const told = async (trips: number) => { await status(page, kind === "join" ? copy.incompleteLineOnly : copy.incomplete); await page.waitForTimeout(200); assert.equal(line.asked, trips); };
  await page.goto(origin + address); await atLine(1); const back = line.back;
  let trips = 1;
  for (const way of [() => page.goBack(), () => page.locator("#no").click()]) for (const again of [false, true]) {
   await way(); await told(trips); if (again) { await page.reload(); await told(trips); }
   await page.click("#line-again"); await atLine(++trips); assert.equal(line.back, back, "the button leads to the same matter");
  }
  await page.click("#allow");
  if (kind === "invite" || kind === "join") { await page.locator("#line-confirm:visible").waitFor(); server.used = true; } else await ended(page, target);
  // Finished. Back, as far as it goes, neither opens a used one again nor asks LINE.
  calls.length = 0;
  for (let step = 0; step < 4; step++) {
   server.opened = 0; await page.goBack(); await page.waitForLoadState("networkidle"); await page.waitForTimeout(200);
   // LINE's own page can stand in the history. Only a trip that one of our pages started counts.
   if (page.url().startsWith("https://access.line.me/")) { assert.equal(server.opened, 0, `Back ${step + 1}`); trips = line.asked; continue; }
   assert.deepEqual([line.asked, await page.locator("#line-again").count(), await page.locator("#line-confirm").count()], [trips, 0, 0], `Back ${step + 1}`);
  }
  if (kind) assert.equal(calls.includes("session"), false);
 });
 run("the invitation from another window keeps its place when LINE's proof is refused", async at => {
  const { page, line, server, asking } = at;
  await longAgo(at); server.join = true; server.refuse = true;
  await page.goto(`${origin}/liff?handoff=${flow}`); await status(page, copy.incompleteLineOnly); assert.equal(line.asked, 1);
  assert.equal(page.url(), `${origin}/liff?handoff=${flow}`);
  server.refuse = false; asking.stay = true; await page.reload(); await status(page, copy.incompleteLineOnly); assert.equal(line.asked, 1);
  await page.click("#line-again"); await page.click("#allow"); await page.locator("#line-confirm:visible").waitFor(); assert.equal(line.asked, 2);
 });
 run("trying again after a failed load and signing in for the LINE settings are solid too", async at => {
  const { page, server } = at;
  await longAgo(at);
  server.fault = "no file"; await open(page, link("payment result")[2]); await page.locator("#line-load-retry").waitFor(); assert.deepEqual(await solid(page, "a.line-primary"), solidBlue);
  server.fault = "reauth_required"; await page.goto(`${origin}/liff?${new URLSearchParams({ portal: "tenant", org, mode: "manage" })}`);
  await page.locator('a.line-primary[href^="/login?next="]').waitFor(); assert.deepEqual(await solid(page, "a.line-primary"), solidBlue);
 });
 run("LINE's keys can't be read: no trip, the LINE sign-in stays", async at => {
  const { page, line, server } = at;
  await longAgo(at); server.keys = false;
  await open(page, link("payment result")[2]); await status(page, copy.unavailable);
  assert.deepEqual([line.asked, await signedIn(page)], [0, true]);
  // Also when the one trip is used already.
  await page.evaluate(() => sessionStorage.setItem("condola-line-entry-retry", String(Date.now())));
  await open(page, link("vendor")[2]); await status(page, copy.unavailable); assert.deepEqual([line.asked, await signedIn(page)], [0, true]);
  await page.evaluate(() => sessionStorage.clear());
  server.keys = true; await open(page, link("payment result")[2]); await ended(page, pay); assert.equal(line.asked, 1);
 });
 run("inside LINE the page neither signs in nor out, and nobody gets a silent page", async at => {
  const { page, calls } = at;
  for (const [name, , url] of links) {
   calls.length = 0; await open(page, url); await status(page, copy.unavailable);
   assert.deepEqual([calls.filter(call => call !== "flows"), await page.title()], [["entry", "session"], ""], name);
  }
 }, true);
}

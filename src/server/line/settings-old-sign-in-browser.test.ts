// The settings page (「LINE 設定」) in a browser: our own page script, the panel, LINE's own file and the check of LINE's proof.
// LINE's side and the answers of the other steps are made up; no network, no database.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { webkit, type Page } from "playwright";
import { launchMountedBrowser, mountedBrowserAvailable } from "../mounted-browser";
import { lineEntryPanel } from "./entry";
import { LineError, verifyLoginClaims } from "./login-token";

const origin = "https://app.condola.app", org = "00000000-0000-4000-8000-000000000001", channel = "1234567890", liffId = channel + "-Fixture0";
const timeKey = "condola-line-asked", settings = `/liff?portal=tenant&org=${org}&mode=manage`, sentence = "請重新登入或開啟邀請。", hour = 3_600_000;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), kid = "fixture";
const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] };
const certs = (async () => Response.json(keys)) as unknown as typeof fetch;
const person = () => "U" + randomBytes(16).toString("hex");
function signed(claims: object) {
 const raw = [{ alg: "ES256", typ: "JWT", kid }, claims].map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
 return `${raw}.${sign("sha256", Buffer.from(raw), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const engines = ["chromium", "webkit"] as const;
/** One phone: `clock` is how far its clock is ahead, `line.now` the time LINE and our server have. */
async function phone(t: TestContext, engine: typeof engines[number], clock = 0) {
 const browser = engine === "chromium" ? await launchMountedBrowser() : await webkit.launch({ timeout: 60000 });
 t.after(() => browser.close());
 const context = await browser.newContext({ viewport: { width: 390, height: 850 }, userAgent: "iPhone Mobile Safari" });
 const line = { who: person(), now: Date.now(), asked: 0 }, calls: string[] = [], linked: string[] = [], failures: string[] = [];
 let refuse = false;
 // As text: the page gets the script as it stands here. "test-skew" is the time that passes later in a test.
 await context.addInitScript({ content: `if (location.origin === "${origin}") {
  const RealDate = Date, now = () => RealDate.now() + ${clock} + Number(localStorage.getItem("test-skew") ?? 0);
  globalThis.Date = class extends RealDate { constructor(...args) { args.length ? super(...args) : super(now()); } static now() { return now(); } };
  // What the form still holds at the moment the page is left.
  addEventListener("pagehide", () => { const form = document.querySelector("#line-confirm"); if (form?.elements.password) sessionStorage.setItem("test-left", JSON.stringify([form.elements.password.value, form.elements.consent.checked])); });
 }` });
 await context.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url()), path = url.pathname;
  const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(value) });
  // Not kept, as our server sends it: Back loads the page anew.
  const html = (body: string) => route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "cache-control": "private, no-store" }, body });
  if (url.origin === origin) {
   const body = request.postData() ? JSON.parse(request.postData()!) as Record<string, string> : {};
   if (path === "/liff") return html(`<main id="line-panel"></main><script type="application/json" id="line-bootstrap">${JSON.stringify({ unified: true, liffId, csrf: "proof", fallbackPanel: "<p>fallback</p>", incompletePanel: '<p id="line-status">not finished</p><button type="button" id="line-again">again</button>', loadFailedPanel: '<a id="line-load-retry">retry</a>' })}</script><script src="/line-bootstrap.js" defer></script>`);
   if (path === "/line-bootstrap.js" || path === "/line-liff-sdk.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync("public" + path, "utf8") });
   if (path === "/t" || path === "/login") return html("<main>Home</main>");
   if (path === "/api/line/entry") {
    const purpose = new URLSearchParams(body.query).get("mode") ?? "login";
    const config = { unified: true as const, liffId, orgId: org, persona: "tenant" as const, csrf: "proof", flow: null, purpose, company: "Example", contactId: org };
    return json({ kind: "portal", config, panel: lineEntryPanel(config, "zh-TW") });
   }
   if (path.startsWith("/api/line/")) calls.push(request.method() + " " + path.split("/")[3]);
   if (path === "/api/line/reauth") return body.password === "right" ? json({ status: "reauthenticated" }) : json({ error: "reauth_required" }, 401);
   if (path === "/api/line/session") return json({ next: "/t" });
   if (path === "/api/line/flows") return json({ flow: "f".repeat(43) }, 201);
   if (path === "/api/line/bind") {
    try {
     const { sub } = await verifyLoginClaims(refuse ? "not.a.proof" : body.idToken, "unused", channel, undefined, line.now, certs);
     linked.push(sub); return json({ next: "/t" });
    } catch (error) { return json({ error: (error as LineError).code }, (error as LineError).status); }
   }
   if (path === "/api/line/links") return json({ links: [{ id: org, identityId: org, orgId: org, persona: "tenant", status: "linked" }] });
   if (path.startsWith("/api/line/links/")) return json({ status: "unlinked" });
   return route.fulfill({ status: 404 });
  }
  if (path === "/liff/v1/authorize") {
   line.asked++;
   const back = (more: Record<string, string>) => {
    const to = new URL(url.searchParams.get("redirect_uri")!);
    for (const [key, value] of Object.entries({ ...more, state: url.searchParams.get("state")!, liffClientId: channel, liffRedirectUri: url.searchParams.get("redirect_uri")! })) to.searchParams.set(key, value);
    return to.href.replaceAll("&", "&amp;");
   };
   return html(`<main>LINE</main><a id="allow" href="${back({ code: "fixture" })}">allow</a> <a id="cancel" href="${back({ error: "access_denied", error_description: "fixture" })}">cancel</a>
    <a id="refuse" href="${back({ error: "access_denied", error_description: "fixture", liffOAuth2Error: "true" })}">the other form</a>`);
  }
  const at = Math.floor(line.now / 1000);
  if (path === "/oauth2/v2.1/token") return json({ access_token: "fixture", expires_in: 43200, token_type: "Bearer", id_token: signed({ iss: "https://access.line.me", aud: channel, sub: line.who, iat: at - 1, exp: at + 3600 }) });
  if (path === "/oauth2/v2.1/certs") return json(keys);
  if (path.endsWith("/contextToken")) return json({ contextToken: signed({ type: "external", liffId, endpointUrl: origin + "/liff", permanentLinkPattern: "concat", scope: ["openid"], availability: {} }) });
  return route.abort();
 });
 const page = await context.newPage();
 page.setDefaultTimeout(10_000); page.on("pageerror", error => failures.push(error.message));
 return { page, context, line, calls, linked, failures, refuse: (on = true) => { refuse = on; },
  /** An hour and a bit later, for the phone, for LINE and for our server. */
  later: async (ms = hour + 60_000) => { line.now += ms; await page.evaluate(add => localStorage.setItem("test-skew", String(Number(localStorage.getItem("test-skew") ?? 0) + add)), ms); } };
}
const ready = (page: Page) => page.locator("#line-submit:enabled").waitFor();
const open = async (page: Page) => { await page.goto(origin + settings); await ready(page); };
async function press(page: Page, password = "right") { await page.fill('[name="password"]', password); await page.check('[name="consent"]'); await page.click("#line-submit"); }
const atLine = (page: Page) => page.locator("#allow").waitFor();
const typed = async (page: Page) => [await page.inputValue('[name="password"]'), await page.isChecked('[name="consent"]')];
const refused = async (page: Page) => { await page.locator("#line-status:visible").waitFor(); assert.equal(await page.locator("#line-status").innerText(), sentence); };
/** Signed in to LINE in this browser, nothing connected yet. */
async function signedIn(at: Awaited<ReturnType<typeof phone>>) {
 await open(at.page); await press(at.page); await atLine(at.page); await at.page.click("#allow"); await ready(at.page);
 assert.deepEqual([at.line.asked, at.calls, at.linked], [1, [], []]);
}
const stored = (page: Page) => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
const tried = ["POST reauth", "POST flows", "POST bind"], connected = [...tried, "GET links"];

for (const engine of engines) {
 const run = (name: string, work: (at: Awaited<ReturnType<typeof phone>>) => Promise<void>, clock = 0) => test(`PLT-34-AC4 LINE settings, ${engine}: ${name}`, { timeout: 90_000 }, async t => {
  if (engine === "chromium" ? !await mountedBrowserAvailable() : !existsSync(webkit.executablePath())) return t.skip("browser not installed");
  const at = await phone(t, engine, clock);
  await work(at);
  assert.deepEqual(at.failures, []);
 });
 run("a LINE sign-in older than an hour goes to LINE from the press, and connects after a new press", async at => {
  const { page, line, calls, linked } = at;
  await signedIn(at); await at.later(); await open(page);
  await press(page); await atLine(page);
  assert.deepEqual([line.asked, calls, linked], [2, [], []], "no request before LINE");
  // Another LINE account answers: nothing is connected and nothing typed is left until the person confirms again.
  line.who = person(); await page.click("#allow"); await ready(page);
  assert.deepEqual([await typed(page), calls, linked], [["", false], [], []]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("test-left")), '["",false]', "the form was empty when the page was left");
  assert.doesNotMatch(await stored(page), /right/);
  await press(page); await page.waitForURL("**/t");
  assert.deepEqual([linked, line.asked, calls], [[line.who], 2, connected]);
  // The next visit after more than an hour is the same again, one within the hour needs no LINE.
  await at.later(20 * 60_000); await open(page); await press(page); await page.waitForURL("**/t"); assert.equal(line.asked, 2);
  await at.later(); await open(page); await press(page); await atLine(page); assert.equal(line.asked, 3);
 });
 run("Back and a reload never lead to LINE: the settings stay, on two trips and for somebody never signed in", async at => {
  const { page, line } = at, own = origin + settings;
  // Never signed in to LINE here: from the press, back without an answer, twice, and a reload.
  await open(page);
  for (const trips of [1, 2]) {
   await press(page); await atLine(page); assert.equal(line.asked, trips);
   await page.goBack(); await ready(page); await page.waitForTimeout(300); assert.deepEqual([line.asked, page.url(), await typed(page)], [trips, own, ["", false]]);
  }
  await page.reload(); await ready(page); await page.waitForTimeout(300); assert.deepEqual([line.asked, page.url()], [2, own]);
  // Two finished trips, then Back as far as it goes. Signed out of LINE first, so that nothing hides a trip.
  await press(page); await atLine(page); await page.click("#allow"); await ready(page);
  await at.later(); await press(page); await atLine(page); await page.click("#allow"); await ready(page); assert.deepEqual([line.asked, page.url()], [4, own]);
  await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith("LIFF_STORE")) localStorage.removeItem(key); });
  for (let step = 0; step < 4; step++) {
   await page.goBack(); await page.locator("#line-submit:enabled, #allow").first().waitFor(); await page.waitForTimeout(300);
   if (await page.locator("#allow").count()) { line.asked = 4; continue; } // LINE's own page from history, not a new trip of ours.
   assert.deepEqual([line.asked, page.url()], [4, own], `Back ${step + 1}`);
   await page.reload(); await ready(page); await page.waitForTimeout(300); assert.deepEqual([line.asked, page.url()], [4, own], `reload ${step + 1}`);
  }
 });
 run("on the way in one trip starts by itself; after Back, a reload or a no at LINE only a press starts one", async at => {
  const { page, line } = at;
  for (const [way, address] of [["the sign-in page's button", origin + "/liff"], ["a message", `${origin}/liff?portal=tenant&org=${org}`]]) {
   const told = async (trips: number, step: string) => {
    await page.locator("#line-again").waitFor(); assert.equal(await page.locator("#line-status").innerText(), "not finished");
    await page.waitForTimeout(400); assert.equal(line.asked, trips, `${way}: ${step}`);
   };
   line.asked = 0; await page.goto(origin + "/login"); await page.goto(address); await atLine(page); assert.equal(line.asked, 1);
   for (const answer of ["#cancel", "#refuse"]) {
    await page.click(answer); await told(line.asked, answer); assert.equal(new URL(page.url()).searchParams.has("error"), false);
    const trips: number = line.asked; await page.reload(); await told(trips, "reload");
    await page.click("#line-again"); await atLine(page); assert.equal(line.asked, trips + 1);
   }
   assert.equal(line.asked, 3);
   await page.goBack(); await told(3, "Back"); await page.click("#line-again"); await atLine(page); assert.equal(line.asked, 4);
   await page.goBack(); await told(4, "Back again"); await page.reload(); await told(4, "reload after Back");
   // The sign-in page's button or the link once more is a press too.
   await page.goto(address); await atLine(page); assert.equal(line.asked, 5);
   await page.click("#allow"); await page.waitForURL("**/t");
   await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith("LIFF_STORE")) localStorage.removeItem(key); });
  }
 });
 run("a no at LINE in another window starts no trip there", async at => {
  const { page, line } = at;
  await page.goto(origin + "/liff"); await atLine(page);
  const back = await page.locator("#cancel").getAttribute("href"), other = await at.context.newPage(); other.setDefaultTimeout(10_000);
  await other.goto(back!); await other.locator("#line-again").waitFor(); await other.waitForTimeout(400); assert.equal(line.asked, 1);
 });
 run("LINE comes back in another window", async at => {
  const { page, line, linked } = at;
  await signedIn(at); await at.later(); await open(page); await press(page); await atLine(page);
  const back = await page.locator("#allow").getAttribute("href"), other = await at.context.newPage(); other.setDefaultTimeout(10_000);
  // The first window is opened again meanwhile. It doesn't take anything away from the second.
  await open(page);
  await other.goto(back!); await ready(other); await press(other); await other.waitForURL("**/t");
  assert.deepEqual([line.asked, linked], [2, [line.who]]);
 });
 run("cancelled at LINE the page stays usable, and disconnecting needs no LINE", async at => {
  const { page, line, calls } = at;
  await signedIn(at); await at.later(); await open(page);
  // Disconnecting never looks at how old the sign-in is.
  const disconnect = async () => { calls.length = 0; await page.fill('[name="password"]', "right"); await page.click("#line-unlink"); await page.waitForURL("**/login"); assert.deepEqual(calls, ["POST reauth", "GET links", "DELETE links"]); };
  await disconnect(); assert.equal(line.asked, 1);
  await open(page); await press(page); await atLine(page); await page.click(engine === "webkit" ? "#refuse" : "#cancel"); await ready(page); await page.waitForTimeout(500);
  assert.deepEqual([line.asked, await typed(page), new URL(page.url()).pathname], [2, ["", false], "/liff"]);
  await disconnect(); assert.equal(line.asked, 2);
  // Cancelled is not signed in: the next press asks LINE, without a request.
  calls.length = 0; await open(page); await press(page); await atLine(page); assert.deepEqual([line.asked, calls], [3, []]);
 });
 run("the server refuses LINE's proof: the sentence, no trip without a press, and the next press asks LINE", async at => {
  const { page, line, calls, linked } = at;
  // A phone with a slow clock: only the server sees that the time is over.
  await signedIn(at); line.now += hour + 60_000;
  for (const trips of [1, 2]) {
   calls.length = 0; await press(page); await refused(page); await page.waitForTimeout(500);
   assert.deepEqual([line.asked, calls, linked, new URL(page.url()).pathname], [trips, tried, [], "/liff"]);
   calls.length = 0; await press(page); await atLine(page); assert.deepEqual([line.asked, calls], [trips + 1, []]);
   at.refuse(trips === 1); await page.click("#allow"); await ready(page);
  }
  await press(page); await page.waitForURL("**/t"); assert.deepEqual([line.asked, linked], [3, [line.who]]);
 });
 run("signed in to LINE without a kept time: one trip, then the settings connect", async at => {
  const { page, line, linked } = at;
  for (const change of [(key: string) => localStorage.removeItem(key), (key: string) => localStorage.setItem(key, String(Date.now() + 9e6)), (key: string) => localStorage.setItem(key, "x")]) {
   linked.length = 0; line.asked = 0; await open(page);
   if (await page.evaluate(key => localStorage.getItem(key), timeKey) === null) { await press(page); await atLine(page); await page.click("#allow"); await ready(page); line.asked = 0; }
   await page.evaluate(change, timeKey);
   await press(page); await atLine(page); await page.click("#allow"); await ready(page);
   await press(page); await page.waitForURL("**/t"); assert.deepEqual([line.asked, linked], [1, [line.who]]);
  }
 });
 run("where no time can be kept the server decides, and no press is sent to LINE for nothing", async at => {
  const { page, line, calls, linked } = at;
  await at.context.addInitScript({ content: `{ const set = Storage.prototype.setItem; Storage.prototype.setItem = function (name, value) { if (name === "${timeKey}") throw new Error("full"); set.call(this, name, value); }; }` });
  await signedIn(at); await press(page); await page.waitForURL("**/t"); assert.deepEqual([line.asked, linked, calls], [1, [line.who], connected]);
  await at.later(); await open(page); calls.length = 0; await press(page); await refused(page); assert.deepEqual([line.asked, calls], [1, tried]);
  await press(page); await atLine(page); assert.equal(line.asked, 2);
 });
 run("a phone whose clock is ahead connects after one trip", async at => {
  const { page, line, linked } = at;
  await open(page); await press(page); await atLine(page); await page.click("#allow");
  // LINE's own file can refuse the proof by the phone's clock once; the page opened again has the sign-in.
  await page.locator("#line-submit:enabled, #line-load-retry").first().waitFor(); await open(page);
  await press(page); await page.waitForURL("**/t"); assert.deepEqual([line.asked, linked], [1, [line.who]]);
 }, 2 * hour);
 run("a wrong password or any other answer doesn't lead to LINE", async at => {
  const { page, line, calls, linked } = at;
  await signedIn(at); await press(page, "wrong"); await refused(page);
  assert.deepEqual([line.asked, calls, linked], [1, ["POST reauth"], []]);
  for (const [status, error] of [[401, "reauth_required"], [403, "csrf"], [409, "identity_conflict"], [500, "invalid_line_token"]] as const) {
   await page.route("**/api/line/bind", route => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error }) }), { times: 1 });
   await open(page); await press(page); await refused(page); assert.equal(line.asked, 1, error);
  }
  await press(page); await page.waitForURL("**/t"); assert.deepEqual([line.asked, linked], [1, [line.who]]);
 });
 run("inside LINE the page neither signs in nor out, as before", async at => {
  const { page, calls } = at;
  await page.route("**/line-liff-sdk.js", route => route.fulfill({ contentType: "text/javascript", body: `const no = name => () => { document.title += name; };
   export default { init: async () => {}, isInClient: () => true, isLoggedIn: () => true, getIDToken: () => "not.a.proof", login: no("login"), logout: no("logout") };` }));
  await open(page); for (let time = 0; time < 2; time++) { calls.length = 0; await press(page); await page.waitForTimeout(300); await refused(page); assert.deepEqual(calls, tried); }
  assert.equal(await page.title(), "");
 });
}

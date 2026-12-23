import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { webkit } from "playwright";
import { launchMountedBrowser, mountedBrowserAvailable } from "../mounted-browser";
import { inviteJoinPanel } from "./invite-join-panel";
import { randomProof } from "./login-link";
import { phoneFixture } from "./phone-return-fixture";
import { openPhoneReturn, phoneAlias, phoneCookieNames } from "./phone-return";
import { PRIVACY_VERSION, TERMS_VERSION } from "../legal-versions";
import { cookie, LINE_CSRF_COOKIE, phoneTicks } from "./login-routes";

// PLT-76-AC11: the one card, LINE, then the join finishes by itself in the same window.
// `newTab`: LINE opened as an app and answers in a new tab, while the card's tab is still there and becomes visible first.
for (const engine of ["chromium", "webkit"]) for (const newTab of [false, true])
test("PLT-75 AC7 / PLT-76 AC11 " + engine + " joins in a second cookie store with one card" + (newTab ? ", and LINE returns in a new tab" : ""), { timeout: 120000 }, async t => {
 if (engine === "chromium" ? !await mountedBrowserAvailable() : !existsSync(webkit.executablePath())) return t.skip("browser not installed");
 const browser = engine === "chromium" ? await launchMountedBrowser() : await webkit.launch({ timeout: 60000 });
 t.after(() => browser.close());
 const { token, handlers, calls } = phoneFixture(t);
 const bundle = await build({ stdin: { contents: `
  import {createRoot} from "react-dom/client";
  import {InviteAcceptV3} from "./src/components/v3/invite/invite-accept";
  createRoot(document.querySelector("main")).render(<InviteAcceptV3 shown="" locale="zh-TW" token={document.body.dataset.invite}
   lead="Example" line={{orgId:"fixture", persona:"tenant", handoff:true}} lineAgain={location.search==="?line=again"}
   lineReturn={location.pathname.split("/")[2]} lineIncomplete={location.search==="?line=incomplete"}
   joinHere={location.search ? ${JSON.stringify({ terms: TERMS_VERSION, privacy: PRIVACY_VERSION })} : undefined}/>);
 `, loader: "tsx", resolveDir: process.cwd() }, bundle: true, write: false, jsx: "automatic", platform: "browser",
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" } });
 // Same ephemeral localhost TLS setup as the PLT-59 private runner. Keep Secure cookies intact.
 const dir = mkdtempSync(join(tmpdir(), "phone-return-"));
 t.after(() => rmSync(dir, { recursive: true, force: true }));
 const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
 execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
  "-keyout", key, "-out", cert], { stdio: "ignore" });
 const ticked: boolean[] = [], joins: Record<string, string>[] = [];
 const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
  try {
   const url = new URL(req.url!, origin);
   const headers = new Headers();
   for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
   let body = "";
   for await (const chunk of req) body += chunk;
   const request = new Request(url, { method: req.method, headers, body: body || undefined });
   if (url.pathname === "/api/line/flows" || url.pathname === "/api/line/login/callback") {
    const r = await (req.method === "POST" ? handlers.flows(request) : handlers.callback(request));
    r.headers.forEach((v, k) => { if (k !== "set-cookie") res.setHeader(k, v); });
    res.setHeader("set-cookie", r.headers.getSetCookie());
    res.writeHead(r.status);
    return res.end(await r.text());
   }
   if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].text);
   res.setHeader("content-type", "text/html; charset=utf-8");
   const slot = phoneAlias.exec(url.pathname.slice("/accept/".length))?.[1];
   if (url.pathname === "/start" || (slot && openPhoneReturn(slot, cookie(request, phoneCookieNames(slot).recovery))?.token === token))
    return res.end(`<body data-invite="${token}"><main></main><script src="/app.js"></script></body>`);
   if (url.pathname === "/liff" && calls.exchanges && url.searchParams.has("join"))
    return res.end(`<div id="line-panel"></div><script type="application/json" id="line-bootstrap">${JSON.stringify({ unified: true, joinCsrfPrefix: LINE_CSRF_COOKIE + "_" })}</script><script src="/line-bootstrap.js" defer></script>`);
   if (url.pathname === "/line-bootstrap.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(readFileSync("public/line-bootstrap.js"));
   if (url.pathname === "/api/line/entry") {
    const { query, csrf } = JSON.parse(body), join = new URLSearchParams(query).get("join")!;
    ticked.push(phoneTicks(request, join) !== null);
    const config = { persona: "tenant" as const, purpose: "invite", lineJoin: true as const, verified: true, joinWithoutCredentials: true, company: "Example",
     flow: "line-" + join, csrf, ...(phoneTicks(request, join) ? { joinTicked: true as const } : {}) };
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ kind: "portal", config, panel: inviteJoinPanel(config, "zh-TW") }));
   }
   if (url.pathname === "/api/line/invites/accept") { joins.push(JSON.parse(body)); return res.writeHead(200, { "content-type": "application/json" }).end('{"next":"/t"}'); }
   if (url.pathname === "/api/line/links") return res.writeHead(200, { "content-type": "application/json" }).end("{}");
   if (url.pathname === "/t") return res.end("<main>Home</main>");
   res.writeHead(404).end();
  } catch { res.writeHead(500).end(); }
 });
 await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
 t.after(() => { server.closeAllConnections(); server.close(); });
 const address = server.address();
 assert.ok(address && typeof address !== "string");
 const origin = "https://127.0.0.1:" + address.port;
 const pages = await Promise.all([0, 1].map(async () => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, userAgent: "iPhone Mobile Safari" });
  await context.route("**/*", route => {
   const url = new URL(route.request().url());
   if (url.origin === origin) return route.continue();
   if (url.origin === "https://access.line.me" && url.pathname === "/oauth2/v2.1/authorize")
    return route.fulfill({ contentType: "text/html", body: "<main>Local provider</main>" });
   return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  return page;
 }));
 const [a, b] = pages;
 async function tap(page: typeof a, retry = false) {
  const link = page.locator('[data-testid="invite-v3-line"][href]');
  await link.waitFor();
  const url = new URL((await link.getAttribute("href"))!);
  assert.equal(url.searchParams.has("disable_auto_login"), retry);
  await link.click();
  await page.getByText("Local provider").waitFor();
  const callback = new URL("/api/line/login/callback", origin);
  callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: randomProof() }).toString();
  return callback.href;
 }
 try {
  await a.goto(origin + "/start");
  const first = await tap(a);
  // Spec-Change: 20-build/specs/B-033.md:30 — the second window shows one card with the consent boxes instead of the invitation again.
  await b.goto(first);
  const card = b.locator('[data-testid="invite-v3-join-here"]'), agree = b.getByText("同意並加入", { exact: true });
  await card.waitFor();
  assert.equal(await b.locator(".inv-v3-next").textContent(), "LINE 換了一個瀏覽器視窗，請在這裡完成加入。按「同意並加入」後，會再短暫開啟 LINE 一次。");
  assert.doesNotMatch(await card.innerText(), /已確認|其他 LINE|用 LINE 加入|已有帳號/);
  assert.ok(await b.getByText("用 Email 加入").isVisible());
  const boxes = b.getByRole("checkbox");
  const empty = async () => { await b.waitForFunction(() => [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].filter(x => !x.checked).length === 2); };
  await empty();
  // An empty box: our sentence, and no way to LINE.
  await agree.click();
  assert.equal(await b.getByRole("alert").textContent(), "請先勾選兩項，才能加入。");
  await boxes.nth(0).check();
  assert.equal(await b.getByRole("alert").count(), 1);
  assert.equal(await agree.getAttribute("href"), null);
  await boxes.nth(1).check();
  assert.equal(await b.getByRole("alert").count(), 0);
  await b.locator('[data-testid="invite-v3-line"][href]').waitFor();
  await boxes.nth(1).uncheck();
  assert.equal(await agree.getAttribute("href"), null);
  await boxes.nth(1).check();
  assert.equal(calls.exchanges, 0);
  const second = new URL(await tap(b));
  // Cancelled in LINE: the same card with empty boxes.
  const cancelled = new URL(second);
  cancelled.searchParams.delete("code"); cancelled.searchParams.set("error", "access_denied");
  await b.goto(cancelled.href);
  await card.waitFor(); await empty();
  assert.equal(calls.exchanges, 0);
  await b.waitForFunction(() => document.querySelector("[data-testid=invite-v3-line]")?.getAttribute("aria-busy") !== "true");
  await boxes.nth(0).check(); await boxes.nth(1).check();
  let last = b;
  if (newTab) {
   // An app takes over the link: the page stays where it is.
   await b.evaluate(() => window.addEventListener("click", event => { if ((event.target as Element).closest("a")) event.preventDefault(); }));
   const link = b.locator('[data-testid="invite-v3-line"][href]');
   await link.waitFor();
   const state = new URL((await link.getAttribute("href"))!).searchParams.get("state")!;
   await link.click();
   const settled = b.waitForResponse(r => r.url().endsWith("/api/line/flows") && r.request().postDataJSON().handoff === "authorize");
   await b.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
   await settled; await empty();
   // The card sends its requests one after another, so once the next link is ready the old one has nothing left to say.
   await boxes.nth(0).check(); await boxes.nth(1).check();
   await link.waitFor();
   assert.equal(calls.mints, 4);
   last = await b.context().newPage();
   last.setDefaultTimeout(6000);
   await last.goto(origin + "/api/line/login/callback?" + new URLSearchParams({ state, code: randomProof() }));
  } else {
   const third = await tap(b, true);
   assert.ok(third !== first && calls.mints === 3);
   await b.goto(third);
  }
  await last.getByText("Home").waitFor();
  assert.deepEqual(ticked, [true]);
  assert.equal(joins.length, 1);
  assert.deepEqual(Object.keys(joins[0]).sort(), ["csrf", "flow", "ticked"]);
  // Spec-Change: 20-build/specs/B-033.md:25 — one attempt at a time: the earlier one closes when the invitation continues in another window.
  await a.goto(first);
  await a.locator('[data-testid="invite-v3-line"][href]').waitFor();
  assert.equal(await a.locator("#line-confirm").count(), 0);
  assert.equal(calls.exchanges, 1);
 } catch (error) {
  // Never the addresses: name the failed step only.
  const at = /phone-return-browser\.test\.ts:(\d+)/.exec((error as Error).stack ?? "")?.[1];
  assert.fail("Cross-browser join failed at line " + at + " after " + calls.mints + " mints and " + calls.exchanges + " exchanges");
 }
});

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
import { cookie } from "./login-routes";

for (const engine of ["chromium", "webkit"]) test("PLT-75 AC7 " + engine + " joins in a second cookie store", { timeout: 120000 }, async t => {
 if (engine === "chromium" ? !await mountedBrowserAvailable() : !existsSync(webkit.executablePath())) return t.skip("browser not installed");
 const browser = engine === "chromium" ? await launchMountedBrowser() : await webkit.launch({ timeout: 60000 });
 t.after(() => browser.close());
 const { token, handlers, calls } = phoneFixture(t);
 const bundle = await build({ stdin: { contents: `
  import {createRoot} from "react-dom/client";
  import {InviteAcceptV3} from "./src/components/v3/invite/invite-accept";
  createRoot(document.querySelector("main")).render(<InviteAcceptV3 locale="zh-TW" token={document.body.dataset.invite}
   lead="Example" line={{orgId:"fixture", persona:"tenant", handoff:true}} lineAgain={location.search==="?line=again"}/>);
 `, loader: "tsx", resolveDir: process.cwd() }, bundle: true, write: false, jsx: "automatic", platform: "browser",
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" } });
 // Same ephemeral localhost TLS setup as the PLT-59 private runner. Keep Secure cookies intact.
 const dir = mkdtempSync(join(tmpdir(), "phone-return-"));
 t.after(() => rmSync(dir, { recursive: true, force: true }));
 const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
 execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
  "-keyout", key, "-out", cert], { stdio: "ignore" });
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
    return res.end(inviteJoinPanel({ lineJoin: true, verified: true, joinWithoutCredentials: true }, "zh-TW"));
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
 async function tap(page: typeof a) {
  const link = page.locator('[data-testid="invite-v3-line"][href]');
  await link.waitFor();
  const url = new URL((await link.getAttribute("href"))!);
  assert.equal(url.searchParams.has("disable_auto_login"), false);
  await link.click();
  await page.getByText("Local provider").waitFor();
  const callback = new URL("/api/line/login/callback", origin);
  callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: randomProof() }).toString();
  return callback.href;
 }
 try {
  await a.goto(origin + "/start");
  const first = await tap(a);
  await b.goto(first);
  assert.equal(await b.getByRole("status").textContent(), "LINE 打開了另一個瀏覽器視窗。請在這裡再按一次「用 LINE 加入」，就會繼續。");
  assert.ok(await b.getByText("用 Email 加入").isVisible());
  assert.equal(calls.exchanges, 0);
  const second = await tap(b);
  assert.ok(second !== first && calls.mints === 2);
  await b.goto(second);
  await b.locator("#line-confirm").waitFor();
  // Spec-Change: 20-build/specs/B-033.md:25 — one attempt at a time: the earlier one closes when the invitation continues in another window.
  await a.goto(first);
  await a.locator('[data-testid="invite-v3-line"][href]').waitFor();
  assert.equal(await a.locator("#line-confirm").count(), 0);
  assert.equal(calls.exchanges, 1);
 } catch { assert.fail("Cross-browser join failed after " + calls.mints + " mints and " + calls.exchanges + " exchanges"); }
});

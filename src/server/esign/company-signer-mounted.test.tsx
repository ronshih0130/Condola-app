import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { brandRoot } from "../../lib/brand-root";
import { appReact, launchMountedBrowser } from "../mounted-browser";

// MGT-158-AC6 mounted: the real signer component as the staff page renders it (party "m"), in the real staff shell with the
// real 3.0 styles, at phone and desktop width. Only the server actions, the PDF response, the drawing of its pages
// (contract-pages-mounted.test.tsx has the real one) and the Next router are stubs;
// the stub "server" moves the persisted state, and router.refresh re-reads it, as in the app.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SignerV3 } from "./src/components/esign-signer-v3";
  import { ManagerShellV3 } from "./src/components/v3/shell/manager-shell";
  import { areasFor, tabsFor } from "./src/server/nav-v3";
  window.calls = [];
  let view = { caseId: "case", versionId: "version", leaseId: "lease", company: "安居物業", timezone: "Asia/Taipei", place: "信義路 2 樓",
    maskedEmail: "c***@example.com", versionStatus: "sent", digest: "digest", status: "pending_consent", identityMethods: ["email"],
    signBy: "2026-12-01T16:00:00.000Z", halted: null, expired: false, pages: window.onePage ? 1 : 2, secondsUntilResend: 0, resendsLeftToday: 5, documentCheckPending: false,
    challenge: null, identityFailed: false, identityAvailable: { email: true, line: false }, tenantName: null };
  const next = { consent: "pending_identity", confirm: "pending_review", review: "pending_signature" };
  const ok = { ok: true, leaseId: "lease" };
  const actions = {
    step: async form => { const step = form.get("step"); window.calls.push(step); view = { ...view, status: next[step] }; return ok; },
    email: async () => { window.calls.push("email"); const now = Date.now();
      view = { ...view, challenge: { issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString() } }; return { ...ok, emailOutcome: "sent" }; },
    sign: async input => { window.calls.push("sign:" + input.strokes.length); if (window.refuse) { window.refuse = false; return { ok: false, error: "errors.forbidden" }; } return { ...ok, completion: "done" }; },
  };
  const root = createRoot(document.getElementById("root"));
  const session = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", environment: "live" };
  window.refresh = () => { window.refreshes = (window.refreshes ?? 0) + 1; root.render(<ManagerShellV3 areas={areasFor(session)} tabs={tabsFor(session)} locale="zh-TW" name="陳志明" role="manager" firm="安居物業"
    sandbox={false} showReset={false} hasLiveCompany canSwitchCompany={false} todayTitle="今天" buildSha="test" trialBanner={null}>
    <SignerV3 key="version" view={view} party="m" actions={actions} /></ManagerShellV3>); };
  window.refresh();
`;

test("the company signer completes the four steps at 390 px and on a desktop", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/(link|navigation)$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onResolve({ filter: /^\.\.\/\.\.\/chrome$/ }, () => ({ path: "chrome", namespace: "stub" }));
      b.onResolve({ filter: /esign\/actions(-v3)?$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next\/navigation$/, namespace: "stub" }, () => ({ loader: "js",
        contents: 'export const usePathname = () => "/m/leases/lease/esign"; const router = { refresh() { window.refresh(); }, push() {}, replace() {} }; export const useRouter = () => router;' }));
      b.onLoad({ filter: /^next\/link$/, namespace: "stub" }, () => ({ loader: "jsx", resolveDir: process.cwd(),
        contents: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link({ href, prefetch, children, ...rest }) { return <a href={href} {...rest}>{children}</a>; }" }));
      b.onLoad({ filter: /^chrome$/, namespace: "stub" }, () => ({ loader: "js", contents: "export const LocaleLinks = () => null, SignOutButton = () => null, ResetButton = () => null;" }));
      b.onResolve({ filter: /lib\/contract-pages$/ }, () => ({ path: "drawing", namespace: "stub" }));
      // A drawn page is 440 px high here, so that one page fits the box and two do not. window.held keeps it waiting.
      b.onLoad({ filter: /^drawing$/, namespace: "stub" }, () => ({ loader: "js", contents: `
        export const release = canvas => canvas.remove(), browserCannotDraw = async () => false;
        export const startWait = () => ({ signal: new AbortController().signal, begin() {}, alive() {}, rest() {}, end() {} });
        export const fetchFile = async address => { const answer = await fetch(address); if (!answer.ok) throw new Error("Not the file"); return new Uint8Array(await answer.arrayBuffer()); };
        export const openPageDrawer = async () => ({ close() {}, async draw(file, width) {
          if (new TextDecoder().decode(file.slice(0, 5)) !== "%PDF-") throw new Error("Not a PDF");
          await window.held; window.pages = (window.pages ?? 0) + 1;
          return Object.assign(document.createElement("canvas"), { width, height: 440 }); } });` }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: "export const actionEsignStep = () => { throw new Error('real action used'); };", loader: "js" }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /SELECT |FOR UPDATE/, "no server code in the browser bundle");
  const doc = await PDFDocument.create(); doc.addPage(); const pdf = Buffer.from(await doc.save());
  // globals.css imports Tailwind, which a plain <style> cannot: its reset goes in by hand, or every paragraph has margins the app does not have.
  const css = `@layer base {${readFileSync("node_modules/tailwindcss/preflight.css", "utf8")}}\n` + ["src/app/globals.css", ...brandRoot({ v2: true, v3: true }).stylesheets.map(href => `public${href}`), "public/brand/v3/signer.css"]
    .map(file => readFileSync(file, "utf8")).join("\n");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (viewport: { width: number; height: number }, onePage: boolean) => {
    const page = await browser.newPage({ viewport }), errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => { const url = new URL(route.request().url());
      return url.pathname === "/api/esign/case/version" ? route.fulfill({ contentType: "application/pdf", body: pdf })
        : url.pathname === "/m/leases/lease/esign" ? route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><meta name="viewport" content="width=device-width"><style>${css}</style><body><div id="root"></div></body></html>` })
        : route.abort(); });
    await page.addInitScript(one => { (window as unknown as { onePage: boolean }).onePage = one; }, onePage);
    await page.goto("http://127.0.0.1/m/leases/lease/esign");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return { page, errors };
  };
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 900 }]] as const) await t.test(name, async () => {
    const { page, errors } = await open(viewport, false);
    /** One solid button of a usable size, the step number, nothing wider than the screen. */
    const frame = async (step: number, heading: string, button: string) => {
      await page.getByRole("heading", { level: 1, name: heading }).waitFor();
      assert.equal(await page.locator(".signer-v3-step").textContent(), `步驟 ${step}／4`);
      const solid = page.locator(".btn.pri"); assert.equal(await solid.count(), 1); assert.equal(await solid.textContent(), button);
      const box = await solid.boundingBox(); assert.ok(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= viewport.width, `${name} step ${step}: button in view`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name} step ${step}: no sideways scroll`);
      const shots = process.env.COMPANY_SIGNER_SHOTS; if (shots) await page.screenshot({ path: `${shots}/${name}-${step}.png`, fullPage: true });
      return solid;
    };
    await (await frame(1, "安居物業邀請你簽署租約", "同意並開始簽署")).click();
    const confirm = await frame(2, "身分驗證", "確認");
    await page.getByLabel("驗證碼").fill("123456"); await confirm.click();
    const read = await frame(3, "閱讀租約內容", "已閱讀，下一步");
    assert.equal(await read.isDisabled(), true, "not before the last page");
    const region = page.locator('[aria-label="閱讀租約內容"]');
    await region.locator("canvas").last().waitFor();
    await page.waitForFunction(() => { const el = document.querySelector('[aria-label="閱讀租約內容"]')!; el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll"));
      return !document.querySelector<HTMLButtonElement>(".btn.pri")!.disabled; }, undefined, { polling: 100 });
    assert.ok(await page.evaluate(() => (window as unknown as { pages: number }).pages > 0), "the lease file was fetched");
    await read.click();
    const sign = await frame(4, "手寫簽名", "完成簽署");
    assert.equal(await sign.isDisabled(), true, "not before a signature");
    const canvas = (await page.locator("canvas").boundingBox())!;
    await page.mouse.move(canvas.x + 20, canvas.y + 20); await page.mouse.down();
    await page.mouse.move(canvas.x + 120, canvas.y + 60, { steps: 5 }); await page.mouse.move(canvas.x + 200, canvas.y + 30, { steps: 5 }); await page.mouse.up();
    // Refused (signed or voided in another tab): the state is read again. Still this step: the message, and the drawing stays.
    const refreshes = () => page.evaluate(() => (window as unknown as { refreshes: number }).refreshes);
    const before = await refreshes();
    await page.evaluate(() => { (window as unknown as { refuse: boolean }).refuse = true; });
    await sign.click();
    await page.getByRole("alert").filter({ hasText: "沒有存成功，請再試一次。" }).waitFor();
    assert.equal(await refreshes(), before + 1, "a refused signature reads the state again");
    await sign.click();
    await page.getByRole("heading", { level: 1, name: "你已完成簽署。" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "回首頁" }).getAttribute("href"), "/m");
    assert.equal(await page.getByText("我的租約").count(), 0, "no pointer to a tenant page");
    assert.deepEqual(await page.evaluate(() => (window as unknown as { calls: string[] }).calls), ["consent", "email", "confirm", "review", "sign:1", "sign:1"]);
    assert.deepEqual(errors, []);
    await page.close();
  });
  /** Up to step 3, with one page. Nobody here sends a scroll event by hand. */
  const toRead = async (viewport: { width: number; height: number }) => {
    const { page, errors } = await open(viewport, true);
    await page.getByRole("button", { name: "同意並開始簽署" }).click();
    return { page, errors, region: page.locator('[aria-label="閱讀租約內容"]'), next: page.getByRole("button", { name: "已閱讀，下一步" }),
      confirm: async () => { await page.getByLabel("驗證碼").fill("123456"); await page.getByRole("button", { name: "確認" }).click(); } };
  };
  const loaded = (page: Awaited<ReturnType<typeof open>>["page"]) => page.locator('[aria-label="閱讀租約內容"] canvas').waitFor();
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 900 }]] as const) await t.test(`a contract of one page that fits, ${name}`, async () => {
    const { page, errors, region, next, confirm } = await toRead(viewport);
    await confirm(); await loaded(page);
    assert.equal(await region.evaluate(el => el.scrollHeight > el.clientHeight), false, "the page fits: nothing to scroll");
    await next.click({ timeout: 5000 });
    await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor();
    assert.deepEqual(errors, []); await page.close();
  });
  await t.test("a page that is still being drawn is not read, though its place has been scrolled to the end", async () => {
    const { page, errors, region, next, confirm } = await toRead({ width: 390, height: 844 });
    await page.evaluate(() => { const w = window as unknown as { held: Promise<void>; show: () => void }; w.held = new Promise(resolve => { w.show = resolve; }); });
    await confirm(); await region.getByRole("img", { name: "第 1 頁" }).waitFor(); await page.waitForTimeout(300);
    await region.evaluate(el => { el.scrollTop = el.scrollHeight; }); await page.waitForTimeout(100);
    assert.equal(await next.isDisabled(), true, "not before the page is there");
    await page.evaluate(() => (window as unknown as { show: () => void }).show());
    await next.click({ timeout: 5000 });
    await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor();
    assert.deepEqual(errors, []); await page.close();
  });
  await t.test("a contract of one page that does not fit is still read to its end first", async () => {
    const { page, errors, region, next, confirm } = await toRead({ width: 390, height: 844 });
    await page.addStyleTag({ content: '[aria-label="閱讀租約內容"] p { padding-block: 60px; }' });
    await confirm(); await loaded(page); await page.waitForTimeout(300);
    assert.equal(await region.evaluate(el => el.scrollHeight - el.clientHeight > 4), true, "there is something to scroll");
    assert.equal(await next.isDisabled(), true, "not before the end");
    await region.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await next.click({ timeout: 5000 });
    await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor();
    assert.deepEqual(errors, []); await page.close();
  });
  await t.test("a page that failed to load is not read, and loading it again helps", async () => {
    const { page, errors, next, confirm } = await toRead({ width: 390, height: 844 });
    const file = "**/api/esign/case/version*";
    await page.route(file, route => route.fulfill({ status: 500, body: "" }));
    await confirm();
    await page.getByRole("alert").waitFor(); await page.waitForTimeout(300);
    assert.equal(await next.isDisabled(), true, "nothing was shown, so nothing was read");
    await page.unroute(file);
    await page.getByRole("button", { name: "再試一次" }).click();
    await next.click({ timeout: 5000 });
    await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor();
    assert.deepEqual(errors, []); await page.close();
  });
});

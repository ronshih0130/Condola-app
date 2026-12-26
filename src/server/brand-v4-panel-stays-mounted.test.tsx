import assert from "node:assert/strict";
import { build } from "esbuild";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

// A browser closes a <dialog> without asking when Esc or Android's Back comes a second time. While something is being
// sent, or has to be sent again, the panel must be there: its answer and its 再試一次 stand nowhere else.
const source = `
  import React, { useState } from "react"; import { createRoot } from "react-dom/client";
  import { SendSheet } from "./src/components/v4/send-sheet"; import { VendorPhoneTimeV4 } from "./src/components/v4/vendor-time";
  function Sheet() { const [busy, setBusy] = useState(false); window.busy = setBusy; return <SendSheet label="送出" title="確認送出" close="關閉" busy={busy}><p>內容</p></SendSheet>; }
  createRoot(document.getElementById("root")).render(<><Sheet /><VendorPhoneTimeV4 token="a-made-up-token" phone={null} nowIso="2030-12-22T04:00:00.000Z" locale="zh-TW"
    visit={{ reopenId: null, timezone: "Asia/Taipei", slots: [], start: "2030-12-26T02:00:00.000Z", phoneAgreed: false, blocker: null, autoAgreementSupported: false }} /></>);
`;

test("a panel that may not close comes back after a second Esc; one that may close still does", { timeout: 180_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No local Chromium or Chrome");
  const js = (await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' }, alias: { "@": `${process.cwd()}/src` },
    // Next's own link needs the app around it.
    plugins: [appReact, { name: "link", setup(b) { b.onResolve({ filter: /components\/link$|^next\/link$|^\.\.\/(\.\.\/)?link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "jsx", resolveDir: process.cwd(), contents: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default ({ prefetch, ...rest }) => <a {...rest} />;" })); } }] })).outputFiles[0].text;
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), sent: string[] = [], broken: string[] = [];
  page.on("pageerror", error => broken.push(error.message));
  await page.route("**/*", route => { if (route.request().url().includes("/api/")) { sent.push((route.request().postDataJSON() as { requestId: string }).requestId); return route.fulfill({ status: 503, contentType: "application/json", body: "{}" }); }
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' }); });
  await page.goto("http://127.0.0.1/v/x/time"); await page.addScriptTag({ content: js });
  assert.deepEqual(broken, [], "the page draws");
  const twice = async () => { for (let n = 0; n < 3; n++) { await page.keyboard.press("Escape"); await page.waitForTimeout(60); } };
  const open = () => page.locator("dialog[open]").count();

  await page.getByTestId("b4-send-open").click(); await page.evaluate(() => (window as unknown as { busy: (on: boolean) => void }).busy(true));
  const x = page.getByRole("button", { name: "關閉", exact: true }), drawn = async (busy: boolean) => { while (await x.isDisabled() !== busy) await page.waitForTimeout(20); };
  await drawn(true); await twice(); assert.equal(await open(), 1, "while it is being sent");
  await page.evaluate(() => (window as unknown as { busy: (on: boolean) => void }).busy(false)); await drawn(false); await twice(); assert.equal(await open(), 0, "afterwards it closes");

  const phone = page.getByTestId("b095-phone-dialog"), opener = page.getByRole("button", { name: "記下電話約好的時間" });
  await opener.click(); await twice(); assert.equal(await phone.count(), 0); assert.equal(await opener.isEnabled(), true, "closed by Esc: it can be opened again");
  await opener.click(); await phone.getByRole("checkbox").check(); await phone.getByRole("button", { name: "記下這個時間" }).click();
  const retry = phone.getByRole("button", { name: "再試一次" }); await retry.waitFor(); await twice();
  assert.equal(await retry.isVisible(), true, "no answer yet: the form with 再試一次 stays");
  await retry.click(); await page.waitForTimeout(200); assert.equal(sent.length, 2); assert.equal(sent[0], sent[1], "the same request again, not a second one");
});

// After 產生新版本 the page is read again, as Next does it: a transition whose new state is a promise. Until then the form still counts as busy, but its panel has closed itself.
const correcting = `
  import React, { startTransition, Suspense, use, useState } from "react"; import { createRoot } from "react-dom/client"; import { StaffReportCorrectV4 } from "./src/components/v4/staff-report-correct";
  function App() { const [state, set] = useState(0); if (typeof state === "object") use(state);
    window.refreshed = () => startTransition(() => set(new Promise(done => { window.read = () => done(1); })));
    return <StaffReportCorrectV4 statementId="00000000-0000-4000-8000-000000000009" next={3} locale="zh-TW" />; }
  createRoot(document.getElementById("root")).render(<Suspense fallback={null}><App /></Suspense>);
`;

test("產生新版本: the panel stays while the version is being saved, and stays closed once it is saved, however long the page takes to be read again", { timeout: 180_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No local Chromium or Chrome");
  const js = (await build({ stdin: { contents: correcting, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "server", setup(b) { b.onResolve({ filter: /owner-net-ledger-actions$|^next\/navigation$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "js", contents: args.path === "next/navigation" ? "const router = { refresh() { window.refreshed(); } }; export const useRouter = () => router;"
        : 'export const recordStatementVersionAction = () => new Promise(done => { window.saved = () => done({ state: "recorded" }); }); export const recordReportDeliveryAction = async () => ({ state: "recorded" });' })); } }] })).outputFiles[0].text;
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), open = () => page.locator("dialog[open]").count();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' }));
  await page.goto("http://127.0.0.1/m/statements/one"); await page.addScriptTag({ content: js });
  await page.getByTestId("report-correct-open").click(); await page.getByRole("textbox").fill("電費記錯對象"); await page.getByTestId("report-correct-form").locator("[type=submit]").click();
  await page.waitForFunction("window.saved"); for (let n = 0; n < 3; n++) { await page.keyboard.press("Escape"); await page.waitForTimeout(60); }
  assert.equal(await open(), 1, "while it is being saved");
  await page.evaluate("window.saved()"); await page.waitForFunction("window.read"); await page.waitForTimeout(300); assert.equal(await open(), 0, "saved: closed while the page is read again");
  await page.evaluate("window.read()"); await page.waitForTimeout(300); assert.equal(await open(), 0, "and afterwards");
  await page.getByTestId("report-correct-open").click(); assert.equal(await open(), 1); await page.locator("dialog .b4-x").click(); assert.equal(await open(), 0, "by hand it opens and closes");
});

import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

test("MGT-143 quick host routes each action (A3 adds 拍照建立報修) and never back onto the open form", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client';
      import {QuickActionsHost} from './src/components/v3/m/quick-actions/host';
      window.pushed=[];window.path='/m/tenants/租客';
      const root=createRoot(document.getElementById('root'));
      window.rerender=()=>root.render(<QuickActionsHost locale="zh-TW" available={['photo-repair','record-money','expense']}/>);window.rerender();`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    plugins: [appReact, { name: "router", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "nav", namespace: "stub" }));
      b.onLoad({ filter: /^nav$/, namespace: "stub" }, () => ({ contents: "export const usePathname=()=>window.path;export const useRouter=()=>({push:href=>window.pushed.push(href)});" }));
    } }],
  });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.fulfill({ contentType: "text/css", body: "" }));
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  for (const label of ["記一筆支出", "記錄收到的錢", "拍照建立報修"]) {
    await page.getByRole("button", { name: "快速動作" }).click();
    await page.getByRole("button", { name: new RegExp(label) }).click();
  }
  assert.deepEqual(await page.evaluate(() => (window as unknown as { pushed: string[] }).pushed), [
    "/m/expenses/new", "/m/payments/record?from=" + encodeURIComponent("/m/tenants/租客"),
    // Spec-Change: B-074 A3 / MGT-143-AC3 — 拍照建立報修 now opens its page with the origin as ?from=.
    "/m/tickets/new/photo?from=" + encodeURIComponent("/m/tenants/租客"),
  ]);
  assert.equal(await page.locator('link[href="/brand/v3/quick-actions.css"]').count(), 1);
  // Gemini MINOR 4: on the form itself 「記錄收到的錢」 opens nothing (no ?from= pointing back at the form).
  await page.evaluate(() => { const h = window as unknown as { path: string; rerender: () => void }; h.path = "/m/payments/record"; h.rerender(); });
  await page.getByRole("button", { name: "快速動作" }).click();
  await page.getByRole("button", { name: /記錄收到的錢/ }).click();
  assert.equal(await page.evaluate(() => (window as unknown as { pushed: string[] }).pushed.length), 3);
  // A3: on the photo form itself 「拍照建立報修」 opens nothing either.
  await page.evaluate(() => { const h = window as unknown as { path: string; rerender: () => void }; h.path = "/m/tickets/new/photo"; h.rerender(); });
  await page.getByRole("button", { name: "快速動作" }).click();
  await page.getByRole("button", { name: /拍照建立報修/ }).click();
  assert.equal(await page.evaluate(() => (window as unknown as { pushed: string[] }).pushed.length), 3);
});

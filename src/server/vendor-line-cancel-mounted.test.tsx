import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

type Harness = { asked: unknown[]; answer: (result: "saved" | "stale" | "failed") => void };

// VEN-33-AC7, picture 11: a real browser proves that opening and leaving the question cancels nothing, and that one press cancels once.
test("VEN-33-AC7 mounted: 「取消 LINE 連結」 asks first, by mouse and keyboard, and cancels once", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("no Chromium or Google Chrome on this machine"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CancelVendorLine } from "./src/components/v3/m/vendors/cancel-line";
      window.asked = [];
      const action = input => new Promise(resolve => { window.asked.push(input); window.answer = resolve; });
      createRoot(document.getElementById("root")).render(<CancelVendorLine locale="zh-TW" contactId="contact" linkId="link" name="大明水電" action={action} />);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"' },
    // The server action has its own tests in vendor-line-connect.integration.test.ts.
    plugins: [appReact, { name: "action-stub", setup(b) {
      b.onResolve({ filter: /vendor-cancel-action$/ }, () => ({ path: "action", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "js", contents: "export const actionCancelVendorLine = () => { throw new Error('not stubbed'); };" }));
    } }],
  });
  const css = ["src/app/tokens.css", "public/brand/v3/data-tokens.css", "public/brand/v3/theme.css", "public/brand/v3/invite-card.css"]
    .map(file => readFileSync(file, "utf8")).join("\n").replace(/@import[^;]+;/g, "");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    let loads = 0;
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
      if (path === "/m/vendors/contact") {
        loads++;
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><head><style>${css}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>` });
      }
      return route.fulfill({ status: 204, body: "" });
    });
    await page.goto("http://127.0.0.1/m/vendors/contact");
    const asked = () => page.evaluate(() => (window as unknown as Harness).asked);
    const answer = (result: "saved" | "stale" | "failed") => page.evaluate(value => (window as unknown as Harness).answer(value), result);
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.getAttribute("role"));
    const open = page.getByTestId("vendor-line-cancel"), dialog = page.getByRole("dialog", { name: "取消大明水電的 LINE 連結？" });
    const confirm = dialog.getByRole("button", { name: "取消 LINE 連結", exact: true }), back = dialog.getByRole("button", { name: "返回", exact: true });

    await open.click();
    await dialog.waitFor();
    const box = await dialog.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, "fits the screen");
    await back.click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(), "vendor-line-cancel", "focus returns to the button");
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(), "vendor-line-cancel");
    assert.deepEqual(await asked(), [], "nothing is cancelled by opening the question and leaving it");

    // Pressed twice at once; while it runs, nothing else can be pressed and Escape doesn't hide it.
    await open.click();
    await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await page.locator('[data-testid="vendor-line-cancel-dialog"][aria-busy="true"]').waitFor();
    assert.deepEqual([await confirm.isDisabled(), await back.isDisabled()], [true, true]);
    await page.keyboard.press("Escape");
    assert.equal(await dialog.isVisible(), true);
    assert.deepEqual(await asked(), [{ contactId: "contact", linkId: "link" }]);

    // It can't be done: the question stays, says so, and can be answered again.
    await answer("failed");
    const alert = dialog.getByRole("alert");
    await alert.waitFor();
    assert.equal(await alert.innerText(), "沒有存成功，請再試一次。");
    assert.equal(await focused(), "alert");
    await confirm.click();
    await answer("stale");
    await alert.getByText("狀態已變更，請重新整理。").waitFor();
    assert.equal(loads, 1);

    // Done: the page is read again from the server.
    await confirm.click();
    await Promise.all([page.waitForEvent("load"), answer("saved")]);
    assert.equal(loads, 2);
    await page.close();
  }
});

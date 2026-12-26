import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

type Harness = { saves: Record<string, string>[]; finish: () => void };

test("MGT-203-AC3 mounted: 月結 asks once, by mouse and keyboard, and saves once", async t => {
  if (!await mountedBrowserAvailable()) { t.skip("no Chromium or Google Chrome on this machine"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { MonthCloseChecklist } from "./src/components/v3/m/month-close";
      window.saves = [];
      const action = form => new Promise(resolve => { window.saves.push(Object.fromEntries(form)); window.finish = resolve; });
      const checks = { bank: 0, statements: 0, changed: 0, expenses: 0, reports: 0, totals: [], closedAt: null, reportProblems: window.unread };
      createRoot(document.getElementById("root")).render(<MonthCloseChecklist month="2025-01" today="2026-12" locale="zh-TW" checks={checks} action={action} />);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "close-stubs", setup(b) {
      b.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onResolve({ filter: /b3-month-close$/ }, () => ({ path: "rules", namespace: "stub" }));
      b.onResolve({ filter: /server\/money-page$/ }, () => ({ path: "money", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "js", resolveDir: process.cwd(), contents:
        args.path === "link" ? "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default p => React.createElement('a', p);"
        : args.path === "money" ? "export const adjacentMoneyMonth = m => m; export const moneyHref = () => '/m/payments';"
        // Spec-Change: MGT-157-AC9, the page also asks the module for the unexplained difference; there is none here.
        // The server module's own rule is proved in b3-month-close.test.ts; here every check is clear.
        : "export const reconciles = () => true; export const unexplained = () => 0n; export const closeStatus = () => ({ passed: { bank: true, statements: true, expenses: true, reports: true, totals: true }, pending: 0, enabled: true });" }));
    } }],
  });
  const css = ["src/app/tokens.css", "public/brand/v3/data-tokens.css", "public/brand/v3/theme.css", "public/brand/v3/month-close.css", "public/brand/v3/esign.css"]
    .map(file => readFileSync(file, "utf8")).join("\n").replace(/@import[^;]+;/g, "");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const page = await browser.newPage({ offline: true, viewport: { width, height } });
    await page.setContent(`<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const saves = () => page.evaluate(() => (window as unknown as Harness).saves);
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    const open = page.getByRole("button", { name: "完成 2025 年 1 月月結", exact: true });
    const dialog = page.getByRole("dialog", { name: "完成 2025 年 1 月月結？" });
    const confirm = dialog.getByRole("button", { name: "完成月結", exact: true });

    // Enter in the note is the browser's shortcut for a form's submit button. It must not skip the question.
    await page.getByLabel("備註").fill("已核對");
    await page.getByLabel("備註").press("Enter");
    assert.deepEqual(await saves(), []);
    assert.equal(await dialog.count(), 0);

    await open.click();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /月結後無法重新開啟。/);
    const box = await dialog.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, "fits the screen");
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(), "完成 2025 年 1 月月結", "focus returns to the button");

    // Keyboard only: Enter opens, the first focus is 取消, Escape leaves.
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    assert.equal(await focused(), "取消");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(), "完成 2025 年 1 月月結");
    assert.deepEqual(await saves(), [], "nothing is saved without 完成月結");

    await open.click();
    await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await page.waitForFunction(() => (window as unknown as Harness).saves.length > 0);
    await page.locator('[data-testid="close-month-confirm"][aria-busy="true"]').waitFor();
    assert.equal(await confirm.isDisabled(), true);
    await page.keyboard.press("Escape");
    assert.equal(await dialog.isVisible(), true, "the dialog stays while the save is running");
    assert.deepEqual(await saves(), [{ month: "2025-01", note: "已核對" }], "one save with the month and the note");

    // A refused save returns to the same page: the dialog leaves, and the next attempt works.
    await page.evaluate(() => (window as unknown as Harness).finish());
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(), "完成 2025 年 1 月月結");
    await open.click();
    await confirm.click();
    await page.waitForFunction(() => (window as unknown as Harness).saves.length === 2);
    await page.close();
  }

  // MGT-182 (Design, 2026-12-23): a report nobody could read is confirmed first, by hand. The box is never ticked in advance.
  const page = await browser.newPage({ offline: true, viewport: { width: 390, height: 844 } });
  await page.setContent(`<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
  await page.evaluate(() => { (window as unknown as { unread: unknown }).unread = [{ kind: "unreadable", by: "nobody", ownerId: "o1", owner: "林屋主", month: "2024-12", statementId: "s1", missing: "2025-01" }]; });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const box = page.getByRole("checkbox", { name: "我知道林屋主的報表尚未確認，仍要月結。" }), button = page.getByRole("button", { name: "完成 2025 年 1 月月結", exact: true });
  assert.equal(await box.isChecked(), false);
  const [above, below] = [await box.boundingBox(), await button.boundingBox()];
  assert.ok(above && below && above.y + above.height <= below.y, "the box stands above the button");
  await button.click();
  assert.equal(await page.getByRole("alert").innerText(), "請先勾選，再月結。");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await box.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("Space");
  // The second one, about the report that can't be made, is asked for by itself.
  await button.click();
  const second = page.getByRole("checkbox", { name: "我知道林屋主的 2025 年 1 月報表尚未製作，仍要月結。" });
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await second.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("Space");
  await button.click();
  await page.getByRole("button", { name: "完成月結", exact: true }).click();
  await page.waitForFunction(() => (window as unknown as Harness).saves.length === 1);
  assert.deepEqual(await page.evaluate(() => (window as unknown as Harness).saves), [{ month: "2025-01", unreadReports: "o1:2024-12", missingReports: "o1:2024-12:2025-01", note: "" }]);
  assert.equal(await page.getByRole("alert").count(), 0);
});

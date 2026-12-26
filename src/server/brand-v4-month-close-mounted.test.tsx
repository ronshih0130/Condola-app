import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

type Harness = { saves: Record<string, string>[]; finish: () => void; ticks: unknown[] };

test("MGT-203-AC3 in 4.0, mounted: 月結 asks once in a panel, by mouse and keyboard, and saves once", async t => {
  if (!await mountedBrowserAvailable()) { t.skip("no Chromium or Google Chrome on this machine"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { MonthCloseEnd } from "./src/components/v4/month-close-end";
      window.saves = [];
      const words = { submit: "完成 11 月月結", tickFirst: "請先勾選，再月結。", title: "完成 2026 年 11 月月結？", once: "月結後無法重新開啟。", text: "金額都會固定。", note: "備註", optional: "（選填）", confirm: "完成 11 月月結", cancel: "取消", close: "關閉" };
      const action = form => new Promise(resolve => { window.saves.push(Object.fromEntries(form)); window.finish = resolve; });
      createRoot(document.getElementById("root")).render(<div className="b4"><form className="b4-close-end" action={action}><input type="hidden" name="month" value="2026-11" /><MonthCloseEnd ticks={window.ticks ?? []} enabled words={words} /></form></div>);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"' },
  });
  const css = ["public/brand/v4/tokens.css", "public/brand/v4/components.css", "public/brand/v4/shell.css"].map(file => readFileSync(file, "utf8")).join("\n");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const start = async (width: number, height: number, ticks: unknown[] = []) => {
    const page = await browser.newPage({ offline: true, viewport: { width, height } });
    await page.setContent(`<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3 data-brand-v4><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.evaluate(value => { (window as unknown as Harness).ticks = value; }, ticks);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return { page, open: page.getByTestId("close-month-submit"), dialog: page.getByRole("dialog", { name: "完成 2026 年 11 月月結？" }), confirm: page.getByTestId("close-month-confirm"),
      saves: () => page.evaluate(() => (window as unknown as Harness).saves), focused: () => page.evaluate(() => document.activeElement?.getAttribute("data-testid")) };
  };
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const { page, open, dialog, confirm, saves, focused } = await start(width, height);
    await open.click();
    await dialog.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H2", "the panel starts at its heading");
    const box = await dialog.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, "fits the screen");
    // The note stands in the panel, so the browser would send the form on Enter.
    await dialog.getByLabel("備註").fill("已核對");
    await page.keyboard.press("Enter");
    assert.deepEqual(await saves(), [], "Enter in the note sends nothing");
    assert.equal(await dialog.isVisible(), true);
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(), "close-month-submit", "focus returns to the button");
    // Nothing can be sent while the panel is closed.
    await page.locator('[data-testid="close-month-confirm"]:disabled').waitFor({ state: "attached" });

    await page.keyboard.press("Enter");
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await saves(), []);

    await open.click();
    await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await page.locator('[data-testid="close-month-confirm"][aria-busy="true"]').waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await dialog.isVisible(), true, "the panel stays while the save is running");
    await page.keyboard.press("Escape");
    await dialog.evaluate((node: HTMLDialogElement) => node.close());
    await page.waitForFunction(() => document.querySelector("dialog")!.open);
    assert.equal(await page.locator('[data-testid="close-month-confirm"][aria-busy="true"]').count(), 1, "also when the browser closes it without asking");
    assert.deepEqual(await saves(), [{ month: "2026-11", note: "已核對" }], "one save with the month and the note");
    // A refused save returns to the same page: the panel leaves, and the next attempt works.
    await page.evaluate(() => (window as unknown as Harness).finish());
    await dialog.waitFor({ state: "hidden" });
    await open.click();
    await confirm.click();
    await page.waitForFunction(() => (window as unknown as Harness).saves.length === 2);
    await page.close();
  }

  // MGT-182: a report nobody could read is confirmed first, by hand.
  const { page, open, dialog, confirm, saves } = await start(390, 844, [{ name: "unreadReports", testId: "close-unread", value: "o1:2026-10", text: "我知道報表尚未確認" }, { name: "missingReports", testId: "close-missing", value: "o1:2026-10:2026-11", text: "我知道報表尚未製作" }]);
  const [first, second] = [page.getByTestId("close-unread"), page.getByTestId("close-missing")];
  await open.click();
  assert.equal(await page.getByRole("alert").innerText(), "請先勾選，再月結。");
  assert.equal(await dialog.count(), 0);
  assert.equal(await first.evaluate(node => node === document.activeElement), true);
  await first.check();
  await open.click();
  assert.equal(await second.evaluate(node => node === document.activeElement), true);
  await second.check();
  assert.equal(await page.getByRole("alert").count(), 0, "the request leaves with the last box");
  await open.click();
  await confirm.click();
  await page.waitForFunction(() => (window as unknown as Harness).saves.length === 1);
  assert.deepEqual(await saves(), [{ month: "2026-11", unreadReports: "o1:2026-10", missingReports: "o1:2026-10:2026-11", note: "" }]);
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";

// MGT-215 in a local headless browser: the two sentences on the repair form, with the real components and strings.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { makeT } from "./src/i18n";
  import { RepairPayerNote, RepairPostExpense } from "./src/components/repair-post-expense";
  import { RepairSaved } from "./src/components/repair-saved";
  const t = makeT("zh-TW");
  const root = createRoot(document.getElementById("root"));
  window.show = stamp => root.render(<form onSubmit={event => { event.preventDefault(); window.sent = (window.sent ?? 0) + 1; }}>
    <input name="finalCost" defaultValue="" />
    <select name="costBearer" defaultValue="undecided"><option value="undecided">x</option><option value="owner">y</option></select>
    <RepairPayerNote message={t("i_expense_payer")} />
    <div style={{ height: 3000 }} />
    <RepairPostExpense label="a" hint="b" />
    <button>save</button>
    <RepairSaved stamp={stamp}>{t("i_saved")}</RepairSaved>
  </form>);
  window.show(null);
`;

test("MGT-215: a missing payer is named under its field and holds the save; a save says so by the button until the next edit", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' }));
  await page.goto("http://127.0.0.1/m/tickets/x");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const note = page.getByTestId("repair-payer-missing"), saved = page.getByTestId("repair-saved");
  const cost = page.locator("[name=finalCost]"), payer = page.locator("[name=costBearer]"), post = page.getByTestId("repair-post-expense"), save = page.getByRole("button");
  const sent = () => page.evaluate(() => (window as unknown as { sent?: number }).sent ?? 0);
  const show = (stamp: string) => page.evaluate(value => (window as unknown as { show(value: string): void }).show(value), stamp);

  await cost.fill("3500");
  await expect(note).toHaveText("");
  await post.check();
  await expect(note).toHaveText("請先選擇費用由誰負擔。");
  await expect(note).toHaveAttribute("role", "status");
  await save.click();
  assert.equal(await sent(), 0, "held in the browser");
  await expect(cost).toHaveValue("3500");
  await post.uncheck();
  await expect(note).toHaveText("");
  await post.check();
  await payer.selectOption("owner");
  await expect(note).toHaveText("");
  await save.click();
  assert.equal(await sent(), 1);

  await expect(saved).toHaveText("");
  await expect(saved).toHaveAttribute("role", "status");
  for (const stamp of ["1", "2"]) {
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      const region = document.querySelector("[data-testid=repair-saved]")!, w = window as unknown as { put: number };
      w.put = 0;
      new MutationObserver(list => { w.put += list.filter(change => change.addedNodes.length).length; }).observe(region, { childList: true });
    });
    await show(stamp);
    await expect(saved).toHaveText("已儲存。");
    await expect(saved).toBeInViewport();
    // Put in again after the region exists, so a screen reader hears it.
    await expect.poll(() => page.evaluate(() => (window as unknown as { put: number }).put)).toBe(2);
    await cost.fill(`${stamp}000`);
    await expect(saved).toHaveText("");
  }
});

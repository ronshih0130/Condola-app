import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";

// MGT-215-AC4 in a local headless browser: the repair form's cost, payer and 「記入支出草稿」, with the real components and strings.
const source = `
  import React from "react";
  import { flushSync } from "react-dom";
  import { createRoot } from "react-dom/client";
  import { makeT } from "./src/i18n";
  import { RepairPayerNote, RepairPostExpense } from "./src/components/repair-post-expense";
  const root = createRoot(document.getElementById("root"));
  window.show = ({ cost = "", payer = "undecided", currency = "TWD", locale = "zh-TW", again = 0, waiting = 0 }) => {
    const t = makeT(locale);
    flushSync(() => root.render(<form key={again} onSubmit={event => { event.preventDefault(); (window.sent ??= []).push(Object.fromEntries(new FormData(event.target))); }}>
      <input name="estimated" defaultValue="" />
      <input name="finalCost" defaultValue={cost} />
      <select name="costBearer" defaultValue={payer}>{["owner", "tenant", "manager", "split", "undecided"].map(value => <option key={value}>{value}</option>)}</select>
      <RepairPayerNote message={t("i_expense_payer")} />
      <textarea name="note" />
      <RepairPostExpense label={t("i_repair_post_expense")} hint={t("i_repair_expense_hint")} currency={currency} locale={locale} waitingCost={waiting} />
      <button>save</button>
    </form>));
  };
`;
type Shown = { cost?: string; payer?: string; currency?: string; locale?: string; again?: number; waiting?: number };

async function form(t: TestContext) {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return null; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' }));
  await page.goto("http://127.0.0.1/m/tickets/x");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return {
    page, cost: page.locator("[name=finalCost]"), payer: page.locator("[name=costBearer]"), box: page.getByTestId("repair-post-expense"),
    line: page.getByTestId("repair-expense-hint"), missing: page.getByTestId("repair-payer-missing"), save: page.getByRole("button"),
    show: (shown: Shown) => page.evaluate(value => (window as unknown as { show(value: Shown): void }).show(value), shown),
    sent: () => page.evaluate(() => (window as unknown as { sent?: Record<string, string>[] }).sent ?? []),
  };
}

test("MGT-215-AC4: the box ticks itself once staff have entered an amount above 0 and a payer, in either order", { timeout: 120000 }, async t => {
  const on = await form(t);
  if (!on) return;
  const { expect } = await import("@playwright/test");
  await on.show({});
  await on.page.locator("[name=estimated]").fill("900");
  await on.cost.fill("1200");
  await expect(on.box).not.toBeChecked();
  await on.payer.selectOption("owner");
  await expect(on.box).toBeChecked();
  await expect(on.line).toHaveText("會建立一筆 NT$1,200 的支出草稿，請到「支出」確認。");
  await on.save.click();
  assert.deepEqual((await on.sent()).map(({ finalCost, costBearer, postExpense }) => [finalCost, costBearer, postExpense]), [["1200", "owner", "on"]]);

  await on.show({ again: 1 });
  await on.payer.selectOption("tenant");
  await expect(on.box).not.toBeChecked();
  for (const none of ["0", "-5", "abc", "1,200", " "]) {
    await on.cost.fill(none);
    await expect(on.box).not.toBeChecked();
  }
  await on.cost.pressSequentially("35000");
  await expect(on.box).toBeChecked();
  await expect(on.line).toHaveText("會建立一筆 NT$35,000 的支出草稿，請到「支出」確認。");
});

test("MGT-215-AC4: opening the page ticks nothing; a change of a stored cost or payer does", { timeout: 120000 }, async t => {
  const on = await form(t);
  if (!on) return;
  const { expect } = await import("@playwright/test");
  await on.show({ cost: "1200", payer: "owner" });
  await on.page.waitForTimeout(200);
  await expect(on.box).not.toBeChecked();
  await expect(on.line).toHaveText("");
  await on.page.locator("[name=note]").fill("x");
  await expect(on.box).not.toBeChecked();
  await on.payer.selectOption("split");
  await expect(on.box).toBeChecked();

  await on.show({ cost: "1200", payer: "owner", again: 1 });
  await expect(on.box).not.toBeChecked();
  await on.cost.fill("1300");
  await expect(on.box).toBeChecked();
  // What a save does to the form in the browser: back to the stored values, and nothing says that a draft will be made.
  await on.page.evaluate(() => document.querySelector("form")!.reset());
  await expect(on.box).not.toBeChecked();
  await expect(on.line).toHaveText("");
});

test("MGT-215-AC4: unticked by staff it stays unticked until the page is loaded again; its own tick goes with the amount or the payer", { timeout: 120000 }, async t => {
  const on = await form(t);
  if (!on) return;
  const { expect } = await import("@playwright/test");
  await on.show({});
  await on.payer.selectOption("owner");
  await on.cost.fill("1200");
  await on.box.uncheck();
  await expect(on.line).toHaveText("");
  await on.cost.fill("1300");
  await on.payer.selectOption("tenant");
  await expect(on.box).not.toBeChecked();
  await on.save.click();
  assert.equal((await on.sent()).at(-1)!.postExpense, undefined);
  await on.show({ again: 1, payer: "owner" });
  await on.cost.fill("1300");
  await expect(on.box).toBeChecked();

  // Its own tick never leaves staff with a save that is refused for an amount or a payer they took out again.
  await on.cost.fill("");
  await expect(on.box).not.toBeChecked();
  await on.cost.fill("1400");
  await expect(on.box).toBeChecked();
  await on.payer.selectOption("undecided");
  await expect(on.box).not.toBeChecked();
  await expect(on.missing).toHaveText("");
  // A tick by staff is theirs: it stays, and the missing payer is named as before.
  await on.box.check();
  await expect(on.missing).toHaveText("請先選擇費用由誰負擔。");
  await on.cost.fill("");
  await expect(on.box).toBeChecked();
});

test("MGT-215-AC4: the line stands only by a ticked box, with the typed amount as money", { timeout: 120000 }, async t => {
  const on = await form(t);
  if (!on) return;
  const { expect } = await import("@playwright/test");
  await on.show({ cost: "1200", payer: "owner" });
  await expect(on.line).toHaveText("");
  await on.box.check();
  await expect(on.line).toHaveText("會建立一筆 NT$1,200 的支出草稿，請到「支出」確認。");
  await on.cost.fill("1234567");
  await expect(on.line).toHaveText("會建立一筆 NT$1,234,567 的支出草稿，請到「支出」確認。");
  await on.cost.fill("");
  await expect(on.line).toHaveText("");
  await on.cost.fill("80");
  await on.box.uncheck();
  await expect(on.line).toHaveText("");
  await on.show({ cost: "1200", payer: "owner", currency: "USD", locale: "en", again: 1 });
  await on.box.check();
  await expect(on.line).toHaveText("This creates a draft expense of $1,200.00. Confirm it under Expenses.");
});

test("MGT-215-AC4: what the vendor's waiting cost already says needs no tick; another amount or payer does", { timeout: 120000 }, async t => {
  const on = await form(t);
  if (!on) return;
  const { expect } = await import("@playwright/test");
  // 「確認並記入屋主支出」 would book 1,800 to the owner. A draft of the same would only block it.
  await on.show({ cost: "1800", waiting: 180000 });
  await on.payer.selectOption("owner");
  await expect(on.box).not.toBeChecked();
  await expect(on.line).toHaveText("");
  // It would not book a corrected amount or another payer, so these are not left without a draft.
  await on.cost.fill("2000");
  await expect(on.box).toBeChecked();
  await expect(on.line).toHaveText("會建立一筆 NT$2,000 的支出草稿，請到「支出」確認。");
  await on.cost.fill("1800");
  await expect(on.box).not.toBeChecked();
  await on.payer.selectOption("tenant");
  await expect(on.box).toBeChecked();
  await on.payer.selectOption("owner");
  await expect(on.box).not.toBeChecked();
  await on.box.check();
  await expect(on.line).toHaveText("會建立一筆 NT$1,800 的支出草稿，請到「支出」確認。");
  // No reported cost, or confirmed or withdrawn since: as always.
  await on.show({ cost: "1800", again: 1 });
  await on.payer.selectOption("owner");
  await expect(on.box).toBeChecked();
});

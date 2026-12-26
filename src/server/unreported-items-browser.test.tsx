import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";
import type { UnreportedItem } from "@/server/unreported-items";

// MGT-200-AC8 mounted: the real list and its dialog in a local headless browser. Only the server action is stubbed.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { UnreportedList } from "./src/components/v3/m/unreported-list";
  window.calls = [];
  const action = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
  window.mount = props => createRoot(document.getElementById("root")).render(<main className="main" style={{ padding: 16 }}><UnreportedList locale="zh-TW" canChoose action={action} {...props} /></main>);
`;
type W = { calls: { input: unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void }[]; mount: (props: unknown) => void };
const items: UnreportedItem[] = [
  { kind: "payment", id: "p1", day: "2026-11-28", currency: "TWD", amount: "1200000", month: "2026-12", property: "測試大樓", unit: "3F-2", owners: ["測試屋主"], text: null, category: null },
  { kind: "expense", id: "e1", day: "2026-11-30", currency: "TWD", amount: "150000", month: "2027-01", property: "測試大樓", unit: null, owners: ["測試屋主", "第二屋主"], text: null, category: "repair" },
];

test("MGT-200-AC8 mounted: what each item is, one question, one save, and a refusal beside it", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  assert.doesNotMatch(bundle.outputFiles[0].text, /unreported_owner_items|set_config/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const css = ["src/app/tokens.css", "src/app/globals.css", "public/brand/v2/theme.css", "public/brand/v3/data-tokens.css", "public/brand/v3/theme.css", "public/brand/v3/esign.css"]
    .map(path => readFileSync(path, "utf8").replace(/@import[^;]+;/g, "")).join("\n");
  const open = async (props: object, width = 390) => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><body><div id="root"></div></body></html>' }));
    await page.goto("http://127.0.0.1/m/statements/unreported");
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(p => (window as unknown as W).mount(p), props);
    return page;
  };
  const shot = async (page: Awaited<ReturnType<typeof open>>, name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };

  assert.match(readFileSync("src/app/m/statements/unreported/page.tsx", "utf8"), /brand\/v3\/esign\.css/, "the page loads the dialog's styles");
  const page = await open({ items });
  const rows = page.getByTestId("unreported-row");
  await expect(rows).toHaveCount(2);
  for (const words of ["2026-11-28", "測試大樓", "3F-2", "測試屋主", "繳款", "NT$12,000"]) await expect(rows.nth(0)).toContainText(words);
  await expect(rows.nth(1)).toContainText("維修");
  await expect(rows.nth(0).getByRole("button", { name: "計入 12 月的報表", exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "nothing to scroll sideways on a phone");
  await shot(page, "unreported-phone");
  // Another year than the item's date is named.
  const button = rows.nth(1).getByRole("button", { name: "計入 2027 年 1 月的報表", exact: true });
  await button.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("測試屋主、第二屋主 2027 年 1 月的報表會加入此筆 NT$1,500。");
  await shot(page, "unreported-dialog");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button).toBeFocused();
  await button.click();
  await dialog.getByTestId("unreported-confirm").dblclick();
  const calls = () => page.evaluate(() => (window as unknown as W).calls.map(c => c.input));
  assert.deepEqual(await calls(), [{ kind: "expense", id: "e1", month: "2027-01" }], "two presses, one save");
  // While it saves, Escape can close the dialog (the browser allows the second one); a refusal brings it back.
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("dialog[open]")?.removeAttribute("open"));
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => (window as unknown as W).calls[0].resolve("stale"));
  await expect(dialog.getByRole("alert")).toHaveText("狀態已變更，請重新整理。");
  await dialog.getByTestId("unreported-confirm").click();
  await page.evaluate(() => (window as unknown as W).calls[1].reject(new Error("offline")));
  await expect(dialog.getByRole("alert")).toHaveText("沒有存成功，請再試一次。");
  await dialog.getByTestId("unreported-confirm").click();
  await Promise.all([page.waitForEvent("load"), page.evaluate(() => (window as unknown as W).calls[2].resolve("saved"))]);

  const wide = await open({ items }, 1200);
  await shot(wide, "unreported-wide");
  const reader = await open({ items, canChoose: false });
  await expect(reader.getByTestId("unreported-row")).toHaveCount(2);
  await expect(reader.getByRole("button")).toHaveCount(0);
  const english = await open({ items, locale: "en" });
  await english.getByRole("button", { name: "Count in the December report" }).click();
  await expect(english.getByRole("dialog")).toContainText("This NT$12,000 is added to 測試屋主's December report.");
});

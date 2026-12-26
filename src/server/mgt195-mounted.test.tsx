import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// MGT-195-AC1 mounted: 「此筆已有變動，請重新整理後查看。」 leaves the address when it is shown, so a reload doesn't say it again.
const PANEL = "/m/payments?month=2027-01&tab=yours&confirm=00000000-0000-4000-8000-000000000195";
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { PlanChangedAlert } from "./src/components/v3/m/money/rejected-toast";
  const root = createRoot(document.getElementById("root"));
  window.show = () => flushSync(() => root.render(<PlanChangedAlert message="此筆已有變動，請重新整理後查看。" />));
`;
test("MGT-195-AC1: the notice of a changed plan is taken out of the address, each time, and nothing else is", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  const address = () => page.evaluate(() => location.pathname + location.search);
  const show = async () => { await page.evaluate(() => (window as unknown as { show: () => void }).show()); assert.equal(await page.textContent('[role="alert"]'), "此筆已有變動，請重新整理後查看。"); };
  await page.goto(`http://127.0.0.1${PANEL}&error=errors.paymentPlanChanged`);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await show();
  await page.waitForFunction(() => !location.search.includes("error"));
  assert.equal(await address(), PANEL);
  // Pressed again and refused again: the same address with the error, in the same document.
  await page.evaluate(to => history.replaceState(null, "", to), `${PANEL}&error=errors.paymentPlanChanged`);
  await show();
  await page.waitForFunction(() => !location.search.includes("error"));
  assert.equal(await address(), PANEL);
  await page.evaluate(to => history.replaceState(null, "", to), `${PANEL}&error=errors.firstBillCustodianMissing`);
  await show();
  await page.waitForTimeout(100);
  assert.equal(await address(), `${PANEL}&error=errors.firstBillCustodianMissing`, "another error isn't this notice's");
});

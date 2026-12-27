import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "../server/mounted-browser";

// MGT-220 mounted: what the answer and the link do to the fields before anything is sent.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { ElectricityFields } from "./src/components/v3/m/utilities/electricity-fields";
  import { againCopy } from "./src/i18n/lanes/brand-v3-electricity-again";
  const root = createRoot(document.getElementById("root"));
  const last = { kwh: 1660, sums: true, source: "source", filled: null, differs: "differs" };
  window.sent = 0;
  window.show = (registered, sums, values) => flushSync(() => root.render(<form key={registered + sums} onSubmit={event => { event.preventDefault(); window.sent++; }}>
    <ElectricityFields locale="zh-TW" copy={againCopy("zh-TW")} labels={{ bill: "bill", total: "total", rooms: "rooms", evenHelp: "", prev: "prev", curr: "curr" }} kind="whole" spaces={[{ id: "s", name: "1F", label: "1F", kwh: "", last, rate: { href: "/m/units/whole/s", unset: false, last: null, missing: false } }]}
      registered={registered} sums={sums} one={false} again={null} refused={false} values={values} typed={{}} head={null} /><button>go</button></form>));
`;
test("MGT-220: the question is asked before 試算, each answer has its own figures, and 現在只有一個電表 changes only this form", { timeout: 120000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const show = (registered: string | null, sums: string | null, values: Record<string, string>) => page.evaluate(([a, b, c]) => (window as unknown as { show: (...args: unknown[]) => void }).show(a, b, c), [registered, sums, values] as const);
  const sent = () => page.evaluate(() => (window as unknown as { sent: number }).sent);
  const fields = () => page.evaluate(() => Object.fromEntries([...new FormData(document.querySelector("form")!)].filter(([name]) => name !== "spaceId" && name !== "kwh" && name !== "roomRate")));

  await show("registered", null, { bill: "1000", "prev:s": "1000", "curr:s": "1120" });
  await page.fill('[name="billTotal"]', "600");
  await page.click("button:text-is('go')");
  assert.equal(await sent(), 0);
  assert.equal(await page.textContent('[role="alert"]'), "請選擇這次要更正，還是加上另一個電表。");
  assert.equal((await fields()).billTotal, "600", "what was typed stays");
  await page.check('[value="correct"]');
  assert.equal(await page.textContent('[role="alert"]'), "");
  await page.fill('[name="currKwh"]', "1130");
  assert.deepEqual(await fields(), { again: "correct", meters: "1", billTotal: "600", totalKwh: "", prevKwh: "1000", currKwh: "1130" });
  await page.check('[value="second"]');
  assert.deepEqual(await fields(), { again: "second", meters: "2", billTotal: "600", totalKwh: "", prevKwh: "", currKwh: "" }, "readings typed for one meter are not the sums of two");
  await page.check('[value="correct"]');
  assert.equal((await fields()).currKwh, "1130");
  await page.click("button:text-is('go')");
  assert.equal(await sent(), 1);

  await show(null, "sums", { "prev:s": "1660" });
  await page.fill('[name="prevKwh"]', "1650");
  assert.equal(await page.textContent('[data-testid="reading-hint"]'), "differs");
  await page.click('[data-testid="electricity-one-meter"]');
  assert.deepEqual(await fields(), { meters: "1", billTotal: "", totalKwh: "", prevKwh: "", currKwh: "" });
  assert.equal(await page.locator('[data-testid="electricity-sums"], [data-testid="reading-hint"]').count(), 0);
  assert.equal(await sent(), 1, "the link sends nothing");
});

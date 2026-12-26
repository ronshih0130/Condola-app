// Brand 4.0 帳單預覽 in a real browser: a row opens its bill, and one press sends exactly the leases the page holds, once.
import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "esbuild";
import { appReact, launchMountedBrowser } from "./mounted-browser";

const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /^next\/navigation$|components\/link$/ }, args => ({ path: args.path, namespace: "stub", pluginData: { resolveDir: process.cwd() } }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "next/navigation" ? "export const unstable_rethrow=()=>{};"
    : 'import React from "react"; export default function Link({ scroll, prefetch, ...props }) { return <a {...props} />; }' }));
} };
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { BillsV4 } from "./src/components/v4/bills";
  import { fullBillView } from "./src/server/j32-full-bill-view";
  const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const part = (kind, state, amountMinor, calculation = null) => ({ kind, state, amountMinor, reasonCode: null, periodStart: "2030-12-01", periodEnd: "2030-12-31", calculation });
  const row = (n, amount) => ({ leaseId: id(n), place: "測試公寓 " + n + "F", tenant: "測試租客", state: "ready", reason: null, currency: "TWD", periodStart: "2030-12-01", periodEnd: "2030-12-31", firstBill: false, moveInDate: null, moveOutDate: null,
    pastEndDate: false, endDate: null, parts: [part("rent", "ready", amount, { basis: "full_month" })], totalMinor: amount, digest: String(n).repeat(64) });
  const rows = [row(1, "1800000"), row(2, "900000")];
  window.sent = [];
  const action = request => new Promise(done => { window.sent.push(request); window.answer = () => done({ outcomes: request.rows.map(r => ({ leaseId: r.leaseId, status: "issued" })), totals: { generated: request.rows.length, failed: 0 } }); });
  createRoot(document.getElementById("root")).render(<BillsV4 view={fullBillView({ state: "ready", month: "2030-12", rows })} locale="zh-TW" action={action} current="2030-12" />);
`;

test("the bill's panel and the one press", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  await page.setContent('<!doctype html><html lang="zh-TW"><div id="root"></div></html>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const first = page.getByTestId("bills-card").first().getByTestId("bills-open"), panel = page.locator("dialog[open]");
  await first.click(); assert.match(await panel.innerText(), /測試公寓 1F 測試租客[\s\S]*NT\$18,000/);
  assert.equal(await panel.evaluate(node => !!node.closest(".b4")), true, "the 4.0 styles reach the panel");
  assert.match(await panel.locator(".b4-bills-tot").innerText(), /合計/);
  await page.keyboard.press("Escape"); assert.equal(await panel.count(), 0); assert.equal(await first.evaluate(node => node === document.activeElement), true, "the focus goes back to the row");
  await first.click(); assert.equal(await panel.count(), 1, "it opens again"); await panel.locator(".b4-x").click();
  const button = page.getByTestId("bills-generate");
  await button.click(); await page.getByText("正在產生 2 份帳單，請稍候。").waitFor(); assert.equal(await button.isDisabled(), true); assert.equal(await button.innerText(), "處理中…");
  assert.deepEqual(await page.evaluate("window.sent"), [{ month: "2030-12", rows: [1, 2].map(n => ({ leaseId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, digest: String(n).repeat(64) })) }]);
  await page.evaluate("window.answer()"); await page.getByTestId("bills-to-money").waitFor(); assert.match(await page.getByTestId("bills-lead").innerText(), /已產生：2 份租約，應繳 NT\$27,000。/);
  assert.equal(await button.count(), 0);
});

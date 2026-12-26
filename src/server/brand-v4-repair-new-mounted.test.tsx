// Brand 4.0, 代租客新增報修 in a real browser: what is sent, and what stays after a refusal. Synthetic names only.
import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "esbuild";
import { appReact, launchMountedBrowser } from "./mounted-browser";

const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /\.\.\/link$/ }, args => ({ path: args.path, namespace: "stub" }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "jsx", resolveDir: process.cwd(), contents: 'import React from "react"; export default props => <a {...props} />;' }));
} };
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { StaffRepairNewV4 } from "./src/components/v4/staff-repair-new";
  window.sent = [];
  const people = [{ contactId: "c1", name: "第一位租客" }, { contactId: "c2", name: "第二位租客" }];
  const leases = [{ id: "two", label: "兩位租客", tenants: people }, { id: "one", label: "一位租客", tenants: [people[1]] }, { id: "none", label: "沒有租客", tenants: [] }];
  const action = async (prev, data) => { const all = [...data.entries()]; window.sent.push(all); const get = k => data.get(k) || "";
    return { error: "errors.generic", attempt: (prev?.attempt ?? 0) + 1, draft: { requestId: get("requestId"), leaseId: get("leaseId"), category: get("category"), title: get("title"), description: get("description"), answer: get("answer"), slots: data.getAll("slots"), tenant: get("tenant") } }; };
  createRoot(document.getElementById("root")).render(<StaffRepairNewV4 locale="zh-TW" leases={leases} requestId="first" action={action} />);
`;

test("choose, send, be refused and send the same request again", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  await page.setContent('<!doctype html><html lang="zh-TW"><div id="root"></div></html>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const send = page.getByTestId("ticket-create"), sent = () => page.evaluate(() => (window as unknown as { sent: [string, string][][] }).sent), who = page.getByTestId("new-repair-tenant"), slots = page.getByTestId("new-repair-slots");

  await page.locator('[name="leaseId"]').selectOption("two");
  await page.locator('[name="title"]').fill("漏水");
  await page.getByLabel("第一位租客").check();
  await page.getByLabel("租客表示會在家").check();
  await send.click();
  assert.deepEqual(await sent(), [], "at least one time is asked for");
  await slots.getByText("平日晚上").click(); await slots.getByText("週末").click(); await slots.getByText("平日晚上").click();
  /** Sends, and waits until the refusal has drawn the form anew: a choice made before that would be the old form's. */
  const refused = async () => { await page.locator("form").evaluate(form => form.setAttribute("data-old", "")); await send.click(); await page.locator("form:not([data-old])").waitFor(); };
  await refused(); assert.equal(await page.getByRole("alert").count(), 1);
  const first = [["requestId", "first"], ["leaseId", "two"], ["tenant", "c1"], ["category", ""], ["title", "漏水"], ["description", ""], ["answer", "home"], ["slots", "weekend"]];
  assert.deepEqual(await sent(), [first]);
  await refused(); assert.equal((await sent()).length, 2);
  assert.deepEqual((await sent())[1], first, "the refusal kept everything, and the request is the same one");

  // Another lease: nobody is chosen for it, and a lease without a tenant asks nothing.
  await page.locator('[name="leaseId"]').selectOption("one"); assert.equal(await who.count(), 0);
  await page.locator('[name="leaseId"]').selectOption("two"); assert.equal(await who.locator("input:checked").count(), 1, "back on the refused lease its answer is there again");
  await page.locator('[name="leaseId"]').selectOption("none"); assert.equal(await page.getByTestId("new-repair-visit").count(), 0); assert.equal(await slots.count(), 0);
  await refused(); assert.equal((await sent()).length, 3);
  assert.deepEqual((await sent())[2], [["requestId", "first"], ["leaseId", "none"], ["category", ""], ["title", "漏水"], ["description", ""], ["answer", "not_asked"]]);
});

// Brand 4.0, an owner's 帳務設定 in a real browser: the solid button moves on, and a failed save is sent again as the same request.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { Plugin } from "esbuild";
import { appReact, launchMountedBrowser } from "./mounted-browser";

const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /^next\/navigation$|components\/link$|owner-fee-actions$/ }, args => ({ path: args.path, namespace: "stub", pluginData: { resolveDir: process.cwd() } }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "next/navigation" ? 'export const useRouter = () => ({ refresh: () => window.moves.push("refresh"), push: to => window.moves.push(to) });'
    : args.path.endsWith("owner-fee-actions") ? `import { parseOwnerFee } from "./src/server/owner-fee-rules";
      export const actionSaveOwnerFee = async input => {
        window.fees.push(input);
        const parsed = parseOwnerFee(input, 2);
        return parsed.ok ? { ok: true } : { ok: false, reason: parsed.problem, fields: parsed.fields };
      };`
    : 'import React from "react"; export default function Link({ scroll, prefetch, ...props }) { return <a {...props} />; }' }));
} };
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { OwnerBillingV4 } from "./src/components/v4/owner-billing";
  window.moves = []; window.fees = []; window.sent = []; window.answers = [503, 200];
  window.fetch = async (url, init) => { window.sent.push([url, JSON.parse(init.body)]); const status = window.answers.shift(); return { ok: status === 200, json: async () => ({ status: status === 200 ? "ok" : "unavailable" }) }; };
  const fee = { name: "陳美玲", canEdit: true, currency: "TWD", setting: null, startsLater: null, months: null };
  createRoot(document.getElementById("root")).render(<OwnerBillingV4 locale="zh-TW" ownerId="o" fee={fee} custody={{ status: "ok", name: "陳美玲", canEdit: true, custodian: null, effectiveAt: null }} />);
`;

test("the fee first, then who holds the deposit", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  // An address of its own, not a blank page: the browser gives crypto.randomUUID only there.
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><div id="root"></div></html>' })); await page.goto("http://127.0.0.1/"); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const fee = page.getByTestId("owner-fee"), holder = page.getByTestId("owner-custodian"), now = () => page.locator(".b4-btn.pri").evaluateAll(all => all.map(b => b.closest("section")!.dataset.testid));
  // The button follows the form one drawing later, so the test waits for it, and then it has to stay.
  const solid = async (want: string[], why?: string) => { for (let i = 0; i < 40 && String(await now()) !== String(want); i++) await page.waitForTimeout(50); await page.waitForTimeout(50); assert.deepEqual(await now(), want, why); };
  assert.equal(await holder.getByRole("button").isDisabled(), true);
  await fee.getByRole("radio", { name: /租金百分比/ }).check(); await fee.getByLabel("比例（%）").fill("0"); await fee.getByRole("button").click();
  await fee.getByText("請填大於 0、最多 100 的比例，例如 10。").waitFor();
  assert.equal(await fee.getByLabel("比例（%）").inputValue(), "0"); assert.equal(await fee.getByRole("alert").evaluate(node => node.previousElementSibling?.tagName), "LABEL", "under its field"); await solid(["owner-fee"]);
  await holder.getByRole("radio", { name: /公司保管/ }).check(); await solid(["owner-fee"], "the fee comes first"); assert.equal(await holder.getByRole("button").isDisabled(), false);
  await fee.getByLabel("比例（%）").fill("10"); assert.equal(await fee.getByRole("alert").count(), 0); await fee.getByRole("button").click(); await fee.getByText("已儲存管理費設定。").waitFor();
  assert.deepEqual(await page.evaluate("[window.fees.map(f => [f.kind, f.percent]), window.moves]"), [[["percent", "0"], ["percent", "10"]], ["refresh"]]); await solid(["owner-custodian"]);
  const save = holder.getByRole("button"); await save.click(); await holder.getByText("沒有存成功，請再試一次。").waitFor();
  assert.equal(await save.innerText(), "再試一次"); assert.equal(await holder.getByRole("radio", { name: /公司保管/ }).isChecked(), true); await solid(["owner-custodian"], "not saved yet");
  await save.click(); await holder.getByRole("alert").waitFor({ state: "detached" }); assert.equal(await save.innerText(), "儲存變更"); assert.equal(await save.isDisabled(), true); await solid([]);
  const sent = await page.evaluate("window.sent") as [string, { requestId: string; custodian: string }][]; assert.equal(sent.length, 2); assert.deepEqual(sent[0], sent[1], "the same request"); assert.equal(sent[0][0], "/api/custodian-settings"); assert.equal(sent[0][1].custodian, "company");
  await fee.getByLabel("比例（%）").fill("12"); await solid(["owner-fee"], "both stored: the one with a change");
});

test("MGT-197-AC2: both forms at 390px retain separate drafts and link each refusal", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const contents = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { OwnerBillingV4 } from "./src/components/v4/owner-billing";
    import { OwnerFeeSection } from "./src/components/v3/m/owner-fee/section";
    window.fees = []; window.moves = [];
    const view = { name: "Synthetic", canEdit: true, currency: "TWD", setting: null, startsLater: null, months: null };
    createRoot(document.getElementById("root")).render(document.documentElement.hasAttribute("data-brand-v4")
      ? <OwnerBillingV4 locale="zh-TW" ownerId="o" fee={view} custody={null} />
      : <OwnerFeeSection locale="zh-TW" ownerId="o" view={view} />);
  `;
  const bundle = await build({ stdin: { contents, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser",
    jsx: "automatic", logLevel: "silent", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  for (const v4 of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    const styles = ["src/app/globals.css", "public/brand/v2/theme.css", ...(v4 ? ["tokens", "components", "shell"].map(name => `public/brand/v4/${name}.css`) : [])];
    const css = styles.map(file => readFileSync(file, "utf8")).join("\n");
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/brand/v3/custodian.css") return route.fulfill({ contentType: "text/css", body: readFileSync("public" + path, "utf8") });
      if (path !== "/") return route.abort();
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3 ${v4 ? "data-brand-v4" : ""}><head><style>${css}</style></head><body><div id="root"></div></body></html>` });
    });
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const fee = page.getByTestId("owner-fee"), pick = (kind: string) => fee.locator(`input[value="${kind}"]`).check();
    const rate = fee.getByLabel("比例（%）"), amount = fee.getByRole("textbox", { name: "每月金額" }), save = fee.getByRole("button");
    await pick("fixed"); await amount.fill("83.50");
    await pick("percent"); await rate.fill("9");
    await pick("both");
    assert.deepEqual([await rate.inputValue(), await amount.inputValue()], ["", ""]);
    assert.deepEqual(await fee.locator("input[required]").evaluateAll(nodes => nodes.map(node => node.getAttribute("name"))), ["percent", "amount"]);
    await rate.fill("101"); await amount.fill("2.50"); await save.click();
    await fee.locator('input[name="percent"]:focus').waitFor();
    assert.deepEqual(await fee.getByRole("alert").allTextContents(), ["請填大於 0、最多 100 的比例，例如 10。", "請填大於 0 的整數金額，例如 500。"]);
    for (const field of [rate, amount]) assert.ok(await field.evaluate(input => {
      const error = (input.closest("label") ?? input).nextElementSibling;
      return input.getAttribute("aria-invalid") === "true" && error?.getAttribute("role") === "alert" && input.getAttribute("aria-describedby") === error.id;
    }));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual([await rate.inputValue(), await amount.inputValue()], ["101", "2.50"]);
    await rate.fill("7.5"); await save.click(); await fee.locator('input[name="amount"]:focus').waitFor();
    assert.equal(await fee.getByRole("alert").count(), 1);
    await amount.fill("1,500");
    await pick("fixed"); assert.equal(await amount.inputValue(), "83.50"); await save.click();
    await pick("percent"); assert.equal(await rate.inputValue(), "9"); await save.click();
    await pick("none"); await save.click();
    await pick("both"); assert.deepEqual([await rate.inputValue(), await amount.inputValue()], ["7.5", "1,500"]);
    await save.click(); await fee.getByRole("status").waitFor();
    assert.deepEqual(await page.evaluate("window.fees.slice(-4).map(f => [f.kind, f.percent, f.amount])"),
      [["fixed", "", "83.50"], ["percent", "9", ""], ["none", "", ""], ["both", "7.5", "1,500"]]);
    await page.close();
  }
});

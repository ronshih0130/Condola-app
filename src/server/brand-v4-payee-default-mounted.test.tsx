import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

// 新增帳戶 in Brand 4.0, mounted: the box for the company's default goes away while an owner is chosen, and comes back as it was left.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { PayeeFormV4 } from "./src/components/v4/settings-forms";
  createRoot(document.getElementById("root")).render(<LocaleProvider locale="zh-TW"><PayeeFormV4 country="TW" account={null} owners={[{ id: "o1", display_name: "屋主" }]} first /></LocaleProvider>);
`;
test("新增帳戶: a cleared default stays cleared after an owner was chosen and taken back", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { build } = await import("esbuild");
  const actions = { name: "actions", setup(b: import("esbuild").PluginBuild) {
    b.onResolve({ filter: /server\/(payee-actions|auth-actions|actions)$/ }, args => ({ path: args.path, namespace: "actions" }));
    b.onLoad({ filter: /.*/, namespace: "actions" }, () => ({ contents: "module.exports = new Proxy({}, { get: () => async () => null });", loader: "js" }));
  } };
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: source }, bundle: true, write: false, platform: "browser", plugins: [actions, appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent('<!doctype html><div id="root"></div>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const box = page.locator('[name="isDefault"]'), owner = page.locator('[name="ownerContactId"]');
  assert.equal(await box.isChecked(), true, "the first account is offered as the default");
  await owner.selectOption("o1"); assert.equal(await box.count(), 0);
  await owner.selectOption(""); assert.equal(await box.isChecked(), true, "nobody answered: still the offer");
  await box.uncheck(); await owner.selectOption("o1"); await owner.selectOption("");
  assert.equal(await box.isChecked(), false);
});

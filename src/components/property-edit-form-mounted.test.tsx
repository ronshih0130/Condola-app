import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "../server/mounted-browser";

// MGT-223: a refused save on 編輯物件 names the field and keeps everything typed. The real form in a local headless browser.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { PropertyEditForm } from "./src/components/property-edit-form";
  window.calls = [];
  const save = form => new Promise((resolve, reject) => window.calls.push({ entries: Object.fromEntries(form), resolve, reject }));
  const stored = { name: "Old", city: "", district: "", street: "", ownerContactId: "", meterSerial: "", split: "sub", bill: "980.5", usage: "210.000", rate: "5" };
  window.mount = locale => createRoot(document.getElementById("root")).render(<LocaleProvider locale={locale}>
    <PropertyEditForm propertyId="p1" stored={stored} owners={[{ id: "o1", name: "Owner" }]} save={save} /></LocaleProvider>);
`;
type W = { calls: { entries: Record<string, string>; resolve: (value: unknown) => void; reject: (error: unknown) => void }[]; mount: (locale: string) => void };

test("MGT-223 a refused property save names the field and keeps the form", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false,
    platform: "browser", plugins: [appReact], jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  const open = async (locale: string) => {
    await page.goto("http://127.0.0.1/m/properties/p1/edit");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(value => (window as unknown as W).mount(value), locale);
    await page.waitForSelector("form");
  };
  const typed = { name: "New name", city: "台北市", district: "信義區", street: "", ownerContactId: "o1", meterSerial: "12-34",
    split: "even", bill: "1200", usage: "300", rate: "5.5" };
  const fill = async () => {
    for (const [name, value] of Object.entries(typed)) {
      if (name === "ownerContactId" || name === "split") await page.selectOption(`[name="${name}"]`, value); else await page.fill(`[name="${name}"]`, value);
    }
  };
  let sent = 0;
  const send = async (answer: { error: string; field?: string } | null) => {
    sent += 1;
    await page.click('[data-testid="save-property"]');
    await page.waitForFunction(n => (window as unknown as W).calls.length === n, sent);
    assert.equal(await page.isDisabled('[data-testid="save-property"]'), true, "one send at a time");
    assert.deepEqual(await page.evaluate(n => (window as unknown as W).calls[n - 1].entries, sent), { propertyId: "p1", openedBill: "980.5", openedUsage: "210.000", openedSplit: "sub", openedRate: "5", ...typed }, "what was typed, and the last bill, the split and the price as they were shown");
    await page.evaluate(([n, value]) => { const call = (window as unknown as W).calls[n - 1]; if (value) call.resolve(value); else call.reject(new TypeError("Failed to fetch")); }, [sent, answer] as const);
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="save-property"]')!.disabled);
    for (const [name, value] of Object.entries(typed)) assert.equal(await page.inputValue(`[name="${name}"]`), value, name);
  };

  for (const [locale, cases] of [
    ["zh-TW", [["street", "errors.required", "請填寫地址。"], ["ownerContactId", "errors.required", "請填寫屋主。"],
      ["ownerContactId", "errors.ownerReplace", "目前無法更換屋主。如需更換，請聯絡租多啦。"], ["bill", "errors.amount", "請輸入金額（數字，可填 0）"],
      ["usage", "errors.amount", "請填寫總度數（kWh）。"]]],
    ["en", [["street", "errors.required", "Please enter Address."]]],
  ] as const) {
    await open(locale); sent = 0;
    await fill();
    for (const [field, error, sentence] of cases) {
      await send({ error, field });
      const reason = page.locator('[data-testid="property-edit-error"]');
      assert.equal(await reason.count(), 1);
      assert.equal(await reason.innerText(), sentence);
      const input = page.locator(`[name="${field}"]`);
      assert.equal(await input.getAttribute("aria-invalid"), "true");
      assert.equal(await input.evaluate(node => node.parentElement!.contains(document.querySelector("#property-edit-error"))), true, "the reason stands under its field");
      assert.equal(await input.evaluate(node => node === document.activeElement), true);
      assert.equal(await page.locator('[data-testid="error-banner"]').count(), 0);
    }
  }

  // The last bill changed in the meantime: one sentence for the amount and the kWh, below them, and everything typed stays.
  for (const [locale, sentence] of [["zh-TW", "最近一期台電帳單已有變更。請重新整理頁面，確認後再修改。"], ["en", "The latest Taipower bill has changed. Reload the page and check it before you edit."]] as const) {
    await open(locale); sent = 0;
    await fill();
    await send({ error: "errors.taipowerBillChanged", field: "bill" });
    assert.deepEqual(await page.locator('[role="alert"]').allInnerTexts(), [sentence]);
    assert.deepEqual(await page.locator('[aria-invalid="true"][aria-describedby="property-edit-error"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("name"))), ["bill", "usage"]);
    assert.equal(await page.locator('[name="bill"]').evaluate(node => node === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.querySelector("#property-edit-error")!.previousElementSibling!.contains(document.querySelector('[name="usage"]'))), true);
  }

  // No field to blame, and a connection that drops: the sentence is above the form, which is still there.
  await send({ error: "errors.notFound" });
  assert.equal(await page.locator('[data-testid="property-edit-error"]').count(), 0);
  assert.match(await page.innerText('[data-testid="error-banner"]'), /find|found/i);
  await send(null);
  assert.equal(await page.locator('[data-testid="error-banner"]').count(), 1);
  assert.equal(page.url(), "http://127.0.0.1/m/properties/p1/edit", "nothing typed goes into the address");
});

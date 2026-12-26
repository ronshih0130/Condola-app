import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const stored = { name: "Old", city: "", district: "", street: "", ownerContactId: "", meterSerial: "", split: "sub", bill: "980.5", usage: "210.000", rate: "5" };
const typed = { name: "New name", city: "台北市", district: "信義區", street: "", ownerContactId: "o1", meterSerial: "12-34",
  split: "even", bill: "1200", usage: "300", rate: "5.5" };
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { PropertyEditForm } from "./src/components/property-edit-form";
  window.calls = [];
  const save = form => new Promise((resolve, reject) => window.calls.push({ entries: [...form], resolve, reject }));
  window.mount = ({ locale, look, stored }) => {
    const form = <PropertyEditForm propertyId="p1" look={look} stored={stored} owners={[{ id: "o1", name: "Owner" }]} save={save} />;
    createRoot(document.getElementById("root")).render(<LocaleProvider locale={locale}>
      {look ? <div className="b4"><div className="b4-region"><section className="b4-property-edit">{form}</section></div></div> : form}
    </LocaleProvider>);
  };
`;
type Entry = [string, string];
type Refusal = { error: string; field?: string };
type W = {
  calls: { entries: Entry[]; resolve: (value: Refusal) => void; reject: (error: unknown) => void }[];
  mount: (options: { locale: string; look?: "v4"; stored: typeof stored }) => void;
};
const url = "http://127.0.0.1/m/properties/p1/edit";

test("MGT-223 and MGT-238-AC1: the mounted property edit form keeps drafts and sends the same entries in both looks", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false,
    platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"' } });
  const css = ["tokens", "components", "shell"].map(name => readFileSync(`public/brand/v4/${name}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route("**/*", route => route.request().url() === url
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>' }) : route.abort());
  const form = page.locator("form"), save = page.getByTestId("save-property"), fold = form.locator("details");
  const field = (name: string) => form.locator(`[name="${name}"]`);
  const isOpen = () => fold.evaluate(node => (node as HTMLDetailsElement).open);
  const toggle = async (open: boolean) => { if (await isOpen() !== open) await fold.locator("summary").click(); };
  let sent = 0;
  const open = async (locale: string, look?: "v4", initial = stored) => {
    sent = 0;
    await page.goto(url);
    if (look) await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(options => (window as unknown as W).mount(options), { locale, look, stored: initial });
    await form.waitFor();
    if (look) {
      assert.equal(await isOpen(), false);
      assert.equal(await field("rate").isVisible(), false);
      assert.equal(await save.getAttribute("class"), "b4-btn pri wide");
    } else {
      assert.equal(await fold.count(), 0);
      assert.equal(await field("rate").isVisible(), true);
      assert.equal(await save.getAttribute("class"), "btn pri");
    }
  };
  const fill = async () => {
    for (const [name, value] of Object.entries(typed)) {
      if (name === "ownerContactId" || name === "split") await field(name).selectOption(value); else await field(name).fill(value);
    }
  };
  const send = async (answer: Refusal | null, values = typed, initial = stored, rapid = false, editWhilePending?: () => Promise<typeof typed>) => {
    sent += 1;
    if (rapid) {
      await save.evaluate(node => {
        const button = node as HTMLButtonElement;
        button.form!.requestSubmit(button);
        button.form!.requestSubmit(button);
      });
    } else await save.click();
    await page.waitForFunction(n => (window as unknown as W).calls.length >= n, sent);
    assert.equal(await save.isDisabled(), true);
    // 3.0 keeps what it did before: only 4.0 also refuses a second submit without the button.
    if (await fold.count()) await form.evaluate(node => (node as HTMLFormElement).requestSubmit());
    const entries = await page.evaluate(n => (window as unknown as W).calls[n - 1].entries, sent);
    assert.deepEqual(entries, Object.entries({ propertyId: "p1", openedBill: initial.bill, openedUsage: initial.usage,
      openedSplit: initial.split, openedRate: initial.rate, ...values }));
    const draft = editWhilePending ? await editWhilePending() : values;
    await page.evaluate(([n, value]) => {
      const call = (window as unknown as W).calls[n - 1];
      if (value) call.resolve(value); else call.reject(new TypeError("Failed to fetch"));
    }, [sent, answer] as const);
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="save-property"]')!.disabled);
    assert.equal(await page.evaluate(() => (window as unknown as W).calls.length), sent, "one send even with another submit before and during pending");
    for (const [name, value] of Object.entries(draft)) assert.equal(await field(name).inputValue(), value, name);
    return entries;
  };

  const noBill = { ...stored, split: "", rate: "", bill: "", usage: "" };
  for (const initial of [stored, noBill]) {
    const values = { ...initial, street: "範例路2號" };
    await open("zh-TW", undefined, initial);
    await field("street").fill(values.street);
    const old = await send({ error: "errors.notFound" }, values, initial);
    await open("zh-TW", "v4", initial);
    await field("street").fill(values.street);
    for (const open of [false, true]) {
      await toggle(open);
      assert.deepEqual(await send({ error: "errors.notFound" }, values, initial), old);
      assert.equal(await isOpen(), open, "a general refusal preserves the fold");
    }
  }
  await open("zh-TW");
  await fill();
  const old = await send(null);
  await open("zh-TW", "v4");
  await toggle(true);
  await fill();
  for (const open of [false, true]) {
    await toggle(open);
    assert.deepEqual(await send(null, typed, stored, true), old);
    assert.equal(await isOpen(), open, "a dropped connection preserves the fold");
  }

  for (const [locale, cases] of [
    ["zh-TW", [["street", "errors.required", "請填寫地址。"], ["ownerContactId", "errors.required", "請填寫屋主。"],
      ["ownerContactId", "errors.ownerReplace", "目前無法更換屋主。如需更換，請聯絡租多啦。"], ["bill", "errors.amount", "請輸入金額（數字，可填 0）"],
      ["usage", "errors.amount", "請填寫總度數（kWh）。"], ["rate", "errors.amount", "請輸入金額（數字，可填 0）"]]],
    ["en", [["street", "errors.required", "Please enter Address."]]],
  ] as const) {
    await open(locale, "v4");
    await toggle(true);
    await fill();
    for (const [name, error, sentence] of cases) {
      const inside = await field(name).evaluate(node => !!node.closest("details"));
      await toggle(false);
      await send({ error, field: name });
      await page.waitForFunction(name => document.activeElement?.getAttribute("name") === name, name);
      const reason = page.getByTestId("property-edit-error"), input = field(name);
      assert.equal(await reason.getAttribute("class"), "b4-err");
      assert.deepEqual(await form.locator('[role="alert"]').allInnerTexts(), [sentence]);
      assert.equal(await input.getAttribute("aria-invalid"), "true");
      assert.equal(await input.getAttribute("aria-describedby"), "property-edit-error");
      assert.equal(await input.evaluate(node => node.parentElement!.contains(document.querySelector("#property-edit-error"))), true);
      assert.equal(await input.evaluate(node => node === document.activeElement), true);
      assert.equal(await isOpen(), inside);
    }
  }

  for (const [locale, sentence] of [["zh-TW", "最近一期台電帳單已有變更。請重新整理頁面，確認後再修改。"], ["en", "The latest Taipower bill has changed. Reload the page and check it before you edit."]] as const) {
    await open(locale, "v4");
    await toggle(true);
    await fill();
    await toggle(false);
    await send({ error: "errors.taipowerBillChanged", field: "bill" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "bill");
    assert.equal(await isOpen(), true);
    assert.deepEqual(await form.locator('[role="alert"]').allInnerTexts(), [sentence]);
    assert.deepEqual(await form.locator('[aria-invalid="true"][aria-describedby="property-edit-error"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("name"))), ["bill", "usage"]);
    assert.equal(await field("bill").evaluate(node => node === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.querySelector("#property-edit-error")!.previousElementSibling!.contains(document.querySelector('[name="usage"]'))), true);
  }

  await send({ error: "errors.notFound" });
  const banner = page.getByTestId("error-banner");
  assert.equal(await page.getByTestId("property-edit-error").count(), 0);
  assert.equal(await banner.getAttribute("class"), "b4-err");
  assert.match(await banner.innerText(), /find|found/i);
  await send(null);
  assert.equal(await banner.count(), 1);
  assert.equal(page.url(), url);

  await send({ error: "errors.amount", field: "bill" }, typed, stored, false, async () => {
    const draft = { ...typed, name: "Another name", bill: "1300" };
    await field("name").fill(draft.name);
    await field("bill").fill(draft.bill);
    await toggle(false);
    return draft;
  });
  await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "bill");
  assert.equal(await isOpen(), true);

  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const control of await form.locator("summary, input:not([type=hidden]), select, button").all()) {
      assert.ok((await control.boundingBox())!.height >= 44);
    }
  }
});

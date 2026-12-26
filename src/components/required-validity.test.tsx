import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "../server/mounted-browser";

// TEN-53: the real app-wide helper with the browser's own required check. Pressing send before choosing shows the
// message; choosing any one option is enough to send afterwards.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { RequiredValidity } from "./src/components/required-validity";
  window.sent = 0;
  const group = (form, first) => <form id={form} onSubmit={e => { e.preventDefault(); window.sent += 1; }}>
    <label><input type="radio" name="visit" value="home" required /> home</label>
    <label><input type="radio" name="visit" value="entry" required /> entry</label>
    <textarea name="note" required defaultValue={first ? "" : "x"} data-required-message={first ? "請填寫聯絡時段。" : undefined} />
    <button>send</button>
  </form>;
  createRoot(document.getElementById("root")).render(<><RequiredValidity message="請填寫此欄位" />{group("a", true)}{group("b", false)}</>);
`;

test("a required choice can be sent after pressing send too early", { timeout: 120000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false,
    platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const send = (form: string) => page.click(`#${form} button`);
  const sent = () => page.evaluate(() => (window as unknown as { sent: number }).sent);
  const message = (form: string, value: string) => page.$eval(`#${form} [value=${value}]`, e => (e as HTMLInputElement).validationMessage);

  await send("a"); await send("b");
  assert.equal(await sent(), 0);
  assert.equal(await message("a", "home"), "請填寫此欄位");
  assert.equal(await message("a", "entry"), "請填寫此欄位");

  await page.check("#a [value=home]");
  assert.equal(await message("a", "entry"), "", "the option that isn't chosen keeps no message");
  assert.equal(await message("b", "entry"), "請填寫此欄位", "a group in another form is left alone");
  await send("a");
  assert.equal(await sent(), 0, "the empty note still stops the form");
  assert.equal(await page.$eval("#a textarea", e => (e as HTMLTextAreaElement).validationMessage), "請填寫聯絡時段。", "a field may have its own words");
  await page.fill("#a textarea", "leak");
  await send("a");
  assert.equal(await sent(), 1, "the form can be sent after a choice");
});

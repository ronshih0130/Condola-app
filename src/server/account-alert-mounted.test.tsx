import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

// PLT-61 in a local headless browser at phone size: the return of a server action keeps the page where the button was pressed.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { AccountAlert } from "./src/components/v3/m/settings/account-alert";
  const root = createRoot(document.getElementById("root"));
  window.show = (says, inView = true) => root.render(<>{says ? inView ? <AccountAlert><div data-testid="says">{says}</div></AccountAlert> : <div data-testid="says">{says}</div> : null}
    <div style={{ height: 1600 }} /><button data-testid="send">send</button><div style={{ height: 600 }} /></>);
  window.show(null);
`;

test("PLT-61: the answer to a refused code is brought into view from the button, each time it comes", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: source }, bundle: true, write: false, platform: "browser", plugins: [appReact],
    jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent('<!doctype html><div id="root"></div>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const press = async (says: string, inView = true) => {
    await page.getByTestId("send").click();
    assert.ok(await page.evaluate(() => scrollY) > 700, "the button is further down");
    await page.evaluate(([text, on]) => (window as unknown as { show(text: string, on: boolean): void }).show(text as string, on as boolean), [says, inView] as const);
    await page.getByTestId("says").getByText(says).waitFor();
    // The effect runs a moment after the text is there.
    await page.waitForTimeout(300);
    return page.evaluate(() => { const at = document.querySelector("[data-testid=says]")!.getBoundingClientRect();
      return { seen: at.top >= 0 && at.bottom <= innerHeight, focus: document.activeElement?.contains(document.querySelector("[data-testid=says]")) && document.activeElement !== document.body }; });
  };
  assert.equal((await press("plain", false)).seen, false, "left alone it is out of sight");
  assert.deepEqual(await press("first"), { seen: true, focus: true });
  assert.deepEqual(await press("first"), { seen: true, focus: true }, "the same sentence a second time");
});

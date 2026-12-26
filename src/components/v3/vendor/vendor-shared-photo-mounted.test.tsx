import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { renderToString } from "react-dom/server";
import React from "react";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";
import { VendorSharedPhoto } from "./vendor-shared-photo";

// MGT-184-AC2: a ticked photo opens in a tab of its own; one that can't be loaded is a grey tile with its name and no link,
// also when it failed before the page's code ran.
const source = `
  import React from "react";
  import { hydrateRoot } from "react-dom/client";
  import { VendorSharedPhoto } from "./src/components/v3/vendor/vendor-shared-photo";
  hydrateRoot(document.getElementById("good"), <VendorSharedPhoto src="/good.png" label="照片 1" />);
  hydrateRoot(document.getElementById("bad"), <VendorSharedPhoto src="/bad.png" label="照片 2" />);
`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("MGT-184-AC2: a shared photo that can't be loaded is a tile with its name and no link, before and after the page's code runs", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact],
    jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const html = (["good", "bad"] as const).map((id, index) =>
    `<div id="${id}">${renderToString(<VendorSharedPhoto src={`/${id}.png`} label={`照片 ${index + 1}`} />)}</div>`).join("");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  for (const failsFirst of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/page") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><html><body>${html}</body></html>` });
      if (path === "/good.png") return route.fulfill({ contentType: "image/png", body: PNG });
      if (path === "/bad.png") { if (!failsFirst) await held; return route.fulfill({ status: 404, body: "" }); }
      return route.fulfill({ status: 204, body: "" });
    });
    await page.goto("http://127.0.0.1/page", { waitUntil: failsFirst ? "load" : "commit" });
    const bad = page.locator("#bad"), good = page.locator("#good");
    await expect(bad.locator("a")).toHaveCount(1);
    await page.addScriptTag({ content: `window.process={env:{}};${bundle.outputFiles[0].text}` });
    release();
    await expect(bad.getByTestId("vendor-shared-photo-failed")).toHaveText("照片 2");
    assert.deepEqual([await bad.locator("a").count(), await bad.locator("img").count()], [0, 0], "no link and no broken picture");
    await expect(good.locator('a[href="/good.png"][target="_blank"] img[alt="照片 1"]')).toHaveCount(1);
    await expect(good.getByTestId("vendor-shared-photo-failed")).toHaveCount(0);
    await page.close();
  }
});

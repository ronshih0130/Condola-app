import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Plugin } from "esbuild";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";

// VEN-29-AC4a: a page that was open while the work order was reported. The server refuses the photo, and the sentence takes the
// upload's place, on the case pages and on the job page.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { VendorCasePhotos } from "./src/components/v3/vendor/vendor-case-photos";
  import { VendorDoneForm } from "./src/components/v3/vendor/vendor-done";
  import { TicketPhotoUpload } from "./src/components/ticket-photos";
  import { makeT } from "./src/i18n";
  const query = new URLSearchParams(location.search), locale = query.get("locale"), phase = query.get("phase");
  const messages = { size: "", type: "", heic: "", limit: "", storage: "", generic: "generic", internal: "", over: makeT(locale)("i_vendor_photos_over") };
  const value = { company: "安居物業", closed: false, decision: "accepted", agreedCompletionOn: null, scheduledOn: null, ownerWaitVersion: null, estimates: false, estimate: null, photos: [] };
  createRoot(document.getElementById("root")).render(query.get("page") === "job"
    ? <TicketPhotoUpload ticketId="" label="" chooseLabel="" hint="" allowInternal={false} messages={messages} signPath="/api/vendor-jobs/photos/sign" extra={{ token: "t" }} />
    : query.get("page") === "done" ? <VendorDoneForm locale={locale} token="t" company="安居物業" photos={[]} messages={messages} />
    : <VendorCasePhotos locale={locale} token="t" heading="" phase={phase} value={value} messages={messages} />);
`;
const SENTENCE = {
  "zh-TW": "此工單已回報，無法再新增照片。如需補照片，請聯絡安居物業。",
  en: "This work order has been reported, so no more photos can be added. To add photos, please contact 安居物業.",
} as const;
// The browser part of the page asks the case module only for its small pure helpers; the server around them stays out.
const browserOnly: Plugin = { name: "browser-only", setup(build) {
  build.onResolve({ filter: /^next\/navigation$|\/b105-vendor-case$/ }, args => ({ path: args.path, namespace: "stub" }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: args.path === "next/navigation"
    ? "export const useRouter = () => ({ refresh() {} });" : 'export const vendorCaseStage = () => "open", isApproved = () => false, isReturned = () => false;' }));
} };

test("a photo picked after the report from an earlier page: the sentence stands where the upload was", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser",
    jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` }, plugins: [appReact, browserOnly] });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const asked: string[] = [];
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/api/")) { asked.push(path); return route.fulfill({ status: 400, json: { ok: false, error: "errors.vendorPhotosOver", company: "安居物業" } }); }
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
    if (path === "/page") return route.fulfill({ contentType: "text/html; charset=utf-8", body: '<!doctype html><html><body><div id="root"></div><script>window.process={env:{}}</script><script src="/app.js"></script></body></html>' });
    return route.fulfill({ status: 204, body: "" });
  });
  const picture = { name: "a.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) };
  const over = page.getByTestId("vendor-photos-over"), files = page.locator('input[type="file"]');
  for (const locale of ["zh-TW", "en"] as const) for (const [where, uploads] of [["job", 1], ["photos&phase=before", 1], ["photos&phase=after", 1], ["done", 2]] as const) {
    asked.length = 0;
    await page.goto(`http://127.0.0.1/page?locale=${locale}&page=${where}`);
    await expect(files).toHaveCount(uploads);
    await expect(over).toHaveCount(0);
    await files.first().setInputFiles(picture);
    await expect(over).toHaveText(SENTENCE[locale]);
    await expect(over).toHaveRole("alert");
    await expect(files).toHaveCount(uploads - 1);
    assert.deepEqual(asked, ["/api/vendor-jobs/photos/sign"], "nothing was uploaded");
  }
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";

// MGT-206-AC1: the refusal says that photos and note are kept, so a real browser proves the note, also after a reload.
const PHOTO = "00000000-0000-4000-8000-000000000206", TOKEN = "t".repeat(43), NOTE = "已換墊片，試水兩次沒有再漏。";
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { VendorDoneForm } from "./src/components/v3/vendor/vendor-done";
  createRoot(document.getElementById("root")).render(<div className="v-token-v3"><VendorDoneForm locale="zh-TW" token="${TOKEN}" company="安居物業"
    photos={[{ id: "${PHOTO}", name: "修好.jpg" }]} messages={{ size: "", type: "", heic: "", limit: "" }} /></div>);
`;

test("RV-DONE refused for an estimate: the reason, the note and the photo stay, also after a reload", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact],
    jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const sent: unknown[] = [];
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/vendor-jobs/case-complete") { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 409, json: { status: "rejected_state" } }); }
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
    if (path.startsWith("/v/")) return route.fulfill({ contentType: "text/html; charset=utf-8", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div><script>window.process={env:{}}</script><script src="/app.js"></script></body></html>' });
    return route.fulfill({ status: 204, body: "" });
  });
  await page.goto("http://127.0.0.1/v/x/done");
  const note = page.getByLabel("說明（選填）"), photo = page.getByTestId("vendor-done-tile").getByText("修好.jpg"), refusal = page.getByRole("alert");
  await note.fill(NOTE);
  await page.getByRole("button", { name: "送出完工" }).click();
  await expect(refusal).toHaveText("本案的估價尚未核准，因此無法回報完工。照片與說明都已保留。請聯絡安居物業。");
  await expect(note).toHaveValue(NOTE);
  await expect(photo).toBeVisible();
  assert.equal(sent.length, 1);
  await page.reload();
  await expect(note).toHaveValue(NOTE);
  await expect(photo).toBeVisible();
  await expect(refusal).toHaveCount(0);
  // 取消 is the way back to the job. After the refusal it keeps the note; without one it still drops it.
  const back = async () => { await page.getByRole("link", { name: "取消" }).click(); await page.waitForURL("**/v/" + TOKEN); await page.goto("http://127.0.0.1/v/x/done"); };
  await page.getByRole("button", { name: "送出完工" }).click();
  await expect(refusal).toHaveCount(1);
  await back();
  await expect(note).toHaveValue(NOTE);
  await back();
  await expect(note).toHaveValue("");
});

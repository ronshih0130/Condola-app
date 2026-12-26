import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const entry = `import React from "react"; import { createRoot } from "react-dom/client"; import { HelperSheet } from "./src/components/v3/tenant/helper-sheet";
window.sent = []; window.answers = [];
const messages = { required: "REQUIRED", failed: "FAILED", changed: "CHANGED", retry: "RETRY", size: "SIZE", type: "TYPE", heic: "HEIC", storage: "STORAGE", limit: "LIMIT", uploading: "UPLOADING" };
const action = async data => { window.sent.push([...data.entries()].map(([k, v]) => k + "=" + v)); await new Promise(done => setTimeout(done, 400)); const next = window.answers.shift(); if (next === "throw") throw new Error("lost"); return next ?? { ticketId: "T" }; };
createRoot(document.getElementById("root")).render(<HelperSheet locale="zh-TW" group="G" card="D" text="冷氣不冷" slots={["weekend"]} company="安居物業" requestId="R" back="/liff/sheet/done" messages={messages} action={action} />);`;

test("PLT-78-AC4 in a browser: two quick taps send once, an error keeps the words, and a photo that fails can be sent again without a second repair", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild");
  const js = (await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", plugins: [appReact], jsx: "automatic", tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent" })).outputFiles[0].text;
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 500 } }), uploads: string[] = [];
  let refuse = true, drop = true; let release = () => {}; const held = new Promise<void>(done => { release = done; });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `<div id="root"></div><script src="/a.js"></script>` });
    if (url.pathname === "/a.js") return route.fulfill({ contentType: "text/javascript", body: js });
    uploads.push(url.pathname);
    if (url.pathname.endsWith("/sign") && refuse) await held;
    if (url.pathname.endsWith("/confirm") && drop) { drop = false; return route.abort(); }
    if (url.pathname.endsWith("/sign")) return refuse ? route.fulfill({ status: 500, json: { error: "errors.photoStorage" } }) : route.fulfill({ json: { uploadUrl: "http://127.0.0.1/put", path: "p", uploadToken: "u" } });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("http://127.0.0.1/");
  const send = page.getByRole("button", { name: "送出報修" }), sent = () => page.evaluate(() => (window as unknown as { sent: string[][] }).sent);
  const answers = (list: unknown[]) => page.evaluate(next => { (window as unknown as { answers: unknown[] }).answers = next; }, list);

  // Nothing is sent without a time.
  await page.getByLabel("週末").uncheck(); await send.click(); assert.equal(await page.getByRole("alert").textContent(), "REQUIRED"); assert.deepEqual(await sent(), []);
  await page.getByLabel("平日晚上").check(); await page.locator("textarea").fill("冷氣不冷，會滴水");
  await page.locator("input[type=file]").setInputFiles([{ name: "a.png", mimeType: "image/png", buffer: PNG }, { name: "b.txt", mimeType: "text/plain", buffer: Buffer.from("x") }]);
  await page.getByText("b.txt：TYPE").waitFor(); await page.getByRole("button", { name: "✕ b.txt" }).click();

  // A lost answer, then a closed card: the words and the photo stay.
  for (const [answer, shown] of [["throw", "FAILED"], [{ error: "errors.generic" }, "FAILED"], [{ error: "errors.helperDraftChanged" }, "CHANGED"], [{ error: "errors.required" }, "REQUIRED"]] as const) {
    await answers([answer]); await send.click();
    // Nothing can be changed while it is on its way: it would not be sent.
    assert.deepEqual([await page.locator("textarea").isDisabled(), await page.getByLabel("週末").isDisabled()], [true, true]); await page.getByRole("alert").filter({ hasText: shown }).waitFor();
    assert.equal(await page.locator("textarea").inputValue(), "冷氣不冷，會滴水"); assert.equal(await page.getByText("a.png").count(), 1);
    assert.equal(await page.locator("textarea").isDisabled(), answer === "throw", "without an answer the next try sends the same words and times"); assert.equal(await page.getByLabel("週末").isDisabled(), answer === "throw");
  }
  assert.equal((await sent()).length, 4); assert.deepEqual((await sent())[1], (await sent())[0], "locked fields are sent as well"); assert.deepEqual(uploads, [], "no photo before there is a repair");

  await page.evaluate(() => { const form = document.querySelector("form")!; form.requestSubmit(); form.requestSubmit(); form.requestSubmit(); });
  await page.getByText("報修已送出").waitFor();
  // Said while the photo is still on its way; nobody is sent back to the group before that ends.
  assert.equal(await page.getByText("UPLOADING").count(), 1); assert.equal(await page.getByRole("link", { name: "回到群組" }).count(), 0); assert.equal(await page.getByRole("link", { name: "查看報修" }).count(), 0);
  release(); await page.getByRole("alert").waitFor();
  const all = await sent(); assert.equal(all.length, 5, "three taps, one more request");
  assert.deepEqual(all[4], ["group=G", "card=D", "requestId=R", "what=冷氣不冷，會滴水", "slots=weekday_evening"]);
  assert.match((await page.getByRole("alert").textContent())!, /a\.png：STORAGE/);
  // Stored, but the confirmation is lost: the next try confirms the same photo and does not store another.
  refuse = false; await page.getByRole("button", { name: "RETRY" }).click(); await page.waitForFunction(() => !document.body.textContent!.includes("UPLOADING"));
  await page.getByRole("button", { name: "RETRY" }).click(); await page.getByRole("link", { name: "回到群組" }).waitFor(); await page.getByRole("alert").waitFor({ state: "detached" });
  assert.deepEqual(uploads, ["/api/tickets/photos/sign", "/api/tickets/photos/sign", "/put", "/api/tickets/photos/confirm", "/api/tickets/photos/confirm"]); assert.equal((await sent()).length, 5);
  assert.equal(await page.getByRole("link", { name: "回到群組" }).getAttribute("href"), "/liff/sheet/done");
  assert.equal(await page.getByRole("link", { name: "查看報修" }).getAttribute("href"), "/t/repair?id=T");
});

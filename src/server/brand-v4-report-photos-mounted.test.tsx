import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const entry = `import React from "react"; import { createRoot } from "react-dom/client"; import { NewRepairVisitFormV4 } from "./src/components/v4/repair-new"; import { repairDraft } from "./src/server/b088-visit-rules";
window.sent = []; window.answers = [];
const photo = { add: "ADD", remove: "REMOVE", uploading: "UPLOADING", sent: "SENT", retry: "AGAIN", view: "VIEW", size: "SIZE", type: "TYPE", heic: "HEIC", storage: "STORAGE", limit: "LIMIT" };
const words = { heading: "H", short: "TITLE", detail: "DETAIL", titlePlaceholder: "", missingTitle: "MISSING", visitLabel: "V", home: "HOME", slotsLabel: "SLOTS", slots: [{ value: "weekend", label: "WEEKEND" }], nobodyHome: "N", submit: "SEND", retry: "RETRY", required: "REQUIRED", saveFailed: "FAILED", refused: {}, photo };
const action = async (before, data) => { window.sent.push([...data.entries()].map(([k, v]) => k + "=" + v)); await new Promise(done => setTimeout(done, 200)); const next = window.answers.shift(); if (next === "throw") throw new Error("offline");
  return { draft: repairDraft(data), attempt: (before?.attempt ?? 0) + 1, ...next }; };
createRoot(document.getElementById("root")).render(<NewRepairVisitFormV4 leaseId="L" fromHelper={false} requestId="R" action={action} words={words} />);`;

test("photos with a 4.0 report, in a browser: sent after the repair exists, one repair however often it is pressed, only a failed photo is sent again", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild");
  const js = (await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", plugins: [appReact], jsx: "automatic", tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent" })).outputFiles[0].text;
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } }), uploads: string[] = [];
  let refuse = true;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `<div id="root"></div><script src="/a.js"></script>` });
    if (url.pathname === "/a.js") return route.fulfill({ contentType: "text/javascript", body: js });
    if (url.pathname === "/t/repair") return route.fulfill({ contentType: "text/html", body: "THE REPAIR" });
    const name = route.request().method() === "POST" ? (route.request().postDataJSON() as { fileName: string }).fileName : "";
    uploads.push(`${url.pathname.split("/").pop()} ${name}`.trim());
    if (url.pathname.endsWith("/sign")) return refuse && name === "b.png" ? route.fulfill({ status: 500, json: { error: "errors.photoStorage" } }) : route.fulfill({ json: { uploadUrl: "http://127.0.0.1/put", path: "p", uploadToken: "u" } });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("http://127.0.0.1/");
  const sent = () => page.evaluate(() => (window as unknown as { sent: string[][] }).sent);
  const answers = (list: unknown[]) => page.evaluate(next => { (window as unknown as { answers: unknown[] }).answers = next; }, list);
  const send = page.getByTestId("submit-repair"), files = page.locator("input[type=file]");
  const file = (name: string, mimeType = "image/png") => ({ name, mimeType, buffer: mimeType === "image/png" ? PNG : Buffer.from("x") });

  await page.getByLabel("TITLE").fill("冷氣不冷"); await page.getByLabel("WEEKEND").check();
  await files.setInputFiles([file("a.png"), file("b.png"), file("c.txt", "text/plain")]);
  await page.getByText("TYPE").waitFor(); await page.getByRole("button", { name: "REMOVE c.txt" }).click();
  await files.setInputFiles(Array.from({ length: 7 }, (_, n) => file(`more${n}.png`)));
  await page.getByText("LIMIT").waitFor(); await files.waitFor({ state: "detached" }); // eight photos: no room for another
  for (let n = 0; n < 6; n++) await page.getByRole("button", { name: `REMOVE more${n}.png` }).click();

  // Not saved, then no answer at all: words, times, photos and the request id stay, and nothing was uploaded.
  for (const answer of [{ error: "errors.generic" }, "throw"]) {
    await answers([answer]); await send.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="submit-repair"]')?.textContent === "RETRY" && !document.querySelector<HTMLButtonElement>('[data-testid="submit-repair"]')!.disabled);
    assert.equal(await page.getByLabel("TITLE").inputValue(), "冷氣不冷"); assert.equal(await page.getByText("a.png").count(), 1); assert.deepEqual(uploads, []);
    assert.equal(await page.getByLabel("TITLE").isDisabled(), answer === "throw", "it may have been saved: the next try sends the same words");
  }
  const before = (await sent()).length; assert.equal(before, 2);
  assert.deepEqual((await sent()).map(form => form.includes("again=1")), [false, true]);
  assert.ok((await sent()).every(form => form.includes("requestId=R") && form.includes("photos=1") && form.includes("slots=weekend")));

  await answers([{ error: "", sent: { id: "T", href: "/t/repair?done=1&id=T" } }]);
  await page.evaluate(() => { const button = document.querySelector<HTMLButtonElement>('[data-testid="submit-repair"]')!; button.click(); button.click(); });
  await page.getByText("SENT").waitFor(); await page.getByTestId("repair-new-photos-retry").waitFor();
  const last = (await sent()).slice(before); assert.equal(last.length, 1, "two taps in one moment, one request");
  for (const value of ["requestId=R", "again=1", "title=冷氣不冷", "slots=weekend"]) assert.ok(last[0].includes(value), value);
  assert.equal(await page.evaluate(() => location.pathname + location.search), "/t/repair?done=1&id=T", "a reload shows the repair");
  assert.match((await page.getByRole("alert").textContent())!, /b\.png.*STORAGE/); assert.doesNotMatch((await page.getByRole("alert").textContent())!, /a\.png/);
  assert.equal(await page.getByRole("link", { name: "VIEW" }).getAttribute("href"), "/t/repair?done=1&id=T");
  assert.deepEqual(uploads, ["sign a.png", "put", "confirm a.png", "sign b.png"]);
  refuse = false; await page.getByTestId("repair-new-photos-retry").click();
  await page.getByText("THE REPAIR").waitFor();
  assert.deepEqual(uploads.slice(4), ["sign b.png", "put", "confirm b.png"], "only the photo that failed");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

const entry = `import React from "react"; import { createRoot } from "react-dom/client"; import { NotificationSettingsV4 } from "./src/components/v4/notification-settings";
createRoot(document.getElementById("root")).render(<div className="b4"><div className="b4-region"><section className="b4-notifications"><NotificationSettingsV4 locale="zh-TW" persona="owner" orgId="O" lineHref="/line" close="關閉" /></section></div></div>);`;

test("LINE／Email 通知 in 4.0, in a browser: the row says whether LINE is connected, a choice is saved once, a failed save goes back", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild");
  const js = (await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", plugins: [appReact], jsx: "automatic", tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent" })).outputFiles[0].text;
  const css = ["tokens", "components", "shell"].map(name => readFileSync(`public/brand/v4/${name}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } }), saves: string[] = [];
  let fail = false; const prefs: Record<string, boolean> = { handoffAction: true, handoffResult: true };
  await page.route("**/*", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: `<html data-brand="v2" data-brand-v3 data-brand-v4><style>${css}</style><div id="root"></div><script src="/a.js"></script></html>` });
    if (path === "/a.js") return route.fulfill({ contentType: "text/javascript", body: js });
    assert.deepEqual([request.headers()["x-notification-persona"], request.headers()["x-notification-org"]], ["owner", "O"]);
    if (path.endsWith("/channels")) return route.fulfill({ json: { email: `${"long-address".repeat(5)}@example.test`, phone: null, company: "示範", line: "unlinked", friendId: null } });
    if (request.method() === "PATCH") { saves.push(request.postData() ?? ""); await new Promise(done => setTimeout(done, 150)); if (fail) return route.fulfill({ status: 500, json: {} }); Object.assign(prefs, request.postDataJSON()); }
    return route.fulfill({ json: prefs });
  });
  await page.goto("http://127.0.0.1/");
  const row = page.getByTestId("b4-noti-settings"), panel = page.getByRole("dialog", { name: "LINE／Email 通知" });
  await row.getByText("LINE 未綁定").waitFor(); assert.equal(await panel.count(), 0);
  await row.click(); await panel.waitFor();
  const result = panel.getByLabel("有結果了");
  await result.evaluate((box: HTMLInputElement) => { box.click(); box.click(); });
  await page.waitForFunction(() => !document.querySelector('input[aria-disabled="true"]'));
  assert.deepEqual(saves, ['{"handoffResult":false}'], "two taps in one moment, one save"); assert.equal(await result.isChecked(), false);
  assert.equal(await panel.evaluate(box => box.scrollWidth > box.clientWidth), false, "a long address wraps");
  fail = true; await panel.getByText("我處理過的事有結果時").click(); await panel.getByText("沒有存成功，請再試一次。").waitFor();
  assert.equal(await result.isChecked(), false); assert.equal(saves.length, 2);
  assert.equal(await panel.getByRole("link", { name: "綁定" }).getAttribute("href"), "/line");
  await page.keyboard.press("Escape"); await panel.waitFor({ state: "hidden" });
  assert.equal(await row.evaluate(button => document.activeElement === button), true, "the focus returns to the row");
});

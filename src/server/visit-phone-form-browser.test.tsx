import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";

// MGT-205-AC13 mounted: the real form in a local headless browser. Only the server's answer is stubbed.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { PhoneAgreementDialog } from "./src/components/v3/vendor/vendor-visit-phone";
  window.mount = props => createRoot(document.getElementById("root")).render(<main className="main" style={{ padding: 16 }}>
    <section className="card pad b095-manager-visit"><h2>來訪</h2><PhoneAgreementDialog {...props} /></section></main>);
`;
type W = { mount: (props: unknown) => void };
const C1 = "0f0e0d0c-0b0a-4909-8807-060504030201", C2 = "1f0e0d0c-0b0a-4909-8807-060504030202", TICKET = "2f0e0d0c-0b0a-4909-8807-060504030203";
const refused = { no_version: "等師傅送出估價，之後才能約到場時間。", work_not_allowed: "估價核准後才能約到場時間。", link: "廠商的連結已失效，要重新分享或重新派工。",
  unshared: "尚未把連結傳給廠商。請先確認分享內容。", undecided: "示範廠商尚未接單。接單後才能約到場時間。", declined: "廠商未接此案。" };
const props = { scope: { type: "staff", ticketId: TICKET }, timezone: "Asia/Taipei", slots: [], nowIso: "2026-12-22T04:00:00.000Z", subject: "漏水・示範廠商", prefill: { day: "2026-12-26", time: "10:00" },
  ask: { tenants: [{ contactId: C1, name: "第一位租客" }, { contactId: C2, name: "第二位租客" }], kinds: [{ kind: "weekday_day", label: "平日白天" }, { kind: "weekday_evening", label: "平日晚上" }, { kind: "weekend", label: "週末" }],
    which: "你與哪一位租客確認？", when: "方便的時段（可以多選）", refused, changed: "狀態已變更，請重新整理。", failed: "沒有存成功，請再試一次。" } };

test("MGT-205-AC13 mounted: the form asks, saves once, and stays open with what was entered when something changed meanwhile", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const css = ["src/app/tokens.css", "src/app/globals.css", "public/brand/v2/theme.css", "public/brand/v3/data-tokens.css", "public/brand/v3/theme.css", "public/brand/v3/ticket-visit.css"]
    .map(path => readFileSync(path, "utf8").replace(/@import[^;]+;/g, "")).join("\n");
  const page = await browser.newPage({ viewport: { width: 390, height: 1200 } });
  const sent: Record<string, unknown>[] = [], replies: { status: string; reason?: string }[] = [];
  let loads = 0;
  await page.route("**/*", route => {
    if (route.request().url().endsWith("/api/repair-visit-phone")) {
      sent.push(route.request().postDataJSON()); const reply = replies.shift()!;
      return route.fulfill({ status: reply.status === "recorded" ? 200 : 409, contentType: "application/json", body: JSON.stringify(reply) });
    }
    if (route.request().isNavigationRequest()) loads++;
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><body><div id="root"></div></body></html>' });
  });
  await page.goto("http://127.0.0.1/m/tickets/x");
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(p => (window as unknown as W).mount(p), props);
  const shot = async (name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };

  await page.getByRole("button", { name: "記下電話約好的時間" }).click();
  const form = page.getByTestId("b095-phone-dialog"), save = form.getByRole("button", { name: "記下這個時間" }), button = (name: string) => form.getByRole("button", { name, exact: true });
  const chosen = () => form.locator('[aria-pressed="true"]').allTextContents();
  assert.deepEqual(await form.locator("legend").allTextContents(), ["你與哪一位租客確認？", "選日期", "選時間", "方便的時段（可以多選）"]);
  assert.deepEqual(await chosen(), ["12/26（六）", "10:00"], "the visit that stands, and nothing else");
  await expect(form.getByRole("checkbox")).not.toBeChecked();
  await shot("visit-phone-open");
  // Each of the three is needed: who, when that tenant is home, and that it was said.
  await form.getByRole("checkbox").check(); await expect(save).toBeDisabled();
  await button("週末").click(); await expect(save).toBeDisabled();
  await button("第二位租客").click(); await expect(form.getByRole("checkbox")).not.toBeChecked(); await expect(save).toBeDisabled();
  await form.getByRole("checkbox").check(); await expect(save).toBeEnabled();
  await button("週末").click(); await expect(save).toBeDisabled();
  await button("週末").click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "nothing to scroll sideways on a phone");

  // While the form was open: the tenant moved out, the vendor gave the job back, the rest of what the page would have said.
  const entered = ["第二位租客", "12/26（六）", "10:00", "週末"];
  for (const [reply, line] of [[{ status: "rejected_conflict" }, "狀態已變更，請重新整理。"], [{ status: "rejected_closed" }, "狀態已變更，請重新整理。"], [{ status: "rejected_state", reason: "declined" }, "廠商未接此案。"],
    ...Object.entries(refused).map(([reason, text]) => [{ status: "rejected_state", reason }, text] as const), [{ status: "rejected_invalid" }, "請再確認日期和時間。"]] as const) {
    replies.push(reply); await save.click();
    await expect(form.getByRole("alert")).toHaveText(line);
    assert.deepEqual(await chosen(), entered, line); await expect(form.getByRole("checkbox")).toBeChecked();
    if (line === "狀態已變更，請重新整理。") await shot("visit-phone-changed");
  }
  assert.equal(loads, 1, "the page didn't reload under the form");
  const ids = new Set(sent.map(s => s.requestId));
  assert.equal(ids.size, sent.length, "each refused save is over; the next one is a new save");
  replies.push({ status: "recorded" }); await save.click();
  await expect.poll(() => loads).toBe(2);
  assert.deepEqual({ ...sent.at(-1), requestId: null }, { ticketId: TICKET, start: "2026-12-26T02:00:00.000Z", confirmed: true, answer: { contactId: C2, slots: ["weekend"] }, requestId: null });
});

test("Design 2026-12-24 mounted: the form for a tenant who has answered also stays with what was entered when it is refused", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const replies: { status: string; reason?: string }[] = []; let loads = 0;
  await page.route("**/*", route => {
    if (route.request().url().endsWith("/api/repair-visit-phone")) { const reply = replies.shift()!;
      return route.fulfill({ status: reply.status === "recorded" ? 200 : 409, contentType: "application/json", body: JSON.stringify(reply) }); }
    if (route.request().isNavigationRequest()) loads++;
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' });
  });
  await page.goto("http://127.0.0.1/m/tickets/x");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const { ask, ...rest } = props;
  await page.evaluate(p => (window as unknown as W).mount(p), { ...rest, slots: ["weekend"], words: { refused: ask.refused, changed: ask.changed, failed: ask.failed } });
  await page.getByRole("button", { name: "記下電話約好的時間" }).click();
  const form = page.getByTestId("b095-phone-dialog"), save = form.getByRole("button", { name: "記下這個時間" });
  await form.getByRole("checkbox").check();
  const chosen = await form.locator('[aria-pressed="true"]').allTextContents();
  assert.deepEqual(chosen, ["12/26（六）", "10:00"]);
  for (const [reply, line] of [[{ status: "rejected_state" }, "狀態已變更，請重新整理。"], [{ status: "rejected_closed" }, "狀態已變更，請重新整理。"], [{ status: "rejected_invalid" }, "請再確認日期和時間。"]] as const) {
    replies.push(reply); await save.click();
    await expect(form.getByRole("alert")).toHaveText(line);
    assert.deepEqual(await form.locator('[aria-pressed="true"]').allTextContents(), chosen); await expect(form.getByRole("checkbox")).toBeChecked();
  }
  assert.equal(loads, 1, "the page didn't reload under the form");
  replies.push({ status: "recorded" }); await save.click();
  await expect.poll(() => loads).toBe(2);
});

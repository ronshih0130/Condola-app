import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import type { MoveOutFacts } from "@/lib/move-out-date";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

// Brand 4.0 登記搬離日 (wave6 x-day*): the real panel around 3.0's real form state. Only the server action, the link and the router are stubbed.
const LEASE = "00000000-0000-4000-8000-000000000202", KEY = "00000000-0000-4000-8000-000000000203", OTHER = "00000000-0000-4000-8000-000000000204";
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { MoveOutDayV4 } from "./src/components/v4/move-out-day";
  window.calls = []; window.pushed = [];
  const action = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
  window.mount = facts => createRoot(document.getElementById("root")).render(
    <div className="b4"><div className="b4-region"><MoveOutDayV4 leaseId="${LEASE}" idempotencyKey="${KEY}" action={action} facts={facts} settlementOn /></div></div>);
`;
type W = { calls: { input: Record<string, unknown>; resolve: (v: unknown) => void }[]; pushed: string[]; mount: (facts: unknown) => void };
const base: MoveOutFacts = { version: "v1", today: "2026-12-22", startDate: "2026-03-15", endDate: "2027-03-14", ended: false, day: null, planned: null, tenantNotice: false, blocked: null,
  monthly: true, fullBill: true, electricity: true, electricityTo: "2026-11-30", billable: true, dueDay: 5, covers: [{ from: "2026-12-01", to: "2026-12-31", state: "unpaid" }], deadMonths: [], unpaid: 1, tenantTold: true, reminders: false, stopBills: false, autoEnds: true, nextLease: false };

test("4.0 登記搬離日: a panel that says what happens, keeps what was typed, and stays while it saves", { timeout: 180000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome for the mounted panel test"); return; }
  const { build } = await import("esbuild");
  const { expect } = await import("@playwright/test");
  const stubs: Record<string, string> = {
    link: "import React from 'react'; export default ({ href, className, children }) => React.createElement('a', { href, className }, children);",
    router: "export const useRouter = () => ({ push: to => window.pushed.push(to) });",
  };
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "router", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js", resolveDir: process.cwd() }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /pg_advisory|mgt202_notify/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const css = ["tokens", "components", "shell"].map(name => `<link rel="stylesheet" href="/brand/v4/${name}.css">`).join("");
  const open = async (over: Partial<MoveOutFacts> = {}) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.route("**/*", route => {
      const file = `public${new URL(route.request().url()).pathname}`;
      if (file.endsWith(".css") && existsSync(file)) return route.fulfill({ contentType: "text/css", body: readFileSync(file, "utf8") });
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3 data-brand-v4><head>${css}</head><body><div id="root"></div></body></html>` });
    });
    await page.goto("http://127.0.0.1/m/leases/x?edit=moveout");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(facts => (window as unknown as W).mount(facts), { ...base, ...over });
    return page;
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const calls = (page: Page) => page.evaluate(() => (window as unknown as W).calls.map(c => c.input));
  const pushed = (page: Page) => page.evaluate(() => (window as unknown as W).pushed);
  const answer = (page: Page, at: number, value: unknown) => page.evaluate(([i, v]) => (window as unknown as W).calls[i as number].resolve(v), [at, value] as const);
  const save = (page: Page) => page.getByRole("button", { name: "儲存搬離日" }), day = (page: Page) => page.getByLabel("搬離日", { exact: true });
  const effects = (page: Page) => page.getByTestId("mgt202-effects").locator("li"), dialog = (page: Page) => page.getByRole("dialog");

  await t.test("a first day: the consequences in 3.0's order, a wrong day under its field, one save", async () => {
    const page = await open();
    await expect(page.getByRole("heading", { name: "登記搬離日" })).toBeVisible();
    await expect(page.getByText("填寫租客實際搬離或預定搬離的日期。此處不會結算押金。")).toBeVisible();
    assert.equal(await page.evaluate(() => document.querySelector("dialog")!.matches(":modal")), true);
    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole("button", { name: "租客沒有搬離" })).toHaveCount(0);
    await day(page).fill("2026-03-01");
    await save(page).click();
    await expect(page.getByRole("alert")).toHaveText("搬離日不能早於起租日。");
    await expect(day(page)).toBeFocused();
    assert.deepEqual(await calls(page), []);
    await day(page).fill("2026-12-31");
    await expect(effects(page)).toHaveText(["12 月的帳單已以整月開立，不會更動。之後不再開立帳單。", "12 月的電費不會列入這張帳單，請在退租結算處理。",
      "租客還有 1 張帳單未繳。租約結束後，已加入的租客仍可在租多啦回報繳款。", "儲存後，已加入的租客會在租多啦收到通知。", "新租約最早可從 2027/1/1 起租。"]);
    await page.getByLabel("備註（選填）").fill("電話確認");
    await save(page).click();
    await expect(save(page)).toBeDisabled();
    // A browser asks only once before Esc closes a dialog: while it saves, the panel comes back.
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    await expect(dialog(page)).toBeVisible();
    assert.deepEqual(await pushed(page), []);
    await answer(page, 0, { state: "failed", error: "" });
    await expect(page.getByRole("alert")).toHaveText("沒有存成功，請再試一次。");
    await expect(page.getByLabel("備註（選填）")).toHaveValue("電話確認");
    await save(page).click();
    await expect.poll(async () => (await calls(page)).length).toBe(2);
    const sent = { leaseId: LEASE, version: "v1", day: "2026-12-31", reason: "電話確認", idempotencyKey: KEY };
    assert.deepEqual(await calls(page), [sent, sent]);
    await answer(page, 1, { state: "saved", day: "2026-12-31" });
    await expect(page).toHaveURL(`http://127.0.0.1/m/leases/${LEASE}?saved=moveout#lease-terms`);
    await page.close();
  });

  await t.test("correcting: the next lease is named under the day with its link below; a settlement sent meanwhile ends it", async () => {
    const page = await open({ day: "2026-12-31" });
    await expect(page.getByRole("heading", { name: "更正搬離日" })).toBeVisible();
    await day(page).fill("2027-01-15");
    await expect(save(page)).toBeDisabled();
    await page.getByLabel("更正原因（必填）").fill("租客延後兩週搬離。");
    await save(page).click();
    await answer(page, 0, { state: "overlap", leaseId: OTHER, startDate: "2027-01-01", endDate: "2027-12-31", signed: true });
    await expect(page.getByRole("alert")).toHaveText("下一份租約已簽署，並從 2027/1/1 開始，因此搬離日須早於這一天。租客多住的天數，請自行與租客結清。");
    await expect(page.getByRole("alert")).toBeFocused();
    await expect(day(page)).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("link", { name: "查看下一份租約" })).toHaveAttribute("href", `/m/leases/${OTHER}`);
    await expect(effects(page)).toHaveCount(0);
    await day(page).fill("2026-12-30");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(effects(page)).not.toHaveCount(0);
    await save(page).click();
    await expect.poll(async () => (await calls(page)).length).toBe(2);
    await answer(page, 1, { state: "stale", facts: { ...base, version: "v2", day: "2026-12-31", blocked: { by: "settlement" } } });
    await expect(page.getByRole("alert")).toHaveText("退租結算已送出，因此無法更改搬離日。");
    await expect(save(page)).toBeDisabled();
    await page.close();
  });

  await t.test("the tenant stays: a question of its own, 取消 goes back to the day, and the reason is kept", async () => {
    const page = await open({ day: "2026-12-31" });
    await page.getByLabel("更正原因（必填）").fill("租客決定續住。");
    await page.getByRole("button", { name: "租客沒有搬離" }).click();
    await expect(page.getByRole("heading", { name: "移除搬離日？" })).toBeFocused();
    await expect(page.getByText("之後的月份會繼續開立帳單。")).toBeVisible();
    await page.getByRole("button", { name: "取消" }).click();
    await expect(day(page)).toHaveValue("2026-12-31");
    await day(page).fill("2026-12-20");
    const said = await effects(page).allTextContents();
    assert.ok(said.length > 1);
    await page.getByRole("button", { name: "租客沒有搬離" }).click();
    await page.getByRole("button", { name: "移除搬離日" }).click();
    await expect.poll(async () => (await calls(page)).length).toBe(1);
    assert.deepEqual([(await calls(page))[0].day, (await calls(page))[0].reason], [null, "租客決定續住。"]);
    await answer(page, 0, { state: "overlap", leaseId: OTHER, startDate: "2027-07-01", endDate: "2028-06-30", signed: true });
    await expect(page.getByRole("alert")).toHaveText("下一份租約從 2027/7/1 開始，因此不能移除搬離日。請先處理下一份租約。");
    await expect(page.getByRole("link", { name: "查看下一份租約" })).toHaveAttribute("href", `/m/leases/${OTHER}`);
    // Back at the day: the refused removal says nothing about it, and what the day does is listed again.
    await page.getByRole("button", { name: "取消" }).click();
    await expect(day(page)).toHaveValue("2026-12-20");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(day(page)).not.toHaveAttribute("aria-invalid", "true");
    await expect(effects(page)).toHaveText(said);
    await page.close();
  });

  await t.test("the tenant's own notice still stands: removing the day says so; Esc and 取消 leave for the lease", async () => {
    const page = await open({ day: "2026-12-31", planned: "2026-12-20", tenantNotice: true });
    await page.getByRole("button", { name: "租客沒有搬離" }).click();
    await expect(page.getByText("租客的退租通知仍然有效，預定 2026/12/20 搬離。")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect.poll(() => pushed(page)).toEqual([`/m/leases/${LEASE}`]);
    await page.close();
  });
});

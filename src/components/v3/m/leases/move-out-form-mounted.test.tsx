import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import type { MoveOutFacts } from "@/lib/move-out-date";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

// MGT-202 mounted: the real form in a local headless browser. Only the server action and the link are stubbed.
const LEASE = "00000000-0000-4000-8000-000000000202", KEY = "00000000-0000-4000-8000-000000000203", OTHER = "00000000-0000-4000-8000-000000000204";
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { MoveOutForm } from "./src/components/v3/m/leases/move-out-form";
  window.calls = [];
  const action = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
  window.mount = (facts, settlementOn = false) => createRoot(document.getElementById("root")).render(
    <section className="v3-lease-card"><MoveOutForm leaseId="${LEASE}" idempotencyKey="${KEY}" action={action} facts={facts} settlementOn={settlementOn} /></section>);
`;
type W = { calls: { input: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }[]; mount: (facts: unknown, settlementOn?: boolean) => void };
const base: MoveOutFacts = { version: "v1", today: "2026-12-22", startDate: "2026-01-10", endDate: "2027-06-30", ended: false, day: null, planned: null, tenantNotice: false, blocked: null,
  monthly: true, fullBill: true, electricity: true, electricityTo: null, billable: true, dueDay: 5, covers: [], deadMonths: [], unpaid: 0, tenantTold: true, reminders: false, stopBills: false, autoEnds: true, nextLease: false };

test("MGT-202 form mounted: names the bills while typing, keeps what was typed in every refusal, corrects and removes with a reason", { timeout: 180000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome for the mounted form test"); return; }
  const { build } = await import("esbuild");
  const { expect } = await import("@playwright/test");
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export default ({ href, className, children }) => React.createElement('a', { href, className }, children);", loader: "js", resolveDir: process.cwd() }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /pg_advisory|mgt202_notify/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (over: Partial<MoveOutFacts> = {}, settlementOn = false) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.route("**/*", route => {
      const file = `public${new URL(route.request().url()).pathname}`;
      if (file.endsWith(".css") && existsSync(file)) return route.fulfill({ contentType: "text/css", body: readFileSync(file, "utf8") });
      return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><head><link rel="stylesheet" href="/brand/v3/lease-page.css"></head><body><div id="root"></div></body></html>' });
    });
    await page.goto("http://127.0.0.1/m/leases/x?edit=moveout");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(([facts, on]) => (window as unknown as W).mount(facts, on), [{ ...base, ...over }, settlementOn] as const);
    return page;
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const calls = (page: Page) => page.evaluate(() => (window as unknown as W).calls.map(c => c.input));
  const answer = (page: Page, at: number, value: unknown) => page.evaluate(([i, v]) => (window as unknown as W).calls[i as number].resolve(v), [at, value] as const);
  const save = (page: Page) => page.getByRole("button", { name: "儲存搬離日" }), effects = (page: Page) => page.getByTestId("mgt202-effects").locator("p");
  const told = "儲存後，已加入的租客會在租多啦收到通知。",
    free = (from: string) => `新租約最早可從 ${from} 起租。`; // Spec-Change: MGT-202-AC5b — in place of the sentence that the room stays taken up to the end date.

  await t.test("first record: nothing is said before a day is chosen; a wrong day stays and is named; one press, one save", async () => {
    const page = await open();
    await expect(page.getByText("填寫租客實際搬離或預定搬離的日期。此處不會結算押金。")).toBeVisible();
    await expect(save(page)).toBeDisabled();
    await expect(effects(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "租客沒有搬離" })).toHaveCount(0);
    await page.getByLabel("搬離日", { exact: true }).fill("2026-01-09");
    await page.getByLabel("備註（選填）").fill("電話確認");
    await expect(effects(page)).toHaveCount(0);
    await save(page).click();
    await expect(page.getByRole("alert")).toHaveText("搬離日不能早於起租日。");
    await expect(page.getByLabel("搬離日", { exact: true })).toBeFocused();
    await page.getByLabel("搬離日", { exact: true }).fill("2029-12-15");
    await save(page).click();
    await expect(page.getByRole("alert")).toHaveText("搬離日距今超過兩年，請確認年份。");
    assert.deepEqual(await calls(page), []);
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-15");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(effects(page)).toHaveText(["12 月的帳單會計算到 2026-12-15，之後不再開立帳單。", "12 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。", told, free("2026-12-16")]);
    await save(page).click();
    await expect(save(page)).toBeDisabled();
    await answer(page, 0, { state: "failed", error: "" });
    await expect(page.getByRole("alert")).toHaveText("沒有存成功，請再試一次。");
    await expect(page.getByLabel("備註（選填）")).toHaveValue("電話確認");
    await save(page).click();
    await expect.poll(async () => (await calls(page)).length).toBe(2);
    const sent = { leaseId: LEASE, version: "v1", day: "2026-12-15", reason: "電話確認", idempotencyKey: KEY };
    assert.deepEqual(await calls(page), [sent, sent]);
    await answer(page, 1, { state: "saved", day: "2026-12-15" });
    await expect(page).toHaveURL(`http://127.0.0.1/m/leases/${LEASE}?saved=moveout#lease-terms`);
    await page.close();
  });

  await t.test("a bill made meanwhile: the form says so, names the bill now, keeps the day and saves again under a new key", async () => {
    const page = await open({ planned: "2026-12-20" });
    await expect(page.getByTestId("mgt202-notice")).toHaveText("已有退租通知，預定 2026-12-20 搬離。請填寫實際搬離的日期。");
    await expect(page.getByLabel("搬離日", { exact: true })).toHaveValue("2026-12-20");
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-18");
    await save(page).click();
    await answer(page, 0, { state: "stale", facts: { ...base, version: "v2", planned: "2026-12-20", covers: [{ from: "2026-12-01", to: "2026-12-31", state: "unpaid" }], unpaid: 1 } });
    await expect(page.getByRole("alert")).toHaveText("這份租約或帳單剛才有變動，因此尚未儲存。請確認目前的內容後，再重新修改。");
    await expect(page.getByLabel("搬離日", { exact: true })).toHaveValue("2026-12-18");
    await expect(effects(page)).toHaveText(["12 月的帳單已以整月開立，不會更動。之後不再開立帳單。", "11、12 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。", "如需退還差額，請自行與租客結清，目前無法在租多啦記錄。",
      "租客還有 1 張帳單未繳。租約結束後，已加入的租客仍可在租多啦回報繳款。", told, free("2026-12-19")]);
    // Another lease has these days: named with a link, and the day stays.
    await save(page).click();
    await expect.poll(async () => (await calls(page)).length).toBe(2);
    await answer(page, 1, { state: "overlap", leaseId: OTHER, startDate: "2026-12-15", endDate: "2027-12-14", signed: false });
    // Spec-Change: MGT-202-AC5b — a lease that follows is named by its start; the sentence of before stays for one that began earlier.
    await expect(page.getByRole("alert")).toHaveText("下一份租約從 2026-12-15 開始，搬離日須早於這一天。如租客延後搬離，請先取消下一份租約，再以新的起租日重新建立。 查看下一份租約");
    await expect(page.getByRole("link", { name: "查看下一份租約" })).toHaveAttribute("href", `/m/leases/${OTHER}`);
    await expect(page.getByLabel("搬離日", { exact: true })).toHaveValue("2026-12-18");
    await save(page).click();
    await expect.poll(async () => (await calls(page)).length).toBe(3);
    const again = (await calls(page))[1];
    assert.deepEqual([again.version, again.day], ["v2", "2026-12-18"]);
    assert.notEqual(again.idempotencyKey, KEY);
    // A settlement sent meanwhile ends it: the sentence stands and nothing more can be saved.
    await answer(page, 2, { state: "stale", facts: { ...base, version: "v3", blocked: { by: "settlement" } } });
    await expect(page.getByRole("alert")).toHaveText("退租結算已送出，因此無法更改搬離日。");
    await expect(save(page)).toBeDisabled();
    await page.close();
  });

  await t.test("correcting and removing need a reason; the bill made with the first day and the days after it are named", async () => {
    const page = await open({ day: "2026-12-10", covers: [{ from: "2026-12-01", to: "2026-12-10", state: "paid" }], tenantTold: false });
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-20");
    await expect(effects(page)).toHaveText(["12 月的帳單已依原本的搬離日計算，不會更動。", "11、12 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。", "2026-12-11 至 2026-12-20 的租金不會另外開立帳單，請自行與租客結清。", free("2026-12-21")]);
    await expect(save(page)).toBeDisabled();
    await page.getByLabel("更正原因（必填）").fill("日期填錯");
    await expect(save(page)).toBeEnabled();
    await page.getByRole("button", { name: "租客沒有搬離" }).click();
    await expect(page.getByText("移除搬離日？之後的月份會繼續開立帳單。")).toBeFocused();
    await expect(effects(page)).toHaveText(["12 月的帳單已依原本的搬離日計算，不會更動。", "2026-12-11 至 2026-12-31 的租金不會另外開立帳單，請自行與租客結清。"]);
    await expect(page.getByLabel("更正原因（必填）")).toHaveValue("日期填錯");
    await page.getByRole("button", { name: "取消" }).click();
    await expect(page.getByLabel("搬離日", { exact: true })).toHaveValue("2026-12-20");
    await page.getByRole("button", { name: "租客沒有搬離" }).click();
    await page.getByRole("button", { name: "移除搬離日" }).click();
    assert.equal((await calls(page))[0].day, null);
    // Without a day the lease would run into the next one: named with a link, the reason stays and nothing is removed.
    await answer(page, 0, { state: "overlap", leaseId: OTHER, startDate: "2027-07-01", endDate: "2028-06-30", signed: true });
    // Spec-Change: MGT-202-AC5b — the sentence says the date can't be removed, and why.
    await expect(page.getByRole("alert")).toHaveText("下一份租約從 2027-07-01 開始，因此不能移除搬離日。請先處理下一份租約。 查看下一份租約");
    await expect(page.getByRole("link", { name: "查看下一份租約" })).toHaveAttribute("href", `/m/leases/${OTHER}`);
    await expect(page.getByLabel("更正原因（必填）")).toHaveValue("日期填錯");
    await page.getByRole("button", { name: "移除搬離日" }).click();
    await expect.poll(async () => (await calls(page)).length).toBe(2);
    await answer(page, 1, { state: "saved", day: null });
    await expect(page).toHaveURL(`http://127.0.0.1/m/leases/${LEASE}?saved=moveout-removed#lease-terms`);
    await page.close();
  });

  await t.test("MGT-170-AC8: with 退租結算 on, the electricity goes there, also after a refusal brought newer facts", async () => {
    const page = await open({}, true), words = "12 月的電費不會列入這張帳單，請在退租結算處理。";
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-15");
    await expect(effects(page).nth(1)).toHaveText(words);
    await save(page).click();
    await answer(page, 0, { state: "stale", facts: { ...base, version: "v2" } });
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(effects(page).nth(1)).toHaveText(words);
    await page.close();
  });

  await t.test("removing while a move-out notice stands: the tenant's own is named, the owner's never as the tenant's", async () => {
    for (const [tenantNotice, question] of [[true, "移除搬離日？租客的退租通知仍然有效，預定 2026-12-20 搬離。"], [false, "移除搬離日？"]] as const) {
      const page = await open({ day: "2026-12-10", planned: "2026-12-20", tenantNotice });
      await page.getByRole("button", { name: "租客沒有搬離" }).click();
      await expect(page.locator("form > p")).toHaveText(question);
      await page.close();
    }
  });

  await t.test("an ended lease can only be corrected, up to today; a renewal replaces the form", async () => {
    let page = await open({ ended: true, endDate: "2026-12-01", day: "2026-12-10" });
    await expect(page.getByRole("button", { name: "租客沒有搬離" })).toHaveCount(0);
    await expect(page.getByLabel("搬離日", { exact: true })).toHaveAttribute("max", "2026-12-22");
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-23");
    await page.getByLabel("更正原因（必填）").fill("日期填錯");
    await save(page).click();
    await expect(page.getByRole("alert")).toHaveText("租約已結束，搬離日不能晚於今天。");
    // AC5d: the next lease is signed. One that began before this one is named with its days, as before.
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-20");
    await save(page).click();
    await answer(page, 0, { state: "overlap", leaseId: OTHER, startDate: "2026-12-16", endDate: "2027-12-15", signed: true });
    await expect(page.getByRole("alert")).toHaveText("下一份租約已簽署，並從 2026-12-16 開始，因此搬離日須早於這一天。租客多住的天數，請自行與租客結清。 查看下一份租約");
    await expect(page.getByLabel("更正原因（必填）")).toHaveValue("日期填錯");
    await page.getByLabel("搬離日", { exact: true }).fill("2026-12-11");
    await save(page).click();
    await expect.poll(async () => (await calls(page)).length).toBe(2);
    await answer(page, 1, { state: "overlap", leaseId: OTHER, startDate: "2025-12-15", endDate: "2026-12-14", signed: true });
    await expect(page.getByRole("alert")).toHaveText("此房間在 2025-12-15–2026-12-14 已有租約。請調整日期。 查看租約");
    await page.close();
    page = await open({ blocked: { by: "renewal", leaseId: OTHER } });
    await expect(page.getByTestId("mgt202-blocked")).toHaveText("此租約已建立續約租約，因此無法登記搬離日。請先處理續約租約。 查看續約租約");
    await expect(page.getByRole("link", { name: "查看續約租約" })).toHaveAttribute("href", `/m/leases/${OTHER}`);
    await expect(page.locator("form")).toHaveCount(0);
    await page.close();
  });
});

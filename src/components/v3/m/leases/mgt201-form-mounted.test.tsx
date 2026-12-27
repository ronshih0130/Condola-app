import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import type { ImportedLeaseFacts, ImportedLeaseForm } from "@/lib/imported-lease-terms";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";

// MGT-201 mounted: the real form and dialog in a local headless browser. Only the server action and the link are stubbed.
const LEASE = "00000000-0000-4000-8000-000000000201", KEY = "00000000-0000-4000-8000-000000000202", OTHER = "00000000-0000-4000-8000-000000000203";
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ImportedLeaseTermsForm } from "./src/components/v3/m/leases/mgt201-form";
  window.calls = [];
  const action = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
  window.mount = props => createRoot(document.getElementById("root")).render(
    <section className="v3-lease-card v3-lease-terms"><ImportedLeaseTermsForm leaseId="${LEASE}" idempotencyKey="${KEY}" action={action} {...props} /></section>);
`;
type W = { calls: { input: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }[]; mount: (props: unknown) => void };
const facts: ImportedLeaseFacts = { version: "v1", currency: "TWD", rentMinor: 1200000, depositMinor: 2500000, startDate: "2025-05-01", endDate: "2027-04-30", dueDay: 5,
  depositReason: "屋主同意", today: "2026-12-22", entryMonth: "2026-10", entryDay: "2026-10-03", rentMonths: [], billed: false, billedMonth: null, leftOn: null,
  plannedMoveOut: null, depositHeld: true, depositDecides: true, otherLease: false, blocked: null };
const form = (over: Partial<ImportedLeaseFacts> = {}, rest: Partial<ImportedLeaseForm> = {}): ImportedLeaseForm => ({ facts: { ...facts, ...over },
  policy: { regionalEnabled: false, ruleId: null, maxMonths: null, enforcement: null }, paper: false, fullBill: true, notices: true, joined: { tenant: true, owner: true }, ...rest });

test("MGT-201 form mounted: effects, field errors, dialog, refusals that keep what was typed, one save", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!existsSync(chromium.executablePath()) && !existsSync(system)) { t.skip("No local Chromium or Chrome for the mounted form test"); return; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export default ({ href, children }) => React.createElement('a', { href }, children);", loader: "js", resolveDir: process.cwd() }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /pg_advisory|mgt201_notify/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  type Shown = { form: ImportedLeaseForm; moveOutOn?: boolean; changedMeanwhile?: boolean };
  const mount = async (page: Awaited<ReturnType<typeof browser.newPage>>, props: Shown) => {
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(p => (window as unknown as W).mount(p), { moveOutOn: false, ...props });
  };
  const open = async (props: Shown) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith(".css")) return route.fulfill({ contentType: "text/css", body: readFileSync(`public${url.pathname}`, "utf8") });
      return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><body><div id="root"></div></body></html>' });
    });
    await page.goto("http://127.0.0.1/m/leases/x?edit=terms");
    await mount(page, props);
    return page;
  };
  const calls = (page: Awaited<ReturnType<typeof open>>) => page.evaluate(() => (window as unknown as W).calls.map(c => c.input));
  const answer = (page: Awaited<ReturnType<typeof open>>, at: number, value: unknown) => page.evaluate(([i, v]) => (window as unknown as W).calls[i as number].resolve(v), [at, value] as const);

  let page = await open({ form: form({}, { paper: true }) });
  const save = () => page.getByRole("button", { name: "儲存", exact: true }), effects = () => page.getByTestId("mgt201-effects").locator("p");
  await expect(save()).toBeDisabled();
  await expect(page.getByText("請在此更正填錯的租約資料，並依雙方已簽署的租約填寫。")).toBeVisible();
  await expect(page.getByText("請確認修改後的內容與已上傳的租約檔案一致。")).toBeVisible();
  await expect(page.getByText("約 2.08 個月租金")).toBeVisible();
  // Changing the rent never changes the deposit; here it takes the deposit under two months.
  await page.getByLabel("月租", { exact: true }).fill("13500");
  await expect(page.locator("#mgt201-deposit")).toHaveValue("25000");
  await expect(page.getByText("約 1.85 個月租金")).toBeVisible();
  await expect(effects()).toHaveText(["新租金從第一張帳單開始適用。"]);
  await page.getByLabel("每月繳租日").fill("10");
  await page.getByLabel("起租日").fill("2026-11-01");
  await page.getByLabel("到期日").fill("2027-05-31");
  await expect(effects()).toHaveText(["新租金和繳租日從第一張帳單開始適用。", "押金會列入第一張帳單。", "修改到期日不會停止開立帳單，最後一個月也以整月計算。"]);
  await page.getByLabel("到期日").fill("2026-12-01");
  await page.getByLabel("每月繳租日").fill("32");
  await save().click();
  await expect(page.getByRole("alert")).toHaveText(["到期日不能早於今天。", "繳租日須為 1–31"]);
  await expect(page.locator("#mgt201-end")).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // A payment day of 29 to 31 is a day like any other: only the end date is still wrong.
  for (const day of ["29", "31"]) {
    await page.getByLabel("每月繳租日").fill(day);
    await save().click();
    await expect(page.getByRole("alert")).toHaveText(["到期日不能早於今天。"]);
  }
  await page.getByLabel("到期日").fill("2027-05-31");
  await page.getByLabel("每月繳租日").fill("10");
  await expect(page.getByRole("alert")).toHaveCount(0);
  if (process.env.MGT201_SHOTS) await page.screenshot({ path: `${process.env.MGT201_SHOTS}/form.png`, fullPage: true });

  await save().click();
  const dialog = page.getByRole("dialog", { name: "確認修改租約條件" });
  await expect(dialog.locator("form > p")).toHaveText(["月租 NT$12,000 → NT$13,500", "起租日 2025-05-01 → 2026-11-01", "到期日 2027-04-30 → 2027-05-31", "每月繳租日 5 日 → 10 日",
    "新租金和繳租日從第一張帳單開始適用。", "押金會列入第一張帳單。", "修改到期日不會停止開立帳單，最後一個月也以整月計算。",
    "儲存後，已加入的租客會在租多啦收到通知，內容包含修改前後的條件，不含修改原因。屋主也會收到通知，只包含月租、起租日和到期日。"]);
  if (process.env.MGT201_SHOTS) await page.screenshot({ path: `${process.env.MGT201_SHOTS}/dialog.png` });
  await expect(dialog.getByRole("button", { name: "確認修改" })).toBeDisabled();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(page.getByLabel("月租", { exact: true })).toHaveValue("13500");
  await expect(save()).toBeFocused();

  // A failure stays in the dialog; a refusal closes it and stands above the form. What was typed stays.
  await save().click();
  await dialog.getByLabel("修改原因（必填）").fill("匯入時填錯");
  await dialog.getByRole("button", { name: "確認修改" }).click();
  await expect(dialog.getByRole("button", { name: "確認修改" })).toBeDisabled();
  await answer(page, 0, { state: "failed", error: "" });
  await expect(dialog.getByRole("alert")).toHaveText("沒有存成功，請再試一次。");
  await dialog.getByRole("button", { name: "確認修改" }).click();
  await answer(page, 1, { state: "overlap", leaseId: OTHER, startDate: "2026-01-01", endDate: "2026-12-31" });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveText("此房間在 2026-01-01–2026-12-31 已有租約。請調整日期。 查看租約");
  await expect(page.getByRole("link", { name: "查看租約" })).toHaveAttribute("href", `/m/leases/${OTHER}`);
  await expect(page.getByLabel("起租日")).toHaveValue("2026-11-01");
  await save().click();
  await dialog.getByLabel("修改原因（必填）").fill("匯入時填錯");
  await dialog.getByRole("button", { name: "確認修改" }).click();
  await expect.poll(async () => (await calls(page)).length).toBe(3);
  const { bill, ...importedSave } = (await calls(page))[2];
  assert.equal(bill, null);
  assert.deepEqual(importedSave, { rentMinor: 1350000, depositMinor: 2500000, startDate: "2026-11-01", endDate: "2027-05-31", dueDay: 10,
    leaseId: LEASE, version: "v1", reason: "匯入時填錯", depositReason: "", idempotencyKey: KEY });
  await answer(page, 2, { state: "saved", depositWarn: false });
  await expect(page).toHaveURL(`http://127.0.0.1/m/leases/${LEASE}?saved=terms`);
  await page.close();

  await t.test("a paper lease shows the replacement in the form and dialog and sends that bill with the save", async () => {
    const own = { state: "own", invoiceId: OTHER, month: "2027-01", totalMinor: 6600000, dueOn: "2027-01-12", depositPaidMinor: 0, basis: null } as const;
    page = await open({ form: form({ rentMinor: 2200000, depositMinor: 4400000, startDate: "2027-01-01", billed: true,
      billedMonth: "2027-01", rentMonths: ["2027-01"], paperLease: { bill: own } }, { paper: true }) });
    const dialog = page.getByRole("dialog", { name: "確認修改租約條件" });
    await expect(page.locator("#mgt201-start")).toBeDisabled();
    await page.getByLabel("月租", { exact: true }).fill("20000");
    await page.locator("#mgt201-deposit").fill("40000");
    await page.getByLabel("每月繳租日").fill("10");
    const replacement = "2027 年 1 月的帳單會作廢，並以新的金額重新開立：NT$66,000 → NT$60,000，繳款期限為 2027-01-12。";
    const applies = ["新租金從 2027 年 1 月的帳單開始適用。", "新繳租日從 2027 年 2 月的帳單開始適用。"];
    await expect(effects()).toHaveText([replacement, ...applies]);
    await save().click();
    await expect(dialog.getByText("請確認修改後的內容與已上傳的租約檔案一致。")).toBeVisible();
    await expect(dialog.getByText(replacement)).toBeVisible();
    for (const line of applies) await expect(dialog.getByText(line)).toBeVisible();
    await expect(dialog.getByText(/已開立的帳單不會更動|修改押金不會產生或更動帳單/)).toHaveCount(0);
    await dialog.getByLabel("修改原因（必填）").fill("更正填錯的資料");
    await dialog.getByRole("button", { name: "確認修改" }).click();
    await expect.poll(async () => (await calls(page)).map(call => call.bill)).toEqual([
      { invoiceId: OTHER, month: "2027-01", oldMinor: 6600000, newMinor: 6000000, dueOn: "2027-01-12" },
    ]);
    await page.close();
  });

  await t.test("with bills: the start is locked, months and gaps are named, the deposit makes no bill, over two months asks why", async () => {
    page = await open({ form: form({ billed: true, billedMonth: "2027-01", rentMonths: ["2026-11", "2027-01"], depositDecides: false }, { joined: { tenant: false, owner: true } }), moveOutOn: true });
    await expect(page.locator("#mgt201-start")).toBeDisabled();
    await expect(page.getByText("已開立的帳單是依起租日計算的，因此無法更改。")).toBeVisible();
    await page.getByLabel("月租", { exact: true }).fill("12500");
    await page.locator("#mgt201-deposit").fill("25001");
    await expect(page.getByText("押金約 2.01 個月租金，超過上限 2 個月。請填寫原因後才能儲存。")).toBeVisible();
    await expect(save()).toBeDisabled();
    await page.getByLabel("超過設定上限的原因").fill("屋主同意");
    await page.getByLabel("到期日").fill("2026-12-31");
    await save().click();
    // Spec-Change: MGT-202-AC5b — the sentence names 登記搬離日 in place of 退租結算, which doesn't free the room.
    await expect(page.getByRole("alert")).toHaveText("2027 年 1 月的帳單已開立，到期日不能早於 2027 年 1 月 1 日。租客提前搬離時，請登記搬離日。");
    await page.getByLabel("到期日").fill("2027-01-15");
    await expect(effects()).toHaveText(["新租金從 2027 年 2 月的帳單開始適用。已開立的帳單不會更動。",
      "10、12 月尚未在租多啦開立帳單，如有開立，也會適用。如租金已在其他地方收取，請勿開立。",
      "修改到期日不會停止開立帳單，最後一個月也以整月計算。", "2027 年 1 月的帳單已依整月開立，不會更動。",
      "修改押金不會產生或更動帳單。如向租客補收差額，請在收到後到「押金」記錄。"]);
    await save().click();
    await expect(page.getByRole("dialog").locator("form > p").last()).toHaveText("租客尚未加入，不會收到通知，請自行告知。屋主會收到通知，只包含月租、起租日和到期日。");
    await page.close();
  });

  await t.test("a change meanwhile is said first; an emptied amount is refused, never saved as 0", async () => {
    page = await open({ form: form(), changedMeanwhile: true });
    await expect(page.getByRole("alert")).toHaveText("這份租約或帳單剛才有變動，因此尚未儲存。請確認目前的內容後，再重新修改。");
    await page.getByLabel("月租", { exact: true }).fill("");
    await save().click();
    await expect(page.getByRole("alert")).toHaveText("請填大於 0 的金額。");
    assert.deepEqual(await calls(page), []);

    // Stale twice in a row: each answer loads the page again, so the dialog never hangs.
    for (const at of [0, 1]) {
      await page.getByLabel("月租", { exact: true }).fill("13000");
      await save().click();
      await page.getByRole("dialog").getByLabel("修改原因（必填）").fill("匯入時填錯");
      await page.getByRole("dialog").getByRole("button", { name: "確認修改" }).click();
      const before = page.url();
      await Promise.all([page.waitForEvent("load"), answer(page, 0, { state: "stale" })]);
      assert.match(page.url(), /\?edit=terms&changed=\d+#lease-terms$/);
      assert.notEqual(page.url(), before);
      if (at === 0) await mount(page, { form: form(), changedMeanwhile: true });
    }
    await page.close();
  });

  await t.test("a limit that only applies from the new start date asks for its reason; typed values stay", async () => {
    page = await open({ form: form({ depositMinor: 2400000 }, { policy: { regionalEnabled: true, ruleId: "r", maxMonths: 3, enforcement: "override_required" } }) });
    await page.getByLabel("起租日").fill("2026-11-01");
    await save().click();
    await page.getByRole("dialog").getByLabel("修改原因（必填）").fill("匯入時填錯");
    await page.getByRole("dialog").getByRole("button", { name: "確認修改" }).click();
    await answer(page, 0, { state: "deposit", policy: { regionalEnabled: true, ruleId: "s", maxMonths: 1, enforcement: "override_required" } });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByLabel("起租日")).toHaveValue("2026-11-01");
    await page.getByLabel("超過設定上限的原因").fill("屋主同意");
    await expect(save()).toBeEnabled();
    await page.close();
  });
});

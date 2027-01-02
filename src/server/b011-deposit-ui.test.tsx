import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DepositView, receiptConflictMessage, receiptDateError, receiptHeads, type ReceiptRow, type ReceiptView } from "../components/v3/deposit/deposit";
import { launchListBrowser } from "./b131-render-fixtures";
import { appReact } from "./mounted-browser";

const leaseId = "10000000-0000-4000-8000-000000000001";
const row: ReceiptRow = {
  receiptId: leaseId, revision: 1, eventType: "record", voidReason: null,
  amountMinor: "100000", receivedOn: "2026-11-25", method: "cash", proofId: null,
  createdBy: leaseId, createdAt: "2026-11-25T12:00:00Z", actorName: "王怡君",
};
const ready: ReceiptView = {
  status: "ready", amountMinor: "0", agreedMinor: "3700000", sourceRevision: "0", currency: "TWD", receipts: [],
  lease: { address: "忠孝路", tenant: "林小美", start: "2026-12-01", state: "active", minorUnit: 2 },
};
test("MGT-110-AC1/AC7/AC8: authoritative zero, empty, unavailable and lease currency", () => {
  const render = (initial: Record<string, unknown>) => renderToStaticMarkup(<DepositView initial={initial as never} leaseId={leaseId} />);
  const empty = render(ready);
  assert.match(empty, /押金・林小美/);
  assert.match(empty, /尚無收到押金的紀錄。/);
  assert.doesNotMatch(empty, /租約上的|收到後在此處記一筆/);
  assert.match(empty, /NT\$37,000/);
  assert.match(render({ ...ready, currency: "USD" }), /USD 37,000/);
  const failed = render({ status: "unavailable" });
  assert.match(failed, /目前無法載入，請再試一次。/);
  assert.doesNotMatch(failed, /NT\$0|尚無收到押金的紀錄/);
});
test("MGT-110: revision history uses the company day, receivedOn stays a date", () => {
  const corrected: ReceiptRow = { ...row, revision: 2, eventType: "correct", createdAt: "2027-01-31T16:30:00Z" };
  const render = (companyZone: string) => renderToStaticMarkup(
    <DepositView initial={{ ...ready, companyZone, receipts: [row, corrected] }} leaseId={leaseId} />);
  const taiwan = render("Asia/Taipei"), west = render("America/Los_Angeles");
  assert.match(taiwan, /2\/1 更正/);
  assert.match(west, /1\/31 更正/);
  for (const html of [taiwan, west]) assert.match(html, /11\/25 收到/);
});

test("MGT-110: void history on both layouts keeps the received date and survives an older response", () => {
  const at = "2027-02-01T02:00:00Z";
  const voided: ReceiptRow = { ...row, revision: 2, eventType: "void", voidReason: "test", createdAt: at };
  for (const apart of [true, false]) {
    const render = (companyZone?: string) => renderToStaticMarkup(
      <DepositView apart={apart} initial={{ ...ready, companyZone, receipts: [row, voided] }} leaseId={leaseId} />);
    assert.match(render("Asia/Taipei"), /2\/1 作廢/);
    assert.match(render("America/Los_Angeles"), /1\/31 作廢/);
    assert.match(render("America/Los_Angeles"), /11\/25 收到/);
    assert.ok(render().includes(at));
    assert.ok(render("Invalid/Zone").includes(at));
  }
});

test("MGT-110-AC9/10: real dates, latest lineage head and void on cancelled lease", () => {
  assert.equal(receiptDateError(""), "請填日期。");
  assert.equal(receiptDateError("2025-02-29"), "日期格式不正確，請再檢查一次。");
  assert.equal(receiptDateError("0001-01-01"), "");
  assert.equal(receiptDateError("9999-12-31"), "");
  const corrected: ReceiptRow = { ...row, revision: 2, eventType: "correct", amountMinor: "200000" };
  const voided: ReceiptRow = { ...corrected, revision: 3, eventType: "void", voidReason: "重複記錄" };
  assert.deepEqual(receiptHeads([voided, row, corrected]), [[row, corrected, voided]]);
  const cancelled = renderToStaticMarkup(<DepositView initial={{ ...ready, lease: { ...ready.lease, state: "cancelled" }, receipts: [row] }} leaseId={leaseId} />);
  assert.match(cancelled, /更多/);
  assert.doesNotMatch(cancelled, /記錄收到押金|>更正</);
  const html = renderToStaticMarkup(<DepositView initial={{ ...ready, receipts: [row, corrected, voided] }} leaseId={leaseId} />);
  assert.match(html, /<s>11\/25 收到 NT\$2,000<\/s>/);
  assert.match(html, /已作廢/);
  assert.match(html, /原因：重複記錄/);
});

test("Brand 4.0: what is owed and the payments stand apart, every entry has its links in one line; without that the tab is today's", () => {
  const corrected: ReceiptRow = { ...row, revision: 2, eventType: "correct", amountMinor: "200000", proofId: leaseId }, gone = "20000000-0000-4000-8000-000000000001";
  const view = { ...ready, amountMinor: "200000", receipts: [row, corrected, { ...row, receiptId: gone }, { ...row, receiptId: gone, revision: 2, eventType: "void", voidReason: "重複記錄" }] } as ReceiptView;
  const draw = (apart = false, more: object = {}) => renderToStaticMarkup(<DepositView initial={{ ...view, ...more } as never} leaseId={leaseId} apart={apart} />);
  const text = draw(true), [due, kept] = text.split('<h2 id="deposit-payments">收款紀錄</h2>');
  assert.match(due, /約定押金.*還差.*少收可以先存/); assert.doesNotMatch(due, /deposit-row/); assert.equal(kept.split('class="deposit-row"').length, 3);
  const lines = [...kept.matchAll(/<div class="deposit-actions">(.*?)<\/div>/g)].map(([, line]) => line.replace(/<[^>]+>/g, " ").trim().split(/\s+/));
  assert.deepEqual(lines.sort((x, y) => y.length - x.length), [["收款證明", "紀錄", "更正", "更多"], ["紀錄"]], "a voided entry can only be looked up");
  assert.doesNotMatch(text, /<details/); assert.doesNotMatch(draw(true, { amountMinor: ready.agreedMinor }), /少收可以先存/); assert.match(draw(false, { amountMinor: ready.agreedMinor }), /少收可以先存/);
  const today = draw(); assert.doesNotMatch(today, /收款紀錄|deposit-payments|aria-controls/); assert.match(today, /<details><summary>紀錄<\/summary>/);
});

test("MGT-110-AC11: conflict without a verified actor uses approved generic copy", () => {
  for (const actorName of [undefined, null, "", "   "]) {
    assert.equal(receiptConflictMessage([{ ...row, actorName }]), "狀態已變更，請重新整理。");
  }
  assert.equal(receiptConflictMessage([]), "狀態已變更，請重新整理。");
  assert.equal(receiptConflictMessage([row]), "王怡君剛才修改了押金紀錄。請先查看最新內容，你尚未儲存的修改會保留。");
});

const source = `
import React from "react";
import { createRoot } from "react-dom/client";
import { DepositView } from "./src/components/v3/deposit/deposit";
window.mountDeposit = (initial, apart) => createRoot(document.getElementById("root")).render(<DepositView initial={initial} leaseId="${leaseId}" apart={apart} />);
`;
let shared: Promise<{ code: string; browser: Awaited<ReturnType<typeof launchListBrowser>> }> | undefined;
const mount = () => shared ??= (async () => {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "next-link-stub", setup(build) {
      build.onResolve({ filter: /^next\/link$/ }, () => ({ path: "next/link", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: 'import React from "react"; export const useLinkStatus = () => ({ pending: false }); export default function Link(props) { return <a {...props} />; }',
        loader: "jsx", resolveDir: process.cwd(),
      }));
    } }],
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
  });
  return { code: bundle.outputFiles[0].text, browser: await launchListBrowser() };
})();
after(async () => { if (shared) await (await shared).browser.close(); });
test("Brand 4.0 mounted: 紀錄 opens the entry's history below its links and closes it again", { timeout: 120000 }, async t => {
  const { chromium } = await import("playwright");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) return t.skip("No local Chromium or Chrome for mounted receipt UI");
  const { code, browser } = await mount(), page = await browser.newPage(); t.after(() => page.close());
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<html><body><div id="root"></div></body></html>' })); await page.goto("http://127.0.0.1/"); await page.addScriptTag({ content: code });
  await page.evaluate(value => (window as unknown as { mountDeposit: (v: ReceiptView, apart: boolean) => void }).mountDeposit(value, true), { ...ready, receipts: [{ ...row, amountMinor: "300000" }, { ...row, revision: 2, eventType: "correct" }] } as ReceiptView);
  const button = page.getByRole("button", { name: "紀錄", exact: true }), first = page.getByText("NT$3,000 記錄"); await button.waitFor(); assert.equal(await first.count(), 0);
  await button.click(); await first.waitFor(); assert.equal(await button.getAttribute("aria-expanded"), "true"); await button.click(); assert.equal(await first.count(), 0);
});
for (const mode of ["record", "correct", "void", "conflict", "proof", "record-stale"] as const) {
  test(`MGT-110 Round 33 mounted ${mode}`, { timeout: 120000 }, async t => {
    const { chromium } = await import("playwright");
    if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) {
      t.skip("No local Chromium or Chrome for mounted receipt UI"); return;
    }
    const { code, browser } = await mount();
    const page = await browser.newPage();
    t.after(() => page.close());
    let current = mode === "record" || mode === "proof" || mode === "record-stale" ? ready : { ...ready, amountMinor: row.amountMinor, receipts: [row], sourceRevision: "1" };
    const initial = current;
    const writes: { action: string; form: Record<string, unknown> }[] = [];
    const uploads: string[] = [];
    const intentId = "20000000-0000-4000-8000-000000000002";
    await page.route("**/*", route => {
      const req = route.request();
      if (req.url() === "http://127.0.0.1/") return route.fulfill({ contentType: "text/html", body: '<html><body><div id="root"></div></body></html>' });
      if (req.url().includes("/api/deposit-receipts")) {
        if (req.method() === "GET") return route.fulfill({ json: current });
        if (req.headers()["content-type"] === "application/octet-stream") {
          uploads.push("bytes");
          return route.fulfill({ json: { status: "uploaded", intentId } });
        }
        const command = req.postDataJSON();
        if (command.action === "prepare") {
          uploads.push("prepare");
          assert.equal(command.form.fileName, "receipt.pdf");
          return route.fulfill({ json: { status: "prepared", intentId } });
        }
        writes.push(command);
        if (mode === "record-stale" && writes.length === 1) {
          current = { ...current, sourceRevision: "1", receipts: [row] };
          return route.fulfill({ status: 409, json: { status: "stale" } });
        }
        if (mode === "record" && writes.length === 1) return route.fulfill({ json: { status: "over_receipt", excessMinor: "100000", sourceRevision: current.sourceRevision, agreedMinor: current.agreedMinor } });
        current = { ...current, sourceRevision: "3", receipts: mode === "void" ? [row, { ...row, revision: 2, eventType: "void", voidReason: "重複記錄" }] : [row] };
        return route.fulfill({ json: { status: "saved" } });
      }
      return route.abort();
    });
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: code });
    await page.evaluate(value => (window as unknown as { mountDeposit: (v: ReceiptView) => void }).mountDeposit(value), initial);
    await page.locator("#root [data-testid=deposit-page]").waitFor();
    assert.equal(await page.locator("#root").count(), 1);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    if (mode === "record") {
      await button("記錄收到押金").click();
      await button("儲存").click();
      await page.getByText("請填日期。").waitFor();
      await page.getByText("請填金額。").waitFor();
      await page.getByLabel("收到日期").fill("2026-11-25");
      await page.getByLabel("金額（NT$）").fill("38000");
      await page.getByLabel("金額（NT$）").press("Enter");
      assert.equal(writes.length, 0);
      await button("儲存").click();
      await page.getByText("比約定多收 NT$1,000，確定嗎？", { exact: true }).waitFor();
      await button("仍要儲存").click();
      await page.getByText("已記錄收到押金").waitFor();
      assert.equal(writes[0].form.requestId, writes[1].form.requestId);
      assert.deepEqual(writes[1].form.confirm, { allowOver: true, sourceRevision: "0", agreedMinor: "3700000" });
    } else if (mode === "record-stale") {
      await button("記錄收到押金").click();
      await page.getByLabel("收到日期").fill("2026-11-25");
      await page.getByLabel("金額（NT$）").fill("1000");
      await button("儲存").click();
      await page.getByRole("alert").filter({ hasText: "剛才修改了押金紀錄" }).last().waitFor();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].form.expectedSourceRevision, "0");
      assert.equal(await page.getByLabel("金額（NT$）").inputValue(), "1000");
      assert.equal(await page.getByLabel("收到日期").inputValue(), "2026-11-25");
      await button("查看最新內容").last().click();
      await button("儲存").click();
      await page.getByText("已記錄收到押金").waitFor();
      assert.equal(writes[1].form.expectedSourceRevision, "1");
      assert.notEqual(writes[1].form.requestId, writes[0].form.requestId);
    } else if (mode === "proof") {
      await button("記錄收到押金").click();
      await page.getByLabel("收到日期").fill("2026-11-25");
      await page.getByLabel("金額（NT$）").fill("1000");
      await page.locator('input[type="file"]').setInputFiles({ name: "receipt.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") });
      await page.getByText("receipt.pdf").waitFor();
      await button("儲存").click();
      await page.getByText("已記錄收到押金").waitFor();
      assert.deepEqual(uploads, ["prepare", "bytes"]);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].form.proofId, intentId);
    } else if (mode === "void") {
      await button("更多").click();
      await button("作廢").click();
      await button("作廢").click();
      await page.getByText("請填原因。").waitFor();
      await page.getByLabel("原因").fill("重複記錄");
      await button("作廢").click();
      await page.getByText("已作廢此筆紀錄").waitFor();
      assert.equal(writes[0].action, "void");
      assert.equal(writes[0].form.reason, "重複記錄");
    } else {
      await button("更正").click();
      assert.equal(await page.getByLabel("金額（NT$）").inputValue(), "1000");
      await page.getByLabel("金額（NT$）").fill("2000");
      if (mode === "conflict") {
        current = { ...current, sourceRevision: "2", receipts: [row, { ...row, revision: 2, eventType: "correct", amountMinor: "150000" }] };
        await button("儲存").click();
        await button("查看最新內容").click();
        assert.equal(await page.getByLabel("金額（NT$）").inputValue(), "2000");
        assert.equal(writes.length, 0);
      }
      await button("儲存").click();
      // Wait for the success toast itself: the historical 「已更正」 badge on the latest receipt row matches the same text.
      await page.locator('[role="status"].v3-topup-toast').filter({ hasText: "已更正" }).waitFor();
      assert.equal(writes[0].form.expectedRevision, mode === "conflict" ? 2 : 1);
    }
  });
}

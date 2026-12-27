import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { csvDocument } from "@/lib/spreadsheet";
import { appReact, launchMountedBrowser } from "@/server/mounted-browser";
import { templateHeaders } from "@/server/owner-import";

// 匯入 in the 4.0 look, in a local headless browser: the wizard's own rules, only drawn differently. Only /api/import is answered here.
const source = (look: string) => `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { ImportWizard } from "./src/components/import-wizard";
  createRoot(document.getElementById("root")).render(<LocaleProvider locale="zh-TW"><ImportWizard bills brandV3 ${look} /></LocaleProvider>);
`;
type Sent = { mode: string; rows: { line: number; ownerName: string }[]; sameOwners: { file: string[]; stay?: string[] } };

async function mounted(t: TestContext, answer: (body: Sent) => { json?: object; status?: number; body?: string }, look = 'look="v4"') {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return null; }
  const bundle = await build({
    stdin: { contents: source(look), resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/link$|components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export default ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children);", loader: "jsx", resolveDir: process.cwd() }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), sent: Sent[] = [];
  await page.route("**/*", async route => {
    if (!route.request().url().endsWith("/api/import")) return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' });
    const body = route.request().postDataJSON() as Sent;
    sent.push(body);
    return route.fulfill({ contentType: "application/x-ndjson", ...answer(body) });
  });
  await page.goto("http://127.0.0.1/m/import");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return { page, expect, sent };
}
const made = (n: number) => ({ properties: n, units: n, rooms: 0, owners: n, tenants: 0, leases: 0, vacant: n });
const saved = (n: number, errors: object[] = []) => ({ body: `${JSON.stringify({ type: "result", result: { dryRun: false, fileName: "a.csv", created: made(n), reused: { units: 0, tenants: 0, leases: 0 }, duplicateRows: 0, errors, warnings: [] } })}\n` });
const headers = templateHeaders("zh-TW");
const line = (n: number, over: Record<string, string> = {}) => { const cells: Record<string, string> = { "物件名稱": `合成物件${n}`, "地址": `台北市大安區合成路${n}號`, "屋主姓名": `合成屋主${n}`, "戶別": "1F", "月租": "20000", "出租型態": "整層", ...over };
  return headers.map(header => cells[Object.keys(cells).find(key => header.startsWith(key)) ?? ""] ?? ""); };
const csv = (rows: string[][], head = headers) => ({ name: "名單.csv", mimeType: "text/csv", buffer: Buffer.from(csvDocument([head, ...rows])) });

test("Brand 4.0 匯入：步驟、檢查和送出的資料都和現在相同；有問題的排最前面並寫出原因和第幾列，完成後先說下一步", { timeout: 180000 }, async t => {
  const opened = await mounted(t, body => body.mode === "preview" ? { json: { issues: [] } } : saved(body.rows.length));
  if (!opened) return;
  const { page, expect, sent } = opened, heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText("Excel 匯入");
  await expect(page.locator("[aria-current=step]")).toHaveText("1 下載範本");
  // One solid button, and 「範本已下載」 is not an error.
  await expect(page.locator(".b4-btn.pri")).toHaveText(["下一步"]);
  await page.getByTestId("import-template-zh").click();
  await expect(page.getByTestId("import-notice")).toHaveText("範本已下載");
  await expect(page.locator(".b4-err, [role=alert]")).toHaveCount(0);
  await page.getByTestId("import-to-upload").click();
  await expect(page.getByTestId("import-notice")).toHaveCount(0);

  // Missing columns: one sentence, with their names. An old .xls: one sentence too.
  await page.getByTestId("import-file").setInputFiles(csv([line(1).slice(0, 1)], ["物件名稱"]));
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("alert")).toContainText(/^還有 \d+ 個必填欄位未對應：地址、.+。$/);
  await page.getByTestId("import-file").setInputFiles({ name: "舊.xls", mimeType: "application/vnd.ms-excel", buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]) });
  await expect(page.getByRole("alert")).toHaveText("舊版 .xls 格式無法讀取，請在 Excel 另存為 .xlsx 或 CSV。");
  assert.equal(sent.length, 0);

  await page.getByTestId("import-file").setInputFiles(csv([line(1), line(2), line(3, { "月租": "abc" }), line(4)]));
  await expect(heading).toHaveText("可匯入 3 筆，1 筆有問題。");
  const cards = page.getByTestId("import-card-row");
  await expect(cards).toHaveCount(4);
  await expect(cards.first()).toHaveAttribute("data-line", "4");
  await expect(cards.first()).toContainText("第 4 列"); await expect(cards.first().locator(".b4-st.danger")).toContainText("必須是數字");
  await expect(cards.nth(1)).toContainText("月租 NT$20,000");
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId("import-issue-row").first()).toHaveAttribute("data-problem", "true");
  await expect(cards).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".b4-btn.pri")).toHaveText(["匯入 3 筆"]);
  await page.getByTestId("import-run").click();
  await expect(heading).toHaveText("匯入完成");
  await expect(page.getByTestId("import-done")).toHaveText("已匯入 3 筆，1 筆有問題，尚未匯入。");
  await expect(page.locator(".b4-btn.pri")).toHaveText(["前往屋主"]);
  await expect(page.getByTestId("import-go-owners")).toHaveAttribute("href", "/m/owners");
  await expect(page.getByTestId("import-count-props")).toHaveText("3");
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByTestId("import-errors-csv").click()]);
  assert.match(readFileSync(await file.path(), "utf8"), /合成物件3/);
  assert.deepEqual(sent.map(body => [body.mode, body.rows.length]), [["preview", 3], ["commit", 3]]);

  // Another file without a problem: nothing about problems, and no download of them.
  await page.getByTestId("import-again").click(); await page.getByTestId("import-to-upload").click();
  await page.getByTestId("import-file").setInputFiles(csv([line(5)]));
  await expect(heading).toHaveText("可匯入 1 筆。");
  await expect(page.getByTestId("import-errors-csv")).toHaveCount(0);
});

test("Brand 4.0 匯入：屋主是不是同一個人要先回答；存檔失敗說清楚一筆都沒有存，可以再試", { timeout: 180000 }, async t => {
  let fail = true;
  const opened = await mounted(t, body => body.mode === "preview" ? { json: { issues: [] } } : fail ? { status: 500, json: { error: "im_none" } } : saved(body.rows.length));
  if (!opened) return;
  const { page, expect, sent } = opened, heading = page.getByRole("heading", { level: 1 });
  await page.getByTestId("import-to-upload").click();
  const same = { "屋主姓名": "合成屋主" };
  await page.getByTestId("import-file").setInputFiles(csv([line(1, { ...same, "屋主 Email": "a@example.com", "屋主Email": "a@example.com" }), line(2, same)]));
  await expect(heading).toHaveText("請先回答 1 個問題，再匯入。");
  await expect(page.getByTestId("import-run")).toHaveCount(0);
  await page.getByTestId("import-owner-same").click();
  await expect(heading).toHaveText("可匯入 2 筆。");
  await page.getByTestId("import-run").click();
  await expect(heading).toHaveText("沒有任何資料匯入");
  await expect(page.locator(".b4-btn.pri")).toHaveText(["再試一次"]);
  fail = false;
  await page.getByTestId("import-retry").click();
  await expect(heading).toHaveText("匯入完成");
  assert.deepEqual(sent.at(-1)!.sameOwners.file, ["合成屋主"]);
});

// What 3.0 says about a file, 4.0 says too: the same sentences in the same order, before the import and after it.
test("Brand 4.0 匯入：同一個檔案，現在的頁面有哪些提醒，新頁面就有哪些；會放到別的物件的那一列也寫出來", { timeout: 180000 }, async t => {
  const extra = [...headers, "期初欠款", "停車位"], lease = (n: number, over: Record<string, string>) => [...line(n, { "租客姓名": `合成租客${n}`, "租客電話": `090000000${n}`, "租客 Email": `t${n}@example.com`, "到期日": "2099-12-31", "繳租日": "5", ...over }), n === 1 ? "3000" : "", "B1"];
  const file = csv([lease(1, { "起租日": "2020-01-01", "押金": "40000" }), lease(2, { "起租日": "2099-01-01", "押金": "" }), lease(3, { "起租日": "2098-03-15", "押金": "0" })], extra);
  const elsewhere = { line: 3, severity: "warn", key: "im_w_other_property", vars: { a: "合成大樓", b: "合成物件2" } }, told: Record<string, string[][]> = {};
  for (const look of ["", 'look="v4"']) {
    const opened = await mounted(t, body => body.mode === "preview" ? { json: { issues: [elsewhere] } } : saved(body.rows.length), look);
    if (!opened) return;
    const { page, expect } = opened, notes = () => page.locator(look ? ".b4-imp-notes .b4-note" : "p.alert[data-testid^=import-]").allTextContents();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByTestId("import-to-upload").click(); await page.getByTestId("import-file").setInputFiles(file);
    await expect(page.getByTestId("import-run")).toBeEnabled();
    const before = await notes(), rows = await page.getByTestId("import-preview-table").textContent();
    assert.match(rows!, /租多啦沒有名稱為「合成物件2」的物件。這個地址的這一戶登記在「合成大樓」，匯入後，租約會放在「合成大樓」。/, look || "3.0");
    if (look) { await page.setViewportSize({ width: 390, height: 844 }); await expect(page.getByTestId("import-card-row").filter({ has: page.getByTestId("import-row-notice") })).toHaveCount(1); await expect(page.locator('[data-testid=import-card-row][data-line="3"]')).toContainText("租約會放在「合成大樓」"); }
    await page.getByTestId("import-run").click(); await expect(page.getByTestId(look ? "import-done" : "import-result")).toBeVisible();
    told[look || "3.0"] = [before, await notes()];
  }
  const [now, next] = [told["3.0"], told['look="v4"']];
  assert.equal(now[0].length, 5, now[0].join("\n")); assert.match(now[0].join("\n"), /2 份租約的押金是空白或 0（檔案第 3、4 列）/);
  assert.deepEqual(next[0], now[0], "before the import"); assert.deepEqual(next[1], now[1], "after it"); assert.doesNotMatch(next[1].join("\n"), /押金是空白或 0/);
});
test("匯入：租約已到期的那幾列要先回答租客是否仍住在這裡，全部回答後才能匯入；匯入前說清楚哪些會進來、哪些不會", { timeout: 180000 }, async t => {
  const past = (n: number) => line(n, { "租客姓名": `合成租客${n}`, "租客電話": `090000000${n}`, "起租日": "2020-01-01", "到期日": "2021-12-31", "押金": "0", "繳租日": "5" });
  for (const look of ["", 'look="v4"']) {
    const opened = await mounted(t, body => body.mode === "preview" ? { json: { issues: [] } } : saved(body.rows.length), look);
    if (!opened) return;
    const { page, expect, sent } = opened, questions = page.getByTestId("import-stay-question"), run = page.getByTestId("import-run");
    await page.getByTestId("import-to-upload").click();
    await page.getByTestId("import-file").setInputFiles(csv([line(1), past(2), past(3)]));
    await expect(questions).toHaveCount(2);
    await expect(questions.first()).toContainText("第 3 列：合成物件2 1F，合成租客2的租約已於 2021/12/31 到期。租客仍住在這裡嗎？");
    await expect(page.locator("body")).toContainText("租約已到期，請先確認租客是否仍住在這裡");
    // The one row that is ready waits as well.
    if (look) await expect(run).toHaveCount(0); else await expect(run).toBeDisabled();
    await questions.first().getByRole("button", { name: "仍住在這裡" }).click();
    await expect(questions).toHaveCount(1);
    await expect(questions.first()).toContainText("第 4 列");
    if (look) await expect(run).toHaveCount(0); else await expect(run).toBeDisabled();
    await questions.first().getByRole("button", { name: "已搬離，不匯入" }).click();
    await expect(questions).toHaveCount(0);
    await expect(run).toHaveText("匯入 2 筆"); await expect(run).toBeEnabled();
    const note = page.getByTestId("import-lease-note");
    await expect(note.filter({ hasText: "1 份租約的到期日已過，租客仍住在這裡（在檔案的第 3 列）。會依檔案中的到期日匯入" })).toHaveCount(1);
    await expect(note.filter({ hasText: "1 列的租客已搬離（在檔案的第 4 列），不會匯入，也不會新增房間。" })).toHaveCount(1);
    await expect(page.locator("body")).toContainText("租客已搬離，不匯入此列");
    await run.click();
    await expect(note.filter({ hasText: "沒有匯入，也沒有新增房間。" })).toHaveCount(1);
    const last = sent.at(-1)!;
    assert.deepEqual([last.mode, last.rows.length, last.sameOwners.stay?.length], ["commit", 2, 1]);
    assert.deepEqual([last.rows.map(row => row.line), last.sameOwners.stay], [[2, 3], ["3"]], "the answer goes with the row it was given for");
  }
});
test("匯入：連續選了兩個檔案，先選的讀得比較慢也不會蓋掉後選的，也不會沿用它的回答", { timeout: 180000 }, async t => {
  const past = (n: number) => line(n, { "租客姓名": `合成租客${n}`, "租客電話": `090000000${n}`, "起租日": "2020-01-01", "到期日": "2021-12-31", "押金": "0", "繳租日": "5" });
  for (const look of ["", 'look="v4"']) {
    const opened = await mounted(t, body => body.mode === "preview" ? { json: { issues: [] } } : saved(body.rows.length), look);
    if (!opened) return;
    const { page, expect } = opened, questions = page.getByTestId("import-stay-question");
    await page.getByTestId("import-to-upload").click();
    // The first file is read only when the test lets it.
    await page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer; let first = true;
      Blob.prototype.arrayBuffer = function (this: Blob) {
        if (!first) return read.call(this);
        first = false;
        return new Promise(done => { (window as unknown as { go: () => void }).go = () => done(read.call(this)); });
      };
    });
    await page.getByTestId("import-file").setInputFiles(csv([past(1)]));
    await page.getByTestId("import-file").setInputFiles(csv([past(2)]));
    await expect(questions).toContainText("合成租客2");
    await questions.getByRole("button", { name: "仍住在這裡" }).click();
    await expect(page.getByTestId("import-run")).toBeEnabled();
    await page.evaluate(async () => { (window as unknown as { go: () => void }).go(); await new Promise(done => setTimeout(done, 300)); });
    await expect(page.locator("body")).toContainText("合成物件2");
    await expect(page.locator("body")).not.toContainText("合成物件1");
  }
});
test("匯入：沒有完整帳單的公司不會被問，已到期的租約和現在一樣不匯入", { timeout: 180000 }, async t => {
  const ended = line(2, { "租客姓名": "合成租客2", "租客電話": "0900000002", "起租日": "2020-01-01", "到期日": "2021-12-31", "押金": "0", "繳租日": "5" });
  for (const look of ["bills={false}", 'bills={false} look="v4"']) {
    const opened = await mounted(t, body => body.mode === "preview" ? { json: { issues: [] } } : saved(body.rows.length), look);
    if (!opened) return;
    const { page, expect, sent } = opened;
    await expect(page.locator("body")).toContainText("只匯入尚未到期的租約。");
    await page.getByTestId("import-to-upload").click();
    await page.getByTestId("import-file").setInputFiles(csv([line(1), ended]));
    await expect(page.getByTestId("import-run")).toHaveText("匯入 1 筆"); await expect(page.getByTestId("import-run")).toBeEnabled();
    await expect(page.getByTestId("import-stay-question")).toHaveCount(0);
    await expect(page.locator("body")).toContainText("租約已到期，只匯入有效租約");
    assert.deepEqual(sent.map(body => [body.rows.length, "stay" in body.sameOwners]), [[1, false]]);
  }
});
test("Brand 4.0 匯入：現在頁面的每一種提醒，在新頁面都有同一個編號", () => {
  const wizard = readFileSync("src/components/import-wizard.tsx", "utf8"), at = wizard.indexOf("  return (\n    <div data-testid=\"import-wizard\">"), old = wizard.slice(at), next = wizard.slice(wizard.indexOf("  if (look) {"), at) + readFileSync("src/components/v4/import.tsx", "utf8");
  const ids = [...new Set([...old.matchAll(/<p className="alert[^"]*"[^>]*data-testid="([^"]+)"/g)].map(m => m[1]))]; assert.ok(ids.length >= 5, ids.join(", "));
  // 「沒有可以匯入的資料」 is the heading in 4.0.
  assert.deepEqual(ids.filter(name => name !== "import-nothing" && !next.includes(`"${name}"`)), []);
});
test("Brand 4.0 匯入：開關關閉、權限不足、地區設定讀不到或用表格版匯入時，頁面和現在相同", () => {
  const page = readFileSync("src/app/m/import/page.tsx", "utf8");
  assert.ok(page.indexOf("pageBrandV4(session.orgId)") > page.indexOf('data-testid="forbidden"'));
  assert.match(page, /const v3 = !regionUnavailable && await brandV3EnabledForOrg/);
  assert.match(page, /if \(v3 && !grid && await pageBrandV4\(session\.orgId\)\) return <ImportDepositOffer on=\{deposits\}><ImportWizard [^\n]*look="v4" \/><\/ImportDepositOffer>;/);
  assert.match(page, /: <ImportWizard detailsEnabled=\{Boolean\(region\)\} region=\{region\} bills=\{bills \|\| undefined\} brandV3=\{v3 \|\| undefined\} \/>\}/);
});

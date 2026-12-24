import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { csvDocument } from "@/lib/spreadsheet";
import { launchMountedBrowser } from "@/server/mounted-browser";
import { templateHeaders } from "@/server/owner-import";

// The plain import page in a local headless browser, without error details (their setting is off). Only /api/import is answered here.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { ImportWizard } from "./src/components/import-wizard";
  import { ImportGridApp } from "./src/components/v3/m/import/import-grid";
  const table = document.documentElement.dataset.page === "table";
  createRoot(document.getElementById("root")).render(<LocaleProvider locale="zh-TW">{table ? <ImportGridApp detailsEnabled={false} region={null} bills /> : <ImportWizard bills brandV3={document.documentElement.dataset.brand === "v3"} />}</LocaleProvider>);
`;
const SEVERAL = "屋主欄一次只能填一位。如果是共同擁有，請先填其中一位；如果這是公司名稱，請先在「屋主」新增，再匯入。";

/** The page with the wizard's script, or null where no browser is installed. */
async function mounted(t: TestContext) {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return null; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [{ name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/link$|components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export default ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children);", loader: "js", resolveDir: process.cwd() }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  return { page, expect, script: bundle.outputFiles[0].text };
}

test("a row refused only when saving is shown with its sentence, wherever it is in the file, and the rest can still be imported", { timeout: 180000 }, async t => {
  const opened = await mounted(t);
  if (!opened) return;
  const { page, expect, script } = opened;
  const headers = templateHeaders("zh-TW");
  const at = (name: string) => { const index = headers.findIndex((header) => header.startsWith(name)); assert.ok(index >= 0, name); return index; };
  const rows = Array.from({ length: 120 }, (_, index) => {
    const cells = headers.map(() => "");
    cells[at("物件")] = `合成物件${index}`; cells[at("地址")] = `台北市大安區合成路${index}號`; cells[at("屋主")] = `合成屋主${index}`;
    cells[at("戶別")] = "1F"; cells[at("月租")] = "20000"; cells[at("出租")] = "整層";
    return cells;
  });
  // An empty line in the file: the number on the page is still the line in the file.
  const csv = csvDocument([headers, ...rows.slice(0, 50), headers.map(() => ""), ...rows.slice(50)]);

  const sent: { mode: string; rows: { line: number; ownerName: string }[] }[] = [];
  const nothing = { properties: 0, units: 0, rooms: 0, owners: 0, tenants: 0, leases: 0, vacant: 0 };
  await page.route("**/*", async route => {
    if (!route.request().url().endsWith("/api/import")) return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' });
    const body = route.request().postDataJSON() as (typeof sent)[number];
    sent.push(body);
    if (body.mode === "preview") return route.fulfill({ json: { issues: [] } });
    const refused = body.rows.filter((row) => ["合成屋主109", "合成屋主110"].includes(row.ownerName));
    const result = { dryRun: false, fileName: "a.csv", created: refused.length ? nothing : { ...nothing, properties: body.rows.length }, reused: { units: 0, tenants: 0, leases: 0 }, duplicateRows: 0, warnings: [],
      errors: refused.map((row) => row.ownerName === "合成屋主109" ? { line: row.line, severity: "error", key: "im_e_owner_several" }
        : { line: row.line, severity: "error", key: "im_e_phone_name", vars: { n: row.line, name: "合成租客" } }) };
    return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "result", result })}\n` });
  });
  await page.goto("http://127.0.0.1/m/import");
  await page.addScriptTag({ content: script });
  await page.getByTestId("import-to-upload").click();
  await page.getByTestId("import-file").setInputFiles({ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  const shown = page.getByTestId("import-issue-row"), run = page.getByTestId("import-run");
  await expect(run).toBeEnabled();
  await expect(page.getByTestId("import-ok-count")).toHaveText("120");
  await expect(shown).toHaveCount(5);
  await run.click();
  await expect(page.getByTestId("import-notice")).toContainText("沒有任何資料匯入");
  await expect(shown).toHaveCount(2);
  // Header 1, rows 0 to 49 are lines 2 to 51, line 52 is empty, so row 109 is line 112.
  for (const [index, line, reason] of [[0, "112", `屋主姓名: ${SEVERAL}`], [1, "113", "第 113 列的電話已屬於租客「合成租客」，姓名不同"]] as const) {
    await expect(shown.nth(index).locator("td").nth(1)).toContainText(reason);
    await expect(shown.nth(index)).toContainText(`合成物件${109 + index}`);
    await expect(shown.nth(index).locator("td").first()).toHaveText(line);
  }
  await expect(page.getByTestId("import-err-count")).toHaveText("2");
  // Sending the same rows again would be refused again; the rest is one press, with its number on the button.
  await expect(page.getByTestId("import-retry")).toHaveCount(0);
  await expect(page.getByTestId("import-row-count")).not.toContainText("預覽前 5 列");
  await expect(run).toContainText("118");
  await run.click();
  await expect(page.getByTestId("import-result")).toBeVisible();
  // The two that stayed behind are still named, and in the file with the problem rows.
  await expect(page.getByTestId("import-server-errors")).toHaveText("2 列錯誤");
  const [saved] = await Promise.all([page.waitForEvent("download"), page.getByTestId("import-errors-csv").click()]);
  const problems = readFileSync(await saved.path(), "utf8");
  assert.match(problems, new RegExp(`合成物件109[^\\n]*${SEVERAL}`)); assert.match(problems, /合成物件110[^\n]*第 113 列的電話已屬於租客「合成租客」/);
  const last = sent.at(-1)!;
  assert.deepEqual([last.mode, last.rows.length, last.rows.some((row) => /109$|110$/.test(row.ownerName))], ["commit", 118, false]);
});

test("MGT-185a-AC5: a file with amounts under 期初欠款 says before and after the import that they aren't imported, and sends none of them", { timeout: 180000 }, async t => {
  const opened = await mounted(t);
  if (!opened) return;
  const { page, expect, script } = opened;
  const cells: Record<string, string> = { "物件名稱": "合成物件", "地址": "台北市大安區合成路1號", "屋主姓名": "合成屋主", "出租型態": "整層", "月租": "20000",
    "租客姓名": "合成租客", "起租日": "2025-01-01", "到期日": "2032-12-31", "押金": "20000", "繳租日": "5" };
  const row = (floor: string, amount: string) => [...templateHeaders("zh-TW").map(header => header === "起租日" && floor === "4F" ? "2031-05-15" : header.startsWith("戶別") ? floor : header === "租客電話" ? `09120001${floor.padStart(3, "0").slice(0, 2)}` : cells[header] ?? ""), amount];
  const file = (amounts: string[]) => ({ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from(csvDocument([[...templateHeaders("zh-TW"), "期初欠款"], ...amounts.map((amount, index) => row(`${index + 1}F`, amount)).flatMap((cells, index) => index === 3 ? [cells.map(() => ""), cells] : [cells])])) });
  const sent: { mode: string; rows: Record<string, string>[] }[] = [];
  await page.route("**/*", async route => {
    if (!route.request().url().endsWith("/api/import")) return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' });
    const body = route.request().postDataJSON() as (typeof sent)[number];
    sent.push(body);
    if (body.mode === "preview") return route.fulfill({ json: { issues: [] } });
    const result = { dryRun: false, fileName: "a.csv", created: { properties: 1, units: body.rows.length, rooms: 0, owners: 1, tenants: 0, leases: 0, vacant: body.rows.length }, reused: { units: 0, tenants: 0, leases: 0 }, duplicateRows: 0, errors: [], warnings: [] };
    return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "result", result })}\n` });
  });
  await page.goto("http://127.0.0.1/m/import");
  await page.addScriptTag({ content: script });
  await page.getByTestId("import-to-upload").click();
  const notice = page.getByTestId("import-opening-notice"), deposits = page.getByTestId("import-lease-note"), run = page.getByTestId("import-run");
  const notes = (rest: string) => ["3 份已經開始的租約，押金待確認。押金不會列入帳單，租金照常出帳。產生帳單前，請在帳單預覽逐份核對。", `1 份租約不是從 1 日起租，第一個月會收整月租金。${rest}`];
  const words = (verb: string) => `2 列的「期初欠款」${verb}匯入。欠款不會出現在租多啦，請另外追蹤。`;
  await page.getByTestId("import-file").setInputFiles(file(["0", "3,500", "", "NT$800"]));
  await expect(run).toBeEnabled();
  await expect(notice).toHaveText(words("不會"));
  await expect(deposits).toHaveText(notes("在檔案的第 6 列。如要按天數計算，請先清空該列的租客資料、起租日、到期日與押金，只匯入空房，再用「新增租約」建立，並勾選「首月未滿月時按日計算租金」。匯入後無法更改。"));
  await expect(page.getByTestId("import-ok-count")).toHaveText("4");
  await run.click();
  await expect(page.getByTestId("import-result")).toBeVisible();
  await expect(notice).toHaveText(words("未"));
  await expect(deposits).toHaveText(notes("匯入後無法改為按天數計算。"));
  assert.deepEqual(sent.map(body => [body.mode, body.rows.length]), [["preview", 4], ["commit", 4]]);
  assert.doesNotMatch(JSON.stringify(sent), /opening|3,?500|800/);
  // A file with the column, but without an amount: nothing to say.
  await page.getByTestId("import-again").click();
  await page.getByTestId("import-to-upload").click();
  await page.getByTestId("import-file").setInputFiles(file(["0", ""]));
  await expect(run).toBeEnabled();
  await expect(notice).toHaveCount(0);
});

test("MGT-185a-AC5: the 3.0 import table says the same, in the table and on its last page", { timeout: 180000 }, async t => {
  const opened = await mounted(t);
  if (!opened) return;
  const { page, expect, script } = opened;
  const cells: Record<string, string> = { "物件名稱": "合成物件", "地址": "台北市大安區合成路1號", "屋主姓名": "合成屋主", "出租型態": "整層", "戶別／樓層": "1F", "月租": "20000",
    "租客姓名": "合成租客", "租客電話": "0912000101", "起租日": "2025-01-01", "到期日": "2032-12-31", "押金": "20000", "繳租日": "5" };
  const csv = csvDocument([[...templateHeaders("zh-TW"), "期初欠款"], [...templateHeaders("zh-TW").map(header => cells[header] ?? ""), "3500"], templateHeaders("zh-TW").map(() => ""),
    [...templateHeaders("zh-TW").map(header => ({ "戶別／樓層": "2F", "租客電話": "0912000102", "起租日": "2031-05-15" } as Record<string, string>)[header] ?? cells[header] ?? ""), ""]]);
  const sent: string[] = [];
  await page.route("**/*", async route => {
    const url = route.request().url();
    if (url.endsWith("/api/import/mapping")) return route.fulfill({ json: { mapping: null } });
    if (!url.endsWith("/api/import")) return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW" data-page="table"><body><div id="root"></div></body></html>' });
    const body = route.request().postDataJSON() as { mode: string };
    sent.push(JSON.stringify(body));
    if (body.mode === "preview") return route.fulfill({ json: { issues: [] } });
    const result = { dryRun: false, fileName: "a.csv", created: { properties: 1, units: 1, rooms: 0, owners: 1, tenants: 0, leases: 0, vacant: 1 }, reused: { units: 0, tenants: 0, leases: 0 }, duplicateRows: 0, errors: [], warnings: [] };
    return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "result", result })}\n` });
  });
  await page.goto("http://127.0.0.1/m/import");
  await page.addScriptTag({ content: script });
  await page.locator("input[type=file]").first().setInputFiles({ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  const notice = page.getByTestId("imp-notice"), words = (verb: string) => `1 列的「期初欠款」${verb}匯入。欠款不會出現在租多啦，請另外追蹤。`;
  await expect(notice).toHaveText(words("不會"));
  await expect(page.getByTestId("imp-lease-note")).toHaveText(["1 份已經開始的租約，押金待確認。押金不會列入帳單，租金照常出帳。產生帳單前，請在帳單預覽逐份核對。", "1 份租約不是從 1 日起租，第一個月會收整月租金。在檔案的第 4 列。如要按天數計算，請先清空該列的租客資料、起租日、到期日與押金，只匯入空房，再用「新增租約」建立，並勾選「首月未滿月時按日計算租金」。匯入後無法更改。"]);
  await page.getByTestId("imp-confirm").click();
  await expect(page.getByTestId("imp-done")).toBeVisible();
  await expect(notice).toHaveText(words("未"));
  await expect(page.getByTestId("imp-lease-note")).toHaveText(["1 份已經開始的租約，押金待確認。押金不會列入帳單，租金照常出帳。產生帳單前，請在帳單預覽逐份核對。", "1 份租約不是從 1 日起租，第一個月會收整月租金。匯入後無法改為按天數計算。"]);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent.join(), /3500|"opening/);
});

test("every row with a problem is on the page, unknown columns are named, and the owner question keeps its buttons under its text", { timeout: 180000 }, async t => {
  const opened = await mounted(t);
  if (!opened) return;
  const { page, expect, script } = opened;
  const style = readFileSync("src/app/globals.css", "utf8").replace(/@import[^;]+;/g, "");
  const html = (brand: string) => `<!doctype html><html lang="zh-TW" data-brand="${brand}"><head><meta name="viewport" content="width=device-width"><style>${style}</style></head><body><div id="root"></div></body></html>`;
  let brand = "v3", known = 0;
  await page.route("**/*", async route => {
    if (!route.request().url().endsWith("/api/import")) return route.fulfill({ contentType: "text/html", body: html(brand) });
    const body = route.request().postDataJSON() as { mode: string; rows: unknown[] };
    if (body.mode === "preview") return route.fulfill({ json: { issues: known ? [{ line: known, severity: "warn", key: "im_row_exists" }] : [] } });
    const result = { dryRun: false, fileName: "a.csv", created: { properties: body.rows.length, units: 0, rooms: 0, owners: 0, tenants: 0, leases: 0, vacant: 0 }, reused: { units: 0, tenants: 0, leases: 0 }, duplicateRows: 0, warnings: [], errors: [] };
    return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "result", result })}\n` });
  });
  const line = (n: number, owner: string, rent = "20000") => [`合成物件${n}`, `台北市大安區合成路${n}號`, owner, "整層", "1F", rent, "B1-12", "0"];
  const headers = ["物件名稱", "地址", "屋主姓名", "出租型態", "戶別／樓層", "月租", "車位編號", "期初欠款"];
  const file = (rows: string[][]) => ({ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from(csvDocument([headers, ...rows])) });
  const shown = page.getByTestId("import-issue-row"), count = page.getByTestId("import-row-count"), run = page.getByTestId("import-run"), question = page.getByTestId("import-owner-question");
  const good = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => line(n, `合成屋主${n}`));
  for (brand of ["v3", ""]) {
    await page.goto("http://127.0.0.1/m/import");
    await page.addScriptTag({ content: script });
    await page.getByTestId("import-to-upload").click();
    // Rows 7 and 9 have no rent; an owner's name stands on two properties.
    await page.getByTestId("import-file").setInputFiles(file(good.map((cells, at) => at === 6 || at === 8 ? line(at + 1, cells[2], "") : at === 1 ? line(2, "合成屋主1") : cells)));
    await expect(shown).toHaveCount(7);
    await expect(shown.nth(5).locator("td").first()).toHaveText("8"); await expect(shown.nth(6).locator("td").first()).toHaveText("10");
    await expect(shown.nth(5).locator("td").nth(1)).toContainText("月租");
    await expect(count).toHaveText(/^預覽前 5 列和所有有問題的列；紅框儲存格需修正後重新上傳/);
    await expect(page.getByTestId("import-ignored-id")).toHaveText("檔案裡有 1 個欄位不會匯入：車位編號。");
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const [box, text, button] = await Promise.all([question.boundingBox(), question.locator("p").first().boundingBox(), page.getByTestId("import-owner-same").boundingBox()]);
      assert.ok(text!.width > box!.width * 0.8, `${width}: the question takes the whole width`);
      assert.ok(button!.y >= text!.y + text!.height && button!.x + button!.width <= box!.x + box!.width, `${width}: the button is under it, inside the box`);
    }
    // MGT-222-AC6: the only two rows with a problem are among the first five, and still say which row they are and everything that is wrong.
    await page.getByTestId("import-restart").click();
    const bad = line(2, "合成屋主2", ""); bad[1] = "";
    await page.getByTestId("import-file").setInputFiles(file(good.map((cells, at) => at === 1 ? bad : at === 3 ? line(4, "合成屋主4", "") : cells)));
    await expect(run).toBeEnabled(); await expect(shown).toHaveCount(5);
    const status = (at: number) => shown.nth(at).locator("td").nth(1);
    await expect(shown.nth(1).locator("td").first()).toHaveText("3"); await expect(shown.nth(3).locator("td").first()).toHaveText("5");
    await expect(status(1).locator("div")).toHaveCount(2); await expect(status(1)).toContainText("地址"); await expect(status(1)).toContainText("月租");
    await expect(status(3).locator("div")).toHaveCount(1); await expect(status(0)).toHaveText("✓ 可匯入");
    await expect(count).toHaveText(/^預覽前 5 列和所有有問題的列；/);
    // A row with only a note keeps its status beside them.
    known = 4;
    await page.getByTestId("import-restart").click();
    await page.getByTestId("import-file").setInputFiles(file(good.map((cells, at) => at === 1 ? bad : cells)));
    await expect(run).toBeEnabled(); await expect(status(2)).toContainText("已經存在"); await expect(status(1).locator("div")).toHaveCount(2);
    known = 0;
    // Nothing is wrong: the first five rows, as before.
    await page.getByTestId("import-restart").click();
    await page.getByTestId("import-file").setInputFiles(file(good));
    await expect(run).toBeEnabled(); await expect(shown).toHaveCount(5); await expect(count).toContainText("預覽前 5 列；");
    await run.click();
    await expect(page.getByTestId("import-result")).toContainText(brand ? "請到每位屋主的「帳務設定」設定管理費。設定後，才能產生屋主報表。" : "請到各物件設定代管費");
  }
});

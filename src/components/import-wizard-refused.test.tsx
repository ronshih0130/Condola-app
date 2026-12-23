import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { csvDocument } from "@/lib/spreadsheet";
import { launchMountedBrowser } from "@/server/mounted-browser";
import { templateHeaders } from "@/server/owner-import";

// The plain import page in a local headless browser, without error details (their setting is off). Only /api/import is answered here.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { ImportWizard } from "./src/components/import-wizard";
  createRoot(document.getElementById("root")).render(<LocaleProvider locale="zh-TW"><ImportWizard /></LocaleProvider>);
`;
const SEVERAL = "屋主欄一次只能填一位。如果是共同擁有，請先填其中一位；如果這是公司名稱，請先在「屋主」新增，再匯入。";

test("a row refused only when saving is shown with its sentence, wherever it is in the file, and the rest can still be imported", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [{ name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/link$|components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export default ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children);", loader: "js", resolveDir: process.cwd() }));
    } }],
  });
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

  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const sent: { mode: string; rows: { line: number; ownerName: string }[] }[] = [];
  const nothing = { properties: 0, units: 0, rooms: 0, owners: 0, tenants: 0, leases: 0, vacant: 0 };
  await page.route("**/*", async route => {
    if (!route.request().url().endsWith("/api/import")) return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' });
    const body = route.request().postDataJSON() as (typeof sent)[number];
    sent.push(body);
    if (body.mode === "preview") return route.fulfill({ json: { issues: [] } });
    const refused = body.rows.filter((row) => ["合成屋主109", "合成屋主110"].includes(row.ownerName));
    const result = { dryRun: false, fileName: "a.csv", created: refused.length ? nothing : { ...nothing, properties: body.rows.length }, reused: { units: 0, tenants: 0, leases: 0 }, duplicateRows: 0, openingMinor: 0, warnings: [],
      errors: refused.map((row) => row.ownerName === "合成屋主109" ? { line: row.line, severity: "error", key: "im_e_owner_several" }
        : { line: row.line, severity: "error", key: "im_e_phone_name", vars: { n: row.line, name: "合成租客" } }) };
    return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "result", result })}\n` });
  });
  await page.goto("http://127.0.0.1/m/import");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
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

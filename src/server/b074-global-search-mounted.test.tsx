import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { expect } from "@playwright/test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";
import type { SearchInput, SearchResult } from "../lib/global-search";

// MGT-139, R6-SEARCH frames: mount the actual ManagerShellV3, shared shell and
// search hook. Only Next routing/chrome and HTTP transport are synthetic.
const source = `
  import React, { useEffect, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { ManagerShellV3 } from "./src/components/v3/shell/manager-shell";
  import { areasFor, tabsFor } from "./src/server/nav-v3";
  const root = createRoot(document.getElementById("root"));
  window.calls = []; window.mounts = 0; window.unmounts = 0;
  window.fetch = (url, init) => new Promise(resolve => {
    const call = { url, body: JSON.parse(init.body), method: init.method, cache: init.cache,
      credentials: init.credentials, signal: init.signal, read: false };
    // Deliberately ignore abort at the transport boundary to prove that even
    // a late response resolving successfully cannot replace current results.
    call.respond = (result, ok) => resolve({ ok, json: async () => { call.read = true; return result; } });
    window.calls.push(call);
  });
  function Origin() {
    const [n, setN] = useState(0);
    useEffect(() => { window.mounts++; return () => { window.unmounts++; }; }, []);
    return <button data-testid="original-page" onClick={() => setN(n+1)}>{n}</button>;
  }
  window.mount = (locale, phone, enabled = true) => {
    const role = phone ? "admin" : "accountant";
    const session = { kind:"staff", role, locale, orgId:"org", liveOrgId:"org", userId:"user", sessionId:"session", environment:"live", needsSandbox: !enabled };
    root.render(<ManagerShellV3 areas={areasFor(session)} tabs={tabsFor(session)} locale={locale} name="Fixture"
      role={role} firm="Fixture" sandbox={false} showReset={false} hasLiveCompany={true}
      canSwitchCompany={false} todayTitle="Today" buildSha="fixture" trialBanner={<p data-testid="original-banner">Banner</p>}><Origin /></ManagerShellV3>);
  };
`;
type Call = { url: string; method: string; cache: string; credentials: string; body: SearchInput; signal: AbortSignal; read: boolean; respond: (result: SearchResult, ok: boolean) => void };
type W = { calls: Call[]; mounts: number; unmounts: number; mount: (locale: "zh-TW" | "en", phone: boolean, enabled?: boolean) => void };
const tenant = (n: number) => ({ id: String(n), name: "Fixture " + n, href: "/m/tenants/" + n, detail: "Unit 1", endDate: "2027-04-30" });
const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => tenant(i + from));
const preview: SearchResult = { sections: [
  { group: "tenants", total: 53, rows: rows(1, 5) },
  { group: "properties", total: 1, rows: [{ id: "p", name: "Building", href: "/m/properties/p", detail: null, rooms: 6, occupied: 5 }] },
  { group: "owners", total: 1, rows: [{ id: "o", name: "Owner fixture", href: "/m/owners/o", detail: null, propertyCount: 2 }] },
  { group: "archived", total: 1, rows: [{ id: "a", name: "Archived fixture", href: "/m/archive/unit/a", detail: null }] },
] };
const empty: SearchResult = { sections: [] };
let bundle: Promise<string> | undefined;
const buildBundle = () => bundle ??= (async () => {
  const { build } = await import("esbuild");
  const result = await build({
    stdin: { contents: source, loader: "tsx", resolveDir: process.cwd() },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "shell-stubs", setup(b) {
      b.onResolve({ filter: /^next\/(link|navigation)$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onResolve({ filter: /^\.\.\/\.\.\/chrome$/ }, () => ({ path: "chrome", namespace: "stub" }));
      b.onLoad({ filter: /^next\/navigation$/, namespace: "stub" }, () => ({ contents: 'export const usePathname = () => "/m"; export const useRouter = () => ({ push() {}, refresh() {} });' }));
      b.onLoad({ filter: /^next\/link$/, namespace: "stub" }, () => ({
        contents: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link({href,prefetch,children,onClick,...rest}) { return <a href={href} {...rest} onClick={e=>{e.preventDefault();onClick?.(e)}}>{children}</a> }",
        loader: "jsx", resolveDir: process.cwd(),
      }));
      b.onLoad({ filter: /^chrome$/, namespace: "stub" }, () => ({ contents: "export const LocaleLinks=()=>null, SignOutButton=()=>null, ResetButton=()=>null;" }));
    } }],
  });
  return result.outputFiles[0].text;
})();

test("MGT-139 mounted shell browser bundle has no database implementation", async () => {
  const code = await buildBundle();
  assert.match(code, /shell-search-origin/);
  assert.doesNotMatch(code, /SELECT c\.id::text|pg_advisory|node:postgres/);
});

test("MGT-139 mounted global search: responsive focus, real pagination, stale requests, states and retained page", { timeout: 120000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><html data-brand="v2" data-brand-v3=""><body><div id="root"></div></body></html>' })
    : route.abort());
  await page.goto("http://127.0.0.1/");
  await page.addStyleTag({ content: readFileSync("public/brand/v3/data-tokens.css", "utf8") });
  // shell.css starts with @import of data-tokens.css, which is injected above; the offline router aborts that fetch.
  await page.addStyleTag({ content: readFileSync("public/brand/v3/shell.css", "utf8").replace(/^@import url\("\.\/data-tokens\.css"\);\s*/, "") });
  await page.addScriptTag({ content: await buildBundle() });
  await page.evaluate(() => (window as unknown as W).mount("zh-TW", true));
  const input = page.getByTestId("global-search-input");
  const trigger = page.getByTestId("global-search-open");
  const origin = page.locator(".shell-search-origin");
  const originalPage = page.getByTestId("original-page");
  const results = page.getByTestId("global-search-results");
  const section = page.getByTestId("global-search-tenants");
  const requests = () => page.evaluate(() => (window as unknown as W).calls.map(c => ({
    url: c.url, method: c.method, cache: c.cache, credentials: c.credentials, body: c.body,
  })));
  const respond = async (i: number, result: SearchResult, ok = true) => {
    await page.waitForFunction(i => (window as unknown as W).calls.length > i, i);
    await page.evaluate(({ i, result, ok }) => (window as unknown as W).calls[i].respond(result, ok), { i, result, ok });
  };

  await originalPage.click();
  await expect(originalPage).toHaveText("1");
  await trigger.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("placeholder", "搜尋租客、單位、電話");
  await expect(origin).toBeHidden();
  await expect(originalPage).toHaveCount(1);
  await expect(page.getByTestId("original-banner")).toHaveCount(0);

  await input.fill("陳家");
  await expect(results).toHaveAttribute("aria-busy", "true");
  await respond(0, preview);
  await expect(section.locator("li")).toHaveCount(5);
  await expect(section.getByText("租約到 2027-04-30").first()).toBeVisible();
  await expect(page.getByTestId("global-search-properties").getByText("單位與物件")).toBeVisible();
  await expect(page.getByTestId("global-search-properties").getByText("6 間")).toBeVisible();
  await expect(page.getByTestId("global-search-owners").getByText("2 個物件")).toBeVisible();
  const archived = page.getByTestId("global-search-archived");
  await expect(archived.getByRole("link")).toHaveAttribute("href", "/m/archive/unit/a");
  await expect(archived.getByRole("link").getByText("封存", { exact: true })).toBeVisible();

  await section.getByRole("button", { name: "查看全部 53 筆租客" }).click();
  await respond(1, { sections: [{ group: "tenants", total: 53, rows: rows(1, 50) }] });
  await expect(section.locator("li")).toHaveCount(50);
  await section.getByRole("button", { name: "下一頁" }).click();
  await respond(2, { sections: [{ group: "tenants", total: 53, rows: rows(51, 3) }] });
  await expect(section.locator("li")).toHaveCount(3);
  await expect(section.getByText("Fixture 51", { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "下一頁" })).toHaveCount(0);
  await section.getByRole("button", { name: "上一頁" }).click();
  await respond(3, { sections: [{ group: "tenants", total: 53, rows: rows(1, 50) }] });
  await expect(section.locator("li")).toHaveCount(50);
  await results.getByRole("button", { name: "返回清單" }).click();
  await respond(4, preview);
  await expect(section.locator("li")).toHaveCount(5);
  assert.deepEqual((await requests()).slice(0, 5).map(c => c.body), [
    { q: "陳家" }, { q: "陳家", group: "tenants", page: 1 }, { q: "陳家", group: "tenants", page: 2 },
    { q: "陳家", group: "tenants", page: 1 }, { q: "陳家" },
  ]);
  assert.ok((await requests()).every(c => c.url === "/api/m/global-search" && c.method === "POST" && c.cache === "no-store" && c.credentials === "same-origin"));

  // The old fetch is already in flight when the new term is entered.
  await input.fill("舊查詢");
  await page.waitForFunction(() => (window as unknown as W).calls.length === 6);
  await input.fill("新查詢");
  await page.waitForFunction(() => (window as unknown as W).calls[5].signal.aborted);
  await respond(6, empty);
  await expect(results.getByText("找不到符合的結果")).toBeVisible();
  await respond(5, preview);
  await page.waitForFunction(() => (window as unknown as W).calls[5].read);
  await expect(results.getByText("找不到符合的結果")).toBeVisible();
  await expect(section).toHaveCount(0);

  await input.fill("失敗");
  await respond(7, empty, false);
  await expect(results.getByRole("alert")).toContainText("目前無法載入，請再試一次。");
  await results.getByRole("button", { name: "再試一次" }).click();
  await respond(8, empty);
  await expect(results.getByText("換個關鍵字，或清除搜尋看全部。")).toBeVisible();
  assert.deepEqual((await requests()).slice(7, 9).map(c => c.body), [{ q: "失敗" }, { q: "失敗" }]);
  await results.getByRole("button", { name: "清除搜尋" }).click();
  await expect(trigger).toBeFocused();
  await expect(origin).toBeVisible();
  await expect(originalPage).toHaveText("1");

  await trigger.click();
  await expect(input).toBeFocused();
  await input.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(results).toHaveCount(0);
  await trigger.click();
  await page.getByTestId("global-search-close").click();
  await expect(trigger).toBeFocused();
  await expect(originalPage).toHaveText("1");
  assert.deepEqual(await page.evaluate(() => { const w = window as unknown as W; return [w.mounts, w.unmounts]; }), [1, 0]);

  // Desktop has exactly one field; the no-phone variant uses the approved copy.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => (window as unknown as W).mount("zh-TW", false));
  await expect(input).toHaveCount(1);
  await expect(input).toHaveAttribute("placeholder", "搜尋姓名、單位");
  await expect(trigger).toBeHidden();
  await input.click();
  await input.press("Escape");
  await expect(origin).toBeVisible();
  await expect(input).not.toBeFocused();

  await page.evaluate(() => (window as unknown as W).mount("en", true));
  await expect(input).toHaveAttribute("placeholder", "Search name, unit or phone");
  await input.fill("Fixture");
  await respond(9, preview);
  const owner = page.getByTestId("global-search-owners");
  await expect(owner.getByRole("link")).toHaveText("Owner fixture");
  await page.getByTestId("global-search-close").click();
  await expect(origin).toBeVisible();

  await page.evaluate(() => (window as unknown as W).mount("en", false, false));
  await expect(input).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
});

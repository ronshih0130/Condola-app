import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// The real manager shell with its search and its quick actions. Only Next's router and the page itself are stand-ins.
const source = `
  import React from "react"; import { createRoot } from "react-dom/client";
  import { ManagerShellV3 } from "./src/components/v3/shell/manager-shell";
  import { areasFor, tabsFor } from "./src/server/nav-v3";
  const session = { kind:"staff", role:"admin", locale:"zh-TW", orgId:"org", liveOrgId:"org", userId:"user", sessionId:"session", environment:"live", needsSandbox:false };
  createRoot(document.getElementById("root")).render(<ManagerShellV3 areas={areasFor(session)} tabs={tabsFor(session)} locale="zh-TW" name="王怡君" role="admin"
    firm="安居物業管理顧問股份有限公司" sandbox={false} showReset={false} hasLiveCompany={true} canSwitchCompany={false} todayTitle="今天" buildSha="test" trialBanner={null}
    quickActions={["photo-repair","expense"]}><p data-testid="page">頁面內容</p></ManagerShellV3>);`;

test("Brand 4.0 on a phone: 「＋」 also works while search is open, and never leaves an unseen menu over the page", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const stub = { filter: /.*/, namespace: "stub" };
  const code = (await build({ stdin: { contents: source, loader: "tsx", resolveDir: process.cwd() }, bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent",
    define: { "process.env.NODE_ENV": '"test"' }, plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/(link|navigation)$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onResolve({ filter: /^\.\.\/\.\.\/chrome$/ }, () => ({ path: "chrome", namespace: "stub" }));
      b.onLoad(stub, args => ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "chrome" ? "export const LocaleLinks=()=>null, SignOutButton=()=>null, ResetButton=()=>null;"
        : args.path.endsWith("navigation") ? 'export const usePathname=()=>"/m"; export const useSearchParams=()=>new URLSearchParams(); export const useRouter=()=>({push(){},refresh(){}});'
        : "import React from 'react'; export const useLinkStatus=()=>({pending:false}); export default function Link({href,prefetch,children,...rest}){return <a href={href} {...rest}>{children}</a>}" }));
    } }] })).outputFiles[0].text;
  const css = ["v3/theme", "v3/shell", "v3/quick-actions"].map(f => readFileSync(`public/brand/${f}.css`, "utf8")).join("\n");
  const v4 = ["tokens", "bridge", "components", "shell"].map(f => readFileSync(`public/brand/v4/${f}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const open = async (on: boolean, width: number) => {
    const page = await browser.newPage({ viewport: { width, height: 740 } });
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/" ? route.fulfill({ contentType: "text/html",
      body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3="1"${on ? ' data-brand-v4="1"' : ""}><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}${on ? v4 : ""}</style><body><div id="root"></div></body></html>` })
      : route.fulfill({ status: 204, body: "" }));
    await page.goto("http://127.0.0.1/"); await page.addScriptTag({ content: code });
    await page.getByTestId("page").waitFor();
    if (process.env.ADD_SHOT) await page.waitForTimeout(150).then(() => page.screenshot({ path: `${process.env.ADD_SHOT}-${on ? "40" : "30"}-${width}.png` }));
    return page;
  };
  const page = await open(true, 390), plus = page.getByRole("button", { name: "快速動作" }), menu = page.getByRole("dialog", { name: "快速動作" });
  await plus.waitFor();
  assert.equal(await page.locator(".shell-content .v3-quick-trigger").count(), 0, "no round button over the page");
  if (process.env.ADD_SHOT) { await plus.click(); await menu.waitFor(); await page.screenshot({ path: `${process.env.ADD_SHOT}-40-open.png` }); await page.keyboard.press("Escape"); }
  await page.locator(".appbar .shell-search-trigger").click();
  await page.getByTestId("page").waitFor({ state: "hidden" });
  await plus.click(); await menu.waitFor();
  const box = (await menu.boundingBox())!;
  assert.ok(box.height > 80 && box.width > 200, "the menu is on the screen");
  assert.ok(await menu.evaluate(el => el.contains(document.activeElement)));
  await page.mouse.click(20, 700); await menu.waitFor({ state: "hidden" });
  assert.ok(await plus.evaluate(el => document.activeElement === el));
  await page.setViewportSize({ width: 1280, height: 740 }); await page.locator(".shell-add").waitFor({ state: "detached" });
  assert.equal(await page.locator(".v3-quick-trigger").count(), 0);
  await page.close();

  const before = await open(false, 390);
  await before.locator(".shell-content .v3-quick-trigger").waitFor();
  assert.equal(await before.locator(".shell-add").count(), 0, "3.0 keeps its round button");
  assert.equal(await before.locator(".v3-quick-trigger").evaluate(el => getComputedStyle(el).position), "fixed");
  assert.equal(await before.locator(".v3-quick-sheet").evaluate(el => el.closest(".shell-content") !== null), true);
  if (process.env.ADD_SHOT) for (const on of [false, true]) await (await open(on, 1280)).close();
});

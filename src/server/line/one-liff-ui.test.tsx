import React from "react";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";
import { LineSwitchRows } from "../../components/v3/shell/line-switch";
import { appReact, launchMountedBrowser } from "../mounted-browser";
const view = { autoOpen: true, csrf: "fixture", rows: [
 { ref: "staff", label: "經理・甲公司", current: false, staff: true },
 { ref: "tenant", label: "租客・乙公司", unit: "民生社區 5F", current: true, staff: false },
 { ref: "owner", label: "屋主・乙公司", current: false, staff: false },
 { ref: "sample", label: "範例公司", current: false, staff: true, sample: true },
] };
test("PLT-34-AC4 SSR uses approved SH-SWITCH text, current mark and tenant unit", () => {
 const html = renderToStaticMarkup(<LineSwitchRows view={view} locale="zh-TW" onClose={() => {}} reload={() => {}} />);
 for (const copy of ["切換身分", "切換後僅會顯示該身分可查看的資料，各身分的權限不會合併。", "關閉", "租客・乙公司", "民生社區 5F", "✓"]) assert.ok(html.includes(copy));
 assert.match(html, /aria-current="true"/); assert.doesNotMatch(html, /btn.primary|type="submit"/);
 assert.match(html, /<hr role="separator"\/>/); assert.ok(html.indexOf("範例公司") > html.indexOf("屋主・乙公司"));
});
test("PLT-34-AC4 SSR renders the first-open sheet together with the admitted portal", async () => {
 const { build } = await import("esbuild");
 const result = await build({ entryPoints: ["src/components/v3/shell/shared-shell.tsx"], bundle: true, write: false,
  platform: "node", packages: "external", format: "cjs", jsx: "automatic", plugins: [{ name: "server-shell-fixtures", setup(b) {
   b.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "fixture" }));
   b.onResolve({ filter: /\/chrome$/ }, () => ({ path: "chrome", namespace: "fixture" }));
   b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents: args.path === "link" ? "import React from 'react';export default function Link(p){return <a {...p}/>;}" : "export const LocaleLinks=()=>null;export const SignOutButton=()=>null;" }));
  } }] });
 const mod = { exports: {} as { ShellV3?: React.ComponentType<Record<string, unknown>> } };
 new Function("require", "module", "exports", result.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
 const Shell = mod.exports.ShellV3!;
 const props = { areas: [], tabs: [], path: "/t", moreOn: false, locale: "zh-TW", name: "Test", party: "t", brand: "Brand", context: "乙公司", company: "乙公司", title: "Home", menuContext: "租客・乙公司" };
 const html = renderToStaticMarkup(<Shell lineSwitchEnabled {...props} initialLineSwitch={view}><p>tenant portal</p></Shell>);
 assert.match(html, /data-testid="line-switch-sheet"/); assert.match(html, /tenant portal/);
 assert.match(html, /aria-expanded="true"/); assert.match(html, /租客・乙公司/);
 const closed = renderToStaticMarkup(<Shell lineSwitchEnabled {...props} initialLineSwitch={{ ...view, autoOpen: false }}><p>tenant portal</p></Shell>);
 assert.doesNotMatch(closed, /data-testid="line-switch-sheet"/); assert.match(closed, /data-testid="org-switch"/);
 const avatarModule = { exports: {} as { ShellV3?: React.ComponentType<Record<string, unknown>> } };
 let states = 0;
 const requireHere = createRequire(import.meta.url);
 new Function("require", "module", "exports", result.outputFiles[0].text)((name: string) => name === "react" ? { ...React,
  useState: (initial: unknown) => { const state = React.useState(initial); return ++states === 1 ? [{ kind: "avatar", top: 64, left: 8 }, () => {}] : state; },
 } : requireHere(name), avatarModule, avatarModule.exports);
 const Avatar = avatarModule.exports.ShellV3!;
 const avatarHtml = renderToStaticMarkup(<Avatar lineSwitchEnabled {...props} initialLineSwitch={view} menuExtra={<a href="/o">legacy role shortcut</a>}><p>tenant portal</p></Avatar>);
 assert.match(avatarHtml, /data-testid="avatar-menu"/); assert.doesNotMatch(avatarHtml, /legacy role shortcut/);
});
test("PLT-34-AC4 mounted first-open sheet, close-stays, context-line reopening and staff continuation at phone/desktop", { timeout: 120000 }, async t => {
 const { build } = await import("esbuild"), { chromium } = await import("@playwright/test");
 const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
 const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
 if (executablePath === null) { t.skip("No installed browser; no dependency installation authorized"); return; }
 const bundle = await build({ stdin: { contents: `
  import React from 'react'; import {createRoot} from 'react-dom/client'; import {ShellV3} from './src/components/v3/shell/shared-shell';
  createRoot(document.getElementById('root')).render(<ShellV3 lineSwitchEnabled areas={[]} tabs={[]} path='/t' moreOn={false} locale='zh-TW' name='Test' party='t' brand='Brand' context='乙公司｜Test（租客）' company='乙公司' title='Home' menuContext='租客・乙公司'><p id='portal-content'>tenant portal</p></ShellV3>);
 `, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, plugins: [appReact, { name: "shell-fixtures", setup(b) {
  b.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "stub" }));
  b.onResolve({ filter: /\/chrome$/ }, () => ({ path: "chrome", namespace: "stub" }));
  b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents: args.path === "link" ? "import React from 'react';export default function Link(p){return <a {...p}/>;}" : "export const LocaleLinks=()=>null;export const SignOutButton=()=>null;" }));
 } }] });
 const browser = await launchMountedBrowser(); t.after(() => browser.close());
 const css = readFileSync("public/brand/v3/shell.css", "utf8");
 for (const width of [390, 1280]) {
  const page = await browser.newPage({ viewport: { width, height: 850 } }); t.after(() => page.close());
  const actions: { action: string; ref?: string }[] = [];
  await page.route("**/*", async route => {
   const url = new URL(route.request().url());
   if (url.pathname === "/api/line/switch") {
    if (route.request().method() === "POST") { const action = route.request().postDataJSON(); actions.push(action); return route.fulfill({ json: action.action === "close" ? { closed: true } : { next: "/liff" } }); }
    return route.fulfill({ json: view });
   }
   if (url.pathname === "/t") return route.fulfill({ contentType: "text/html", body: `<html data-brand="v2" data-brand-v3><head><style>${css}</style></head><body><div id="root"></div></body></html>` });
   if (url.pathname === "/liff") return route.fulfill({ contentType: "text/html", body: "<div id='external-bridge'></div>" });
   return route.abort();
  });
  await page.goto("http://127.0.0.1/t"); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.getByTestId("line-switch-sheet").waitFor(); assert.equal(await page.locator("#portal-content").textContent(), "tenant portal");
  assert.equal(await page.locator('.line-switch-row[aria-current="true"]').innerText(), "租客・乙公司\n民生社區 5F\n✓");
  assert.ok((await page.locator(".line-switch-row").first().boundingBox())!.height >= 44);
  await page.locator(".line-switch-close").click(); await page.getByTestId("line-switch-sheet").waitFor({ state: "detached" });
  assert.equal(new URL(page.url()).pathname, "/t"); assert.equal(await page.locator("#portal-content").textContent(), "tenant portal");
  await page.locator('[data-testid="org-switch"]:visible').first().click(); await page.getByTestId("line-switch-sheet").waitFor();
  await page.getByRole("menuitem", { name: "經理・甲公司" }).click(); await page.waitForURL("**/liff");
  assert.ok(actions.some(action => action.action === "close")); assert.ok(actions.some(action => action.action === "select" && action.ref === "staff"));
 }
});

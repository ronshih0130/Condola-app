import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { PropertyNewForm } from "../components/v3/m/properties/new-flow";
import { PropertyNewV4 } from "../components/v4/property-new";
import { appReact, launchMountedBrowser } from "./mounted-browser";

(globalThis as { React?: typeof React }).React = React;
const html = (node: ReactElement) => renderToStaticMarkup(node).replaceAll("<!-- -->", "");

test("the frame keeps the way back; the form has one button, the 3.0 fields and no doubled summary on a phone", () => {
  const form = (v4: boolean) => html(<PropertyNewV4 locale="zh-TW"><PropertyNewForm v4={v4} owners={[]} properties={[]} submit={async () => ({ ok: true, href: "/x" })} go={() => {}} /></PropertyNewV4>);
  const now = form(true), old = form(false), ids = (out: string) => [...out.matchAll(/<(?:input|button)[^>]*?(?:id|data-testid|data-value)="([^"]+)"/g)].map(m => m[1]);
  assert.match(now, /href="\/m\/properties"[\s\S]*物件<\/a>[\s\S]*<h1 class="b4-h1">新增物件<\/h1>/);
  assert.deepEqual(ids(now), ids(old));
  assert.match(now, /單位號碼<span class="v3k-field-mark">（選填）/); assert.doesNotMatch(now, /（必填）|v3k-card/);
  assert.match(now, /<section class="b4-new-sum" data-quiet="true"/);
  assert.match(old, /（必填）[\s\S]*v3k-card/); assert.doesNotMatch(old, /b4-new-|b4-m|b4-facts/);
});

test("route: 4.0 only with the switch on, for admins and managers only, with the same owners, properties and action", async () => {
  const file = "src/components/v3/m/properties/new-page.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), action = () => {}, owners = [{ id: "o1" }], properties = [{ id: "p1" }], Flow = () => null;
  const draw = async (on: boolean, role = "manager") => {
    const stubs: Record<string, object> = { "next/navigation": { redirect: (to: string) => { throw new Error(to); } }, "../../../../server/b042b-actions": { actionCreatePropertyV3: action }, "./new-flow": { PropertyNewFlow: Flow },
      "../../../../server/b042b-property-new": { listB042bOwners: async () => owners, listB042bPropertyChoices: async () => properties }, "../../../../server/brand-v4": { pageBrandV4: async () => on } };
    const compiled = { exports: {} as { PropertyNewV3Page: (props: object) => Promise<ReactElement<{ children: ReactElement | ReactElement[] }>> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[name] ?? real(name), compiled.exports, compiled);
    const page = await compiled.exports.PropertyNewV3Page({ session: { orgId: "o", role, locale: "zh-TW" } });
    const flow = [page.props.children].flat().find(child => child?.type === Flow) as ReactElement;
    return { type: page.type, flow: flow.props };
  };
  assert.deepEqual(await draw(false), { type: "section", flow: { owners, properties, submit: action } });
  assert.deepEqual(await draw(true), { type: PropertyNewV4, flow: { v4: true, owners, properties, submit: action } });
  await assert.rejects(draw(true, "accountant"), /\/m\/noperm\?need=props\.edit/);
});

const source = `
  import React from "react"; import { createRoot } from "react-dom/client"; import { PropertyNewFlow } from "./src/components/v3/m/properties/new-flow";
  window.calls = []; window.pushed = [];
  createRoot(document.getElementById("root")).render(<PropertyNewFlow v4 owners={[{ id: "owner-1", name: "示範屋主", phoneTail: "678", properties: [], propertyCount: 0 }]}
    properties={[{ id: "prop-1", name: "示範公寓", ownerName: "示範屋主" }]} newToken={() => "token"} submit={input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }))} />);
`;
type W = { calls: { input: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }[]; pushed: string[] };

test("mounted: duplicate room numbers are named; after a failure the one button repeats the same request, and a changed form sends the change", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild"), { chromium } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ push: href => { window.pushed.push(href); } });", loader: "js" }));
    } }] });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.request().url().startsWith("http://127.0.0.1/") ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
  await page.goto("http://127.0.0.1/"); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const id = (name: string) => page.locator(`[data-testid="${name}"]`), calls = () => page.evaluate(() => (window as unknown as W).calls.map(call => call.input));
  const fail = () => page.evaluate(() => (window as unknown as W).calls.at(-1)!.reject(new Error("down")));
  await page.fill("#b042b-name", "示範新屋"); await page.click('[data-value="by_room"]');
  await id("b042b-room-count").fill("2"); const chips = id("b042b-room-chips").locator("input");
  await chips.nth(1).fill("房間 A"); await id("b042b-next").click();
  assert.match(await id("b042b-flow").innerText(), /此房號已在使用。/); assert.equal(await id("b042b-flow").getAttribute("data-step"), "1");
  await chips.nth(1).fill("房間 B"); await id("b042b-next").click();
  assert.equal(await id("b042b-flow").getAttribute("data-step"), "2"); assert.equal(await id("b042b-summary").getAttribute("data-quiet"), null);
  // Skipping the owner fails: the same button now repeats exactly that request.
  await id("b042b-skip").click(); await fail(); await id("b042b-retry").click();
  const [first, second] = await calls(); assert.deepEqual(second, first); assert.deepEqual(first.owner, { mode: "skip" });
  await fail(); await id("b042b-retry").waitFor();
  // Something changed: it is the ordinary button again and sends what is on the screen, still with the same token.
  await page.click('[data-value="existing"]'); assert.equal(await id("b042b-retry").count(), 0);
  await page.click('[role="radio"]:has-text("示範屋主")'); await id("b042b-create").click();
  const third = (await calls())[2]; assert.deepEqual(third.owner, { mode: "existing", id: "owner-1" }); assert.equal(third.submitToken, first.submitToken);
  await page.evaluate(() => (window as unknown as W).calls.at(-1)!.resolve({ ok: true, href: "/m/properties/new-id?created=v3" }));
  await page.waitForFunction(() => (window as unknown as W).pushed.length === 1);
  assert.equal((await calls()).length, 3);
});

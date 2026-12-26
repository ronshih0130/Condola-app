import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

type Call = { url: string; method: string; body: Record<string, unknown> | string };
type Harness = { calls: Call[]; create: unknown; uploadOk: boolean; confirm: unknown; pushes: string[] };

async function mount(t: { after: (fn: () => unknown) => void }, initialUnitId?: string) {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {PhotoRepairForm} from './src/components/v3/m/photo-repair/form';
      window.calls=[];window.pushes=[];window.create='throw';window.uploadOk=false;window.confirm={ok:true};
      window.fetch=async(url,options)=>{
        window.calls.push({url,method:options.method,body:options.method==='PUT'?options.body.name:JSON.parse(options.body)});
        if(url==='/api/m/photo-repair'){
          if(window.create==='throw')throw Error('offline');
          return {ok:window.create.ok,json:async()=>window.create};
        }
        if(url==='/api/tickets/photos/sign')return {ok:true,json:async()=>({path:'photo-path',uploadUrl:'https://storage.example/upload',uploadToken:'fixture-grant',token:'fixture-token'})};
        if(url==='https://storage.example/upload')return {ok:window.uploadOk};
        if(url==='/api/tickets/photos/confirm'){
          if(window.confirm==='throw')throw Error('offline');
          return {ok:window.confirm.ok,json:async()=>window.confirm};
        }
        throw Error('unexpected request');
      };
      const units=[{unitId:'a',propertyName:'甲物件',unitLabel:'101',status:'one'},
        {unitId:'b',propertyName:'甲物件',unitLabel:'102',status:'vacant'},
        {unitId:'c',propertyName:'乙物件',unitLabel:'201',status:'multiple'},
        {unitId:'d',propertyName:'乙物件',unitLabel:'202',status:'one'}];
      createRoot(document.getElementById('root')).render(<PhotoRepairForm units={units} initialUnitId={${JSON.stringify(initialUnitId)}} cancelHref="/m/units/a"/>);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    plugins: [appReact, { name: "router", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "nav", namespace: "stub" }));
      b.onLoad({ filter: /^nav$/, namespace: "stub" }, () => ({ contents: "export const useRouter=()=>({push:href=>window.pushes.push(href)});" }));
    } }],
  });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  const stylesheets = ["/brand/v2/theme.css", "/brand/v3/theme.css", "/brand/v3/data-tokens.css", "/brand/v3/components.css", "/brand/v3/photo-repair.css"];
  await page.route("**/*", route => {
    const url = route.request().url();
    if (url === "http://127.0.0.1/") return route.fulfill({ contentType: "text/html",
      body: '<!doctype html><html data-brand="v2" data-brand-v3="1"><head><link rel="stylesheet" href="/brand/v2/theme.css"><link rel="stylesheet" href="/brand/v3/theme.css"></head><body><div id="root"></div></body></html>' });
    const sheet = stylesheets.find(path => url === `http://127.0.0.1${path}`);
    return sheet ? route.fulfill({ contentType: "text/css", path: `public${sheet}` }) : route.fulfill({ contentType: "text/css", body: "" });
  });
  const load = async () => {
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => [...document.styleSheets].some(sheet => sheet.href?.endsWith("/brand/v3/components.css")));
  };
  await load();
  return { page, load };
}
// §4 唯讀 (Design 12/07 on #492): a field the attempt locks is plain text, not a disabled input.
const readOnly = (page: import("playwright").Page, id: string) => page.locator(`[data-kit-field="${id}"][data-readonly] dd`);
const photo = { name: "leak.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]) };
const vacant = "此單位目前沒有進行中的租約，暫時無法建立報修。";
const multiple = "此單位有多份進行中的租約，請至維修頁選擇租約後建立報修。";

test("MGT-143-AC3: photo-first controls, property groups, prefill hint, local and server unit blocks", { timeout: 120000 }, async t => {
  const { page } = await mount(t, "b");
  const unit = page.getByLabel("單位（必填）"), input = page.getByLabel("照片（必填）"), submit = page.getByRole("button", { name: "建立報修" });
  await unit.waitFor();
  assert.equal(await page.getByRole("heading").textContent(), "拍照建立報修：先上傳照片，再補充說明。");
  // Spec-Change: hub 96d871e9 §4.1 — hidden, typed picker with no camera-only capture.
  assert.equal(await input.getAttribute("accept"), "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif");
  assert.equal(await input.getAttribute("capture"), null);
  assert.equal(await input.getAttribute("hidden"), "");
  assert.equal(await page.getByText("照片（必填）", { exact: true }).isVisible(), true);
  assert.equal(await submit.getAttribute("aria-disabled"), "true");
  assert.equal(await unit.inputValue(), "b");
  const description = page.getByLabel("發生什麼事");
  assert.equal(await unit.getAttribute("class"), "v3k-input");
  assert.equal(await description.getAttribute("class"), "v3k-input");
  assert.equal(await description.getAttribute("maxlength"), "200");
  assert.deepEqual(await unit.locator("optgroup").evaluateAll(groups => groups.map(group => group.getAttribute("label"))), ["甲物件", "乙物件"]);
  assert.deepEqual(await unit.locator("option").allTextContents(), ["甲物件 101", "甲物件 102", "乙物件 201", "乙物件 202"]);
  assert.equal(await page.getByText("已依前一頁帶入，可修改。").isVisible(), true);
  await input.setInputFiles(photo);
  await page.getByText("leak.jpg").waitFor();
  assert.equal(await page.getByText("leak.jpg").isVisible(), true);
  assert.equal(await page.getByRole("alert").textContent(), vacant);
  assert.equal(await submit.isDisabled(), true);
  await unit.selectOption("c");
  assert.equal(await page.getByRole("alert").textContent(), multiple);
  assert.equal(await submit.isDisabled(), true);
  await unit.selectOption("a");
  assert.equal(await submit.isDisabled(), false);
  assert.equal(await page.locator("button.v3k-btn-solid").count(), 1);
  assert.equal(await page.getByRole("link", { name: "取消" }).getAttribute("href"), "/m/units/a");
  await page.evaluate(() => { (window as unknown as Harness).create = { ok: false, error: "multiple" }; });
  await submit.click();
  await page.getByText(multiple).waitFor();
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "再試一次" }).count(), 0);
  await unit.selectOption("d");
  assert.equal(await submit.isDisabled(), false);
});

test("MGT-143-AC3: retry preserves create identity, upload failure and reload never recreate, confirm replay is idempotent", { timeout: 120000 }, async t => {
  const { page, load } = await mount(t);
  const unit = page.getByLabel("單位（必填）"), input = page.getByLabel("照片（必填）"), description = page.getByLabel("發生什麼事");
  const submit = page.getByRole("button", { name: "建立報修" }), failed = page.getByText("尚未儲存成功，請再試一次。");
  assert.equal(await page.getByRole("button", { name: "再試一次" }).count(), 0, "one action on failure: 建立報修 retries");
  const calls = () => page.evaluate(() => (window as unknown as Harness).calls);
  const storage = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("b074-photo-repair") ?? "null"));
  await unit.waitFor();
  await page.waitForFunction(() => document.querySelector("fieldset")?.disabled === false);
  assert.equal(await page.getByText("已依前一頁帶入，可修改。").count(), 0);
  assert.equal(await submit.isDisabled(), true, "photo required");
  assert.equal(await submit.getAttribute("aria-disabled"), "true");
  assert.equal(await submit.getAttribute("disabled"), null);
  await submit.focus();
  assert.equal(await submit.evaluate(el => document.activeElement === el), true);
  await submit.press("Enter");
  assert.equal(await page.getByRole("button", { name: "選擇圖片" }).evaluate(el => document.activeElement === el), true);
  assert.deepEqual(await calls(), []);
  await submit.evaluate(el => (el as HTMLButtonElement).click());
  assert.equal(await page.getByRole("button", { name: "選擇圖片" }).evaluate(el => document.activeElement === el), true);
  assert.deepEqual(await calls(), []);
  // A real pointer click must show the kit focus ring too, not only keyboard focus.
  await submit.click({ force: true });
  const choose = page.getByRole("button", { name: "選擇圖片" });
  assert.equal(await choose.evaluate(el => document.activeElement === el), true);
  const outline = await choose.evaluate(el => {
    const style = getComputedStyle(el);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth), offset: style.outlineOffset };
  });
  assert.equal(outline.style, "solid");
  assert.ok(outline.width > 0);
  assert.equal(outline.offset, "2px");
  await description.click();
  assert.equal(await choose.getAttribute("data-programmatic-focus"), null);
  assert.deepEqual(await calls(), []);
  await unit.selectOption("d"); await description.fill("漏水"); await input.setInputFiles(photo);
  await page.getByText("leak.jpg").waitFor();
  assert.deepEqual(await calls(), [], "selection never uploads or creates before save");
  await submit.click(); await failed.waitFor();
  assert.equal(await page.getByRole("alert").textContent(), "尚未儲存成功，請再試一次。");
  const first = (await calls())[0];
  assert.match(String(first.body && typeof first.body === "object" && first.body.requestId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(first.body, { unitId: "d", description: "漏水", requestId: (await storage()).requestId });
  assert.equal(await readOnly(page, "photo-repair-description").textContent(), "漏水");
  assert.equal(await readOnly(page, "photo-repair-unit").textContent(), "乙物件 202");
  assert.equal(await unit.count(), 0, "locked 單位 is text, not a select");
  assert.equal(await description.count(), 0, "locked 發生什麼事 is text, not an input");
  assert.equal(await page.getByText("leak.jpg").isVisible(), true);
  await submit.click(); await failed.waitFor();
  assert.deepEqual((await calls())[1], first);
  await page.evaluate(() => { (window as unknown as Harness).create = { ok: true, ticketId: "repair-id" }; });
  await submit.click(); await failed.waitFor();
  assert.deepEqual((await calls()).slice(-3).map(c => c.url), ["/api/m/photo-repair", "/api/tickets/photos/sign", "https://storage.example/upload"]);
  assert.equal((await storage()).ticketId, "repair-id");
  // Reload after the PUT failure: a file input must be reselected, but the existing repair and create body survive.
  await load(); await failed.waitFor();
  assert.equal(await readOnly(page, "photo-repair-unit").textContent(), "乙物件 202");
  assert.equal(await readOnly(page, "photo-repair-description").textContent(), "漏水");
  assert.equal(await submit.isDisabled(), true);
  await input.setInputFiles(photo);
  await page.getByText("leak.jpg").waitFor();
  await page.evaluate(() => { const h = window as unknown as Harness; h.uploadOk = true; h.confirm = "throw"; });
  await submit.click(); await failed.waitFor();
  const uploaded = await calls();
  assert.deepEqual(uploaded.map(c => c.url), ["/api/tickets/photos/sign", "https://storage.example/upload", "/api/tickets/photos/confirm"]);
  assert.deepEqual(uploaded[0].body, { ticketId: "repair-id", fileName: "leak.jpg", mime: "image/jpeg", size: photo.buffer.length });
  assert.deepEqual(uploaded[2].body, { ticketId: "repair-id", fileName: "leak.jpg", mime: "image/jpeg", size: photo.buffer.length, path: "photo-path", uploadToken: "fixture-grant", internal: false });
  assert.equal(await page.getByRole("img", { name: "照片", exact: true }).isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "換一張" }).count(), 0);
  // Confirmation might have landed: even across a reload retry precisely the same path.
  await load(); await failed.waitFor();
  assert.equal(await page.getByText("leak.jpg", { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "換一張" }).count(), 0);
  assert.equal(await page.getByRole("img", { name: "照片", exact: true }).count(), 0);
  await page.evaluate(() => { (window as unknown as Harness).confirm = { ok: true }; });
  await submit.click();
  await page.waitForFunction(() => (window as unknown as Harness).pushes.length === 1);
  assert.deepEqual(await calls(), [uploaded[2]]);
  assert.deepEqual(await page.evaluate(() => (window as unknown as Harness).pushes), ["/m/tickets/repair-id"]);
  assert.equal(await storage(), null);
});

test("MGT-143-AC3: a prefilled unit's hint disappears when the attempt locks the fields, including after reload", { timeout: 120000 }, async t => {
  const { page, load } = await mount(t, "d");
  const unit = page.getByLabel("單位（必填）"), description = page.getByLabel("發生什麼事");
  const hint = page.getByText("已依前一頁帶入，可修改。");
  await page.waitForFunction(() => document.querySelector("fieldset")?.disabled === false);
  assert.equal(await unit.isEnabled(), true);
  assert.equal(await hint.isVisible(), true);
  await description.fill("漏水");
  await page.getByLabel("照片（必填）").setInputFiles(photo);
  await page.getByText("leak.jpg").waitFor();
  await page.getByRole("button", { name: "建立報修" }).click();
  const failed = page.getByText("尚未儲存成功，請再試一次。");
  await failed.waitFor();
  assert.equal(await unit.count(), 0);
  assert.equal(await description.count(), 0);
  assert.equal(await readOnly(page, "photo-repair-unit").textContent(), "乙物件 202");
  assert.equal(await readOnly(page, "photo-repair-description").textContent(), "漏水");
  assert.equal(await hint.count(), 0);
  await load();
  await failed.waitFor();
  assert.equal(await readOnly(page, "photo-repair-unit").textContent(), "乙物件 202");
  assert.equal(await readOnly(page, "photo-repair-description").textContent(), "漏水");
  assert.equal(await unit.count(), 0);
  assert.equal(await description.count(), 0);
  assert.equal(await hint.count(), 0);
});

import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

/* The real dialog of 房間資料; only the save and the router are made up. */
test("房間資料: the price follows the chosen way, what was typed comes back, and hidden fields send what is stored", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild"), { expect } = await import("playwright/test");
  const bundle = await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';
    import {Mgt178RoomFacts} from './src/components/v3/m/properties/room-facts';
    const values={label:'A',roomType:'suite',area:'',rent:'8000',electricity:'by_reading',notes:'',rate:'5',rateReason:'stored'};
    const option=value=>({value,label:value||'none'});
    window.sent=[];
    const save=async form=>{window.sent.push(['electricity','rate','rateReason'].map(name=>form.getAll(name).join('|')));return {state:'saved'}};
    const root=createRoot(document.getElementById('root'));
    window.land=(way,ways)=>root.render(<Mgt178RoomFacts locale="zh-TW" kind="room" id="r" facts={[]} values={{...values,electricity:way}} showRent editable
      roomTypes={[option('suite')]} electricity={ways.map(option)} save={save}/>);
    window.land('by_reading',['','by_reading','shared','tenant_direct']);`, resolveDir: process.cwd(), loader: "tsx" },
  bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"test"' },
  plugins: [appReact, { name: "stubs", setup(b) {
    b.onResolve({ filter: /mgt178-actions$|mgt172-actions$|^next\/navigation$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "js", contents: args.path === "next/navigation"
      ? "const router={refresh(){}};export const useRouter=()=>router;" : "export const actionMgt178SaveRoom=null,actionMgt172RoomInvite=null;" }));
  } }] });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  await page.setContent('<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const choice = page.locator("#mgt178-electricity"), rate = page.locator("#mgt178-rate"), reason = page.locator("#mgt178-rateReason");
  const open = () => page.getByTestId("mgt178-edit").click();
  const submit = async (sent: number) => { await page.getByTestId("mgt178-save").click(); await expect.poll(() => page.evaluate("window.sent.length")).toBe(sent); await expect(choice).toBeHidden(); };
  await open();
  await expect(rate).toHaveValue("5"); await expect(reason).toHaveValue("stored");
  await rate.fill("7"); await reason.fill("typed");
  for (const way of ["shared", "tenant_direct", ""]) { await choice.selectOption(way); await expect(rate).toHaveCount(0); await expect(reason).toHaveCount(0); }
  await choice.selectOption("by_reading"); await expect(rate).toHaveValue("7"); await expect(reason).toHaveValue("typed");
  await rate.fill(""); await expect(reason).toHaveCount(0);
  await rate.fill("8"); await expect(reason).toHaveValue("typed");
  await submit(1);
  // Typed, then hidden: the stored price and reason go along.
  await open(); await expect(rate).toHaveValue("5");
  await rate.fill("9"); await reason.fill("typed"); await choice.selectOption("shared"); await submit(2);
  // Hidden after a wrong price: no error is left that nobody can see.
  await open(); await rate.fill("abc"); await page.getByTestId("mgt178-save").click(); await expect(page.locator("#mgt178-rate-error")).toBeVisible();
  await choice.selectOption("tenant_direct"); await expect(page.getByTestId("mgt178-fix")).toHaveCount(0); await submit(3);
  assert.deepEqual(await page.evaluate("window.sent"), [["by_reading", "8", "typed"], ["shared", "5", "stored"], ["tenant_direct", "5", "stored"]]);
  // Opened again before the page has the saved values: the choice on screen stays the one that is sent, never 未設定.
  await open(); await page.evaluate("window.land('shared',['','submeter','shared','tenant_direct'])");
  await expect(choice).toHaveValue("by_reading"); await submit(4);
  assert.equal(await page.evaluate("window.sent[3][0]"), "by_reading");
  await open(); await expect(choice).toHaveValue("shared"); await expect(rate).toHaveCount(0);
  // Price and reason cleared together: both go empty. Only the price cleared: the reason stays.
  await choice.selectOption("submeter"); await rate.fill("5"); await reason.fill(""); await rate.fill(""); await submit(5);
  await open(); await choice.selectOption("submeter"); await rate.fill(""); await submit(6);
  assert.deepEqual(await page.evaluate("window.sent.slice(4)"), [["submeter", "", ""], ["submeter", "", "stored"]]);
});

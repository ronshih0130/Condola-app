import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { launchMountedBrowser } from "./mounted-browser";

// Actual UI component; synthetic availability fixtures only, no application destinations or writes.
test("MGT-143 R6-FAB mounted: mobile only, admitted choices only, close/focus, one callback", {timeout:120000}, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';
    import {ManagerQuickActions} from './src/components/v3/m/quick-actions/quick-actions';const root=createRoot(document.getElementById('root'));
    window.picked=[];window.mount=(available)=>root.render(<ManagerQuickActions locale="zh-TW" available={available} onChoose={action=>window.picked.push(action)}/>);
    window.mount(['photo-repair','record-money','expense']);`,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,platform:"browser",jsx:"automatic",logLevel:"silent",define:{"process.env.NODE_ENV":'"test"'}});
  const browser=await launchMountedBrowser();t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:800}});const css=readFileSync("public/brand/v3/theme.css","utf8")+readFileSync("public/brand/v3/quick-actions.css","utf8");
  await page.route("**/*",route=>{const url=route.request().url();if(url==="http://127.0.0.1/")return route.fulfill({contentType:"text/html",body:`<html data-brand="v2" data-brand-v3 lang="zh-TW"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script src="/bundle.js"></script></html>`});if(url==="http://127.0.0.1/bundle.js")return route.fulfill({contentType:"application/javascript",body:bundle.outputFiles[0].text});return route.abort();});
  await page.goto("http://127.0.0.1/");
  const trigger=page.getByRole("button",{name:"快速動作"});const dialog=page.getByRole("dialog",{name:"快速動作"});
  await trigger.waitFor();const box=await trigger.boundingBox();assert.ok(box&&box.width>=44&&box.height>=44&&box.y+box.height<800-64);
  await trigger.click();await dialog.waitFor();for(const name of ["拍照建立報修","記錄收到的錢","記一筆支出"])assert.ok(await dialog.getByRole("button",{name:new RegExp(name)}).isVisible());
  assert.match(await dialog.textContent()??"",/現金、轉帳/); await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});assert.ok(await trigger.evaluate(el=>document.activeElement===el));
  type Harness={mount:(a:string[])=>void;picked:string[]};
  await page.evaluate(()=> (window as unknown as Harness).mount(["expense"]));
  await trigger.click();await dialog.waitFor();await dialog.getByRole("button",{name:"記一筆支出"}).waitFor();
  assert.equal(await dialog.getByRole("button").count(),1);await dialog.getByRole("button",{name:"記一筆支出"}).click();await dialog.waitFor({state:"hidden"});
  assert.deepEqual(await page.evaluate(()=>(window as unknown as Harness).picked),["expense"]);
  await page.evaluate(()=> (window as unknown as Harness).mount([]));await trigger.waitFor({state:"hidden"});
  await page.evaluate(()=> (window as unknown as Harness).mount(["record-money"]));await trigger.waitFor();await trigger.click();await dialog.waitFor();
  await page.setViewportSize({width:1280,height:800});await page.locator(".v3-quick-trigger").waitFor({state:"detached"});await page.locator("dialog.v3-quick-sheet").waitFor({state:"detached"});
  assert.deepEqual(await page.evaluate(()=>(window as unknown as Harness).picked),["expense"]);
  await page.setViewportSize({width:390,height:800});await trigger.waitFor();assert.equal(await page.locator("dialog.v3-quick-sheet").getAttribute("open"),null);assert.equal(await dialog.isVisible(),false);
});

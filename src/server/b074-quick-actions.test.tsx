import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// Actual UI component; synthetic availability fixtures only, no application destinations or writes.
test("MGT-143 R6-FAB mounted: mobile only, admitted choices only, close/focus, one callback", {timeout:120000}, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';
    import {ManagerQuickActions} from './src/components/v3/m/quick-actions/quick-actions';const root=createRoot(document.getElementById('root'));
    window.picked=[];window.mount=(available)=>root.render(<ManagerQuickActions locale="zh-TW" available={available} onChoose={action=>window.picked.push(action)}/>);
    window.mount(['photo-repair','record-money','expense']);`,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,platform:"browser",plugins:[appReact],jsx:"automatic",logLevel:"silent",define:{"process.env.NODE_ENV":'"test"'}});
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

test("Brand 4.0: the button stands in the top bar between search and the avatar, and its menu opens below the bar", {timeout:120000}, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';
    import {ManagerQuickActions} from './src/components/v3/m/quick-actions/quick-actions';
    const app=createRoot(document.getElementById('root'));window.picked=[];
    window.mount=(available)=>app.render(<ManagerQuickActions locale="zh-TW" available={available} onChoose={action=>window.picked.push(action)}/>);
    window.mount(['photo-repair','expense']);`,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,platform:"browser",plugins:[appReact],jsx:"automatic",logLevel:"silent",define:{"process.env.NODE_ENV":'"test"'}});
  const browser=await launchMountedBrowser();t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:360,height:740}});
  const css=["v3/theme","v3/shell","v3/quick-actions","v4/tokens","v4/bridge","v4/shell"].map(f=>readFileSync(`public/brand/${f}.css`,"utf8")).join("\n");
  const html=(bell:string)=>`<!doctype html><html data-brand="v2" data-brand-v3 data-brand-v4 lang="zh-TW"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><body><div class="v3-shell"><header class="appbar navy"><div class="wm">租多啦</div><div class="cap">安居物業</div><button class="shell-search-trigger" aria-label="搜尋">s</button>${bell}<button class="shell-avatar" aria-label="帳號">王</button></header><div class="main shell-content"><div id="root"></div></div></div></body></html>`;
  let bell="";
  await page.route("**/*",route=>route.request().url()==="http://127.0.0.1/"?route.fulfill({contentType:"text/html",body:html(bell)}):route.fulfill({contentType:"text/plain",body:""}));
  for (bell of ["",'<a class="shell-bell" href="#" aria-label="通知">b</a>']) {
    await page.goto("http://127.0.0.1/");await page.addScriptTag({content:bundle.outputFiles[0].text});
    const trigger=page.getByRole("button",{name:"快速動作"}),dialog=page.getByRole("dialog",{name:"快速動作"});
    await page.locator(".shell-add .v3-quick-trigger").waitFor();
    const at=async(name:string)=>(await page.locator(name).boundingBox())!;
    const search=await at(".shell-search-trigger"),plus=await at(".v3-quick-trigger"),avatar=await at(".shell-avatar"),bar=await at(".appbar");
    assert.ok(plus.width>=44&&plus.height>=44,"a 44 px target");
    assert.ok(search.x+search.width<=plus.x&&plus.x+plus.width<=avatar.x&&avatar.x+avatar.width<=360,"search, add, avatar in one row");
    assert.ok(Math.abs(plus.y+plus.height/2-(avatar.y+avatar.height/2))<=2);
    // The keyboard meets them in the same order as the eye.
    await page.locator(".shell-search-trigger").focus();await page.keyboard.press("Tab");assert.ok(await trigger.evaluate(el=>document.activeElement===el));
    await trigger.click();await dialog.waitFor();const box=(await dialog.boundingBox())!;
    assert.ok(box.y>=bar.y+bar.height&&box.x>=0&&box.x+box.width<=360,"the menu is below the bar");
    assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)),"focus goes into the menu");
    await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});assert.ok(await trigger.evaluate(el=>document.activeElement===el));
    await trigger.click();await dialog.waitFor();await page.mouse.click(20,700);await dialog.waitFor({state:"hidden"});
    await trigger.click();await dialog.getByRole("button",{name:"記一筆支出"}).click();
    assert.deepEqual(await page.evaluate(()=>(window as unknown as {picked:string[]}).picked),["expense"]);
    if (process.env.QUICK_SHOT) { await trigger.click();await dialog.waitFor();await page.screenshot({path:`${process.env.QUICK_SHOT}-${bell?"bell":"plain"}.png`});await page.keyboard.press("Escape"); }
    await page.setViewportSize({width:1280,height:800});await page.locator(".shell-add").waitFor({state:"detached"});
    await page.setViewportSize({width:360,height:740});await trigger.waitFor();
  }
});

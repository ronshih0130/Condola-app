import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("MGT-166-AC1 hub #135: threshold pins 960px despite inherited 14px", () => {
  const css = readFileSync("public/brand/v3/shell.css", "utf8");
  assert.match(css, /@container wide-list \(min-width:960px\)/);
  assert.doesNotMatch(css, /min-width:60em/);
});
test("MGT-166-AC7: no money pill filters or narrow table/nav wrappers", () => {
  const money = readFileSync("src/components/v3/m/money/money.tsx", "utf8");
  const repair = readFileSync("src/components/v3/m/tickets/ops.tsx", "utf8");
  assert.doesNotMatch(money, /v3-wide-filters/);
  for (const text of [money, repair]) assert.doesNotMatch(text, /<div className=\{wide \? "v3-narrow-only"/);
});

import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { build } from "esbuild";
import { brandRoot } from "../lib/brand-root";
import { moneyViews, repairViews, listSlots } from "./b131-render-fixtures";
import type { Session } from "./types";
import type { MoneyPage } from "../components/v3/m/money/money";
import type { RepairsView } from "../components/v3/m/tickets/ops";

const session: Session = { kind:"staff", role:"admin", orgId:"org", liveOrgId:"org", userId:"user", sessionId:"session", name:"Synthetic", email:"", locale:"zh-TW", environment:"live", calendar:"gregorian", leaseId:null };
const bill = { leaseId:"synthetic-lease", month:"2026-11", place:"信義路 2 樓", tenantName:"測試租客", currency:"TWD", dueDate:"2026-11-20", propertyToday:"2026-11-25", totalMinor:"1200000", confirmedMinor:"200000", remainingMinor:"1000000", status:"reported" as const };
const report = { id:"synthetic-report", leaseId:bill.leaseId, place:bill.place, tenantName:bill.tenantName, amountMinor:"1000000", currency:"TWD", paidOn:"2026-11-25", submittedAt:"2026-11-25T00:00:00Z", source:"tenant_portal" as const, bankTransactionId:null, proofFileId:null, billRows:[{leaseId:bill.leaseId, month:bill.month}], attachment:"allocation" as const };
const money: React.ComponentProps<typeof MoneyPage> = { session, month:bill.month, tab:"all", payConfirm:true, highlight:bill.leaseId,
  bills:{state:"ready", month:bill.month, today:bill.propertyToday, timezone:"Asia/Taipei", population:"rent_roll_active_unarchived", counts:{all:1,reported:1,paid:0,overdue:0,due_today:0,future:0}, filteredCount:1, totals:[], outstanding:{leaseCount:1,currencies:[]}, rows:[bill], nextCursor:null,
    filteredTotals:[{status:"reported",currency:"TWD",count:45,totalMinor:"54000000",confirmedMinor:"9000000",remainingMinor:"45000000"}]},
  reports:{state:"ready",month:bill.month,today:bill.propertyToday,timezone:"Asia/Taipei",yourTurn:1,attachedCount:1,otherCount:0,otherScope:"all_pending",attached:[report],other:[],nextCursor:null} };
const repair: React.ComponentProps<typeof RepairsView> = { locale:"zh-TW",params:{}, data:{state:"ready",filter:"default",open:1,cancelled:1,canCreate:true,canDispatch:true,notice:false,wideReady:true,
  rows:[{id:"ticket",number:"1",title:"浴室天花板滴水",place:"信義路 2 樓",status:"assigned",bucket:"progress",handler:"測試師傅",reportedDate:"2026-11-20",today:"2026-11-25",waitingDays:5,ownerApproval:"more_information"}],filterCounts:{all:1,dispatch:0,progress:1,cancelled:1}} };
function fixture(kind: string, baseline = false, locale: "zh-TW" | "en" = "zh-TW", panel = false) {
  return kind === "money"
    ? moneyViews[Number(baseline)]({...money,session:{...session,locale},panel:panel ? <aside>panel</aside> : null})
    : repairViews[Number(baseline)]({...repair,locale,params:panel ? {panel:"progress"} : {},panel:panel ? <aside>panel</aside> : null});
}

test("MGT-166-AC7: repairs wide-off render equals origin/main, without wrappers", () => {
  for (const locale of ["zh-TW","en"] as const) for (const panel of [false,true]) for (const empty of [false,true]) {
    const props = {...repair,locale,params:panel ? {panel:"progress"} : {},data:repair.data.state === "ready" ? {...repair.data,wideReady:false,rows:empty ? [] : repair.data.rows} : repair.data};
    assert.equal(render(repairViews[0](props)), render(repairViews[1](props)));
  }
});
test("MGT-166-AC7: eligible SSR includes both projections; narrow DOM differs only by responsive CSS classes", () => {
  for (const kind of ["money", "repair"]) {
    // Remove exactly the separately rendered wide slot; compare everything else,
    // including nav order, table structure and attributes, against origin/main.
    const node = fixture(kind), wide = render(listSlots(node).wide), ssr = render(node);
    assert.ok(wide.includes('v3-wide-only'));
    assert.equal(ssr.split(wide).length, 2, `${kind}: exactly one SSR wide slot`);
    const current = ssr.replace(wide, "").replace(" v3-wide-container", "").replaceAll(" v3-narrow-only", "");
    assert.equal(current, render(fixture(kind, true)));
    for (const locale of ["zh-TW", "en"] as const) for (const panel of [false, true]) {
      if (locale === "zh-TW" && !panel) continue;
      assert.equal(render(fixture(kind, false, locale, panel)), render(fixture(kind, true, locale, panel)));
    }
  }
});
test("MGT-166-AC3/AC7: money wide slot retains totals/action/source; SSR contains both bill anchors until client measurement", () => {
  const node=fixture("money");
  const html=render(listSlots(node).wide);
  assert.match(html,/合計（45 筆）/); assert.match(html,/NT\$540,000/);
  for(const text of ["已回報・待確認","確認已繳款","測試租客","租客回報"]) assert.ok(html.includes(text));
  assert.equal((render(node).match(/id="bill-synthetic-lease"/g)??[]).length,2);
  assert.match(render(node), /<table class="v3-money-table v3-narrow-only"/);
});

function cssStack(baseline: boolean) {
  const files = ["src/app/globals.css", ...brandRoot({v2:true,v3:true}).stylesheets.map(href=>`public${href}`),
    "public/brand/v3/ops-list.css", "public/brand/v3/ops-drawer.css"];
  return files.map(file => {
    let css=baseline ? execFileSync("git",["show",`origin/main:${file}`],{encoding:"utf8"}) : readFileSync(file,"utf8");
    if(!baseline) css=css.replace(/@import url\("\.\/data-tokens\.css"\);/,readFileSync("public/brand/v3/data-tokens.css","utf8"));
    return css;
  }).join("\n").replace(/@import[^;]+;|@config[^;]+;|@tailwind[^;]+;/g,"");
}
function shell(content: string, css: string) {
  return `<!doctype html><html lang="zh-Hant-TW" data-brand="v2" data-brand-v3="1"><head><style>${css}</style></head><body><div data-v3-shell="" class="v3-shell"><header class="appbar navy"><div class="wm">Condola</div><div class="cap">Synthetic</div></header><aside class="sidebar"><div class="side-head"><div class="wm">Condola</div><div class="cap">Synthetic</div></div><nav class="snav"><a href="#" class="on">收款</a></nav></aside><div class="main shell-content"><div class="deskbar"><span class="page-title-desk">收款</span></div>${content}</div></div></body></html>`;
}
// Mount the production client selector with server-rendered slots. No test-only width
// selection: the actual ResizeObserver component must switch, including resize back.
async function clientHarness() {
  const result=await build({bundle:true,write:false,platform:"browser",format:"iife",define:{"process.env.NODE_ENV":'"production"'},stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { ResponsiveList } from "./src/components/v3/m/responsive-list";
    function nodes(html) {
      const t=document.createElement("template"); t.innerHTML=html;
      function convert(n,i) {
        if(n.nodeType===3) return n.textContent;
        if(n.nodeType!==1) return null;
        const p={key:i};
        for(const a of n.attributes) {
          if(a.name==='style') {p.style={}; for(const key of n.style) p.style[key.replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=n.style.getPropertyValue(key);}
          else p[a.name==='class'?'className':a.name==='tabindex'?'tabIndex':a.name==='colspan'?'colSpan':a.name]=a.value;
        }
        return React.createElement(n.localName,p,...Array.from(n.childNodes,convert));
      }
      return Array.from(t.content.childNodes,convert);
    }
    window.mountList=(props)=>{
      const card=document.querySelector('.v3-money-card,.v3-ops-card');
      const host=document.createElement('div'); host.style.display='contents'; card.replaceWith(host);
      for(const k of ['before','narrowBefore','wide','children','after']) props[k]=nodes(props[k]);
      createRoot(host).render(React.createElement(ResponsiveList,props));
    };
  `}});
  return result.outputFiles[0].text;
}

test("MGT-166-AC1/AC7: real Chrome/full stack exact thresholds, row overflow, tabs and origin/main corners", async () => {
  const script=await clientHarness();
  const browser=await chromium.launch({channel:"chrome"});
  try {
    const page=await browser.newPage();
    const firstPaint=await browser.newPage();
    for(const kind of ["money","repair"]) {
      // Both real-stack cards have 1px borders: 280 + 60 + 2 + 960.
      const threshold=1302;
      const node=fixture(kind), slots=listSlots(node);
      await page.setViewportSize({width:1100,height:900});
      await page.setContent(shell(render(fixture(kind,true)),cssStack(true)));
      const baseline=await page.evaluate<{radius:string;table:string;tabs?:string}>(`(() => {const table=document.querySelector('.v3-money-table,.v3-ops-table');const cell=table.querySelector('tbody tr:last-child td:first-child');return {radius:getComputedStyle(cell).borderBottomLeftRadius,table:table.outerHTML,tabs:document.querySelector('.v3-money-tabs')?.outerHTML};})()`);
      await page.setContent(shell(render(node),cssStack(false)));
      await page.addScriptTag({content:script});
      const props={...slots};
      const serialized:Record<string,unknown>={...props};
      for(const key of ["before","narrowBefore","wide","children","after"] as const) serialized[key]=render(props[key]);
      await page.evaluate(`window.mountList(${JSON.stringify(serialized)})`);
      await page.waitForFunction(() => !!document.querySelector('.v3-money-table,.v3-ops-table') && !document.querySelector('.v3-wide-only'));
      const narrow=await page.evaluate(`(() => {const table=document.querySelector('.v3-money-table,.v3-ops-table');const cell=table.querySelector('tbody tr:last-child td:first-child');return {radius:getComputedStyle(cell).borderBottomLeftRadius,table:table.outerHTML.replace(' v3-narrow-only',''),tabs:document.querySelector('.v3-money-tabs')?.outerHTML};})()`);
      assert.deepEqual(narrow,baseline,`${kind}: narrow DOM and corners at 1100`);
      for(const width of [390,1100,1280,threshold-1,threshold,1440,threshold-1]) {
        await page.setViewportSize({width,height:900});
        // Fresh SSR at each width, before any client script/mountList. Keep the
        // other page mounted so its observer must also handle real resize-back.
        await firstPaint.setViewportSize({width,height:900});
        await firstPaint.setContent(shell(render(node),cssStack(false)));
        const displays = await firstPaint.evaluate(() => ({
          wide: getComputedStyle(document.querySelector('.v3-wide-only')!).display,
          narrow: getComputedStyle(document.querySelector('.v3-money-table,.v3-ops-table')!).display,
        }));
        assert.equal(displays.wide, width >= threshold ? "block" : "none", `${kind} ${width}: SSR wide display`);
        if (width >= threshold) assert.equal(displays.narrow, "none", `${kind} ${width}: SSR narrow hidden`);
        else assert.notEqual(displays.narrow, "none", `${kind} ${width}: SSR narrow visible`);
        await firstPaint.addScriptTag({content:script});
        await firstPaint.evaluate(`window.mountList(${JSON.stringify(serialized)})`);
        const measured = `Boolean(document.querySelector('.v3-wide-table')) === ${width>=threshold} && Boolean(document.querySelector('.v3-money-table,.v3-ops-table')) === ${width<threshold}`;
        await firstPaint.waitForFunction(measured);
        if (kind === "money") assert.equal(await firstPaint.locator('[id="bill-synthetic-lease"]').count(), 1, `${width}: single bill anchor after fresh measurement`);
        await page.waitForFunction(measured);
        const result=await page.evaluate<{wide:boolean;display:string;scroll:number;client:number;tabs?:string;ids:string[];highlight:number}>(`(() => {const c=document.querySelector('.v3-money-card,.v3-ops-card');const t=c.querySelector('table');return {wide:!!c.querySelector('.v3-wide-table'),display:getComputedStyle(t.parentElement).display,scroll:t.scrollWidth,client:c.clientWidth,tabs:document.querySelector('.v3-money-tabs')?.outerHTML,ids:Array.from(document.querySelectorAll('[id^="bill-"]')).map(e=>e.id),highlight:document.querySelectorAll('tr[aria-current="true"]').length};})()`);
        assert.equal(result.wide,width>=threshold,`${kind} ${width}`);
        assert.equal(new Set(result.ids).size,result.ids.length);
        if(kind==="money") { assert.deepEqual(result.ids,["bill-synthetic-lease"]); assert.equal(result.tabs,baseline.tabs); assert.equal(result.highlight,1); }
        if(width===threshold) { assert.notEqual(result.display,"none"); assert.ok(result.scroll<=result.client,`${kind} overflow ${result.scroll} > ${result.client}`); }
      }
      for(const locale of ["zh-TW","en"] as const) for(const panel of [false,true]) {
        if(locale==="zh-TW"&&!panel) continue;
        const off=fixture(kind,false,locale,panel), old=fixture(kind,true,locale,panel);
        assert.equal(render(off),render(old),`${kind} ${locale} panel=${panel}: exact off DOM`);
        await page.setViewportSize({width:1600,height:900});
        await page.setContent(shell(render(off),cssStack(false)));
        assert.equal(await page.locator('.v3-wide-table').count(),0);
      }
    }
  } finally {await browser.close();}
});

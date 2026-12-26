import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { RepairsView, RepairsLoading, RepairsForbidden } from "../components/v3/m/tickets/ops";
import type { RepairListResult } from "./b057-repairs";
import { listSlots, repairViews, launchListBrowser } from "./b131-render-fixtures";
import { makeT } from "../i18n";
import { repairsOpsCopy } from "../i18n/lanes/brand-v3-repairs-ops";

type Ready = Extract<RepairListResult,{state:"ready"}>;
const roles = ["admin","manager","maintenance"] as const;
function data(role: typeof roles[number], filter: Ready["filter"]): Ready {
  return {state:"ready",filter,open:2,cancelled:0,rows:[],wideRows:[],wideReady:true,
    canDispatch:role!=="maintenance",canCreate:true,notice:role==="maintenance",
    filterCounts:{all:2,dispatch:0,progress:2,cancelled:0}};
}
const title = "找不到符合的報修", hint = "點「全部」看所有報修。";
function filtered(html: string) {
  assert.ok(html.includes(`<h2>${title}</h2><p>${hint}</p>`),html);
  assert.doesNotMatch(html,/class="btn pri"|沒有報修|尚無分派給你的工單/);
}
// Narrow's only filter is the 已取消 chip, with no 全部 control: first line only (hub #146).
function narrowFiltered(html: string) {
  assert.ok(html.includes(`<h2>${title}</h2></div>`),html);
  assert.doesNotMatch(html,new RegExp(`${hint}|class="btn pri"|沒有報修|尚無分派給你的工單`));
}
test("MGT-167-AC1/AC3: every role and selected filter shares the no-match state in both projections", () => {
  for (const role of roles) for (const filter of ["cancelled","dispatch","progress"] as const) {
    const node=RepairsView({data:data(role,filter),locale:"zh-TW",params:{filter}});
    const slots=listSlots(node);
    filtered(render(slots.wide));
    // Narrow only filters by the 已取消 chip; 待派工/處理中 exist only in the wide FilterTabs.
    if(filter==="cancelled") narrowFiltered(render(slots.children));
    if(filter==="cancelled") assert.match(render(slots.narrowBefore),/aria-current="page"/);
    // Wide rows can be empty while the unchanged narrow baseline still has rows.
    const row={id:"ticket",number:"1",title:"漏水",place:"單位",status:"assigned" as const,bucket:"progress" as const,handler:null};
    const populated=RepairsView({data:{...data(role,filter),rows:[row]},locale:"zh-TW",params:{filter}});
    filtered(render(listSlots(populated).wide));
    assert.match(render(populated),/class="btn txt" href="\/m\/tickets\?new=1#new-ticket"/);
  }
  // A maintenance member with nothing assigned keeps B-125's copy even with a filter on (b057-s2.test.tsx R23-REPAIR-MNT-EMPTY).
  const unassigned=render(listSlots(RepairsView({data:{...data("maintenance","dispatch"),open:0,filterCounts:{all:0,dispatch:0,progress:0,cancelled:0}},locale:"zh-TW",params:{filter:"dispatch"}})).wide);
  assert.ok(unassigned.includes("尚無分派給你的工單。")); assert.ok(!unassigned.includes(title));
});
test("MGT-167-AC2: unfiltered empty including maintenance is identical to the existing view", () => {
  for (const role of roles) for(const wideReady of [false,true]) {
    const props={data:{...data(role,"default"),open:0,filterCounts:{all:0,dispatch:0,progress:0,cancelled:0},wideReady},locale:"zh-TW" as const,params:{}};
    const node=RepairsView(props), old=repairViews[1](props);
    const emptyMarkup = (html: string) => html.match(/<div class="v3-ops-empty" data-testid="repair-empty">[\s\S]*?<\/div>/)?.[0];
    assert.ok(emptyMarkup(render(old)));
    assert.equal(emptyMarkup(render(node)),emptyMarkup(render(old)));
    const html=render(node);
    assert.doesNotMatch(html,/找不到符合的報修|點「全部」/);
    if(role!=="maintenance") {assert.ok(html.includes(makeT("zh-TW")("es_TIX_title")));assert.match(html,/class="btn pri"/);}
    else assert.match(html,/尚無分派給你的工單/);
  }
});
test("MGT-167-AC2: loading, failure and forbidden render no list empty state", () => {
  for(const node of [<RepairsLoading key="loading" locale="zh-TW"/>,<RepairsForbidden key="forbidden" locale="zh-TW"/>,
    <RepairsView key="failure" locale="zh-TW" data={{state:"unavailable"}} params={{filter:"cancelled"}}/>]) {
    assert.doesNotMatch(render(node),/data-testid="repair-empty"|找不到符合的報修|沒有報修|點「全部」/);
  }
});
test("MGT-167-AC1: existing locale lane has the approved copy and an English equivalent", () => {
  assert.equal(repairsOpsCopy("zh-TW").filteredEmptyTitle,title);
  assert.equal(repairsOpsCopy("zh-TW").filteredEmptyReason,hint);
  // Spec-Change: copy audit E4
  assert.equal(repairsOpsCopy("en").filteredEmptyTitle,"No matching maintenance requests");
  // Spec-Change: copy audit E4
  assert.equal(repairsOpsCopy("en").filteredEmptyReason,'Select “All” to see all maintenance requests.');
});

import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { brandRoot } from "../lib/brand-root";
import { appReact } from "./mounted-browser";
function cssStack() {
  return ["src/app/globals.css",...brandRoot({v2:true,v3:true}).stylesheets.map(href=>`public${href}`),"public/brand/v3/ops-list.css"]
    .map(file=>readFileSync(file,"utf8").replace(/@import url\("\.\/data-tokens\.css"\);/,readFileSync("public/brand/v3/data-tokens.css","utf8")))
    .join("\n").replace(/@import[^;]+;|@config[^;]+;|@tailwind[^;]+;/g,"");
}
function shell(content: string, css: string) {
  return `<!doctype html><html lang="zh-Hant-TW" data-brand="v2" data-brand-v3="1"><head><style>${css}</style></head><body><div data-v3-shell="" class="v3-shell"><header class="appbar navy"><div class="wm">Condola</div><div class="cap">Synthetic</div></header><aside class="sidebar"><div class="side-head"><div class="wm">Condola</div><div class="cap">Synthetic</div></div><nav class="snav"><a href="#" class="on">收款</a></nav></aside><div class="main shell-content"><div class="deskbar"><span class="page-title-desk">收款</span></div>${content}</div></div></body></html>`;
}
async function clientHarness() {
  const result=await build({bundle:true,write:false,platform:"browser",plugins:[appReact],format:"iife",define:{"process.env.NODE_ENV":'"production"'},stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`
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

test("MGT-167-AC1/AC2/AC3: real Chrome filtered-empty for each role across narrow, boundary and wide widths", async () => {
  const browser=await launchListBrowser();
  try {
    const page=await browser.newPage(), script=await clientHarness();
    for(const role of roles) for(const width of [390,800,1280,1301,1302,1440]) {
      await page.setViewportSize({width,height:900});
      for(const filter of (width>=1302 ? ["cancelled","dispatch","progress","default"] : ["cancelled","default"]) as ("cancelled"|"dispatch"|"progress"|"default")[]) {
        const node=RepairsView({data:{...data(role,filter),...(filter==="default" ? {open:0,filterCounts:{all:0,dispatch:0,progress:0,cancelled:0}} : {open:2})},locale:"zh-TW",params:{filter}});
        const slots=listSlots(node), serialized:Record<string,unknown>={...slots};
        for(const key of ["before","narrowBefore","wide","children","after"] as const) serialized[key]=render(slots[key]);
        await page.setContent(shell(render(node),cssStack()));
        await page.addScriptTag({content:script});
        await page.evaluate(`window.mountList(${JSON.stringify(serialized)})`);
        await page.waitForFunction(wide=>document.querySelectorAll('[data-testid="repair-empty"]').length===1 && !!document.querySelector('.v3-wide-only')===wide,width>=1302);
        const empty=page.locator('[data-testid="repair-empty"]');
        assert.equal(await empty.locator('h2').innerText(),filter!=="default" ? title : role==="maintenance" ? "尚無分派給你的工單。" : makeT("zh-TW")("es_TIX_title"));
        assert.equal(await empty.locator('a').count(),filter==="default" && role!=="maintenance" ? 1 : 0);
        if(filter!=="default") assert.equal(await empty.locator('p').count(),width>=1302 ? 1 : 0);
        if(filter!=="default" && width>=1302) assert.equal(await empty.locator('p').innerText(),hint);
        if(width>=1302) assert.equal(await page.locator('.v3-wide-filters [aria-pressed="true"]').count(),1);
        else if(filter==="cancelled") assert.equal(await page.locator('.v3-ops-chips [aria-current="page"]').count(),1);
      }
      for(const node of [<RepairsLoading key="loading" locale="zh-TW"/>,<RepairsForbidden key="forbidden" locale="zh-TW"/>,<RepairsView key="failure" data={{state:"unavailable"}} locale="zh-TW" params={{filter:"cancelled"}}/>]) {
        await page.setContent(shell(render(node),cssStack()));
        assert.equal(await page.locator('[data-testid="repair-empty"]').count(),0);
      }
    }
  } finally {await browser.close();}
});

test("MGT-167-AC4: a maintenance member whose only repairs are closed gets the no-match state, not B-125's", () => {
  const closed={id:"ticket",number:"1",title:"漏水",place:"單位",status:"closed" as const,bucket:"done" as const,handler:null};
  for (const filter of ["dispatch","progress","cancelled"] as const) {
    const view={...data("maintenance",filter),open:0,cancelled:0,rows:filter==="cancelled"?[]:[closed],wideRows:[],filterCounts:{all:1,dispatch:0,progress:0,cancelled:0}};
    const html=render(listSlots(RepairsView({data:view,locale:"zh-TW",params:{filter}})).wide);
    assert.ok(html.includes(`<h2>${title}</h2>`),`${filter}: ${html}`);
    assert.ok(!html.includes("尚無分派給你的工單。"),filter);
  }
  // Nothing assigned at all still keeps B-125's copy (AC4).
  const none={...data("maintenance","progress"),open:0,cancelled:0,rows:[],wideRows:[],filterCounts:{all:0,dispatch:0,progress:0,cancelled:0}};
  assert.ok(render(listSlots(RepairsView({data:none,locale:"zh-TW",params:{filter:"progress"}})).wide).includes("尚無分派給你的工單。"));
});

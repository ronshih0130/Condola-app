import { normalizeStatusTags } from "./b131-render-fixtures";
// Spec-Change: 07-brand/brand-3.0-1113/data-components-spec.md §5 (PLT-58-AC4 tags only).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("MGT-166-AC1 hub #135: threshold pins 960px despite inherited 14px", () => {
  const css = readFileSync("public/brand/v3/shell.css", "utf8");
  assert.match(css, /@container wide-list \(min-width:960px\)/);
  assert.doesNotMatch(css, /min-width:60em/);
});
// CoS 12/08 (hub #384 §7 wide-numeric-table note): the wide 收款/維修 header sits inside the horizontal scroller, so a
// shell-bar offset pushed it 56px down over row 1. No pinned header there: top is 0.
test("§7 hub #384: wide-list header has no shell-bar offset inside the scroller", () => {
  const css = readFileSync("public/brand/v3/shell.css", "utf8");
  const rule = css.match(/\.v3-wide-table th \{[^}]*\}/)?.[0] ?? "";
  assert.match(rule, /top:0;/, "wide-list header must not be offset over row 1");
  assert.doesNotMatch(rule, /top:calc/, "wide-list header must not be offset over row 1");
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
import { build } from "esbuild";
import { brandRoot } from "../lib/brand-root";
import { moneyViews, repairViews, listSlots, launchListBrowser, B131_BASELINE } from "./b131-render-fixtures";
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
// PR-092 a permits only stable focus attributes in the otherwise exact narrow baseline.
const withoutFocusKeys = (html: string) => normalizeStatusTags(html.replace(/ data-focus-key="[^"]*"/g, ""));
function fixture(kind: string, baseline = false, locale: "zh-TW" | "en" = "zh-TW", panel = false) {
  return kind === "money"
    ? moneyViews[Number(baseline)]({...money,session:{...session,locale},panel:panel ? <aside>panel</aside> : null})
    : repairViews[Number(baseline)]({...repair,locale,params:panel ? {panel:"progress"} : {},panel:panel ? <aside>panel</aside> : null});
}

// docs/DESIGN_SYSTEM.md: the old repair name and action had the same href.
// Adjust only that pair on the frozen side. Keep the destination and text exact.
function singleRepairLink(html: string) {
  return html.replace(/<a class="v3-ops-row-link" href="([^"]+)">(<strong>([^<]*)<\/strong><span>[^<]*<\/span>)<\/a>(.*?)<a class="btn v3-ops-action" href="\1">([^<]*)<\/a>/g,
    '<span class="v3-ops-row-link">$2</span>$4<a data-row-link="" aria-label="$5 $3" class="btn v3-ops-action" href="$1">$5</a>');
}
test("MGT-166-AC7: repairs wide-off render equals origin/main, without wrappers", () => {
  for (const locale of ["zh-TW","en"] as const) for (const panel of [false,true]) for (const empty of [false,true]) {
    const props = {...repair,locale,params:panel ? {panel:"progress"} : {},data:repair.data.state === "ready" ? {...repair.data,wideReady:false,rows:empty ? [] : repair.data.rows} : repair.data};
    assert.equal(withoutFocusKeys(render(repairViews[0](props))), normalizeStatusTags(singleRepairLink(render(repairViews[1](props)))));
  }
});
// Spec-Change: Design 12/21 (c). Only the localized due date in the historical v3 money row gains a span.
function withDueDateSpan(html: string) {
  return html.replace(/(2026年11月20日 到期|Due Nov 20, 2026)<\/span>/, '<span class="v3-money-due-date">$1</span></span>');
}
// Spec-Change: after-start 12/23: 「待繳 0 筆」 is no filter any more. The fixture has nothing due today, so the frozen side loses exactly that button.
const withoutNoneDueToday = (html: string) => html.replace(/<button type="submit" value="needs_due_today" aria-pressed="false"[^>]*>.*?<\/button>/, "");
test("MGT-166-AC7: eligible SSR includes both projections; narrow DOM keeps responsive classes and due date grouping", () => {
  for (const kind of ["money", "repair"]) {
    // Remove exactly the separately rendered wide slot; compare everything else,
    // including nav order, table structure and attributes, against origin/main.
    const node = fixture(kind), wide = render(listSlots(node).wide), ssr = render(node);
    assert.ok(wide.includes('v3-wide-only'));
    assert.equal(ssr.split(wide).length, 2, `${kind}: exactly one SSR wide slot`);
    const current = ssr.replace(wide, "").replace(" v3-wide-container", "").replaceAll(" v3-narrow-only", "");
    assert.equal(withoutFocusKeys(current), normalizeStatusTags(singleRepairLink(withoutNoneDueToday(withDueDateSpan(render(fixture(kind, true)))))));
    for (const locale of ["zh-TW", "en"] as const) for (const panel of [false, true]) {
      if (locale === "zh-TW" && !panel) continue;
      assert.equal(withoutFocusKeys(render(fixture(kind, false, locale, panel))), normalizeStatusTags(singleRepairLink(withoutNoneDueToday(withDueDateSpan(render(fixture(kind, true, locale, panel)))))));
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
    let css=baseline ? execFileSync("git",["show",`${B131_BASELINE}:${file}`],{encoding:"utf8"}) : readFileSync(file,"utf8");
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

test("MGT-166-AC1/AC7: real Chrome/full stack exact thresholds, row overflow, tabs and origin/main corners", async () => {
  const script=await clientHarness();
  const browser=await launchListBrowser();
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
      const narrow=await page.evaluate<{radius:string;table:string;tabs?:string}>(`(() => {const table=document.querySelector('.v3-money-table,.v3-ops-table');const cell=table.querySelector('tbody tr:last-child td:first-child');return {radius:getComputedStyle(cell).borderBottomLeftRadius,table:table.outerHTML.replace(' v3-narrow-only',''),tabs:document.querySelector('.v3-money-tabs')?.outerHTML};})()`);
      narrow.table = withoutFocusKeys(narrow.table);
      assert.deepEqual({...narrow, table:normalizeStatusTags(narrow.table)}, {...baseline, table:normalizeStatusTags(singleRepairLink(withDueDateSpan(baseline.table)))},`${kind}: narrow DOM and corners at 1100`);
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
        assert.equal(withoutFocusKeys(render(off)),normalizeStatusTags(singleRepairLink(withoutNoneDueToday(withDueDateSpan(render(old))))),`${kind} ${locale} panel=${panel}: exact off DOM`);
        await page.setViewportSize({width:1600,height:900});
        await page.setContent(shell(render(off),cssStack(false)));
        assert.equal(await page.locator('.v3-wide-table').count(),0);
      }
    }
  } finally {await browser.close();}
});

test("MGT-166-AC7 PR-092 a: stable row actions and other reports in both projections", () => {
  const node = fixture("money");
  const slots = listSlots(node);
  for (const part of [slots.wide, slots.children]) assert.match(render(part), /data-focus-key="synthetic-report:confirm"/);
  const repairs = listSlots(fixture("repair"));
  for (const part of [repairs.wide, repairs.children]) assert.match(render(part), /data-focus-key="ticket:progress"/);
  assert.equal(money.reports.state, "ready");
  if (money.reports.state !== "ready") return;
  const other = {...report, id:"other", billRows:[]};
  const yours = moneyViews[0]({...money, tab:"yours", payConfirm:false, reports:{...money.reports, other:[other], otherCount:1}});
  assert.match(render(listSlots(yours).wide), /name="paymentId" value="other"/);
});
test("MGT-166-AC1 PR-092 a: scroll instead of clipping, no dead panel guard", () => {
  const css = readFileSync("public/brand/v3/shell.css", "utf8");
  assert.match(css, /overflow-x:auto/);
  assert.doesNotMatch(css, /data-panel-open/);
  assert.doesNotMatch(readFileSync("src/components/v3/m/responsive-list.tsx", "utf8"), /panelOpen|data-panel-open/);
});

test("MGT-166-AC7 PR-092 a: history action keeps the bill anchor", () => {
  const props = {...money, leaseEnd:{ui:{status:()=>null, Chip:()=>null, subline:()=>null, amount:()=>null,received:()=>undefined,
    Actions:({logHref}: {logHref:string})=><a href={logHref}>看紀錄</a>}, canStop:false, canRead:true, remind:false, history:null}};
  if (props.bills.state !== "ready") return;
  const stopped = {...bill, status:"stopped" as const, leaseEnd:{ended:true,endDate:"2026-11-20",canStop:false,canVoid:false,counted:false,bills:[],
    stop:{count:1,kind:"void" as const,amountMinor:"1200000",items:[]}}};
  const node = moneyViews[0]({...props, bills:{...props.bills,rows:[stopped]}, reports:{state:"forbidden"}});
  for (const part of [listSlots(node).wide,listSlots(node).children])
    assert.match(render(part), /&amp;log=synthetic-lease#bill-synthetic-lease/);
});

test("MGT-166-AC1/AC7 PR-092 a: real Chrome drawer focus on both lists at 1400 and 800", async () => {
  const bundled = await build({bundle:true,write:false,platform:"browser",plugins:[appReact],format:"iife",define:{"process.env.NODE_ENV":'"production"'},stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {ResponsiveList} from './src/components/v3/m/responsive-list';
    import {OpsDrawer} from './src/components/v3/m/ops-drawer';
    window.mountFocus = (slots, query, direct) => {
      function App() {
        const [panel,setPanel] = useState(false);
        function nodes(html) {
          const t=document.createElement('template'); t.innerHTML=html;
          function convert(n,i) {
            if(n.nodeType===3) return n.textContent;
            if(n.nodeType!==1) return null;
            const p={key:i};
            for(const a of n.attributes) {
              if(a.name==='style') continue;
              p[a.name==='class'?'className':a.name==='colspan'?'colSpan':a.name]=a.value;
            }
            if(n.matches('a[data-focus-key]')) p.onClick=e=>{
              e.preventDefault(); history.replaceState({},'',query);
              if(direct) { e.currentTarget.blur(); }
              setPanel(true);
            };
            return React.createElement(n.localName,p,...Array.from(n.childNodes,convert));
          }
          return Array.from(t.content.childNodes,convert);
        }
        // Direct navigation exercises URL fallback, bypassing event capture.
        window.openDirect=()=>{history.replaceState({},'',query); document.activeElement.blur(); setPanel(true);};
        return <><ResponsiveList as={slots.as} className={slots.className} enabled={!panel}
          before={nodes(slots.before)} wide={nodes(slots.wide)}>{nodes(slots.children)}</ResponsiveList>
          {panel && <OpsDrawer titleId="focus-title"><h2 id="focus-title">Panel</h2><button data-ops-close="" id="close" onClick={()=>{history.replaceState({},'','/');setPanel(false);}}>Close</button></OpsDrawer>}</>;
      }
      createRoot(document.getElementById('focus-root')).render(<App/>);
    };
  `}});
  const browser = await launchListBrowser();
  try {
    for (const kind of ["money","repair"]) for (const width of [1400,800]) for (const direct of [false,true]) {
      const page=await browser.newPage({viewport:{width,height:900}});
      await page.route("http://127.0.0.1/**",route=>route.fulfill({body:shell('<div id="focus-root"></div>',cssStack(false)),contentType:"text/html"}));
      await page.goto("http://127.0.0.1/");
      await page.addScriptTag({content:bundled.outputFiles[0].text});
      const slots=listSlots(fixture(kind));
      const serialized={as:slots.as,className:slots.className,before:render(slots.before),wide:render(slots.wide),children:render(slots.children)};
      const query=kind==="money" ? "?confirm=synthetic-report" : "?panel=progress&ticket=ticket";
      const key=kind==="money" ? "synthetic-report:confirm" : "ticket:progress";
      await page.evaluate(`window.mountFocus(${JSON.stringify(serialized)},${JSON.stringify(query)},${direct})`);
      // Wait for measurement: exactly one projection mounted (before it, SSR carries both).
      await page.waitForFunction(`Boolean(document.querySelector('.v3-wide-table')) === ${width===1400} && Boolean(document.querySelector('.v3-money-table,.v3-ops-table')) === ${width!==1400}`);
      const opener=page.locator(`a.btn[data-focus-key="${key}"]`);
      await opener.focus();
      if(direct) await page.evaluate('window.openDirect()'); else await page.keyboard.press('Enter');
      await page.waitForFunction("document.activeElement?.id === 'close'");
      await page.keyboard.press('Escape');
      await page.waitForFunction(`document.activeElement?.dataset.focusKey === ${JSON.stringify(key)}`);
      assert.equal(await opener.evaluate(el=>el===document.activeElement),true,`${kind} ${width} direct=${direct}`);
      await page.close();
    }
  } finally {await browser.close();}
});

test("MGT-166-AC1 PR-092 a: real Chrome 8-digit totals scroll, short totals do not", async () => {
  const browser=await launchListBrowser();
  try {
    const page=await browser.newPage({viewport:{width:1302,height:900}});
    const script=await clientHarness();
    for(const large of [true,false]) {
      if(money.bills.state!=="ready") throw new Error("fixture not ready");
      const props={...money,bills:{...money.bills,filteredTotals:large ? [{status:"reported" as const,currency:"TWD",count:120,totalMinor:"2234567800",confirmedMinor:"1834567800",remainingMinor:"400000000"}] : money.bills.filteredTotals}};
      const node=moneyViews[0](props), slots=listSlots(node);
      await page.setContent(shell(render(node),cssStack(false)));
      await page.addScriptTag({content:script});
      const serialized:Record<string,unknown>={...slots};
      for(const key of ["before","narrowBefore","wide","children","after"] as const) serialized[key]=render(slots[key]);
      await page.evaluate(`window.mountList(${JSON.stringify(serialized)})`);
      await page.waitForFunction("!!document.querySelector('.v3-wide-table') && !document.querySelector('.v3-money-table')");
      const region=page.locator('.v3-wide-only');
      if(large) {
        await page.waitForFunction("document.querySelector('.v3-wide-only').getAttribute('tabindex') === '0'");
        assert.equal(await region.getAttribute('aria-label'),await page.locator('.v3-wide-table').getAttribute('aria-label'));
        assert.equal(await region.evaluate(el=>getComputedStyle(el).overflowX),'auto');
        // Reach the action by keyboard, as a user would: Chrome scrolls the focused control into view.
        await region.focus();
        const action=page.locator('.v3-wide-action a.btn');
        for(let i=0;i<40 && !(await action.evaluate(el=>el===document.activeElement));i++) await page.keyboard.press('Tab');
        assert.equal(await action.evaluate(el=>el===document.activeElement),true,'action reachable by Tab');
        assert.equal(await action.evaluate(el=>{
          const region=el.closest('.v3-wide-only')!, r=region.getBoundingClientRect(), b=el.getBoundingClientRect();
          return region.scrollWidth>region.clientWidth && b.left>=r.left && b.right<=r.right+1;
        }),true,'button is fully reachable inside scroller');
      } else {
        assert.equal(await region.getAttribute('tabindex'),null);
        assert.equal(await region.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      }
    }
  } finally {await browser.close();}
});

import { drawerFocusKey, restoreListFocus } from "../components/v3/m/list-focus";
import { appReact } from "./mounted-browser";
test("MGT-166-AC7 PR-092 a: URL identity and disconnected opener fallback preserve row action", () => {
  assert.equal(drawerFocusKey('?confirm=report%3A1'), 'report:1:confirm');
  assert.equal(drawerFocusKey('?panel=dispatch&ticket=ticket-2'), 'ticket-2:dispatch');
  let focused = '';
  const element = (key: string, connected = true, visible = true) => ({dataset:{focusKey:key}, isConnected:connected,
    getClientRects:()=>visible ? [{}] : [], focus:()=>{focused=key;}});
  const previous=element('report:1:confirm',false), wrongRow=element('other:confirm'), rowLink=element('report:1:confirm:row'), current=element('report:1:confirm');
  const body=element('body');
  const doc={body,querySelectorAll:()=>[wrongRow,rowLink,current]} as unknown as Document;
  restoreListFocus(doc,previous as unknown as HTMLElement,'report:1:confirm');
  assert.equal(focused,'report:1:confirm');
  focused=''; restoreListFocus(doc,body as unknown as HTMLElement,'report:1:confirm');
  assert.equal(focused,'report:1:confirm');
  const narrow=element('ticket-2:dispatch');
  restoreListFocus(doc,narrow as unknown as HTMLElement,'ticket-2:dispatch');
  assert.equal(focused,'ticket-2:dispatch');
});

// Ron A unpark: exercise the production mount effect without starting Chrome.
import ts from "typescript";
import { createRequire } from "node:module";
import { resolve } from "node:path";
test("MGT-166-AC7 unpark: saved opener requires a matching URL key and is consumed", () => {
  const source = readFileSync("src/components/v3/m/ops-drawer.tsx", "utf8");
  const code = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const requireLocal = createRequire(resolve("src/components/v3/m/ops-drawer.tsx"));
  for (const search of ["?lease=L1", "?confirm=other", "?confirm=report"]) {
    const active = {dataset:{focusKey:search.includes("other") ? "other:confirm" : undefined}};
    const captured = {dataset:{focusKey:"report:confirm:row"}};
    let saved: unknown = captured, restored: unknown, cleanup: (()=>void) | undefined;
    const doc = {activeElement:active, defaultView:{location:{search},requestAnimationFrame:(f:()=>void)=>f()}};
    const exports: Record<string, (props: object)=>unknown> = {};
    new Function("require","exports",code)((name: string) => {
      if (name === "react") return {...React,useRef:()=>({current:{ownerDocument:doc,querySelector:()=>({focus(){}})}}),useEffect:(f:()=>()=>void)=>{cleanup=f();}};
      if (name === "./list-focus") return {drawerFocusKey,takeListFocus:()=>{const value=saved;saved=undefined;return value;},restoreListFocus:(_doc:unknown,before:unknown)=>{restored=before;}};
      return requireLocal(name);
    }, exports);
    exports.OpsDrawer({titleId:"test"}); cleanup?.();
    assert.equal(saved,undefined,"drawer consumes capture");
    assert.equal(restored,search === "?confirm=report" ? captured : active,search);
  }
});

test("MGT-166-AC7 unpark: real Chrome stale capture, row-link and mouse openers", async () => {
  const bundled = await build({bundle:true,write:false,platform:"browser",plugins:[appReact],format:"iife",define:{"process.env.NODE_ENV":'"production"'},stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`
    import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
    import {ResponsiveList} from './src/components/v3/m/responsive-list';
    import {OpsDrawer} from './src/components/v3/m/ops-drawer';
    import {takeListFocus} from './src/components/v3/m/list-focus';
    import {followRowLink} from './src/components/row-links';
    window.captureConsumed=()=>takeListFocus(document)===undefined;
    window.mountApp=(slots)=>{
      function App(){
        const [panel,setPanel]=useState(null); const [page,setPage]=useState('list');
        window.__go=(p)=>setPage(p);
        const open=(href)=>{history.pushState({},'',href); setPanel(href);};
        function nodes(html){const t=document.createElement('template');t.innerHTML=html;
          function conv(n,i){ if(n.nodeType===3) return n.textContent; if(n.nodeType!==1) return null; const p={key:i};
            for(const a of n.attributes){ if(a.name==='style') continue; p[a.name==='class'?'className':a.name==='colspan'?'colSpan':a.name==='tabindex'?'tabIndex':a.name]=a.value; }
            if(n.localName==='tbody') p.onClick=followRowLink;
            if(n.localName==='a'&&/[?&](confirm|ticket)=/.test(n.getAttribute('href')||'')) p.onClick=e=>{e.preventDefault();open(n.getAttribute('href'));};
            if(n.localName==='form') p.onSubmit=e=>{e.preventDefault();window.__submitted=(window.__submitted||0)+1;};
            return React.createElement(n.localName,p,...Array.from(n.childNodes,conv)); }
          return Array.from(t.content.childNodes,conv);}
        const close=e=>{e.preventDefault();history.pushState({},'','/');setPanel(null);};
        const drawer=panel&&<OpsDrawer titleId="t"><h2 id="t">Panel</h2><a href="/" data-ops-close="" id="close" onClick={close}>關閉</a></OpsDrawer>;
        if(page==='leases') return <><div className="card"><a id="lease-open" className="btn" href="?lease=L1" onClick={e=>{e.preventDefault();open('?lease=L1');}}>租約 L1</a></div>{drawer}</>;
        return <><ResponsiveList as={slots.as} className={slots.className} enabled={slots.enabled && !panel}
          before={nodes(slots.before)} narrowBefore={nodes(slots.narrowBefore)} wide={nodes(slots.wide)} after={nodes(slots.after)}>{nodes(slots.children)}</ResponsiveList>{drawer}</>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    };`}});
  const browser = await launchListBrowser();
  try {
    for (const width of [800,1400]) for (const mode of ["stale","row","mouse"]) {
      const page=await browser.newPage({viewport:{width,height:900}});
      await page.route("http://127.0.0.1/**",r=>r.fulfill({body:shell('<div id="root"></div>',cssStack(false)),contentType:"text/html"}));
      await page.goto("http://127.0.0.1/");
      await page.addScriptTag({content:bundled.outputFiles[0].text});
      const slots=listSlots(mode === "stale" ? moneyViews[0]({...money,payConfirm:false}) : fixture("repair"));
      const serialized:Record<string,unknown>={...slots};
      for(const key of ["before","narrowBefore","wide","children","after"] as const) serialized[key]=render(slots[key]);
      await page.evaluate(`window.mountApp(${JSON.stringify(serialized)})`);
      await page.waitForFunction(`Boolean(document.querySelector('.v3-wide-table')) === ${width===1400} && Boolean(document.querySelector('.v3-money-table,.v3-ops-table')) === ${width!==1400}`);
      let selector: string;
      if (mode === "stale") {
        await page.locator('button[data-focus-key="synthetic-report:confirm"]').click();
        assert.equal(await page.locator('[role="dialog"]').count(),0);
        assert.equal(await page.evaluate('window.__submitted'),1);
        await page.evaluate("window.__go('leases')");
        selector="#lease-open";
        await page.locator(selector).focus(); await page.keyboard.press("Enter");
      } else {
        selector='a[data-row-link][data-focus-key="ticket:progress"]';
        if(mode === "row") await page.locator("tbody tr td:first-child strong").click();
        else await page.locator(selector).click();
      }
      await page.waitForFunction("document.activeElement?.id === 'close'");
      assert.equal(await page.evaluate('window.captureConsumed()'),true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(selector=>document.activeElement===document.querySelector(selector),selector);
      assert.equal(await page.locator(selector).evaluate(el=>el===document.activeElement),true,`${width} ${mode}`);
      await page.close();
    }
  } finally {await browser.close();}
});

// Fix round 1 / PLT-51-AC3: presentation normalization cannot erase behavior or completion.
test("PLT-58-AC4 normalizer rejects exactly the four reviewer probe groups", async () => {
  const { ManagerStatusTag } = await import("../components/v3/m/status-tag");
  const { CompletionCheck } = await import("../components/v3/completion-check");
  const tag = render(<ManagerStatusTag status="已繳"><CompletionCheck />已繳</ManagerStatusTag>);
  const baseline = `<span class="v3-money-status v3-money-paid">${render(<CompletionCheck />)}已繳</span>`;
  assert.equal(normalizeStatusTags(tag), normalizeStatusTags(baseline));
  const probes = [
    ['style="display:none"', 'aria-hidden="true"'].map(attr => tag.replace('<span ', `<span ${attr} `)),
    ['role="button"', 'tabindex="0"', 'onclick="bad()"'].map(attr => tag.replace('<span ', `<span ${attr} `)),
    [tag.replace('</svg>', '<a href="/bad">link</a></svg>')],
    ['<span class="v3-money-status v3-money-overdue">已繳</span>'],
  ];
  for (const group of probes) for (const probe of group) assert.notEqual(normalizeStatusTags(probe), normalizeStatusTags(baseline), probe);
});

test("PLT-58-AC4 Today real Chrome tag is content width", async () => {
  const { ManagerStatusTag } = await import("../components/v3/m/status-tag");
  const browser = await launchListBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const css = cssStack(false) + readFileSync("public/brand/v3/today.css", "utf8");
    await page.setContent(shell(`<a class="v3-today-row"><span>測試房間</span>${render(<ManagerStatusTag status="待出租">待出租</ManagerStatusTag>)}<span>待你處理</span></a>`, css));
    const sizes = await page.locator('[data-manager-status]').evaluate(el => {
      const style = getComputedStyle(el);
      const range = document.createRange(); range.selectNodeContents(el);
      const content = range.getBoundingClientRect().width;
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const border = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
      return { width: el.getBoundingClientRect().width, content, padding, border };
    });
    assert.ok(sizes.width <= sizes.content + sizes.padding + sizes.border + 1, JSON.stringify(sizes));
  } finally { await browser.close(); }
});

// Ron PR-093 a / PLT-58-AC4: extra classes cannot disappear in baseline comparison.
test("PLT-58-AC4 round 3 normalizer preserves extra and invalid classes", async () => {
  const { ManagerStatusTag } = await import("../components/v3/m/status-tag");
  const tag = render(<ManagerStatusTag status="已繳">已繳</ManagerStatusTag>);
  for (const extra of ["sr-only", "v3-narrow-only", "arbitrary", "v3-wide-danger", "v3-wide-ok"]) {
    const probe = tag.replace('v3-wide-status v3-wide-ok', `v3-wide-status v3-wide-ok ${extra}`);
    assert.notEqual(normalizeStatusTags(probe), normalizeStatusTags(tag), extra);
  }
  for (const tone of ["invented", ""]) {
    assert.notEqual(normalizeStatusTags(tag.replace('v3-wide-ok', tone)), normalizeStatusTags(tag));
  }
});

test("PLT-58-AC4 round 3 real Chrome completion fits the 24px tag with full stack", async () => {
  const { ManagerStatusTag } = await import("../components/v3/m/status-tag");
  const { CompletionCheck } = await import("../components/v3/completion-check");
  const browser = await launchListBrowser();
  try {
    for (const width of [375, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.setContent(shell(render(<ManagerStatusTag status="已繳"><CompletionCheck />已繳</ManagerStatusTag>), cssStack(false)));
      // A string, not a function: tsx keepNames would inject a `__name` helper the page does not have.
      const boxes = await page.evaluate(`(() => {
        const pill = document.querySelector('[data-manager-status]'); const check = pill.querySelector('.v3-check');
        const box = (el) => { const r = el.getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height, right:r.right, bottom:r.bottom }; };
        return { pill:box(pill), check:box(check), svg:box(check.querySelector('svg')), animation:getComputedStyle(check.querySelector('.v3-check-tick')).animationName };
      })()`) as { pill: Record<string, number>; check: Record<string, number>; svg: Record<string, number>; animation: string };
      assert.equal(boxes.pill.height, 24, `${width}: fixed pill`);
      assert.equal(boxes.check.width, 20); assert.equal(boxes.check.height, 20);
      assert.deepEqual(boxes.svg, boxes.check, `${width}: full completion SVG`);
      assert.ok(boxes.check.x >= boxes.pill.x && boxes.check.y >= boxes.pill.y && boxes.check.right <= boxes.pill.right && boxes.check.bottom <= boxes.pill.bottom, `${width}: completion inside pill`);
      assert.equal(boxes.animation, 'v3-tick');
      await page.close();
    }
  } finally { await browser.close(); }
});

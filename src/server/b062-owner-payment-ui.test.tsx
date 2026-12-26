import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { moneyLabel } from "./format";
import * as paymentCopy from "../i18n/lanes/brand-v3-owner-payment";
import * as mgt226 from "../i18n/lanes/brand-v3-mgt226";
import * as mgt169 from "../i18n/lanes/brand-v3-mgt169";
import { PaymentRecords } from "../components/v3/owner/payment-records";
import type { PaymentRow } from "../components/v3/owner/payment";
import { appReact } from "./mounted-browser";

const requireHere = createRequire(import.meta.url);
const source = (file: string) => readFileSync(file, "utf8");
const code = ts.transpileModule(source("src/components/v3/owner/payment.tsx"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
}).outputText;
const exported: Record<string, unknown> = {};
new Function("require", "exports", code)((name: string) => {
  if (name === "react") return {...React, default: React};
  if (name === "next/navigation") return { useRouter: () => ({refresh() {}}) };
  if (name === "@/components/link") return { default: ({href,children}: React.PropsWithChildren<{href:string}>) => <a href={href}>{children}</a> };
  if (name.includes("b062-owner-payment-actions")) return {};
  if (name.includes("brand-v3-owner-payment")) return paymentCopy;
  if (name.includes("brand-v3-mgt226")) return mgt226;
  if (name.includes("brand-v3-mgt169")) return mgt169;
  if (name.includes("server/format")) return {moneyLabel};
  return requireHere(name);
}, exported);
const Rows = exported.PaymentRows as React.ComponentType<{rows: PaymentRow[]; locale?: "zh-TW" | "en"}>;
const Drawer = exported.PaymentDrawer as React.ComponentType<{row?: PaymentRow; locale?: "zh-TW" | "en"; onClose:()=>void; onDone:()=>void}>;
const row: PaymentRow = {id:"11111111-1111-4111-8111-111111111111",property:"信義路公寓",amountMinor:"2000000",
  currency:"TWD",paidOn:"2026-12-04",last5:"55102",rejectionVersion:"b".repeat(64),preview:{version:"a".repeat(64),
    plan:[{invoiceId:"1",periodStart:"2026-11-01",amountMinor:"1500000",remainingMinor:"0",status:"paid"},
      {invoiceId:"2",periodStart:"2026-12-01",amountMinor:"500000",remainingMinor:"1000000",status:"partially_paid"}]}};
const drawer = (r?: PaymentRow) => renderToStaticMarkup(<Drawer row={r} onClose={()=>{}} onDone={()=>{}} />);
test("OWN-38-AC1 one row and stable deep link",()=>{
  const html=renderToStaticMarkup(<Rows rows={[row]}/>);
  assert.match(html,/11–12 月租金 NT\$20,000/);
  assert.match(html,new RegExp("/o\\?payment="+row.id));
  assert.equal((html.match(/待確認繳款/g)??[]).length,1);
});
test("OWN-38: a payment that also pays more than rent is called a bill, each part by its own bill", () => {
  const mixed = { ...row, moreThanRent: ["2"] };
  assert.match(renderToStaticMarkup(<Rows rows={[mixed]}/>), /信義路公寓 11–12 月帳單 NT\$20,000/);
  const html = drawer(mixed);
  assert.match(html, /確認已收到此筆款項/); assert.match(html, /11–12 月帳單，租客回報已繳 NT\$20,000，收到款項後請點選確認。/);
  assert.match(html, /<dt>11 月租金<\/dt>/); assert.match(html, /<dt>12 月帳單<\/dt>/);
  assert.doesNotMatch(drawer(row) + renderToStaticMarkup(<Rows rows={[row]}/>), /帳單|款項<\/h2>/);
  const record = {id:row.id,property:row.property,amount_minor:row.amountMinor,currency:row.currency,months:["2026-12"],actor_role:"owner",actor_name:"Synthetic",confirmed_at:"2026-12-09 14:20"};
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[{...record,moreThanRent:true}]}/>), /信義路公寓 12 月帳單 NT\$20,000/);
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[record]}/>), /信義路公寓 12 月租金 NT\$20,000/);
  assert.equal(paymentCopy.ownerPaymentWords("zh-TW", true).confirmed, "已記錄你確認收到此筆款項。");
  assert.equal(paymentCopy.ownerPaymentWords("zh-TW", false).confirmed, "已記錄你確認收到此筆租金。");
});
test("OWN-38-AC11: the unit stands in the row, the drawer and the records; the tenant's name in the drawer alone", () => {
  const known = { ...row, space: "4F 401", tenant: "測試甲" }, rows = renderToStaticMarkup(<Rows rows={[known, { ...known, id: "22222222-2222-4222-8222-222222222222", moreThanRent: ["2"] }]}/>);
  assert.match(rows, /<b>信義路公寓 4F\u00a0401，11–12\u00a0月租金 NT\$20,000<\/b>/); assert.match(rows, /<b>信義路公寓 4F\u00a0401，11–12\u00a0月帳單 NT\$20,000<\/b>/); assert.doesNotMatch(rows, /測試甲/);
  assert.match(renderToStaticMarkup(<Rows locale="en" rows={[known]}/>), /<b>信義路公寓 4F\u00a0401 · November–December rent · NT\$20,000<\/b>/);
  const facts = /<dl><dt>物件<\/dt><dd>信義路公寓 4F\u00a0401<\/dd><dt>租客<\/dt><dd>測試甲<\/dd><dt>/;
  assert.match(drawer(known), new RegExp(`${facts.source}金額`)); assert.match(drawer({ ...known, recorded: { shown: "a", company: "測試公司" } }), facts);
  // Without a name there is no 「租客」 row; without a unit the property stands alone, as before.
  assert.doesNotMatch(drawer({ ...row, space: "4F" }), /租客<\/dt>/); assert.match(drawer(row), /<dt>物件<\/dt><dd>信義路公寓<\/dd><dt>金額/);
  assert.match(renderToStaticMarkup(<Rows rows={[row]}/>), /<b>信義路公寓 11–12 月租金 NT\$20,000<\/b>/, "a home without units keeps its line");
  assert.match(renderToStaticMarkup(<Rows rows={[{ ...known, space: "Second floor front room" }]}/>), /Second floor front room，/, "a long name may break");
  const record = {id:row.id,property:row.property,space:"4F 401",amount_minor:row.amountMinor,currency:row.currency,months:["2026-12"],actor_role:"owner",actor_name:"Synthetic",confirmed_at:"2026-12-09 14:20"};
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[record]}/>), /<b>信義路公寓 4F\u00a0401，12\u00a0月租金 NT\$20,000<\/b>/);
});
test("OWN-38: months of two years carry their years, on the page and in the records", () => {
  const plan = row.preview!.plan.map((part, at) => ({ ...part, periodStart: ["2026-12-01", "2027-01-01"][at] }));
  const years = { ...row, preview: { ...row.preview!, plan } };
  assert.match(renderToStaticMarkup(<Rows rows={[years]}/>), /信義路公寓 2026 年 12 月–2027 年 1 月租金 NT\$20,000/);
  assert.match(renderToStaticMarkup(<Rows rows={[{ ...years, moreThanRent: ["1"] }]}/>), /2026 年 12 月–2027 年 1 月帳單 NT\$20,000/);
  assert.match(renderToStaticMarkup(<Rows locale="en" rows={[years]}/>), /December 2026–January 2027 rent/);
  const records = renderToStaticMarkup(<PaymentRecords rows={[{id:row.id,property:row.property,amount_minor:row.amountMinor,currency:row.currency,months:["2026-12","2027-01"],actor_role:"owner",actor_name:"Synthetic",confirmed_at:"2027-01-09 14:20"}]}/>);
  assert.match(records, /2026 年 12 月–2027 年 1 月租金/);
  assert.equal(paymentCopy.ownerPaymentPeriod(["2025-12-01", "2026-12-01"], "zh-TW"), "2025 年 12 月–2026 年 12");
});
test("PLT-55 bell: the owner's line names the bills a report pays, and asks for nothing once it is finished", () => {
  const rent = { chargeType: "rent", amountMinor: "1500000" }, power = { chargeType: "utility", amountMinor: "80000" };
  const line = (bills: { month: string; lines: typeof rent[] }[], waiting = true, locale: "zh-TW" | "en" = "zh-TW") =>
    paymentCopy.ownerReportLine({ waiting, amountMinor: "1580000", currency: "TWD", bills }, locale);
  assert.deepEqual(line([{ month: "2026-12", lines: [rent] }]), { title: "租客回報已繳，待你確認", lines: ["12 月租金，NT$15,800"] });
  assert.deepEqual(line([{ month: "2026-12", lines: [rent] }, { month: "2027-01", lines: [rent, power] }], false),
    { title: "此筆繳款回報已無需確認", lines: ["2026 年 12 月–2027 年 1 月帳單，NT$15,800"] });
  assert.deepEqual(line([{ month: "2026-12", lines: [rent, power] }], true, "en"),
    { title: "Tenant reported a payment. Please confirm", lines: ["December bill, NT$15,800"] });
  assert.equal(line([], false, "en").title, "These payment details no longer need confirming");
  assert.deepEqual(line([]).lines, []);
});
test("OWN-38-AC2 readonly report and cancel",()=>{
  const html=drawer(row);
  assert.match(html,/確認已收到此筆租金/); // Spec-Change: r16 tone (CoS 12/19) 這筆→此筆
  assert.match(html,/55102/); assert.match(html,/2026-12-04/); assert.match(html,/取消/);
  assert.doesNotMatch(html,/<input|<textarea/);
});
test("OWN-38-AC3 allocation preview",()=>{
  const html=drawer(row);
  assert.match(html,/此筆會沖抵/); assert.match(html,/部分已繳/); assert.match(html,/還差 NT\$10,000/); // Spec-Change: r16 tone (CoS 12/19) 這筆→此筆
});
test("OWN-38-AC4 stale link has no details or mutation button",()=>{
  const html=drawer();
  assert.match(html,/此筆已有變動，請重新整理後查看。/);
  assert.doesNotMatch(html,/55102|NT\$/);
});
test("OWN-38-AC7 history groups confirmation month",()=>{
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[]}/>),/尚無款項紀錄。/);
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[{id:row.id,property:row.property,amount_minor:row.amountMinor,currency:row.currency,months:["2026-11","2026-12"],actor_role:"owner",actor_name:"林小姐",confirmed_at:"2026-12-09 14:20"}]}/>),/屋主林小姐於 2026-12-09 14:20 確認收到/);
});
test("OWN-38 EN renders proposed month names and records copy", () => {
  assert.match(renderToStaticMarkup(<Rows rows={[row]} locale="en"/>), /November–December rent · NT\$20,000/);
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[]} locale="en"/>), /No payment records yet/);
});

test("OWN-38-AC7 EN groups records under March 2026 by confirmation month", () => {
  const records = renderToStaticMarkup(<PaymentRecords locale="en" rows={[{
    id: row.id, property: row.property, amount_minor: row.amountMinor, currency: row.currency,
    months: ["2026-02"], actor_role: "owner", actor_name: "林小姐", confirmed_at: "2026-03-01 00:15",
  }]}/>);
  assert.match(records, /<h2>March 2026<\/h2>/);
});

test("OWN-38 EN renders drawer title, intro and payment record", () => {
  const html = renderToStaticMarkup(<Drawer row={row} locale="en" onClose={()=>{}} onDone={()=>{}} />);
  assert.match(html, /<h2[^>]*>Confirm you received this rent<\/h2>/);
  assert.match(html, /<p>November–December rent of NT\$20,000\. Tap once you&#x27;ve received it\.<\/p>/);

  const records = renderToStaticMarkup(<PaymentRecords locale="en" rows={[{
    id: row.id, property: row.property, amount_minor: row.amountMinor, currency: row.currency,
    months: ["2026-11", "2026-12"], actor_role: "owner", actor_name: "林小姐", confirmed_at: "2026-12-09 14:20",
  }]}/>);
  assert.match(records, /<b>信義路公寓 · November–December rent · NT\$20,000<\/b>/);
  assert.match(records, /<p>Confirmed received by Owner 林小姐 on 2026-12-09 14:20<\/p>/);
});

test("OWN-38-AC4 AC5 AC9 mounted owner drawer decisions and scope", async t => {
  const { build } = await import("esbuild");
  const { launchMountedBrowser } = await import("./mounted-browser");
  const bundle = await build({
    stdin: {contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {OwnerHomeV3} from "./src/components/v3/owner/home";
      const row = ${JSON.stringify(row)};
      window.calls = [];
      window.result = {ok:false,reason:"changed"};
      const root = createRoot(document.getElementById("root"));
      let generation = 0;
      window.mount = (enabled) => root.render(<div data-generation={++generation}><OwnerHomeV3 key={generation} name="林小姐" locale="zh-TW" state={{status:"ready",rows:[]}} payments={enabled ? {state:"ready",rows:[row]} : undefined} payment={row.id}/></div>);
      `,resolveDir:process.cwd(),loader:"tsx"},
    bundle:true,write:false,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"test"'},
    plugins:[appReact,{name:"owner-payment-stubs",setup(b){
      b.onResolve({filter:/^next\/(navigation|link)$/},args=>({path:args.path,namespace:"stub"}));
      b.onResolve({filter:/b062-owner-payment-actions$/},()=>({path:"actions",namespace:"stub"}));
      b.onResolve({filter:/b094-owner-renewal-actions$/},()=>({path:"renewal",namespace:"stub"}));
      b.onLoad({filter:/.*/,namespace:"stub"},args=>({loader:"js",resolveDir:process.cwd(),contents:
        args.path==="next/navigation" ? "export const useRouter=()=>({replace(){},refresh(){}});" :
        args.path==="next/link" ? "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link(p){return React.createElement('a',p);}" :
        args.path==="renewal" ? "export const answerOwnerRenewalAction=()=>{throw Error('unexpected renewal');};" :
        "export async function ownerSamePaymentAction(){throw new Error('not asked');} export async function ownerConfirmPaymentAction(body){window.calls.push({kind:'confirm',body});return window.result;} export async function ownerRejectPaymentAction(body){window.calls.push({kind:'reject',body});return window.result;}"
      }));
    }}],
  });
  const browser = await launchMountedBrowser();
  t.after(()=>browser.close());
  const page = await browser.newPage({offline:true});
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  type Harness = {mount:(enabled:boolean)=>void; result:unknown; calls:unknown[]};
  await page.evaluate(()=> (window as unknown as Harness).mount(true));
  const confirm = page.getByRole("button",{name:"確認已收到",exact:true});
  await confirm.click();
  await page.getByRole("alert").filter({hasText:"此筆已有變動，請重新整理後查看。"}).waitFor();
  assert.equal(await confirm.isDisabled(),true);
  await page.evaluate(()=>{const w=window as unknown as Harness;w.result={ok:false,reason:"duplicate"};w.mount(true);});
  await page.locator('[data-generation="2"]').waitFor();
  await confirm.click();
  await page.getByText("此筆已確認，無法重複操作。").waitFor();
  await page.evaluate(()=>{const w=window as unknown as Harness;w.result={ok:true};w.mount(true);});
  await page.locator('[data-generation="3"]').waitFor();
  await confirm.click();
  await page.getByRole("status").filter({hasText:"已記錄你確認收到此筆租金。"}).waitFor(); // Spec-Change: r16 tone (CoS 12/19)
  assert.equal(await page.getByRole("link",{name:"看款項紀錄"}).getAttribute("href"),"/o?paymentRecords=1");
  assert.equal(await page.getByText("待確認繳款",{exact:true}).count(),0);
  assert.deepEqual(await page.evaluate(()=> (window as unknown as Harness).calls),Array(3).fill({kind:"confirm",body:{paymentId:row.id,version:row.preview!.version}}));
  await page.evaluate(()=>{const w=window as unknown as Harness;w.result={ok:true};w.mount(true);});
  await page.locator('[data-generation="4"]').waitFor();
  await page.getByRole("button",{name:"不通過",exact:true}).click();
  await page.getByRole("heading",{name:"不通過此筆回報"}).waitFor();
  await page.locator("textarea").fill("請修改金額");
  await page.getByRole("button",{name:"確認不通過"}).click();
  await page.getByText("此筆回報未通過，租客會在 App 看到原因。").waitFor();
  assert.deepEqual(await page.evaluate(()=> (window as unknown as Harness).calls.at(-1)),{kind:"reject",body:{paymentId:row.id,reason:"請修改金額",rejectionVersion:row.rejectionVersion}});
  await page.evaluate(()=> (window as unknown as Harness).mount(false));
  await page.locator('[data-generation="5"]').waitFor();
  await page.getByText("目前沒有待你處理的事項。",{exact:false}).first().waitFor();
  assert.equal(await page.locator("dialog").count(),0);
  assert.equal(await page.getByText("待確認繳款",{exact:true}).count(),0);
});

test("OWN-38-AC2 OWN-38-AC3 drawer fits desktop and phone", async t => {
  const { launchMountedBrowser } = await import("./mounted-browser");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  const css = ["src/app/tokens.css","public/brand/v3/data-tokens.css","public/brand/v3/owner.css"]
    .map(file=>source(file)).join("\n").replace(/@import[^;]+;/g,"");
  for (const [width,height] of [[390,844],[1280,900]]) {
    await page.setViewportSize({width,height});
    await page.setContent('<html data-brand="v2" data-brand-v3="1"><head><style>'+css+'</style></head><body>'+drawer(row)+'</body></html>');
    await page.locator("dialog").evaluate((dialog: HTMLDialogElement)=>dialog.showModal());
    assert.equal(await page.getByRole("button",{name:"確認已收到",exact:true}).isVisible(),true);
    const box = await page.locator("dialog").boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height);
    await page.locator("dialog").evaluate((dialog: HTMLDialogElement)=>dialog.close());
  }
});

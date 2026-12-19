import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { moneyLabel } from "./format";
import { mgt169Copy } from "../i18n/lanes/brand-v3-mgt169";
import { PaymentRecords } from "../components/v3/owner/payment-records";
import type { PaymentRow } from "../components/v3/owner/payment";

const requireHere = createRequire(import.meta.url);
const source = (file: string) => readFileSync(file, "utf8");
const code = ts.transpileModule(source("src/components/v3/owner/payment.tsx"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
}).outputText;
const exported: Record<string, unknown> = {};
new Function("require", "exports", code)((name: string) => {
  if (name === "next/navigation") return { useRouter: () => ({refresh() {}}) };
  if (name === "next/link") return { default: ({href,children}: React.PropsWithChildren<{href:string}>) => <a href={href}>{children}</a> };
  if (name.includes("b062-owner-payment-actions")) return {};
  if (name.includes("brand-v3-mgt169")) return {mgt169Copy};
  if (name.includes("server/format")) return {moneyLabel};
  return requireHere(name);
}, exported);
const Rows = exported.PaymentRows as React.ComponentType<{rows: PaymentRow[]}>;
const Drawer = exported.PaymentDrawer as React.ComponentType<{row?: PaymentRow; onClose:()=>void; onDone:()=>void}>;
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
test("OWN-38-AC2 readonly report and cancel",()=>{
  const html=drawer(row);
  assert.match(html,/確認已收到這筆租金/);
  assert.match(html,/55102/); assert.match(html,/2026-12-04/); assert.match(html,/取消/);
  assert.doesNotMatch(html,/<input|<textarea/);
});
test("OWN-38-AC3 allocation preview",()=>{
  const html=drawer(row);
  assert.match(html,/這筆會沖抵/); assert.match(html,/部分已繳/); assert.match(html,/還差 NT\$10,000/);
});
test("OWN-38-AC4 stale link has no details or mutation button",()=>{
  const html=drawer();
  assert.match(html,/此筆已有變動，請重新整理後查看。/);
  assert.doesNotMatch(html,/55102|NT\$/);
});
test("OWN-38-AC5 duplicate and success states",()=>{
  assert.match(source("src/components/v3/owner/payment.tsx"),/此筆已確認，無法重複操作。/);
  assert.match(source("src/components/v3/owner/home.tsx"),/已記下你確認收到這筆租金。/);
});
test("OWN-38-AC6 UI uses existing quiet decision actions",()=>{
  assert.match(source("src/components/v3/owner/payment.tsx"),/await ownerConfirmPaymentAction/);
});
test("OWN-38-AC7 history groups confirmation month",()=>{
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[]}/>),/尚無款項紀錄。/);
  assert.match(renderToStaticMarkup(<PaymentRecords rows={[{id:row.id,property:row.property,amount_minor:row.amountMinor,currency:row.currency,months:["2026-11","2026-12"],actor_role:"owner",actor_name:"林小姐",confirmed_at:"2026-12-09 14:20"}]}/>),/屋主林小姐於 2026-12-09 14:20 確認收到/);
});
test("OWN-38-AC8 owner item gate at home",()=>{
  assert.match(source("src/app/o/page.tsx"),/isOwnerPaymentPersona\(session\) && await ownerPaymentsEnabled\(session\)/);
});
test("OWN-38-AC9 reject choice uses approved action and reason witness",()=>{
  assert.match(drawer(row),/不通過/);
  assert.match(source("src/components/v3/owner/payment.tsx"),/rejectionVersion: row.rejectionVersion/);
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

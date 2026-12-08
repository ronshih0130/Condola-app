import React from "react";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { tenantPageInviteV3, type TenantInviteCard, type TenantPageInvite } from "../../../../server/invite-card";
import type { Session } from "../../../../server/types";
import type { TenantOverview } from "../../../../server/b3-tenant-one";
import { mgt174Copy } from "../../../../i18n/lanes/brand-v3-mgt174";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { readTenantPageOverview } from "./overview-data";
import { overviewFixture, accountantFixture } from "./tenant-overview.fixtures";

function compile(path:string,mocks:Record<string,unknown>) {
  const file=resolve(path),load=createRequire(file),exports:Record<string,unknown>={};
  const code=ts.transpileModule(readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  new Function("require","exports",code)((name:string)=>name in mocks ? mocks[name] : load(name),exports);
  return exports;
}
const card=compile("src/components/v3/m/invite-card.tsx",{
  "next/navigation":{usePathname:()=>"/m/tenants/contact-id",useRouter:()=>({refresh(){}})},
  "../../../server/auth-actions":{actionIssuePortalInvite:()=>assert.fail("render cannot issue")},
  "../../../server/portal-resend-actions":{actionResendPortalInvite:()=>assert.fail("render cannot resend")},
  "../../../server/mgt172-actions":{actionMgt172RetryMail:()=>assert.fail("render cannot retry")},
}) as typeof import("../invite-card");
const {TenantOverviewView}=compile("src/components/v3/m/tenants/tenant-overview.tsx",{"../invite-card":card}) as typeof import("./tenant-overview");
const render=(data:TenantOverview)=>renderToStaticMarkup(<TenantOverviewView id="contact-id" data={data}/>);
const session:Session={kind:"staff",role:"manager",locale:"zh-TW",orgId:"org",liveOrgId:"org",userId:"user",sessionId:"session",name:"Synthetic",email:"",environment:"live",leaseId:null,calendar:"gregorian"};
const pending= {state:"pending" as const,inviteId:"invite-id",sentAt:"12/07 14:20",to:"t***@example.invalid",channel:"email" as const,resend:{sourceId:"invite-id",company:"Synthetic",used:false}};
const room={targetId:"room-id",place:"測試單位"};
const blank={...overviewFixture,lease:{state:"ready" as const,leases:[]},payments:{state:"ready" as const,currentMonth:"2026-12",months:[]}};
const lease=overviewFixture.lease?.state==="ready" ? overviewFixture.lease.leases[0] : assert.fail("fixture");
const prelease=(invite:TenantPageInvite)=>({...blank,invite});
const pendingLease={...lease,status:"pending_signature",startDate:"2026-12-16"};
test("R42 AC1: four approved strings and active lease takes precedence over renewal; name remains title",()=>{
  assert.deepEqual(mgt174Copy,{
    future:"{姓名}將住{單位}，{date} 起租。",
    invited:"{姓名}已受邀加入{單位}，尚未建立租約。",
    joined:"{姓名}已加入{單位}，尚未建立租約。",
    former:"{姓名}已於 {date} 搬離{單位}。",
  });
  for(const [data,line] of [
    [{...overviewFixture,lease:{state:"ready",leases:[pendingLease]}},"測試租客將住測試單位，2026-12-16 起租。"],
    [prelease({...room,data:pending}),"測試租客已受邀加入測試單位，尚未建立租約。"],
    [prelease({...room,data:{state:"none"}}),"測試租客已受邀加入測試單位，尚未建立租約。"],
    [prelease({...room,data:{state:"joined"}}),"測試租客已加入測試單位，尚未建立租約。"],
    [{...overviewFixture,lease:{state:"ready",leases:[{...lease,status:"ended",movedOutDate:"2026-12-01"}]}},"測試租客已於 2026-12-01 搬離測試單位。"],
    [{...overviewFixture,lease:{state:"ready",leases:[lease,{...pendingLease,id:"renewal"}]}},"測試租客住測試單位，租約到 2027-04-30。"],
  ] as [TenantOverview,string][]) {
    assert.ok(render(data).includes(`<h1>測試租客</h1><p>${line}</p>`),line);
  }
  assert.match(render(blank),/<h1>測試租客<\/h1><\/header>/);
});
test("AC3: monthly amount is total due, partial balance preserved; exact MGT-172 prefill",()=>{
  assert.match(render(overviewFixture),/v3-overview-due">NT\$18,500<\/span>.*?部分已繳.*?還差 NT\$3,500/);
  const html=render(prelease({...room,data:pending}));
  assert.match(html,/href="\/m\/leases\/new\?roomId=room-id&amp;tenantId=contact-id">建立租約/);
  assert.match(html,/租客加入後即可對話/);
  assert.doesNotMatch(html,/傳訊息|補上租約/);
  assert.ok(html.indexOf('id="tenant-invite"')<html.indexOf('data-overview-section="contact"'));
  assert.doesNotMatch(render({...accountantFixture,lease:{state:"ready",leases:[]}}),/建立租約|租客邀請|聯絡資料/);
});
test("AC2 / MGT-160 identity: same reader data and same actions in both places, single resend reflected in both",async()=>{
  let data:TenantInviteCard["data"]=pending;
  const leaseReader=async (_s:Session,id:string)=>{assert.equal(id,lease.id);return [{contactId:overviewFixture.id,name:overviewFixture.name,role:"primary" as const,data}];};
  const view=async()=> {
    const invite=await tenantPageInviteV3(session,overviewFixture.id,lease.id,leaseReader);
    assert.ok(invite);
    return render({...overviewFixture,invite});
  };
  const leaseHtml=async()=> {
    const [item]=await leaseReader(session,lease.id);
    return renderToStaticMarkup(<card.InviteCardV3 kind="tenant" contactId={item.contactId} leaseId={lease.id} title={inviteCardCopy("zh-TW").tenantTitle.replace("{name}",item.name)} name={item.name} partyRole={item.role} data={item.data} requestId="request" locale="zh-TW"/>);
  };
  const actions=(html:string)=>Array.from(html.matchAll(/data-testid="(v3-invite-(?:copy|qr|resend-button|regenerate)|mgt172-mail-retry)"/g),m=>m[1]);
  for(const state of ["pending","used","none","elsewhere","failed"] as const) {
    data=state==="used"?{...pending,resend:{...pending.resend,used:true}}:
      state==="none"?{state:"none"}:state==="elsewhere"?{state:"elsewhere",role:"owner",place:"其他物件",href:"/m/owners/owner"}:
      state==="failed"?{...pending,delivery:"rejected"}:pending;
    const left=await view(),right=await leaseHtml();
    assert.deepEqual(actions(left),actions(right),state);
    if(state==="pending") for(const html of [left,right]) assert.match(html,/name="sourceId" value="invite-id"/);
    if(state==="used") for(const html of [left,right]) {assert.doesNotMatch(html,/v3-invite-resend-button/);assert.match(html,/此邀請已重寄過/);}
    if(state==="none") {assert.deepEqual(actions(left),["v3-invite-copy"]);assert.match(left,/尚未邀請/);}
    if(state==="elsewhere") {assert.deepEqual(actions(left),[]);assert.match(left,/前往該邀請/);}
    if(state==="failed") assert.match(left,/寄送失敗，請確認 Email 後再寄一次。/);
  }
  assert.equal(await tenantPageInviteV3({...session,role:"accountant"},"contact",lease.id,async()=>assert.fail("no card read")),null);
});
test("AC1: line 2 uses MGT-173 priority and rendering, not history or another tenant",async()=>{
  const currentMonth="2026-11";
  const paid=overviewFixture.payments?.state==="ready"?overviewFixture.payments.months[0]:assert.fail("fixture");
  const data={...overviewFixture,lease:{state:"ready" as const,leases:[{...lease,roomLabel:"3G"}]},payments:{state:"ready" as const,currentMonth,months:[{...paid,status:"overdue" as const},{...paid,month:"2026-10",status:"reported" as const}]}};
  const deps={
    tenantPageInviteV3:async()=>({leaseId:lease.id,data:{...pending,delivery:"rejected" as const}}),
    readRenewalUrgencies:async()=>[{kind:"renewal" as const,roomId:lease.id,date:"2026-12-08",href:"/m/leases/lease-id/renewal"}],
  };
  const html=render(await readTenantPageOverview(session,data,deps));
  assert.match(html,/data-tone="danger"><a href="\/m\/leases\/lease-id">3G<\/a> 的 11 月租金逾期未繳。/);
  const reported=render(await readTenantPageOverview(session,{...data,payments:{...data.payments,months:[{...paid,status:"reported"}]}},deps));
  assert.match(reported,/data-tone="warn"><a href="\/m\/leases\/lease-id">3G<\/a> 的租客已回報 11 月租金，待你確認。/);
  const failed=render(await readTenantPageOverview(session,{...data,payments:{...data.payments,months:[]}},deps));
  assert.match(failed,/data-tone="danger"><a href="#tenant-invite">3G<\/a> 的邀請寄送失敗。/);
  const renewal=render(await readTenantPageOverview(session,{...data,payments:{...data.payments,months:[]}},{
    ...deps,tenantPageInviteV3:async()=>({leaseId:lease.id,data:{state:"joined"}})
  }));
  assert.match(renewal,/data-tone="warn"><a href="\/m\/leases\/lease-id\/renewal">3G<\/a> 的租約 2026-12-08 到期。/);
  const acc=await readTenantPageOverview({...session,role:"accountant"},accountantFixture,{
    ...deps,tenantPageInviteV3:async()=>assert.fail("accountant must not read invitation")
  });
  assert.doesNotMatch(render(acc),/租客邀請|建立租約/);
});
test("R42 v2 unchanged; property co-tenant anchor exists and pending room row targets tenant page",()=>{
  assert.equal(createHash("sha256").update(readFileSync("src/app/m/tenants/[id]/page.tsx")).digest("hex"),"256139a124aa3bbe6d6667b3de837e433b4440f55f57af59b7f63fd1e0544d90");
  assert.match(readFileSync("src/app/m/leases/[id]/page.tsx","utf8"),/id="tenant-invite"/);
  assert.match(readFileSync("src/server/mgt172-room-rows.ts","utf8"),/invite && tenantPageReady\)\).*?\/m\/tenants\/\$\{invite.contactId\}/);
});

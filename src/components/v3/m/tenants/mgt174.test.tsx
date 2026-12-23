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
import { OVERVIEW_LEASES_SQL, type TenantOverview } from "../../../../server/b3-tenant-one";
import { ORG2_ID } from "../../../../server/ids";
import { mgt174Copy } from "../../../../i18n/lanes/brand-v3-mgt174";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { readRenewalUrgencies } from "../properties/overview-data";
import { mgt172TenantHref } from "../../../../server/mgt172-room-rows";
import { FlowError } from "../../../../server/errors";
import { assertPerm } from "../../../../server/perms";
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
// Spec-Change: MGT-160-AC11 — the resend controls below exist only once an invitation can really be sent (`sendLive`).
const pending= {sendLive:true as const,state:"pending" as const,inviteId:"invite-id",sentAt:"12/07 14:20",to:"t***@example.invalid",channel:"email" as const,resend:{sourceId:"invite-id",company:"Synthetic",used:false}};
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
  assert.equal(createHash("sha256").update(OVERVIEW_LEASES_SQL).digest("hex"),"a0570d1351300e7943851e5a66397f1b00c04065b04254ed33b5b7f21a56f11e");
  assert.equal(createHash("sha256").update(readFileSync("src/app/m/tenants/[id]/page.tsx")).digest("hex"),"d57ef6b464d4ce15967ea4d501e85cfea1c9f34b61142da8c1d727d2473cca7a");
  assert.match(readFileSync("src/app/m/leases/[id]/page.tsx","utf8"),/id="tenant-invite"/);

});

test("MGT-174 A1: stale association never wins over latest former lease, newer association does",async()=>{
  const former={...lease,status:"ended",movedOutDate:"2026-12-01"};
  const overdue=overviewFixture.payments?.state==="ready"?overviewFixture.payments.months[0]:assert.fail();
  const data={...blank,lease:{state:"ready" as const,leases:[{...former,movedOutDate:"2026-11-01"},former]},
    payments:{state:"ready" as const,currentMonth:overdue.month,months:[{...overdue,status:"overdue" as const}]}};
  for(const associationDate of [undefined,"2026-11-30","2026-12-01"]) {
    const invite={...room,associationDate,data:{...pending,resend:null}};
    const result=await readTenantPageOverview(session,data,{tenantPageInviteV3:async()=>invite,readRenewalUrgencies:async()=>assert.fail("former renewal read")});
    assert.equal(result.state,"ready");
    if(result.state!=="ready") assert.fail();
    assert.equal(result.invite,undefined);assert.equal(result.urgency,undefined);
    for(const html of [render(result),render({...data,invite})]) {
      assert.match(html,/測試租客已於 2026-12-01 搬離測試單位。/);
      assert.doesNotMatch(html,/id="tenant-invite"|已受邀加入|尚未建立租約/);
    }
  }
  const newer=await readTenantPageOverview(session,data,{tenantPageInviteV3:async()=>({...room,associationDate:"2026-12-02",data:{state:"joined"}}),readRenewalUrgencies:async()=>[]});
  assert.match(render(newer),/測試租客已加入測試單位，尚未建立租約。/);
});
test("MGT-174 B3/B4 pre-lease copy and QR when resend is unavailable; joined unlocks Messages",async()=>{
  for(const delivery of [undefined,"rejected"] as const) {
    const invite={...room,data:{...pending,resend:null,delivery}};
    const result=await readTenantPageOverview(session,blank,{tenantPageInviteV3:async()=>invite,readRenewalUrgencies:async()=>assert.fail("no lease")});
    const html=render(result);
    assert.match(html,/v3-invite-copy/);assert.match(html,/v3-invite-qr/);
    assert.doesNotMatch(html,/v3-invite-resend-button|mgt172-mail-retry|<button[^>]*>再寄一次/);
    if(delivery==="rejected") {
      assert.match(html,/data-tone="danger"><a href="#tenant-invite">測試單位<\/a> 的邀請寄送失敗。/);
      assert.match(html,/mgt172-mail-failed/);
    }
  }
  for(const invite of [{...room,data:{state:"joined" as const}},{leaseId:lease.id,data:{state:"joined" as const}}]) {
    const html=render({...blank,invite});
    assert.doesNotMatch(html,/id="tenant-invite"|租客加入後即可對話/);
    assert.match(html,/傳訊息/);
    assert.match(render({...blank,invite,messages:{state:"ready",latest:null}}),/尚無訊息。/);
  }
  const sms=render({...overviewFixture,invite:{leaseId:lease.id,data:{...pending,channel:"phone"}}});
  assert.match(sms,/再寄一次簡訊|再寄一次 簡訊/);
});
test("MGT-174 B5: historical overdue cannot override current paid; unrelated renewal ignored; real renewal reader and role gate",async()=>{
  const month=overviewFixture.payments?.state==="ready"?overviewFixture.payments.months[0]:assert.fail();
  const current={...lease,renewalStatus:"none",endDate:"2026-12-30"};
  const data={...overviewFixture,lease:{state:"ready" as const,leases:[current]},payments:{state:"ready" as const,currentMonth:month.month,months:[{...month,status:"paid" as const},{...month,month:"2026-10",status:"overdue" as const}]}};
  const deps={tenantPageInviteV3:async()=>null,readRenewalUrgencies:async()=>[{kind:"renewal" as const,roomId:"another-lease",date:"2026-12-20"}]};
  const result=await readTenantPageOverview(session,data,deps);
  assert.equal(result.state==="ready" && result.urgency,undefined);
  let reads=0;
  const real:typeof readRenewalUrgencies=(s,rows,_deps,now)=>readRenewalUrgencies(s,rows,{
    renewalLane:async()=>"v3",readRenewal:async(_s,input)=>{
      reads++;assert.deepEqual(input(),{leaseId:lease.id});
      return {status:"ready",mutable:true,intentRevision:0,noticeRevision:0,owners:[]} as unknown as import("../../../../server/b071-renewal").RenewalResult;
    }
  },now);
  const actual=await readTenantPageOverview(session,data,{...deps,readRenewalUrgencies:real},new Date("2026-12-08T00:00:00Z"));
  assert.equal(reads,1);assert.match(render(actual),/租約 2026-12-30 到期/);
  const denied=async()=>{throw new FlowError("errors.forbidden");};
  const custom={...session,customRole:{orgId:session.orgId!,userId:session.userId,sessionId:session.sessionId,nativeRole:session.role,keys:["props.view" as const],photos:false,audit:false}};
  for(const s of [{...session,role:"accountant" as const},custom]) {
    const noRead=await readTenantPageOverview(s,accountantFixture,{tenantPageInviteV3:async()=>assert.fail("invite read"),readRenewalUrgencies:async()=>{reads++;return denied();}});
    assert.equal(noRead.state,"ready");assert.equal(reads,1);
  }
  assert.equal((await readTenantPageOverview(session,data,{...deps,readRenewalUrgencies:denied})).state,"ready");
});
test("MGT-174 B6: execute row destinations",()=>{
  const panel=(ids:string[])=>({state:"ready",parties:ids.map(contactId=>({contactId}))}) as Awaited<ReturnType<typeof import("../../../../server/b3-lease-panel").brandLeasePanel>>;
  const invite={state:"pending",contactId:"contact-id"} as NonNullable<Parameters<typeof mgt172TenantHref>[2]>;
  assert.equal(mgt172TenantHref("L",panel(["A","B"]),undefined,true),"/m/leases/L#tenant-invite");
  assert.equal(mgt172TenantHref("L",panel(["A"]),undefined,true),"/m/tenants/A");
  assert.equal(mgt172TenantHref(null,null,invite,true),"/m/tenants/contact-id");
  assert.equal(mgt172TenantHref(null,null,invite,false),undefined);
});
test("MGT-174 B7: empty sections, links, contact formatting, read-only accountant, future active",async()=>{
  const empty=await readTenantPageOverview(session,{...blank,contact:{phone:"+886912345678",email:null,lineLinked:false},repairs:{state:"ready",open:[],total:0},messages:{state:"ready",latest:null}},{tenantPageInviteV3:async()=>null,readRenewalUrgencies:async()=>[]});
  const html=render(empty);
  for(const copy of ["尚無租約。","最近 6 個月尚無繳款紀錄。","沒有進行中的報修。","0912-345-678","未提供","建立租約","查看繳款紀錄","看全部"]) assert.ok(html.includes(copy),copy);
  assert.match(html,/href="\/m\/leases\/new\?tenantId=contact-id"/);
  assert.doesNotMatch(html,/已驗證|data-build-id|buildId/);
  const full=render(overviewFixture);for(const copy of ["查看租約","查看繳款紀錄","看全部","傳訊息"]) assert.ok(full.includes(copy),copy);
  assert.doesNotMatch(render(accountantFixture),/報修|訊息|傳訊息|聯絡資料|租客邀請|建立租約/);
  assert.match(render({...overviewFixture,lease:{state:"ready",leases:[{...lease,startDate:"2099-01-01",endDate:"2099-12-31"}]}}),/將住測試單位，2099-01-01 起租。/);
});

test("MGT-174 B1: actual tenant-page action admits only the displayed contact and target",async()=>{
  let currentSession:Session=session;
  let path="/m/tenants/contact-id";
  let scope:TenantPageInvite={...room,data:{state:"none"}};
  let writes=0;
  const {actionIssuePortalInvite}=compile("src/server/auth-actions.ts",{
    "next/headers":{headers:async()=>new Headers({"x-pathname":path,"host":"example.invalid"})},
    "./consent-gate":{requireCurrentConsent:async()=>{}},
    "./session":{getSession:async()=>currentSession},
    "@/server/b017-custom-role-governance":{guardEffectiveSession:async(s:Session)=>{if(s.customRole) assertPerm(s,"leases.edit");return s;}},
    "./b3-tenant-one":{tenantOverview:async(s:Session,id:string,options:unknown)=>{
      assert.deepEqual(options,{page174:true});
      if(s.kind!=="staff" || s.role==="maintenance") return {state:"forbidden"};
      if(s.orgId!==session.orgId || id!=="contact-id") return {state:"not_found"};
      return s.role==="accountant" ? accountantFixture : {...overviewFixture,invite:scope};
    }},
    "./portal-invite":{issuePortalInvite:async()=>{
      writes++;return {activated:true,contactId:"contact-id"};
    }},
  }) as typeof import("../../../../server/auth-actions");
  const valid={kind:"tenant",contactId:"contact-id",pageId:"contact-id",targetId:"room-id"};
  assert.equal((await actionIssuePortalInvite(valid)).ok,true);
  const mismatch={ok:false,error:"errors.portalMismatch"};
  for(const patch of [{contactId:"other-contact"},{pageId:"other-page"},{targetId:"other-room"},{targetId:"other-property"},{leaseId:"other-lease"},{kind:"owner"}])
    assert.deepEqual(await actionIssuePortalInvite({...valid,...patch}),mismatch);
  currentSession={...session,locale:"en"};assert.deepEqual(await actionIssuePortalInvite(valid),mismatch);
  currentSession={...session,orgId:ORG2_ID,liveOrgId:ORG2_ID};assert.deepEqual(await actionIssuePortalInvite(valid),mismatch);
  currentSession=session;path="/m/tenants/other-contact";assert.deepEqual(await actionIssuePortalInvite(valid),mismatch);
  path="/m/tenants/contact-id";
  for(const data of [{state:"joined" as const},{state:"elsewhere" as const,role:"owner" as const,place:"Other",href:"/m/owners/other"}]){
    scope={...room,data};
    assert.deepEqual(await actionIssuePortalInvite(valid),mismatch);
  }
  scope={leaseId:lease.id,data:{state:"none"}};
  assert.equal((await actionIssuePortalInvite({...valid,targetId:undefined,leaseId:lease.id})).ok,true);
  assert.deepEqual(await actionIssuePortalInvite({...valid,targetId:undefined,leaseId:"other-lease"}),mismatch);
  for(const s of [{...session,role:"accountant" as const},{...session,role:"maintenance" as const},{...session,kind:"owner" as const,role:null},
    {...session,customRole:{orgId:session.orgId!,userId:session.userId,sessionId:session.sessionId,nativeRole:session.role,keys:["props.view" as const],photos:false,audit:false}}]) {
    currentSession=s;assert.deepEqual(await actionIssuePortalInvite(valid),{ok:false,error:s.customRole?"errors.forbidden":"errors.portalMismatch"});
  }
  assert.equal(writes,2,"only matching admitted scopes reach issuer");
});

test("MGT-174 returning tenant: build a new lease without dropping history", async () => {
  for (const status of ["ended", "terminated"]) {
    const former = {...lease, status, movedOutDate:"2026-12-01"};
    const data = {...blank, lease:{state:"ready" as const, leases:[former]}};
    const association = {...room, associationDate:"2026-12-08", data:pending};
    const deps = {tenantPageInviteV3:async()=>association, readRenewalUrgencies:async()=>[]};
    const result = await readTenantPageOverview(session,data,deps);
    const html = render(result);
    assert.match(html,/href="\/m\/leases\/new\?roomId=room-id&amp;tenantId=contact-id">建立租約/, "returning tenant: build lease for new room with tenant prefilled");
    assert.match(html,/href="\/m\/leases\/lease-id">查看租約/, "returning tenant: preserve historical lease link");
    const noRoom = await readTenantPageOverview(session,data,{...deps,tenantPageInviteV3:async()=>null});
    assert.match(render(noRoom),/href="\/m\/leases\/new\?tenantId=contact-id">建立租約/, "returning tenant: build lease without a new room");
    for (const currentStatus of ["active", "pending_signature"]) {
      const current = {...lease, id:"current", status:currentStatus};
      for (const leases of [[former,current],[former,current,{...current,id:"another"}]]) {
        const live = await readTenantPageOverview(session,{...data,lease:{state:"ready",leases}},
          {...deps,tenantPageInviteV3:async()=>null});
        assert.doesNotMatch(render(live),/建立租約/, "returning tenant: any current lease suppresses create");
      }
    }
    const accountant = await readTenantPageOverview({...session,role:"accountant"},data,
      {...deps,tenantPageInviteV3:async()=>assert.fail("accountant must not read invite")});
    assert.doesNotMatch(render(accountant),/建立租約/, "returning tenant: accountant has no create action");
  }
});

test("MGT-174-AC2 pre-lease resend follows the existing card gates", () => {
  const show = (data: typeof pending | import("../../../../server/invite-card").InviteCardData) =>
    render(prelease({...room,data}));
  const control = /data-testid="v3-invite-resend-button"/;
  assert.match(show(pending),control,"pre-lease invite: available email resend must be shown");
  assert.match(show({...pending,channel:"phone"}),/再寄一次簡訊|再寄一次 簡訊/,"pre-lease invite: available SMS resend must be shown");
  for (const data of [{...pending,delivery:"link" as const},{...pending,channel:null},{...pending,resend:null},
    {...pending,delivery:"rejected" as const},{...pending,resend:{...pending.resend,used:true}}]) {
    assert.doesNotMatch(show(data),control,"pre-lease invite: preserve existing resend gates");
  }
  assert.match(show({...pending,resend:{...pending.resend,used:true}}),/此邀請已重寄過/,"pre-lease invite: used state must be shown");
  for (const used of [false,true]) {
    const today=show({...pending,sendLive:undefined,resend:{...pending.resend,used}});
    assert.match(today,/邀請對象/);assert.doesNotMatch(today,/寄到|再寄一次|已重寄過|v3-invite-resend-button/,"MGT-160-AC11 tenant page");
  }
});

test("MGT-160-AC11: 3.0 issuance response omits the recipient address; 2.0 still receives its legacy notice fields", async () => {
  const { actionIssuePortalInvite } = compile("src/server/auth-actions.ts", {
    "next/headers": { headers: async () => new Headers({ "x-pathname": "/m/owners/contact-id", host: "example.invalid" }) },
    "./consent-gate": { requireCurrentConsent: async () => {} },
    "./session": { getSession: async () => session },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "./portal-invite": { issuePortalInvite: async () => ({ activated: false, contactId: "contact-id", name: "Synthetic", email: "fixture@example.invalid", url: "https://example.invalid/link" }) },
  }) as typeof import("../../../../server/auth-actions");
  const input = { kind: "owner", contactId: "contact-id", pageId: "contact-id" };
  const result = await actionIssuePortalInvite(input);
  assert.deepEqual(result, { ok: true, activated: false, contactId: "contact-id", name: "Synthetic", url: "https://example.invalid/link" });
  assert.deepEqual(await actionIssuePortalInvite({ ...input, legacyCopyNotice: true }), { ...result, email: "fixture@example.invalid" });
});

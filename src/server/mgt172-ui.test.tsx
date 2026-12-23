import { createInviteBannerData } from "../components/v3/m/leases/create-invite-banner-rules";
import type { TenantInviteCard } from "./invite-card";
import type { CreateSigningState } from "./esign/create-signing-state";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { can } from "./perms";
import { R2_ROOM_OWNER_PAGE_REVERSALS } from "./r2-room-owner-reviewed-edits";
import type { Session } from "./types";
import type { Mgt172Room, Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import { withoutMgt172HostEdits, MGT172_HOST_BASE } from "./mgt172-reviewed-edits";
import { withoutMgt178HostEdits } from "./mgt178-reviewed-edits";
import { CreateInviteBanner } from "../components/v3/m/leases/create-invite-banner";
import { LeaseInviteGuidance } from "../components/staff-invite/lease-guidance";

const requireHere=createRequire(import.meta.url);
function compile(file:string,mocks:Record<string,unknown>,source=readFileSync(file,"utf8"),formConstructor:typeof FormData=FormData){
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
  const exp:Record<string,unknown>={};
  new Function("require","exports","FormData",code)((name:string)=>name in mocks?mocks[name]:name.startsWith(".")?requireHere(path.resolve(path.dirname(file),name)):requireHere(name),exp,formConstructor);
  return exp;
}
const session={kind:"staff",role:"admin",orgId:"org",locale:"zh-TW"} as Session;
const room=(id:string,extra:Partial<Mgt172Room>={}):Mgt172Room=>({id,label:id,place:"Synthetic "+id,leaseId:null,leaseStatus:null,rent:{amount:"1200000",currency:"TWD",status:null},...extra});
const rows:Mgt172Room[]=[
  room("A",{inviteAvailable:true}),
  room("B",{invite:{state:"pending",name:"Pending",contactId:"ct",inviteId:"inv",invitedAt:"2026-12-07T00:00:00Z",maskedEmail:""}}),
  room("C",{invite:{state:"joined",name:"Joined",contactId:"ct2"},tenantHref:"/m/tenants/ct2"}),
  ...(["future","due_today","reported","overdue","paid"] as const).map((status,i)=>room("D"+i,{leaseId:"lease"+i,leaseStatus:"active",personName:"Tenant",tenantHref:"/m/tenants/t",rent:{amount:"1200000",currency:"TWD",status}})),
];
const renderRows=(data:Mgt172Rooms)=>{
  const {Mgt172RoomRows}=compile("src/components/v3/m/properties/room-rows.tsx",{
    "./room-invite-panel":{RoomInvitePanel:()=> <button data-testid="mgt172-room-invite-open">邀請租客</button>},
  }) as typeof import("../components/v3/m/properties/room-rows");
  return renderToStaticMarkup(<Mgt172RoomRows data={data} locale="zh-TW"/>);
};

test("MGT-172 AC1/3/4 row placement: one status and exactly two same-width places per row, current rent status words",()=>{
  const html=renderRows({rows,manage:true,money:true,month:"12"});
  assert.equal((html.match(/class="mgt172-room-place" data-testid="mgt172-lease-place"/g)??[]).length,rows.length);
  assert.equal((html.match(/class="mgt172-room-place" data-testid="mgt172-tenant-place"/g)??[]).length,rows.length);
  assert.equal((html.match(/data-testid="mgt172-room-status"/g)??[]).length,rows.length);
  for(const word of ["已邀請・尚未加入","已加入・尚未建立租約","出租中","待出租","12 月租金","未到期","待繳","已回報・待確認","逾期未繳","已繳"])assert.ok(html.includes(word),word);
  assert.match(html,/roomId=B&amp;tenantId=ct/);
  assert.match(html,/roomId=C&amp;tenantId=ct2/);
  assert.match(html,/href="\/m\/tenants\/ct2"/);
  assert.doesNotMatch(html,/更多/);
});

test("MGT-172 CoS role rule: rent columns match existing stmt.view; no role expansion",()=>{
  const {mgt172MoneyAllowed}=compile("src/server/mgt172-room-rows.ts",{"./perms":{can},"./room-invite":{},"./queries":{},"./b3-money-month":{},"./money-page":{},"./brand-v3":{},"./b3-lease-panel":{},"./org-country":{}}) as typeof import("./mgt172-room-rows");
  for(const role of ["admin","manager","accountant","maintenance"] as const){
    const allowed=mgt172MoneyAllowed({...session,role});
    assert.equal(allowed,can(role,"stmt.view"));
    const html=renderRows({rows,money:allowed,manage:role==="admin"||role==="manager",month:"12"});
    assert.equal(html.includes('data-testid="mgt172-room-rent"'),allowed);
    assert.equal(html.includes('data-testid="mgt172-room-rent-status"'),allowed);
  }
});

test("MGT-172 AC2 actual panel has the approved fields and one send action",()=>{
  (globalThis as {React?:typeof React}).React=React;
  const {RoomInvitePanel}=compile("src/components/v3/m/properties/room-invite-panel.tsx",{
    "next/navigation":{useRouter:()=>({refresh(){}})},
    "../../../../server/mgt172-actions":{actionMgt172RoomInvite:()=>assert.fail("no submit during render")},
  }) as typeof import("../components/v3/m/properties/room-invite-panel");
  const markup=renderToStaticMarkup(<RoomInvitePanel targetId="fixture" place="Synthetic A" locale="zh-TW"/>);
  for(const id of ["mgt172-room-invite-panel","mgt172-room-name","mgt172-room-phone","mgt172-room-email","mgt172-room-send"])assert.ok(markup.includes(id));
  assert.match(markup,/邀請租客・Synthetic A/);
  assert.match(markup,/送出邀請/);
});

test("MGT-172 AC7–9 approved banner copy and link button",()=>{
  for(const [data,word] of [
    [{state:"email",email:"a***@example.invalid"},"租約已建立。邀請已寄到 a***@example.invalid，租客點開即可加入並簽署。"],
    // Spec-Change: MGT-172-AC8 (Ron 12/19) — share or copy, not only LINE.
    [{state:"link",contactId:"contact"},"租約已建立。請分享或複製連結，傳給租客。"],
    // Spec-Change: MGT-172-AC9 12/22 correction — the approved sentence is for the day the signing Email goes out.
    [{state:"notified",emailLive:true},"租約已建立，已通知租客簽署。"],
    [{state:"notified"},"租約已建立。請提醒租客登入簽署。"],
  ] as const){
    const html=renderToStaticMarkup(<CreateInviteBanner data={data} leaseId="lease" locale="zh-TW"/>);
    assert.ok(html.includes(word));assert.equal(html.includes("mgt172-banner-copy"),data.state==="link");
  }
});

test("MGT-160-AC11 / W8 banner choice: an Email is named only when one can be sent and was accepted",()=>{
  const card=(data:Record<string,unknown>,contactId="c1")=>({contactId,data:data as TenantInviteCard["data"]});
  const pending=(delivery?:string)=>card({state:"pending",delivery,channel:"email",to:"a***@example.invalid"});
  const pick=(signing:boolean,outcome:CreateSigningState|null,cards:ReturnType<typeof card>[],emailLive=false)=>createInviteBannerData({signing,outcome,cards,emailLive});
  const link={state:"link",contactId:"c1"};
  // Online signing off: no signing link exists; the invitation is what can be passed on.
  for(const c of [card({state:"none"}),pending(),pending("link")])assert.deepEqual(pick(false,null,[c]),link);
  for(const cards of [[],[card({state:"elsewhere"})]])assert.equal(pick(false,null,cards),undefined);
  // On, no sender: every invitation that exists is handed over by link.
  for(const [outcome,delivery] of [["email","accepted"],["link","link"],["unavailable","paused"],["unavailable","queued"]] as const)
    assert.deepEqual(pick(true,outcome,[pending(delivery)]),link,outcome+delivery);
  // On, with a sender: only the accepted address is named; nothing is claimed for a paused one.
  assert.deepEqual(pick(true,"email",[pending("accepted")],true),{state:"email",email:"a***@example.invalid"});
  assert.equal(pick(true,"unavailable",[pending("paused")],true),undefined);
  // No contract file, or a failed send: 「租約已建立。」 alone (the card shows the failure).
  assert.equal(pick(true,null,[pending()]),undefined);
  assert.equal(pick(true,"unavailable",[card({state:"none"})]),undefined);
  assert.equal(pick(true,"send_failed",[pending("rejected")]),undefined);
  assert.deepEqual(pick(true,"notified",[]),{state:"notified",emailLive:false});
});

// Spec-Change: MGT-172 — strict, exact source reversals against the user's base SHA.
test("MGT-172 host OFF byte pin to cd3708b2; guidance retires only ON",()=>{
  for(const file of ["src/app/m/leases/[id]/page.tsx","src/app/m/leases/new/page.tsx","src/app/m/rooms/[roomId]/invite/[[...view]]/page.tsx","src/app/m/units/[unitId]/invite/[[...view]]/page.tsx","src/app/m/units/[unitId]/room-invites/page.tsx","src/app/m/units/room/[id]/page.tsx","src/app/m/units/whole/[id]/page.tsx","src/components/v3/m/properties/page.tsx"]){
    // Spec-Change: MGT-173 AC1–AC9 — reverse exactly the approved property-host additions before the unchanged MGT-172 byte pin.
    const actual=readFileSync(file,"utf8");
    // Spec-Change: MGT-176 — undo the exact payee additions before the MGT-173 and MGT-172 reversals.
    // Spec-Change: MGT-178 — undo the exact room-page branch before the R-2, vendor-display and MGT-172 reversals.
    let source=file==="src/components/v3/m/properties/page.tsx" ? withoutMgt173PropertyHostEdits(withoutMgt176PropertyHostEdits(withoutMgt198PropertyHostEdits(actual))) : withoutMgt178HostEdits(file,actual);
    // Spec-Change: reverse only the v3 vendor-display wiring before comparing against the original pin.
    const spaceTarget = file === "src/app/m/units/room/[id]/page.tsx" ? "roomId" : file === "src/app/m/units/whole/[id]/page.tsx" ? "unitId" : null;
    const vendorDisplayEdits = spaceTarget ? [
      [`spaceRepairs(session, { ${spaceTarget}: id }, v3)`, `spaceRepairs(session, { ${spaceTarget}: id })`],
      ['      <SpaceRepairs\n        brandV3={v3}\n', '      <SpaceRepairs\n'],
      // Spec-Change: audit R-2 (prop-audit-1214) — reverse only the property-scoped owner list.
      ...R2_ROOM_OWNER_PAGE_REVERSALS,
    ] : file === "src/components/v3/m/properties/page.tsx" ? [["propertyDetail(session,id,true)", "propertyDetail(session,id)"]] : [];
    for (const [before, after] of vendorDisplayEdits) {
      assert.equal(source.split(before).length, 2);
      source = source.replace(before, after);
    }
    assert.equal(withoutMgt172HostEdits(file,source),execFileSync("git",["show",`${MGT172_HOST_BASE}:${file}`],{encoding:"utf8"}).replace('import Link from "next/link";', 'import Link from "@/components/link";'));
  }
  for(const roomId of [undefined,"room"]){
    const props={locale:"zh-TW" as const,leaseId:null,roomId};
    assert.equal(renderToStaticMarkup(<LeaseInviteGuidance {...props}/>),renderToStaticMarkup(<LeaseInviteGuidance {...props} roomInviteOn={false}/>));
    assert.match(renderToStaticMarkup(<LeaseInviteGuidance {...props}/>),/尚未建立租約/);
    assert.doesNotMatch(renderToStaticMarkup(<LeaseInviteGuidance {...props} roomInviteOn/>),/尚未建立租約/);
  }
});

test("MGT-172 read adapter OFF omits the entire projection before property or money reads",async()=>{
  const {readMgt172RoomRows}=compile("src/server/mgt172-room-rows.ts",{
    "./room-invite":{roomInviteEnabledForOrg:async()=>false},
    "./b017-custom-role-governance":{guardEffectiveSession:()=>assert.fail("OFF authority read")},
    "./org-country":{loadOrgCountry:()=>assert.fail("OFF country read")},
    "./queries":{rentRoll:()=>assert.fail("OFF rent read")},
    "./db":{tx:()=>assert.fail("OFF property read")},
  }) as typeof import("./mgt172-room-rows");
  const data={archived:false} as Parameters<typeof readMgt172RoomRows>[1];
  assert.equal(await readMgt172RoomRows(session,data,{} as Parameters<typeof readMgt172RoomRows>[2]),undefined);
});

test("MGT-172 AC6 approved step-8 selection (not mounted until create has reviewed signing input)",async()=>{
  const {mgt172Step8Sentence}=await import("../i18n/lanes/brand-v3-mgt172");
  // Spec-Change: MGT-160-AC11 — both "the system sends" sentences need a real sender (`emailLive`).
  assert.equal(mgt172Step8Sentence("zh-TW",{joined:false,hasEmail:true,emailLive:true}),"建立後，系統會寄邀請給租客，租客點開即可加入並簽署。");
  for(const hasEmail of [true,false])assert.equal(mgt172Step8Sentence("zh-TW",{joined:true,hasEmail,emailLive:true}),"建立後，系統會通知租客簽署。");
  // Spec-Change: MGT-172-AC6 (Ron 12/19; joined tenant corrected 12/22).
  for(const [hasEmail,emailLive] of [[true,false],[false,false],[false,true]])
    assert.equal(mgt172Step8Sentence("zh-TW",{joined:false,hasEmail,emailLive}),"建立後，請在租約頁分享或複製連結，傳給租客。");
  for(const hasEmail of [true,false])assert.equal(mgt172Step8Sentence("zh-TW",{joined:true,hasEmail}),"建立後，租客登入後即可在首頁簽署。系統不會寄出 Email 或 LINE，請提醒租客。");
});

test("MGT-172 panel action uses scoped portal writer and distinguishes queued email from a link",async()=>{
  const calls:unknown[]=[];
  // Spec-Change: MGT-160-AC11 — the queued toast needs a real sender; without one the same Email gives the link sheet.
  let emailQueued=true,live=true;
  const {actionMgt172RoomInvite}=compile("src/server/mgt172-actions.ts",{
    "next/headers":{headers:async()=>new Headers({host:"localhost:43163"})},
    "next/navigation":{notFound:()=>assert.fail("unexpected 404")},
    "./session":{getSession:async()=>session},
    "./consent-gate":{requireCurrentConsent:async()=>{}},
    "./room-invite":{roomInviteEnabledForOrg:async()=>true},
    "./brand-v3":{brandV3EnabledForOrg:async()=>true},
    "./real-email-lane":{realEmailLaneEnabled:(org:string)=>{assert.equal(org,session.orgId);return live;}},
    "./b017-custom-role-governance":{guardEffectiveSession:async(s:Session)=>s},
    "./portal-invite":{issuePortalInvite:async(s:Session,input:unknown)=>{assert.equal(s,session);calls.push(input);return {activated:false,name:"Synthetic",url:"https://example.invalid/link",email:(input as {roomContact:{email:string}}).roomContact.email,emailQueued};}},
  }) as typeof import("./mgt172-actions");
  for(const email of ["","fixture@example.invalid"]){
    const f=new FormData();
    f.set("targetId","fixture-room");f.set("tenantName","Synthetic");f.set("tenantPhone","0912000001");f.set("tenantPhoneCountry","+886");f.set("tenantEmail",email);
    const outcome=await actionMgt172RoomInvite(f);
    assert.equal(outcome.state,email?"queued":"link");
    if(email) assert.deepEqual(outcome,{state:"queued",maskedEmail:"f***@example.invalid"});
    assert.deepEqual(calls.at(-1),{kind:"tenant",contactId:"",pageId:"fixture-room",targetId:"fixture-room",roomContact:{name:"Synthetic",phone:"+886912000001",email}});
  }
  emailQueued=false;
  const f=new FormData();
  f.set("targetId","fixture-room");f.set("tenantName","Synthetic");f.set("tenantPhone","0912000001");f.set("tenantEmail","fixture@example.invalid");
  assert.deepEqual(await actionMgt172RoomInvite(f),{state:"created"});
  live=false;
  for(emailQueued of [true,false]) assert.deepEqual(await actionMgt172RoomInvite(f),{state:"link",url:"https://example.invalid/link",name:"Synthetic"});
});

test("MGT-172 AC2 queued action shows masked toast in persistent room rows; failed action does not", async()=>{
  // Exercise the actual submit and parent callback, without mounting a browser.
  function find(node:React.ReactNode,predicate:(el:React.ReactElement<Record<string,unknown>>)=>boolean):React.ReactElement<Record<string,unknown>>|undefined {
    if(Array.isArray(node)) { for(const child of node){const match=find(child,predicate);if(match)return match;} return; }
    if(!React.isValidElement<Record<string,unknown>>(node))return;
    if(predicate(node))return node;
    return find(node.props.children as React.ReactNode,predicate);
  }
  const ParentPanel=()=>null;
  const Toast=()=>null;
  let toast:unknown=null;
  const {Mgt172RoomRows}=compile("src/components/v3/m/properties/room-rows.tsx",{
    react:{...React,useState:()=>[toast,(value:unknown)=>{toast=value;}]},
    "./room-invite-panel":{RoomInvitePanel:ParentPanel},
    "../../kit/toast":{ToastRegion:Toast},
  }) as typeof import("../components/v3/m/properties/room-rows");
  const props={data:{rows:[rows[0]],manage:true,money:true,month:"12"},locale:"zh-TW" as const};
  const onQueued=find(Mgt172RoomRows(props),el=>el.type===ParentPanel)!.props.onQueued as (email:string)=>void;
  let next:unknown={state:"queued",maskedEmail:"f***@example.invalid"};
  let refreshes=0;
  const {RoomInvitePanel}=compile("src/components/v3/m/properties/room-invite-panel.tsx",{
    react:{...React,useState:(initial:unknown)=>[initial,()=>{}],useRef:(initial:unknown)=>({current:initial})},
    "next/navigation":{useRouter:()=>({refresh(){refreshes++;}})},
    "../../../../server/mgt172-actions":{actionMgt172RoomInvite:async()=>next},
  },undefined,FormData) as typeof import("../components/v3/m/properties/room-invite-panel");
  const submit=()=>find(RoomInvitePanel({targetId:"fixture",place:"A",locale:"zh-TW",onQueued}),el=>el.props["data-testid"]==="mgt172-room-invite-form")!.props.onSubmit as (event:unknown)=>Promise<void>;
  await submit()({preventDefault(){},currentTarget:undefined});
  const notice=find(Mgt172RoomRows({...props,data:{...props.data,rows:[rows[1]]}}),el=>el.type===Toast)!.props.toast;
  assert.equal((notice as {text:string}).text,"邀請已寄到 f***@example.invalid");
  assert.equal(refreshes,1);
  toast=null; next={state:"error",error:"errors.required"};
  await submit()({preventDefault(){},currentTarget:undefined});
  assert.equal(toast,null); assert.equal(refreshes,1);
  next={state:"created"};
  await submit()({preventDefault(){},currentTarget:undefined});
  assert.equal(toast,null); assert.equal(refreshes,2);
});

// Spec-Change: MGT-173 — no unrelated edits may be hidden by the MGT-172 reverse proof.
function withoutMgt173PropertyHostEdits(source:string) {
  const edits = [
    ["import {can} from \"../../../../server/perms\";\n", "import { dailyOpsPanelEnabledForOrg } from \"../../../../server/b057-daily-ops-flags\";\nimport {can,noPermHref} from \"../../../../server/perms\";\n"],
    ["", "import { readPropertyOverview } from \"./overview-data\";\n"],
    ["    if(data.state===\"ready\" && detail) roomRows=await readMgt172RoomRows(session,data,detail);\n", "    if(data.state===\"ready\" && detail) roomRows=await readMgt172RoomRows(session,data,detail,true);\n"],
    ["  const settingsLinks=session.kind===\"staff\" && [\"admin\",\"manager\",\"accountant\"].includes(session.role ?? \"\") && await custodianSettingsEnabled(session)\n", "  const settingsLinks=data.state===\"ready\" && session.kind===\"staff\" && [\"admin\",\"manager\",\"accountant\"].includes(session.role ?? \"\") && await custodianSettingsEnabled(session)\n"],
    ["  return <PropertyView data={data} locale={session.locale} id={id} invites={invites} roomRows={roomRows} query={query} settingsLinks={settingsLinks} settingsTitle={cc.settingsTitle}\n", "  const overview=data.state===\"ready\" && !data.archived && roomRows\n    ? await readPropertyOverview(session,data,roomRows,settingsLinks.length>0) : undefined;\n  // Legacy tickets are readable by native accountants; the daily-ops lane\n  // instead requires tickets.update. Never offer a link to a denied lane.\n  const repairHistoryAllowed=overview && detail?.repairs.length\n    ? !noPermHref(\"/m/tickets\",session) && (can(session,\"tickets.update\") || !await dailyOpsPanelEnabledForOrg(session.orgId))\n    : undefined;\n  return <PropertyView data={data} locale={session.locale} id={id} invites={invites} roomRows={roomRows} urgencyFacts={overview?.urgencyFacts} moneyMissing={overview?.moneyMissing} repairHistoryAllowed={repairHistoryAllowed || false} query={query} settingsLinks={settingsLinks} settingsTitle={cc.settingsTitle}\n"],
  ] as const;
  return edits.reduce((text,[before,after])=>{
    assert.equal(text.split(after).length-1,1);
    return text.replace(after,before);
  },source);
}

// Spec-Change: MGT-198-AC2 — the property page's 「電費」 section: one import and one prop.
function withoutMgt198PropertyHostEdits(source:string) {
  return ["import { propertyElectricity } from \"../utilities/property-electricity\";\n",
    "    electricity={await propertyElectricity(session,id,data.state===\"ready\" && !data.archived)}\n"].reduce((text,added)=>{
    assert.equal(text.split(added).length-1,1);
    return text.replace(added,"");
  },source);
}

// Spec-Change: MGT-176 — exact property host reversals; each must occur once before the older byte pins.
function withoutMgt176PropertyHostEdits(source:string) {
  const edits = [
    // Spec-Change: PLT-77-AC3 — reverse only 「請重新選擇匯款帳戶」 on this page before the same byte pins.
    ["", "import { payeeToChoose } from \"../../../../server/mgt176-copy\";\n"],
    ["", "  const payeeAgain=payee?.status===\"ok\" && payeeToChoose(payee as unknown as M176StaffView);\n"],
    ["", " payeeAgain={payeeAgain}"],
    ["", "import {m176Call,m176Enabled,type M176StaffView} from \"../../../../server/mgt176-payee\";\n"],
    ["  const settingsLinks=data.state===\"ready\" && session.kind===\"staff\" && [\"admin\",\"manager\",\"accountant\"].includes(session.role ?? \"\") && await custodianSettingsEnabled(session)\n", "  const payeeOn=data.state===\"ready\" && session.kind===\"staff\" && [\"admin\",\"manager\",\"accountant\"].includes(session.role??\"\") && await m176Enabled(session);\n  const payee=payeeOn ? await m176Call(session,\"read\",\"property\",id):null;\n  const payeeMissing=payee?.status===\"ok\" && (payee as unknown as M176StaffView).missing;\n  const custodyOn=data.state===\"ready\" && session.kind===\"staff\" && [\"admin\",\"manager\",\"accountant\"].includes(session.role ?? \"\") && await custodianSettingsEnabled(session);\n  const settingsLinks=(custodyOn || payeeOn)\n"],
    ["readPropertyOverview(session,data,roomRows,settingsLinks.length>0)", "readPropertyOverview(session,data,roomRows,custodyOn)"],
    ["moneyMissing={overview?.moneyMissing} repairHistoryAllowed", "moneyMissing={overview?.moneyMissing} payeeMissing={payeeMissing} repairHistoryAllowed"],
  ] as const;
  return edits.reduce((text,[before,after])=>{
    assert.equal(text.split(after).length-1,1);
    return text.replace(after,before);
  },source);
}

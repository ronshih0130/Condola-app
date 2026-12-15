// R41 (CoS ruling): PropertyOverview is gated on brand_v3 alone. room_invite_v1 gates only the
// room invite inside it; with it OFF, the invite place falls back to the existing B-040 link
// (unit_line_invite ON) or 「—」 (both OFF).
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { can } from "./perms";
import type { Session } from "./types";
import { propertyRoomState, propertyTotals } from "./b3-property-rules";
import type { PropertyReady } from "./b3-property";
import { staffInvitePath, staffRoomInvitePath } from "../lib/staff-invite";
import { propertyCopy } from "../i18n/lanes/brand-v3-property";
import { PropertyView } from "../components/v3/m/properties/property";
import type { LegacyPropertyControls } from "../components/v3/m/properties/legacy-controls";
import type { Mgt172Rooms } from "../components/v3/m/properties/room-rows";

const previousReact=Object.getOwnPropertyDescriptor(globalThis,"React");
before(()=>Object.defineProperty(globalThis,"React",{value:React,configurable:true}));
after(()=>{if(previousReact)Object.defineProperty(globalThis,"React",previousReact);else Reflect.deleteProperty(globalThis,"React");});

const requireHere=createRequire(import.meta.url);
function compile(file:string,mocks:Record<string,unknown>,source=readFileSync(file,"utf8")){
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
  const exp:Record<string,unknown>={};
  new Function("require","exports",code)((name:string)=>name in mocks?mocks[name]:name.startsWith(".")?requireHere(path.resolve(path.dirname(file),name)):requireHere(name),exp);
  return exp;
}

const session:LegacyPropertyControls["session"]={userId:"user",sessionId:"session",email:"",name:"",kind:"staff",role:"manager",orgId:"org",liveOrgId:"org",environment:"live",locale:"zh-TW",calendar:"gregorian",leaseId:null};
const facts={addressReady:true,ownerReady:true,moneyReady:true,tenantReady:false,roomType:null};
const room=propertyRoomState({...facts,id:"r",unitId:"u",kind:"room",label:"A",unitLabel:"3F",leaseStatus:null});
const leased=propertyRoomState({...facts,id:"l",unitId:"u",kind:"room",label:"B",unitLabel:"3F",leaseStatus:"active"});
const whole=propertyRoomState({...facts,id:"w",unitId:"w",kind:"whole_unit",label:"",unitLabel:"5F",leaseStatus:null});
const data:PropertyReady={state:"ready",id:"p",name:"Sample",archived:false,canInvite:true,rows:[room,leased,whole],...propertyTotals([room,leased,whole])};
const detail:LegacyPropertyControls["detail"]={
  property:{id:"p",name:"Sample",address_display:"Address",currency:"TWD",rental_mode:"by_room",archiveState:"active"},
  owner:{id:"association",contact_id:"owner",name:"Owner",phone_visible:true},
  rooms:[{id:"r",unit_label:"3F",label:"A",room_type:"suite",base_rent_minor:"1000",lease_id:null,tenant:null},
    {id:"l",unit_label:"3F",label:"B",room_type:"suite",base_rent_minor:"1000",lease_id:"lease-l",tenant:"Tenant"}],
  wholes:[{id:"w",label:"5F",base_rent_minor:"2000"}],byRoomUnits:[{id:"u",label:"3F"}],meterSerial:"M123",repairs:[],
};
const actions:Pick<LegacyPropertyControls,"actionSetMeter"|"actionPhoneVisibility">={actionSetMeter:async()=>{assert.fail("no submit");},actionPhoneVisibility:async()=>{assert.fail("no submit");}};

type Flags={roomInvite:boolean;unitLine:boolean};
function reader(flags:Flags,s:Session=session,live:(s:Session)=>Session=x=>x) {
  const calls={inviteState:0,flagProbe:0,visible:0,wholes:[] as string[][],rooms:[] as string[][]};
  const {readMgt172RoomRows}=compile("src/server/mgt172-room-rows.ts",{
    "./b017-custom-role-governance":{guardEffectiveSession:async(x:Session)=>live(x),withEffectiveReadAuthority:async(_c:unknown,_s:unknown,_k:unknown,fn:()=>unknown)=>fn()},
    "./org-guard":{requireOrgScope:()=>({})},
    "./db":{tx:async(_id:unknown,fn:(c:unknown)=>unknown)=>fn({query:async()=>({rows:[{id:"r",lease_id:null},{id:"l",lease_id:"lease-l"},{id:"w",lease_id:null}]})})},
    "./property-occupancy":{propertyTargetsSql:()=>"",propertyLeaseStatusSql:()=>""},
    "./perms":{can},
    "./room-invite":{roomInviteEnabledForOrg:async()=>{calls.flagProbe++;return flags.roomInvite;},readRoomInviteState:async()=>{calls.inviteState++;return [];}},
    "./b040-staff-ui":{
      staffInviteVisible:async(s:Session)=>{calls.visible++;assert.equal(s.orgId,"org");return flags.unitLine;},
      staffInviteEntries:async(_s:Session,rows:{id:string}[])=>{calls.wholes.push(rows.map(r=>r.id));return rows.map(r=>({rowId:r.id,unitId:r.id,bound:0,expiresAt:null}));},
      staffRoomInviteEntries:async(_s:Session,rows:{id:string}[])=>{calls.rooms.push(rows.map(r=>r.id));return rows.map(r=>({rowId:r.id,unitId:"u",roomId:r.id,bound:0,expiresAt:null}));},
      staffInvitePath,staffRoomInvitePath,
    },
    "./org-country":{loadOrgCountry:async()=>({callingCode:"+886"})},
    "./queries":{rentRoll:async()=>[],leaseDetail:async()=>null},
    "./b3-money-month":{moneyMonthBills:async()=>[]},
    "./money-page":{readMoneyPage:async()=>({month:"2026-12",reports:{state:"ready"},bills:{state:"ready",rows:[]}}),moneyBillMatchesTab:()=>false},
    "./b3-tenant-one":{tenantOverviewEnabledForOrg:async()=>false},
    "./b3-lease-panel":{brandLeasePanel:async()=>({state:"ready",tenant:"Tenant",parties:[{contactId:"tc"}]})},
  }) as typeof import("./mgt172-room-rows");
  return {calls,read:()=>readMgt172RoomRows(s,data,detail as Parameters<typeof readMgt172RoomRows>[2],true)};
}
const view=(roomRows:Mgt172Rooms|undefined)=>renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p" legacy={{session,detail,...actions}} roomRows={roomRows}/>);
const tenantPlace=(html:string,id:string)=>html.match(new RegExp(`data-room-id="${id}"[\\s\\S]*?data-testid="mgt172-tenant-place">([\\s\\S]*?)</div>`))?.[1];

test("R41_RENDERS_WITHOUT_ROOM_INVITE: brand_v3 ON, room_invite OFF renders the R41 overview",async()=>{
  for(const unitLine of [false,true]){
    const {read}=reader({roomInvite:false,unitLine});
    const projection=await read();
    assert.ok(projection,`R41_RENDERS_WITHOUT_ROOM_INVITE: projection omitted with room_invite OFF (unit_line_invite ${unitLine})`);
    assert.deepEqual(projection.rows.map(r=>r.id),["r","l","w"],"R41_RENDERS_WITHOUT_ROOM_INVITE: rows");
    assert.equal(projection.manage,true,"R41_RENDERS_WITHOUT_ROOM_INVITE: manage");
    const html=view(projection);
    assert.match(html,/data-testid="mgt172-room-rows"/,"R41_RENDERS_WITHOUT_ROOM_INVITE: room rows");
    assert.match(html,/v3-property-overview-head/,"R41_RENDERS_WITHOUT_ROOM_INVITE: overview");
    assert.doesNotMatch(html,/v3-property-table/,"R41_RENDERS_WITHOUT_ROOM_INVITE: legacy table still rendered");
  }
});

test("R41_B040_FALLBACK: unit_line_invite ON shows the existing B-040 link in the invite place",async()=>{
  const {read,calls}=reader({roomInvite:false,unitLine:true});
  const projection=await read();
  assert.ok(projection,"R41_B040_FALLBACK: projection omitted with room_invite OFF");
  // The legacy table's readers and hrefs: whole units via staffInviteEntries, by_room rooms via staffRoomInviteEntries.
  assert.deepEqual({wholes:calls.wholes,rooms:calls.rooms},{wholes:[["w"]],rooms:[["r","l"]]},"R41_B040_FALLBACK: readers");
  assert.deepEqual(projection.rows.map(r=>[r.id,r.b040InviteHref,r.inviteAvailable]),
    [["r","/m/rooms/r/invite",false],["l","/m/rooms/l/invite",false],["w","/m/units/w/invite",false]],"R41_B040_FALLBACK: hrefs");
  const html=view(projection);
  const label=propertyCopy("zh-TW").invite;
  for(const [id,href] of [["r",staffRoomInvitePath("r")],["w",staffInvitePath("w")]]){
    const place=tenantPlace(html,id)??"";
    assert.match(place,new RegExp(`<a class="btn" href="${href}" data-testid="mgt172-b040-invite" aria-label="[^"]+">${label}</a>`),`R41_B040_FALLBACK: ${id} place ${place}`);
  }
  // R41_B040_LEASED_ROW: a leased row keeps its tenant entry and adds the same B-040 link after it.
  const leasedPlace=tenantPlace(html,"l")??"";
  assert.match(leasedPlace,new RegExp(`^<a data-testid="mgt172-tenant-link" href="/m/tenants/tc">租客</a> <a href="${staffRoomInvitePath("l")}" data-testid="mgt172-b040-invite" aria-label="Sample 3F B ${label}">${label}</a>$`),
    `R41_B040_LEASED_ROW: leased row place ${leasedPlace}`);
  assert.doesNotMatch(html,/mgt172-room-invite-(?:panel|open|form)|mgt172-room-send/,"R41_B040_FALLBACK: no room-invite send form");
  // The legacy table renders the same href and visible label from the same copy.
  const legacy=renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p" invites={[{rowId:"r",href:staffRoomInvitePath("r")}]}/>);
  assert.match(legacy,new RegExp(`href="${staffRoomInvitePath("r")}" aria-label="[^"]+">${label}</a>`),"R41_B040_FALLBACK: legacy parity");
});

test("R41_INVITE_DASH: room_invite and unit_line_invite both OFF show 「—」 in the invite place",async()=>{
  const {read,calls}=reader({roomInvite:false,unitLine:false});
  const projection=await read();
  assert.ok(projection,"R41_INVITE_DASH: projection omitted with both flags OFF");
  assert.equal(calls.visible,1,"R41_INVITE_DASH: B-040 permission check");
  assert.deepEqual([calls.wholes,calls.rooms],[[],[]],"R41_INVITE_DASH: no B-040 entry read");
  const html=view(projection);
  for(const id of ["r","w"])assert.equal(tenantPlace(html,id),"<span>—</span>",`R41_INVITE_DASH: ${id}`);
  assert.doesNotMatch(html,/mgt172-b040-invite|mgt172-room-invite-(?:panel|open|form)/,"R41_INVITE_DASH: no invite entry");
});

test("R41_NO_INVITE_READ_WHEN_OFF: no room-invite state read with room_invite OFF; ON is unchanged",async()=>{
  const off=reader({roomInvite:false,unitLine:true});
  assert.ok(await off.read(),"R41_NO_INVITE_READ_WHEN_OFF: projection omitted with room_invite OFF");
  assert.equal(off.calls.inviteState,0,"R41_NO_INVITE_READ_WHEN_OFF: readRoomInviteState called");
  const on=reader({roomInvite:true,unitLine:true});
  const projection=await on.read();
  assert.ok(projection);
  assert.equal(on.calls.inviteState,2,"room_invite ON reads each vacant row");
  assert.equal(on.calls.visible,0,"room_invite ON never reaches the B-040 fallback");
  assert.deepEqual(projection.rows.map(r=>[r.id,r.inviteAvailable,"b040InviteHref" in r]),[["r",true,false],["l",false,false],["w",true,false]]);
  // R41_ROOM_INVITE_ON_UNCHANGED: with room_invite ON the rows render byte-identical to base.
  const file="src/components/v3/m/properties/room-rows.tsx";
  const panel={"./room-invite-panel":{RoomInvitePanel:()=> <button data-testid="mgt172-room-invite-open">panel</button>}};
  const head=compile(file,panel) as typeof import("../components/v3/m/properties/room-rows");
  const base=compile(file,panel,execFileSync("git",["show",`e86e9f88:${file}`],{encoding:"utf8"})) as typeof head;
  const extra:Mgt172Rooms["rows"]=[
    {id:"p1",label:"P",place:"Sample P",leaseId:null,leaseStatus:null,invite:{state:"pending",name:"Pending",contactId:"cp",inviteId:"i",invitedAt:"2026-12-01T00:00:00Z",maskedEmail:"a***@example.invalid"}},
    {id:"j1",label:"J",place:"Sample J",leaseId:null,leaseStatus:null,invite:{state:"joined",name:"Joined",contactId:"cj"},tenantHref:"/m/tenants/cj"},
  ];
  for(const roomRows of [projection,{...projection,rows:[...projection.rows,...extra]},{...projection,manage:false,money:false}])
    assert.equal(renderToStaticMarkup(<head.Mgt172RoomRows data={roomRows} locale="zh-TW"/>),renderToStaticMarkup(<base.Mgt172RoomRows data={roomRows} locale="zh-TW"/>),"R41_ROOM_INVITE_ON_UNCHANGED");
  // Archived properties still omit the projection before any flag or authority read.
  const {readMgt172RoomRows}=compile("src/server/mgt172-room-rows.ts",{
    "./b017-custom-role-governance":{guardEffectiveSession:()=>assert.fail("archived authority read")},
    "./room-invite":{roomInviteEnabledForOrg:()=>assert.fail("archived flag read")},
  }) as typeof import("./mgt172-room-rows");
  assert.equal(await readMgt172RoomRows(session,{...data,archived:true},detail as Parameters<typeof readMgt172RoomRows>[2]),undefined);
});

test("R41_INVITE_ACTION_STILL_GATED: the room-invite action returns 404 with room_invite OFF",async()=>{
  for(const roomInvite of [false,true]){
    let notFound=0, issued=0;
    const {actionMgt172RoomInvite}=compile("src/server/mgt172-actions.ts",{
      "next/headers":{headers:async()=>new Headers({host:"localhost:43163"})},
      "next/navigation":{notFound:()=>{notFound++;throw new Error("NEXT_NOT_FOUND");}},
      "./session":{getSession:async()=>session},
      "./consent-gate":{requireCurrentConsent:async()=>{}},
      "./room-invite":{roomInviteEnabledForOrg:async()=>roomInvite},
      "./brand-v3":{brandV3EnabledForOrg:async()=>true},
      "./b017-custom-role-governance":{guardEffectiveSession:async(s:Session)=>s},
      "./portal-invite":{issuePortalInvite:async()=>{issued++;return {activated:true};}},
    }) as typeof import("./mgt172-actions");
    const f=new FormData();
    f.set("targetId","r");f.set("tenantName","Synthetic");f.set("tenantPhone","0912000001");f.set("tenantEmail","fixture@example.invalid");
    if(roomInvite) assert.deepEqual(await actionMgt172RoomInvite(f),{state:"joined"});
    else await assert.rejects(actionMgt172RoomInvite(f),/NEXT_NOT_FOUND/,"R41_INVITE_ACTION_STILL_GATED: action admitted with room_invite OFF");
    assert.deepEqual([notFound,issued],roomInvite?[0,1]:[1,0],"R41_INVITE_ACTION_STILL_GATED: writer reached with room_invite OFF");
  }
  // The writer re-checks the flag before any contact, target or write transaction.
  assert.match(readFileSync("src/server/portal-invite.ts","utf8"),/if \(roomTarget\) \{[\s\S]*?roomInviteFlagSql\("\$1::uuid"\)[\s\S]*?if \(!enabled\) throw new FlowError\("errors\.required"\);/,"R41_INVITE_ACTION_STILL_GATED: writer re-check");
});

test("R41_NONMANAGER_NO_B040: accountant and maintenance see no B-040 link or tenant names; rent only for accountant",async()=>{
  for(const role of ["accountant","maintenance"] as const){
    const {read,calls}=reader({roomInvite:false,unitLine:true},{...session,role});
    const projection=await read();
    assert.ok(projection,`R41_NONMANAGER_NO_B040: ${role} projection omitted with room_invite OFF`);
    assert.equal(projection.manage,false,`R41_NONMANAGER_NO_B040: ${role} manage`);
    assert.deepEqual([calls.flagProbe,calls.visible,calls.inviteState,calls.wholes,calls.rooms],[0,0,0,[],[]],`R41_NONMANAGER_NO_B040: ${role} reads`);
    assert.ok(projection.rows.every(r=>!("b040InviteHref" in r) && !r.personName && !r.invite && !r.tenantHref),`R41_NONMANAGER_NO_B040: ${role} row fields`);
    const html=renderToStaticMarkup(<PropertyView data={{...data,canInvite:false}} locale="zh-TW" id="p" roomRows={projection}/>);
    assert.match(html,/data-testid="mgt172-room-rows"/,`R41_NONMANAGER_NO_B040: ${role} rows`);
    assert.doesNotMatch(html,/mgt172-b040-invite|mgt172-tenant-place|mgt172-room-invite-|\/invite"/,`R41_NONMANAGER_NO_B040: ${role} invite entry`);
    assert.doesNotMatch(html,/Tenant/,`R41_NONMANAGER_NO_B040: ${role} tenant name`);
    assert.equal(html.includes('data-testid="mgt172-room-rent"'),role==="accountant",`R41_NONMANAGER_NO_B040: ${role} rent`);
  }
});

test("R41_LIVE_ROLE_NO_B040: manage comes from the guarded live role, not the stored session role",async()=>{
  for(const role of ["maintenance","accountant"] as const){
    const {read,calls}=reader({roomInvite:false,unitLine:true},{...session,role:"manager"},x=>({...x,role}));
    const projection=await read();
    assert.ok(projection,`R41_LIVE_ROLE_NO_B040: ${role} projection omitted`);
    assert.equal(projection.manage,false,`R41_LIVE_ROLE_NO_B040: stored manager, live ${role} still manages`);
    assert.deepEqual([calls.visible,calls.wholes,calls.rooms,calls.inviteState],[0,[],[],0],`R41_LIVE_ROLE_NO_B040: ${role} B-040 reads`);
    assert.ok(projection.rows.every(r=>!("b040InviteHref" in r) && !r.personName && !r.tenantHref),`R41_LIVE_ROLE_NO_B040: ${role} row fields`);
    const html=renderToStaticMarkup(<PropertyView data={{...data,canInvite:false}} locale="zh-TW" id="p" roomRows={projection}/>);
    assert.doesNotMatch(html,/mgt172-b040-invite|mgt172-tenant-place|\/invite"/,`R41_LIVE_ROLE_NO_B040: ${role} invite entry`);
    assert.doesNotMatch(html,/Tenant/,`R41_LIVE_ROLE_NO_B040: ${role} tenant name`);
    assert.equal(html.includes('data-testid="mgt172-room-rent"'),role==="accountant",`R41_LIVE_ROLE_NO_B040: ${role} rent`);
  }
});

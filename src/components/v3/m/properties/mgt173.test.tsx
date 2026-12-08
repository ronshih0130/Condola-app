import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyView } from "./property";
import { propertyRoomState, propertyTotals, type PropertyRoomFacts } from "../../../../server/b3-property-rules";
import { propertySummary, propertyUrgency, missingPropertyItems, type RoomUrgency, type RentWord } from "./overview-rules";
import { mgt173Copy } from "../../../../i18n/lanes/brand-v3-mgt173";
import type { LegacyPropertyControls } from "./legacy-controls";
import type { Mgt172Rooms } from "./room-rows";
import { Mgt172RoomRows } from "./room-rows";
import { readPropertyOverview } from "./overview-data";
import type { RenewalResult } from "../../../../server/b071-renewal";

const row = (id:string, overrides:Partial<PropertyRoomFacts>={}) => propertyRoomState({
  id, unitId:"u", kind:"room", label:id, unitLabel:"3F", roomType:"suite",
  addressReady:true, ownerReady:true, moneyReady:true, tenantReady:true, leaseStatus:"active", ...overrides,
});
const rows=[row("A"),row("B"),row("C"),row("D"),row("E"),row("F",{leaseStatus:"pending_signature"}),row("G",{leaseStatus:null})];
const projection=(statuses:(RentWord|null)[], source=rows):Mgt172Rooms=>({
  manage:false,money:true,month:"12",rows:source.map((r,i)=>({
    id:r.id,label:r.label,place:r.label,leaseId:r.leaseStatus?`lease-${r.id}`:null,leaseStatus:r.leaseStatus,
    rent:{amount:"1200000",currency:"TWD",status:statuses[i]??null,dueDate:"2026-12-10"},
  })),
});
const session:LegacyPropertyControls["session"]={userId:"user",sessionId:"session",email:"",name:"",kind:"staff",role:"admin",orgId:"org",liveOrgId:"org",environment:"live",locale:"zh-TW",calendar:"gregorian",leaseId:null};
const detail:LegacyPropertyControls["detail"]={
  property:{id:"p",name:"信義路公寓",address_display:"台北市信義路 1 號",currency:"TWD",rental_mode:"by_room",archiveState:"active"},
  owner:{id:"association",contact_id:"owner",name:"陳美華",phone_visible:true},rooms:[],wholes:[],byRoomUnits:[{id:"u",label:"3F"}],meterSerial:"M001",repairs:[],
};
const actions={actionSetMeter:async()=>{},actionPhoneVisibility:async()=>{}} as Pick<LegacyPropertyControls,"actionSetMeter"|"actionPhoneVisibility">;
const render=(source:typeof rows, roomRows:Mgt172Rooms, more:Partial<React.ComponentProps<typeof PropertyView>>={}, legacy:Partial<LegacyPropertyControls>={})=>
  renderToStaticMarkup(<PropertyView locale="zh-TW" id="p" data={{state:"ready",id:"p",name:detail.property.name,archived:false,canInvite:true,rows:source,...propertyTotals(source)}} roomRows={roomRows}
    legacy={{session,detail,...actions,archiveEntry:<button>封存</button>,...legacy}} settingsLinks={[{href:"/m/properties/p/financial",label:"金流設定"}]} auditHistory={<div data-testid="audit-history"/>} {...more}/>);
test("MGT-173 AC1: exact row status counts, order, omission, pending signature not let; whole unit is one target",()=>{
  for(const [source,proj,expected] of [
    [rows,projection(["overdue","reported","due_today","future","paid"]),{occupied:5,total:7,counts:["paid","future","due_today","reported","overdue"].map(status=>({status,count:1}))}],
    [rows,projection(["paid","paid",null,null,null]),{occupied:5,total:7,counts:[{status:"paid",count:2}]}],
    [rows,{...projection(["paid"]),money:false},{occupied:5,total:7,counts:[]}],
    [rows,undefined,{occupied:5,total:7,counts:[]}],
    [[row("3F",{kind:"whole_unit"}),row("5F",{kind:"whole_unit",leaseStatus:null})],undefined,{occupied:1,total:2,counts:[]}],
  ] as const) assert.deepEqual(propertySummary([...source],proj),expected);
});
test("MGT-173 AC1: priority, dates then row order, tone and target presence",()=>{
  const candidates:RoomUrgency[]=[
    {kind:"renewal",roomId:"A",date:"2026-12-08",href:"/m/leases/A/renewal"},
    {kind:"joined",roomId:"B",date:"2026-12-08",href:"/m/tenants/B"},
    {kind:"inviteFailed",roomId:"C",date:"2026-12-08"},
    {kind:"reported",roomId:"D",date:"2026-12-10",href:"/m/leases/D"},
    {kind:"overdue",roomId:"E",date:"2026-12-12",href:"/m/leases/E"},
  ];
  for(let n=candidates.length;n>0;n--) {
    const result=propertyUrgency(rows,undefined,candidates.slice(0,n),1);
    const winner=candidates[n-1];
    assert.deepEqual(result,{...winner,label:winner.roomId,tone:["inviteFailed","overdue"].includes(winner.kind)?"danger":"warn"});
  }
  const overdue:RoomUrgency[]=[{kind:"overdue",roomId:"C",date:"2026-12-01"},{kind:"overdue",roomId:"B",date:"2026-12-01"},{kind:"overdue",roomId:"A",date:"2026-12-02"}];
  assert.equal(propertyUrgency(rows,undefined,overdue,0)?.kind,"overdue");
  assert.deepEqual(propertyUrgency(rows,undefined,overdue,0),{...overdue[1],label:"B",tone:"danger"});
  assert.deepEqual(propertyUrgency(rows,undefined,[],3),{kind:"missing",count:3,href:"#property-missing",tone:"warn"});
  assert.equal(propertyUrgency(rows,undefined,[],0),undefined);
  const p=projection(["reported","overdue","overdue"]);
  p.rows[2].rent!.dueDate="2026-12-01";
  assert.deepEqual(propertyUrgency(rows,p,[],0),{kind:"overdue",roomId:"C",date:"2026-12-01",href:"/m/leases/lease-C",label:"C",tone:"danger"});
  // Spec-Change: MGT-174-AC1 / R42-TEN: joined room now has an actual tenant destination.
  const joined={...projection([], [row("G",{leaseStatus:null})]),manage:true};
  joined.rows[0].invite={state:"joined",name:"Tenant",contactId:"t",joinedAt:"2026-12-01"};
  assert.deepEqual(propertyUrgency(rows,joined,[],0),{kind:"joined",roomId:"G",date:"2026-12-01",href:"/m/tenants/t",label:"G",tone:"warn"});
  assert.match(render(rows,joined),/data-tone="warn"><a href="\/m\/tenants\/t">G<\/a> 的租客已加入，尚未建立租約。/);
});
test("MGT-173 AC3: unique undone property items and fill destinations",()=>{
  const incomplete=row("A",{roomType:null,addressReady:false,propertyAddressReady:true,ownerReady:false});
  assert.deepEqual(missingPropertyItems([incomplete,{...incomplete,id:"B"}],"p",true,false,true),[
    {key:"roomType",href:"/m/units/room/A"},{key:"address",href:"/m/units/room/A"},{key:"owner",href:"/m/properties/p/edit"},{key:"money",href:"/m/properties/p/financial"},
  ]);
  assert.deepEqual(missingPropertyItems(rows,"p",false,false,true),[]);
});
test("R41-PROP: summary, warning, incomplete money, data and settings; unchanged room rows",()=>{
  const p=projection(["paid","overdue","reported","paid","future"]);
  const html=render(rows,p,{moneyMissing:true});
  assert.match(html,/出租 5／7 間。12 月租金：<span[^>]*>已繳 2 間<\/span>，<span[^>]*>未到期 1 間<\/span>，<span[^>]*>已回報・待確認 1 間<\/span>，<span[^>]*>逾期未繳 1 間<\/span>。/);
  assert.match(html,/data-tone="danger"><a href="\/m\/leases\/lease-B">B<\/a> 的 12 月租金逾期未繳。/);
  assert.match(html,/id="property-missing"><h2>待補資料 <span[^>]*>1<\/span>/);
  assert.match(html,/物件資料[\s\S]*修改[\s\S]*屋主[\s\S]*陳美華[\s\S]*地址[\s\S]*出租方式[\s\S]*分房出租[\s\S]*物件設定/);
  const roomMarkup=renderToStaticMarkup(<Mgt172RoomRows data={p} locale="zh-TW"/>);
  assert.ok(html.includes(roomMarkup));
  assert.doesNotMatch(html,/一次邀請全部房間|\+ 新增租約|\/m\/leases\/new"/);
  assert.match(html,/name="serial"|data-testid="meter-serial"/);
  assert.match(html,/name="canView"/);
  assert.match(html,/class="v3-property-more"><summary class="btn">更多/);
  assert.match(html,/class="v3-property-history"><summary>看紀錄<\/summary>/);
});
test("R41-PROP-ALLOK: two unit groups, line one only, two cards",()=>{
  const source=[row("A"),row("B",{unitId:"u2",unitLabel:"5F"})];
  const html=render(source,projection(["paid","future"],source));
  assert.match(html,/v3-property-group">3F<\/p>[\s\S]*v3-property-group">5F<\/p>/);
  assert.match(html,/出租 2／2 間。12 月租金：/);
  assert.doesNotMatch(html,/v3-property-urgent|id="property-missing"/);
  assert.match(html,/data-three="false"/);
});
test("R41-PROP-NEW: zero occupied, no rent text in lead, missing link; no unsupported settings",()=>{
  const source=[row("A",{leaseStatus:null,roomType:null,ownerReady:false}),row("B",{leaseStatus:null,ownerReady:false})];
  const html=render(source,projection([],source),{moneyMissing:true},{detail:{...detail,owner:null}});
  assert.match(html,/v3-property-summary">出租 0／2 間。<\/p>/);
  assert.match(html,/data-tone="warn"><a href="#property-missing">還有 3 件待補資料。<\/a>/);
  assert.match(html,/補房型[\s\S]*補屋主[\s\S]*金流設定/);
  assert.doesNotMatch(html,/固定月費|進階設定/);
});
test("R41-PROP-MORE: accountants cannot archive/edit; repairs only when present; failure without destination plain",()=>{
  const p=projection([]);
  const html=render(rows,p,{}, {session:{...session,role:"accountant"}});
  assert.doesNotMatch(html,/<button>封存|data-testid="edit-property"|name="canView"|data-testid="meter-serial"/);
  const manager=render(rows,p,{urgencyFacts:[{kind:"inviteFailed",roomId:"A",date:"2026-12-01"}]});
  assert.match(manager,/data-tone="danger">A 的邀請寄送失敗。<\/p>/);
  assert.doesNotMatch(manager,/修繕紀錄/);
  assert.match(manager,/<button>封存<\/button>/);
});
test("MGT-173 copy card exact seven keys; v2 route byte-identical",()=>{
  assert.deepEqual(mgt173Copy("zh-TW"),{
    rentSummary:"{月} 月租金：{狀態} {k} 間，…",
    overdue:"{房間} 的 {月} 月租金逾期未繳。",
    reported:"{房間} 的租客已回報 {月} 月租金，待你確認。",
    inviteFailed:"{房間} 的邀請寄送失敗。",
    joined:"{房間} 的租客已加入，尚未建立租約。",
    renewal:"{房間} 的租約 {date} 到期。",
    missing:"還有 {k} 件待補資料。",
  });
  assert.equal(createHash("sha256").update(readFileSync("src/app/m/properties/[id]/page.tsx")).digest("hex"),"115352a1c551a10615ac895126ddc3ff3a96ea41c216363061760621f96b43a1");
});

test("MGT-173 AC2: every MGT-172 manage/money state renders byte-identical rows when a single unit",()=>{
  for(const manage of [true,false]) for(const money of [true,false]) {
    const p={...projection(["paid","future","due_today","reported","overdue"]),manage,money};
    p.rows[6].invite={state:"pending",inviteId:"i",contactId:"t",name:"Tenant",invitedAt:"2026-12-01",maskedEmail:"t***@example.invalid"};
    assert.ok(render(rows,p).includes(renderToStaticMarkup(<Mgt172RoomRows data={p} locale="zh-TW"/>)));
  }
});
test("MGT-173 AC7: repair-history entry is conditional and goes to the existing property-filtered list",()=>{
  const repair={id:"ticket",number:"12",title:"Repair",status:"completed",place:"A",vendor_name:null,scheduled_on:null,completed_on:null,final_cost:null,currency:null};
  const html=render(rows,projection([]),{}, {detail:{...detail,repairs:[repair]}});
  assert.match(html,/href="\/m\/tickets\?property=p">修繕紀錄<\/a>/);
  const noRepair=render(rows,projection([]));
  assert.doesNotMatch(noRepair,/修繕紀錄/);
});

test("MGT-173 AC1: renewal within 60 days, recorded intent exclusion, failed invite link verified against actual card",async()=>{
  const source=[
    row("A",{leaseId:"lease-A",endDate:"2027-02-06",renewalStatus:"none"}),
    row("B",{leaseId:"lease-B",endDate:"2027-02-07",renewalStatus:"none"}),
    row("C",{leaseId:"lease-C",endDate:"2026-12-20",renewalStatus:"none"}),
    row("D",{leaseId:"lease-D",endDate:"2026-12-07",renewalStatus:"none"}),
  ];
  const ready={state:"ready" as const,id:"p",name:"P",archived:false,canInvite:true,rows:source,...propertyTotals(source)};
  const p={...projection([],source),manage:true};
  const reads:string[]=[];
  const deps:NonNullable<Parameters<typeof readPropertyOverview>[4]>={
    readCustodian:async()=>({status:"ok",resolved:null}),
    renewalLane:async()=>"v3",
    readRenewal:async(_s,input)=>{
      const id=input().leaseId;reads.push(id);
      return {status:"ready",mutable:true,intentRevision:id==="lease-C"?1:0,noticeRevision:0,owners:[{revision:0,choice:"undecided"}]} as unknown as RenewalResult; // Only the renewal gate fields consumed by this adapter.
    },
    renewalComparisonView:async()=>assert.fail("legacy comparison must not run"),
    readInviteFailureTurns:async(_s,id)=>{
      assert.equal(id,"p");
      return {state:"ready",rows:[{invitationId:"invite",leaseId:"lease-C",name:"T",failedAt:"2026-12-08T10:00:00Z",kind:"invite_send_failed"}]};
    },
    leaseInviteCardsV3:async()=>[],
  };
  const now=new Date("2026-12-08T08:00:00Z");
  const result=await readPropertyOverview(session,ready,p,true,deps,now);
  assert.deepEqual(reads,["lease-A","lease-C"]);
  assert.equal(result.moneyMissing,true);
  assert.deepEqual(result.urgencyFacts,[
    {kind:"renewal",roomId:"A",date:"2027-02-06",href:"/m/leases/lease-A/renewal"},
    {kind:"inviteFailed",roomId:"C",date:"2026-12-08T10:00:00Z",href:undefined},
  ]);
  const withCard=await readPropertyOverview(session,ready,p,false,{...deps,
    readCustodian:async()=>assert.fail("OFF financial read"),
    leaseInviteCardsV3:async()=>[{contactId:"tenant",name:"T",role:"primary",data:{state:"pending",inviteId:"invite",sentAt:"2026-12-08",to:"",channel:"email",resend:null,delivery:"rejected"}}],
  },now);
  assert.equal(withCard.urgencyFacts[1].href,"/m/leases/lease-C#tenant-invite");
  const off=await readPropertyOverview(session,ready,undefined,false,{...deps,
    readCustodian:async()=>assert.fail("OFF financial read"),renewalLane:async()=>"off",
    readRenewal:async()=>assert.fail("OFF renewal read"),readInviteFailureTurns:async()=>assert.fail("OFF invite read"),
  },now);
  assert.deepEqual(off.urgencyFacts,[{kind:"renewal",roomId:"A",date:"2027-02-06",href:undefined},{kind:"renewal",roomId:"C",date:"2026-12-20",href:undefined}]);
});

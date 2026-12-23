import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyView } from "./property";
import { propertyRoomState, propertyTotals, type PropertyRoomFacts } from "../../../../server/b3-property-rules";
import { propertySummary, propertyUrgency, missingPropertyItems, type RoomUrgency, type RentWord } from "./overview-rules";
import { mgt173Copy } from "../../../../i18n/lanes/brand-v3-mgt173";
import type { LegacyPropertyControls } from "./legacy-controls";
import type { Mgt172Rooms } from "./room-rows";
import { Mgt172RoomRows } from "./room-rows";
import { mgt178RoomHrefs } from "./room-page-rules";
import { readPropertyOverview } from "./overview-data";
import { can, noPermHref } from "../../../../server/perms";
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
  renderToStaticMarkup(<PropertyView locale="zh-TW" id="p" data={{state:"ready",id:"p",name:detail.property.name,archived:false,canInvite:true,rows:source,...propertyTotals(source),
    // Audit P-4: the reader now carries the CURRENT owner; these fixtures treat the legacy owner as current.
    ownerContactId:(legacy.detail??detail).owner?.contact_id,ownerName:(legacy.detail??detail).owner?.name}} roomRows={roomRows}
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
  const joined=projection([], [row("G",{leaseStatus:null})]);
  joined.rows[0].invite={state:"joined",name:"Tenant",contactId:"t",joinedAt:"2026-12-01"};
  assert.deepEqual(propertyUrgency(rows,joined,[],0),{kind:"joined",roomId:"G",date:"2026-12-01",href:undefined,label:"G",tone:"warn"});
  // The existing explicit-destination case remains valid with manage:false.
  assert.ok(existsSync("src/app/m/tenants/[id]/page.tsx"));
  const linked={...joined,rows:joined.rows.map(r=>({...r,tenantHref:"/m/tenants/t"}))};
  assert.deepEqual(propertyUrgency(rows,linked,[],0),{kind:"joined",roomId:"G",date:"2026-12-01",href:"/m/tenants/t",label:"G",tone:"warn"});
});
test("MGT-174 AC1: manager joined-room destination",()=>{
  // Spec-Change: MGT-174-AC1 / R42-TEN: render a separate manager fixture.
  const joinedManager={...projection([], [row("G",{leaseStatus:null})]),manage:true};
  joinedManager.rows[0].invite={state:"joined",name:"Tenant",contactId:"t",joinedAt:"2026-12-01"};
  assert.match(render(rows,joinedManager),/data-tone="warn"><a href="\/m\/tenants\/t">G<\/a> 的租客已加入，尚未建立租約。/);
});
test("MGT-173 AC3: unique undone property items and fill destinations",()=>{
  const incomplete=row("A",{roomType:null,addressReady:false,propertyAddressReady:true,ownerReady:false});
  assert.deepEqual(missingPropertyItems([incomplete,{...incomplete,id:"B"}],"p",true,false,true),[
    // Spec-Change: MGT-178-AC8 — 「補房型」 now opens the room page with the 房間資料 dialog open on 房型.
    {key:"roomType",href:"/m/units/room/A?edit=roomType"},{key:"address",href:"/m/units/room/A"},{key:"owner",href:"/m/properties/p/edit"},{key:"money",href:"/m/properties/p/financial"},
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
  // Spec-Change: MGT-178-AC8 — the property row's room name now links to the room page; the row is otherwise unchanged.
  const roomMarkup=renderToStaticMarkup(<Mgt172RoomRows data={p} locale="zh-TW" roomHref={mgt178RoomHrefs(rows)}/>);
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
  // Spec-Change: Brand 4.0 — three marked lines switch to the 4.0 page; without them the file is still the pinned one.
  const route=readFileSync("src/app/m/properties/[id]/page.tsx","utf8").split("\n"), v4=route.filter(line=>line.includes("V4"));
  assert.equal(v4.length,3);
  assert.equal(createHash("sha256").update(route.filter(line=>!line.includes("V4")).join("\n")).digest("hex"),"7512a3c7bd963c354d2c27da27b29a1a72742a25c80ed8a5a2355d30368486d9");
});

test("MGT-173 AC2: every MGT-172 manage/money state renders byte-identical rows when a single unit",()=>{
  for(const manage of [true,false]) for(const money of [true,false]) {
    const p={...projection(["paid","future","due_today","reported","overdue"]),manage,money};
    p.rows[6].invite={state:"pending",inviteId:"i",contactId:"t",name:"Tenant",invitedAt:"2026-12-01",maskedEmail:"t***@example.invalid"};
    // Spec-Change: MGT-178-AC8 — the same rows, with the room name linking to the room page.
    assert.ok(render(rows,p).includes(renderToStaticMarkup(<Mgt172RoomRows data={p} locale="zh-TW" roomHref={mgt178RoomHrefs(rows)}/>)));
  }
});
test("MGT-173 AC7: repair-history entry is conditional and goes to the existing property-filtered list",()=>{
  const repair={id:"ticket",number:"12",title:"Repair",status:"completed",place:"A",vendor_name:null,scheduled_on:null,completed_on:null,final_cost:null,currency:null};
  const html=render(rows,projection([]),{}, {detail:{...detail,repairs:[repair]}});
  assert.match(html,/href="\/m\/tickets\?property=p">修繕紀錄<\/a>/);
  const noRepair=render(rows,projection([]));
  assert.doesNotMatch(noRepair,/修繕紀錄/);
});

test("MGT-173 AC1: line-2 text, tone and existing targets",()=>{
  assert.match(render(rows,projection(["reported"])),/data-tone="warn"><a href="\/m\/leases\/lease-A">A<\/a> 的租客已回報 12 月租金，待你確認。<\/p>/);
  assert.match(render(rows,projection([]),{urgencyFacts:[{kind:"inviteFailed",roomId:"A",href:"/m/leases/lease-A#tenant-invite"}]}),/data-tone="danger"><a href="\/m\/leases\/lease-A#tenant-invite">A<\/a> 的邀請寄送失敗。<\/p>/);
  const joined=projection([]);
  joined.rows[6].invite={state:"joined",contactId:"t",name:"Tenant",joinedAt:"2026-12-08"};
  joined.rows[6].tenantHref="/m/tenants/t";
  assert.match(render(rows,joined),/data-tone="warn"><a href="\/m\/tenants\/t">G<\/a> 的租客已加入，尚未建立租約。<\/p>/);
  assert.match(render(rows,projection([]),{urgencyFacts:[{kind:"renewal",roomId:"A",date:"2027-01-02",href:"/m/leases/lease-A/renewal"}]}),/data-tone="warn"><a href="\/m\/leases\/lease-A\/renewal">A<\/a> 的租約 2027-01-02 到期。<\/p>/);
});
test("MGT-173 AC1/3/4/5: whole-unit rent counts, address target, owner and settings layout",()=>{
  const source=[row("3F",{kind:"whole_unit",addressReady:false,propertyAddressReady:false}),row("5F",{kind:"whole_unit"})];
  const html=render(source,projection(["paid","overdue"],source),{}, {detail:{...detail,property:{...detail.property,rental_mode:"whole_unit"}}});
  assert.match(html,/出租 2／2 間。12 月租金：<span[^>]*>已繳 1 間<\/span>，<span[^>]*>逾期未繳 1 間<\/span>。/);
  assert.match(html,/整層出租/);
  assert.match(html,/data-three="true"/);
  const missing=html.match(/id="property-missing"[\s\S]*?<\/section>/)![0];
  assert.match(missing,/href="\/m\/properties\/p\/edit">補地址／樓層<\/a>/);
  assert.doesNotMatch(missing,/已完成|待確認/);
  assert.match(html,/href="\/m\/owners\/owner">陳美華<\/a>/);
  assert.match(html,/data-testid="edit-property" href="\/m\/properties\/p\/edit"|href="\/m\/properties\/p\/edit" data-testid="edit-property"/);
  const absent=render(source,projection([],source),{settingsLinks:[]},{detail:{...detail,owner:null}});
  assert.match(absent,/屋主<\/dt><dd>—<\/dd>/);
  assert.match(absent,/data-three="false" data-one="false"/);
  assert.doesNotMatch(absent,/data-testid="property-settings"|物件設定/);
  assert.match(render(rows,projection([]),{settingsLinks:[]}),/data-three="false" data-one="true"/);
});
test("MGT-173 AC7 accountant repair link follows legacy read permission, never edit or audit",()=>{
  const accountant={...session,role:"accountant" as const};
  assert.equal(can(accountant,"tickets.update"),false);
  assert.equal(noPermHref("/m/tickets",accountant),null);
  const repair={id:"ticket",number:"12",title:"Repair",status:"completed",place:"A",vendor_name:null,scheduled_on:null,completed_on:null,final_cost:null,currency:null};
  for(const repairs of [[],[repair]]) {
    const html=render(rows,projection([]),{}, {session:accountant,detail:{...detail,repairs}});
    assert.equal(html.includes("v3-property-more"),repairs.length>0);
    assert.equal(html.includes('href="/m/tickets?property=p"'),repairs.length>0);
    assert.doesNotMatch(html,/封存|看紀錄|data-testid="edit-property"/);
  }
  assert.doesNotMatch(render(rows,projection([]),{repairHistoryAllowed:false},{session:accountant,detail:{...detail,repairs:[repair]}}),/v3-property-more/);
});
test("MGT-173 AC2: two units retain byte-identical MGT-172 rows apart from group headings",()=>{
  const source=[row("A"),row("B",{unitId:"u2",unitLabel:"5F"})];
  for(const manage of [true,false]) for(const money of [true,false]){
    const p={...projection(["paid","overdue"],source),manage,money};
    const html=render(source,p);
    // Spec-Change: MGT-178-AC8 — the same rows, with the room name linking to the room page.
    assert.ok(html.replace(/<p class="v3-property-group">[^<]*<\/p>/g,"").includes(renderToStaticMarkup(<Mgt172RoomRows data={p} locale="zh-TW" roomHref={mgt178RoomHrefs(source)}/>)));
  }
});
const now=new Date("2026-12-07T18:00:00Z");
const renewRows=[
  row("A",{leaseId:"lease-A",endDate:"2027-02-06",renewalStatus:"none"}),
  row("B",{leaseId:"lease-B",endDate:"2027-02-07",renewalStatus:"none"}),
  row("C",{leaseId:"lease-C",endDate:"2026-12-20",renewalStatus:"none"}),
  row("D",{leaseId:"lease-D",endDate:"2026-12-07",renewalStatus:"none"}),
];
const ready=(source=renewRows)=>({state:"ready" as const,id:"p",name:"P",archived:false,canInvite:true,rows:source,...propertyTotals(source)});
const readyRenewal={status:"ready",mutable:true,intentRevision:0,noticeRevision:0,owners:[{revision:0,choice:"undecided"}]} as unknown as RenewalResult;
type Deps=NonNullable<Parameters<typeof readPropertyOverview>[4]>;
const defaultDeps:Deps={
  readCustodian:async()=>({status:"ok",resolved:null}),renewalLane:async()=>"v3",
  readRenewal:async()=>readyRenewal,readInviteFailureTurns:async()=>({state:"ready",rows:[]}),leaseInviteCardsV3:async()=>[],
};
const failure={invitationId:"invite",leaseId:"lease-C",name:"T",failedAt:"2026-12-08T10:00:00Z",kind:"invite_send_failed" as const};
const rejected={contactId:"tenant",name:"T",role:"primary" as const,data:{state:"pending" as const,inviteId:"invite",sentAt:"2026-12-08",to:"",channel:"email" as const,resend:null,delivery:"rejected" as const}};
test("MGT-173 AC1: priority avoids lower reads, only winning failure card read, card identity and delivery verified",async()=>{
  const p={...projection([],renewRows),manage:true};
  let cardReads=0;
  const deps:Deps={...defaultDeps,renewalLane:async()=>assert.fail("lower renewal read"),
    readInviteFailureTurns:async(_s,id)=>{assert.equal(id,"p");return {state:"ready",rows:[failure,{...failure,invitationId:"later",failedAt:"2026-12-09"}]};},
    leaseInviteCardsV3:async()=>{cardReads++;return [rejected];}};
  for(const status of ["overdue","reported"] as const){
    const result=await readPropertyOverview(session,ready(),{...projection([status],renewRows),manage:true},true,
      {...deps,readInviteFailureTurns:async()=>assert.fail("lower invite read")},now);
    assert.deepEqual(result,{urgencyFacts:[],moneyMissing:true});
  }
  const result=await readPropertyOverview(session,ready(),p,false,deps,now);
  assert.equal(cardReads,1);
  assert.deepEqual(result.urgencyFacts,[{kind:"inviteFailed",roomId:"C",date:failure.failedAt,href:"/m/leases/lease-C#tenant-invite"}]);
  // The server calls successful delivery "accepted"; also guard against stale/foreign card states.
  for(const cards of [[],[{...rejected,data:{...rejected.data,delivery:"sent"}}] as unknown as Awaited<ReturnType<Deps["leaseInviteCardsV3"]>>, [{...rejected,data:{...rejected.data,delivery:"accepted" as const}}],
    [{...rejected,data:{...rejected.data,state:"accepted" as const}}] as unknown as Awaited<ReturnType<Deps["leaseInviteCardsV3"]>>,
    [{...rejected,data:{...rejected.data,inviteId:"different"}}], [{...rejected,data:{...rejected.data,inviteId:"different"}},rejected]]){
    const next=await readPropertyOverview(session,ready(),p,false,{...deps,leaseInviteCardsV3:async()=>cards},now);
    assert.equal(next.urgencyFacts[0].href,cards?.length===2?"/m/leases/lease-C#tenant-invite":undefined);
  }
});
test("MGT-173 AC1 room-level failure belongs only to exact pending invite, unlinked before lease",async()=>{
  const source=[row("A",{leaseStatus:null}),row("B",{leaseStatus:null})];
  const p={...projection([],source),manage:true};
  p.rows[1].invite={state:"pending",inviteId:"invite",contactId:"t",name:"Tenant",invitedAt:"2026-12-08",maskedEmail:"t***"};
  const deps:Deps={...defaultDeps,readInviteFailureTurns:async()=>({state:"ready",rows:[{...failure,leaseId:null}]}),leaseInviteCardsV3:async()=>assert.fail("no lease target")};
  const result=await readPropertyOverview(session,ready(source),p,false,deps,now);
  assert.deepEqual(result.urgencyFacts,[{kind:"inviteFailed",roomId:"B",date:failure.failedAt,href:undefined}]);
  p.rows[1].invite=undefined;
  assert.deepEqual((await readPropertyOverview(session,ready(source),p,false,deps,now)).urgencyFacts,[]);
});
test("MGT-173 AC1 Taipei boundary, renewal exclusion, dependency failure and OFF",async()=>{
  const reads:string[]=[];
  const p=projection([],renewRows);
  const result=await readPropertyOverview(session,ready(),p,true,{...defaultDeps,readRenewal:async(_s,input)=>{
    const id=input().leaseId;reads.push(id);return {...readyRenewal,intentRevision:id==="lease-C"?1:0};
  }},now);
  // Spec-Change: MGT-173 priority order and Taipei dates; only winning renewal returned.
  assert.deepEqual(reads,["lease-C","lease-A"]);
  assert.deepEqual(result,{moneyMissing:true,urgencyFacts:[{kind:"renewal",roomId:"A",date:"2027-02-06",href:"/m/leases/lease-A/renewal"}]});
  for(const facts of [{intentRevision:1},{noticeRevision:1},{owners:[{revision:1,choice:"undecided"}]},{owners:[{revision:0,choice:"decline"}]},{mutable:false},{status:"unavailable"}]){
    const next=await readPropertyOverview(session,ready(),p,false,{...defaultDeps,readRenewal:async()=>({...readyRenewal,...facts})},now);
    assert.deepEqual(next.urgencyFacts,[]);
  }
  for(const lane of ["legacy","off"] as const) assert.deepEqual((await readPropertyOverview(session,ready(),p,false,{...defaultDeps,renewalLane:async()=>lane,readRenewal:async()=>assert.fail("non-v3 renewal")},now)).urgencyFacts,[]);
  const notNone=[row("A",{leaseId:"lease-A",endDate:"2027-01-01",renewalStatus:"reminder_sent"})];
  assert.deepEqual((await readPropertyOverview(session,ready(notNone),projection([],notNone),false,{...defaultDeps,renewalLane:async()=>assert.fail("not none")},now)).urgencyFacts,[]);
  const failed=async()=>{throw Error("synthetic unavailable");};
  const next=await readPropertyOverview(session,ready(),{...p,manage:true},true,{...defaultDeps,readCustodian:failed,readInviteFailureTurns:failed,readRenewal:failed},now);
  assert.deepEqual(next,{urgencyFacts:[],moneyMissing:false});
  assert.match(render(renewRows,p,next),/v3-property-overview-head/);
  assert.deepEqual(await readPropertyOverview(session,ready(),undefined,true,{...defaultDeps,readCustodian:async()=>assert.fail("OFF")},now),{urgencyFacts:[],moneyMissing:false});
});
test("MGT-173 renewal candidates are date ordered, deduped and read in bounded parallel batches",async()=>{
  const source=Array.from({length:22},(_,i)=>row(String(i),{leaseId:"lease-"+i,endDate:"2027-01-"+String(i+1).padStart(2,"0"),renewalStatus:"none"})).reverse();
  source.push({...source[21],id:"duplicate"});
  let active=0,max=0;const reads:string[]=[];
  const result=await readPropertyOverview(session,ready(source),projection([],source),false,{...defaultDeps,readRenewal:async(_s,input)=>{
    const id=input().leaseId;reads.push(id);max=Math.max(max,++active);
    await Promise.resolve();active--;
    return {...readyRenewal,intentRevision:id==="lease-10"?0:1};
  }},now);
  assert.equal(max,10);assert.equal(reads.length,20);assert.equal(new Set(reads).size,20);
  assert.equal(result.urgencyFacts[0].roomId,"10");
});

test("MGT-173 joined wins over renewal after no invite failure; accountant never reads invite failures",async()=>{
  const source=[...renewRows,row("G",{leaseStatus:null})];
  const p={...projection([],source),manage:true};
  p.rows[4].invite={state:"joined",contactId:"t",name:"Tenant",joinedAt:"2026-12-08"};
  p.rows[4].tenantHref="/m/tenants/t";
  let inviteReads=0,renewalReads=0;
  const deps:Deps={...defaultDeps,readInviteFailureTurns:async()=>{inviteReads++;return {state:"ready",rows:[]};},
    renewalLane:async()=>{renewalReads++;return "v3";}};
  const next=await readPropertyOverview(session,ready(source),p,false,deps,now);
  assert.deepEqual(next.urgencyFacts,[]);
  assert.equal(inviteReads,1);assert.equal(renewalReads,0);
  assert.equal(propertyUrgency(source,p,next.urgencyFacts,0)?.kind,"joined");
  await readPropertyOverview({...session,role:"accountant"},ready(source),{...p,manage:false},false,deps,now);
  assert.equal(inviteReads,1);assert.equal(renewalReads,0);
});

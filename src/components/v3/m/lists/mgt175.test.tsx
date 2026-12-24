import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {renderToStaticMarkup} from "react-dom/server";
import {AppRouterContext} from "next/dist/shared/lib/app-router-context.shared-runtime";
import {Mgt175List,Mgt175ListLoading,summary,mgt175Href,searchRows} from "./list";
import {listCounts,rowsForTab,listTab,listPhone,propertyListTurn,leaseListTurn,tenantListTurn,roomListTurn} from "./rules";
import {propertyRoomState} from "../../../../server/b3-property-rules";
import type {ListData,ListKind,ListRow} from "../../../../server/mgt175-lists";
import {leaseFactsSql,tenantFactsSql,roomFactsSql,billStatus,listNeedsService,MGT175_LIMIT,type Options} from "../../../../server/mgt175-lists";
import type {Mgt172Room} from "../properties/room-rows";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const render=(node:React.ReactElement)=>renderToStaticMarkup(<AppRouterContext.Provider value={{refresh(){}} as NonNullable<React.ContextType<typeof AppRouterContext>>}>{node}</AppRouterContext.Provider>);
const data=(rows:ListRow[],extra:Partial<Extract<ListData,{state:"ready"}>>={}):Extract<ListData,{state:"ready"}>=>({
  state:"ready",rows,accountant:false,phone:true,money:true,manage:true,clickable:true,canConfirm:true,month:"2026-12",...extra
});
const row=(id:string,turn:ListRow["turn"],extra:Partial<ListRow>={}):ListRow=>({id,name:"Synthetic "+id,place:"Road "+id,status:"active",turn,...extra});
const room=(id:string,leaseStatus:string|null,extra:Partial<Mgt172Room>={}):Mgt172Room=>({id,label:id,place:"Road "+id,leaseId:leaseStatus?"lease-"+id:null,leaseStatus,...extra});
const propertyRows=[row("p","mine",{occupied:3,rooms:7,status:"reported",owner:"Owner A"}),row("q","waiting",{occupied:0,rooms:3,status:"invited"}),row("r","rest",{occupied:4,rooms:4,status:"occupied"})];
const leaseRows=[row("a","waiting",{status:"overdue",endDate:"2027-09-30",rent:"1100000",debt:"1100000",currency:"TWD"}),row("b","mine",{status:"reported",reportId:"report-b",endDate:"2027-03-31",rent:"1200000",debt:"0",currency:"TWD"}),row("c","waiting",{status:"pending_signature"}),row("d","rest"),row("e","mine",{status:"renewal"})];
const tenantRows=[row("t","mine",{status:"notJoined",joined:false,phone:"+886912345678",leaseStatus:null}),row("u","waiting",{status:"notJoined",joined:false,phone:"+886923456789",leaseStatus:"pending_signature"}),row("v","rest",{status:"joined",joined:true,phone:"+886934567890",leaseStatus:"active"})];
const unitRows=[row("x","mine",{room:room("x",null,{inviteAvailable:true}),roomKind:"room"}),row("y","waiting",{room:room("y","pending_signature",{inviteAvailable:true}),roomKind:"whole_unit",legacyInviteHref:"/m/invite/y"}),row("z","rest",{room:room("z","active",{tenantHref:"/m/tenants/v"}),roomKind:"room"})];
const examples:[ListKind,ListRow[],string][]=[
  ["properties",propertyRows,"共 3 個物件，出租 7／14 間。"],
  ["leases",leaseRows,"有 5 份租約，2 份待你處理。"],
  ["tenants",tenantRows,"有 3 位租客，2 位尚未加入。"],
  ["units",unitRows,"共 3 間房，出租 1 間，1 間待出租。"],
];
for(const [kind,rows,sentence] of examples) test(`MGT-175-AC1 ${kind}: summary, exclusive counts incl 0, search + URL tab, empty tab`,()=>{
  const d=data(rows);
  assert.equal(summary(kind,d,"zh-TW"),sentence);
  const counts=listCounts(rows);
  assert.equal(counts.all,rows.length);
  for(const turn of ["mine","waiting","rest"] as const) assert.ok(rows.some(r=>r.turn===turn),`${kind} ${turn}`);
  for(const tab of ["mine","waiting"] as const) {
    const tabRows=rowsForTab(rows,tab);
    assert.ok(tabRows.length>0);
    const tabHtml=render(<Mgt175List kind={kind} data={d} locale="zh-TW" params={{tab}}/>);
    for(const r of tabRows) assert.ok(tabHtml.includes(r.name));
  }
  assert.equal(rowsForTab(rows,"mine").some(r=>rowsForTab(rows,"waiting").includes(r)),false);
  const markup=render(<Mgt175List kind={kind} data={d} locale="zh-TW" params={{}}/>);
  assert.ok(markup.includes(sentence));
  for(const r of rows) assert.ok(markup.includes(r.name));
  for(const [label,n] of [["待你處理",counts.mine],["等待他人",counts.waiting],["全部",counts.all]])assert.ok(markup.includes(`${label} <span class="num">${n}</span>`),String(label));
  assert.match(markup,/aria-current="page" href="[^"]+tab=all"/);
  assert.equal(listTab("bogus"),"all");
  const hit=rows[0],selected=render(<Mgt175List kind={kind} data={d} locale="zh-TW" params={{q:hit.name,tab:hit.turn==="mine"?"mine":"waiting"}}/>);
  assert.match(selected,/name="tab" value="(?:mine|waiting)"/);
  assert.equal(searchRows(kind,rows,hit.name,false,true).length,1);
  assert.ok(selected.includes(hit.name));
  const empty=render(<Mgt175List kind={kind} data={data(rows.map(r=>({...r,turn:"rest"})))} locale="zh-TW" params={{tab:"mine"}}/>);
  assert.ok(empty.includes("此分頁目前沒有項目。"));
  assert.ok(empty.includes('待你處理 <span class="num">0</span>'));
  const notFound=render(<Mgt175List kind={kind} data={d} locale="zh-TW" params={{q:"nonexistent",tab:"mine"}}/>);
  assert.ok(notFound.includes("找不到符合的結果"));
  assert.ok(!notFound.includes("此分頁目前沒有項目。"));
});
test("AC1–AC2 property urgency: manager item beats overdue; then overdue; vacancy and resting",()=>{
  const facts=propertyRoomState({id:"r",unitId:"u",label:"R",unitLabel:"U",kind:"room",roomType:"suite",addressReady:true,ownerReady:true,moneyReady:null,tenantReady:true,leaseStatus:"active"});
  const overdue=room("r","active",{rent:{amount:"1",status:"overdue",currency:"TWD"}});
  const projection={rows:[overdue],money:true,manage:true};
  assert.equal(propertyListTurn([facts],projection,[{kind:"renewal",roomId:"r"}],0).urgency?.kind,"renewal");
  assert.equal(propertyListTurn([facts],projection,[],0).turn,"waiting");
  assert.equal(propertyListTurn([facts],{...projection,rows:[room("r",null)]},[],0).turn,"mine");
  assert.equal(propertyListTurn([facts],{...projection,rows:[room("r","active")]},[],0).turn,"rest");
});
test("AC3 lease priority and exact mobile/date/amount fields, one action only for reported",()=>{
  const base={status:"active",reported:false,overdue:true,renewal:false,gap:false};
  assert.deepEqual(leaseListTurn({...base,reported:true,renewal:true,gap:true}),{turn:"mine",status:"reported"});
  assert.deepEqual(leaseListTurn({...base,renewal:true}),{turn:"mine",status:"renewal"});
  assert.deepEqual(leaseListTurn({...base,gap:true}),{turn:"mine",status:"gap"});
  assert.deepEqual(leaseListTurn(base),{turn:"waiting",status:"overdue"});
  assert.deepEqual(leaseListTurn({...base,overdue:false}),{turn:"rest",status:"active"});
  const html=render(<Mgt175List kind="leases" data={data(leaseRows)} locale="zh-TW" params={{}}/>);
  for(const word of ["到期 2027/9/30","逾期未繳 NT$","確認已繳款","逾期未繳","已回報・待確認"])assert.ok(html.includes(word),word);
  assert.doesNotMatch(html,/>查看<|>補資料</);
  assert.equal((html.match(/data-testid="mgt175-status"/g)??[]).length,leaseRows.length*2);
  assert.ok(html.includes("/m/payments?month=2026-12&amp;tab=yours&amp;confirm=report-b"));
  const noMoney=render(<Mgt175List kind="leases" data={data(leaseRows,{money:false,canConfirm:false})} locale="zh-TW" params={{}}/>);
  assert.match(html,/<div class="v3-wide-action"><a/);
  assert.doesNotMatch(html,/<div class="v3-wide-action"><\/div>/);
  assert.doesNotMatch(noMoney,/<div class="v3-wide-action">/);
  assert.doesNotMatch(noMoney,/NT\$|<th[^>]*>逾期未繳<|逾期未繳 (NT|—)|確認已繳款/);
});
test("AC2 property phone prefix, no money, one pill; AC4 accountant and P-MNT row behavior",()=>{
  const html=render(<Mgt175List kind="properties" data={data(propertyRows)} locale="zh-TW" params={{}}/>);
  assert.ok(html.includes("出租 3／7 間"));assert.ok(html.includes("屋主 Owner A"));assert.doesNotMatch(html,/NT\$|查看/);
  const tenant=render(<Mgt175List kind="tenants" data={data(tenantRows)} locale="zh-TW" params={{}}/>);
  assert.ok(tenant.includes("0912-345-678"));assert.ok(tenant.includes("尚無租約"));assert.ok(tenant.includes("待簽署"));assert.ok(!tenant.includes("role-avatar"));
  for(const word of ["未加入","已加入","手機","待你處理","等待他人"])assert.ok(tenant.includes(word),word);
  assert.match(tenant,/<th[^>]*>加入<\/th>/);
  for(const id of ["t","u","v"])assert.ok(tenant.includes(`href="/m/tenants/${id}"`));
  assert.equal(listPhone("+886912345678"),"0912-345-678");
  const acc=render(<Mgt175List kind="tenants" data={data(tenantRows,{accountant:true,phone:false})} locale="zh-TW" params={{tab:"mine"}}/>);
  for(const word of ["有 3 位租客。","搜尋物件、單位","全部"])assert.ok(acc.includes(word),word);
  assert.doesNotMatch(acc,/待你處理|等待他人|0912|未加入|已加入|手機|<th[^>]*>加入/);
  const maintenance=render(<Mgt175List kind="tenants" data={data(tenantRows,{clickable:false})} locale="zh-TW" params={{}}/>);
  assert.ok(maintenance.includes("Synthetic t"));assert.doesNotMatch(maintenance,/href="\/m\/tenants\/[tuv]"/);
  const invite={former:false,joined:false,leaseStatus:"active",phone:"0912345678",canViewPhone:true,invite:"pending" as const};
  assert.equal(tenantListTurn(invite),"waiting");assert.equal(tenantListTurn({...invite,failed:true}),"mine");assert.equal(tenantListTurn({...invite,former:true,failed:true}),"rest");
  assert.equal(tenantListTurn({...invite,invite:"none"}),"mine");assert.equal(tenantListTurn({...invite,phone:null}),"mine");
  assert.equal(tenantListTurn({...invite,leaseStatus:null,joined:true}),"mine");
});
test("AC5 room row links and status membership match MGT-172; retired columns absent",()=>{
  assert.equal(roomListTurn(room("a",null)),"mine");
  assert.equal(roomListTurn(room("a",null,{invite:{state:"joined",contactId:"t",name:"T"}})),"mine");
  assert.equal(roomListTurn(room("a",null,{invite:{state:"pending",contactId:"t",name:"T",inviteId:"i",invitedAt:"2026-12-01",maskedEmail:""}})),"waiting");
  assert.equal(roomListTurn(room("a","pending_signature")),"waiting");
  const html=render(<Mgt175List kind="units" data={data(unitRows)} locale="zh-TW" params={{}}/>);
  for(const link of ["/m/units/room/x","/m/units/whole/y","/m/leases/new?roomId=x","/m/leases/lease-z","/m/tenants/v"])assert.ok(html.includes(link),link);
  assert.ok(html.includes("邀請租客"));
  assert.ok(html.includes("建立租約"));
  const waiting=render(<Mgt175List kind="units" data={data(unitRows)} locale="zh-TW" params={{tab:"waiting"}}/>);
  assert.ok(waiting.includes("Synthetic y"));
  assert.doesNotMatch(waiting,/建立租約|邀請租客|href="\/m\/invite\/y"/);
  const legacyMine=render(<Mgt175List kind="units" data={data([row("legacy","mine",{room:room("legacy",null),legacyInviteHref:"/m/invite/y"})])} locale="zh-TW" params={{}}/>);
  assert.ok(legacyMine.includes('href="/m/invite/y"'));
  const readOnly=render(<Mgt175List kind="units" data={data(unitRows,{manage:false})} locale="zh-TW" params={{}}/>);
  assert.match(html,/<div class="mgt175-room-actions v3-wide-action">/);
  assert.doesNotMatch(readOnly,/<div class="mgt175-room-actions v3-wide-action">/);
  for(const text of ["房型","坪數","電費方式",">編輯<"])assert.ok(!html.includes(text),text);
});
test("AC6: role error states; AC7: SQL sources bounded, scoped and accountant-sensitive facts absent",()=>{
  const loading=render(<Mgt175ListLoading locale="zh-TW"/>);
  assert.match(loading,/aria-busy="true"/); assert.doesNotMatch(loading,/待你處理|全部|NT\$/);
  const denied=render(<Mgt175List kind="leases" data={{state:"forbidden"}} locale="zh-TW" params={{}}/>);
  assert.ok(denied.includes('/brand/v3/mgt175.css'));
  assert.ok(denied.includes("你沒有查看此頁的權限"));assert.doesNotMatch(denied,/<input|<button|<a /);
  const error=render(<Mgt175List kind="properties" data={{state:"unavailable"}} locale="zh-TW" params={{q:"Road",tab:"waiting"}}/>);
  assert.ok(error.includes('/brand/v3/mgt175.css'));
  assert.ok(error.includes("資料載入失敗"));assert.ok(error.includes('value="Road"'));assert.ok(error.includes("tab=waiting"));
  const options:Options={manage:true,phone:true,money:true,invites:true,delivery:true,renew:true,leaseEnd:false,directory:true,accountant:false,reports:true,financial:true,legacyInvites:false};
  for(const source of [roomFactsSql(options),leaseFactsSql(options),tenantFactsSql(options)]){
    assert.ok(source.includes(`LIMIT ${MGT175_LIMIT+1}`));assert.match(source,/org_id\s*=\s*\$1/);
    assert.doesNotMatch(source,/\b(?:INSERT|UPDATE|DELETE)\b/i);
  }
  const inviteSql=tenantFactsSql(options);
  assert.match(inviteSql,/mgt172_contact_joined/);
  assert.match(inviteSql,/mgt172_invite_delivery/);
  assert.match(inviteSql,/LEFT JOIN LATERAL \(SELECT i\.id/);
  assert.doesNotMatch(tenantFactsSql({...options,invites:false,delivery:false}),/auth\.users|encrypted_password|mgt172_contact_joined/);
  assert.equal(searchRows("tenants",tenantRows,"Synthetic t",false,true).length,1);
  assert.equal(searchRows("tenants",tenantRows,"Synthetic t",true,false).length,0);
  assert.equal(searchRows("tenants",tenantRows,"Road t",true,false).length,1);
  const acc=tenantFactsSql({...options,manage:false,phone:false,accountant:true,invites:false,delivery:false});
  assert.doesNotMatch(acc,/mgt172_contact_joined|auth\.users|mgt172_invite_delivery|LEFT JOIN LATERAL \(SELECT i\.id/);
  assert.equal(mgt175Href("tenants",{q:"A&B",tab:"waiting"}),"/m/tenants?q=A%26B&tab=waiting");
});
test("AC6 units gate OFF code byte-identical to baseline",()=>{
  const source=readFileSync("src/app/m/units/page.tsx","utf8");
  const legacy=source.replace(/^import \{ brandV3EnabledForOrg \} from "@\/server\/brand-v3";\nimport \{ readMgt175List \} from "@\/server\/mgt175-lists";\nimport \{ Suspense \} from "react";\nimport \{ Mgt175List, Mgt175ListLoading \} from "@\/components\/v3\/m\/lists\/list";\n/,"")
    .replace(/  if \(await brandV3EnabledForOrg\(session\.orgId\)\) \{\n[\s\S]*?\n  \}\n/,"");
  assert.equal(createHash("sha256").update(legacy).digest("hex"),"83b4b5379e17519467905f59e35c86e46210ebe4177ad407d809e5480013c3a6");
});

test("AC4 search respects phone authority even on a non-accountant DTO",()=>{
  for(const term of ["+886912345678","0912-345-678","0912345678"]){
    assert.deepEqual(searchRows("tenants",tenantRows,term,false,true).map(r=>r.id),["t"]);
    assert.equal(searchRows("tenants",tenantRows,term,false,false).length,0);
    const visible=render(<Mgt175List kind="tenants" data={data(tenantRows)} locale="zh-TW" params={{q:term}}/>);
    assert.ok(visible.includes("Synthetic t"));
    const hidden=render(<Mgt175List kind="tenants" data={data(tenantRows,{phone:false})} locale="zh-TW" params={{q:term}}/>);
    assert.ok(hidden.includes("找不到符合的結果"));
    assert.doesNotMatch(hidden,/Synthetic t/);
  }
});
test("AC2 overdue status survives a pending report when reports are not visible",()=>{
  const bill={month:"2026-12",currency:"TWD",currency_count:1,dueDate:"2026-12-01",totalMinor:"1000",confirmedMinor:"0",remainingMinor:"1000",propertyToday:"2026-12-08",has_pending_report:true,counted:true,reportId:"report"};
  assert.equal(billStatus(bill,true),"reported");
  assert.equal(billStatus({...bill,has_pending_report:false},false),"overdue");
  assert.equal(billStatus(bill,false),"overdue");
});


test("MGT-175 AC6: full per-kind projection matrix selects service only for consumed gated facts",()=>{
  // All 16 combinations, including independent delivery/financial gates and all-false.
  for(const invites of [false,true]) for(const delivery of [false,true])
    for(const renew of [false,true]) for(const financial of [false,true]){
      const o={invites,delivery,renew,financial};
      const enabled=Object.entries(o).filter(([,on])=>on).map(([key])=>key);
      const consumes:Record<ListKind,string[]>={
        leases:["renew"],tenants:["invites","delivery"],
        properties:["invites","delivery","renew","financial"],
        units:["invites","delivery","renew","financial"],
      };
      for(const kind of Object.keys(consumes) as ListKind[])
        assert.equal(listNeedsService(kind,o),enabled.some(key=>consumes[kind].includes(key)),`${kind}: ${JSON.stringify(o)}`);
    }
});

test("MGT-175 AC1: the rejected-delivery property status is shown in the mine tab",()=>{
  const failed=row("delivery","mine",{status:"inviteFailed",occupied:0,rooms:1});
  const html=render(<Mgt175List kind="properties" data={data([failed])} locale="zh-TW" params={{tab:"mine"}}/>);
  assert.match(html,/data-turn="mine"/);
  assert.match(html,/邀請寄送失敗/);
  assert.ok(html.includes(failed.name));
});

import assert from "node:assert/strict";
import test from "node:test";
import {editFixedFeeDraft,encodeFixedFeeDraft,fixedFeeDraftSummary,resumeFixedFeeDraft,startFixedFeeDraft,type FixedFeeDraftScope,type PropertyFixedFeeSnapshot} from "./b049-fixed-monthly-fee-draft";
const scope:FixedFeeDraftScope={orgId:"org-a",userId:"user-a",propertyId:"property-a",draftId:"draft-a"};
const property:PropertyFixedFeeSnapshot={orgId:scope.orgId,propertyId:scope.propertyId,currency:"TWD",versionId:"version-1",items:[
  {itemId:"fee-a",name:"大樓管理費",monthlyAmountMinor:"200000"},
  {itemId:"fee-b",name:"停車位",monthlyAmountMinor:"150000"},
  {itemId:"fee-c",name:"網路",monthlyAmountMinor:"50000"},
]};
const start=()=>startFixedFeeDraft(property,scope);

test("MGT-93 AC1: prefill exact admitted property snapshot with provenance and exact total",()=>{
  const summary=fixedFeeDraftSummary(start());
  assert.equal(summary.monthlyTotalMinor,"400000");
  assert.deepEqual(summary.items.map(x=>[x.id,x.monthlyAmountMinor,x.provenance]),[
    ["fee-a","200000","property"],["fee-b","150000","property"],["fee-c","50000","property"],
  ]);
  assert.deepEqual(summary.items[0].source,{kind:"property",versionId:"version-1",itemId:"fee-a",originalName:"大樓管理費",originalMonthlyAmountMinor:"200000"});
});
test("MGT-93 AC2/3: per-lease edit, removal, new row; property unchanged; exact original and active summary",()=>{
  let draft=start();
  draft=editFixedFeeDraft(draft,{kind:"set_amount",id:"fee-b",monthlyAmountMinor:"120000"});
  draft=editFixedFeeDraft(draft,{kind:"remove",id:"fee-c"});
  draft=editFixedFeeDraft(draft,{kind:"add",id:"new-a",name:"其他費用",monthlyAmountMinor:"30000"});
  const result=fixedFeeDraftSummary(draft);
  assert.deepEqual(result.items.map(x=>[x.id,x.monthlyAmountMinor,x.provenance]),[
    ["fee-a","200000","property"],["fee-b","120000","lease_changed"],["new-a","30000","lease_new"],
  ]);
  assert.equal(result.monthlyTotalMinor,"350000");
  assert.equal(result.items[1].source.kind==="property"&&result.items[1].source.originalMonthlyAmountMinor,"150000");
  assert.equal(property.items[1].monthlyAmountMinor,"150000");
  assert.equal(property.items.length,3);
  assert.equal(draft.items.find(x=>x.id==="fee-c")?.removed,true);
});
test("MGT-93 AC4 and MGT-92 AC3: resume exact saved edits/removals/additions despite property changing later",()=>{
  let draft=editFixedFeeDraft(start(),{kind:"set_amount",id:"fee-b",monthlyAmountMinor:"120000"});
  draft=editFixedFeeDraft(draft,{kind:"remove",id:"fee-a"});
  draft=editFixedFeeDraft(draft,{kind:"add",id:"new-a",name:"其他費用",monthlyAmountMinor:"700"});
  const encoded=encodeFixedFeeDraft(draft);
  const later=startFixedFeeDraft({...property,versionId:"version-2",items:[{itemId:"fee-new",name:"清潔",monthlyAmountMinor:"100000"}]},{...scope,draftId:"next"});
  const resumed=resumeFixedFeeDraft(encoded,scope);
  assert.deepEqual(resumed,draft);
  assert.equal(resumed.propertyVersionId,"version-1");
  assert.equal(fixedFeeDraftSummary(resumed).monthlyTotalMinor,"170700");
  assert.equal(fixedFeeDraftSummary(later).monthlyTotalMinor,"100000");
  assert.ok(Object.isFrozen(resumed)&&Object.isFrozen(resumed.items)&&Object.isFrozen(resumed.items[0].source));
});
test("Explicit empty or uninitialized property list has no fabricated fee or numeric default",()=>{
  for(const versionId of [null,"version-empty"]){
    const draft=startFixedFeeDraft({...property,versionId,items:[]},scope);
    assert.deepEqual(fixedFeeDraftSummary(draft).items,[]);
    assert.equal(fixedFeeDraftSummary(draft).monthlyTotalMinor,"0");
    assert.equal(draft.propertyVersionId,versionId);
  }
});
test("MGT-92 AC2: required name, positive integer NT$ amounts, duplicate/removed identity and currency validation",()=>{
  for(const bad of ["","0","-100","1","150","100.0","1e2","0100","9223372036854775808"]){
    assert.throws(()=>editFixedFeeDraft(start(),{kind:"add",id:"next",name:"新增",monthlyAmountMinor:bad}),/invalid_fixed_fee_amount/);
  }
  assert.throws(()=>editFixedFeeDraft(start(),{kind:"add",id:"next",name:" ",monthlyAmountMinor:"100"}),/fixed_fee_name_required/);
  assert.throws(()=>editFixedFeeDraft(start(),{kind:"add",id:"fee-a",name:"新",monthlyAmountMinor:"100"}),/duplicate_fixed_fee_item/);
  const removed=editFixedFeeDraft(start(),{kind:"remove",id:"fee-a"});
  assert.throws(()=>editFixedFeeDraft(removed,{kind:"set_amount",id:"fee-a",monthlyAmountMinor:"100"}),/fixed_fee_item_unavailable/);
  assert.throws(()=>startFixedFeeDraft({...property,currency:"USD" as "TWD"},scope),/fixed_fee_currency_policy_required/);
  assert.throws(()=>startFixedFeeDraft({...property,versionId:null},scope),/invalid_fixed_fee_draft/);
});
test("Draft saved scope is explicit for org, property, user and draft; no fallback to other scope",()=>{
  const encoded=encodeFixedFeeDraft(start());
  for(const key of ["orgId","propertyId","userId","draftId"] as const){
    assert.throws(()=>resumeFixedFeeDraft(encoded,{...scope,[key]:"other"}),/fixed_fee_draft_scope_mismatch/);
  }
  assert.throws(()=>startFixedFeeDraft({...property,orgId:"other"},scope),/fixed_fee_draft_scope_mismatch/);
});
test("Malformed draft version/source/amount or changed original is rejected, not reconstructed from current property",()=>{
  const parsed=JSON.parse(encodeFixedFeeDraft(start()));
  for(const mutate of [
    (x:typeof parsed)=>x.schema="old",
    (x:typeof parsed)=>x.items[0].source.versionId="version-2",
    (x:typeof parsed)=>x.items[0].source.originalName="other",
    (x:typeof parsed)=>x.items[0].monthlyAmountMinor=123,
    (x:typeof parsed)=>x.items.push(x.items[0]),
    (x:typeof parsed)=>x.items[0].extra="unknown",
  ]){
    const v=JSON.parse(JSON.stringify(parsed));mutate(v);
    assert.throws(()=>resumeFixedFeeDraft(JSON.stringify(v),scope),/invalid_fixed_fee_(draft|amount)/);
  }
});
test("Bigint decimal amount totals stay exact and detect overflow, never Number rounding",()=>{
  const big=startFixedFeeDraft({...property,items:[{itemId:"big",name:"大額",monthlyAmountMinor:"9007199254741000"}]},scope);
  assert.equal(fixedFeeDraftSummary(big).monthlyTotalMinor,"9007199254741000");
  assert.throws(()=>editFixedFeeDraft(big,{kind:"add",id:"overflow",name:"大額",monthlyAmountMinor:"9223372036854775800"}),/fixed_fee_total_out_of_range/);
});
test("A saved draft requires a well-formed explicit scope and JSON record",()=>{
  const encoded=encodeFixedFeeDraft(start());
  for (const invalid of [null,undefined,{}, {...scope,draftId:""}]){
    assert.throws(()=>resumeFixedFeeDraft(encoded,invalid as FixedFeeDraftScope),/invalid_fixed_fee_draft/);
  }
  for(const invalid of ["{","[]","null",null]){
    assert.throws(()=>resumeFixedFeeDraft(invalid as string,scope),/invalid_fixed_fee_draft/);
  }
});
test("Captured lease-only charges can be edited, removed and resumed; empty total is exact",()=>{
  let draft=startFixedFeeDraft({...property,versionId:null,items:[]},scope);
  draft=editFixedFeeDraft(draft,{kind:"add",id:"new",name:"網路",monthlyAmountMinor:"100"});
  draft=editFixedFeeDraft(draft,{kind:"set_amount",id:"new",monthlyAmountMinor:"200"});
  draft=resumeFixedFeeDraft(encodeFixedFeeDraft(draft),scope);
  assert.equal(fixedFeeDraftSummary(draft).monthlyTotalMinor,"200");
  draft=editFixedFeeDraft(draft,{kind:"remove",id:"new"});
  assert.throws(()=>editFixedFeeDraft(draft,{kind:"add",id:"new",name:"網路",monthlyAmountMinor:"100"}),/duplicate_fixed_fee_item/);
  assert.deepEqual(fixedFeeDraftSummary(resumeFixedFeeDraft(encodeFixedFeeDraft(draft),scope)).items,[]);
  assert.equal(fixedFeeDraftSummary(draft).monthlyTotalMinor,"0");
  let prefilled=editFixedFeeDraft(start(),{kind:"set_amount",id:"fee-a",monthlyAmountMinor:"100"});
  prefilled=editFixedFeeDraft(prefilled,{kind:"set_amount",id:"fee-a",monthlyAmountMinor:"200000"});
  assert.equal(fixedFeeDraftSummary(prefilled).items[0].provenance,"property");
  for(const item of prefilled.items)prefilled=editFixedFeeDraft(prefilled,{kind:"remove",id:item.id});
  assert.deepEqual(fixedFeeDraftSummary(resumeFixedFeeDraft(encodeFixedFeeDraft(prefilled),scope)).items,[]);
});
test("Malformed snapshot and edit values are rejected consistently",()=>{
  for(const input of [null,{...property,items:null},{...property,items:Array(1)},{...property,items:[null]},{...property,items:[property.items[0],property.items[0]]}]){
    assert.throws(()=>startFixedFeeDraft(input as PropertyFixedFeeSnapshot,scope),/invalid_fixed_fee_draft/);
  }
  assert.throws(()=>startFixedFeeDraft({...property,propertyId:"other"},scope),/fixed_fee_draft_scope_mismatch/);
  for(const input of [null,{}, {kind:"remove",id:"fee-a",name:"extra"}]){
    assert.throws(()=>editFixedFeeDraft(start(),input as Parameters<typeof editFixedFeeDraft>[1]),/invalid_fixed_fee_draft/);
  }
});

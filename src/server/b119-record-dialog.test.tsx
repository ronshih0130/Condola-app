import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {RecordOnBehalfDialog,recordReady,vendorRecordReady,createRecordController,type RecordFields,type RecordInput,type VendorRecordFields,type VendorRecordInput} from "../components/v3/m/record-on-behalf/dialog";

const time="2026-12-03T10:30";
const base:RecordFields={source:"phone",occurredLocal:time,note:"",evidence:null,completionOn:""};
const evidence=new File(["synthetic fixture"],"record.png",{type:"image/png"});
test("MGT-152 form completeness: owner source/time, tenant fixed in-person with evidence; Ron-approved vendor optional fields",()=>{
 assert.equal(recordReady("owner",base),true);
 assert.equal(recordReady("owner",{...base,occurredLocal:""}),false);
 assert.equal(recordReady("owner",{...base,source:""}),false);
 assert.equal(recordReady("tenant",{...base,source:"in_person"}),false);
 assert.equal(recordReady("tenant",{...base,evidence}),false);
 assert.equal(recordReady("tenant",{...base,source:"in_person",evidence}),true);
 const vendor:VendorRecordFields={source:null,completionOn:null,note:"",evidence:null};
 assert.equal(vendorRecordReady(vendor),true);
 assert.equal(vendorRecordReady({...vendor,source:"phone"}),true);
 assert.equal(vendorRecordReady({...vendor,completionOn:"2026-12-05"}),true);
 assert.equal(vendorRecordReady({...vendor,completionOn:"2026-02-30"}),false);
});
test("R8 approved form labels and fixed onsite source; no route or actual save in render",()=>{
 const props={recordKey:"fixture",initialLocalTime:time,save:async()=>{assert.fail("render must not save");},onClose:()=>{},onSaved:()=>{}};
 const owner=renderToStaticMarkup(<RecordOnBehalfDialog mode="owner" {...props}/>);
 for(const label of ["屋主已同意（代記錄）","電話","LINE","當面","其他","時間","說明（選填）","截圖或照片（選填）","記下來","取消"])assert.match(owner,new RegExp(label.replace(/[.*+?^$${}()|[\]\\]/g,"\\$&")));
 assert.match(owner,/value="2026-12-03T10:30"/);assert.match(owner,/<button type="submit"[^>]*disabled=""/);
 const tenant=renderToStaticMarkup(<RecordOnBehalfDialog mode="tenant" {...props}/>);
 assert.match(tenant,/記錄租客當場確認/);assert.match(tenant,/簽名照片/);assert.match(tenant,/當面/);assert.doesNotMatch(tenant,/type="radio"/);
 const vendorProps={recordKey:"vendor-fixture",contextText:"林師傅・測試物件 <合成>",vendorName:"林師傅",save:async()=>{assert.fail("render must not save");},onClose:()=>{},onSaved:()=>{}};
 const vendor=renderToStaticMarkup(<RecordOnBehalfDialog mode="vendor" {...vendorProps}/>);
 assert.match(vendor,/記下師傅已接單/);assert.match(vendor,/林師傅・測試物件 &lt;合成&gt;/);
 assert.match(vendor,/確認林師傅已同意接下這件維修？/);
 assert.match(vendor,/<details[^>]*>/);assert.doesNotMatch(vendor,/<details[^>]* open/);
 assert.match(vendor,/補充資料（選填）/);assert.match(vendor,/約定完工日/);
 assert.doesNotMatch(vendor,/type="datetime-local"|name="occurredLocal"|required=""/);
 assert.doesNotMatch(vendor,/<button type="submit"[^>]*disabled=""/);
 assert.equal(renderToStaticMarkup(<RecordOnBehalfDialog mode="vendor" {...vendorProps} contextText=" "/>),"");
});

test("B119 submit controller preserves exact request and selected file through uncertain results",async()=>{
 let count=0;const attempts:RecordInput[]=[];
 let release!:()=>void;const waiting=new Promise<void>(r=>{release=r;});
 const c=createRecordController(()=>"fixture-id-"+(++count));
 const input={...base,evidence};
 const first=c.submit(input,async v=>{attempts.push(v);await waiting;throw Error("local offline fixture");});
 assert.equal(c.editable,false);assert.equal(c.dismiss().allowed,false);
 assert.equal(await c.submit(input,async()=>assert.fail("duplicate save")),"busy");
 release();assert.equal(await first,"retry");assert.equal(c.editable,false);
 assert.equal(await c.submit({...input,note:"must not replace pending"},async v=>{attempts.push(v);return "retry";}),"retry");
 assert.equal(attempts[0],attempts[1]);assert.equal(attempts[0].evidence,evidence);assert.equal(count,1);
 assert.equal(await c.submit(input,async v=>{attempts.push(v);return "recorded";}),"recorded");
 assert.equal(attempts[2],attempts[0]);
 assert.equal(await c.submit(input,async()=>assert.fail("terminal save")),"busy");
 assert.equal(c.dismiss().uncertain,null);
});
test("B119 invalid can edit, changed is terminal, uncertain dismissal returns original attempt, ID failure does not freeze",async()=>{
 const c=createRecordController(()=>"fixture-id");
 assert.equal(await c.submit(base,async()=>"invalid"),"invalid");assert.equal(c.editable,true);
 assert.equal(await c.submit(base,async()=>"changed"),"changed");
 assert.equal(c.editable,false);assert.equal(await c.submit(base,async()=>assert.fail("changed terminal")),"busy");
 const retry=createRecordController(()=>"fixture-retry");
 let input:RecordInput|undefined;
 assert.equal(await retry.submit(base,async v=>{input=v;return "retry";}),"retry");
 const close=retry.dismiss();assert.equal(close.allowed,true);assert.equal(close.uncertain,input);
 assert.equal(await retry.submit(base,async()=>assert.fail("closed terminal")),"busy");
 const noId=createRecordController(()=>{throw Error("fixture");});
 assert.equal(await noId.submit(base,async()=>assert.fail("no ID")),"invalid");assert.equal(noId.editable,true);
});

test("Ron-approved vendor acceptance emits no client operation time or invented source/date; retry preserves exact attempt",async()=>{
 const c=createRecordController<VendorRecordFields>(()=>"vendor-fixture-request");
 const fields:VendorRecordFields={source:null,completionOn:null,note:"",evidence:null};
 const inputs:VendorRecordInput[]=[];
 assert.equal(await c.submit(fields,async v=>{inputs.push(v);return "retry";}),"retry");
 assert.equal(await c.submit({...fields,source:"line"},async v=>{inputs.push(v);return "recorded";}),"recorded");
 assert.equal(inputs[0],inputs[1]);
 assert.deepEqual(inputs[0],{...fields,requestId:"vendor-fixture-request"});
 assert.equal("occurredLocal" in inputs[0],false);
});

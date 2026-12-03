import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {RecordOnBehalfDialog,recordReady,type RecordFields} from "./dialog";

const time="2026-12-03T10:30";
const base:RecordFields={source:"phone",occurredLocal:time,note:"",evidence:null,completionOn:""};
const evidence=new File(["synthetic fixture"],"record.png",{type:"image/png"});
test("MGT-152 form completeness: owner optional, tenant fixed in-person with evidence, vendor date only when missing",()=>{
 assert.equal(recordReady("owner",base,false),true);
 assert.equal(recordReady("owner",{...base,source:""},false),false);
 assert.equal(recordReady("tenant",{...base,source:"in_person"},false),false);
 assert.equal(recordReady("tenant",{...base,evidence},false),false);
 assert.equal(recordReady("tenant",{...base,source:"in_person",evidence},false),true);
 assert.equal(recordReady("vendor",base,true),false);
 assert.equal(recordReady("vendor",{...base,completionOn:"2026-12-05"},true),true);
 assert.equal(recordReady("vendor",base,false),true);
});
test("R8 approved form labels and fixed onsite source; no route or actual save in render",()=>{
 const props={initialLocalTime:time,save:async()=>{assert.fail("render must not save");},onClose:()=>{},onSaved:()=>{}};
 const owner=renderToStaticMarkup(<RecordOnBehalfDialog mode="owner" {...props}/>);
 for(const label of ["屋主已同意（代記錄）","電話","LINE","當面","其他","時間","說明（選填）","截圖或照片（選填）","記下來","取消"])assert.match(owner,new RegExp(label.replace(/[.*+?^$${}()|[\]\\]/g,"\\$&")));
 const tenant=renderToStaticMarkup(<RecordOnBehalfDialog mode="tenant" {...props}/>);
 assert.match(tenant,/記錄租客當場確認/);assert.match(tenant,/簽名照片/);assert.match(tenant,/當面/);assert.doesNotMatch(tenant,/type="radio"/);
 const vendor=renderToStaticMarkup(<RecordOnBehalfDialog mode="vendor" requiresCompletionDate {...props}/>);
 assert.match(vendor,/師傅已接（代記錄）/);assert.match(vendor,/約定完工日/);
 assert.doesNotMatch(renderToStaticMarkup(<RecordOnBehalfDialog mode="vendor" {...props}/>),/約定完工日/);
});

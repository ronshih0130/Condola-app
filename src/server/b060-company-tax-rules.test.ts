import test from "node:test";
import assert from "node:assert/strict";
import {companyTaxReview} from "./b060-company-tax-rules";

test("MGT-119-AC3/4: optional advisory TW checksum, not a registry lookup",()=>{
 for(const [raw,result] of [["10000004","format_ok"],["10000000","needs_review"],["1000000","needs_review"],["1000A004","needs_review"],[" 10000004 ","format_ok"],["  ","empty"]] as const){
  assert.deepEqual(companyTaxReview(raw,"TW"),{raw,country:"TW",result,blocksSave:false});
 }
});
test("MGT-119-AC5: seventh digit seven accepts either contribution, not all seven cases",()=>{
 for(const [raw,result] of [["00000070","format_ok"],["40000070","format_ok"],["20000070","needs_review"]] as const){
  assert.equal(companyTaxReview(raw,"TW").result,result);
  assert.equal(companyTaxReview(raw,"TW").blocksSave,false);
 }
});
test("MGT-119-AC3/6: missing/unsupported country is unchecked, never TW fallback or a save gate",()=>{
 for(const country of [null,undefined,"US","JP","constructor"]){
  const result=companyTaxReview("synthetic unvalidated format",country);
  assert.equal(result.result,"unchecked");assert.equal(result.blocksSave,false);
 }
 assert.equal(companyTaxReview("","US").result,"empty");
 assert.equal(companyTaxReview("10000004"," tw ").country,"TW");
 assert.equal(companyTaxReview("  raw  ","US").raw,"  raw  ");
});

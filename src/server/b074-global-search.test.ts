import assert from "node:assert/strict";
import test from "node:test";
import { canGlobalSearch, canSearchOwners, canSearchPhone, globalSearch } from "./b074-global-search";
import { parseSearchInput, searchTerms } from "@/lib/global-search";
import type { Session } from "./types";

const manager: Session = { kind:"staff", role:"manager", userId:"user", sessionId:"session", orgId:"org", liveOrgId:"org",
  environment:"live", locale:"zh-TW", calendar:"gregorian", name:"Synthetic", email:"", leaseId:null };

test("MGT-139: two characters minimum after trimming (including Unicode)", () => {
  for (const q of ["", " ", "陳", " 陳 ", "😀"]) assert.equal(searchTerms(q,true),null);
  assert.deepEqual(searchTerms(" 陳家 ",true), {q:"陳家",phone:null});
  assert.deepEqual(searchTerms("😀陳",true), {q:"😀陳",phone:null});
});
test("MGT-139: phone matching needs at least four actual digits and native contact permission", () => {
  for (const q of ["12","123","(123)","123-", "陳1234"]) assert.equal(searchTerms(q,true)?.phone,null);
  assert.equal(searchTerms("09-12",true)?.phone,"0912");
  assert.equal(searchTerms("+886 (912) 345",true)?.phone,"886912345");
  assert.equal(searchTerms("0912",false)?.phone,null);
});
test("MGT-139: effective search, owner and phone permissions, no role expansion", () => {
  assert.equal(canGlobalSearch(manager),true);
  assert.equal(canSearchOwners(manager),true);
  assert.equal(canSearchPhone(manager),true);
  const accountant = {...manager,role:"accountant" as const};
  assert.equal(canGlobalSearch(accountant),true);
  assert.equal(canSearchOwners(accountant),false);
  assert.equal(canSearchPhone(accountant),false);
  for(const session of [{...manager,role:"maintenance" as const},{...manager,kind:"tenant" as const},{...manager,kind:"owner" as const},{...manager,needsSandbox:true}]){
    assert.equal(canGlobalSearch(session),false); assert.equal(canSearchOwners(session),false); assert.equal(canSearchPhone(session),false);
  }
  const custom = {...manager,customRole:{orgId:"org",userId:"user",sessionId:"session",nativeRole:"manager" as const,assigned:true,keys:["props.view" as const],audit:false,photos:false}};
  assert.equal(canGlobalSearch(custom),true);
  assert.equal(canSearchOwners(custom),false);
  assert.equal(canSearchPhone(custom),false);
});
test("MGT-139: request has no org or role selector, and overflow paging is bounded", () => {
  assert.equal(parseSearchInput({q:"陳家",orgId:"other"}),null);
  assert.equal(parseSearchInput({q:"陳家",role:"manager"}),null);
  assert.equal(parseSearchInput({q:"陳家",group:"other"}),null);
  assert.equal(parseSearchInput({q:"陳家",page:2}),null);
  assert.equal(parseSearchInput({q:"陳家",group:"tenants",page:0}),null);
  assert.deepEqual(parseSearchInput({q:" 陳家 ",group:"tenants",page:2}),{q:"陳家",group:"tenants",page:2});
  assert.equal(parseSearchInput({q:"陳".repeat(200)})?.q.length,80);
});
test("MGT-139: gateway refuses non-management and OFF before any transaction", async () => {
  const transaction = () => { throw new Error("unexpected transaction"); };
  await assert.rejects(globalSearch({...manager,role:"maintenance"},{q:"陳家"},{enabled:async()=>assert.fail("flag"),transaction}),/errors.forbidden/);
  await assert.rejects(globalSearch(manager,{q:"陳家"},{enabled:async()=>false,transaction}),/errors.forbidden/);
});

test("MGT-139: private SQL projection does not reference phone, legal name, email or LINE", async () => {
  const { GLOBAL_SEARCH_SQL, GLOBAL_SEARCH_PHONE_SQL } = await import("./b074-global-search");
  assert.doesNotMatch(GLOBAL_SEARCH_SQL.tenants, /phone_e164|legal_name|email|line_account/);
  assert.match(GLOBAL_SEARCH_PHONE_SQL, /phone_e164/);
  for (const sql of Object.values(GLOBAL_SEARCH_SQL)) assert.doesNotMatch(sql,/legal_name|email|identity_documents|line_account/);
});

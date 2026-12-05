import assert from "node:assert/strict";
import test from "node:test";
import { canGlobalSearch, canSearchOwners, canSearchPhone, globalSearch } from "./b074-global-search";
import { parseSearchInput, searchTerms } from "@/lib/global-search";
import type { Session } from "./types";
import { areasFor } from "./nav-v3";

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
test("MGT-139: v3 navigation carries exactly the session-scoped search options", () => {
  const options = (s: Session) => areasFor(s).find(area => area.id === "properties")?.search;
  for (const role of ["admin", "manager", "accountant"] as const) {
    for (const environment of ["live", "sandbox"] as const) {
      const actor = { ...manager, role, environment };
      assert.deepEqual(options(actor), {
        phone: role !== "accountant",
        scope: `user:org:${environment}:${role}:${role !== "accountant"}:false`,
      });
    }
  }
  for (const actor of [
    { ...manager, role: "maintenance" as const }, { ...manager, needsSandbox: true },
    { ...manager, kind: "owner" as const }, { ...manager, kind: "tenant" as const },
  ]) assert.equal(options(actor), undefined);
  const restricted: Session = { ...manager, customRole: {
    orgId: "org", userId: "user", sessionId: "session", nativeRole: "manager", assigned: true,
    keys: ["props.view"], audit: false, photos: false,
  } };
  assert.deepEqual(options(restricted), { phone: false, scope: "user:org:live:manager:false:true" });
  assert.equal(options({ ...restricted, customRole: { ...restricted.customRole!, keys: [] } }), undefined);
  assert.deepEqual(options({ ...manager, userId: "other", orgId: "other-org" }),
    { phone: true, scope: "other:other-org:live:manager:true:false" });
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

// MGT-139: regression checks for the SQL shape; the real matching and lease
// history cases are exercised against the disposable Postgres fixture.
test("MGT-139: Taiwan local mobile representation is included only in the phone predicate", async () => {
  const { GLOBAL_SEARCH_SQL, GLOBAL_SEARCH_PHONE_SQL } = await import("./b074-global-search");
  assert.match(GLOBAL_SEARCH_PHONE_SQL, /regexp_replace\(regexp_replace\(c\.phone_e164,[^\n]+\), '\^8869', '09'\) LIKE \$4/);
  assert.doesNotMatch(GLOBAL_SEARCH_SQL.tenants, /phone_e164/);
});
test("MGT-139: active lease end date aggregation filters before indexing", async () => {
  const { GLOBAL_SEARCH_SQL } = await import("./b074-global-search");
  assert.match(GLOBAL_SEARCH_SQL.tenants, /array_agg\(h\.end_date ORDER BY h\.created_at DESC,h\.id DESC\) FILTER \(WHERE h\.status='active'\)/);
});

test("MGT-139: search lane matches approved zh-TW frames and omits unapproved English count", async () => {
  const { globalSearchCopy } = await import("../i18n/lanes/brand-v3-global-search");
  const zh = globalSearchCopy("zh-TW");
  assert.deepEqual([
    zh.managerPlaceholder, zh.privatePlaceholder, zh.properties, zh.endDate("2027-04-30"),
    zh.rooms(6), zh.propertyCount(2), zh.more(8, "租客"), zh.noResult, zh.noResultHint,
    zh.error, zh.clearSearch, zh.retry, zh.close, zh.archived,
  ], [
    "搜尋租客、單位、電話", "搜尋姓名、單位", "單位與物件", "租約到 2027-04-30",
    "6 間", "2 個物件", "查看全部 8 筆租客", "找不到符合的結果", "換個關鍵字，或清除搜尋看全部。",
    "目前無法載入，請再試一次。", "清除搜尋", "再試一次", "關閉", "封存",
  ]);
  const en = globalSearchCopy("en");
  assert.equal(en.propertyCount(2), null);
  assert.equal(en.endDate("2027-04-30"), "Lease ends 2027-04-30");
  assert.equal(en.rooms(6), "6 rooms");
  assert.equal(en.more(8, "Tenants"), "See all 8 items");
});

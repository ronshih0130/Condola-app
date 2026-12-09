import assert from "node:assert/strict";
import test from "node:test";
import { handoffContent, handoffLiffUrl, type HandoffContext } from "./line/handoff-pushes";
import { handoffReturnPath } from "./line/handoff-return";
import { b120Copy } from "../i18n/b120-handoff";
import { eventSentence } from "./b129-email-copy";

const id = "11111111-1111-4111-8111-111111111111";
const destination = `/t/lease?caseId=${id}&versionId=${id}`;
const ctx: HandoffContext = {
 kind: "esign_sign_requested", persona: "tenant", contactId: id, claimId: id, notificationId: id,
 channelId: id, linkId: id, liffId: "synthetic", email: null, locale: "zh-TW",
 company: "測試公司", vars: { property: "測試物件", date: "2026-12-24" }, destination,
};
test("B-120b / PR-081: Round 18 exact LINE copy, date and CTA; no B129 Email sentence", () => {
 assert.deepEqual(handoffContent(ctx), { text: "測試公司邀請你簽署測試物件的租約，簽署期限為 12/24（四）。", path: destination });
 assert.equal(b120Copy.open, "開啟租多啦");
 assert.equal(eventSentence(ctx.kind, ctx.locale, ctx.vars), null);
 assert.equal(new URL(handoffLiffUrl("123456-synthetic", id, destination, "tenant", "unified")).searchParams.get("next"), destination);
 const owner = `/o/leases/${id}/esign?caseId=${id}&versionId=${id}`;
 assert.equal(handoffContent({...ctx, persona:"owner", destination:owner})?.path,owner);
 assert.equal(handoffReturnPath("tenant",owner),null);
 assert.equal(handoffReturnPath("owner",destination),null);
 assert.equal(handoffReturnPath("tenant",destination+"&versionId="+id),null);
 for (const bad of [{...ctx, locale:"en"}, {...ctx,persona:"staff" as const}, {...ctx, vars:{...ctx.vars,date:"2026-02-30"}},
  {...ctx,vars:{...ctx.vars,property:""}}, {...ctx, destination:destination+"&next=evil"}]) assert.equal(handoffContent(bad),null);
});

import { Client } from "pg";
import { runHandoffPushes } from "./line/handoff-pushes";
import { createCapturedLineTransport } from "./line/transport";

for (const scenario of ["platform-off", "no-link", "no-resolver"] as const) test(`B-120b: ${scenario} never requests B120 Email`, async t => {
 let withheld = 0, emails = 0, resolved = 0;
 const context = scenario === "no-link" ? {...ctx,linkId:null} : {...ctx,liffId:"123456-synthetic"};
 t.mock.method(Client.prototype,"connect",async()=>undefined);
 t.mock.method(Client.prototype,"end",async()=>undefined);
 t.mock.method(Client.prototype,"query",async (query:string)=> {
  if(query.includes("app.b120_email(")) emails++;
  if(query.includes("app.b120_withhold")) withheld++;
  return {rows:query.includes("app.b120_pending")?[{claim_id:id,recipient_id:id}]
   :query.includes("app.b120_context")?[{context}]
   :query.includes("app.b129_handoff_labels")?[{name:"測試"}]:[],rowCount:1};
 });
 t.mock.method(globalThis,"fetch",()=>{throw new Error("No real network")});
 const transport=createCapturedLineTransport({mode:"accepted"});
 const result=await runHandoffPushes(id,{transport,resolveRecipient:async()=>{resolved++;return null},
  env:{BRAND_V2:"true",LINE_PLATFORM_ENABLED:String(scenario!=="platform-off"),LINE_PUSH_QUOTA_GUARD:"true"}});
 assert.deepEqual(result,[{claimId:id,status:"withheld"}]);
 assert.equal(transport.calls.length,0);assert.equal(withheld,1);assert.equal(emails,0);
 assert.equal(resolved,scenario==="no-resolver"?1:0);
});

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
test("B-120b: replacement SQL pins every prior body; private helpers are ungranted", () => {
 const file="20261222090000_b120b_signer_line.sql";
 const sql=readFileSync("supabase/migrations/"+file,"utf8");
 const definitions=new Map<string,string>();
 const pattern=/CREATE (?:OR REPLACE )?FUNCTION (app\.\w+)\([\s\S]*?\bAS\s+(\$[\w]*\$)([\s\S]*?)\2/gi;
 for(const prior of readdirSync("supabase/migrations").sort().filter(f=>f<file)) {
  for(const m of readFileSync("supabase/migrations/"+prior,"utf8").matchAll(pattern)) definitions.set(m[1],m[3]);
 }
 const replaced=[...sql.matchAll(/CREATE OR REPLACE FUNCTION (app\.\w+)\(/g)].map(m=>m[1]);
 assert.equal(replaced.length,6);
 for(const name of replaced) {
  const body=definitions.get(name);assert.ok(body,name);
  assert.ok(sql.slice(0,sql.indexOf("CREATE TEMP TABLE")).includes(createHash("md5").update(body).digest("hex")),name);
 }
 assert.match(sql,/REVOKE ALL ON FUNCTION app\.b120_esign_eligible\(uuid,uuid,boolean\) FROM PUBLIC,anon,authenticated,service_role/);
 assert.match(sql,/REVOKE ALL ON FUNCTION app\.b120_esign_source_hook\(\) FROM PUBLIC,anon,authenticated,service_role/);
});

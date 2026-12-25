import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { Client } from "pg";
import { b120Copy, b120Message, renderB120Copy } from "../i18n/b120-handoff";
import { renderToStaticMarkup } from "react-dom/server";
import { NotificationListV3 } from "../components/v3/notifications/notifications";
import { sessionLanding } from "./b064-notification-landing";
import type { CenterOpened } from "./notification-center";
import type { Session } from "./types";
import { handoffContent, handoffLiffUrl, runHandoffPushes, type HandoffContext } from "./line/handoff-pushes";
import { openButtonMessage } from "./line/open-button";
import { handoffReturnPath } from "./line/handoff-return";
import { returnPath } from "./line/login-token";
import { createCapturedLineTransport } from "./line/transport";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { legacyLineAllowed } from "./line/handoff-policy";
import { pushText } from "./test-line-text";

const id = "11111111-1111-4111-8111-111111111111";
const ctx: HandoffContext = { kind: "handover_published", persona: "tenant", contactId: id, claimId: id,
 notificationId: id, channelId: null, linkId: null, liffId: null, email: "synthetic@example.invalid", locale: "zh-TW",
 name: "測試收件人", company: "測試公司", vars: { phase: "move_in" }, destination: `/t/handover/${id}?phase=move_in&version=${id}` };
const sql = readFileSync("supabase/migrations/20261124160000_b120_handoff_notifications.sql", "utf8");

// TEN-53-AC7 / PLT-55-AC1: the visit migration runs after payment results and replaces whole functions.
test("B-137 visit handoff keeps payment results alongside tenant visit questions", () => {
 const payment = readFileSync("supabase/migrations/20261231200000_payment_rejected_line.sql", "utf8");
 const visit = readFileSync("supabase/migrations/20261231202000_b120_visit_handoff.sql", "utf8");
 function kinds(source: string) {
  const check = source.match(/ADD CONSTRAINT b120_handoff_events_kind_check\b[^;]+/i);
  assert.ok(check);
  return new Set([...check[0].matchAll(/'(\w+)'/g)].map(m => m[1]));
 }
 assert.deepEqual(kinds(visit), new Set([...kinds(payment), "visit_proposed"]));
 function body(name: string) {
  const definition = visit.split("CREATE OR REPLACE FUNCTION app.b120_" + name + "(")[1];
  assert.ok(definition, name);
  return definition.split("END $$;")[0];
 }
 const emit = body("emit");
 assert.match(emit, /WHEN s\.status='rejected' THEN 'payment_rejected' ELSE 'payment_confirmed'/);
 assert.match(emit, /WHEN k IN \([^)]*'payment_rejected'[^)]*\) THEN 'handoff_result'/);
 assert.match(emit, /k:='visit_proposed'/);
 for (const name of ["recipient_current", "deliverable", "context"]) {
  const fn = body(name);
  for (const kind of ["payment_confirmed", "payment_rejected", "visit_proposed"])
   assert.ok(fn.includes("e.kind='" + kind + "' THEN"), name + " missing " + kind);
 }
 const english = body("deliverable").split("locale IS NOT DISTINCT FROM 'en'")[1]?.split("THEN RETURN false")[0];
 assert.ok(english);
 assert.match(english, /r\.persona='tenant' AND e\.kind IN \('payment_confirmed','payment_rejected'\)/);
 assert.match(english, /e\.kind IN \('visit_proposed','dispatch_assigned','vendor_time_confirmed'\)/);
 assert.match(body("context"), /IF locale IS DISTINCT FROM 'zh-TW' THEN email:=NULL/);
});

// The original 20261124 body kept the v3 rollout gate; B120-F1 (20261229090000_b120_f1_bell_center.sql)
// supersedes it so the bell follows notification_center_v2 only (see b120-f1-bell-center.integration.test.ts).
test("PLT-55 regression: original bell producer writes only owned rows (rollout gate superseded by B120-F1)", () => {
 const bell = sql.split("CREATE FUNCTION app.b120_bell_emit(")[1].split("END $$;")[0];
 assert.match(bell, /NOT app\.b120_flag\(p_org,'handoff_notifications_v3'\)/);
 assert.match(bell, /app\.b120_brand\(p_org,p_env_v2\) IS NOT TRUE/);
 for (const insert of bell.matchAll(/INSERT INTO app\.b028_center_events\(([^)]+)\)/g))
  assert.ok(insert[1].split(',').includes('b120_event_id'), 'every B120 bell insert owns its source');
 for (const insert of bell.matchAll(/INSERT INTO app\.b028_center_recipients\(([^)]+)\)/g))
  assert.ok(insert[1].split(',').includes('b120_recipient_id'), 'every B120 bell recipient owns its source');
 assert.doesNotMatch(bell, /(?:UPDATE|DELETE FROM) app\.b028_center_/);
 assert.match(bell, /ON CONFLICT \(org_id,b120_event_id\) DO NOTHING/);
});

test("PLT-55 amendments 5/6: legacy job uniqueness survives alongside B120 event dedupe", () => {
 assert.match(sql, /CREATE UNIQUE INDEX b120_center_legacy_job_once ON app\.b028_center_events\(org_id,job_id\) WHERE b120_event_id IS NULL/);
 assert.match(sql, /CREATE UNIQUE INDEX b120_center_dispatch_once ON app\.b028_center_events\(org_id,job_id\) WHERE b120_dispatch_owned/);
 assert.match(sql, /b120_dispatch_owned boolean NOT NULL DEFAULT false/);
});

test("PLT-55 AC3 amendment 10: only approved copy, formal R16, gaps and en fail closed", () => {
 assert.equal(renderB120Copy("tenant_joined", "zh-TW", { tenant: "測試租客" }), "測試租客已加入");
 assert.equal(renderB120Copy("owner_joined", "zh-TW", { owner: "測試屋主" }), "測試屋主已加入");
 assert.equal(renderB120Copy("payment_report_edited", "zh-TW", {}), "租客已修改回報");
 assert.equal(renderB120Copy("payment_report_withdrawn", "zh-TW", {}), "租客已撤回回報");
 assert.equal(handoffContent(ctx)?.text, "測試公司已留下入住點交紀錄，請查看。");
 for (const kind of ["payment_rejected", "visit_agreed", "esign_sign_requested", "payment_report_submitted", "rent_due", "ticket_status", "approval_reminder_24h", "rescheduled"])
  assert.equal(renderB120Copy(kind, "zh-TW", {}), null, kind);
 for (const kind of Object.keys(b120Copy)) assert.equal(renderB120Copy(kind, "en", {}), null);
 assert.equal(renderB120Copy("handover_published", "zh-TW", { company: "x" }), null);
 assert.equal(renderB120Copy("tenant_joined", "zh-TW", { tenant: "x\nextra" }), null);
});

test("PLT-55 AC3: EN LINE handoff button is Open Condola on line 2", () => {
 const url = "https://example.invalid/t/repairs";
 assert.equal(pushText(openButtonMessage("Example sentence.", "en", url)).split("\n")[1], "Open Condola");
 assert.equal(pushText(openButtonMessage("測試句子。", "zh-TW", url)).split("\n")[1], "開啟租多啦");
});

// Hub #509 EN copy + F15 / TEN-56-AC11: the item is the approved category, never the ticket title.
for (const [kind, persona, destination, sentence] of [
 ["visit_proposed", "tenant", `/t/repair?id=${id}`, `Example Co's technician would like to come on December 20 at 14:00 to handle "漏水". Please confirm whether that works for you.`],
 ["dispatch_assigned", "vendor", "/v/synthetic", "Example Co has assigned you a repair job: Oak House · 漏水."],
 ["vendor_time_confirmed", "vendor", "/v/synthetic", "The arrival time for Oak House, December 20 at 14:00, is confirmed."],
 ["visit_agreed", "tenant", `/t/repair?id=${id}`, "The arrival time for Oak House, December 20 at 14:00, is confirmed."],
 ["visit_agreed_in_slots", "tenant", `/t/repair?id=${id}`, "The arrival time for Oak House, December 20 at 14:00, is confirmed."],
] as const) test(`PLT-55 AC3: ${kind} full EN LINE text`, () => {
 const content = handoffContent({ ...ctx, kind, persona, destination, locale: "en", company: "Example Co",
  vars: { date: "2026-12-20", time: "14:00", property: "Oak House", item: "Leaking tap", repair_category: "plumbing" } });
 assert.ok(content);
 const url = `https://example.invalid${destination}`;
 assert.equal(pushText(openButtonMessage(content.text, "en", url)), `${sentence}\nOpen Condola\n${url}`);
});
for (const kind of ["visit_proposed", "dispatch_assigned"]) test(`F15: ${kind} EN LINE cannot fall back to a repair title`, () => {
 const vars = { date: "2026-12-20", time: "14:00", property: "Oak House", item: "Private title", repair_label: "Injected label" };
 const input = { ...ctx, kind, locale: "en", vars };
 assert.equal(handoffContent(input), null);
 assert.equal(handoffContent({ ...input, vars: { ...vars, repair_category: "unknown" } }), null);
});
test("PLT-55 AC3: handover without EN still fails closed", () => {
 assert.equal(handoffContent({ ...ctx, locale: "en" }), null);
});

test("PLT-55 AC3 target survives LIFF; persona, duplicate query and redirect forgery denied", () => {
 const target = ctx.destination;
 assert.equal(handoffReturnPath("tenant", target), target);
 assert.equal(returnPath("tenant", target), target);
 assert.equal(new URL(handoffLiffUrl("test-liff", id, target)).searchParams.get("next"), target);
 for (const bad of ["//evil.test", "/t/pay?next=https://evil.test", target+"&version="+id, target+"#https://evil.test", target.replace("/t/", "/o/"), target+"&org="+id])
  assert.equal(handoffReturnPath("tenant", bad), null, bad);
 assert.equal(handoffReturnPath("owner", target), null);
});

function mockDb(t: TestContext, answer: (sql: string, args: unknown[]) => unknown[], scope: HandoffContext = ctx) {
 t.mock.method(Client.prototype, "connect", async () => undefined);
 t.mock.method(Client.prototype, "end", async () => undefined);
 t.mock.method(Client.prototype, "query", async (query: string, args: unknown[] = []) => ({ rows: query.includes("app.b129_handoff_labels") ? [{ name: "測試收件人" }] : query.includes("app.f14_email_fallback_scope") ? [{ kind: scope.kind, personas: [scope.persona] }] : answer(query, args), rowCount: 1 }));
 t.mock.method(globalThis, "fetch", () => { throw new Error("B120 unexpected network"); });
}

test("PLT-55 AC2/5 amendment 6: flag OFF has zero LINE/resolver/Email calls", async t => {
 mockDb(t, () => []);
 const line = createCapturedLineTransport({ mode: "accepted" }); let resolved = 0;
 const result = await runHandoffPushes(id, { transport: line, resolveRecipient: async () => { resolved++; return null; }, env: { BRAND_V2: "true" } });
 assert.deepEqual(result, []); assert.equal(line.calls.length, 0); assert.equal(resolved, 0);
 const email = createCaptureAdapter("email"); assert.equal(await runDeliveryAttempts(id, email, 1), 0); assert.equal(email.captures.length, 0);
});
for (const env of [{ BRAND_V2: "true", LINE_PLATFORM_ENABLED: "false" }, { BRAND_V2: "true", LINE_PLATFORM_ENABLED: "true" }]) {
 test(`PLT-55 AC2 amendment 13: LINE ${env.LINE_PLATFORM_ENABLED}, no link -> direct B028 Email`, async t => {
  let emails = 0;
  mockDb(t, query => {
   if (query.includes("app.f14_b120_pending")) return [{ claim_id: id, recipient_id: id, kind: "handover_published", persona: "tenant" }];
   if (query.includes("app.b120_context")) return [{ context: ctx }];
   if (query.includes("app.b120_email(")) emails++;
   return [];
  });
  const line = createCapturedLineTransport({ mode: "accepted" });
  await runHandoffPushes(id, { transport: line, resolveRecipient: async () => { throw new Error("no link"); }, env });
  assert.equal(emails, 1); assert.equal(line.calls.length, 0);
 });
}
for (const result of ["failed", "unknown"] as const) test(`PLT-55 AC6 amendment 3: ${result} Email makes exactly one provider call`, async t => {
 let claimed = false, started = false;
 mockDb(t, query => {
  if (query.includes("app.b028_delivery_claim")) { if (claimed) return []; claimed = true; return [{ attempt_id: id, token: "synthetic", source_kind: "b120_handoff", source_id: id, recipient_key: "handoff:"+id, attempt: 1 }]; }
  if (query.includes("app.b120_email_start")) { assert.equal(started, false); started = true; return [{ context: ctx }]; }
  return [];
 });
 let calls = 0;
 const adapter = { channel: "email" as const, async deliver() { assert.equal(started, true); calls++; return { result }; } };
 await runDeliveryAttempts(id, adapter, 3); await runDeliveryAttempts(id, adapter, 3);
 assert.equal(calls, 1);
});
test("PLT-55 AC2: revoked provider-start returns zero Email calls", async t => {
 mockDb(t, query => query.includes("app.b028_delivery_claim") ? [{ attempt_id: id, token: "synthetic", source_kind: "b120_handoff", source_id: id, recipient_key: "handoff:"+id, attempt: 1 }] : query.includes("app.b120_email_start") ? [{ context: null }] : []);
 const adapter = createCaptureAdapter("email"); await runDeliveryAttempts(id, adapter, 1);
 assert.equal(adapter.captures.length, 0);
});
test("amendment 1: brand lookup failure never assumes v2", async t => {
 mockDb(t, query => { if (query.includes("app.b120_brand")) throw new Error("unavailable"); return []; });
 assert.equal(await legacyLineAllowed(id, { BRAND_V2: "true" }), false);
});
test("PLT-55 migration guardrails: savepoints, source whitelists, live, one-attempt, actor, scoped staff", () => {
 assert.match(sql, /EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_source_skip sqlstate=%',SQLSTATE/);
 assert.match(sql, /o.environment='live' AND o.live_org_id IS NULL/);
 assert.match(sql, /app\.b059_flag_on\(p_org\)/);
 assert.match(sql, /app\.b017_effective\(m.org_id,m.user_id\)/);
 assert.match(sql, /NOT app\.b056_member_paused\(m.org_id,m.user_id\)/);
 assert.match(sql, /m.user_id IS DISTINCT FROM actor/);
 assert.match(sql, /b120_provider_started_at IS NOT NULL/);
 assert.match(sql, /p_result='failed'[\s\S]*source_kind='b120_handoff'/);
 assert.doesNotMatch(sql, /CREATE (?:OR REPLACE )?FUNCTION app\.(?:b001|esign)/);
 assert.doesNotMatch(sql, /CREATE TRIGGER b120.*ON app\.b095_time_agreements/);
 assert.match(sql, /CREATE TRIGGER b120_binding AFTER INSERT ON app.unit_bindings/);
 assert.match(sql, /CREATE TRIGGER b120_invitation AFTER INSERT OR UPDATE OF status ON public.invitations/);
});

test('PLT-55 bell is separate from outbound admission and preserves the old Email lanes',()=>{
 const emit=sql.split('CREATE FUNCTION app.b120_emit(')[1].split('END $$;')[0];
 assert.match(emit,/app\.b120_flag\(p_org,'notification_center_v2'\)/);
 assert.match(emit,/WHERE r.event_id=e AND app\.b120_enabled\(p_org,p_env_v2\)/);
 assert.match(emit,/PERFORM app\.b120_bell_emit/);
 const claim=sql.split('CREATE OR REPLACE FUNCTION app.b028_delivery_claim(')[1].split('END $$;')[0];
 assert.doesNotMatch(claim,/a.source_kind='b028_event' AND app\.b120_legacy_allowed/);
 assert.match(claim,/a.source_kind='line_notification' AND app\.b120_legacy_allowed/);
 assert.match(sql,/CREATE FUNCTION app\.b120_flag/,'own registry: the B028 helper rejects foreign flag keys');
});

test('PLT-55 B064: approved sentence renders; handover open selects its phase and version',async()=>{
 const title=b120Message('handover_published','zh-TW',{company:'測試公司',phase:'move_out'});assert.ok(title);
 const opened:CenterOpened={item:{recipient_id:id,kind:'handover_published',occurred_at:'2026-11-24T12:00:00Z',read_at:null,place:'測試物件',unit_label:null,org_timezone:'Asia/Taipei',title},destination:{kind:'handover_out',ref:id,lease:id,unit:null,room:null,property:null,month:null}};
 const html=renderToStaticMarkup(NotificationListV3({page:{items:[opened.item],continuation:null},locale:'zh-TW',party:'t',action:'/t/notifications/open',now:new Date('2026-11-24T12:01:00Z'),empty:null}));
 assert.ok(html.includes('測試公司已留下退租點交紀錄，請查看。'));assert.ok(!html.includes('{phase}'));
 const landing=await sessionLanding({kind:'tenant',leaseId:id} as Session,opened,{billCursor:async()=>{throw new Error('not a money destination');}});
 const target=new URL(landing.location,'https://example.invalid');assert.equal(target.pathname,`/t/handover/${id}`);assert.equal(target.searchParams.get('phase'),'move_out');assert.equal(target.searchParams.get('version'),id);
 assert.equal(b120Message('handover_published','en',{company:'Synthetic',phase:'move_out'}),null);
});

// Binding code-review-r1 B2: hashes are computed from exact dollar-quoted prosrc, not trimmed SQL.
test("PLT-55 B2: every replaced function has its latest-source md5 preflight", () => {
 const definitions = new Map<string, string>();
 const pattern = /CREATE (?:OR REPLACE )?FUNCTION (app\.\w+)\([\s\S]*?\bAS\s+(\$[\w]*\$)([\s\S]*?)\2/gi;
 for (const file of readdirSync("supabase/migrations").sort().filter(f => f < "20261124160000")) {
  for (const match of readFileSync("supabase/migrations/"+file,"utf8").matchAll(pattern)) definitions.set(match[1],match[3]);
 }
 const replaced = [...sql.matchAll(/CREATE OR REPLACE FUNCTION (app\.\w+)\(/g)].map(m=>m[1]);
 assert.equal(replaced.length,12);
 for (const name of replaced) {
  const body=definitions.get(name);assert.ok(body,name);
  const hash=createHash("md5").update(body).digest("hex");
  assert.ok(sql.slice(0,sql.indexOf("INSERT INTO public.platform_settings")).includes(hash),name+" preflight "+hash);
 }
 for (const constraint of ["b028_center_events_kind_check","b017_center_exact_source","b028_center_events_org_id_job_id_key"])
  assert.match(sql.slice(0,sql.indexOf("INSERT INTO public.platform_settings")),new RegExp("c.conname='"+constraint+"'"));
});

test("PLT-55 B3: browser allowlist exactly matches server handoff destinations", () => {
 const source=readFileSync("public/line-bootstrap.js","utf8");
 const browser=runInNewContext(source.slice(0,source.indexOf("(async function"))+";handoffReturnPath",{URLSearchParams});
 const paths=[ctx.destination,`/t/pay?lease=${id}&payment=${id}&month=2026-11`,`/t/pay?lease=${id}&via=n&invoice=${id}`,`/o?property=${id}&ticket=${id}&version=${id}`,`/t/repair?id=${id}`,`/o?payment=${id}`];
 for (const persona of ["tenant","owner","vendor"] as const) for (const path of paths) {
  for (const value of [path,path+"&next=/evil",path+"#x",path+"?x",path+"&version="+id,path+"&id="+id,path.replace(id,"%31"),"//evil.test",path.replace("2026-11","2026-13")])
   assert.equal(browser(persona,value),handoffReturnPath(persona,value),persona+" "+value);
 }
});

for (const reason of ["locale", "email", "legacy"] as const) test(`PLT-55 S2: ${reason} denial closes attempt and advances queue`, async t => {
 const denied="22222222-2222-4222-8222-222222222222";
 let claimed=0;const closed:unknown[][]=[];
 mockDb(t,(query,args)=>{
  if(query.includes("app.b028_delivery_claim")) {
   claimed++;if(claimed>2)return [];
   return [{attempt_id:claimed===1?denied:id,token:"synthetic",source_kind:claimed===1&&reason!=="legacy"?"b120_handoff":"b028_event",source_id:id,recipient_key:"tenant:"+id,attempt:1}];
  }
  if(query.includes("app.b120_legacy_email_allowed"))return [{ok:args[1]!==denied}];
  if(query.includes("app.b120_email_start"))return [{context:reason==="locale"?null:{...ctx,email:null}}];
  if(query.includes("app.b120_email_cancel"))closed.push(args);
  return [];
 });
 const adapter=createCaptureAdapter("email");
 assert.equal(await runDeliveryAttempts(id,adapter,3),1);
 assert.equal(adapter.captures.length,1);assert.equal(adapter.captures[0].attemptId,id);
 assert.equal(closed.length,1);assert.equal(closed[0][1],denied);
});

for(const [what,target] of [['approval',`/o?property=${id}&ticket=${id}&version=${id}`],['payment',`/o?payment=${id}`]]) test(`PLT-55 B3: owner LIFF navigates its exact ${what} and preserves next across login`,async()=>{
 for(const loggedIn of [true,false]) {
  const navigations:string[]=[],redirects:string[]=[];
  const config={persona:'owner',purpose:'login',orgId:id,liffId:'synthetic',csrf:'synthetic',returnPath:target};
  await runInNewContext(readFileSync('public/line-bootstrap.js','utf8'),{
   URLSearchParams,document:{getElementById:()=>({textContent:JSON.stringify(config)}),querySelectorAll:()=>[]},
   window:{liff:{init:async()=>undefined,isLoggedIn:()=>loggedIn,getIDToken:()=> 'synthetic',login:({redirectUri}:{redirectUri:string})=>redirects.push(redirectUri)}},
   history:{replaceState:()=>undefined},location:{pathname:'/o/liff',origin:'https://example.invalid',assign:(path:string)=>navigations.push(path)},
   fetch:async(path:string)=>({ok:true,json:async()=>path==='/api/line/flows'?{flow:'synthetic'}:{next:target}}),
  });
  assert.deepEqual(navigations,loggedIn?[target]:[]);
  if(!loggedIn)assert.equal(new URL(redirects[0]).searchParams.get('next'),target);
 }
});

test('PLT-55 S1/S5: hook rejects before savepoint and vendor lookup binds current source job',()=>{
 const hook=sql.split('CREATE FUNCTION app.b120_source_hook()')[1].split('END $$;')[0];
 assert.ok(hook.indexOf('app.b120_brand')<hook.indexOf('\n BEGIN\n'));
 const context=sql.split('CREATE FUNCTION app.b120_context(')[1].split('END $$;')[0];
 const vendor=context.slice(context.indexOf('SELECT j.id,secret.token'),context.indexOf('IF s.token IS NULL'));
 for(const expected of ["j.id=e.source_id","j.expires_at>clock_timestamp()","j.scope='case_collaboration'","a.repair_vendor_job_id=j.id"]) assert.ok(vendor.includes(expected),expected);
 assert.doesNotMatch(context,/b010_owner|b028_owner/);
});

test('PLT-55 r2 S1: consent wraps exactly one allowed persona destination', () => {
 const source=readFileSync('public/line-bootstrap.js','utf8');
 const browser=runInNewContext(source.slice(0,source.indexOf('(async function'))+';handoffReturnPath',{URLSearchParams});
 for(const [persona,path] of [['tenant',ctx.destination],['tenant',`/t/pay?lease=${id}&payment=${id}&month=2026-11`],['tenant',`/t/pay?lease=${id}&via=n&invoice=${id}`],['owner',`/o?property=${id}&ticket=${id}&version=${id}`],['owner',`/o?payment=${id}`],['tenant',`/t/repair?id=${id}`]]) {
  const wrapper='/consent/portal?next='+encodeURIComponent(path);
  assert.equal(browser(persona,wrapper),wrapper);
  for(const bad of [wrapper+'&extra=1',wrapper+'&next='+encodeURIComponent(path),wrapper+'#x',
   '/consent/portal?next='+encodeURIComponent(wrapper),'/consent/portal?next='+encodeURIComponent(encodeURIComponent(path)),
   '/consent/portal?next='+encodeURIComponent(path+'&next=/evil'),'/consent/portal?next=%ZZ',
   '/consent/portal?next='+encodeURIComponent('//evil.test'),'/consent/portal?next='+encodeURIComponent(path+'\\x')])
   assert.equal(browser(persona,bad),null,bad);
  assert.equal(browser('vendor',wrapper),null);
 }
});

test('PLT-55 r2 S3: legacy owner re-entry keeps its path without org or next',async()=>{
 for(const returnPath of [undefined,'/o?next=//evil.test']) {
  const redirects:string[]=[];
  await runInNewContext(readFileSync('public/line-bootstrap.js','utf8'),{
   URLSearchParams,document:{getElementById:()=>({textContent:JSON.stringify({persona:'owner',orgId:id,liffId:'synthetic',returnPath})}),querySelectorAll:()=>[]},
   window:{liff:{init:async()=>undefined,isLoggedIn:()=>false,login:({redirectUri}:{redirectUri:string})=>redirects.push(redirectUri)}},
   history:{replaceState:()=>undefined},location:{pathname:'/o/liff',origin:'https://example.invalid'},
   fetch:()=>{throw new Error('unexpected network');},
  });
  assert.deepEqual(redirects,['https://example.invalid/o/liff']);
 }
});

test('PLT-55 r2 N1: withheld worker results are closed durably',async t=>{
 let pending=true,closed=0;
 mockDb(t,query=>{
  if(query.includes('app.f14_b120_pending'))return pending?[{claim_id:id,recipient_id:id,kind:'payment_confirmed',persona:'tenant'}]:[];
  if(query.includes('app.b120_context'))return [{context:null}];
  if(query.includes('app.b120_withhold')){pending=false;closed++;}
  return [];
 });
 const transport=createCapturedLineTransport({mode:'accepted'});
 const deps={transport,resolveRecipient:async()=>null,env:{BRAND_V2:'true'}};
 assert.deepEqual(await runHandoffPushes(id,deps),[{claimId:id,status:'withheld'}]);
 assert.deepEqual(await runHandoffPushes(id,deps),[]);
 assert.equal(closed,1);assert.equal(transport.calls.length,0);
});

test('F15 repair free text withheld closes LINE and Email without retry', async t => {
 // Approval is in-app only under F14. A tenant visit reaches the actual F15 renderer.
 const repair = { ...ctx, kind: 'visit_proposed',
  vars: { date: '2026-12-19', time: '14:00', item: 'Synthetic private title' },
  destination: '/t/repair?id=' + id };
 let pending = true, claimed = false;
 const reasons: unknown[] = [];
 mockDb(t, (query, args) => {
  if (query.includes('app.f14_b120_pending')) return pending ? [{claim_id:id,recipient_id:id,kind:repair.kind,persona:repair.persona}] : [];
  if (query.includes('app.b120_context')) return [{context:repair}];
  if (query.includes('app.b120_withhold')) { pending=false; reasons.push(args[3]); }
  if (query.includes('app.b028_delivery_claim')) {
   if (claimed) return [];
   claimed=true;
   return [{attempt_id:id,token:'synthetic',source_kind:'b120_handoff',source_id:id,recipient_key:'handoff:'+id,attempt:1}];
  }
  if (query.includes('app.b120_email_start')) return [{context:repair}];
  if (query.includes('app.b120_email_cancel')) reasons.push(args[3]);
  return [];
 }, repair);
 const transport=createCapturedLineTransport({mode:'accepted'});
 const deps={transport,resolveRecipient:async()=>null,env:{BRAND_V2:'true'}};
 assert.deepEqual(await runHandoffPushes(id,deps),[{claimId:id,status:'withheld'}]);
 assert.deepEqual(await runHandoffPushes(id,deps),[]);
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(id,email,1,{env:deps.env});
 await runDeliveryAttempts(id,email,1,{env:deps.env});
 assert.deepEqual(reasons,['f15_free_text_withheld','f15_free_text_withheld']);
 assert.equal(transport.calls.length,0);
 assert.equal(email.captures.length,0);
});

// F15 reason precedence: other invalid context keeps the B120 context-unavailable reason,
// even when the same repair event also lacks a controlled category.
for (const { label, vendorLink = true, overrides, lineReason, emailReason } of [
 { label: 'missing Email address', overrides: { email: null }, lineReason: 'f15_free_text_withheld', emailReason: 'b120_context_unavailable' },
 { label: 'invalid date', overrides: { vars: { date: 'invalid' } }, lineReason: 'b120_context_unavailable', emailReason: 'b120_context_unavailable' },
 { label: 'invalid destination', overrides: { destination: '/invalid' }, lineReason: 'b120_context_unavailable', emailReason: 'b120_context_unavailable' },
 { label: 'missing category only', overrides: {}, lineReason: 'f15_free_text_withheld', emailReason: 'f15_free_text_withheld' },
 // VEN-01: complete, but the company's vendor_link is not in effect.
 { label: 'vendor_link not in effect', vendorLink: false, overrides: { vars: { date: '2026-12-19', repair_category: '漏水' } }, lineReason: 'b120_context_unavailable', emailReason: 'b120_context_unavailable' },
] satisfies { label: string; vendorLink?: boolean; overrides: Partial<HandoffContext>; lineReason: string; emailReason: string }[]) {
 test(`F15 repair withholding reason: ${label}`, async t => {
  const repair: HandoffContext = { ...ctx, kind: 'vendor_case_reopened', persona: 'vendor',
   vars: { date: '2026-12-19' }, destination: '/v/synthetic', ...overrides };
  const lineReasons: unknown[] = [], emailReasons: unknown[] = [];
  mockDb(t, (query, args) => {
   if (query.includes('app.f14_b120_pending')) return [{claim_id:id,recipient_id:id,kind:repair.kind,persona:repair.persona}];
   if (query.includes('AS vendor_link')) return [{feature_flags:{vendor_link:vendorLink},vendor_link:{enabled:true,allowed_org_ids:[id]}}];
   if (query.includes('app.b120_context')) return [{context:repair}];
   if (query.includes('app.b120_withhold')) lineReasons.push(args[3] ?? 'b120_context_unavailable');
   if (query.includes('app.b028_delivery_claim')) return [{attempt_id:id,token:'synthetic',source_kind:'b120_handoff',source_id:id,recipient_key:'handoff:'+id,attempt:1}];
   if (query.includes('app.b120_email_start')) return [{context:repair}];
   if (query.includes('app.b120_email_cancel')) emailReasons.push(args[3]);
   return [];
  }, repair);
  const transport = createCapturedLineTransport({mode:'accepted'});
  const env = {BRAND_V2:'true'};
  assert.deepEqual(await runHandoffPushes(id,{transport,resolveRecipient:async()=>null,env}),[{claimId:id,status:'withheld'}]);
  const email = createCaptureAdapter('email');
  await runDeliveryAttempts(id,email,1,{env});
  assert.deepEqual(lineReasons,[lineReason]);
  assert.deepEqual(emailReasons,[emailReason]);
  assert.equal(transport.calls.length,0);
  assert.equal(email.captures.length,0);
 });
}

// Spec-Change: PLT-57-AC1/2/4, Round 26 hub #110. R8 transport now receives the complete Email.
test('PLT-57 B120 capture has subject, greeting, exact target, shared sentence and footer', async t => {
 let claimed=false;
 mockDb(t,query=>{
  if(query.includes('app.b028_delivery_claim')) {if(claimed)return [];claimed=true;return [{attempt_id:id,token:'synthetic',source_kind:'b120_handoff',source_id:id,recipient_key:'handoff:'+id,attempt:1}];}
  if(query.includes('app.b120_email_start'))return [{context:ctx}];
  return [];
 });
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(id,email,1,{origin:'https://app.condola.app'});
 assert.equal(email.captures.length,1);
 const mail=email.captures[0].message!;
 assert.equal(mail.subject,'租多啦｜點交紀錄待你查看');
 assert.ok(mail.text.startsWith('測試收件人你好：\n\n測試公司已留下入住點交紀錄，請查看。'));
 assert.ok(mail.html?.includes('https://app.condola.app/t/handover/'));
 assert.ok(mail.text.includes('此信由租多啦代測試公司寄出。'));
});
for(const signing of [false,true])test(`PLT-57/AC11 invitation worker pending-signing=${signing} never double sends`,async t=>{
 let claimed=false;
 mockDb(t,query=>{
  if(query.includes('app.b028_delivery_claim')) {if(claimed)return [];claimed=true;return [{attempt_id:id,token:'synthetic',source_kind:'invitation',source_id:id,recipient_key:'tenant:'+id,attempt:1}];}
  if(query.includes('feature_flags'))return [{v2:true,v3:true}];
  if(query.includes('app.b129_invitation_labels'))return [{invitation_id:id,kind:'tenant',locale:'zh-TW',status:'pending',company:'測試公司',property:'測試物件',email:'synthetic@example.invalid',expires_at:'2099-01-01T00:00:00Z',suppressed:signing}];
  if(query.includes('portal_invite_secrets'))return [{token:'synthetic'}];
  if(query.includes('app.b001s3a_generic_invite_suppressed'))return [{suppressed:signing}];
  return [];
 });
 const email=createCaptureAdapter('email');await runDeliveryAttempts(id,email,2,{origin:'https://app.condola.app'});
 assert.equal(email.captures.length,signing?0:1);
 if(!signing)assert.equal(email.captures[0].message?.subject,'租多啦｜測試公司邀請你加入租多啦');
});

// Spec-Change: B-119 B4 / MGT-152-AC4, PLT-55-AC1 (vendor notice)
test("PLT-55 AC1: proxy acceptance renders the approved vendor result and preserves the job destination", async () => {
 const { B120_CENTER_KINDS } = await import("./notification-center");
 const { eventMail } = await import("./b129-email-copy");
 const { vendorLanding } = await import("./b064-notification-landing");
 const kind = "vendor_acceptance_recorded";
 const vendor = { ...ctx, kind, persona: "vendor" as const, destination: "/v/" + "a".repeat(43),
  vars: { date: "2026-12-05", case: "熱水器不熱", repair_category: "熱水器" } };
 const title = "測試公司已記錄你接下此案（2026-12-05）。";
 assert.ok(B120_CENTER_KINDS.includes(kind));
 assert.deepEqual(handoffContent(vendor), { text: title, path: vendor.destination });
 assert.equal(handoffContent({ ...vendor, vars: { date: "", case: "熱水器不熱" } }), null);
 assert.equal(handoffContent({ ...vendor, locale: "en" }), null);
 assert.equal(b120Message(kind, "zh-TW", { company: vendor.company, date: vendor.vars.date }), title);
 const mail = eventMail({ ...vendor, name: "測試師傅", url: "https://example.invalid" + vendor.destination });
 assert.ok(mail?.text.includes("測試公司已代你記錄接下「熱水器」"));
 const opened: CenterOpened = {
  item: { recipient_id: id, kind, occurred_at: "2026-12-05T12:00:00Z", read_at: null, place: null, unit_label: null, org_timezone: "Asia/Taipei", title },
  destination: { kind: "repair", ref: id, lease: null, unit: null, room: null, property: null, month: null },
 };
 const html = renderToStaticMarkup(NotificationListV3({ page: { items: [opened.item], continuation: null }, locale: "zh-TW", party: "v", action: "/vendor-account/notifications/open", now: new Date("2026-12-05T12:01:00Z"), empty: null }));
 assert.ok(html.includes(title));
 assert.equal(new URL(vendorLanding(opened).location, "https://example.invalid").pathname, "/vendor-account/jobs/" + id);
});

// Spec-Change: J7 step 5 (OWN-29, MGT-26)
test("J7: report versions are one bell-only kind; the alternate title and place are not kinds", async () => {
 const { B120_CENTER_KINDS } = await import("./notification-center");
 const { eventMail } = await import("./b129-email-copy");
 assert.ok(B120_CENTER_KINDS.includes("report_version_recorded"));
 assert.equal(b120Copy.report_version_recorded, "{month} 月月報已出");
 assert.equal(b120Copy.report_version_updated, "{month} 月月報已更新");
 assert.equal(b120Copy.reportPlaceMany, "{n} 個物件");
 const vars = { month: "10", version_no: "2", n: "3" };
 for (const kind of ["report_version_recorded", "report_version_updated", "reportPlaceMany"]) {
  const report = { ...ctx, kind, persona: "owner" as const, destination: "/o/statements?month=2026-10", vars };
  assert.equal(handoffContent(report), null);
  assert.equal(eventMail({ ...report, name: "測試屋主", url: "https://example.invalid" + report.destination }), null);
  if (kind !== "report_version_recorded") {
   assert.ok(!(B120_CENTER_KINDS as readonly string[]).includes(kind));
   assert.equal(renderB120Copy(kind, "zh-TW", vars), null);
   assert.equal(b120Message(kind, "zh-TW", vars), null);
  }
 }
});

test("B-119 B4: all notice replacement bodies pin the exact latest prior prosrc", () => {
 const file = "20261208090000_b119_vendor_notice.sql";
 const notice = readFileSync("supabase/migrations/" + file, "utf8");
 const definitions = new Map<string, string>();
 const pattern = /CREATE (?:OR REPLACE )?FUNCTION (app\.\w+)\([\s\S]*?\bAS\s+(\$[\w]*\$)([\s\S]*?)\2/gi;
 for (const prior of readdirSync("supabase/migrations").sort().filter(f => f < file)) {
  for (const m of readFileSync("supabase/migrations/" + prior, "utf8").matchAll(pattern)) definitions.set(m[1], m[3]);
 }
 const replaced = [...notice.matchAll(/CREATE OR REPLACE FUNCTION (app\.\w+)\(/g)].map(m => m[1]);
 assert.equal(replaced.length, 7);
 for (const name of replaced) {
  const body = definitions.get(name); assert.ok(body, name);
  assert.ok(notice.slice(0, notice.indexOf("CREATE TEMP TABLE")).includes(createHash("md5").update(body).digest("hex")), name);
 }
});

test("B-137 visit_proposed: the tenant repair handoff destination builds a unified LIFF URL", () => {
 const org = "11111111-1111-4111-8111-111111111111", ticket = "22222222-2222-4222-8222-222222222222";
 const path = `/t/repair?id=${ticket}`;
 assert.equal(handoffReturnPath("tenant", path), path);
 const url = new URL(handoffLiffUrl("1234567890-AbCdEf", org, path, "tenant", "unified"));
 assert.equal(url.searchParams.get("next"), path);
 for (const bad of [`/t/repair?id=not-a-uuid`, `/t/repair?id=${ticket}&lease=${ticket}`, `/t/repair`, `/t/repair?id=${ticket}&id=${ticket}`, `/t/repair/x?id=${ticket}`])
  assert.equal(handoffReturnPath("tenant", bad), null, bad);
 assert.equal(handoffReturnPath("owner", path), null);
 assert.equal(handoffReturnPath("vendor", path), null);
});

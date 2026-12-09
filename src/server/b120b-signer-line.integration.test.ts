// B-120b / PR-081. Disposable isolated DB; all mail is injected capture, all LINE is fake.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import { PDFDocument } from "pdf-lib";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { buildStoredConsent } from "./consent";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import type { MailMessage } from "./mail";
import { EsignFlowV3 } from "./esign/v3";
import { EsignFlow } from "./esign/flow";
import type { TransactionRunner } from "./esign/repo";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { createSigningReceiptOn } from "./esign/create-signing-state";
import { handoffContent } from "./line/handoff-pushes";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let channel: string, fetchCalls = 0;
const oldFetch = globalThis.fetch;
const font = readFile(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)).then(b=>new Uint8Array(b));
const secret = randomBytes(32).toString("hex");
async function flag(key: string, on = true) {
 await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[key,on,ORG_ID]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1",[ORG_ID,key,on]);
}
test.before(async()=>{
 clone=await cloneTestDatabase();
 db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();
 globalThis.fetch=async()=>{fetchCalls++;throw new Error("B120b zero real sends")};
 process.env.DEMO_MODE="true";process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString("hex");
 await resetAndSeed();
 process.env.BRAND_V2="true";process.env.ESIGN_ENABLED="true";process.env.ESIGN_V3_MAIL_ENABLED="true";
 // Only used to render captured URLs, never contacted.
 process.env.CONDOLA_SITE_URL="https://staging.condola.app";
 // Commit the base B-120 flags once. Each test runs in BEGIN/ROLLBACK, and its admitted_at is
 // now() (transaction start); an OFF->ON flip inside that transaction would stamp a later
 // admission epoch (clock_timestamp) and withhold every event. Re-applying in beforeEach is a no-op.
 for(const key of ["handoff_notifications_v3","notification_delivery_v2","notification_center_v2","esign_bell","id_sign_gate_v2","line_platform","line_push","line_tenant_portal","line_owner_portal","room_invite_v1"]) await flag(key);
});
test.beforeEach(async()=>{
 await db.query("BEGIN");
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"esign\":true}'::jsonb, settings=coalesce(settings,'{}'::jsonb)||'{\"collect_id\":false,\"require_id_before_sign\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 for(const key of ["handoff_notifications_v3","notification_delivery_v2","notification_center_v2","esign_bell","id_sign_gate_v2","line_platform","line_push","line_tenant_portal","line_owner_portal","room_invite_v1"]) await flag(key);
 await flag("esign_line_notice",false);
 await db.query("SELECT set_config('app.b120_env_v2','true',true)");
 channel=(await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active LIMIT 1")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'123456-synthetic-tenant','123456-synthetic-vendor','123456-synthetic-owner')",[channel]);
 await db.query("SELECT app.b033_channel_verify($1)",[channel]);
});
test.afterEach(async()=>{await db.query("ROLLBACK")});
test.after(async()=>{assert.equal(fetchCalls,0);globalThis.fetch=oldFetch;await db?.end();await clone?.cleanup()});

async function fixture(pair: "owner_tenant"|"company_tenant" = "owner_tenant", companySignerId?: string) {
 const property=randomUUID(),unit=randomUUID(),lease=randomUUID();
 await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'測試物件','TW','TWD','Asia/Taipei')",[property,ORG_ID]);
 await db.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'測試')",[unit,ORG_ID,property]);
 await db.query("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor) VALUES($1,$2,$3,$4,$4,'2026-01-01','2090-01-31','TWD',0,0)",[lease,ORG_ID,property,unit]);
 const session=async(userId:string,kind:Session["kind"],role:Session["role"]=null):Promise<Session>=>({
  userId,sessionId:await insertTestAuthSession(db,userId),orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",
  kind,role,email:"synthetic@example.invalid",name:"測試",locale:"zh-TW",calendar:"gregorian",leaseId:null,consent:buildStoredConsent("reconsent")
 });
 const staff=await session(USERS.admin,"staff","admin");
 async function party(kind:"tenant"|"owner",linked:boolean,primary=false,action=true) {
  const user=randomUUID(),email=`${user}@example.invalid`;
  await db.query("INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud) VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')",[user,email]);
  await db.query("INSERT INTO profiles(id,display_name) VALUES($1,'測試') ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name",[user]);
  const contact=(await db.query("INSERT INTO contacts(org_id,display_name,email,user_id,is_owner,is_tenant,locale) VALUES($1,'測試',$2,$3,$4,$5,'zh-TW') RETURNING id",[ORG_ID,email,user,kind==="owner",kind==="tenant"])).rows[0].id as string;
  if(kind==="tenant") await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)",[ORG_ID,lease,contact,primary?"primary":"co_tenant"]);
  else await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')",[ORG_ID,property,contact]);
  if(linked){
   const identity=(await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state) VALUES($1,$2,$3,$4,true) RETURNING id",[channel,randomBytes(32).toString("hex"),user,kind])).rows[0].id;
   await db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1',$5)",[ORG_ID,contact,channel,identity,kind]);
  }
  if(!action) await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action) VALUES($1,$2,$3,$4,false)",[ORG_ID,kind,contact,user]);
  return { user,contact,email,kind,session:await session(user,kind) };
 }
 const tenant=await party("tenant",true,true), optOut=await party("tenant",true,false,false), unlinked=await party("tenant",false);
 const owner=pair==="owner_tenant"?await party("owner",true):null;
 const mails:MailMessage[]=[];
 const run:TransactionRunner=async(actor,work)=>{
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[actor,ORG_ID]);
  await db.query("SET LOCAL ROLE service_role");
  try{return await work(db)}finally{await db.query("RESET ROLE").catch(()=>undefined)}
 };
 const v3=new EsignFlowV3({enabled:()=>true,run,secret,font:()=>font,catalog:testMailCatalog,mail:async m=>{mails.push(m);return {ok:true} as never}});
 const legacy=new EsignFlow({enabled:()=>true,run,secret,font:()=>font});
 const d=await PDFDocument.create();d.addPage();
 const input={leaseId:lease,pair,pdf:new Uint8Array(await d.save()),foreign:[],...(companySignerId?{companySignerId}:{})};
 const request=randomUUID(), digest=randomBytes(32).toString("hex");
 async function send(create=false) {
  if(create) await createSigningReceiptOn(db,ORG_ID,lease,request,digest);
  return await v3.send(staff,input,create?request:undefined,create?digest:undefined);
 }
 async function signAll(s:Session,caseId:string,versionId:string) {
  await v3.step(s,{type:"consent",caseId,versionId});
  await v3.step(s,{type:"email",caseId,versionId});
  const code=/TEST ([0-9]{6})/.exec(mails.at(-1)!.text!)![1];
  await v3.step(s,{type:"confirm",caseId,versionId,response:code});
  await legacy.pdf(s,caseId,versionId,false,1);
  await v3.step(s,{type:"review",caseId,versionId});
  const digest=(await db.query("SELECT content_digest d FROM esign_versions WHERE id=$1",[versionId])).rows[0].d;
  await v3.step(s,{type:"sign",caseId,versionId,digest,ip:"127.0.0.1",userAgent:"synthetic",strokes:[[{x:0,y:0},{x:10,y:10},{x:20,y:5}]]});
 }
 return {lease,tenant,owner,optOut,unlinked,staff,mails,send,signAll,v3,input,request,digest};
}
async function recipients(version:string) {
 return (await db.query(`SELECT r.id,r.principal_id,r.contact_id,r.persona,d.claim_id FROM app.b120_handoff_events e
 JOIN app.b120_handoff_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
 JOIN app.b120_handoff_deliveries d ON d.org_id=r.org_id AND d.recipient_id=r.id
 WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind='esign_sign_requested' ORDER BY r.principal_id`,[ORG_ID,version])).rows;
}
async function eventCount(version:string) {
 return (await db.query("SELECT count(*)::int n FROM app.b120_handoff_events WHERE org_id=$1 AND source_id=$2 AND kind='esign_sign_requested'",[ORG_ID,version])).rows[0].n;
}
async function authorized(id:string,org=ORG_ID) { return (await db.query("SELECT app.b120_authorized($1,$2,true) ok",[org,id])).rows[0].ok; }

for(const create of [false,true]) for(const enabled of [false,true]) test(`B-120b: ${create?"createRequestId":"ordinary"} send, new flag ${enabled?"ON":"OFF"}`,async()=>{
 const f=await fixture("owner_tenant");await flag("esign_line_notice",enabled);
 const sent=await f.send(create), rows=await recipients(sent.versionId);
 assert.equal(await eventCount(sent.versionId),enabled?1:0);
 assert.deepEqual(rows.map(r=>r.principal_id).sort(),enabled?[f.tenant.user,f.owner!.user].sort():[]);
 // Exact baseline from v3.ts on main: every ordinary joined signer with an email,
 // including opt-out/unlinked. The create branch preserves its existing 0 synchronous
 // joined-signer Emails and its lease_to_sign capture (never a new B120 Email).
 assert.deepEqual(f.mails.map(m=>m.to).sort(),create?[]:[f.tenant.email,f.optOut.email,f.unlinked.email,f.owner!.email].sort());
 if(create){
  assert.deepEqual(await f.v3.send(f.staff,f.input,f.request,f.digest),sent);
 } else {
  // Replaying the already-admitted source in the DB must not add recipients/deliveries.
  assert.equal((await db.query("SELECT app.b120_emit($1,'esign_versions',$2,true) x",[ORG_ID,sent.versionId])).rows[0].x,null);
 }
 assert.deepEqual(await recipients(sent.versionId),rows);
 if(enabled){
  for(const r of rows){
   assert.equal(await authorized(r.id),true);
   assert.equal(await authorized(r.id,ORG2_ID),false);
   const ctx=(await db.query("SELECT app.b120_context($1,$2,true) ctx",[ORG_ID,r.id])).rows[0].ctx;
   assert.ok(ctx);assert.ok(ctx.channelId && ctx.linkId && ctx.liffId);assert.equal(ctx.email,null);assert.ok(handoffContent(ctx)?.text.includes("邀請你簽署測試物件的租約"));
   assert.match(ctx.destination,r.persona==="tenant"?/^\/t\/lease\?/:/^\/o\/leases\/[^/]+\/esign\?/);
   assert.ok(ctx.destination.includes(sent.versionId));
  }
 }
});
test("B-120b: private producer helpers retain no client/service grants",async()=>{
 const roles = ["anon","authenticated","service_role"];
 for(const role of roles) for (const fn of ["app.b120_esign_eligible(uuid,uuid,boolean)","app.b120_esign_source_hook()","app.b120_emit(uuid,text,uuid,boolean)"]) {
  assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok",[role,fn])).rows[0].ok,false);
 }
});
test("B-120b: company sender never gets LINE; original signing Emails unchanged",async()=>{
 const f=await fixture("company_tenant");await flag("esign_line_notice");
 const sent=await f.send();assert.deepEqual((await recipients(sent.versionId)).map(r=>r.principal_id),[f.tenant.user]);
 assert.deepEqual(f.mails.map(m=>m.to).sort(),[f.tenant.email,f.optOut.email,f.unlinked.email].sort());
});
test("B-120b: designated company signer other than sender gets only the existing Email/bell",async()=>{
 const f=await fixture("company_tenant",USERS.manager);await flag("esign_line_notice");
 const sent=await f.send();
 assert.deepEqual((await recipients(sent.versionId)).map(r=>r.principal_id),[f.tenant.user]);
 const companyEmail=(await db.query("SELECT email FROM auth.users WHERE id=$1",[USERS.manager])).rows[0].email;
 assert.deepEqual(f.mails.map(m=>m.to).sort(),[f.tenant.email,f.optOut.email,f.unlinked.email,companyEmail].sort());
});
for(const change of ["void","sign","unlink","preference","flag"] as const) test(`B-120b: dispatch rechecks ${change} after emit`,async()=>{
 const f=await fixture("company_tenant");await flag("esign_line_notice");
 const sent=await f.send(),[r]=await recipients(sent.versionId);assert.ok(r);assert.equal(await authorized(r.id),true);
 if(change==="void") await f.v3.step(f.staff,{type:"void",caseId:sent.caseId,versionId:sent.versionId,reason:"Synthetic void"});
 if(change==="sign") await f.signAll(f.tenant.session,sent.caseId,sent.versionId);
 if(change==="unlink") await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE org_id=$1 AND contact_id=$2",[ORG_ID,f.tenant.contact]);
 if(change==="preference") await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action) VALUES($1,'tenant',$2,$3,false)",[ORG_ID,f.tenant.contact,f.tenant.user]);
 if(change==="flag") await flag("esign_line_notice",false);
 assert.equal(await authorized(r.id),false);
 assert.equal((await db.query("SELECT app.b120_context($1,$2,true) ctx",[ORG_ID,r.id])).rows[0].ctx,null);
});
test("B-120b: LINE unavailable never produces a B120 Email, including direct fallback gateway",async()=>{
 const f=await fixture("company_tenant");await flag("esign_line_notice");
 const sent=await f.send(),[r]=await recipients(sent.versionId);
 const ctx=(await db.query("SELECT app.b120_context($1,$2,true) ctx",[ORG_ID,r.id])).rows[0].ctx;assert.ok(ctx);assert.ok(ctx.channelId && ctx.linkId && ctx.liffId);
 assert.equal((await db.query("SELECT app.b120_email($1,$2,true,'line_unavailable') x",[ORG_ID,r.id])).rows[0].x,null);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff' AND source_id=$1",[r.id])).rows[0].n,0);
 // No worker invocation against uncommitted fixture; unit mocks test the missing
 // transport path. The real fallback gateway is covered directly here.
 assert.equal((await db.query("SELECT state FROM app.b120_push_fallback($1,$2,$3,$4,'line_unavailable',NULL)",[ctx.channelId,ctx.claimId,ORG_ID,ctx.notificationId])).rows[0].state,"disabled");
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff' AND source_id=$1",[r.id])).rows[0].n,0);
});

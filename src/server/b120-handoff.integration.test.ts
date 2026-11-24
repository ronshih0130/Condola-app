// PLT-55 AC1–AC7; binding design-review-r1 amendments 1–16. Never run against shared/prod DB.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { svc } from "./db";
import { runHandoffPushes } from "./line/handoff-pushes";
import { createCapturedLineTransport } from "./line/transport";
import { providerUserHash } from "./line/webhook";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { recordPayment } from "./domain";
import { buildStoredConsent } from "./consent";
import type { Session } from "./types";
import { changeTenantReport } from "./b117-report-change";
import { insertSandboxOrg } from "./sandbox";

// No .env loader. The integrator must supply a disposable database explicitly.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let lease: string, contact: string, unit: string, property: string, channel: string;
const env = { BRAND_V2: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" };
const flags = ["handoff_notifications_v3", "notification_delivery_v2", "handover_records", "maint_unit_assign", "notification_center_v2"];
const savedV2 = process.env.BRAND_V2;
let fetchCalls = 0;
const oldFetch = globalThis.fetch;
async function flag(key: string, on = true, org = ORG_ID) {
 await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key,on,org]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [org,key,on]);
}
async function version(actor: string = USERS.admin) {
 // Records are immutable; reuse their identity and append a new version below.
 await db.query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') ON CONFLICT(org_id,lease_id,phase) DO NOTHING",[ORG_ID,lease]);
 const record = (await db.query("SELECT r.id FROM app.handover_records r WHERE r.org_id=$1 AND r.lease_id=$2 AND r.phase='move_in'",[ORG_ID,lease])).rows[0].id;
 return (await db.query("INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by) SELECT $1,$2,$3,coalesce(max(revision),0)+1,'',$4 FROM app.handover_versions WHERE record_id=$3 RETURNING id",[ORG_ID,lease,record,actor])).rows[0].id as string;
}
async function join() {
 return (await db.query("INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,entered_name,status) VALUES($1,$2,$3,$4,$5,'測試租客','pending') RETURNING id",[ORG_ID,unit,contact,USERS.tenant,randomUUID()])).rows[0].id as string;
}
async function run(lineOn = true) {
 const transport = createCapturedLineTransport({ mode: "accepted" });
 const results = await runHandoffPushes(ORG_ID, { transport, resolveRecipient: async () => null, env: { ...env, LINE_PLATFORM_ENABLED: String(lineOn) } });
 assert.equal(transport.calls.length,0); return results;
}
async function counts() { return (await db.query("SELECT (SELECT count(*)::int FROM app.b120_handoff_events) events,(SELECT count(*)::int FROM app.b120_handoff_recipients) recipients,(SELECT count(*)::int FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff') emails")).rows[0]; }

test.before(async () => { clone = await cloneTestDatabase(); db = new Client({connectionString:process.env.DATABASE_URL}); await db.connect(); globalThis.fetch = async () => { fetchCalls++; throw new Error("B120 zero real sends"); }; });
test.beforeEach(async () => {
 const demo=process.env.DEMO_MODE,key=process.env.ID_DOC_ENCRYPTION_KEY;
 try { process.env.DEMO_MODE="true";process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString("hex");await resetAndSeed(); }
 finally { if(demo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=demo;if(key===undefined)delete process.env.ID_DOC_ENCRYPTION_KEY;else process.env.ID_DOC_ENCRYPTION_KEY=key; }
 process.env.BRAND_V2="true";
 await db.query("SELECT set_config('app.b120_env_v2','true',false)");
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 for(const key of flags) await flag(key);
 const r=(await db.query("SELECT l.id lease,l.unit_id unit,l.property_id property,c.id contact FROM leases l JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 AND l.unit_id IS NOT NULL LIMIT 1",[ORG_ID,USERS.tenant])).rows[0];
 assert.ok(r);({lease,unit,property,contact}=r);
 await db.query("UPDATE contacts SET locale='zh-TW',email='synthetic@example.invalid' WHERE id=$1",[contact]);
 channel=(await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active LIMIT 1")).rows[0].id;
});
test.after(async()=>{ assert.equal(fetchCalls,0);globalThis.fetch=oldFetch;if(savedV2===undefined)delete process.env.BRAND_V2;else process.env.BRAND_V2=savedV2;await db?.end();await clone?.cleanup(); });

test("amendments 1/7: env-only effective 2.0, strict brand and live sandbox rejection",async()=>{
 // Existing B001 check prevents this legacy configuration; remove only in this disposable fixture.
 await db.query("ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_brand_v3_needs_v2");
 await db.query("UPDATE organizations SET feature_flags=feature_flags-'brand_v2' WHERE id=$1",[ORG_ID]);
 assert.equal((await db.query("SELECT app.b120_brand($1,true) yes,app.b120_brand($1,false) no",[ORG_ID])).rows[0].yes,true);
 assert.equal((await db.query("SELECT app.b120_brand($1,false) no",[ORG_ID])).rows[0].no,false);
 assert.equal((await db.query("SELECT app.b120_brand($1,true) x",[randomUUID()])).rows[0].x,null);
 // resetAndSeed has no sandbox. Use the same linked-org/member setup as ensureSandbox.
 const sandboxId=await insertSandboxOrg(db,ORG_ID,USERS.admin);
 const sandbox=(await db.query("SELECT id FROM organizations WHERE id=$1 AND live_org_id=$2 AND environment='sandbox'",[sandboxId,ORG_ID])).rows[0];
 assert.ok(sandbox,"seed sandbox required");
 await flag('handoff_notifications_v3',true,sandbox.id);
 await flag('notification_center_v2',true,sandbox.id);
 await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`,[sandbox.id]);
 const sandboxProperty=(await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic sandbox','TW','TWD','Asia/Taipei') RETURNING id",[sandbox.id])).rows[0].id;
 const sandboxUnit=(await db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'B120 sandbox','whole_unit') RETURNING id",[sandbox.id,sandboxProperty])).rows[0];
 const bound=(await db.query("INSERT INTO app.unit_bindings(org_id,unit_id,user_id,line_identity_hash,entered_name,status) VALUES($1,$2,$3,$4,'Synthetic','pending') RETURNING id",[sandbox.id,sandboxUnit.id,USERS.tenant,randomUUID()])).rows[0];
 assert.ok((await db.query('SELECT ent.id FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id JOIN app.b120_handoff_events he ON he.id=e.b120_event_id WHERE he.org_id=$1 AND he.source_id=$2',[sandbox.id,bound.id])).rowCount,'sandbox gets staff bell through live membership');
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE org_id=$1',[sandbox.id])).rows[0].n,0);
 assert.equal((await db.query("SELECT app.b120_enabled($1,true) x",[sandbox.id])).rows[0].x,false);
 const transport=createCapturedLineTransport({mode:'accepted'});
 await runHandoffPushes(sandbox.id,{transport,resolveRecipient:async()=>null,env});assert.equal(transport.calls.length,0);
});

for(const result of ['failed','unknown'] as const) for(const lineOn of [false,true]) test(`amendments 3/13: LINE ${lineOn?'unlinked':'OFF'}, Email ${result} is one terminal provider call`,async()=>{
 if(lineOn) for(const key of ['line_platform','line_push','line_tenant_portal']) await flag(key);
 await version();await run(lineOn);
 let calls=0;const attempts=new Map<string,number>();const adapter={channel:'email' as const,async deliver(req: {attemptId:string;message?:unknown}) { assert.ok(req.message);calls++;attempts.set(req.attemptId,(attempts.get(req.attemptId)??0)+1);return {result}; }};
 await runDeliveryAttempts(ORG_ID,adapter,100,{env}); const once=calls;assert.ok(once>0);
 await runDeliveryAttempts(ORG_ID,adapter,100,{env});await run(true);await runDeliveryAttempts(ORG_ID,adapter,100,{env});assert.equal(calls,once);assert.ok([...attempts.values()].every(n=>n===1));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff' AND status='queued'")).rows[0].n,0);
});

test("amendment 3: crash after provider-start becomes unknown; concurrent reclaim makes zero calls",async()=>{
 await version();await run(false);
 const claim=await svc(null,async c=>{await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);return (await c.query("SELECT * FROM app.b028_delivery_claim($1,'email',1,120)",[ORG_ID])).rows[0];});assert.ok(claim);
 const start=(await db.query("SELECT app.b120_email_start($1,$2,$3,true) x",[ORG_ID,claim.attempt_id,claim.token])).rows[0].x;assert.ok(start);
 await db.query("UPDATE app.b028_delivery_attempts SET claim_expires_at=now()-interval '1 second' WHERE id=$1",[claim.attempt_id]);
 const capture=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,capture,100,{env});
 assert.equal(capture.captures.filter(x=>x.attemptId===claim.attempt_id).length,0);
 assert.equal((await db.query("SELECT status FROM app.b028_delivery_attempts WHERE id=$1",[claim.attempt_id])).rows[0].status,'unknown');
});

test("amendment 4: maint_unit_assign ON, assigned staff preferred, outside-unit/custom-role/pause excluded",async()=>{
 const member=(await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2",[ORG_ID,USERS.maintenance])).rows[0].id;
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,unit_id,ticket_number,title) VALUES($1,$2,$3,999999,'Synthetic') RETURNING id",[ORG_ID,property,unit])).rows[0].id;
 const recipients=async()=>(await db.query("SELECT * FROM app.b120_staff($1,'tickets.update',$2)",[ORG_ID,ticket])).rows;
 assert.equal((await recipients()).some(r=>r.member_id===member),false);
 await db.query("INSERT INTO app.b059_unit_assignments(org_id,member_id,unit_id,created_by) VALUES($1,$2,$3,$4)",[ORG_ID,member,unit,USERS.admin]);
 assert.equal((await recipients()).some(r=>r.member_id===member),true);
 await db.query("UPDATE maintenance_tickets SET assigned_member_id=$2 WHERE id=$1",[ticket,member]);
 assert.deepEqual((await recipients()).map(r=>r.member_id),[member]);
 await db.query("UPDATE org_members SET status='suspended' WHERE id=$1",[member]);
 assert.equal((await recipients()).some(r=>r.member_id===member),false);
 await db.query("UPDATE org_members SET status='active' WHERE id=$1",[member]);
 await flag('custom_roles');const role=randomUUID();
 await db.query("BEGIN");
 try {
  await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)",[ORG_ID,role]);
  await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,ARRAY['tenants.contact'],$3)",[ORG_ID,role,USERS.admin]);
  await db.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)",[ORG_ID,USERS.maintenance,role]);
  assert.equal((await recipients()).some(r=>r.member_id===member),false);
 } finally { await db.query("ROLLBACK"); }
 await flag('pricing_trial');
 await db.query("INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at) VALUES($1,'standard','settings',now()-interval '15 days',now()-interval '1 day') ON CONFLICT(org_id) DO UPDATE SET trial_ends_at=now()-interval '1 day',paid_plan=NULL",[ORG_ID]);
 assert.equal((await recipients()).some(r=>r.member_id===member),false);
 assert.match((await db.query("SELECT pg_get_functiondef('app.b120_staff(uuid,text,uuid)'::regprocedure) body")).rows[0].body,/b017_effective[\s\S]*b059_flag_on/);
});

test("amendments 5/9: actor excluded; tenant accept and phone do not produce tenant notices; signer path untouched",async()=>{
 await version(USERS.tenant);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_recipients WHERE principal_id=$1",[USERS.tenant])).rows[0].n,0);
 const triggers=(await db.query("SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE t.tgfoid='app.b120_source_hook()'::regprocedure")).rows.map(r=>r.relname);
 assert.ok(!triggers.includes('b095_time_agreements'));assert.ok(!triggers.some(x=>x.startsWith('esign')));
 const emit=(await db.query("SELECT pg_get_functiondef('app.b120_emit(uuid,text,uuid,boolean)'::regprocedure) body")).rows[0].body;
 assert.doesNotMatch(emit,/k:='visit_agreed'|esign_sign_requested/);assert.match(emit,/k:='vendor_time_confirmed'/);
});

test("amendment 8: hook failure rolls back its savepoint, preserves the business version",async()=>{
 await db.query("BEGIN");
 try {
  await db.query("ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_injected_failure CHECK(false) NOT VALID");
  const source=await version();assert.ok((await db.query("SELECT id FROM app.handover_versions WHERE id=$1",[source])).rowCount);
  assert.equal((await counts()).events,0);
 } finally {await db.query("ROLLBACK");}
});

test("amendment 11: unit_line_accept sink emits tenant_joined only to leases.edit holders, replay deduped",async()=>{
 const source=await join();const first=await counts();assert.ok(first.events>0);assert.ok(first.recipients>0);
 await db.query("SELECT app.b120_emit($1,'unit_bindings',$2,true)",[ORG_ID,source]);assert.deepEqual(await counts(),first);
 const members=(await db.query("SELECT m.user_id FROM app.b120_handoff_recipients r JOIN org_members m ON m.id=r.member_id")).rows;
 assert.ok(!members.some(r=>r.user_id===USERS.accountant||r.user_id===USERS.maintenance));
 const trigger=(await db.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname IN ('b120_invitation','b120_binding') AND tgenabled='O'")).rows[0].n;assert.equal(trigger,2);
 // The same commit sink used by acceptInviteV3Core -> acceptInvite -> acceptPortalInvite.
 const invitation=(await db.query("INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash,invited_by) VALUES($1,'tenant',$2,$3,$4,$5) RETURNING id",[ORG_ID,contact,lease,randomUUID(),USERS.admin])).rows[0].id;
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b120_handoff_events WHERE source_id=$1',[invitation])).rows[0].n,0);
 await db.query("UPDATE invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1",[invitation,USERS.tenant]);
 await db.query("UPDATE invitations SET status='accepted' WHERE id=$1",[invitation]);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_events WHERE source_id=$1 AND kind='tenant_joined'",[invitation])).rows[0].n,1);
});

test("amendment 12: real B117 edit/withdraw emits only its result, never replacement report-submitted",async()=>{
 await flag('tenant_report_edit');await flag('tenant_payment_history');await flag('payment_results_v2',false);await flag('notification_center_v2',false);
 const user=randomUUID(),sid=randomUUID(),consent=buildStoredConsent('signup');
 await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",[user,randomUUID()+'@example.invalid']);
 await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[sid,user,randomUUID()]);
 await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",[user,consent.accepted_at,consent.terms_version,consent.privacy_version,consent.source]);
 const ct=(await db.query("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic') RETURNING id",[ORG_ID,user])).rows[0].id;
 const prop=(await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'B120','TW','TWD','Asia/Taipei') RETURNING id",[ORG_ID])).rows[0].id;
 const u=(await db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'B120','whole_unit') RETURNING id",[ORG_ID,prop])).rows[0].id;
 const l=(await db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id",[ORG_ID,prop,u])).rows[0].id;
 await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,l,ct]);
 const invoice=(await db.query("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2090-04-05','2090-04-01','open') RETURNING id",[ORG_ID,prop,l,randomUUID()])).rows[0].id;
 await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',100000,100000)",[ORG_ID,invoice]);
 const session:Session={userId:user,sessionId:sid,email:'',name:'Synthetic',kind:'tenant',role:null,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'zh-TW',calendar:'gregorian',leaseId:l,consent};
 const payment=await recordPayment(session,{leaseId:l,amountMajor:50,paidOn:'2090-04-03',last5:'12345',reference:''});
 assert.equal((await counts()).events,0,'submitted kind lacks approved outbound copy');
 const edited=await changeTenantReport(session,{paymentId:payment.paymentId,kind:'edit',requestId:randomUUID(),amountMajor:45,paidOn:'2090-04-04',last5:'54321'});
 assert.equal(edited.state,'changed');if(edited.state!=='changed'||!edited.newPaymentId)throw new Error('B117 edit fixture');
 const req={paymentId:edited.newPaymentId,kind:'withdraw' as const,requestId:randomUUID()};
 await changeTenantReport(session,req);await changeTenantReport(session,req);
 assert.deepEqual((await db.query("SELECT kind FROM app.b120_handoff_events ORDER BY admitted_at,id")).rows.map(r=>r.kind),['payment_report_edited','payment_report_withdrawn']);
});

test("amendments 6/10/14: OFF admission never backfills; approved copy only; 2027-01-24 review",async()=>{
 await flag('handoff_notifications_v3',false);const source=await version();assert.equal((await counts()).events,1);
 const bell=(await db.query("SELECT ent.id FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.org_id=e.org_id AND ent.event_id=e.id JOIN app.b120_handoff_events he ON he.id=e.b120_event_id WHERE he.source_id=$1",[source])).rows;assert.ok(bell.length>0,'OFF retains new B064 handover bell');
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b120_handoff_deliveries')).rows[0].n,0);
 await run(false);assert.equal((await counts()).emails,0);
 await flag('handoff_notifications_v3',true);await run(false);assert.equal((await counts()).emails,0);
 await version();assert.ok((await counts()).events>0);
 await flag('handoff_notifications_v3',false);await flag('handoff_notifications_v3',true);await run(false);assert.equal((await counts()).emails,0);
});

test("PLT-55 AC5: switch false preserves source/bell input, zero outbound",async()=>{
 const source=await version();await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action) VALUES($1,'tenant',$2,$3,false)",[ORG_ID,contact,USERS.tenant]);
 await run(false);assert.equal((await counts()).emails,0);assert.equal((await db.query("SELECT id FROM app.handover_versions WHERE id=$1",[source])).rowCount,1);
 const bell=(await db.query("SELECT ent.id,ent.b120_recipient_id FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id JOIN app.b120_handoff_events he ON he.id=e.b120_event_id WHERE he.source_id=$1 AND ent.principal_user_id=$2",[source,USERS.tenant])).rows[0];assert.ok(bell);
 assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok",[ORG_ID,bell.b120_recipient_id])).rows[0].ok,true);
 assert.equal((await db.query("SELECT app.b120_authorized($1,$2,true) ok",[ORG_ID,bell.b120_recipient_id])).rows[0].ok,false);
});

test("PLT-55 isolation: foreign org cannot prepare or enqueue another org's occurrence",async()=>{
 await version();const recipient=(await db.query("SELECT id FROM app.b120_handoff_recipients LIMIT 1")).rows[0].id;
 assert.equal((await db.query("SELECT app.b120_context($1,$2,true) x",[ORG2_ID,recipient])).rows[0].x,null);
 assert.equal((await db.query("SELECT app.b120_email($1,$2,true,'line_unavailable') x",[ORG2_ID,recipient])).rows[0].x,null);
});

async function linked() {
 for(const key of ['line_platform','line_push','line_tenant_portal']) await flag(key);
 await db.query("SELECT app.b033_liff_configure($1,'b120-test-tenant','b120-test-vendor','b120-test-owner')",[channel]);
 await db.query("SELECT app.b033_channel_verify($1)",[channel]);
 await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)",[channel,ORG_ID]);
 const to='U'+randomBytes(16).toString('hex'),pepper='b120-synthetic-pepper';
 const provider=(await db.query("SELECT line_provider_id FROM line_channels WHERE id=$1",[channel])).rows[0].line_provider_id;
 const identity=(await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state) VALUES($1,$2,$3,'tenant',true) RETURNING id",[channel,providerUserHash(provider,to,pepper),USERS.tenant])).rows[0].id;
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,contact]);
 await db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','tenant')",[ORG_ID,contact,channel,identity]);
 return async()=>({to,identityPepper:pepper});
}
for(const pushed of [179,180]) test(`PLT-55 quota shared with B033: at ${pushed} one reservation or one Email`,async()=>{
 const resolveRecipient=await linked();await version();
 await db.query("INSERT INTO line_push_usage(line_channel_id,period_month,pushed_count) VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,$2) ON CONFLICT(line_channel_id,period_month) DO UPDATE SET pushed_count=$2",[channel,pushed]);
 const transport=createCapturedLineTransport({mode:'accepted'});
 await runHandoffPushes(ORG_ID,{transport,resolveRecipient,env});
 assert.equal(transport.calls.filter(c=>c.method==='push').length,pushed===179?1:0);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,pushed===179?0:1);
});
test('PLT-55 concurrent workers: one canonical claim, one provider key, one accepted push',async()=>{
 const resolveRecipient=await linked();await version();const transport=createCapturedLineTransport({mode:'accepted'});
 await Promise.all([runHandoffPushes(ORG_ID,{transport,resolveRecipient,env}),runHandoffPushes(ORG_ID,{transport,resolveRecipient,env})]);
 assert.equal(transport.calls.filter(c=>c.method==='push').length,1);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1",[ORG_ID])).rows[0].n,1);
});
test('PLT-55 unknown LINE deadline keeps reservation, tries exactly one Email even when LINE is OFF',async()=>{
 const resolveRecipient=await linked();await version();const transport=createCapturedLineTransport({mode:'timeout'});
 await runHandoffPushes(ORG_ID,{transport,resolveRecipient,env,timeoutMs:1});
 const reservation=(await db.query("SELECT claim_id,period_month FROM app.b033_push_reservations WHERE org_id=$1",[ORG_ID])).rows[0];assert.ok(reservation);
 await db.query("UPDATE app.b033_push_reservations SET notification_deadline=now()-interval '1 second' WHERE claim_id=$1",[reservation.claim_id]);
 await runHandoffPushes(ORG_ID,{transport,resolveRecipient,env:{...env,LINE_PLATFORM_ENABLED:'false'}});
 let calls=0;const adapter={channel:'email' as const,async deliver(){calls++;return {result:'unknown' as const};}};
 await runDeliveryAttempts(ORG_ID,adapter,100,{env});await runDeliveryAttempts(ORG_ID,adapter,100,{env});assert.equal(calls,1);
 const after=(await db.query("SELECT status,has_unknown,period_month FROM app.b033_push_reservations WHERE claim_id=$1",[reservation.claim_id])).rows[0];
 assert.equal(after.status,'expired');assert.equal(after.has_unknown,true);assert.deepEqual(after.period_month,reservation.period_month);
 assert.equal((await db.query("SELECT reason FROM app.b120_handoff_deliveries LIMIT 1")).rows[0].reason,'line_unknown_possible_duplicate');
});

test('PLT-55 amendments 5/6: two legitimate legacy center rows for one job remain allowed',async()=>{
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,lease_id,ticket_number,title,reported_by_contact_id) VALUES($1,$2,$3,999996,'Synthetic',$4) RETURNING id",[ORG_ID,property,lease,contact])).rows[0].id;
 const job=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by) VALUES($1,$2,'Synthetic','+886900000001','Synthetic',$3,now()+interval '1 day',$4) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),USERS.admin])).rows[0].id;
 for(let i=0;i<2;i++) await db.query("INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) SELECT org_id,'vendor_job_assigned',ticket_id,id,created_at FROM repair_vendor_jobs WHERE org_id=$1 AND id=$2",[ORG_ID,job]);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2 AND b120_event_id IS NULL",[ORG_ID,job])).rows[0].n,2);
});

test('amendments 5/6: committed tenant acceptance notifies only the other vendor; B064 bell survives OFF',async()=>{
 await flag('tenant_visit');await flag('vendor_dispatch');await flag('vendor_account');
 const owner=(await db.query('SELECT po.id,po.owner_contact_id,c.user_id FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id WHERE po.org_id=$1 AND po.property_id=$2 AND c.user_id IS NOT NULL LIMIT 1',[ORG_ID,property])).rows[0];assert.ok(owner);
 const vendorUser=randomUUID();await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,'b120-vendor@example.invalid','authenticated','authenticated')",[vendorUser]);
 const vendor=(await db.query("INSERT INTO contacts(org_id,user_id,is_vendor,display_name,email,locale) VALUES($1,$2,true,'Synthetic vendor','vendor@example.invalid','zh-TW') RETURNING id",[ORG_ID,vendorUser])).rows[0].id;
 // Vendor principals come from B026 account authority, not contacts.user_id.
 const invite=(await db.query("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id",[ORG_ID,vendor,vendorUser,randomBytes(32).toString('hex'),USERS.admin])).rows[0].id;
 await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)",[ORG_ID,vendor,vendorUser,invite]);
 assert.equal((await db.query("SELECT app.b033_contact_user($1,$2,'vendor') principal",[ORG_ID,vendor])).rows[0].principal,vendorUser);
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,unit_id,lease_id,ticket_number,title,reported_by_contact_id,reported_by_user,assigned_vendor_contact_id) VALUES($1,$2,$3,$4,999997,'Synthetic',$5,$6,$7) RETURNING id",[ORG_ID,property,unit,lease,contact,USERS.tenant,vendor])).rows[0].id;
 const estimate=randomUUID(),job=randomUUID(),appointment=randomUUID();
 await db.query('BEGIN');
 try {
  await db.query('INSERT INTO app.b013_estimate_heads(org_id,ticket_id,current_version_id) VALUES($1,$2,$3)',[ORG_ID,ticket,estimate]);
  await db.query(`INSERT INTO app.b013_estimate_versions(id,org_id,ticket_id,property_id,version_no,currency,minor_unit,amount_minor,work_scope,designated_ownership_id,designated_contact_id,designated_principal_id,captured_threshold_minor,threshold_source,threshold_provenance_sha256,payload_sha256,submitted_by)
   VALUES($1,$2,$3,$4,1,'TWD',2,100,'Synthetic',$5,$6,$7,1000,'regional_default',decode(repeat('00',32),'hex'),decode(repeat('00',32),'hex'),$8)`,[estimate,ORG_ID,ticket,property,owner.id,owner.owner_contact_id,owner.user_id,USERS.admin]);
  await db.query(`INSERT INTO repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,scope,sharing_approved_at,sharing_approved_by,created_by)
   VALUES($1,$2,$3,'Synthetic','+886900000001','Synthetic',$4,now()+interval '1 day',$5,'case_collaboration',now(),$6,$6)`,[job,ORG_ID,ticket,randomBytes(32).toString('hex'),vendor,USERS.admin]);
  await db.query("INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id) VALUES($1,$2,$3,$4)",[job,ORG_ID,vendor,vendorUser]);
  // PLT-55 amendments 5/6: the source hook must commit dispatch, not swallow a bell-producer error.
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_events WHERE org_id=$1 AND source_id=$2 AND kind='dispatch_assigned'",[ORG_ID,job])).rows[0].n,1,'job insert must produce dispatch and its bell without a swallowed SQL error');
  const dispatch=(await db.query("SELECT id FROM app.b120_handoff_events WHERE org_id=$1 AND source_id=$2 AND kind='dispatch_assigned'",[ORG_ID,job])).rows[0].id;
  await db.query('SELECT app.b120_bell_emit($1,$2,true)',[ORG_ID,dispatch]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2 AND b120_dispatch_owned",[ORG_ID,job])).rows[0].n,1,'B120 dispatch replay must keep exactly one owned bell');
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.org_id=$1 AND e.job_id=$2 AND e.b120_dispatch_owned",[ORG_ID,job])).rows[0].n,1,'B120 dispatch replay must keep exactly one vendor recipient');
  await db.query("INSERT INTO app.b013_repair_appointments(id,org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,proposed_end,actor_id) VALUES($1,$2,$3,$4,$5,'vendor_proposed',now()+interval '1 day',now()+interval '25 hours',$6)",[appointment,ORG_ID,ticket,estimate,job,vendorUser]);
  await db.query('COMMIT');
 }catch(error){await db.query('ROLLBACK');throw error;}
 await flag('handoff_notifications_v3',false);
 const response=(await db.query("INSERT INTO app.b088_time_responses(org_id,ticket_id,version_id,appointment_id,response,actor_user_id,actor_contact_id,request_id) VALUES($1,$2,$3,$4,'accepted',$5,$6,$7) RETURNING id",[ORG_ID,ticket,estimate,appointment,USERS.tenant,contact,randomUUID()])).rows[0].id;
 const recipients=(await db.query('SELECT r.* FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1',[response])).rows;
 assert.equal(recipients.length,1);assert.equal(recipients[0].persona,'vendor');assert.equal(recipients[0].principal_id,vendorUser);
 const bells=(await db.query("SELECT e.kind,ent.job_id FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id WHERE e.org_id=$1 AND e.job_id=$2 ORDER BY e.occurred_at",[ORG_ID,job])).rows;
 assert.ok(bells.some(r=>r.kind==='vendor_job_assigned'));assert.ok(bells.some(r=>r.kind==='vendor_time_confirmed'));
 const line=createCapturedLineTransport({mode:'accepted'}),email=createCaptureAdapter('email');
 await runHandoffPushes(ORG_ID,{transport:line,resolveRecipient:async()=>null,env});await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(line.calls.length,0);assert.equal(email.captures.length,0);
});

test('PLT-55 AC5: missing/malformed rollout and missing approved locale make zero provider calls',async()=>{
 for(const value of [{enabled:'true',allowed_org_ids:[ORG_ID]},{enabled:true,allowed_org_ids:'*'},{enabled:true,allowed_org_ids:[]},{}]) {
  await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='handoff_notifications_v3'",[JSON.stringify(value)]);
  assert.equal((await db.query('SELECT app.b120_enabled($1,true) ok',[ORG_ID])).rows[0].ok,false);
  await version();await run(false);
 }
 assert.equal((await counts()).emails,0);
 await flag('handoff_notifications_v3');await db.query("UPDATE contacts SET locale='en' WHERE id=$1",[contact]);await version();await run(false);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});assert.equal(email.captures.length,0);
});

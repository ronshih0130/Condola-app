// PLT-55 AC1–AC7; binding design-review-r1 amendments 1–16. Never run against shared/prod DB.
import { productionMailFixture } from "../../tests/mail-env";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { svc } from "./db";
import { handoffContent, runHandoffPushes, type HandoffContext } from "./line/handoff-pushes";
import { SHARED_FIRST_RELEASE_LINE_EVENTS } from "./line/first-release-events";
import { eventMail } from "./b129-email-copy";
import { enrichHandoffContext } from "./b129-handoff-context";
import { createCapturedLineTransport } from "./line/transport";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { confirmPayment, recordPayment } from "./domain";
import { buildStoredConsent } from "./consent";
import { age, asIfOpen, link, newUser, rows as endOf, sentBy, switches as workerEnv, useDatabase, withEnv, workerSwitchesOn } from "./test-line-now";
import { runLineNow } from "./line/line-now";
import type { Session } from "./types";
import { changeTenantReport } from "./b117-report-change";
import { insertSandboxOrg } from "./sandbox";
import { submitEstimate, decideEstimate } from "./repair-approval";

// No .env loader. The integrator must supply a disposable database explicitly.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
// Spec-Change: PLT-55 / G4: payment results, visits and jobs go out right after the save, LINE isn't asked about handover records and
// approvals yet, and nobody gets an Email for any of them. What can't be sent ends with the save. So here the Worker's switches are on,
// a payer who should get a message is connected and listed before the save, and the run of these messages sends it. The rules of the
// B-120 Email stand for the kinds that keep it: the notices for staff.
workerSwitchesOn();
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
// F14 / Round 53 AC14: provider, quota and fallback regressions use an
// approved tenant payment result. Handover still has independent bell tests.
async function paymentNotice() {
 await flag('payment_results_v2');await flag('line_rent_push');
 const invoice=(await db.query("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD','2090-04-05','2090-04-01','open') RETURNING id",[ORG_ID,property,lease,contact,randomUUID()])).rows[0].id;
 await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic F14 notice',1000,1000)",[ORG_ID,invoice]);
 const payment=(await db.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',1000,'2090-12-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id",[ORG_ID,property,lease,contact,USERS.tenant])).rows[0].id;
 await confirmPayment(await sessionFor(USERS.manager,'manager'),payment);
 return payment;
}
/** A tenant asks to join their unit by LINE: the notice for staff, which keeps its Email. Once for each person. */
async function join(user: string = USERS.tenant) {
 return (await db.query("INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,entered_name,status) VALUES($1,$2,$3,$4,$5,'測試租客','pending') RETURNING id",[ORG_ID,unit,contact,user,randomUUID()])).rows[0].id as string;
}
async function run(lineOn = true) {
 const transport = createCapturedLineTransport({ mode: "accepted" });
 const results = await runHandoffPushes(ORG_ID, { transport, resolveRecipient: async () => null, env: { ...env, LINE_PLATFORM_ENABLED: String(lineOn) } });
 assert.equal(transport.calls.length,0); return results;
}
async function counts() { return (await db.query("SELECT (SELECT count(*)::int FROM app.b120_handoff_events) events,(SELECT count(*)::int FROM app.b120_handoff_recipients) recipients,(SELECT count(*)::int FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff') emails")).rows[0]; }

// PLT-55 r2 N1: exercise the actual payment producer and both delivery workers.
for(const scenario of ['en','unallocated','multi-month','deliverable'] as const) {
 for(const legacyFirst of [true,false]) test(`PLT-55 r2 N1: ${scenario}, legacy first ${legacyFirst}`,async()=>{
  await flag('payment_results_v2');await flag('notification_events_v2');
  await db.query('UPDATE contacts SET locale=$2 WHERE id=$1',[contact,scenario==='en'?'en':'zh-TW']);
  const months=scenario==='unallocated'?0:scenario==='multi-month'?2:1;
  for(let month=4;month<4+Math.max(months,1);month++) {
   const invoice=(await db.query("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD',$6,$7,'open') RETURNING id",[ORG_ID,property,lease,contact,randomUUID(),`2090-0${month}-05`,`2090-0${month}-01`])).rows[0].id;
   await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic r2',1000,1000)",[ORG_ID,invoice]);
  }
  const payment=(await db.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',$5,'2090-12-01','bank_transfer','submitted','tenant_portal',$6) RETURNING id",[ORG_ID,property,lease,contact,Math.max(months,1)*1000,USERS.tenant])).rows[0].id;
  await confirmPayment(await sessionFor(USERS.manager,'manager'),payment);
  // Model an imported/legacy confirmed payment without allocation after the real
  // producer has admitted both lanes; the UI confirmation itself requires a bill.
  if(scenario==='unallocated')await db.query('DELETE FROM payment_allocations WHERE org_id=$1 AND payment_id=$2',[ORG_ID,payment]);
  assert.equal((await db.query("SELECT count(DISTINCT to_char(i.period_start,'YYYY-MM'))::int n FROM payment_allocations a JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id WHERE a.payment_id=$1 AND a.amount_minor>0",[payment])).rows[0].n,months);
  const legacy=(await db.query("SELECT a.id FROM app.b028_delivery_attempts a JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id WHERE a.source_kind='b028_event' AND e.source_row_id=$1 AND e.kind='payment_confirmed'",[payment])).rows;
  assert.equal(legacy.length,1);
  const email=createCaptureAdapter('email');
  if(legacyFirst)await runDeliveryAttempts(ORG_ID,email,100,{env});
  await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
  await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
  // Spec-Change: PLT-55 / G4: the company's LINE messages were off at the save, so the result keeps its row for the older Email, also
  // over several months. Only a test sends that row: the app has no sender for it. In English there is none (CoS 2026-12-19).
  const sent=scenario!=='en';
  assert.equal(email.captures.length,sent?1:0);
  assert.deepEqual((await db.query('SELECT status,failure_code FROM app.b028_delivery_attempts WHERE id=$1',[legacy[0].id])).rows,
   [sent?{status:'captured',failure_code:null}:{status:'failed',failure_code:'b120_policy_denied'}]);
  const delivery=(await db.query('SELECT d.status,d.reason,d.attempted_at,d.email_attempt_id FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2',[ORG_ID,payment])).rows[0];
  assert.deepEqual([delivery.status,delivery.reason,delivery.email_attempt_id],['suppressed','line_off',null]);
  await run(false);
  assert.deepEqual((await db.query('SELECT d.status,d.reason,d.attempted_at,d.email_attempt_id FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2',[ORG_ID,payment])).rows[0],delivery);
 });
}

for(const enabled of [false,true])test(`PLT-55 r2 S2: repair-decision staff scope only with handoff ${enabled}`,async()=>{
 const source=await approvalFixture(USERS.manager);
 await flag('handoff_notifications_v3',enabled);
 const decision=await decideEstimate(await sessionFor(source.owner.user_id,null,'owner'),{requestId:randomUUID(),versionId:source.version,decision:'approved'});
 assert.equal(decision.status,'recorded');
 const attempt=(await db.query("SELECT a.id FROM app.b028_delivery_attempts a JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id WHERE a.source_kind='b028_event' AND e.kind='repair_decision_recorded' AND e.source_id=$1",[source.ticket])).rows[0];
 assert.ok(attempt);
 await db.query("UPDATE org_members SET role='maintenance' WHERE org_id=$1 AND user_id=$2",[ORG_ID,USERS.manager]);
 assert.equal((await db.query('SELECT app.b120_legacy_email_allowed($1,$2,true) ok',[ORG_ID,attempt.id])).rows[0].ok,!enabled);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.filter(c=>c.attemptId===attempt.id).length,enabled?0:1);
});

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
 await useDatabase(db);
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
 await staffEmailOnly();await join();await run(lineOn);
 let calls=0;const attempts=new Map<string,number>();const adapter={channel:'email' as const,async deliver(req: {attemptId:string;message?:unknown}) { assert.ok(req.message);calls++;attempts.set(req.attemptId,(attempts.get(req.attemptId)??0)+1);return {result}; }};
 await runDeliveryAttempts(ORG_ID,adapter,100,{env}); const once=calls;assert.ok(once>0);
 await runDeliveryAttempts(ORG_ID,adapter,100,{env});await run(true);await runDeliveryAttempts(ORG_ID,adapter,100,{env});assert.equal(calls,once);assert.ok([...attempts.values()].every(n=>n===1));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff' AND status='queued'")).rows[0].n,0);
});

test("amendment 3: crash after provider-start becomes unknown; concurrent reclaim makes zero calls",async()=>{
 await staffEmailOnly();await join();await run(false);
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
 await staffEmailOnly();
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
 const payment=await recordPayment(session,{leaseId:l,amountMajor:50,paidOn:'2026-04-03',last5:'12345',reference:''});
 assert.equal((await counts()).events,0,'submitted kind lacks approved outbound copy');
 const edited=await changeTenantReport(session,{paymentId:payment.paymentId,kind:'edit',requestId:randomUUID(),amountMajor:45,paidOn:'2026-04-04',last5:'54321'});
 assert.equal(edited.state,'changed');if(edited.state!=='changed'||!edited.newPaymentId)throw new Error('B117 edit fixture');
 const req={paymentId:edited.newPaymentId,kind:'withdraw' as const,requestId:randomUUID()};
 await changeTenantReport(session,req);await changeTenantReport(session,req);
 assert.deepEqual((await db.query("SELECT kind FROM app.b120_handoff_events ORDER BY admitted_at,id")).rows.map(r=>r.kind),['payment_report_edited','payment_report_withdrawn']);
 await run(false);const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,2);assert.equal(new Set(email.captures.map(c=>c.attemptId)).size,2);
 // Spec-Change: stories.md Round 26 PLT-57-AC2/4 (hub #110); complete mail replaces R8 bare sentence.
 assert.deepEqual(email.captures.map(c=>c.message?.subject).sort(),['租多啦｜繳款回報已修改','租多啦｜繳款回報已撤回'].sort());
 assert.ok(email.captures.some(c=>c.message?.text.includes('Synthetic修改了 4 月的繳款回報，請重新確認。')));
 assert.ok(email.captures.some(c=>c.message?.text.includes('Synthetic撤回了 4 月的繳款回報。')));
});

test("amendments 6/10/14: OFF admission never backfills; approved copy only; 2027-01-24 review",async()=>{
 await staffEmailOnly();
 await flag('handoff_notifications_v3',false);const source=await version();assert.equal((await counts()).events,1);await join();
 // Spec-Change: Design 2026-12-09 (hub 10-product/workbench-four-party-1112/stories.md OWN-29; PLT-55-AC5): bell follows the center, not v3.
 const bell=(await db.query("SELECT ent.id FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.org_id=e.org_id AND ent.event_id=e.id JOIN app.b120_handoff_events he ON he.id=e.b120_event_id WHERE he.source_id=$1",[source])).rows;assert.ok(bell.length>0,'outbound OFF preserves B120 bell (Design 2026-12-09, PLT-55-AC5)');
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b120_handoff_deliveries')).rows[0].n,0);
 await run(false);assert.equal((await counts()).emails,0);
 await flag('handoff_notifications_v3',true);await run(false);assert.equal((await counts()).emails,0);
 await version();assert.ok((await counts()).events>0);await join(await newUser());
 await flag('handoff_notifications_v3',false);await flag('handoff_notifications_v3',true);await run(false);assert.equal((await counts()).emails,0);
 await join(await newUser());await run(false);assert.equal((await counts()).emails,1,'admitted while ON');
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

test("F14 / MED2: scoped discovery wraps past handover without preparing either claim",async()=>{
 await linked();
 const handover=await version();
 const payment=await paymentNotice();
 const pending=async()=> (await db.query(`SELECT d.claim_id,d.recipient_id,e.kind,r.persona,d.status,d.attempted_at,d.notification_id,d.email_attempt_id
  FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
  WHERE d.org_id=$1 AND e.source_id IN ($2,$3) ORDER BY e.admitted_at,d.claim_id`,[ORG_ID,handover,payment])).rows;
 const before=await pending();
 assert.ok(before.some(r=>r.kind==='handover_published' && r.persona==='tenant'));
 const confirmations=before.filter(r=>r.kind==='payment_confirmed' && r.persona==='tenant');
 assert.equal(confirmations.length,1);
 const {claim_id,recipient_id}=confirmations[0];
 const page=(activeOrg:string,policy:Record<string,string>)=>svc(null,async c=>{
  await c.query("SELECT set_config('app.active_org_id',$1,true)",[activeOrg]);
  return (await c.query("SELECT * FROM app.b120_pending_line($1,true,$2,100,$3::jsonb)",
   [ORG_ID,["handover_published","payment_confirmed"],JSON.stringify(policy)])).rows;
 });
 assert.deepEqual(await page(ORG2_ID,SHARED_FIRST_RELEASE_LINE_EVENTS),[]);
 assert.deepEqual(await page(ORG_ID,{payment_confirmed:"owner"}),[]);
 const expected=[{claim_id,recipient_id,kind:"payment_confirmed",persona:"tenant"}];
 assert.deepEqual(await page(ORG_ID,SHARED_FIRST_RELEASE_LINE_EVENTS),expected);
 assert.deepEqual(await page(ORG_ID,SHARED_FIRST_RELEASE_LINE_EVENTS),expected);
 assert.deepEqual(await pending(),before);
});

/** The payer is connected to LINE and listed. */
async function linked() {
 for(const key of ['line_platform','line_push','line_tenant_portal','line_rent_push']) await flag(key);
 await link(contact,USERS.tenant,'tenant');
}
for(const pushed of [179,180]) test(`PLT-55 quota shared with B033: at ${pushed} one reservation or none, and no Email`,async()=>{
 await linked();const payment=await paymentNotice();
 await db.query("INSERT INTO line_push_usage(line_channel_id,period_month,pushed_count) VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,$2) ON CONFLICT(line_channel_id,period_month) DO UPDATE SET pushed_count=$2",[channel,pushed]);
 assert.equal((await sentBy()).length,pushed===179?1:0);
 assert.deepEqual(await endOf({source:payment}),[pushed===179?'payment_confirmed:sent':'payment_confirmed:pending']);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1 AND status='settled'",[ORG_ID])).rows[0].n,pushed===179?1:0);
});
test('PLT-55 concurrent workers: one canonical claim, one provider key, one accepted push',async()=>{
 await linked();await paymentNotice();const transport=createCapturedLineTransport({mode:'accepted'});
 await Promise.all([runLineNow({env:workerEnv,transport}),runLineNow({env:workerEnv,transport})]);
 assert.equal(transport.calls.filter(c=>c.method==='push').length,1);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1",[ORG_ID])).rows[0].n,1);
});
test('PLT-55 unknown LINE deadline keeps reservation and never becomes an Email, even when LINE is OFF',async()=>{
 await linked();const payment=await paymentNotice();
 assert.equal((await sentBy('timeout')).length,1);
 const reservation=(await db.query("SELECT claim_id,period_month,status FROM app.b033_push_reservations WHERE org_id=$1",[ORG_ID])).rows[0];
 assert.equal(reservation.status,'unknown');
 await age({source:payment},'25 hours');
 assert.equal((await sentBy('accepted',{LINE_PLATFORM_ENABLED:'false'})).length,0);
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});await runDeliveryAttempts(ORG_ID,email,100,{env});assert.equal(email.captures.length,0);
 const after=(await db.query("SELECT status,has_unknown,period_month FROM app.b033_push_reservations WHERE claim_id=$1",[reservation.claim_id])).rows[0];
 assert.equal(after.status,'expired');assert.equal(after.has_unknown,true);assert.deepEqual(after.period_month,reservation.period_month);
 assert.deepEqual(await endOf({source:payment}),['payment_confirmed:withheld/line_unknown']);
});

for(const admission of ['on','off','v2'] as const)test(`PLT-55 regression: dispatch ${admission} preserves legacy bell rows`,async()=>{
 if(admission==='off')await flag('handoff_notifications_v3',false);
 if(admission==='v2')await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 const legacy=async()=>({
  events:(await db.query('SELECT to_jsonb(e) row FROM app.b028_center_events e WHERE org_id=$1 AND b120_event_id IS NULL ORDER BY id',[ORG_ID])).rows,
  recipients:(await db.query('SELECT to_jsonb(r) row FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.org_id=$1 AND e.b120_event_id IS NULL ORDER BY r.id',[ORG_ID])).rows,
 });
 const before=await legacy();
 const vendor=(await db.query("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,'Synthetic vendor') RETURNING id",[ORG_ID])).rows[0].id;
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,unit_id,ticket_number,title,assigned_vendor_contact_id) VALUES($1,$2,$3,999991,'Synthetic dispatch',$4) RETURNING id",[ORG_ID,property,unit,vendor])).rows[0].id;
 const job=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,scope,sharing_approved_at,sharing_approved_by,created_by) VALUES($1,$2,'Synthetic','+886900000001','Synthetic',$3,now()+interval '1 day',$4,'case_collaboration',now(),$5,$5) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),vendor,USERS.admin])).rows[0].id;
 assert.deepEqual(await legacy(),before,'B120 must not write or mutate any legacy event or recipient');
 const owned=(await db.query('SELECT b120_event_id FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2',[ORG_ID,job])).rows;
 // Spec-Change: Design 2026-12-09 (hub 10-product/workbench-four-party-1112/stories.md OWN-29; PLT-55-AC5): v3 controls outbound only.
 assert.equal(owned.length,admission==='v2'?0:1);
 if(admission!=='v2')assert.ok(owned[0].b120_event_id);
 // The unchanged B064 fixture must still be free to insert its own legacy row.
 await db.query("INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) SELECT org_id,'vendor_job_assigned',ticket_id,id,created_at FROM repair_vendor_jobs WHERE org_id=$1 AND id=$2",[ORG_ID,job]);
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2 AND b120_event_id IS NULL',[ORG_ID,job])).rows[0].n,1);
});

test('PLT-55 S3: legacy duplicate job bells are rejected',async()=>{
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,lease_id,ticket_number,title,reported_by_contact_id) VALUES($1,$2,$3,999996,'Synthetic',$4) RETURNING id",[ORG_ID,property,lease,contact])).rows[0].id;
 const job=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by) VALUES($1,$2,'Synthetic','+886900000001','Synthetic',$3,now()+interval '1 day',$4) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),USERS.admin])).rows[0].id;
 await db.query("INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) SELECT org_id,'vendor_job_assigned',ticket_id,id,created_at FROM repair_vendor_jobs WHERE org_id=$1 AND id=$2",[ORG_ID,job]);
 await assert.rejects(db.query("INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) SELECT org_id,'vendor_job_assigned',ticket_id,id,created_at FROM repair_vendor_jobs WHERE org_id=$1 AND id=$2",[ORG_ID,job]),{code:'23505'});
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2 AND b120_event_id IS NULL",[ORG_ID,job])).rows[0].n,1);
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
 const response=(await db.query("INSERT INTO app.b088_time_responses(org_id,ticket_id,version_id,appointment_id,response,actor_user_id,actor_contact_id,request_id) VALUES($1,$2,$3,$4,'accepted',$5,$6,$7) RETURNING id",[ORG_ID,ticket,estimate,appointment,USERS.tenant,contact,randomUUID()])).rows[0].id;
 await flag('handoff_notifications_v3',false);
 const recipients=(await db.query('SELECT r.* FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1',[response])).rows;
 assert.equal(recipients.length,1);assert.equal(recipients[0].persona,'vendor');assert.equal(recipients[0].principal_id,vendorUser);
 const bells=(await db.query("SELECT e.kind,ent.job_id FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id WHERE e.org_id=$1 AND e.job_id=$2 ORDER BY e.occurred_at",[ORG_ID,job])).rows;
 assert.ok(bells.some(r=>r.kind==='vendor_job_assigned'));assert.ok(bells.some(r=>r.kind==='vendor_time_confirmed'));
 const line=createCapturedLineTransport({mode:'accepted'}),email=createCaptureAdapter('email');
 await runHandoffPushes(ORG_ID,{transport:line,resolveRecipient:async()=>null,env});await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(line.calls.length,0);assert.equal(email.captures.length,0);
});

test('PLT-55 AC5: missing/malformed rollout and missing approved locale make zero provider calls',async()=>{
 await staffEmailOnly();
 for(const value of [{enabled:'true',allowed_org_ids:[ORG_ID]},{enabled:true,allowed_org_ids:'*'},{enabled:true,allowed_org_ids:[]},{}]) {
  await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='handoff_notifications_v3'",[JSON.stringify(value)]);
  assert.equal((await db.query('SELECT app.b120_enabled($1,true) ok',[ORG_ID])).rows[0].ok,false);
  await version();await join(await newUser());await run(false);
 }
 assert.equal((await counts()).emails,0);
 // A unit has four places. One is free again for the last request.
 await db.query("UPDATE app.unit_bindings SET status='unlinked' WHERE id=(SELECT id FROM app.unit_bindings WHERE unit_id=$1 ORDER BY id LIMIT 1)",[unit]);
 await flag('handoff_notifications_v3');await db.query("UPDATE contacts SET locale='en' WHERE id=$1",[contact]);await db.query("UPDATE profiles SET locale='en' WHERE id=$1",[USERS.admin]);
 await version();await join(await newUser());await run(false);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});assert.equal(email.captures.length,0);
});

async function sessionFor(userId: string, role: Session["role"], kind: Session["kind"] = "staff"): Promise<Session> {
 const sessionId=randomUUID(),consent=buildStoredConsent('signup');
 await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[sessionId,userId,randomUUID()]);
 return {userId,sessionId,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',kind,role,email:'synthetic@example.invalid',name:'Synthetic',locale:'zh-TW',calendar:'gregorian',leaseId:null,consent};
}
async function staffEmailOnly() {
 await db.query("UPDATE org_members SET email_prefs=email_prefs||jsonb_build_object('handoff_result',user_id=$2) WHERE org_id=$1",[ORG_ID,USERS.admin]);
 await db.query("UPDATE profiles SET locale='zh-TW' WHERE id=$1",[USERS.admin]);
}
async function approvalFixture(submitter: string = USERS.admin, locale: 'zh-TW'|'en' = 'zh-TW') {
 await flag('repair_approvals');await flag('notification_events_v2');
 const owner=(await db.query("SELECT po.owner_contact_id,c.user_id FROM property_owners po JOIN contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id WHERE po.org_id=$1 AND po.property_id=$2 AND po.effective_to IS NULL AND c.user_id IS NOT NULL LIMIT 1",[ORG_ID,property])).rows[0];assert.ok(owner);
 await db.query("UPDATE property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2",[ORG_ID,property]);
 await db.query("UPDATE contacts SET locale=$2,email='owner@example.invalid' WHERE id=$1",[owner.owner_contact_id,locale]);
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,unit_id,lease_id,ticket_number,title,reported_by_contact_id) VALUES($1,$2,$3,$4,999993,'Synthetic approval',$5) RETURNING id",[ORG_ID,property,unit,lease,contact])).rows[0].id;
 const admin=await sessionFor(submitter,submitter===USERS.admin?'admin':'manager');
 const estimate=await submitEstimate(admin,{requestId:randomUUID(),ticketId:ticket,expectedHeadId:null,amountMinor:600000,currency:'TWD',minorUnit:2,workScope:'Synthetic repair',evidence:[]});
 assert.equal(estimate.status,'recorded');assert.equal(estimate.requires_owner_decision,true);
 return {ticket,version:String(estimate.version_id),owner,admin};
}

for(const lineOn of [true,false]) test(`PLT-55 B1/S4: real payment_confirmed, LINE ${lineOn}, one owner despite B010 bell and B028 Email`,async()=>{
 await flag('payment_results_v2');await flag('notification_events_v2');await flag('line_rent_push');
 if(lineOn)await linked();
 const manager=await sessionFor(USERS.manager,'manager');
 // The selected tenant's seeded bill is fully paid. Give this confirmation its own open bill.
 const invoice=(await db.query("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD','2090-04-05','2090-04-01','open') RETURNING id",[ORG_ID,property,lease,contact,randomUUID()])).rows[0].id;
 await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic confirmation',1000,1000)",[ORG_ID,invoice]);
 assert.equal(Number((await db.query('SELECT balance_minor FROM invoices WHERE id=$1',[invoice])).rows[0].balance_minor),1000);
 const payment=(await db.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',1000,'2090-12-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id",[ORG_ID,property,lease,contact,USERS.tenant])).rows[0].id;
 await confirmPayment(manager,payment);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2 AND kind='payment_confirmed'",[ORG_ID,payment])).rows[0].n,1);
 const old=(await db.query("SELECT a.id FROM app.b028_delivery_attempts a JOIN app.b028_notification_events e ON e.id=a.source_id WHERE a.source_kind='b028_event' AND e.source_row_id=$1 AND e.kind='payment_confirmed'",[payment])).rows;assert.equal(old.length,1);
 // Competing old Email gets the first worker turn: it still cannot steal B-120 ownership.
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});
 // Spec-Change: PLT-55 / G4: with the LINE messages off at the save the row for the older Email has the result, once. The app has no sender for it.
 assert.equal(email.captures.length,lineOn?0:1);
 const pushes=await sentBy('accepted',{LINE_PLATFORM_ENABLED:String(lineOn)});
 await runDeliveryAttempts(ORG_ID,email,100,{env});pushes.push(...await sentBy());await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(pushes.length,lineOn?1:0);assert.equal(email.captures.length,lineOn?0:1);
 const recipient=(await db.query("SELECT r.id FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1",[payment])).rows[0].id;
 const month=(await db.query("SELECT to_char(min(i.period_start),'YYYY-MM') AS month FROM payment_allocations a JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id WHERE a.payment_id=$1",[payment])).rows[0].month;
 assert.notEqual(month,'2090-12');
 if(lineOn)assert.match(pushes[0].text,new RegExp(`month%3D${month}$`));
 assert.ok(recipient);
 assert.equal((await db.query("SELECT status,failure_code FROM app.b028_delivery_attempts WHERE id=$1",[old[0].id])).rows[0].failure_code,lineOn?'b120_policy_denied':null);
});

for (const legacyFirst of [true,false]) test(`F14 authorized repair approval stays in-app in both worker orders (legacy first=${legacyFirst})`,async()=>{
 const source=await approvalFixture();
 const handoff=(await db.query(`SELECT d.claim_id,r.id recipient_id,app.b120_authorized(e.org_id,r.id,true) authorized,
   app.b120_deliverable(e.org_id,r.id,true) deliverable FROM app.b120_handoff_deliveries d
   JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
   JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
   WHERE e.org_id=$1 AND e.source_id=$2`,[ORG_ID,source.version])).rows;
 assert.equal(handoff.length,1);
 // The message has ended with the save, so neither lane may send it.
 assert.equal(handoff[0].authorized,false);
 assert.equal(handoff[0].deliverable,false);
 const legacy=(await db.query(`SELECT a.id FROM app.b028_delivery_attempts a
   JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
   JOIN app.b028_notification_event_recipients r ON r.org_id=e.org_id AND r.event_id=e.id AND r.recipient_key=a.recipient_key
   WHERE a.org_id=$1 AND a.source_kind='b028_event' AND e.source_row_id=$2 AND r.contact_id=$3`,
   [ORG_ID,source.version,source.owner.owner_contact_id])).rows;
 assert.equal(legacy.length,1,"the independent B028 producer must have queued Email");
 assert.equal((await db.query("SELECT app.b120_legacy_email_allowed($1,$2,true) ok",[ORG_ID,legacy[0].id])).rows[0].ok,false);
 const email=createCaptureAdapter('email'),line=createCapturedLineTransport({mode:'accepted'});
 if(legacyFirst) await runDeliveryAttempts(ORG_ID,email,100,{env});
 const results=await runHandoffPushes(ORG_ID,{transport:line,resolveRecipient:async()=>null,env});
 assert.ok(!results.some(r=>r.claimId===handoff[0].claim_id));
 // It still owns this event: the older Email doesn't go out instead.
 assert.equal((await db.query("SELECT app.b120_legacy_email_allowed($1,$2,true) ok",[ORG_ID,legacy[0].id])).rows[0].ok,false);
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 await runHandoffPushes(ORG_ID,{transport:line,resolveRecipient:async()=>null,env});
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(line.calls.length,0);
 assert.equal(email.captures.length,0,"F14 in-app-only legacy event reached Email adapter");
 assert.deepEqual((await db.query("SELECT status,failure_code,attempt FROM app.b028_delivery_attempts WHERE id=$1",[legacy[0].id])).rows,
   [{status:'failed',failure_code:'first_release_event_denied',attempt:1}]);
 const delivery=(await db.query("SELECT status,reason,email_attempt_id FROM app.b120_handoff_deliveries WHERE org_id=$1 AND claim_id=$2",
   [ORG_ID,handoff[0].claim_id])).rows;
 assert.deepEqual(delivery,[{status:'suppressed',reason:'turned_off',email_attempt_id:null}]);
});

// F14 keeps approval in-app. Inspect F15's real labels and destination before
// transport, without treating a renderable template as permission to send it.
test('F15 above-threshold approval template uses the category and exact estimate version',async()=>{
 const source=await approvalFixture();
 await asIfOpen(source.version);
 const ctx=await svc(null,async c=>{
  const recipient=(await db.query(`SELECT r.id FROM app.b120_handoff_recipients r
   JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
   WHERE r.org_id=$1 AND e.source_id=$2 AND e.kind='repair_approval_requested' AND r.contact_id=$3`,
   [ORG_ID,source.version,source.owner.owner_contact_id])).rows;
  assert.equal(recipient.length,1);
  const raw=(await c.query<{context:HandoffContext}>('SELECT app.b120_context($1,$2,true) context',[ORG_ID,recipient[0].id])).rows[0].context;
  return enrichHandoffContext(c,ORG_ID,raw,true);
 });
 assert.ok(ctx?.name);
 const content=handoffContent(ctx);
 assert.ok(content);
 const mail=eventMail({...ctx,name:ctx.name,url:new URL(content.path,'https://example.invalid').href});
 assert.ok(mail);
 assert.match(mail.text,/6,000/);
 assert.match(mail.text,/・其他的估價 NT\$6,000/);
 assert.doesNotMatch(mail.text,/Synthetic approval/);
 assert.ok(mail.text.includes(content.text));
 assert.doesNotMatch(content.text + mail.html,/Synthetic approval/);
 assert.equal(new URL(content.path,'https://example.invalid').searchParams.get('version'),source.version);
 assert.equal((await counts()).emails,0);
});

test('F15 cancellation persists the free-text reason and is terminal for Email',async()=>{
 await staffEmailOnly();const source=await join();
 const queued=(await db.query(`SELECT app.b120_email(r.org_id,r.id,true,'line_unavailable') id
  FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
  WHERE r.org_id=$1 AND e.source_id=$2 AND e.kind='tenant_joined' AND r.principal_id=$3`,
  [ORG_ID,source,USERS.admin])).rows;
 assert.equal(queued.length,1);
 assert.ok(queued[0].id);
 const claim=await svc(null,async c=>{
  await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.b120_env_v2','true',true)",[ORG_ID]);
  const claims=(await c.query("SELECT * FROM app.b028_delivery_claim($1,'email',100,120)",[ORG_ID])).rows;
  return claims.find(row=>row.source_kind==='b120_handoff' && row.attempt_id===queued[0].id);
 });assert.ok(claim);
 assert.ok((await db.query("SELECT app.b120_email_start($1,$2,$3,true) x",[ORG_ID,claim.attempt_id,claim.token])).rows[0].x);
 await svc(null,async c=>{
  await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
  await c.query("SELECT app.b120_email_cancel($1,$2,$3,$4)",[ORG_ID,claim.attempt_id,claim.token,'f15_free_text_withheld']);
 });
 const email=createCaptureAdapter('email');
 await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.filter(c=>c.attemptId===claim.attempt_id).length,0);
 assert.deepEqual((await db.query("SELECT status,failure_code,attempt FROM app.b028_delivery_attempts WHERE id=$1",[claim.attempt_id])).rows[0],
  {status:'failed',failure_code:'f15_free_text_withheld',attempt:claim.attempt});
});

test('PLT-55 AC5: EN repair approval without LINE reaches the owner bell only',async()=>{
 const source=await approvalFixture(USERS.admin,'en');
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,source.owner.owner_contact_id]);
 const legacy=(await db.query(`SELECT a.id,nr.locale FROM app.b028_delivery_attempts a
  JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
  JOIN app.b028_notification_event_recipients nr ON nr.org_id=e.org_id AND nr.event_id=e.id AND nr.recipient_key=a.recipient_key
  WHERE a.org_id=$1 AND a.source_kind='b028_event' AND e.kind='repair_approval_requested'
   AND e.source_row_table='b013_estimate_versions' AND e.source_row_id=$2 AND nr.contact_id=$3`,[ORG_ID,source.version,source.owner.owner_contact_id])).rows;
 assert.equal(legacy.length,1);
 assert.equal(legacy[0].locale,'en');
 assert.equal((await db.query("SELECT app.b120_legacy_email_allowed($1,$2,true) ok",[ORG_ID,legacy[0].id])).rows[0].ok,false);
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,0);
 assert.deepEqual((await db.query('SELECT status,failure_code FROM app.b028_delivery_attempts WHERE id=$1',[legacy[0].id])).rows,[{status:'failed',failure_code:'first_release_event_denied'}]);
 assert.deepEqual((await db.query(`SELECT d.status,d.reason,d.email_attempt_id FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
  WHERE e.org_id=$1 AND e.kind='repair_approval_requested' AND e.source_id=$2 AND r.contact_id=$3`,[ORG_ID,source.version,source.owner.owner_contact_id])).rows,
  [{status:'suppressed',reason:'turned_off',email_attempt_id:null}]);
 assert.deepEqual((await db.query(`SELECT cr.contact_id FROM app.b028_center_recipients cr
  JOIN app.b028_center_events ce ON ce.org_id=cr.org_id AND ce.id=cr.event_id
  JOIN app.b120_handoff_events e ON e.org_id=ce.org_id AND e.id=ce.b120_event_id
  WHERE e.org_id=$1 AND e.kind='repair_approval_requested' AND e.source_id=$2`,[ORG_ID,source.version])).rows,
  [{contact_id:source.owner.owner_contact_id}]);
});

// GAP1 and F14 are separate gates. Approval is always in-app, including when
// B-120 sending is OFF and the English ownership check releases legacy Email.
for(const enabled of [true,false])test(`F14 EN owner approval stays in-app: ${enabled?'sending ON':'notification_center_v2 only, sending OFF'}`,async()=>{
 await flag('notification_center_v2');await flag('handoff_notifications_v3',enabled);
 assert.deepEqual((await db.query("SELECT app.b120_enabled($1,true) sending,app.b120_flag($1,'notification_center_v2') center",[ORG_ID])).rows,[{sending:enabled,center:true}]);
 const source=await approvalFixture(USERS.admin,'en');
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,source.owner.owner_contact_id]);
 // Both rollout states admit the handoff recipient for the bell, alongside the legacy Email.
 const legacy=(await db.query(`SELECT a.id,nr.locale FROM app.b028_delivery_attempts a
  JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
  JOIN app.b028_notification_event_recipients nr ON nr.org_id=e.org_id AND nr.event_id=e.id AND nr.recipient_key=a.recipient_key
  JOIN app.b120_handoff_events he ON he.org_id=e.org_id AND he.kind=e.kind AND he.source_table=e.source_row_table AND he.source_id=e.source_row_id
  JOIN app.b120_handoff_recipients hr ON hr.org_id=he.org_id AND hr.event_id=he.id AND hr.persona=nr.persona AND hr.contact_id=nr.contact_id
  WHERE a.org_id=$1 AND a.source_kind='b028_event' AND a.channel='email' AND e.kind='repair_approval_requested'
   AND e.source_row_table='b013_estimate_versions' AND e.source_row_id=$2 AND nr.contact_id=$3`,[ORG_ID,source.version,source.owner.owner_contact_id])).rows;
 assert.equal(legacy.length,1);
 assert.equal(legacy[0].locale,'en');
 assert.equal((await db.query("SELECT app.b120_legacy_email_allowed($1,$2,true) ok",[ORG_ID,legacy[0].id])).rows[0].ok,!enabled);
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.deepEqual(email.captures,[]);
 assert.deepEqual((await db.query('SELECT status,failure_code FROM app.b028_delivery_attempts WHERE id=$1',[legacy[0].id])).rows,
   [{status:'failed',failure_code:'first_release_event_denied'}]);
});

// CoS 2026-12-19: exercise GAP1 with an independently admitted, F14-permitted
// legacy Email so the enabled and disabled delivery outcomes remain observable.
for(const enabled of [true,false])test(`GAP1 EN denial only inside the B-120 rollout: ${enabled?'sending ON':'notification_center_v2 only, sending OFF'}`,async()=>{
 await flag('notification_center_v2');await flag('handoff_notifications_v3',enabled);
 assert.deepEqual((await db.query("SELECT app.b120_enabled($1,true) sending,app.b120_flag($1,'notification_center_v2') center",[ORG_ID])).rows,[{sending:enabled,center:true}]);
 await db.query("UPDATE contacts SET locale='en' WHERE org_id=$1 AND id=$2",[ORG_ID,contact]);
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,contact]);
 const payment=await confirmationSource();
 const legacy=(await db.query(`SELECT a.id,nr.locale FROM app.b028_delivery_attempts a
   JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
   JOIN app.b028_notification_event_recipients nr ON nr.org_id=e.org_id AND nr.event_id=e.id AND nr.recipient_key=a.recipient_key
   JOIN app.b120_handoff_events he ON he.org_id=e.org_id AND he.kind=e.kind AND he.source_table=e.source_row_table AND he.source_id=e.source_row_id
   JOIN app.b120_handoff_recipients hr ON hr.org_id=he.org_id AND hr.event_id=he.id AND hr.persona=nr.persona AND hr.contact_id=nr.contact_id
   WHERE a.org_id=$1 AND a.source_kind='b028_event' AND a.channel='email' AND e.kind='payment_confirmed'
    AND e.source_row_table='payments' AND e.source_row_id=$2 AND nr.contact_id=$3`,[ORG_ID,payment,contact])).rows;
 assert.equal(legacy.length,1);
 assert.equal(legacy[0].locale,'en');
 assert.equal((await db.query("SELECT app.b120_legacy_email_allowed($1,$2,true) ok",[ORG_ID,legacy[0].id])).rows[0].ok,!enabled);
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.deepEqual(email.captures.map(c=>({attemptId:c.attemptId,sourceKind:c.sourceKind})),
  enabled?[]:[{attemptId:legacy[0].id,sourceKind:'b028_event'}]);
 assert.deepEqual((await db.query('SELECT status,failure_code FROM app.b028_delivery_attempts WHERE id=$1',[legacy[0].id])).rows,
  [enabled?{status:'failed',failure_code:'b120_policy_denied'}:{status:'captured',failure_code:null}]);
 assert.deepEqual((await db.query(`SELECT d.status,d.email_attempt_id FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
  WHERE e.org_id=$1 AND e.kind='payment_confirmed' AND e.source_id=$2 AND r.contact_id=$3`,[ORG_ID,payment,contact])).rows,
  enabled?[{status:'suppressed',email_attempt_id:null}]:[]);
});

test('PLT-55 S6: shipped repair-decision producer rechecks B059 scope, custom role and pause before staff Email',async()=>{
 const source=await approvalFixture(USERS.manager);
 const decision=await decideEstimate(await sessionFor(source.owner.user_id,null,'owner'),{requestId:randomUUID(),versionId:source.version,decision:'approved'});assert.equal(decision.status,'recorded');
 const attempt=(await db.query("SELECT a.id FROM app.b028_delivery_attempts a JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id WHERE a.source_kind='b028_event' AND e.kind='repair_decision_recorded' AND e.source_id=$1",[source.ticket])).rows[0];assert.ok(attempt);
 const member=(await db.query('SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2',[ORG_ID,USERS.manager])).rows[0].id;
 // The real producer addressed its submitter as manager. Change role before dispatch,
 // so this same queued event must now obey maintenance unit/assignment scope.
 await db.query("UPDATE org_members SET role='maintenance' WHERE id=$1",[member]);
 const allowed=async()=>(await db.query('SELECT app.b120_legacy_email_allowed($1,$2,true) ok',[ORG_ID,attempt.id])).rows[0].ok;
 assert.equal(await allowed(),false);
 await db.query('INSERT INTO app.b059_unit_assignments(org_id,member_id,unit_id,created_by) VALUES($1,$2,$3,$4)',[ORG_ID,member,unit,USERS.admin]);assert.equal(await allowed(),true);
 await db.query('DELETE FROM app.b059_unit_assignments WHERE org_id=$1 AND member_id=$2',[ORG_ID,member]);
 await db.query('UPDATE maintenance_tickets SET assigned_member_id=$2 WHERE id=$1',[source.ticket,member]);assert.equal(await allowed(),true);
 await flag('custom_roles');const role=randomUUID();
 await db.query('BEGIN');try {
  await db.query('INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)',[ORG_ID,role]);
  await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,ARRAY['tenants.contact'],$3)",[ORG_ID,role,USERS.admin]);
  await db.query('INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)',[ORG_ID,USERS.manager,role]);assert.equal(await allowed(),false);
 } finally {await db.query('ROLLBACK');}
 await db.query("UPDATE org_members SET status='suspended' WHERE id=$1",[member]);assert.equal(await allowed(),false);
 await db.query("UPDATE org_members SET status='active' WHERE id=$1",[member]);
 await db.query('BEGIN');try {
  // Roll back the flag too: an earlier pause test leaves an expired private trial row.
  await flag('pricing_trial');
  await db.query("INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at) VALUES($1,'standard','settings',now()-interval '15 days',now()-interval '1 day') ON CONFLICT(org_id) DO UPDATE SET trial_ends_at=now()-interval '1 day',paid_plan=NULL",[ORG_ID]);
  assert.equal(await allowed(),false);
 } finally {await db.query('ROLLBACK');}
 assert.equal(await allowed(),true,'eligible again after the transactional pause fixture');
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.filter(c=>c.attemptId===attempt.id).length,1);
});

test('PLT-55 S7: committed tenant_joined reaches one staff provider call',async()=>{
 await staffEmailOnly();await join();await run(false);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});await run(false);await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,1);assert.equal(email.captures[0].sourceKind,'b120_handoff');assert.match(email.captures[0].message!.text,/已加入租多啦（信義松仁）/); // PLT-57-AC4 Q4, hub #110
});

for(const change of ["locale","email"] as const)test(`PLT-55 S2: queued B120 ${change} invalidation does not stall real B028 invitation Email`,async()=>{
 await staffEmailOnly();await join();await run(false);
 if(change==='locale')await db.query("UPDATE profiles SET locale='en' WHERE id=$1",[USERS.admin]);
 else {await db.query("UPDATE auth.users SET email=NULL WHERE id=$1",[USERS.admin]);await db.query("UPDATE profiles SET email=NULL WHERE id=$1",[USERS.admin]);}
 await flag('notification_events_v2');
 // Spec-Change: Ron fix round 2 restores the original incomplete invitation fixture.
 const invitation=(await db.query("INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash,invited_by) VALUES($1,'tenant',$2,$3,$4,$5) RETURNING id",[ORG_ID,contact,lease,randomUUID(),USERS.admin])).rows[0].id;
 const event=(await db.query("SELECT app.b028_produce_event($1,'invitation',$2) id",[ORG_ID,invitation])).rows[0].id;assert.ok(event);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,1);assert.equal(email.captures[0].sourceKind,'b028_event');assert.equal(email.captures[0].sourceId,event);
 assert.equal(email.captures[0].message,undefined); // Same legacy adapter request as origin/main.
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff' AND status='failed' AND failure_code='b120_context_unavailable'")).rows[0].n,1);
});

test('PLT-55 S5: dispatch target never adopts a replacement, expired or wrong-scope vendor job',async()=>{
 await flag('vendor_dispatch');await flag('vendor_link'); // Spec-Change: VEN-33, nothing goes out to a vendor while the company's vendor_link isn't in effect; set-up only.
 const vendor=(await db.query("INSERT INTO contacts(org_id,is_vendor,display_name,email,locale) VALUES($1,true,'Synthetic vendor','vendor@example.invalid','zh-TW') RETURNING id",[ORG_ID])).rows[0].id;
 const ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,unit_id,ticket_number,title,assigned_vendor_contact_id) VALUES($1,$2,$3,999992,'Synthetic dispatch',$4) RETURNING id",[ORG_ID,property,unit,vendor])).rows[0].id;
 const token=randomBytes(32).toString('base64url');
 const job=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,scope,sharing_approved_at,sharing_approved_by,created_by) VALUES($1,$2,'Synthetic','+886900000001','Synthetic',$3,now()+interval '1 day',$4,'case_collaboration',now(),$5,$5) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),vendor,USERS.admin])).rows[0].id;
 await db.query('INSERT INTO repair_vendor_secrets(job_id,token) VALUES($1,$2)',[job,token]);
 const recipient=(await db.query('SELECT r.id FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1',[job])).rows[0];assert.ok(recipient);
 const context=async()=>{await asIfOpen(job);return (await db.query('SELECT app.b120_context($1,$2,true) context',[ORG_ID,recipient.id])).rows[0].context;};
 assert.equal((await context()).destination,'/v/'+token);
 await db.query("UPDATE repair_vendor_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",[job]);assert.equal(await context(),null);
 await db.query("UPDATE repair_vendor_jobs SET expires_at=now()+interval '1 day' WHERE id=$1",[job]);
 await db.query('BEGIN');try {
  // Simulate a future scope safely in this disposable transaction; today's CHECK is stricter.
  await db.query('ALTER TABLE repair_vendor_jobs DROP CONSTRAINT repair_vendor_jobs_scope_check');
  await db.query("UPDATE repair_vendor_jobs SET scope='quote_only' WHERE id=$1",[job]);assert.equal(await context(),null);
 } finally {await db.query('ROLLBACK');}
 await db.query("UPDATE repair_vendor_jobs SET active=false WHERE id=$1",[job]);
 await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,scope) VALUES($1,$2,'Replacement','+886900000001','Synthetic',$3,now()+interval '1 day',$4,'case_collaboration')",[ORG_ID,ticket,randomBytes(32).toString('hex'),vendor]);
 assert.equal(await context(),null);
});

// Spec-Change: PLT-57-AC2/4/5 Round 26, hub #110; new read-only context gateways.
test('PLT-57 copy context is service-only, brand gated and cannot read another org claim',async()=>{
 const source=await version();await asIfOpen(source);
 const claim=(await db.query('SELECT d.claim_id FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2',[ORG_ID,source])).rows[0].claim_id;
 const labels=async(org:string)=>svc(null,c=>c.query('SELECT * FROM app.b129_handoff_labels($1,$2,true)',[org,claim]));
 assert.equal((await labels(ORG_ID)).rows.length,1);
 assert.equal((await labels(ORG2_ID)).rows.length,0);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 assert.equal((await labels(ORG_ID)).rows.length,0);
 for(const signature of ['app.b129_handoff_labels(uuid,uuid,boolean)','app.b129_invitation_labels(uuid,text,uuid,boolean)','app.b129_fallback_email_queued(uuid,uuid)']) {
  const acl=(await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') a,has_function_privilege('authenticated',$1,'EXECUTE') u,has_function_privilege('service_role',$1,'EXECUTE') s",[signature])).rows[0];
  assert.deepEqual(acl,{a:false,u:false,s:true});
 }
});

// Spec-Change: Ron R26 fix round 1, PLT-55-AC6 / PLT-57-AC2.
test('PLT-57 fallback label evidence is event/org scoped and excludes unsent terminal attempts',async()=>{
 await staffEmailOnly();await join();await run(false);
 const delivery=(await db.query("SELECT notification_id,email_attempt_id FROM app.b120_handoff_deliveries WHERE org_id=$1 AND email_attempt_id IS NOT NULL LIMIT 1",[ORG_ID])).rows[0];
 assert.ok(delivery);
 const queued=async(org=ORG_ID,notification=delivery.notification_id)=>
  (await svc(null,c=>c.query('SELECT app.b129_fallback_email_queued($1,$2) queued',[org,notification]))).rows[0].queued;
 assert.equal(await queued(),true);
 assert.equal(await queued(ORG2_ID),false);
 assert.equal(await queued(ORG_ID,randomUUID()),false);
 for(const status of ['failed','captured']) {
  await db.query("UPDATE app.b028_delivery_attempts SET status=$2,claim_token_hash=CASE WHEN $2='claimed' THEN repeat('a',64) END,claim_expires_at=CASE WHEN $2='claimed' THEN now()+interval '1 minute' END WHERE id=$1",[delivery.email_attempt_id,status]);
  assert.equal(await queued(),false);
 }
 for(const status of ['queued','claimed','accepted','unknown']) {
  await db.query("UPDATE app.b028_delivery_attempts SET status=$2,claim_token_hash=CASE WHEN $2='claimed' THEN repeat('a',64) END,claim_expires_at=CASE WHEN $2='claimed' THEN now()+interval '1 minute' END WHERE id=$1",[delivery.email_attempt_id,status]);
  assert.equal(await queued(),true);
 }
 await flag('notification_delivery_v2',false);
 assert.equal(await queued(),false);
});

// PLT-57-AC5/6: recipient locale is persisted context, never inferred from org brand.
for(const locale of ['en','zh-TW'])test(`PLT-57 complete ${locale} invitation selects legacy or Q5 copy`,async()=>{
 await version();await flag('notification_events_v2');
 await db.query('UPDATE contacts SET locale=$2 WHERE id=$1',[contact,locale]);
 const invitation=(await db.query("INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash,invited_by,email,expires_at) VALUES($1,'tenant',$2,$3,$4,$5,'fixture@example.invalid','2090-12-31') RETURNING id",[ORG_ID,contact,lease,randomUUID(),USERS.admin])).rows[0].id;
 await svc(null,c=>c.query('INSERT INTO portal_invite_secrets(invitation_id,token) VALUES($1,$2)',[invitation,randomBytes(32).toString('base64url')]));
 const labels=await svc(null,async c=>{
  await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
  return (await c.query("SELECT * FROM app.b129_invitation_labels($1,'invitation',$2,true)",[ORG_ID,invitation])).rows[0];
 });
 assert.equal(labels.locale,locale);
 const event=(await db.query("SELECT app.b028_produce_event($1,'invitation',$2) id",[ORG_ID,invitation])).rows[0].id;
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,100,{env});
 const captures=email.captures.filter(c=>c.sourceKind==='b028_event'&&c.sourceId===event);
 assert.equal(captures.length,1);
 if(locale==='en')assert.equal(captures[0].message,undefined);
 else assert.ok(captures[0].message?.text.includes('此邀請連結 7 天內有效。'));
});

// PLT-55 PR 2: use the real producer, worker and SQL gates with captured providers.
async function switches(action: boolean, result: boolean) {
 await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action,handoff_result)
  VALUES($1,'tenant',$2,$3,$4,$5)
  ON CONFLICT(org_id,persona,contact_id) DO UPDATE SET handoff_action=excluded.handoff_action,handoff_result=excluded.handoff_result`,
 [ORG_ID,contact,USERS.tenant,action,result]);
}

async function confirmationSource() {
 await flag('payment_results_v2');await flag('notification_events_v2');await flag('line_rent_push');
 const invoice=(await db.query("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD','2090-04-05','2090-04-01','open') RETURNING id",[ORG_ID,property,lease,contact,randomUUID()])).rows[0].id;
 await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic confirmation',1000,1000)",[ORG_ID,invoice]);
 const payment=(await db.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',1000,'2090-12-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id",[ORG_ID,property,lease,contact,USERS.tenant])).rows[0].id;
 await confirmPayment(await sessionFor(USERS.manager,'manager'),payment);
 return payment;
}

for (const category of ['action','result'] as const)
 for (const route of ['LINE','LINE off','month limit'] as const)
  for (const action of [true,false])
   for (const result of [true,false]) {
 test(`PLT-55 ${category} ${route}: action=${action}, result=${result}`,async()=>{
  await linked();
  if(route==='month limit') {
   await db.query("INSERT INTO line_push_usage(line_channel_id,period_month,pushed_count) VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180) ON CONFLICT(line_channel_id,period_month) DO UPDATE SET pushed_count=180",[channel]);
  }
  await switches(action,result);
  const lineSwitch={LINE_PLATFORM_ENABLED:String(route!=='LINE off')};
  const source=await withEnv(lineSwitch,async()=>{
   // The tests' own connection writes the handover record, so it says the same as the app.
   await db.query("SELECT set_config('app.line_switch',$1,false)",[route==='LINE off'?'off':'on']);
   return category==='action'?await version():await confirmationSource();
  });
  const allowed=category==='action'?action:result;
  const email=createCaptureAdapter('email'),pushes:Awaited<ReturnType<typeof sentBy>>=[];
  for(let replay=0;replay<2;replay++){
   pushes.push(...await sentBy('accepted',lineSwitch));
   await runDeliveryAttempts(ORG_ID,email,100,{env:{...env,...lineSwitch}});
  }
  assert.equal(pushes.length,allowed&&category==='result'&&route==='LINE'?1:0);
  const older=allowed&&category==='result'&&route==='LINE off'; // LINE off at the save: the row for the older Email has the result. The app has no sender for it.
  assert.equal(email.captures.length,older?1:0);
  const kind=category==='action'?'handover_published':'payment_confirmed';
  assert.deepEqual(await endOf({source}),[`${kind}:${older?'suppressed/line_off':!allowed||route==='LINE off'?'suppressed/turned_off'
   :category==='action'?'withheld/line_not_sent':route==='LINE'?'sent':'pending'}`]);
  if(category==='action')assert.equal((await db.query("SELECT claim_id FROM app.b033_push_reservations WHERE org_id=$1",[ORG_ID])).rowCount,0);
  // Payment confirmation already owns its neutral B010/B017 center bell.
  // B120 deliberately emits no duplicate payment-confirmation bell.
  const bell=category==='result'
   ? await db.query("SELECT r.id FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id JOIN app.b017_occurrences n ON n.org_id=e.org_id AND n.id=e.neutral_source_id WHERE e.org_id=$1 AND n.payment_id=$2 AND e.kind='payment_confirmed' AND r.principal_user_id=$3 AND r.contact_id=$4 AND r.persona='tenant'",[ORG_ID,source,USERS.tenant,contact])
   : await db.query("SELECT r.id FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id JOIN app.b120_handoff_events h ON h.id=e.b120_event_id AND h.org_id=e.org_id WHERE h.org_id=$1 AND h.source_id=$2 AND r.principal_user_id=$3",[ORG_ID,source,USERS.tenant]);
  assert.ok(bell.rowCount,"personal switch must preserve bell");
  const fallback=await db.query("SELECT f.claim_id FROM app.b033_push_fallbacks f JOIN app.b120_handoff_deliveries d ON d.claim_id=f.claim_id AND d.org_id=f.org_id JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2",[ORG_ID,source]);
  assert.equal(fallback.rowCount,0);
 });
}

test("PLT-55 same principal other contact OFF does not suppress the tenant's payment result",async()=>{
 await linked();
 const other=(await db.query("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic other owner contact') RETURNING id",[ORG_ID,USERS.tenant])).rows[0].id;
 await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action,handoff_result) VALUES($1,'owner',$2,$3,false,false)",[ORG_ID,other,USERS.tenant]);
 await paymentNotice();
 assert.equal((await sentBy()).length,1,"PLT-55 other contact must still send");
});

test("PLT-55 queued Email and LINE are suppressed after switching OFF",async()=>{
 await linked();await staffEmailOnly();
 await join();await run(false); // Staff Email queued, provider has not started.
 const payment=await paymentNotice(); // Waits for the next run.
 assert.deepEqual(await endOf({source:payment}),['payment_confirmed:pending']);
 assert.ok((await counts()).emails);
 await switches(false,false);
 await db.query("UPDATE org_members SET email_prefs=email_prefs||jsonb_build_object('handoff_result',false) WHERE org_id=$1",[ORG_ID]);
 const email=createCaptureAdapter('email');
 assert.equal((await sentBy()).length,0);
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,0);
 assert.deepEqual(await endOf({source:payment}),['payment_confirmed:suppressed/turned_off']);
});

// CoS F6 / PLT-55-AC11: durable suppression at admission is rent-only.
for (const enabledAtSend of [false, true]) {
 test(`PLT-55 F6: payment result created while OFF ends with the save, ${enabledAtSend ? 'and ON before the worker does not bring it back' : 'and stays so when the worker runs'}`, async () => {
  await linked();
  await switches(true, false);
  const payment = await confirmationSource();
  const delivery = async () => (await db.query(`SELECT d.status,d.reason FROM app.b120_handoff_deliveries d
   JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
   JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
   WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind='payment_confirmed'
    AND r.contact_id=$3 AND r.preference_key='handoff_result'`, [ORG_ID, payment, contact])).rows;
  assert.deepEqual(await delivery(), [{status: 'suppressed', reason: 'turned_off'}]);

  if (enabledAtSend) await switches(true, true);
  const email = createCaptureAdapter('email');
  assert.equal((await sentBy()).length, 0);
  await runDeliveryAttempts(ORG_ID, email, 100, {env});
  assert.equal(email.captures.length, 0);
  assert.deepEqual(await delivery(), [{status: 'suppressed', reason: 'turned_off'}]);
 });
}

test("PLT-55 invitation Email exempt with both switches OFF",async()=>{
 await switches(false,false);
 await flag('notification_events_v2');
 const invitation=(await db.query("INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash,invited_by,email,expires_at) VALUES($1,'tenant',$2,$3,$4,$5,'fixture@example.invalid','2090-12-31') RETURNING id",[ORG_ID,contact,lease,randomUUID(),USERS.admin])).rows[0].id;
 await svc(null,c=>c.query('INSERT INTO portal_invite_secrets(invitation_id,token) VALUES($1,$2)',[invitation,randomBytes(32).toString('base64url')]));
 const event=(await db.query("SELECT app.b028_produce_event($1,'invitation',$2) id",[ORG_ID,invitation])).rows[0].id;
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.filter(c=>c.sourceKind==='b028_event'&&c.sourceId===event).length,1);
});

test("PLT-55 same principal across organizations has independent delivery preferences",async()=>{
 const foreign=(await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant",[ORG2_ID,USERS.tenant])).rows[0].id;
 await switches(false,false);
 const allowed=async(org:string,id:string)=>(await db.query("SELECT app.b120_category_allowed($1,'tenant',$2,'handoff_action') allowed",[org,id])).rows[0].allowed;
 assert.equal(await allowed(ORG_ID,contact),false);
 assert.equal(await allowed(ORG2_ID,foreign),true);
});

test("PLT-55 signing and signup verification Email exempt with both switches OFF",async t=>{
 productionMailFixture(t);
 await switches(false,false);
 const {dispatchMail3}=await import("./esign/mail-v3");
 const {deliverSignupMail}=await import("./signup-mail");
 const {useEmailBinding}=await import("./mail");
 const savedMail=process.env.MAIL_PROVIDER,savedSigning=process.env.ESIGN_V3_MAIL_ENABLED;
 const sent:string[]=[];
 try {
  process.env.MAIL_PROVIDER="cloudflare";
  process.env.ESIGN_V3_MAIL_ENABLED="true";
  useEmailBinding({async send(){sent.push("verification");return {messageId:"synthetic-verification"};}});
  const signer=await sessionFor(USERS.manager,"manager");
  await dispatchMail3(signer,"signing",{to:"synthetic@example.invalid",subject:"Synthetic signing",html:"Synthetic",text:"Synthetic"},{
   mail:async message=>{assert.equal(message.to,"synthetic@example.invalid");sent.push("signing");return {ok:true,provider:"cloudflare",messageId:"synthetic-signing"};}
  });
  assert.equal(await deliverSignupMail("synthetic@example.invalid","synthetic-hash","https://example.invalid",USERS.tenant),true);
  assert.deepEqual(sent,["signing","verification"]);
 } finally {
  useEmailBinding(undefined);
  if(savedMail===undefined)delete process.env.MAIL_PROVIDER;else process.env.MAIL_PROVIDER=savedMail;
  if(savedSigning===undefined)delete process.env.ESIGN_V3_MAIL_ENABLED;else process.env.ESIGN_V3_MAIL_ENABLED=savedSigning;
 }
});

/** A message to the tenant of a kind that keeps the older way, about a payment. Its lane has no real producer for tenants yet. */
async function informed() {
 const payment=(await db.query("SELECT id FROM payments WHERE org_id=$1 AND lease_id=$2 AND paid_on IS NOT NULL ORDER BY id LIMIT 1",[ORG_ID,lease])).rows[0].id as string;
 await db.query('BEGIN');
 await db.query("ALTER TABLE app.b117_report_changes DISABLE TRIGGER USER");
 await db.query("INSERT INTO app.b117_report_changes(org_id,actor_id,request_id,payment_id,kind,digest) VALUES($1,$2,$3,$4,'withdraw','synthetic')",[ORG_ID,USERS.manager,randomUUID(),payment]);
 await db.query("ALTER TABLE app.b117_report_changes ENABLE TRIGGER USER");
 await db.query('COMMIT');
 const event=(await db.query("INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,actor_id,lease_id) VALUES($1,'payment_report_withdrawn','b117_report_changes',$2,$3,$4) RETURNING id",[ORG_ID,payment,USERS.manager,lease])).rows[0].id;
 const recipient=(await db.query("INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key) VALUES($1,$2,'tenant',$3,$4,'handoff_action') RETURNING id",[ORG_ID,event,contact,USERS.tenant])).rows[0].id;
 await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) VALUES($1,$2)",[ORG_ID,recipient]);
 return payment;
}

test("PLT-55 B120 SQL fallback files no Email for a message that is sent right after the save",async()=>{
 await linked();
 const payment=await paymentNotice();
 const queued=(await db.query("SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2",[ORG_ID,payment])).rows[0];
 const context=(await db.query("SELECT app.b120_context($1,$2,true) context",[ORG_ID,queued.recipient_id])).rows[0].context;
 assert.ok(context?.notificationId);
 const outcome=await svc(null,async c=>(await c.query("SELECT * FROM app.b120_push_fallback($1,$2,$3,$4,'line_failed')",[channel,queued.claim_id,ORG_ID,context.notificationId])).rows[0]);
 assert.deepEqual(outcome,{state:"disabled",email_claim:null,reason:null});
 assert.equal((await counts()).emails,0);
 assert.deepEqual(await endOf({source:payment}),['payment_confirmed:pending']);
});

test("PLT-55 B120 SQL fallback rechecks a queued action after OFF",async()=>{
 await linked();
 const source=await informed();
 const queued=(await db.query("SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2",[ORG_ID,source])).rows[0];
 assert.ok(queued);
 const context=(await db.query("SELECT app.b120_context($1,$2,true) context",[ORG_ID,queued.recipient_id])).rows[0].context;
 assert.ok(context?.notificationId,"materialized notification before switching OFF");
 await switches(false,true);
 const outcome=await svc(null,async c=>(await c.query("SELECT * FROM app.b120_push_fallback($1,$2,$3,$4,'line_failed')",[channel,queued.claim_id,ORG_ID,context.notificationId])).rows[0]);
 assert.equal(outcome.state,"suppressed");
 assert.equal(outcome.email_claim,null);
 const email=createCaptureAdapter('email');
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(email.captures.length,0);
});

test("PLT-55 historical same-principal preference on another contact cannot suppress current contact",async()=>{
 // A previous tenant contact may lose its user mapping while the saved
 // preference retains its original principal. The current delivery must use
 // the exact contact rather than that historical principal association.
 const previous=(await db.query("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic previous tenant') RETURNING id",[ORG_ID])).rows[0].id;
 await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action,handoff_result) VALUES($1,'tenant',$2,$3,false,false)",[ORG_ID,previous,USERS.tenant]);
 await linked();await paymentNotice();
 assert.equal((await sentBy()).length,1,"PLT-55 historical contact preference leaked to current contact");
});

test("PLT-55 F3: B120 suppressed fallback returns busy on locked handoff delivery", async () => {
 await linked();
 const source = await informed();
 const queued = (await db.query(`SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2`, [ORG_ID, source])).rows[0];
 assert.ok(queued);
 const context = (await db.query("SELECT app.b120_context($1,$2,true) context", [ORG_ID, queued.recipient_id])).rows[0].context;
 assert.ok(context?.notificationId);
 await switches(false, true);
 assert.equal((await db.query("SELECT app.b120_notification_allowed($1,$2) AS allowed", [ORG_ID, context.notificationId])).rows[0].allowed, false);
 const delivery = async () => (await db.query("SELECT * FROM app.b120_handoff_deliveries WHERE claim_id=$1", [queued.claim_id])).rows;
 const before = await delivery();
 assert.equal(before.length, 1);
 assert.equal(before[0].status, "pending");
 const fallback = () => svc(null, async c => {
  await c.query("SET LOCAL statement_timeout='750ms'");
  return (await c.query("SELECT * FROM app.b120_push_fallback($1,$2,$3,$4,'line_failed')",
   [channel, queued.claim_id, ORG_ID, context.notificationId])).rows[0];
 });
 const holder = new Client({ connectionString: process.env.DATABASE_URL });
 await holder.connect();
 try {
  await holder.query("BEGIN");
  assert.equal((await holder.query("SELECT 1 FROM app.b120_handoff_deliveries WHERE claim_id=$1 FOR UPDATE", [queued.claim_id])).rowCount, 1);
  const start = Date.now();
  assert.deepEqual(await fallback(), { state: "busy", email_claim: null, reason: null });
  assert.ok(Date.now() - start < 1500);
  assert.deepEqual(await delivery(), before);
  await holder.query("ROLLBACK");
  assert.equal((await fallback()).state, "suppressed");
 } finally {
  await holder.query("ROLLBACK");
  await holder.end();
 }
});

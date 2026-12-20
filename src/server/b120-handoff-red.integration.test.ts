// PLT-55 / amendment 15. ONLY base-existing imports; this file is copied onto 804b6cc1 by red-on-base.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { runLineRentPushes } from "./line/rent-pushes";
import { runLineRepairPushes } from "./line/repair-push";
import { runVendorDispatchPushes } from "./line/dispatch-push";
import { createCapturedLineTransport } from "./line/transport";

disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>,db:Client;
const originalFetch=globalThis.fetch,savedV2=process.env.BRAND_V2;
const env={BRAND_V2:'true',LINE_PLATFORM_ENABLED:'true',LINE_PUSH_QUOTA_GUARD:'true'};
let contact:string,lease:string,ticket:string,vendor:string,job:string;
const flags=['line_platform','line_push','line_tenant_portal','line_owner_portal','line_vendor_portal','line_rent_push','line_repair_push','line_dispatch_push','notification_delivery_v2','rent_reminders_v2','payment_results_v2'];
test.before(async()=>{clone=await cloneTestDatabase();db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();globalThis.fetch=async()=>{throw new Error('real network forbidden');};});
test.beforeEach(async()=>{
 const demo=process.env.DEMO_MODE,key=process.env.ID_DOC_ENCRYPTION_KEY;
 try{process.env.DEMO_MODE='true';process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex');await resetAndSeed();}
 finally{if(demo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=demo;if(key===undefined)delete process.env.ID_DOC_ENCRYPTION_KEY;else process.env.ID_DOC_ENCRYPTION_KEY=key;}
 process.env.BRAND_V2='true';
 await db.query("ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_brand_v3_needs_v2");
 for(const key of flags){await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[key,ORG_ID]);await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1",[ORG_ID,key]);}
 // Models the env-only legacy org that the binding review explicitly requires.
 await db.query("UPDATE organizations SET feature_flags=(feature_flags-'brand_v2')||'{\"brand_v3\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 const party=(await db.query("SELECT c.id contact,l.id lease,l.property_id property FROM contacts c JOIN lease_parties lp ON lp.org_id=c.org_id AND lp.contact_id=c.id JOIN leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id WHERE c.org_id=$1 AND c.user_id=$2 LIMIT 1",[ORG_ID,USERS.tenant])).rows[0];assert.ok(party);contact=party.contact;lease=party.lease;
 ticket=(await db.query("INSERT INTO maintenance_tickets(org_id,property_id,lease_id,ticket_number,title,reported_by_contact_id) VALUES($1,$2,$3,999998,'Synthetic',$4) RETURNING id",[ORG_ID,party.property,lease,contact])).rows[0].id;
 vendor=(await db.query("INSERT INTO contacts(org_id,is_vendor,display_name,email) VALUES($1,true,'Synthetic vendor','vendor@example.invalid') RETURNING id",[ORG_ID])).rows[0].id;
 job=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,created_by) VALUES($1,$2,'Synthetic','+886900000001','Synthetic',$3,now()+interval '1 day',$4,$5) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),vendor,USERS.admin])).rows[0].id;
});
test.after(async()=>{globalThis.fetch=originalFetch;if(savedV2===undefined)delete process.env.BRAND_V2;else process.env.BRAND_V2=savedV2;await db?.end();await clone?.cleanup();});
async function notification(kind:string,recipient=contact,related='maintenance_tickets',ref=ticket){return (await db.query("INSERT INTO notifications(org_id,event_type,template_key,recipient_contact_id,lease_id,locale,related_table,related_id,dedupe_key) VALUES($1,$2,$2,$3,$4,'zh-TW',$5,$6,$7) RETURNING id",[ORG_ID,kind,recipient,kind.startsWith('dispatch_')?null:lease,related,ref,randomUUID()])).rows[0].id as string;}
async function fallback(id:string,recipient=contact){await db.query("SELECT set_config('app.active_org_id',$1,false)",[ORG_ID]);await db.query("SELECT app.b028_delivery_enqueue($1,'line_notification',$2,$3,'email')",[ORG_ID,id,'contact:'+recipient]);}
for(const kind of ['ticket_status','approval_reminder_24h'] as const)test(`effective v3 suppresses queued B038 ${kind} LINE-fallback Email, bell retained`,async()=>{
 const id=await notification('b038_repair');
 await db.query("INSERT INTO app.b038_repair_pushes(notification_id,org_id,source_kind,source_id,ticket_id,version_id,persona,recipient_contact_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[id,ORG_ID,kind,randomUUID(),ticket,kind==='ticket_status'?null:randomUUID(),kind==='ticket_status'?'tenant':'owner',contact]);
 await fallback(id);const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,10);
 assert.equal(email.captures.length,0,'B120-RED: prohibited B038 fallback escaped');
 assert.equal((await db.query("SELECT count(*)::int n FROM notifications WHERE id=$1",[id])).rows[0].n,1,'bell row retained');
});
test('effective v3 suppresses B039 rescheduled LINE-fallback Email, bell retained',async()=>{
 const prior=await notification('dispatch_assigned',vendor,'repair_vendor_jobs',job);
 await db.query("INSERT INTO app.b039_dispatch_events(notification_id,org_id,ticket_id,job_id,vendor_contact_id,kind,status,completed_at) VALUES($1,$2,$3,$4,$5,'assigned','sent',now())",[prior,ORG_ID,ticket,job,vendor]);
 // The reschedule belongs to a replacement job; an inactive copy avoids the one-active-job invariant.
 const replacement=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,active) VALUES($1,$2,'Synthetic','+886900000001','Later',$3,now()+interval '1 day',$4,false) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),vendor])).rows[0].id;
 const id=await notification('dispatch_rescheduled',vendor,'repair_vendor_jobs',replacement);
 await db.query("INSERT INTO app.b039_dispatch_events(notification_id,org_id,ticket_id,job_id,vendor_contact_id,kind,depends_on) VALUES($1,$2,$3,$4,$5,'rescheduled',$6)",[id,ORG_ID,ticket,replacement,vendor,prior]);
 await fallback(id,vendor);const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,10);
 assert.equal(email.captures.length,0,'B120-RED: prohibited B039 rescheduled fallback escaped');
 assert.equal((await db.query("SELECT count(*)::int n FROM notifications WHERE id=$1",[id])).rows[0].n,1);
});
test('effective v3 blocks all three legacy LINE gates; v2 control stays enabled',async()=>{
 // Existing entry points, not B120 imports/schema, so base fails on policy rather than missing code.
 const line=createCapturedLineTransport({mode:'accepted'});
 await runLineRentPushes(new Date(),line,async()=>null,env);
 await runLineRepairPushes(ORG_ID,{transport:line,resolveTarget:async()=>null,env});
 await runVendorDispatchPushes(ORG_ID,{transport:line,resolveRecipient:async()=>null,origin:'https://example.invalid',env});
 assert.equal(line.calls.length,0,'B120-RED: legacy LINE escaped');
 await db.query("SELECT set_config('app.b120_env_v2','true',false)");
 const gates=async()=>(await db.query("SELECT app.b037_enabled($1) rent,app.b038_repair_enabled($1) repair,app.b039_dispatch_push_enabled($1) dispatch",[ORG_ID])).rows[0];
 assert.deepEqual(await gates(),{rent:false,repair:false,dispatch:false},'B120-RED: legacy rent_due / repair / dispatch admitted');
 await db.query("UPDATE organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1",[ORG_ID]);
 assert.deepEqual(await gates(),{rent:true,repair:true,dispatch:true});
});
test('PLT-55 amendment 2 / S8: real MGT-135 B028 reminder Email is preserved under effective v3',async()=>{
 await db.query("INSERT INTO platform_settings(key,value) VALUES('notification_events_v2',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[ORG_ID]);
 await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"notification_events_v2":true}'::jsonb WHERE id=$1`,[ORG_ID]);
 const invoice=(await db.query("SELECT i.id,i.due_date::text due FROM invoices i JOIN leases l ON l.org_id=i.org_id AND l.id=i.lease_id WHERE i.org_id=$1 AND i.balance_minor>0 AND i.status IN ('open','partially_paid') AND l.status='active' ORDER BY i.due_date LIMIT 1",[ORG_ID])).rows[0];assert.ok(invoice);
 const at=new Date(Date.parse(invoice.due+'T04:00:00Z')-3*86400000);
 const source=(await db.query('SELECT app.b010_schedule_rent($1,$2,$3) id',[ORG_ID,invoice.id,at.toISOString()])).rows[0].id;assert.ok(source);
 const event=(await db.query("SELECT app.b028_produce_event($1,'b010_source_event',$2) id",[ORG_ID,source])).rows[0].id;assert.ok(event);
 const recipient=(await db.query('SELECT recipient_key FROM app.b028_notification_event_recipients WHERE event_id=$1 ORDER BY recipient_key LIMIT 1',[event])).rows[0];assert.ok(recipient);
 await db.query("SELECT set_config('app.active_org_id',$1,false)",[ORG_ID]);
 await db.query("SELECT app.b028_delivery_enqueue($1,'b028_event',$2,$3,'email')",[ORG_ID,event,recipient.recipient_key]);
 const email=createCaptureAdapter('email');await runDeliveryAttempts(ORG_ID,email,10);assert.equal(email.captures.length,1);
 assert.equal(email.captures[0].sourceKind,'b028_event');assert.equal(email.captures[0].sourceId,event);
});

test('effective v3 rent_due produces no new B037 claim, env-only 2.0',async()=>{
 const invoice=(await db.query("SELECT i.id,i.due_date::text due FROM invoices i JOIN leases l ON l.org_id=i.org_id AND l.id=i.lease_id WHERE i.org_id=$1 AND i.balance_minor>0 AND i.status IN ('open','partially_paid') AND l.status='active' ORDER BY i.due_date LIMIT 1",[ORG_ID])).rows[0];assert.ok(invoice);
 const at=new Date(Date.parse(invoice.due+'T04:00:00Z')-3*86400000);
 const source=(await db.query("SELECT app.b010_schedule_rent($1,$2,$3) id",[ORG_ID,invoice.id,at.toISOString()])).rows[0].id;assert.ok(source,'committed rent_due fixture');
 const line=createCapturedLineTransport({mode:'accepted'});await runLineRentPushes(at,line,async()=>null,env);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b037_rent_push_claims WHERE event_id=$1",[source])).rows[0].n,0,'B120-RED: rent_due legacy claim escaped');assert.equal(line.calls.length,0);
});

for (const on of [true,false]) test(`PLT-55 legacy repair and dispatch stay bell-only with switches ${on?'ON':'OFF'}`,async()=>{
 await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action,handoff_result) VALUES($1,'tenant',$2,$3,$4,$4),($1,'vendor',$5,NULL,$4,$4)",[ORG_ID,contact,USERS.tenant,on,vendor]);
 const repair=await notification('b038_repair');
 await db.query("INSERT INTO app.b038_repair_pushes(notification_id,org_id,source_kind,source_id,ticket_id,persona,recipient_contact_id) VALUES($1,$2,'ticket_status',$3,$4,'tenant',$5)",[repair,ORG_ID,randomUUID(),ticket,contact]);
 const prior=await notification('dispatch_assigned',vendor,'repair_vendor_jobs',job);
 await db.query("INSERT INTO app.b039_dispatch_events(notification_id,org_id,ticket_id,job_id,vendor_contact_id,kind,status,completed_at) VALUES($1,$2,$3,$4,$5,'assigned','sent',now())",[prior,ORG_ID,ticket,job,vendor]);
 const replacement=(await db.query("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,active) VALUES($1,$2,'Synthetic','+886900000001','Later',$3,now()+interval '1 day',$4,false) RETURNING id",[ORG_ID,ticket,randomBytes(32).toString('hex'),vendor])).rows[0].id;
 const dispatch=await notification('dispatch_rescheduled',vendor,'repair_vendor_jobs',replacement);
 await db.query("INSERT INTO app.b039_dispatch_events(notification_id,org_id,ticket_id,job_id,vendor_contact_id,kind,depends_on) VALUES($1,$2,$3,$4,$5,'rescheduled',$6)",[dispatch,ORG_ID,ticket,replacement,vendor,prior]);
 await fallback(repair);await fallback(dispatch,vendor);
 const line=createCapturedLineTransport({mode:'accepted'}),email=createCaptureAdapter('email');
 await runLineRepairPushes(ORG_ID,{transport:line,resolveTarget:async()=>null,env});
 await runVendorDispatchPushes(ORG_ID,{transport:line,resolveRecipient:async()=>null,origin:'https://example.invalid',env});
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(line.calls.length,0);
 assert.equal(email.captures.length,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM notifications WHERE id=ANY($1::uuid[])",[[repair,dispatch]])).rows[0].n,2);
});

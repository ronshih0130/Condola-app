// TEN-53-AC7 / PLT-55-AC1: Ron 2026-12-13 payment result LINE notices. Disposable DB only.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";
import { runHandoffPushes } from "./line/handoff-pushes";
import { createCapturedLineTransport } from "./line/transport";
import { providerUserHash } from "./line/webhook";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { confirmPayment, rejectPayment } from "./domain";
import { buildStoredConsent } from "./consent";
import type { Session } from "./types";

// No .env loader. The integrator must supply a disposable database explicitly.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let lease: string, contact: string, property: string, channel: string;
const env = { BRAND_V2: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" };
const flags = ["handoff_notifications_v3", "notification_delivery_v2", "handover_records", "maint_unit_assign", "notification_center_v2"];
const savedV2 = process.env.BRAND_V2;
let fetchCalls = 0;
const oldFetch = globalThis.fetch;
async function flag(key: string, on = true, org = ORG_ID) {
 await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key,on,org]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [org,key,on]);
}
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
 assert.ok(r);({lease,property,contact}=r);
 await db.query("UPDATE contacts SET locale='zh-TW',email='synthetic@example.invalid' WHERE id=$1",[contact]);
 channel=(await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active LIMIT 1")).rows[0].id;
});
test.after(async()=>{ assert.equal(fetchCalls,0);globalThis.fetch=oldFetch;if(savedV2===undefined)delete process.env.BRAND_V2;else process.env.BRAND_V2=savedV2;await db?.end();await clone?.cleanup(); });

async function linked(targetContact = contact, userId: string = USERS.tenant) {
 for(const key of ['line_platform','line_push','line_tenant_portal']) await flag(key);
 await db.query("SELECT app.b033_liff_configure($1,'b120-test-tenant','b120-test-vendor','b120-test-owner')",[channel]);
 await db.query("SELECT app.b033_channel_verify($1)",[channel]);
 await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)",[channel,ORG_ID]);
 const to='U'+randomBytes(16).toString('hex'),pepper='b120-synthetic-pepper';
 const provider=(await db.query("SELECT line_provider_id FROM line_channels WHERE id=$1",[channel])).rows[0].line_provider_id;
 const identity=(await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state) VALUES($1,$2,$3,'tenant',true) RETURNING id",[channel,providerUserHash(provider,to,pepper),userId])).rows[0].id;
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,targetContact]);
 await db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','tenant')",[ORG_ID,targetContact,channel,identity]);
 return async()=>({to,identityPepper:pepper});
}
async function sessionFor(userId: string, role: Session["role"], kind: Session["kind"] = "staff"): Promise<Session> {
 const sessionId=randomUUID(),consent=buildStoredConsent('signup');
 await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[sessionId,userId,randomUUID()]);
 return {userId,sessionId,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',kind,role,email:'synthetic@example.invalid',name:'Synthetic',locale:'zh-TW',calendar:'gregorian',leaseId:null,consent};
}

for (const result of ["rejected", "confirmed"] as const) {
 for (const { bound, locale, coBound } of [
  {bound:true,locale:"zh-TW",coBound:false},
  {bound:false,locale:"zh-TW",coBound:false},
  {bound:true,locale:"en",coBound:false},
  {bound:false,locale:"en",coBound:false},
  {bound:true,locale:"zh-TW",coBound:true},
 ]) test(`TEN-53 payment ${result}${locale==="en"?" (en)":""}: ${bound ? "one payer LINE" : locale==="en" ? (result==="confirmed" ? "B-120 withheld, legacy Email fallback (PLT-55-AC2)" : "withheld, no LINE or Email") : "one fallback Email"}, one bell, no ${coBound?"LINE-bound ":""}co-tenant delivery`, async () => {
  for (const key of ["payment_results_v2", "notification_events_v2", "line_rent_push"]) await flag(key);
  await db.query("UPDATE contacts SET locale=$2 WHERE id=$1",[contact,locale]);
  if (!bound) await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,contact]);
  if (!bound && locale==="en") {
   for (const key of ["line_platform","line_push","line_tenant_portal"]) await flag(key);
   assert.equal((await db.query("SELECT email FROM contacts WHERE id=$1",[contact])).rows[0].email,"synthetic@example.invalid");
  }
  const payerTarget = bound ? await linked() : async () => null;
  const company = (await db.query("SELECT name FROM organizations WHERE id=$1",[ORG_ID])).rows[0].name;
  const co = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1",[ORG_ID,USERS.tenant2])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant') ON CONFLICT DO NOTHING",[ORG_ID,lease,co]);
  const coTarget = coBound ? await linked(co, USERS.tenant2) : async () => null;
  const resolveRecipient = async (target: {contactId: string}) => {
   if (target.contactId === contact) return payerTarget();
   if (target.contactId === co) return coTarget();
   return null;
  };
  const period = new Date().toISOString().slice(0,7)+"-01";
  const invoice = (await db.query("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD',$6,$6,'open') RETURNING id",[ORG_ID,property,lease,contact,randomUUID(),period])).rows[0].id;
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic result',1000,1000)",[ORG_ID,invoice]);
  const payment = (await db.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',1000,$5,'bank_transfer','submitted','tenant_portal',$6) RETURNING id",[ORG_ID,property,lease,contact,period,USERS.tenant])).rows[0].id;
  const manager = await sessionFor(USERS.manager,"manager");
  if (result === "confirmed") await confirmPayment(manager,payment);
  else await rejectPayment(manager,payment,"Synthetic reason",{quiet:true,bell:true});
  const kind = "payment_"+result;
  const recipients = (await db.query("SELECT r.contact_id,r.preference_key FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind=$3",[ORG_ID,payment,kind])).rows;
  assert.deepEqual(recipients,[{contact_id:contact,preference_key:"handoff_result"}],"payment result must queue exactly one payer handoff");
  await db.query("BEGIN");
  try {
   await asApiRole(db,"service_role");
   await db.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
   const pending = (await db.query("SELECT * FROM app.b120_pending($1,true,25)",[ORG_ID])).rows;
   assert.equal(pending.length,1,"exactly one pending handoff");
  } finally {
   await db.query("ROLLBACK");
  }
  const line = createCapturedLineTransport({mode:"accepted"});
  const email = createCaptureAdapter("email");
  for (let attempt=0;attempt<2;attempt++) {
   await runHandoffPushes(ORG_ID,{transport:line,resolveRecipient,env});
   await runDeliveryAttempts(ORG_ID,email,100,{env});
  }
  const pushes = line.calls.filter(c=>c.method==="push");
  assert.equal(pushes.length,bound?1:0);
  // PLT-55-AC2: no LINE but an email goes by Email. EN has no B-120 Email copy, so B-120 withholds
  // and the legacy B-028 confirmation Email is the fallback (same as b120-handoff.integration.test.ts 'en').
  // A quiet rejection has no legacy producer, so EN rejected stays bell-only.
  const legacyFallback = !bound && locale==="en" && result==="confirmed";
  assert.equal(email.captures.length,bound||(locale==="en"&&!legacyFallback)?0:1);
  if (legacyFallback) assert.equal(email.captures[0].sourceKind,"b028_event");
  if (!bound && locale==="en") {
   assert.deepEqual((await db.query(`SELECT d.status,d.email_attempt_id FROM app.b120_handoff_deliveries d
    JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
    WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind=$3`,[ORG_ID,payment,kind])).rows,
    [{status:"withheld",email_attempt_id:null}]);
  }
  const actualPeriod = result==="rejected"
   ? (await db.query("SELECT to_char(i.period_start,'YYYY-MM') AS month FROM payments p JOIN invoices i ON i.org_id=p.org_id AND i.id=p.rejected_row_invoice_id WHERE p.id=$1",[payment])).rows[0].month
   : (await db.query("SELECT to_char(min(i.period_start),'YYYY-MM') AS month FROM payment_allocations a JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id WHERE a.payment_id=$1",[payment])).rows[0].month;
  const month = Number(actualPeriod.slice(5));
  const expected = result==="rejected" ? `${company}未能確認你 ${month} 月的繳款回報，請查看原因。` : `${company}已確認你 ${month} 月的繳款 NT$10。`;
  if (bound) {
   const monthName = new Intl.DateTimeFormat("en", {month:"long",timeZone:"UTC"}).format(new Date(Date.UTC(2000,month-1,1)));
   const english = result==="rejected" ? `${company} couldn't confirm your payment report for ${monthName}. Please check the reason.` : `${company} has confirmed your ${monthName} payment of NT$10.`;
   if (locale==="en") {
    assert.equal(pushes[0].request.messages[0].text.split("\n")[0],english);
    assert.equal(pushes[0].request.messages[0].text.split("\n")[1],"Open Condola");
   } else {
    const next = `/t/pay?lease=${lease}&payment=${payment}&month=${actualPeriod}`;
    const url = `https://liff.line.me/b120-test-tenant?${new URLSearchParams({org:ORG_ID,next})}`;
    assert.equal(pushes[0].request.messages[0].text,`${expected}\n開啟租多啦\n${url}`);
   }
   assert.equal(pushes[0].request.to,(await payerTarget())?.to);
  }
  else if (locale==="zh-TW") assert.ok(email.captures[0].message?.text.includes(expected));
  const bells = (await db.query("SELECT r.contact_id FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id JOIN app.b017_occurrences o ON o.org_id=e.org_id AND o.id=e.neutral_source_id WHERE e.org_id=$1 AND o.payment_id=$2 AND e.kind=$3",[ORG_ID,payment,kind])).rows;
  assert.deepEqual(bells,[{contact_id:contact}]);
 });
}

test("TEN-53 payment rejected: no bill month, payer bell only", async () => {
 for (const key of ["payment_results_v2", "notification_events_v2", "line_rent_push"]) await flag(key);
 const resolveRecipient = await linked();
 const unit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,$3) RETURNING id",[ORG_ID,property,randomUUID()])).rows[0].id;
 const emptyLease = (await db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id",[ORG_ID,property,unit])).rows[0].id;
 await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,emptyLease,contact]);
 const payment = (await db.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',1000,'2090-03-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id",[ORG_ID,property,emptyLease,contact,USERS.tenant])).rows[0].id;
 await rejectPayment(await sessionFor(USERS.manager,"manager"),payment,"Synthetic reason",{quiet:true,bell:true});
 assert.deepEqual((await db.query("SELECT status::text,rejected_row_invoice_id FROM payments WHERE id=$1",[payment])).rows,[{status:"rejected",rejected_row_invoice_id:null}]);
 assert.equal((await db.query("SELECT id FROM app.b120_handoff_events WHERE org_id=$1 AND source_id=$2",[ORG_ID,payment])).rowCount,0);
 const line = createCapturedLineTransport({mode:"accepted"});
 const email = createCaptureAdapter("email");
 await runHandoffPushes(ORG_ID,{transport:line,resolveRecipient,env});
 await runDeliveryAttempts(ORG_ID,email,100,{env});
 assert.equal(line.calls.length,0);
 assert.equal(email.captures.length,0);
 const bells = (await db.query("SELECT r.contact_id FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id JOIN app.b017_occurrences o ON o.org_id=e.org_id AND o.id=e.neutral_source_id WHERE e.org_id=$1 AND o.payment_id=$2 AND e.kind='payment_rejected'",[ORG_ID,payment])).rows;
 assert.deepEqual(bells,[{contact_id:contact}]);
});

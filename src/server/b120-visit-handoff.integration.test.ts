import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { saveRepairRecord } from "./repairs";
import { asApiRole } from "./esign/line-source-guard.test";
import { createCapturedLineTransport } from "./line/transport";
import { providerUserHash } from "./line/webhook";
import { runLinePushes } from "./line/push-runner";
import { createLineRecipientResolver, rememberVerifiedRecipientOn } from "./line/recipient";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";
import {
  proposeVendorVisit,
} from "./b095-vendor-visit";

// PLT-55-AC1 / PLT-57-AC4: capture B-137 repair handoffs on a disposable DB.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic users only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
type Q = Pick<Client, "query">;
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, tenant_visit: true,
  repair_approvals: true };
const ON = { enabled: true, allowed_org_ids: [ORG_ID] };
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
  name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let currency = "", minorUnit = 0, tenantSession = "";
let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string; phone: string; name: string };
const brandEnv = process.env.BRAND_V2;
// Spec-Change B118: the original S1 question tests explicitly use outside
// slot hours; their acceptance/change/concurrency assertions remain intact.
const T1 = "2026-12-05T14:00:00.000Z";
type Fixture = { ticket: string; job: string; token: string; contact: string; version: string | null };

async function setPlatform(key: string, value: unknown, client: Q = db) {
  await client.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify(value)]);
}
async function orgFlags(org: string, patch: Record<string, unknown>, client: Q = db) {
  await client.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
}
async function session(user: string, extra = "") {
  const id = randomUUID();
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at${extra ? ",revoked_at" : ""})
    VALUES($1,$2,$3,clock_timestamp()+interval '1 hour'${extra ? ",clock_timestamp()" : ""})`, [id, user, hash(randomUUID())]);
  return id;
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  process.env.BRAND_V2 = "true";
  await db.query("UPDATE public.organizations SET plan_tier='beta' WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID]]);
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags(org, ORG_FLAGS);
  for (const k of ["vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals"]) await setPlatform(k, ON);
  const row = (await db.query(`SELECT l.id,l.property_id,l.unit_id,l.target_room_id,c.id contact,c.user_id::text uid,c.phone_e164,c.display_name
    FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
     AND c.phone_e164 IS NOT NULL AND c.user_id IS NOT NULL
    WHERE l.org_id=$1 AND l.status::text<>'draft' ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0];
  assert.ok(row, "a seeded lease with a signed-up primary tenant who has a phone");
  lease = { id: row.id, property: row.property_id, unit: row.unit_id, room: row.target_room_id, contact: row.contact, user: row.uid,
    phone: row.phone_e164, name: row.display_name };
  const money = (await db.query(`SELECT p.currency::text currency,r.minor_unit FROM public.properties p
    JOIN public.organizations o ON o.id=p.org_id JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency
    WHERE p.id=$1`, [lease.property])).rows[0];
  currency = money.currency.trim(); minorUnit = money.minor_unit;
  // One current owner with an approval threshold (as in the B-097 test), so an estimate over it waits for the owner.
  const owner = (await db.query(`SELECT po.id FROM public.property_owners po WHERE po.org_id=$1 AND po.property_id=$2
    ORDER BY po.id LIMIT 1`, [ORG_ID, lease.property])).rows[0];
  assert.ok(owner, "the lease property has an owner");
  await db.query(`UPDATE public.property_owners SET effective_from=CURRENT_DATE-1,effective_to=CURRENT_DATE
    WHERE org_id=$1 AND property_id=$2 AND id<>$3`, [ORG_ID, lease.property, owner.id]);
  await db.query(`UPDATE public.property_owners SET repair_approval_threshold_minor=500000,effective_from=CURRENT_DATE-1,effective_to=NULL
    WHERE id=$1`, [owner.id]);
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,
    [admin.sessionId, USERS.admin, hash(randomUUID())]);
  tenantSession = await session(lease.user);
});

test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

async function vendorContact(org = ORG_ID) {
  return (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,$2,'+886900000095','plumbing') RETURNING id::text`, [org, `B-095 師傅 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
}
/** A repair on the seeded lease reported by its tenant, with an assigned vendor's accepted case-collaboration job, a current
 * estimate version (under the owner threshold unless `amount` says otherwise) and a 在家 visit choice. */
async function fixture(opts: { choice?: "home" | "authorised_entry" | null; accept?: "accepted" | "declined" | null; estimate?: boolean;
  amount?: number; org?: string } = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken();
  const contact = await vendorContact(org);
  await bindVendor(contact);
  const place = org === ORG_ID ? lease.property
    : (await db.query("SELECT id FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [org])).rows[0].id;
  const onLease = org === ORG_ID;
  assert.equal((await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,reported_by_user,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
      $3,$5,$6,$7,$8,$9,category,priority,'assigned','廚房水龍頭漏水',cost_bearer,owner_approval,$4
    FROM public.maintenance_tickets WHERE org_id=$10 ORDER BY id LIMIT 1`,
  [ticket, org, place, contact, onLease ? lease.unit : null, onLease ? lease.room : null, onLease ? lease.id : null,
    onLease ? lease.contact : null, onLease ? lease.user : null, ORG_ID])).rowCount, 1);
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'B-095 vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp(),NULL,'廚房水龍頭漏水',$5)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin]);
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job,token]);
  const decision = opts.accept === undefined ? "accepted" : opts.accept;
  if (decision) await db.query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,$4,$5)",
    [job, org, ticket, decision, randomUUID()]);
  const choice = opts.choice === undefined ? "home" : opts.choice;
  if (choice && onLease) await visit(ticket, choice, choice === "home" ? ["weekday_day", "weekend"] : [], "reported");
  let version: string | null = null;
  if (opts.estimate !== false && onLease) version = await estimate(ticket, opts.amount ?? 100);
  return { ticket, job, token, contact, version };
}
async function visit(ticket: string, choice: string, slots: string[], reason: string) {
  await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [ORG_ID, ticket, lease.id, choice, slots, reason, lease.user, lease.contact, randomUUID()]);
}
async function estimate(ticket: string, amount: number) {
  const r = await svc(USERS.admin, async client => (await client.query(`SELECT app.b013_submit_estimate(
      $1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,$7::bigint,$5::text,$6::smallint,'Repair tap','[]'::jsonb,$8::bytea) r`,
  [ORG_ID, admin.sessionId, randomUUID(), ticket, currency, minorUnit, amount, createHash("sha256").update(ticket + amount).digest()])).rows[0].r);
  assert.equal(r.status, "recorded");
  return String(r.version_id);
}

const ready = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true",
  LINE_PUSH_MONTHLY_LIMIT: "50", BRAND_V2: "true", LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const pepper = randomBytes(32).toString("hex");
const resolver = createLineRecipientResolver(ready, async () => ({secret: "synthetic", identityPepper: pepper, destination: "synthetic"}));
let channel: string, provider: string;
const targets = new Map<string, { to: string; identityPepper: string }>();
async function linkContact(contact: string, user: string, persona: "tenant" | "owner" | "vendor") {
  const to = "U" + randomBytes(16).toString("hex"), identityPepper = pepper;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
    VALUES($1,$2,$3,$4,true) RETURNING id`, [channel,providerUserHash(provider,to,identityPepper),user,persona])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,
    identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1',$5)`, [ORG_ID,contact,channel,identity,persona]);
  assert.equal(await svc(null, c => rememberVerifiedRecipientOn(c, {orgId: ORG_ID, channelId: channel, contactId: contact, persona, providerId: provider, subject: to, identityPepper}, ready)), 1);
  return { to, identityPepper };
}

async function bindVendor(contact: string) {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, user+"@example.invalid"]);
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG_ID,contact,user,hash(randomUUID()),USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID,contact,user,invite]);
  targets.set(contact, await linkContact(contact,user,"vendor"));
}

test("PLT55_REPAIR_HANDOFFS: dispatch, tenant visit question, tenant acceptance; status update stays bell-only", async () => {
  const flags = ["line_platform","line_push","notification_delivery_v2","line_repair_push","line_dispatch_push",
    "line_tenant_portal","line_vendor_portal","notification_center_v2","handoff_notifications_v3","vendor_account"];
  for (const key of flags) await setPlatform(key, ON);
  await orgFlags(ORG_ID, Object.fromEntries(flags.map(key => [key,true])));
  const ch = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0];
  channel=ch.id; provider=ch.line_provider_id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel,ORG_ID]);
  const other = (await db.query(`SELECT c.id,c.user_id FROM contacts c JOIN lease_parties lp ON lp.org_id=c.org_id AND lp.contact_id=c.id
    WHERE c.org_id=$1 AND c.is_tenant AND c.user_id IS NOT NULL AND c.id<>$2 AND c.user_id<>$3 AND lp.lease_id<>$4 LIMIT 1`,
    [ORG_ID,lease.contact,lease.user,lease.id])).rows[0];
  assert.ok(other);
  targets.set(other.id, await linkContact(other.id,other.user_id,"tenant"));
  targets.set(lease.contact, await linkContact(lease.contact,lease.user,"tenant"));
  const f=await fixture();
  await db.query("UPDATE contacts SET locale='zh-TW' WHERE id=ANY($1::uuid[])", [[f.contact,lease.contact,other.id]]);
  await setPlatform("line_push", {...ON,allowed_contact_ids:[...targets.keys()]});
  const labels=(await db.query(`SELECT o.name company,p.name property,to_char($2::timestamptz AT TIME ZONE p.timezone,'YYYY-MM-DD') date,
    to_char($2::timestamptz AT TIME ZONE p.timezone,'HH24:MI') time FROM organizations o JOIN properties p ON p.org_id=o.id
    WHERE p.id=$1`,[lease.property,T1])).rows[0];
  const run=async () => {
    const transport=createCapturedLineTransport({mode:"accepted"});
    await runLinePushes({env:ready,transport,resolver,origin:"https://example.invalid"});
    return transport.calls;
  };
  function expectPush(calls: Awaited<ReturnType<typeof run>>, contact: string, sentence: string, message: string) {
    assert.equal(calls.length,1,message);
    const call=calls[0];
    assert.ok(call.method==="push");
    assert.equal(call.request.to,targets.get(contact)!.to);
    assert.equal(call.request.messages[0].type,"text");
    assert.equal((call.request.messages[0] as {text:string}).text.split("\n")[0],sentence);
  }
  // On the old head the proposal is never admitted, independent of runner behavior.
  const proposal=await proposeVendorVisit(f.token,{requestId:randomUUID(),start:T1,reason:null});
  assert.equal(proposal.status,"recorded");
  assert.ok("appointmentId" in proposal);
  const appointment=proposal.appointmentId;
  assert.equal((await db.query("SELECT 1 FROM app.b120_handoff_events WHERE org_id=$1 AND kind='visit_proposed' AND source_id=$2",
    [ORG_ID,appointment])).rowCount,1,"PLT55_VISIT_PROPOSED_ADMISSION");
  // Dispatch uses its own flag; the visit question remains pending while its flag is off.
  await orgFlags(ORG_ID,{line_repair_push:false});
  expectPush(await run(),f.contact,`${labels.company}派給你一件維修：${labels.property}・廚房水龍頭漏水。`,"dispatch");
  await orgFlags(ORG_ID,{line_repair_push:true});
  await db.query("UPDATE line_account_links SET notification_opt_in=false WHERE org_id=$1 AND contact_id=$2",[ORG_ID,lease.contact]);
  assert.equal((await run()).length,0,"tenant LINE opt-in is required");
  await db.query("UPDATE line_account_links SET notification_opt_in=true WHERE org_id=$1 AND contact_id=$2",[ORG_ID,lease.contact]);
  expectPush(await run(),lease.contact,`${labels.company}安排的師傅希望於 ${labels.date} ${labels.time} 到場處理「廚房水龍頭漏水」，請確認是否方便。`,"tenant visit question; other bound tenant receives nothing");
  assert.equal((await run()).length,0,"no duplicate send");
  await db.query("BEGIN");
  try {
    await asApiRole(db,"service_role");
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[lease.user]);
    const response=(await db.query("SELECT app.b088_respond_time($1,$1,'live',$2,true,$3,$4,$5,'accepted',ARRAY[]::text[]) r",
      [ORG_ID,tenantSession,f.ticket,randomUUID(),appointment])).rows[0].r;
    assert.equal(response.status,"recorded");
    await db.query("COMMIT");
  } catch(error) { await db.query("ROLLBACK"); throw error; }
  expectPush(await run(),f.contact,`${labels.property}的到場時間 ${labels.date} ${labels.time} 已確認。`,"vendor confirmation");
  await saveRepairRecord(admin,f.ticket,{status:"in_progress",note:"Synthetic status change",internal:false,vendorName:"",
    estimated:"",finalCost:"",costBearer:"undecided",scheduledOn:"",completedOn:"",postExpense:false});
  assert.equal((await run()).length,0,"PLT55 status-only update");
});

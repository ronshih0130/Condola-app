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
import { bindFirstReleaseLinePolicy, SHARED_FIRST_RELEASE_LINE_EVENTS } from "./line/first-release-events";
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
const T1 = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10) + "T14:00:00.000Z";
const T2 = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10) + "T14:00:00.000Z";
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
    WHERE l.org_id=$1 AND l.status='active' AND l.start_date<=current_date AND (l.end_date IS NULL OR l.end_date>=current_date) ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0];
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
  amount?: number; org?: string; oldDispatch?: boolean; oldSharing?: boolean; reporter?: { id: string; user_id: string } } = {}): Promise<Fixture> {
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
    onLease ? opts.reporter?.id ?? lease.contact : null, onLease ? opts.reporter?.user_id ?? lease.user : null, ORG_ID])).rowCount, 1);
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id,created_at)
    VALUES($1,$2,$3,'B-095 vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp()-CASE WHEN $8 THEN interval '4 days' ELSE interval '0' END,NULL,'廚房水龍頭漏水',$5,clock_timestamp()-CASE WHEN $7 THEN interval '4 days' ELSE interval '0' END)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin, opts.oldDispatch ?? false, opts.oldSharing ?? false]);
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job,token]);
  const decision = opts.accept === undefined ? "accepted" : opts.accept;
  if (decision) await db.query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,$4,$5)",
    [job, org, ticket, decision, randomUUID()]);
  const choice = opts.choice === undefined ? "home" : opts.choice;
  if (choice && onLease) await visit(ticket, choice, choice === "home" ? ["weekday_day", "weekend"] : [], "reported", opts.reporter);
  let version: string | null = null;
  if (opts.estimate !== false && onLease) version = await estimate(ticket, opts.amount ?? 100);
  return { ticket, job, token, contact, version };
}
async function visit(ticket: string, choice: string, slots: string[], reason: string, reporter?: { id: string; user_id: string }) {
  await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [ORG_ID, ticket, lease.id, choice, slots, reason, reporter?.user_id ?? lease.user, reporter?.id ?? lease.contact, randomUUID()]);
}
async function estimate(ticket: string, amount: number) {
  const r = await svc(USERS.admin, async client => (await client.query(`SELECT app.b013_submit_estimate(
      $1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,$7::bigint,$5::text,$6::smallint,'Repair tap','[]'::jsonb,$8::bytea) r`,
  [ORG_ID, admin.sessionId, randomUUID(), ticket, currency, minorUnit, amount, createHash("sha256").update(ticket + amount).digest()])).rows[0].r);
  assert.equal(r.status, "recorded");
  return String(r.version_id);
}

const ready = { B137_LINE_PUSH_ENABLED: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true",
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

test("PLT55_REPAIR_HANDOFFS: dispatch, tenant visit question, tenant acceptance; status update stays bell-only", async t => {
  // Pin the app origin as CI does not set one; otherwise vendor links fall back to the local http loopback.
  const priorSite = process.env.CONDOLA_SITE_URL;
  process.env.CONDOLA_SITE_URL = "https://staging.condola.app";
  t.after(() => { if (priorSite === undefined) delete process.env.CONDOLA_SITE_URL; else process.env.CONDOLA_SITE_URL = priorSite; });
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
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID,lease.id,other.id]);
  targets.set(lease.contact, await linkContact(lease.contact,lease.user,"tenant"));
  const f=await fixture();
  await db.query("UPDATE contacts SET locale='zh-TW' WHERE id=ANY($1::uuid[])", [[f.contact,lease.contact,other.id]]);
  await setPlatform("line_push", {...ON,allowed_contact_ids:[...targets.keys()]});
  const labels=(await db.query(`SELECT o.name company,p.name property,to_char($2::timestamptz AT TIME ZONE p.timezone,'YYYY-MM-DD') date,
    to_char($2::timestamptz AT TIME ZONE p.timezone,'HH24:MI') time FROM organizations o JOIN properties p ON p.org_id=o.id
    WHERE p.id=$1`,[lease.property,T1])).rows[0];
  const run=async (origin: string | null = "https://example.invalid", mode: "accepted" | "timeout" = "accepted") => {
    const transport=createCapturedLineTransport({mode});
    await runLinePushes({env:ready,transport,resolver,origin:origin ?? undefined});
    return transport.calls;
  };
  function expectPush(calls: Awaited<ReturnType<typeof run>>, contact: string, sentence: string, message: string) {
    assert.equal(calls.length,1,message);
    const call=calls[0];
    assert.ok(call.method==="push");
    assert.equal(call.request.to,targets.get(contact)!.to);
    assert.equal(call.request.messages[0].type,"text");
    const messageText = (call.request.messages[0] as {text:string}).text;
    const lastBreak = messageText.lastIndexOf("\n");
    assert.equal(messageText.slice(0,lastBreak), sentence + "\n開啟租多啦");
    assert.match(messageText.slice(lastBreak+1), /^https:\/\//);
  }
  const prepare = async (opts: Parameters<typeof fixture>[0] = {}) => {
    const next = await fixture(opts);
    await db.query("UPDATE contacts SET locale='zh-TW' WHERE id=$1",[next.contact]);
    await setPlatform("line_push", {...ON,allowed_contact_ids:[...targets.keys()]});
    return next;
  };
  const propose = async (next: Fixture, start = T1) => {
    const result = await proposeVendorVisit(next.token,{requestId:randomUUID(),start,reason:null});
    assert.equal(result.status,"recorded");
    assert.ok("appointmentId" in result);
    return result.appointmentId;
  };
  const respond = async (next: Fixture, appointmentId: string, response: "accepted" | "change_requested") => {
    await db.query("BEGIN");
    try {
      await asApiRole(db,"service_role");
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[lease.user]);
      const result = (await db.query("SELECT app.b088_respond_time($1,$1,'live',$2,true,$3,$4,$5,$6,$7::text[]) r",
        [ORG_ID,tenantSession,next.ticket,randomUUID(),appointmentId,response,response==="accepted"?[]:["weekday_evening"]])).rows[0].r;
      assert.equal(result.status,"recorded");
      await db.query("COMMIT");
    } catch(error) { await db.query("ROLLBACK"); throw error; }
  };
  const retire = async (next: Fixture) => {
    await db.query("UPDATE repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1",[next.job]);
  };
  // On the old head the proposal is never admitted, independent of runner behavior.
  const proposal=await proposeVendorVisit(f.token,{requestId:randomUUID(),start:T1,reason:null});
  assert.equal(proposal.status,"recorded");
  assert.ok("appointmentId" in proposal);
  const appointment=proposal.appointmentId;
  assert.equal((await db.query("SELECT 1 FROM app.b120_handoff_events WHERE org_id=$1 AND kind='visit_proposed' AND source_id=$2",
    [ORG_ID,appointment])).rowCount,1,"PLT55_VISIT_PROPOSED_ADMISSION");
  // Dispatch uses its own flag; the visit question remains pending while its flag is off.
  await orgFlags(ORG_ID,{line_repair_push:false});
  // Every fixture copies the same UUID-first seed category, which can vary across databases.
  const repairLabel = (await db.query(`SELECT CASE category WHEN 'plumbing' THEN '漏水' WHEN 'electrical' THEN '電力' END AS label
    FROM public.maintenance_tickets WHERE org_id=$1 AND id=$2`, [ORG_ID,f.ticket])).rows[0].label;
  expectPush(await run(),f.contact,`${labels.company}派給你一件維修：${labels.property}・${repairLabel}。`,"dispatch");
  await orgFlags(ORG_ID,{line_repair_push:true});
  await db.query("UPDATE line_account_links SET notification_opt_in=false WHERE org_id=$1 AND contact_id=$2",[ORG_ID,lease.contact]);
  assert.equal((await run()).length,0,"tenant LINE opt-in is required");
  await db.query("UPDATE line_account_links SET notification_opt_in=true WHERE org_id=$1 AND contact_id=$2",[ORG_ID,lease.contact]);
  expectPush(await run(),lease.contact,`${labels.company}安排的師傅希望於 ${labels.date} ${labels.time} 到場處理「${repairLabel}」，請確認是否方便。`,"tenant visit question; other bound tenant receives nothing");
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
  // The older repair lane never runs for a 3.0 company, also with every switch on: no LINE message and no Email in its place.
  assert.equal((await db.query("SELECT app.b038_repair_enabled($1) AS on",[ORG_ID])).rows[0].on,false,"PLT55 status-only update: the lane is off");
  assert.equal((await db.query("SELECT 1 FROM app.b038_repair_pushes WHERE org_id=$1",[ORG_ID])).rowCount,0,"PLT55 status-only update: nothing is queued");
  assert.equal((await db.query("SELECT 1 FROM app.b028_delivery_attempts d JOIN public.notifications n ON n.id=d.source_id WHERE d.org_id=$1 AND n.event_type='ticket_status'",[ORG_ID])).rowCount,0,"PLT55 status-only update: no Email");
  await t.test("hub #509: all three repair handoffs reach EN LINE recipients", async () => {
    const next=await prepare();
    await db.query("UPDATE contacts SET locale='en' WHERE id=ANY($1::uuid[])", [[next.contact,lease.contact]]);
    async function expectEnPush(contact: string, sentence: string) {
      const calls=await run();
      assert.equal(calls.length,1);
      const call=calls[0];
      assert.ok(call.method==="push");
      assert.equal(call.request.to,targets.get(contact)!.to);
      assert.equal(call.request.messages[0].type,"text");
      const text=(call.request.messages[0] as {text:string}).text;
      const lines=text.split("\n");
      assert.equal(lines.length,3);
      assert.equal(lines[0],sentence);
      assert.equal(lines[1],"Open Condola");
      assert.match(lines[2],/^https:\/\//);
    }
    try {
      await expectEnPush(next.contact,`${labels.company} has assigned you a repair job: ${labels.property} · ${repairLabel}.`);
      const appointmentId=await propose(next);
      await expectEnPush(lease.contact,`${labels.company}'s technician would like to come on ${labels.date} at ${labels.time} to handle "${repairLabel}". Please confirm whether that works for you.`);
      await respond(next,appointmentId,"accepted");
      await expectEnPush(next.contact,`The arrival time for ${labels.property}, ${labels.date} at ${labels.time}, is confirmed.`);
      assert.equal((await run()).length,0);
    } finally {
      await db.query("UPDATE contacts SET locale='zh-TW' WHERE id=$1", [lease.contact]);
      await retire(next);
    }
  });
  await t.test("no origin skips vendor dispatch and logs once", async t => {
    const next=await prepare();
    const second=await prepare();
    const log=t.mock.method(console,"error", () => {});
    assert.equal((await run(null)).length,0);
    assert.deepEqual(log.mock.calls.filter(call => call.arguments[0]==="b120_vendor_push_origin_unset").map(call => call.arguments),
      [["b120_vendor_push_origin_unset",2]]);
    assert.equal((await run()).length,2);
    await retire(next);
    await retire(second);
  });
  await t.test("old job shared now dispatches", async () => {
    const next=await prepare({oldDispatch:true});
    expectPush(await run(),next.contact,`${labels.company}派給你一件維修：${labels.property}・${repairLabel}。`,"fresh sharing dispatch");
    assert.equal((await run()).length,0);
    await retire(next);
  });
  await t.test("old job shared four days ago is suppressed and settled", async () => {
    const next=await prepare({oldDispatch:true,oldSharing:true});
    // F14: the org probe signals stale work without exposing a sendable claim.
    const markers=await svc(null,async c=>{
      await bindFirstReleaseLinePolicy(c);
      const stale=await c.query("SELECT * FROM app.f14_b120_pending($1,true,100) WHERE stale",[ORG_ID]);
      // A payment-only pass must leave this dispatch to its own lane.
      await c.query("SELECT * FROM app.b120_pending_line($1,true,$2,1,$3::jsonb)",
        [ORG_ID,["payment_confirmed"],JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS)]);
      return stale.rows;
    });
    assert.ok(markers.length>0);
    for(const marker of markers)assert.deepEqual(marker,{claim_id:null,recipient_id:null,kind:null,persona:null,stale:true});
    assert.deepEqual((await db.query(`SELECT d.status,d.attempted_at FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind='dispatch_assigned'`,[ORG_ID,next.job])).rows,
      [{status:"pending",attempted_at:null}]);
    assert.equal((await run()).length,0);
    const delivery=(await db.query(`SELECT d.status,d.reason FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      WHERE e.source_id=$1 AND e.kind='dispatch_assigned'`,[next.job])).rows[0];
    assert.deepEqual(delivery,{status:"suppressed",reason:"repair_handoff_stale"});
    await retire(next);
  });
  await t.test("F14 respects the personal action switch before settling a stale dispatch", async () => {
    const next=await prepare({oldDispatch:true,oldSharing:true});
    await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action)
      VALUES($1,'vendor',$2,false)`,[ORG_ID,next.contact]);
    assert.equal((await run()).length,0);
    assert.deepEqual((await db.query(`SELECT d.status,d.reason FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind='dispatch_assigned'`,[ORG_ID,next.job])).rows,
      [{status:"suppressed",reason:"suppressed_by_preference"}]);
    await retire(next);
  });
  await t.test("declined and reassigned jobs cannot dispatch", async () => {
    const declined=await prepare({accept:"declined"});
    assert.equal((await run()).length,0);
    await retire(declined);
    const proxy=await prepare({accept:null});
    const event=(await db.query(`INSERT INTO app.b119_vendor_acceptance_events
      (org_id,ticket_id,vendor_job_id,vendor_contact_id,kind,actor_user_id,source,request_id)
      VALUES($1,$2,$3,$4,'staff_proxy_accepted',$5,'phone',$6) RETURNING id`,
      [ORG_ID,proxy.ticket,proxy.job,proxy.contact,USERS.admin,randomUUID()])).rows[0].id;
    await db.query(`INSERT INTO app.b105_vendor_job_decisions
      (org_id,ticket_id,vendor_job_id,decision,request_id,acceptance_origin,proxy_event_id,superseded_at)
      VALUES($1,$2,$3,'declined',$4,'staff_proxy',$5,clock_timestamp())`,
      [ORG_ID,proxy.ticket,proxy.job,randomUUID(),event]);
    assert.equal((await run()).length,0,"decline after staff proxy acceptance");
    await retire(proxy);
    const reassigned=await prepare();
    await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1",[reassigned.ticket,await vendorContact()]);
    assert.equal((await run()).length,0);
    await retire(reassigned);
    const replacementContact=await vendorContact();
    await bindVendor(replacementContact);
    await db.query("UPDATE contacts SET locale='zh-TW' WHERE id=$1",[replacementContact]);
    await setPlatform("line_push", {...ON,allowed_contact_ids:[...targets.keys()]});
    await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1",[reassigned.ticket,replacementContact]);
    const replacementJob=randomUUID(), token=newVendorToken();
    await db.query(`INSERT INTO public.repair_vendor_jobs
      (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
       scope,sharing_approved_at,shared_description,vendor_contact_id)
      VALUES($1,$2,$3,'Replacement vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '1 day',$5,
       'case_collaboration',clock_timestamp(),'廚房水龍頭漏水',$6)`,
      [replacementJob,ORG_ID,reassigned.ticket,hashVendorToken(token),USERS.admin,replacementContact]);
    await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)",[replacementJob,token]);
    expectPush(await run(),replacementContact,`${labels.company}派給你一件維修：${labels.property}・${repairLabel}。`,"newly assigned vendor gets its own dispatch");
    assert.equal((await run()).length,0);
    await db.query("UPDATE repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1",[replacementJob]);
  });
  await t.test("provider timeout then retry sends exactly once successfully", async () => {
    const next=await prepare();
    // An ambiguous provider timeout is retryable with the same LINE key.
    const failed=await run("https://example.invalid","timeout");
    assert.equal(failed.length,1);
    const retried=await run();
    expectPush(retried,next.contact,`${labels.company}派給你一件維修：${labels.property}・${repairLabel}。`,"eventual dispatch");
    assert.ok(failed[0].method==="push" && retried[0].method==="push");
    assert.equal(retried[0].request.headers["X-Line-Retry-Key"],failed[0].request.headers["X-Line-Retry-Key"]);
    assert.equal((await run()).length,0,"no third attempt after successful retry");
    const deliveries=(await db.query(`SELECT d.status,pr.status AS reservation_status,pr.attempt_count
      FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      JOIN app.b033_push_reservations pr ON pr.org_id=d.org_id AND pr.claim_id=d.claim_id
      WHERE e.source_id=$1 AND e.kind='dispatch_assigned'`,[next.job])).rows;
    assert.deepEqual(deliveries,[{status:"sent",reservation_status:"settled",attempt_count:2}]);
    await retire(next);
  });
  await t.test("TEN-56 H2 accepted question after captured timeout can settle without reauthorization", async () => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    const appointment=await propose(next);
    const calls=await run("https://example.invalid","timeout");
    assert.ok(calls.length===1 && calls[0].method==="push");
    const claim=calls[0].request.headers["X-Line-Retry-Key"];
    await respond(next,appointment,"accepted");
    const state=async()=> (await db.query(`SELECT d.status,r.status reservation,x.status delivery,
      app.b120_authorized(d.org_id,d.recipient_id,true) authorized FROM app.b120_handoff_deliveries d
      JOIN app.b033_push_reservations r USING(org_id,claim_id) JOIN public.deliveries x ON x.org_id=r.org_id AND x.b033_claim_id=r.claim_id
      WHERE d.org_id=$1 AND d.claim_id=$2 AND x.channel='line'`,[ORG_ID,claim])).rows;
    assert.deepEqual(await state(),[{status:"pending",reservation:"unknown",delivery:"queued",authorized:false}]);
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.platform_settings SET key='fixture-before-drain' WHERE key='line_push'");
      await db.query(`INSERT INTO public.platform_settings(key,value,updated_at) VALUES('line_push','{"enabled":false}',now()-interval '10 minutes')`);
      await db.query("UPDATE public.platform_settings SET key='fixture-opr-before-drain' WHERE key='owner_payment_reminders'");
      await db.query(`INSERT INTO public.platform_settings(key,value,updated_at) VALUES('owner_payment_reminders','{"enabled":false}',now()-interval '10 minutes')`);
      await db.query(`UPDATE app.b120_handoff_deliveries SET attempted_at=now()-interval '20 minutes' WHERE claim_id=$1`,[claim]);
      await db.query(`UPDATE public.notifications SET created_at=now()-interval '21 minutes' WHERE id IN
        (SELECT notification_id FROM app.b120_handoff_deliveries WHERE claim_id=$1)`,[claim]);
      await db.query(`UPDATE app.b033_push_reservations SET created_at=now()-interval '20 minutes',started_at=now()-interval '20 minutes',
        completed_at=now()-interval '19 minutes',notification_deadline=now()-interval '15 minutes' WHERE claim_id=$1`,[claim]);
      await db.query("UPDATE public.deliveries SET queued_at=now()-interval '20 minutes' WHERE b033_claim_id=$1",[claim]);
      await db.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
      if ((await db.query("SELECT to_regprocedure('app.line_settle_uncertain(uuid,uuid,timestamptz,text[],boolean,text)') IS NOT NULL ok")).rows[0].ok) {
        const ref="sha256/"+hash(ORG_ID+"/app.b120_handoff_deliveries/"+claim);
        const args=[ORG_ID,randomUUID(),[ref]];
        const plan=(await db.query("SELECT * FROM app.line_settle_uncertain($1,$2,now()-interval '7 minutes',$3)",args)).rows[0];
        assert.equal(plan.result,"would_settle");
        await db.query("SET LOCAL statement_timeout='30s'");
        await db.query("SELECT set_config('app.line_drain_verified_run',$1,true)",[args[1]]);
        assert.equal((await db.query("SELECT result FROM app.line_settle_uncertain($1,$2,now()-interval '7 minutes',$3,false,$4)",
          [...args,plan.plan_digest])).rows[0].result,"settled");
      }
      const after=await state();
      if (after[0].reservation==="unknown") assert.fail("LINE_DRAIN_H2_VISIT");
      assert.deepEqual(after,[{status:"suppressed",reservation:"expired",delivery:"failed",authorized:false}]);
    } finally {
      await db.query("ROLLBACK");
      await retire(next);
    }
  });
  await t.test("a refused expired proposal leaves no handoff event", async subtest => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    const events=async()=>(await db.query("SELECT count(*)::int n FROM app.b120_handoff_events WHERE org_id=$1 AND kind='visit_proposed'",[ORG_ID])).rows[0].n as number;
    const before=await events();
    const clock=subtest.mock.method(Date,"now",()=>Date.parse(T1));
    try {
      assert.deepEqual(await proposeVendorVisit(next.token,{requestId:randomUUID(),start:T1,reason:null}),{status:"rejected_invalid"});
    } finally { clock.mock.restore(); }
    assert.equal(await events(),before);
    await propose(next,T1);
    assert.equal(await events(),before+1);
    await run();
    await retire(next);
  });
  await t.test("past proposal cannot push", async subtest => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    // Seed a previously valid proposal, then run delivery after its start.
    const start = new Date(Date.now()-86400000).toISOString().slice(0,10)+"T14:00:00.000Z";
    const clock = subtest.mock.method(Date, "now", () => Date.parse(start) - 60_000);
    try { await propose(next, start); } finally { clock.mock.restore(); }
    assert.equal((await run()).length,0);
    await retire(next);
  });
  await t.test("re-proposal sends only the latest question; accept-change suppresses confirmation; final agreement sends once", async () => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    await propose(next);
    const second=await propose(next,T2);
    const calls=await run();
    assert.equal(calls.length,1);
    const local=(await db.query("SELECT to_char($1::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD HH24:MI') AS time FROM properties WHERE id=$2",[T2,lease.property])).rows[0].time;
    expectPush(calls,lease.contact,`${labels.company}安排的師傅希望於 ${local} 到場處理「${repairLabel}」，請確認是否方便。`,"latest proposal only");
    await respond(next,second,"accepted");
    await respond(next,second,"change_requested");
    assert.equal((await run()).length,0);
    const final=await propose(next,T1);
    assert.equal((await run()).length,1);
    await respond(next,final,"accepted");
    expectPush(await run(),next.contact,`${labels.property}的到場時間 ${labels.date} ${labels.time} 已確認。`,"final agreement");
    assert.equal((await run()).length,0);
    await retire(next);
  });
  await t.test("ended reporting lease suppresses pending question", async () => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    await propose(next);
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[lease.id]);
    assert.equal((await run()).length,0);
    await retire(next);
    await db.query("UPDATE leases SET status='active' WHERE id=$1",[lease.id]);
  });

  async function replaceLease(contact: string) {
    const replacement=(await db.query(`INSERT INTO public.leases
      (org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor)
      SELECT org_id,property_id,unit_id,target_unit_id,target_room_id,'active',current_date,NULL,currency,rent_amount_minor
      FROM public.leases WHERE id=$1 RETURNING id`,[lease.id])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,replacement,contact]);
    return replacement;
  }
  await t.test("ended lease renewed by the reporter still receives the question", async () => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    await propose(next);
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[lease.id]);
    const replacement=await replaceLease(lease.contact);
    expectPush(await run(),lease.contact,`${labels.company}安排的師傅希望於 ${labels.date} ${labels.time} 到場處理「${repairLabel}」，請確認是否方便。`,"reporter on current lease");
    assert.equal((await run()).length,0);
    await retire(next);
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[replacement]);
    await db.query("UPDATE leases SET status='active' WHERE id=$1",[lease.id]);
  });
  await t.test("ended lease replaced by a different tenant suppresses the question", async () => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    await propose(next);
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[lease.id]);
    const replacement=await replaceLease(other.id);
    assert.equal((await run()).length,0,"neither former reporter nor replacement tenant gets a push");
    await retire(next);
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[replacement]);
    await db.query("UPDATE leases SET status='active' WHERE id=$1",[lease.id]);
  });
  await t.test("old co-tenant reporter absent from the renewal receives no question", async () => {
    const next=await prepare({reporter:other});
    assert.equal((await run()).length,1);
    const appointmentId=await propose(next);
    const recipient=(await db.query(`SELECT app.b120_authorized(r.org_id,r.id,true) AS authorized
      FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id AND e.org_id=r.org_id
      WHERE e.org_id=$1 AND e.kind='visit_proposed' AND e.source_id=$2 AND r.contact_id=$3`,
      [ORG_ID,appointmentId,other.id])).rows;
    assert.deepEqual(recipient,[{authorized:true}],"the co-tenant reporter is eligible before renewal");
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[lease.id]);
    const replacement=await replaceLease(lease.contact);
    assert.equal((await run()).length,0,"former co-tenant and renewing primary receive no push");
    await retire(next);
    await db.query("UPDATE leases SET status='ended' WHERE id=$1",[replacement]);
    await db.query("UPDATE leases SET status='active' WHERE id=$1",[lease.id]);
  });
  await t.test("newer active lease suppresses the old reporter even before old end date", async () => {
    const next=await prepare();
    assert.equal((await run()).length,1);
    await propose(next);
    // Opposite target levels keep both exclusion constraints active. The fixture
    // still needs to bypass the cross-level and rental-mode trigger during setup.
    // Re-enable that trigger before committing so all runner calls use normal guards.
    const room = lease.room ? null : (await db.query(`INSERT INTO rooms(org_id,unit_id,label)
      VALUES($1,$2,'B120 overlap room') RETURNING id`,[ORG_ID,lease.unit])).rows[0].id;
    let replacement: string;
    await db.query("BEGIN");
    try {
      await db.query("ALTER TABLE public.leases DISABLE TRIGGER trg_lease_target_guard");
      replacement=(await db.query(`INSERT INTO public.leases
        (org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor)
        SELECT l.org_id,l.property_id,l.unit_id,CASE WHEN $2::uuid IS NULL THEN l.unit_id ELSE NULL END,$2,
          'active',(clock_timestamp() AT TIME ZONE p.timezone)::date,NULL,l.currency,l.rent_amount_minor
        FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
        WHERE l.id=$1 RETURNING id`,[lease.id,room])).rows[0].id;
      await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",
        [ORG_ID,replacement,other.id]);
      await db.query("ALTER TABLE public.leases ENABLE TRIGGER trg_lease_target_guard");
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    try {
      assert.equal((await run()).length,0,"newer lease alone excludes both recipients");
      await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",
        [ORG_ID,replacement,lease.contact]);
      expectPush(await run(),lease.contact,`${labels.company}安排的師傅希望於 ${labels.date} ${labels.time} 到場處理「${repairLabel}」，請確認是否方便。`,"reporter included on the newer overlapping lease");
      assert.equal((await run()).length,0,"no duplicate send");
    } finally {
      // The overlap is the final fixture; the cloned database is cleaned up in test.after.
      await retire(next);
    }
  });
});

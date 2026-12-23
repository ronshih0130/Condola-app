import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantRepairProgressV3 } from "../components/v3/tenant/repair";
import { buildStoredConsent } from "./consent";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { loadStaffCloseWindow, loadVendorReopenFacts, loadTenantReopenPending } from "./b097-vendor-close";
import { POST as reopenRoute } from "../app/api/repairs/reopen/route";
import { Client } from "pg";
import { svc } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";
import { centerSessionPage, centerVendorAccountOpen, centerVendorAccountPage } from "./notification-center";
import { claimVendorAccount, inviteVendorAccount, syncVendorAccount } from "./vendor-accounts";
import { approveVendorSharing, dispatchVendor } from "./vendor-repair";
import { handoffContent } from "./line/handoff-pushes";
import { asApiRole } from "./esign/line-source-guard.test";
import { eventMail } from "./b129-email-copy";
import { FlowError } from "./errors";
import {
  loadVendorVisit, proposeVendorVisit, recordVendorPhone,
} from "./b095-vendor-visit";

// RM-REOPEN: MGT-146-AC3/4/5 and VEN-29-AC2/5; isolated cloned disposable database.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic users only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
type Q = Pick<Client, "query">;
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, tenant_visit: true,
  repair_approvals: true };
const ON = { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] };
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
  name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let currency = "", minorUnit = 0, tenantSession = "";
let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string; phone: string; name: string };
const brandEnv = process.env.BRAND_V2;
// Outside automatic slot hours, so the tenant must explicitly agree.
const T1 = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10) + "T14:00:00.000Z";
const T2 = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10) + "T15:00:00.000Z";
const staffCred = randomUUID();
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
  delete process.env.BRAND_V2;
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
    [admin.sessionId, USERS.admin, hash(staffCred)]);
  tenantSession = await session(lease.user);
  const consent = buildStoredConsent("portal");
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [USERS.admin, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
});

test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

async function vendorContact(org = ORG_ID) {
  return (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,$2,'+886900000095','plumbing') RETURNING id::text`, [org, `RM-REOPEN 師傅 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
}
/** A repair on the seeded lease reported by its tenant, with an assigned vendor's accepted case-collaboration job, a current
 * estimate version (under the owner threshold unless `amount` says otherwise) and a 在家 visit choice. */
async function fixture(opts: { choice?: "home" | "authorised_entry" | null; accept?: "accepted" | "declined" | null; estimate?: boolean;
  amount?: number; org?: string } = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken();
  const contact = await vendorContact(org);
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
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'RM-REOPEN vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp(),NULL,'廚房水龍頭漏水',$5)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin]);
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

const reason = "RM-REOPEN private vendor instruction";
const denied = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "42501" || e.cause?.code === "42501";
};
async function staffRead(ticket: string, user: string | null = USERS.admin, sid = admin.sessionId, org = ORG_ID, pin = org) {
  return svc(user, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [pin]);
    return (await c.query("SELECT app.rm_reopen_staff_close($1,$1,'live',$2,false,$3) r", [org,sid,ticket])).rows[0].r;
  });
}
const vendorRead = (f: Fixture) => svc(null, async c =>
  (await c.query("SELECT app.rm_reopen_vendor_facts($1,false) r", [hashVendorToken(f.token)])).rows[0].r);
const tenantRead = (f: Fixture, user = lease.user, sid = tenantSession, org = ORG_ID) => svc(user, async c => {
  await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [org]);
  return (await c.query("SELECT app.rm_reopen_tenant_pending($1,$1,'live',$2,false,$3,$4) r", [org,sid,lease.id,f.ticket])).rows[0].r;
});
// Spec-Change: VEN-29-AC6 / TEN-56-AC12 (CoS 2026-12-22): after a reopen the tenant chooses the times again before any time is offered;
// the answer to a repair that waits has the reason 'answered'.
async function chooseAgain(f: Fixture) {
  const r = await svc(lease.user, async c => (await c.query("SELECT app.b088_record_visit($1,$1,'live',$2,false,$3,$4,'answered','home',$5::text[]) r",
    [ORG_ID, tenantSession, f.ticket, randomUUID(), ["weekday_day"]])).rows[0].r);
  assert.equal(r.status, "recorded");
}
async function reopen(f: Fixture, why = reason, request = randomUUID(), rollback?: Error) {
  return svc(USERS.admin, async c => {
    const r = (await c.query("SELECT app.b097_staff_reopen($1,$1,'live',$2,false,$3,$4,$5) r",
      [ORG_ID, admin.sessionId, f.ticket, request, why])).rows[0].r;
    if (rollback) {
      assert.deepEqual(r, { status: "reopened", replayed: false });
      throw rollback;
    }
    return r;
  });
}
async function close(f: Fixture) {
  const file = randomUUID();
  await db.query("INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)",
    [file,ORG_ID,`org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`]);
  await db.query("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')",
    [ORG_ID,f.ticket,file,f.job]);
  const r = await svc(null, async c => (await c.query("SELECT app.b097_vendor_complete($1,false,$2,NULL) r",
    [hashVendorToken(f.token),randomUUID()])).rows[0].r);
  assert.equal(r.status,"recorded");
}
async function shiftClose(f: Fixture, age: string) {
  // Move both matching close timestamps together, preserving B097's invariant.
  const until = (await db.query("SELECT clock_timestamp()-$1::interval+interval '168 hours' t",[age])).rows[0].t;
  await db.query("BEGIN");
  try {
    await db.query(`UPDATE app.b097_completions SET closed_at=$2::timestamptz-interval '168 hours',reopen_until=$2
      WHERE ticket_id=$1 AND reopened_at IS NULL AND superseded_at IS NULL`,[f.ticket,until]);
    await db.query("UPDATE public.maintenance_tickets SET closed_at=$2::timestamptz-interval '168 hours' WHERE id=$1",[f.ticket,until]);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b097_completions WHERE ticket_id=$1 AND reopened_at IS NULL AND superseded_at IS NULL",[f.ticket])).rows[0].n,1);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
const timeState = async (f: Fixture) => (await db.query("SELECT * FROM app.b088_time_state($1,$2)", [ORG_ID,f.ticket])).rows[0];
const agreements = async (f: Fixture) => (await db.query("SELECT * FROM app.b095_time_agreements WHERE ticket_id=$1 ORDER BY recorded_at,id", [f.ticket])).rows;
const proposals = async (f: Fixture) => (await db.query("SELECT * FROM app.b013_repair_appointments WHERE ticket_id=$1 ORDER BY occurred_at,id", [f.ticket])).rows;

test("MGT-146-AC3/4/5: staff close projection is scoped, independent of the vendor bearer and expires at 168h", async () => {
  const f = await fixture(); await close(f);
  await shiftClose(f,"6 days 23 hours 59 minutes");
  const read = await staffRead(f.ticket);
  assert.equal(read.reopenable,true); assert.equal(read.daysLeft,1); assert.ok(read.closedAt);
  assert.deepEqual(await staffRead(f.ticket,USERS.manager,await session(USERS.manager)),read);
  assert.deepEqual(await loadStaffCloseWindow(admin,f.ticket),read);
  await assert.rejects(staffRead(f.ticket,null),denied);
  await assert.rejects(staffRead(f.ticket,USERS.admin,await session(USERS.admin,"revoked")),denied);
  for (const user of [USERS.accountant,USERS.maintenance,USERS.owner,USERS.tenant,USERS.coastAdmin])
    await assert.rejects(staffRead(f.ticket,user,await session(user)),denied);
  await assert.rejects(staffRead(f.ticket,USERS.admin,admin.sessionId,ORG_ID,ORG2_ID),denied);
  await assert.rejects(staffRead(f.ticket,USERS.coastAdmin,await session(USERS.coastAdmin),ORG2_ID),denied);
  assert.equal(read.canVendorSeeReason,true);
  // Spec-Change: CoS 2026-12-11 RM-REOPEN ruling (b)
  // The close window stays open while the reason visibility flag follows the vendor link.
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[f.job]);
  assert.deepEqual(await staffRead(f.ticket),{...read,canVendorSeeReason:false});
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()+interval '1 day',revoked_at=clock_timestamp() WHERE id=$1",[f.job]);
  assert.deepEqual(await staffRead(f.ticket),{...read,canVendorSeeReason:false});
  await shiftClose(f,"7 days 1 minute");
  const expired = await staffRead(f.ticket);
  assert.equal(expired.reopenable,false); assert.equal(expired.daysLeft,0);
  await orgFlags(ORG_ID,{vendor_job_v3:false});
  try { assert.equal(await staffRead(f.ticket),null); }
  finally { await orgFlags(ORG_ID,{vendor_job_v3:true}); }
});

test("MGT-146-AC4: paused staff and a manager whose effective grants lack tickets.update cannot read", async () => {
  const f = await fixture(); await close(f);
  const managerSession = await session(USERS.manager);
  assert.equal((await staffRead(f.ticket,USERS.manager,managerSession)).reopenable,true);

  const customRole = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)",[ORG_ID,customRole]);
    await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,ARRAY[]::text[],$3)",
      [ORG_ID,customRole,USERS.admin]);
    await db.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)",[ORG_ID,USERS.manager,customRole]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  await setPlatform("custom_roles",ON); await orgFlags(ORG_ID,{custom_roles:true});
  try {
    await assert.rejects(staffRead(f.ticket,USERS.manager,managerSession),denied);
    assert.equal((await staffRead(f.ticket)).reopenable,true);
  } finally {
    await orgFlags(ORG_ID,{custom_roles:false}); await setPlatform("custom_roles",{enabled:false,allowed_org_ids:[]});
  }

  // Same B056 synthetic expired trial pattern as b056-pause.integration.test.ts.
  await db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at)
    VALUES($1,'standard','settings',clock_timestamp()-interval '15 days',clock_timestamp()-interval '1 hour')
    ON CONFLICT(org_id) DO UPDATE SET trial_plan='standard',trial_source='settings',
      trial_started_at=EXCLUDED.trial_started_at,trial_ends_at=EXCLUDED.trial_ends_at`,[ORG_ID]);
  await setPlatform("pricing_trial",ON); await orgFlags(ORG_ID,{pricing_trial:true});
  try {
    assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) paused",[ORG_ID,USERS.manager])).rows[0].paused,true);
    await assert.rejects(staffRead(f.ticket,USERS.manager,managerSession),denied);
  } finally {
    await orgFlags(ORG_ID,{pricing_trial:false}); await setPlatform("pricing_trial",{enabled:false,allowed_org_ids:[]});
  }
});

test("MGT-146-AC5 / VEN-29-AC5: two repeat cycles preserve visits, reopen facts and tenant privacy", async () => {
  const f = await fixture();
  assert.equal((await recordVendorPhone(f.token,{requestId:randomUUID(),start:T1})).status,"recorded");
  const old = await timeState(f), oldAgreements = await agreements(f), oldProposals = await proposals(f);
  assert.equal(old.state,"agreed");
  // Spec-Change: CoS 2026-12-11 VEN-29-AC2/AC5
  assert.equal(await tenantRead(f),null);
  await close(f); assert.equal((await reopen(f)).status,"reopened");
  assert.equal((await timeState(f)).state,"none");
  assert.equal((await loadVendorVisit(f.token))?.state,"none");
  assert.deepEqual(await agreements(f),oldAgreements); assert.deepEqual(await proposals(f),oldProposals);
  const facts = await vendorRead(f);
  // Spec-Change: CoS 2026-12-11 RM-REOPEN vendor date uses the property timezone.
  assert.deepEqual(Object.keys(facts).sort(),["date","reason","timezone"]);
  assert.equal(facts.reason,reason); assert.ok(Number.isFinite(Date.parse(facts.date)));
  assert.deepEqual(facts,(await db.query(`SELECT jsonb_build_object('date',c.reopened_at,'reason',c.reopen_reason,'timezone',p.timezone) facts
    FROM app.b097_completions c JOIN public.properties p ON p.org_id=c.org_id AND p.id=$2
    WHERE c.org_id=$3 AND c.ticket_id=$1 AND c.reopened_at IS NOT NULL`,[f.ticket,lease.property,ORG_ID])).rows[0].facts);
  assert.deepEqual(await loadVendorReopenFacts(f.token),facts);
  const tenant: Session = {...admin, kind:"tenant", role:null, userId:lease.user, sessionId:tenantSession, leaseId:lease.id};
  assert.equal(await loadTenantReopenPending(tenant,lease.id,f.ticket),true);
  const viewAfterReopen = await tenantRepairView(tenant,lease.id,f.ticket);
  assert.ok(viewAfterReopen.state==="progress" && viewAfterReopen.repair.reopened===true);
  assert.doesNotMatch(JSON.stringify(viewAfterReopen),/RM-REOPEN private vendor instruction|reopen_reason|reopenReason/);
  assert.equal(await tenantRead(f),true);
  const tenantViews = () => svc(lease.user,async c => (await c.query("SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,ARRAY[$4]::uuid[]) r",
    [ORG_ID,tenantSession,lease.id,f.ticket])).rows[0].r);
  assert.doesNotMatch(JSON.stringify([await tenantRead(f),await tenantViews()]),/RM-REOPEN private vendor instruction|reopen_reason|reopenReason/);
  assert.deepEqual(await proposeVendorVisit(f.token,{requestId:randomUUID(),start:T2,reason:null}),{status:"rejected_state"});
  await chooseAgain(f);
  const newP = await proposeVendorVisit(f.token,{requestId:randomUUID(),start:T2,reason:null});
  assert.equal(newP.status,"recorded");
  const next = await timeState(f);
  assert.equal(next.state,"question"); assert.notEqual(next.appointment_id,old.appointment_id);
  assert.equal(await tenantRead(f),true);
  const pendingView = await tenantRepairView(tenant,lease.id,f.ticket);
  assert.ok(pendingView.state==="progress" && pendingView.repair.visit?.state==="question" && pendingView.repair.reopened===true);
  assert.doesNotMatch(JSON.stringify(pendingView),/RM-REOPEN private vendor instruction|reopen_reason|reopenReason/);
  const agreed = await svc(lease.user,async c => (await c.query("SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,'accepted',ARRAY[]::text[]) r",
    [ORG_ID,tenantSession,f.ticket,randomUUID(),next.appointment_id])).rows[0].r);
  assert.equal(agreed.status,"recorded"); assert.equal((await timeState(f)).state,"agreed");
  assert.equal(await tenantRead(f),false);
  assert.equal(await loadTenantReopenPending(tenant,lease.id,f.ticket),false);
  const rescheduledView = await tenantRepairView(tenant,lease.id,f.ticket);
  assert.ok(rescheduledView.state==="progress" && !rescheduledView.repair.reopened);
  assert.doesNotMatch(JSON.stringify(rescheduledView),/RM-REOPEN private vendor instruction|reopen_reason|reopenReason/);
  assert.doesNotMatch(JSON.stringify([await tenantRead(f),await tenantViews()]),/RM-REOPEN private vendor instruction|reopen_reason|reopenReason/);
  const history = await proposals(f);
  await close(f); assert.equal((await reopen(f,"second cycle")).status,"reopened");
  assert.equal((await timeState(f)).state,"none"); assert.equal(await tenantRead(f),true);
  assert.equal((await vendorRead(f)).reason,"second cycle");
  assert.deepEqual(await proposals(f),history); assert.deepEqual(await agreements(f),oldAgreements);
  assert.deepEqual(await recordVendorPhone(f.token,{requestId:randomUUID(),start:T1}),{status:"rejected_state"});
  await chooseAgain(f);
  // Spec-Change: review of #676 (CoS 2026-12-22): the phone record names the reopen its page was read with.
  assert.equal((await recordVendorPhone(f.token,{requestId:randomUUID(),start:T1,reopenId:(await loadVendorVisit(f.token))?.reopenId})).status,"recorded");
  assert.equal((await timeState(f)).state,"agreed"); assert.equal(await tenantRead(f),false);
  assert.deepEqual((await agreements(f)).slice(0,1),oldAgreements);
  assert.equal((await db.query("SELECT count(*)::int n FROM public.audit_log WHERE row_id=$1 AND event_type='repair_reopened'",[f.ticket])).rows[0].n,2);
});

test("VEN-29-AC2/AC5: the tenant sees only the current turn's agreed visit time", async () => {
  const f = await fixture();
  const tenant: Session = {...admin, kind:"tenant", role:null, userId:lease.user, sessionId:tenantSession, leaseId:lease.id};
  // The fixture property is in Asia/Taipei (fixed +08:00). Built without the production formatter on purpose.
  const agreedLine = (start: string, time: string) => {
    const local = new Date(Date.parse(start) + 8 * 3600_000);
    assert.equal(local.toISOString().slice(11, 16), time);
    return `師傅將於 ${local.getUTCMonth() + 1}/${local.getUTCDate()}（${"日一二三四五六"[local.getUTCDay()]}） ${time} 到場。`;
  };
  const renderProgress = async () => {
    const view = await tenantRepairView(tenant, lease.id, f.ticket);
    assert.ok(view.state === "progress");
    return renderToStaticMarkup(createElement(TenantRepairProgressV3, {
      repair: view.repair, locale: "zh-TW", calendar: "gregorian", company: "安居物業",
      notices: null, category: {label: "", value: ""}, cancel: null, thread: null,
    }));
  };

  assert.equal((await recordVendorPhone(f.token,{requestId:randomUUID(),start:T1})).status,"recorded");
  assert.ok((await renderProgress()).includes(agreedLine(T1, "22:00")));
  await close(f);
  assert.equal((await reopen(f)).status,"reopened");
  const pending = await renderProgress();
  assert.match(pending, /data-stage="working".*安居物業已重開本案，將再安排處理。/);
  assert.doesNotMatch(pending, /師傅將於|22:00|23:00|RM-REOPEN private vendor instruction|RM-REOPEN vendor/);
  await chooseAgain(f);
  // Spec-Change: review of #676 (CoS 2026-12-22): the phone record names the reopen its page was read with.
  assert.equal((await recordVendorPhone(f.token,{requestId:randomUUID(),start:T2,reopenId:(await loadVendorVisit(f.token))?.reopenId})).status,"recorded");
  const rescheduled = await renderProgress();
  assert.match(rescheduled, /data-stage="working"/);
  assert.ok(rescheduled.indexOf(agreedLine(T2, "23:00")) > rescheduled.indexOf('data-stage="working"'));
  assert.doesNotMatch(rescheduled, /已重開本案|22:00|RM-REOPEN private vendor instruction|RM-REOPEN vendor/);
});

test("VEN-29-AC5: reason is only for the current admitted job, boolean only for own tenant", async () => {
  const f = await fixture(); await close(f); await reopen(f);
  const other = await fixture(), across = await fixture({org:ORG2_ID});
  assert.equal(await vendorRead(other),null); assert.equal(await vendorRead(across),null);
  for (const user of [USERS.owner,USERS.tenant,USERS.tenant2,USERS.coastAdmin]) {
    if (user !== lease.user) await assert.rejects(tenantRead(f,user,await session(user)),denied);
  }
  await assert.rejects(tenantRead(across),denied);
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[f.job]);
  assert.equal(await vendorRead(f),null);
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()+interval '1 day',revoked_at=clock_timestamp() WHERE id=$1",[f.job]);
  assert.equal(await vendorRead(f),null);
  await db.query("UPDATE public.repair_vendor_jobs SET revoked_at=NULL WHERE id=$1",[f.job]);
  // Spec-Change: CoS 2026-12-11 RM-REOPEN ruling (b)
  assert.equal((await vendorRead(f))?.reason, reason);
  const next = await redispatch(f, await vendorContact());
  assert.equal(await vendorRead(f), null, "reassignment immediately invalidates the previous link");
  await shareJob(next);
  assert.equal(await vendorRead(next),null,"current replacement never inherits previous assignment's reason");
  assert.equal(await vendorRead(f),null,"previous link stays revoked");
});

async function redispatch(f: Fixture, contact = f.contact): Promise<Fixture> {
  const issued = await dispatchVendor(admin, f.ticket, {
    vendorId: contact, vendorName: "", vendorPhone: "", contactWindow: "平日白天",
  }, "http://127.0.0.1:43123");
  const token = new URL(issued.url).pathname.split("/").pop()!;
  return { ...f, job: issued.jobId, token, contact };
}

async function shareJob(f: Fixture) {
  await approveVendorSharing(admin, f.ticket, f.job, { description: "廚房水龍頭漏水", attachmentIds: [] });
}

test("B118: automatic slot agreement after reopen is current, old automatic agreement stays immutable", async () => {
  const f=await fixture();
  const start = (await db.query(`SELECT ((d::date + time '12:00') AT TIME ZONE p.timezone) AS at
    FROM public.properties p CROSS JOIN LATERAL generate_series(
      (clock_timestamp() AT TIME ZONE p.timezone)::date+1,
      (clock_timestamp() AT TIME ZONE p.timezone)::date+5, interval '1 day') d
    WHERE p.id=$1 AND extract(isodow FROM d) BETWEEN 1 AND 5 ORDER BY d LIMIT 1`,[lease.property])).rows[0].at.toISOString();
  assert.equal((await proposeVendorVisit(f.token,{requestId:randomUUID(),start,reason:null})).status,"recorded");
  assert.equal((await timeState(f)).state,"agreed");
  const slotRows = async () => (await db.query("SELECT * FROM app.b118_slot_agreements WHERE ticket_id=$1 ORDER BY recorded_at,id",[f.ticket])).rows;
  const old = await slotRows(); assert.equal(old.length,1);
  await close(f); assert.equal((await reopen(f)).status,"reopened");
  assert.equal((await timeState(f)).state,"none"); assert.deepEqual(await slotRows(),old);
  await chooseAgain(f);
  assert.equal((await proposeVendorVisit(f.token,{requestId:randomUUID(),start,reason:null})).status,"recorded");
  assert.equal((await timeState(f)).state,"agreed"); assert.equal(await tenantRead(f),false);
  assert.equal((await slotRows()).length,2); assert.deepEqual((await slotRows()).slice(0,1),old);
});

test("RM-REOPEN gateways: service_role only, no direct anon/authenticated access", async () => {
  const funcs=["app.rm_reopen_staff_close(uuid,uuid,text,uuid,boolean,uuid)",
    "app.rm_reopen_vendor_facts(text,boolean)","app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid)"];
  for(const fn of funcs) {
    for(const role of ["anon","authenticated","service_role"]) {
      const r=await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok",[role,fn]);
      assert.equal(r.rows[0].ok,role==="service_role",fn);
    }
    const cfg=await db.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure",[fn]);
    assert.equal(cfg.rows[0].prosecdef,true); assert.deepEqual(cfg.rows[0].proconfig,["search_path=pg_catalog, pg_temp"]);
  }
  for (const helper of ["app.rm_reopen_bell_vars(uuid,uuid)", "app.rm_reopen_for_job(public.repair_vendor_jobs)", "app.rm_reopen_dispatch_bell()"]) {
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, helper])).rows[0].ok, false, helper);
    }
  }
});

const sendEnv = {LINE_PLATFORM_ENABLED:"true",LINE_PUSH_QUOTA_GUARD:"true",LINE_LOGIN_ENABLED:"true",ESIGN_ENABLED:"true",
  ESIGN_LINE_ENABLED:"true",ESIGN_V3_MAIL_ENABLED:"true",MOVE_OUT_NOTICE_ENABLED:"true",BRAND_V2:"true",SMS_TRANSPORT_MODE:"live"};

function sendFlags() {
  const blocks = readFileSync("ops/flags.yaml","utf8").split(/\n(?=  [a-z0-9_]+:\n)/).slice(1);
  return blocks.map(b=>({key:b.match(/^ {2}([a-z0-9_]+):/)![1],body:b.replace(/0 outbound|no outbound|No outbound|zero outbound/g,"")}))
    .filter(f=>/line|mail|sms|push|deliver|notif|remind|bell|handoff|invite|send/.test(f.key)
      || /\b(LINE|Email|email|SMS|push|deliver(y|ies)|provider delivery|network sender)\b/.test(f.body)).map(f=>f.key);
}
async function fingerprint() {
  const tables = (await db.query<{name:string}>(`SELECT format('%I.%I',n.nspname,c.relname) name FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema')
    AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1`)).rows;
  const map = new Map<string,string>();
  for (const {name} of tables) map.set(name,(await db.query(`SELECT count(*)::text||':'||md5(coalesce(string_agg(x::text,E'\\n' ORDER BY x::text),'')) h FROM ONLY ${name} x`)).rows[0].h);
  return map;
}
test("existing reopen HTTP route: reason required, expired close refused", async () => {
  const f = await fixture(); await close(f); await shiftClose(f,"7 days 1 minute");
  const origin = "http://127.0.0.1:43123";
  const jar = new Map([["condola_session",staffCred],["condola_org",ORG_ID]]);
  const cookieSpy = mock.method(nextHeaders,"cookies",async()=>({get:(key:string)=>jar.has(key)?{value:jar.get(key)!}:undefined,
    set:()=>{},delete:()=>{},has:(key:string)=>jar.has(key),getAll:()=>[...jar].map(([name,value])=>({name,value}))}) as never);
  const headerSpy = mock.method(nextHeaders,"headers",async()=>new Headers({origin}) as never);
  try {
    const post = (why:string)=>reopenRoute(new Request(`${origin}/api/repairs/reopen`,{method:"POST",
      headers:{origin,"content-type":"application/json"},body:JSON.stringify({ticketId:f.ticket,requestId:randomUUID(),reason:why})}));
    assert.equal((await post("")).status,400);
    const expired = await post(reason);
    assert.equal(expired.status,409); assert.equal((await expired.json()).status,"rejected_expired");
  } finally {cookieSpy.mock.restore();headerSpy.mock.restore();}
});

async function bellFlags(center: boolean, handoff = false) {
  for (const [key, enabled] of Object.entries({ notification_center_v2: center, handoff_notifications_v3: handoff,
    vendor_account: true, vendor_dispatch: true })) {
    await setPlatform(key, { ...ON, enabled, expires_at: "2099-01-01T00:00:00Z" });
    await orgFlags(ORG_ID, { [key]: enabled });
  }
  await orgFlags(ORG_ID, { vendor_workbench: true });
}

async function vendorAccount() {
  const user = randomUUID(), credential = randomUUID(), consent = buildStoredConsent("portal");
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [user, `${user}@example.invalid`]);
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), user, hash(credential)]);
  await db.query("INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return { user, credential };
}

async function claimJob(f: Fixture, vendor: Awaited<ReturnType<typeof vendorAccount>>) {
  // A claim links only jobs whose link secret is stored, as the B120-F1 late-claim fixture does.
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2) ON CONFLICT DO NOTHING", [f.job, f.token]);
  const invite = await inviteVendorAccount(admin, f.contact, vendor.user);
  assert.ok(invite.status === "invited" && invite.invitation);
  assert.equal((await claimVendorAccount(vendor.credential, invite.invitation)).status, "claimed");
  assert.equal((await db.query("SELECT app.b064_vendor_job_ok($1,$2,$3) ok", [ORG_ID, vendor.user, f.job])).rows[0].ok, true);
}

async function reopenBells(f: Fixture) {
  return (await db.query<{ event: string; source: string; job: string; contact: string; principal: string | null;
    persona: string; center_persona: string | null; bell: string | null; date: string; title: string; company: string }>(`
    SELECT e.id AS event,c.id AS source,e.reopen_job_id AS job,r.contact_id AS contact,r.principal_id AS principal,r.persona,
      cr.persona AS center_persona,cr.id AS bell,to_char(c.reopened_at AT TIME ZONE p.timezone,'YYYY-MM-DD') AS date,
      t.title,o.name AS company
    FROM app.b120_handoff_events e JOIN app.b097_completions c ON c.org_id=e.org_id AND c.id=e.source_id
    JOIN public.maintenance_tickets t ON t.org_id=e.org_id AND t.id=e.ticket_id
    JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id JOIN public.organizations o ON o.id=t.org_id
    LEFT JOIN app.b120_handoff_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    LEFT JOIN app.b028_center_events ce ON ce.org_id=e.org_id AND ce.b120_event_id=e.id
    LEFT JOIN app.b028_center_recipients cr ON cr.org_id=ce.org_id AND cr.event_id=ce.id AND cr.b120_recipient_id=r.id
    WHERE e.org_id=$1 AND e.ticket_id=$2 AND e.kind='vendor_case_reopened' ORDER BY c.reopened_at,e.id`, [ORG_ID, f.ticket])).rows;
}

// Spec-Change: VEN-29-AC6 (CoS 2026-12-22): a reopen also writes the private row that voids the earlier visit answer.
const reopenWrites = ["app.b088_visit_reopens", "app.b097_completions", "app.b097_requests", "public.audit_log", "public.maintenance_tickets", "public.ticket_comments"];
function changedTables(before: Map<string, string>, after: Map<string, string>) {
  return [...after.keys()].filter(k => after.get(k) !== before.get(k)).sort();
}

// Spec-Change: CoS 2026-12-11 RM-REOPEN bell
test("PLT-55-AC5: center ON, handoff OFF, all other send flags ON gives just one vendor bell", async () => {
  await bellFlags(false);
  const f = await fixture(), vendor = await vendorAccount(), privateTitle = "示範房客 0900-000-000 廚房水龍頭漏水";
  await db.query("UPDATE public.maintenance_tickets SET title=$2 WHERE id=$1", [f.ticket, privateTitle]);
  await claimJob(f, vendor);
  await close(f);
  const keys = sendFlags();
  assert.ok(keys.includes("handoff_notifications_v3"),keys.join(","));
  for (const key of keys.filter(key => key !== "handoff_notifications_v3")) {
    await setPlatform(key,{...ON,expires_at:"2099-01-01T00:00:00Z"});
    await orgFlags(ORG_ID,{[key]:true});
  }
  await bellFlags(true);
  const saved = Object.fromEntries(Object.keys(sendEnv).map(k=>[k,process.env[k]]));
  const network = mock.method(globalThis,"fetch",async()=>{assert.fail("no network in a reopen write");});
  Object.assign(process.env,sendEnv);
  const before = await fingerprint();
  try { assert.equal((await reopen(f)).status,"reopened"); assert.equal(network.mock.callCount(),0); }
  finally {
    network.mock.restore();
    for (const [k,v] of Object.entries(saved)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
  }
  // fingerprint counts and hashes every whole table, including every outbound queue and delivery table.
  const after = await fingerprint();
  const bellWrites = ["app.b120_handoff_events", "app.b120_handoff_recipients", "app.b028_center_events", "app.b028_center_recipients"];
  assert.deepEqual(changedTables(before, after), [...reopenWrites, ...bellWrites].sort());
  for (const table of bellWrites) {
    assert.equal(Number(after.get(table)?.split(":")[0]) - Number(before.get(table)?.split(":")[0]), 1, table);
  }
  // The demo seed owns unrelated rows in the legacy queue and delivery tables. Their whole-table counts also stay flat.
  const noOutbound = (await db.query(`SELECT
    (SELECT count(*)::int FROM app.b120_handoff_deliveries) AS handoffs,
    (SELECT count(*)::int FROM app.b120_pending($1,false,100)) AS pending,
    (SELECT count(*)::int FROM app.b028_delivery_attempts) AS attempts`, [ORG_ID])).rows[0];
  assert.deepEqual(noOutbound, { handoffs: 0, pending: 0, attempts: 0 });
  const bells = await reopenBells(f);
  assert.equal(bells.length, 1);
  const [row] = bells;
  assert.ok(row.bell);
  assert.deepEqual([row.job, row.contact, row.principal, row.persona, row.center_persona],
    [f.job, f.contact, vendor.user, "vendor", "vendor_job"]);
  // Spec-Change: VEN-01, the message names the repair by the shared text, else by its category; the title is the tenant's own words.
  assert.equal(row.title, privateTitle);
  await db.query("UPDATE public.maintenance_tickets SET repair_category='漏水' WHERE id=$1", [f.ticket]);
  for (const [shared, words] of [["廚房水龍頭漏水", "廚房水龍頭漏水"], ["廚房漏水\n先關水", "廚房漏水 先關水"], [null, "漏水"]]) {
    await db.query("UPDATE public.repair_vendor_jobs SET shared_description=$2,sharing_approved_by=$3 WHERE id=$1", [f.job, shared, USERS.admin]);
    const list = await centerVendorAccountPage(vendor.credential, ORG_ID);
    assert.deepEqual(list.items.filter(i => i.kind === "vendor_case_reopened").map(i => [i.recipient_id, i.title, i.read_at]),
      [[row.bell, `${row.company}已於 ${row.date} 重開「${words}」，請再約時間。`, null]], "listing marks nothing as read");
    assert.doesNotMatch(JSON.stringify(list), /示範房客|0900-000-000/);
  }
  assert.equal((await db.query("SELECT count(*)::int AS n FROM app.b028_center_reads WHERE recipient_id=$1", [row.bell])).rows[0].n, 0);
  const opened = await centerVendorAccountOpen(vendor.credential, ORG_ID, row.bell);
  assert.equal(opened?.destination?.ref, f.job);
  assert.equal(opened?.item.title, `${row.company}已於 ${row.date} 重開「漏水」，請再約時間。`);
  assert.doesNotMatch(JSON.stringify(opened), /示範房客|0900-000-000/);
  assert.equal(await centerVendorAccountOpen(vendor.credential, ORG2_ID, row.bell), null);
  const tenant: Session = { ...admin, kind: "tenant", role: null, userId: lease.user, sessionId: tenantSession, leaseId: lease.id };
  const ownerUser = (await db.query(`SELECT c.user_id FROM public.property_owners po JOIN public.contacts c
    ON c.org_id=po.org_id AND c.id=po.owner_contact_id WHERE po.org_id=$1 AND po.property_id=$2 AND po.effective_to IS NULL`,
  [ORG_ID, lease.property])).rows[0].user_id;
  assert.ok(ownerUser);
  const owner: Session = { ...admin, kind: "owner", role: null, userId: ownerUser, sessionId: await session(ownerUser), leaseId: null };
  for (const subject of [tenant, owner]) {
    assert.ok(!(await centerSessionPage(subject)).items.some(i => i.kind === "vendor_case_reopened"), subject.kind);
  }
});

test("PLT-55-AC5: late claim opens the existing reopen bell for the same job", async () => {
  await bellFlags(false);
  const f = await fixture(), vendor = await vendorAccount(); await close(f);
  await bellFlags(true);
  await reopen(f);
  const [row, duplicate] = await reopenBells(f);
  assert.ok(!duplicate && row.bell);
  assert.equal(row.principal, null);
  assert.ok(!(await centerVendorAccountPage(vendor.credential, ORG_ID)).items.some(i => i.recipient_id === row.bell));
  await claimJob(f, vendor);
  assert.ok((await centerVendorAccountPage(vendor.credential, ORG_ID)).items.some(i => i.recipient_id === row.bell));
  assert.equal((await centerVendorAccountOpen(vendor.credential, ORG_ID, row.bell))?.destination?.ref, f.job);
  assert.equal((await reopenBells(f))[0].principal, null, "the immutable recipient is never rewritten");
});

test("PLT-55-AC5: center and handoff OFF write only the original B097 rows", async () => {
  await bellFlags(false);
  const f = await fixture(); await close(f);
  const before = await fingerprint();
  assert.equal((await reopen(f)).status, "reopened");
  assert.deepEqual(changedTables(before, await fingerprint()), [...reopenWrites].sort());
  assert.deepEqual(await reopenBells(f), []);
});

test("PLT-55-AC5: rollback and replay add nothing, two committed cycles give two bells", async () => {
  await bellFlags(false);
  const f = await fixture(), vendor = await vendorAccount(); await claimJob(f, vendor); await close(f);
  await bellFlags(true);
  const request = randomUUID(), rollback = new FlowError("errors.forbidden");
  const before = await fingerprint();
  await assert.rejects(reopen(f, reason, request, rollback), error => error === rollback);
  assert.deepEqual(changedTables(before, await fingerprint()), []);
  assert.deepEqual(await reopen(f, reason, request), { status: "reopened", replayed: false });
  const after = await fingerprint();
  assert.deepEqual(await reopen(f, reason, request), { status: "reopened", replayed: true });
  assert.deepEqual(changedTables(after, await fingerprint()), []);
  await close(f); assert.equal((await reopen(f)).status, "reopened");
  const bells = await reopenBells(f);
  assert.equal(bells.length, 2);
  assert.equal(new Set(bells.map(r => r.source)).size, 2);
  const items = (await centerVendorAccountPage(vendor.credential, ORG_ID)).items.filter(i => i.kind === "vendor_case_reopened");
  assert.deepEqual(items.map(i => i.recipient_id).sort(), bells.map(r => r.bell).sort());
});

// Spec-Change: CoS 2026-12-11 RM-REOPEN expired-link ruling (a), reachable reassignment after reopen.
test("PLT-55-AC5: reassignment after reopening invalidates the earlier bell and gives the replacement only a new-job bell", async () => {
  await bellFlags(false);
  const f = await fixture(), prior = await vendorAccount(), replacement = await vendorAccount();
  await claimJob(f, prior); await close(f);
  await bellFlags(true);
  assert.equal((await reopen(f)).status, "reopened");
  const [original, duplicate] = await reopenBells(f);
  assert.ok(!duplicate && original.bell);
  assert.equal(original.principal, prior.user);
  assert.equal((await centerVendorAccountOpen(prior.credential, ORG_ID, original.bell))?.destination?.ref, f.job);
  const next = await redispatch(f, await vendorContact());
  await shareJob(next);
  await claimJob(next, replacement);
  assert.equal(await vendorRead(next), null);
  assert.equal(await centerVendorAccountOpen(prior.credential, ORG_ID, original.bell), null);
  assert.ok(!(await centerVendorAccountPage(prior.credential, ORG_ID)).items.some(i => i.recipient_id === original.bell));
  assert.deepEqual(await reopenBells(f), [original]);
  const { items } = await centerVendorAccountPage(replacement.credential, ORG_ID);
  assert.deepEqual(items.map(i => i.kind), ["vendor_job_assigned"]);
  assert.equal((await centerVendorAccountOpen(replacement.credential, ORG_ID, items[0].recipient_id))?.destination?.ref, next.job);
});

async function expireVendorLink(f: Fixture) {
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE org_id=$1 AND id=$2",
    [ORG_ID, f.job]);
}

test("CoS (a): an expired link defers exactly one reopen bell to the same contact's next job, with facts after sharing", async () => {
  await bellFlags(false);
  const f = await fixture(), vendor = await vendorAccount();
  await claimJob(f, vendor); await close(f); await expireVendorLink(f);
  await bellFlags(true);
  assert.equal((await reopen(f)).status, "reopened");
  assert.deepEqual(await reopenBells(f), []);
  assert.equal(await vendorRead(f), null);
  const next = await redispatch(f);
  const [row, duplicate] = await reopenBells(f);
  assert.ok(!duplicate && row.bell);
  assert.deepEqual([row.job, row.contact, row.principal], [next.job, f.contact, vendor.user]);
  assert.equal(await vendorRead(next), null);
  assert.equal(await centerVendorAccountOpen(vendor.credential, ORG_ID, row.bell), null);
  await shareJob(next);
  const stored = (await db.query(`SELECT c.reopened_at, p.timezone FROM app.b097_completions c
    JOIN public.maintenance_tickets t ON t.org_id=c.org_id AND t.id=c.ticket_id
    JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE c.org_id=$1 AND c.ticket_id=$2`,
  [ORG_ID, f.ticket])).rows[0];
  const facts = await loadVendorReopenFacts(next.token);
  assert.ok(facts);
  assert.equal(facts.reason, reason);
  assert.equal(Date.parse(facts.date), stored.reopened_at.getTime());
  assert.equal(facts.timezone, stored.timezone);
  await syncVendorAccount(vendor.credential);
  assert.equal((await centerVendorAccountOpen(vendor.credential, ORG_ID, row.bell))?.destination?.ref, next.job);
  const again = await redispatch(next);
  await shareJob(again);
  assert.deepEqual(await loadVendorReopenFacts(again.token), facts);
  assert.deepEqual(await reopenBells(f), [row]);
});

test("CoS (a): same-contact re-dispatch keeps an already emitted live-link reopen bell on the original job", async () => {
  await bellFlags(false);
  const f = await fixture(); await close(f);
  await bellFlags(true);
  assert.equal((await reopen(f)).status, "reopened");
  const [row, duplicate] = await reopenBells(f);
  assert.ok(!duplicate && row.bell);
  assert.equal(row.job, f.job);
  const next = await redispatch(f);
  await shareJob(next);
  assert.equal((await vendorRead(next)).reason, reason);
  assert.deepEqual(await reopenBells(f), [row]);
});

test("CoS (a): a different contact gets no reopen facts or bell even when the original link expired before reopen", async () => {
  await bellFlags(false);
  const f = await fixture(); await close(f); await expireVendorLink(f);
  await bellFlags(true);
  assert.equal((await reopen(f)).status, "reopened");
  const next = await redispatch(f, await vendorContact());
  await shareJob(next);
  assert.equal(await vendorRead(next), null);
  assert.deepEqual(await reopenBells(f), []);
});

test("CoS (b): the staff close-window read promises reason visibility only for a live current link", async () => {
  const live = await fixture(); await close(live);
  assert.equal((await loadStaffCloseWindow(admin, live.ticket))?.canVendorSeeReason, true);
  await expireVendorLink(live);
  assert.equal((await loadStaffCloseWindow(admin, live.ticket))?.canVendorSeeReason, false);
  const revoked = await fixture(); await close(revoked);
  await db.query("UPDATE public.repair_vendor_jobs SET revoked_at=clock_timestamp() WHERE org_id=$1 AND id=$2", [ORG_ID, revoked.job]);
  assert.equal((await loadStaffCloseWindow(admin, revoked.ticket))?.canVendorSeeReason, false);
  const missing = await fixture(); await close(missing);
  await db.query("UPDATE public.repair_vendor_jobs SET active=false WHERE org_id=$1 AND id=$2", [ORG_ID, missing.job]);
  assert.equal((await loadStaffCloseWindow(admin, missing.ticket))?.canVendorSeeReason, false);
});

test("PLT-55-AC5: deferred reopen bell has zero deliveries and pending with handoff OFF and all other send flags ON", async () => {
  await bellFlags(false);
  const f = await fixture(); await close(f); await expireVendorLink(f);
  const keys = sendFlags();
  assert.ok(keys.includes("handoff_notifications_v3"));
  for (const key of keys.filter(key => key !== "handoff_notifications_v3")) {
    await setPlatform(key, { ...ON, expires_at: "2099-01-01T00:00:00Z" });
    await orgFlags(ORG_ID, { [key]: true });
  }
  await bellFlags(true);
  const saved = Object.fromEntries(Object.keys(sendEnv).map(key => [key, process.env[key]]));
  const network = mock.method(globalThis, "fetch", async () => { assert.fail("no network during re-dispatch"); });
  Object.assign(process.env, sendEnv);
  try {
    assert.equal((await reopen(f)).status, "reopened");
    assert.deepEqual(await reopenBells(f), []);
    const next = await redispatch(f);
    const [row, duplicate] = await reopenBells(f);
    assert.ok(!duplicate && row.bell);
    assert.equal(row.job, next.job);
    const outbound = (await db.query(`SELECT
      (SELECT count(*)::int FROM app.b120_handoff_deliveries WHERE org_id=$1) AS deliveries,
      (SELECT count(*)::int FROM app.b120_pending($1,false,100)) AS pending`, [ORG_ID])).rows[0];
    assert.deepEqual(outbound, { deliveries: 0, pending: 0 });
    assert.equal(network.mock.callCount(), 0);
  } finally {
    network.mock.restore();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await bellFlags(false);
  }
});

test("PLT-55-AC5: deferred same-contact reopen creates one bell and no delivery with handoff ON", async () => {
  await bellFlags(false);
  const f = await fixture();
  await close(f);
  await expireVendorLink(f);
  await bellFlags(true, true);
  try {
    const { rows: [flags] } = await db.query<{ enabled: boolean }>(
      "SELECT app.b120_enabled($1,false) AS enabled", [ORG_ID]);
    assert.equal(flags.enabled, true);

    assert.equal((await reopen(f)).status, "reopened");
    assert.deepEqual(await reopenBells(f), []);
    const next = await redispatch(f);
    const bells = await reopenBells(f);
    assert.equal(bells.length, 1);
    const [row] = bells;
    assert.ok(row.bell);
    assert.deepEqual([row.job, row.contact], [next.job, f.contact]);

    // Sharing admits the new job. Scope the outbound checks to the deferred event.
    await shareJob(next);
    const { rows: [outbound] } = await db.query(`WITH recipients AS (
      SELECT org_id, id FROM app.b120_handoff_recipients WHERE org_id=$1 AND event_id=$2
    )
    SELECT
      (SELECT count(*)::int FROM app.b120_handoff_deliveries d
        JOIN recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id) AS deliveries,
      (SELECT count(*)::int FROM app.b120_pending($1,false,100) p
        JOIN recipients r ON r.id=p.recipient_id) AS pending`, [ORG_ID, row.event]);
    assert.deepEqual(outbound, { deliveries: 0, pending: 0 });
  } finally {
    await bellFlags(false);
  }
});

test("PLT-55-AC5: the existing B120 delivery admits a reopen with handoff ON and center OFF", async () => {
  await bellFlags(false);
  const f = await fixture(), vendor = await vendorAccount(); await claimJob(f, vendor); await close(f);
  await db.query("UPDATE public.maintenance_tickets SET title='Synthetic Alice 0900000000', repair_category='漏水' WHERE org_id=$1 AND id=$2", [ORG_ID, f.ticket]);
  await db.query("UPDATE public.contacts SET email='vendor@example.invalid' WHERE org_id=$1 AND id=$2", [ORG_ID, f.contact]);
  await bellFlags(false, true);
  try {
    assert.equal((await reopen(f)).status, "reopened");
    const [row, duplicate] = await reopenBells(f);
    assert.ok(!duplicate && row.bell === null);
    // Spec-Change: PLT-55 / G4: LINE isn't asked about a reopening yet and nobody gets an Email, so the message ends with the save.
    const deliveries = async () => (await db.query(`SELECT d.status,d.recipient_id FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id WHERE r.org_id=$1 AND r.event_id=$2`, [ORG_ID, row.event])).rows;
    assert.deepEqual((await deliveries()).map(d => d.status), ["suppressed"]);
    await db.query(`UPDATE app.b120_handoff_deliveries d SET status='pending',reason=NULL,checked=true,close_at=clock_timestamp()+interval '1 day'
      FROM app.b120_handoff_recipients r WHERE r.org_id=d.org_id AND r.id=d.recipient_id AND r.org_id=$1 AND r.event_id=$2`, [ORG_ID, row.event]);
    const recipients = await deliveries();
    assert.equal(recipients.length, 1);
    // Inspect the existing SQL context and both approved renderers without running a worker.
    await db.query("BEGIN");
    try {
      await asApiRole(db, "service_role");
      const ctx = (await db.query("SELECT app.b120_context($1,$2,false) context", [ORG_ID, recipients[0].recipient_id])).rows[0].context;
      assert.ok(ctx);
      const labels = (await db.query("SELECT * FROM app.b129_handoff_labels($1,$2,false)", [ORG_ID, ctx.claimId])).rows[0];
      assert.equal(labels.item, "漏水");
      assert.doesNotMatch(JSON.stringify(ctx.vars), /Synthetic Alice|0900000000/);
      const path = `/v/${f.token}`;
      assert.deepEqual(handoffContent(ctx), { path, text: `${row.company}已於 ${row.date} 重開「漏水」，請再約時間。` });
      const email = eventMail({ ...ctx, name: "測試廠商", url: `https://example.invalid${path}` });
      assert.doesNotMatch(JSON.stringify({line: handoffContent(ctx), email}), /Synthetic Alice|0900000000/, "F15 repair title leaked into outbound body");
      assert.equal(email?.subject, "租多啦｜維修已重新開啟");
      assert.ok(email?.text.includes(`${row.company}於 ${row.date} 重新開啟「漏水」，請再約時間。`));
    } finally { await db.query("ROLLBACK"); }
  } finally { await bellFlags(false); }
});


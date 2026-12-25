import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VendorCaseView } from "../components/v3/vendor/vendor-case";
import { loadStaffVisit, loadVendorVisit, proposeVendorVisit, recordStaffPhone, recordVendorPhone } from "./b095-vendor-visit";
import { loadVendorCase, vendorCaseStage } from "./b105-vendor-case";
import { svc } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { asIfOpen } from "./test-line-now";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// A visit time without an estimate (vendor_estimates OFF): VEN-27-AC2 / AC3, TEN-56-AC3 / AC8, MGT-146-AC1 / AC2 / AC11.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic users only; nothing is sent.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
type Q = Pick<Client, "query">;
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, tenant_visit: true,
  repair_approvals: true, notification_center_v2: true, handoff_notifications_v3: true,
  notification_delivery_v2: true };
const ON = { enabled: true, allowed_org_ids: [ORG_ID] };
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
  name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let currency = "", minorUnit = 0, tenantSession = "";
let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string; phone: string; name: string };
const brandEnv = process.env.BRAND_V2;
// Outside the tenant's slots, so the tenant is asked.
const T1 = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10) + "T14:00:00.000Z";
const T2 = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10) + "T15:00:00.000Z";
type Fixture = { ticket: string; job: string; token: string; contact: string };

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
  for (const k of ["vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals", "notification_center_v2", "handoff_notifications_v3",
    "notification_delivery_v2"]) await setPlatform(k, ON);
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

async function vendorContact(org: string) {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale,email)
    VALUES($1,true,$2,'+886900000095','plumbing','zh-TW',$3) RETURNING id::text`, [org, `Synthetic vendor ${user.slice(0, 6)}`, `${user}@example.invalid`])).rows[0].id as string;
  // The vendor's sign-in account, so the time-confirmed notice has someone to reach.
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [org, contact, user, hash(randomUUID()), USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [org, contact, user, invite]);
  return contact;
}
/** An accepted, shared job for `contact` on the repair. */
async function dispatch(org: string, ticket: string, contact: string) {
  const job = randomUUID(), token = newVendorToken();
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'Synthetic vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp(),NULL,'廚房水龍頭漏水',$5)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin]);
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  await db.query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)",
    [job, org, ticket, randomUUID()]);
  return { job, token };
}
/** A repair with an accepted vendor job and no estimate; on the seeded lease (reported by its tenant) in the first company. */
async function fixture(opts: { choice?: "home" | "authorised_entry" | null; org?: string } = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID, ticket = randomUUID(), contact = await vendorContact(org), onLease = org === ORG_ID;
  const place = onLease ? lease.property
    : (await db.query("SELECT id FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [org])).rows[0].id;
  await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,reported_by_user,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
      $3,$5,$6,$7,$8,$9,category,priority,'assigned','廚房水龍頭漏水',cost_bearer,owner_approval,$4
    FROM public.maintenance_tickets WHERE org_id=$10 ORDER BY id LIMIT 1`,
  [ticket, org, place, contact, onLease ? lease.unit : null, onLease ? lease.room : null, onLease ? lease.id : null,
    onLease ? lease.contact : null, onLease ? lease.user : null, ORG_ID]);
  const choice = opts.choice === undefined ? "home" : opts.choice;
  if (choice && onLease) await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,$4,$5,'reported',$6,$7,$8)`, [ORG_ID, ticket, lease.id, choice, choice === "home" ? ["weekday_day", "weekend"] : [], lease.user, lease.contact, randomUUID()]);
  return { ticket, contact, ...await dispatch(org, ticket, contact) };
}
/** The company gives the repair to another vendor, who accepts. `between` runs before the new vendor has a job. */
async function reassign(f: Fixture, to?: string, between?: () => Promise<void>): Promise<Fixture> {
  const contact = to ?? await vendorContact(ORG_ID);
  await db.query("BEGIN");
  await db.query("SELECT set_config('app.vendor_link_reassignment','on',true)");
  await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, contact]);
  await db.query("COMMIT");
  assert.equal((await db.query("SELECT active FROM public.repair_vendor_jobs WHERE id=$1", [f.job])).rows[0].active, false);
  await between?.();
  return { ticket: f.ticket, contact, ...await dispatch(ORG_ID, f.ticket, contact) };
}
async function estimate(ticket: string, amount = 100) {
  const head = (await db.query("SELECT current_version_id::text v FROM app.b013_estimate_heads WHERE ticket_id=$1", [ticket])).rows[0]?.v ?? null;
  const r = await svc(USERS.admin, async client => (await client.query(`SELECT app.b013_submit_estimate(
      $1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$9::uuid,$7::bigint,$5::text,$6::smallint,'Repair tap','[]'::jsonb,$8::bytea) r`,
  [ORG_ID, admin.sessionId, randomUUID(), ticket, currency, minorUnit, amount, createHash("sha256").update(ticket + amount).digest(), head])).rows[0].r);
  assert.equal(r.status, "recorded");
  return String(r.version_id);
}
const OVER_LIMIT = 900000;
async function estimatesOn<T>(run: () => Promise<T>) {
  await setPlatform("vendor_estimates", ON);
  await orgFlags(ORG_ID, { vendor_estimates: true });
  try { return await run(); } finally {
    await orgFlags(ORG_ID, { vendor_estimates: false });
    await setPlatform("vendor_estimates", { enabled: false, allowed_org_ids: [] });
  }
}
const propose = (f: Fixture, start = T1, reason: string | null = null, requestId = randomUUID()) =>
  proposeVendorVisit(f.token, { requestId, start, reason });
const vendorPhone = (f: Fixture, start = T1) => recordVendorPhone(f.token, { requestId: randomUUID(), start });
const staffPhone = (f: Fixture, start = T1) => recordStaffPhone(admin, { ticketId: f.ticket, requestId: randomUUID(), start });
const respondSql = "SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r";
const respond = async (f: Fixture, appointment: string, response: "accepted" | "change_requested") => (await svc(lease.user, async client =>
  (await client.query(respondSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), appointment, response, response === "accepted" ? [] : ["weekday_evening"]])).rows[0].r)).status as string;
const tenantVisit = async (f: Fixture) => (await svc(lease.user, async client => (await client.query(
  "SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[]) r", [ORG_ID, tenantSession, lease.id, [f.ticket]])).rows[0].r))[0];
const recorded = (r: unknown) => { assert.equal((r as { status: string }).status, "recorded", JSON.stringify(r)); return (r as { appointmentId: string }).appointmentId; };
const notFound = (e: unknown) => e instanceof FlowError && e.key === "errors.notFound";
const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const sqlRefused = (e: unknown) => ((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "42501";
/** What the vendor, the company and the tenant each read, in that order. */
async function sides(f: Fixture) {
  const vendor = await loadVendorVisit(f.token), staff = await loadStaffVisit(admin, f.ticket), tenant = await tenantVisit(f);
  const at = (v: string | null | undefined) => (v ? new Date(v).toISOString() : null);
  return { states: [vendor?.state ?? null, staff!.state, tenant.state], starts: [at(vendor?.start), at(staff!.start), at(tenant.start)],
    blockers: [vendor?.blocker ?? null, staff!.blocker], vendor, staff: staff!, tenant };
}
async function all(f: Fixture, state: string, start: string | null, label = state) {
  const s = await sides(f);
  assert.deepEqual([s.states, s.starts], [[state, state, state], [start, start, start]], label);
  return s;
}
/** The vendor finishes and closes the repair (an after photo is required). */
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
const VISIT_TABLES = ["b013_repair_appointments", "b088_time_responses", "b095_requests", "b095_time_agreements", "b118_slot_agreements"];
async function rows(f: Fixture) {
  const out: Record<string, (string | null)[]> = {};
  for (const table of VISIT_TABLES) out[table] = (await db.query(`SELECT version_id::text v FROM app.${table} WHERE ticket_id=$1`, [f.ticket])).rows.map(r => r.v);
  return out;
}
const written = async (f: Fixture) => Object.values(await rows(f)).flat().length;
const inSlot = async (f: Fixture) => (await db.query(`SELECT ((((clock_timestamp() AT TIME ZONE pr.timezone)::date+1)+time '10:00') AT TIME ZONE pr.timezone) AS start
  FROM public.maintenance_tickets t JOIN public.properties pr ON pr.org_id=t.org_id AND pr.id=t.property_id WHERE t.id=$1`, [f.ticket])).rows[0].start.toISOString() as string;

test("no estimate: the vendor offers a time, the tenant agrees, all three sides read it, and no estimate is made up", async () => {
  const f = await fixture();
  let s = await all(f, "none", null);
  assert.deepEqual(s.blockers, [null, null]);
  const request = randomUUID(), first = recorded(await propose(f, T1, "上午有其他案件", request));
  assert.deepEqual(await propose(f, T1, "上午有其他案件", request), { status: "recorded", appointmentId: first, replayed: true });
  s = await all(f, "question", T1);
  assert.deepEqual([s.vendor!.proposalReason, s.staff.proposalReason, s.tenant.proposal_reason, s.tenant.appointment_id], ["上午有其他案件", "上午有其他案件", "上午有其他案件", first]);
  assert.equal(await respond(f, first, "accepted"), "recorded");
  s = await all(f, "agreed", T1);
  assert.deepEqual([s.vendor!.phoneAgreed, s.staff.phoneAgreed, s.tenant.phone_agreed], [false, false, false]);
  // The tenant asks for another time; the vendor offers one.
  assert.equal(await respond(f, first, "change_requested"), "recorded");
  s = await all(f, "waiting", null);
  assert.deepEqual([new Date(s.vendor!.priorStart!).toISOString(), new Date(s.staff.priorStart!).toISOString()], [T1, T1]);
  const second = recorded(await propose(f, T2));
  await all(f, "question", T2);
  assert.equal(await respond(f, first, "accepted"), "rejected_conflict", "the replaced time cannot be agreed");
  assert.equal(await respond(f, second, "accepted"), "recorded");
  await all(f, "agreed", T2);
  assert.deepEqual(await rows(f), { b013_repair_appointments: [null, null], b088_time_responses: [null, null, null], b095_requests: [null, null],
    b095_time_agreements: [], b118_slot_agreements: [] });
  for (const table of ["b013_estimate_versions", "b013_estimate_heads", "b026_vendor_estimates"]) {
    assert.equal((await db.query(`SELECT 1 FROM app.${table} WHERE ticket_id=$1`, [f.ticket])).rowCount, 0, `${table}: no invented estimate`);
  }
  // The company cancels the repair: nobody can move the time any more.
  await db.query("UPDATE public.maintenance_tickets SET status='cancelled' WHERE id=$1", [f.ticket]);
  const before = await rows(f);
  assert.equal(await loadVendorVisit(f.token), null);
  assert.equal((await loadStaffVisit(admin, f.ticket))!.blocker, "closed");
  for (const call of [() => propose(f), () => vendorPhone(f), () => staffPhone(f)]) assert.deepEqual(await call(), { status: "rejected_closed" });
  assert.equal(await respond(f, second, "change_requested"), "rejected_conflict");
  assert.deepEqual(await rows(f), before);
});

test("no estimate: a time inside the tenant's slots and a time agreed by phone (vendor or company) read as agreed on all sides", async () => {
  const slot = await fixture(), start = await inSlot(slot), id = recorded(await propose(slot, start));
  let s = await all(slot, "agreed", start);
  assert.ok(s.vendor!.autoSlot && s.staff.autoSlot === s.vendor!.autoSlot && s.tenant.auto_slot === s.vendor!.autoSlot);
  assert.equal(await respond(slot, id, "change_requested"), "recorded");
  await all(slot, "waiting", null);
  for (const [who, write] of [["vendor", vendorPhone], ["staff", staffPhone]] as const) {
    const f = await fixture(), first = recorded(await write(f, T1));
    s = await all(f, "agreed", T1, who);
    assert.deepEqual([s.vendor!.phoneAgreed, s.staff.phoneAgreed, s.staff.recordedBy, s.tenant.phone_agreed], [true, true, who, true]);
    assert.equal(await respond(f, first, "change_requested"), "recorded");
    recorded(await write(f, T2));
    await all(f, "agreed", T2, `${who}: moved`);
    assert.deepEqual((await rows(f)).b095_time_agreements, [null, null]);
  }
});

test("a new vendor never takes over the time an earlier vendor offered or agreed", async () => {
  const earlier: [string, (f: Fixture) => Promise<string>][] = [
    ["offered", async f => recorded(await propose(f))],
    ["agreed by the tenant", async f => { const id = recorded(await propose(f)); assert.equal(await respond(f, id, "accepted"), "recorded"); return id; }],
    ["agreed by phone", async f => recorded(await vendorPhone(f))],
    ["agreed by slot", async f => recorded(await propose(f, await inSlot(f)))],
  ];
  for (const [label, make] of earlier) {
    const old = await fixture(), id = await make(old);
    const next = await reassign(old, undefined, async () => {
      assert.equal((await tenantVisit(old)).state, "none", `${label}: no vendor job yet`);
      assert.equal((await loadStaffVisit(admin, old.ticket))!.state, "none", label);
    });
    const s = await all(next, "none", null, label);
    assert.deepEqual(s.blockers, [null, null], label);
    assert.equal(await loadVendorVisit(old.token), null, label);
    await assert.rejects(propose(old), notFound, label);
    for (const answer of ["accepted", "change_requested"] as const) assert.equal(await respond(next, id, answer), "rejected_conflict", label);
    recorded(await propose(next, T2));
    await all(next, "question", T2, label);
  }
  // Back to the first vendor on a new job: the old time does not come back either.
  const first = await fixture();
  recorded(await vendorPhone(first));
  const back = await reassign(await reassign(first), first.contact);
  await all(back, "none", null, "back to the first vendor");
});

const noticeSql = `SELECT r.id::text id,r.contact_id::text contact,e.source_id::text source FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id
  WHERE e.kind='vendor_time_confirmed' AND e.ticket_id=$1`;
/** [shown in the vendor's bell, may be sent, has everything the message needs] */
async function notice(f: Fixture, recipient: string) {
  const r = (await db.query(`SELECT app.b120_recipient_current($1,$2,false,false) bell,app.b120_recipient_current($1,$2,false,true) outbound,
    app.b120_deliverable($1,$2,false) deliverable`, [ORG_ID, recipient])).rows[0];
  return [r.bell, r.outbound, r.deliverable];
}
test("the vendor gets the time-confirmed notice without an estimate, and only while that time stands", async () => {
  const agree = async (withEstimate = false) => {
    const f = await fixture();
    if (withEstimate) await estimate(f.ticket);
    const id = recorded(await propose(f));
    assert.equal(await respond(f, id, "accepted"), "recorded");
    const to = (await db.query(noticeSql, [f.ticket])).rows;
    assert.deepEqual(to.map(r => r.contact), [f.contact]);
    // Spec-Change: PLT-55 / G4: with LINE off this message has ended with the save. The rule about the estimate is checked as if it were open.
    await asIfOpen(to[0].source, db);
    return { f, id, to: to[0].id as string };
  };
  const plain = await agree();
  assert.deepEqual(await notice(plain.f, plain.to), [true, true, true]);
  assert.equal((await db.query(`SELECT count(*)::int n FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id
    WHERE e.job_id=$1 AND e.kind='vendor_time_confirmed'`, [plain.f.job])).rows[0].n, 1, "one bell");
  assert.equal(await respond(plain.f, plain.id, "change_requested"), "recorded");
  assert.deepEqual((await notice(plain.f, plain.to)).slice(0, 2), [false, false], "the tenant asked for another time");
  const moved = await agree();
  await reassign(moved.f);
  assert.deepEqual((await notice(moved.f, moved.to)).slice(0, 2), [false, false], "another vendor has the repair");
  const priced = await agree();
  await estimate(priced.f.ticket);
  assert.deepEqual((await notice(priced.f, priced.to)).slice(0, 2), [false, false], "an estimate came after the time");
  const versioned = await agree(true);
  assert.deepEqual(await notice(versioned.f, versioned.to), [true, true, true], "with an estimate: as before");
  await estimate(versioned.f.ticket, 200);
  assert.deepEqual((await notice(versioned.f, versioned.to)).slice(0, 2), [false, false], "with a newer estimate: as before");
});

test("an estimate made after the time was agreed: the time must be agreed again, and an unapproved one blocks", async () => {
  const f = await fixture(), old = recorded(await propose(f));
  assert.equal(await respond(f, old, "accepted"), "recorded");
  const version = await estimate(f.ticket);
  await all(f, "none", null);
  assert.equal(await respond(f, old, "change_requested"), "rejected_conflict");
  const next = recorded(await propose(f, T2));
  await all(f, "question", T2);
  assert.equal(await respond(f, next, "accepted"), "recorded");
  assert.deepEqual((await rows(f)).b013_repair_appointments.sort(), [version, null].sort());
  await estimate(f.ticket, 200);
  await all(f, "none", null, "version 1 to 2, as before");

  for (const agreedFirst of [true, false]) {
    const g = await fixture();
    if (agreedFirst) recorded(await vendorPhone(g));
    await estimate(g.ticket, OVER_LIMIT);
    const before = await written(g);
    for (const call of [() => propose(g), () => vendorPhone(g), () => staffPhone(g)]) assert.deepEqual(await call(), { status: "rejected_state" });
    assert.equal(await loadVendorVisit(g.token), null);
    const staff = (await loadStaffVisit(admin, g.ticket))!;
    assert.deepEqual([staff.state, staff.blocker, (await tenantVisit(g)).state], ["none", "work_not_allowed", "none"]);
    assert.equal(await written(g), before);
  }
});

test("MGT-146-AC11: an estimate that waits on the vendor's page always waits for the owner, and that page says so", async () => {
  const page = async (f: Fixture) => {
    const read = await loadVendorCase(f.token);
    assert.ok(read?.state === "ready");
    const value = read.value, stage = vendorCaseStage(value);
    return { stage, html: renderToStaticMarkup(createElement(VendorCaseView, { locale: "zh-TW", token: f.token, heading: "Site", company: value.company, stage,
      presetDate: null, scheduledOn: null, ownerWaitVersion: value.ownerWaitVersion, estimates: value.estimates, visit: await loadVendorVisit(f.token) })) };
  };
  const ownerLine = "在等屋主核准估價，核准後就可以約時間。";
  // An estimate waits exactly when its version requires the owner's decision, with estimates switched on or not.
  const check = async () => {
    const over = await fixture();
    await estimate(over.ticket, OVER_LIMIT);
    assert.equal((await loadStaffVisit(admin, over.ticket))!.blocker, "work_not_allowed");
    const waiting = await page(over);
    assert.equal(waiting.stage, "owner_wait");
    assert.equal(waiting.html.split(ownerLine).length, 2);
    assert.doesNotMatch(waiting.html, /估價核准後才能約到場時間/);
    // One the owner doesn't decide never waits, so there is nothing to say.
    const under = await fixture();
    await estimate(under.ticket);
    assert.equal((await loadStaffVisit(admin, under.ticket))!.blocker, null);
    assert.equal((await page(under)).stage, "open");
  };
  await check();
  await estimatesOn(check);
});

test("a reopened repair starts the visit over: the same vendor's earlier time does not come back", async () => {
  const f = await fixture(), old = recorded(await propose(f));
  assert.equal(await respond(f, old, "accepted"), "recorded");
  await close(f);
  assert.equal((await svc(USERS.admin, async c => (await c.query("SELECT app.b097_staff_reopen($1,$1,'live',$2,false,$3,$4,'Synthetic reason') r",
    [ORG_ID, admin.sessionId, f.ticket, randomUUID()])).rows[0].r)).status, "reopened");
  const s = await all(f, "none", null);
  // Spec-Change: VEN-29-AC6 / TEN-56-AC12 (CoS 2026-12-22): the tenant's earlier answer no longer counts either.
  assert.deepEqual(s.blockers, ["no_choice", "no_choice"]);
  assert.equal(await respond(f, old, "change_requested"), "rejected_conflict");
  assert.deepEqual(await propose(f, T2), { status: "rejected_state" });
  // Spec-Change: TEN-56-AC12 / MGT-205-AC10: the answer to a repair that waits has the reason 'answered'.
  assert.equal((await svc(lease.user, async c => (await c.query("SELECT app.b088_record_visit($1,$1,'live',$2,false,$3,$4,'answered','home',$5::text[]) r",
    [ORG_ID, tenantSession, f.ticket, randomUUID(), ["weekday_day"]])).rows[0].r)).status, "recorded");
  const next = recorded(await propose(f, T2));
  await all(f, "question", T2);
  assert.equal(await respond(f, next, "accepted"), "recorded");
  await all(f, "agreed", T2);
  await all(await reassign(f), "none", null, "another vendor after the reopen");
});

test("a company that uses estimates: no estimate still means no time, with one nothing changes", async () => {
  await estimatesOn(async () => {
    const f = await fixture();
    for (const call of [() => propose(f), () => vendorPhone(f), () => staffPhone(f)]) assert.deepEqual(await call(), { status: "rejected_state" });
    assert.deepEqual((await all(f, "none", null)).blockers, ["no_version", "no_version"]);
    assert.equal(await written(f), 0);
    const version = await estimate(f.ticket), id = recorded(await propose(f));
    assert.equal(await respond(f, id, "accepted"), "recorded");
    await all(f, "agreed", T1);
    assert.deepEqual(await rows(f), { b013_repair_appointments: [version], b088_time_responses: [version], b095_requests: [version],
      b095_time_agreements: [], b118_slot_agreements: [] });
  });
});

test("estimates switched on later: a time agreed without one stays and can be moved; other repairs need an estimate", async () => {
  const f = await fixture(), id = recorded(await propose(f));
  assert.equal(await respond(f, id, "accepted"), "recorded");
  const fresh = await fixture(), cancelled = await fixture();
  recorded(await staffPhone(cancelled));
  await estimatesOn(async () => {
    assert.deepEqual((await all(f, "agreed", T1)).blockers, [null, null]);
    assert.equal(await respond(f, id, "change_requested"), "recorded");
    await all(f, "waiting", null);
    const next = recorded(await propose(f, T2));
    assert.equal(await respond(f, next, "accepted"), "recorded");
    recorded(await staffPhone(f, T1));
    await all(f, "agreed", T1, "moved by phone");
    await db.query("UPDATE public.maintenance_tickets SET status='cancelled' WHERE id=$1", [cancelled.ticket]);
    assert.equal(await loadVendorVisit(cancelled.token), null, "cancelled");
    assert.deepEqual(await propose(fresh), { status: "rejected_state" });
    const other = await reassign(f);
    assert.deepEqual((await all(other, "none", null, "a new vendor")).blockers, ["no_version", "no_version"]);
    assert.deepEqual(await propose(other), { status: "rejected_state" });
    await estimate(f.ticket);
    recorded(await propose(other, T2));
    await all(other, "question", T2, "after the estimate");
  });
});

test("switching estimates on and offering a time wait for each other", { timeout: 60000 }, async () => {
  const waiting = async (pid: number) => {
    for (let i = 0; i < 150; i++) {
      if ((await db.query("SELECT wait_event_type w FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0]?.w === "Lock") return true;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
  };
  const open = async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); await c.query("BEGIN"); return c; };
  const pid = async (c: Client) => (await c.query("SELECT pg_backend_pid() p")).rows[0].p as number;
  const propose1 = (c: Client, f: Fixture) => c.query("SELECT app.b095_vendor_propose($1,false,$2::uuid,$3::timestamptz,NULL) r", [hashVendorToken(f.token), randomUUID(), T1]);
  await orgFlags(ORG_ID, { vendor_estimates: true });
  try {
    for (const key of ["vendor_estimates", "repair_approvals"]) {
      const f = await fixture(), off = { enabled: false, allowed_org_ids: [] };
      await setPlatform("vendor_estimates", key === "vendor_estimates" ? off : ON);
      await setPlatform("repair_approvals", key === "repair_approvals" ? off : ON);
      const switcher = await open(), vendor = await open();
      try {
        await setPlatform(key, ON, switcher);
        const at = await pid(vendor), pending = propose1(vendor, f);
        assert.ok(await waiting(at), `${key}: the vendor waits for the switch`);
        await switcher.query("COMMIT");
        assert.deepEqual((await pending).rows[0].r, { status: "rejected_state" }, key);
        await vendor.query("COMMIT");
      } finally { await switcher.end(); await vendor.end(); }
      await setPlatform(key, off);
      const writer = await open(), later = await open();
      try {
        recorded((await propose1(writer, f)).rows[0].r);
        const at = await pid(later), pending = setPlatform(key, ON, later);
        assert.ok(await waiting(at), `${key}: the switch waits for the vendor`);
        await writer.query("COMMIT");
        await pending;
        await later.query("COMMIT");
      } finally { await writer.end(); await later.end(); }
      await all(f, "question", T1, `${key}: the time offered before the switch stays`);
    }
  } finally {
    await setPlatform("repair_approvals", ON);
    await orgFlags(ORG_ID, { vendor_estimates: false });
    await setPlatform("vendor_estimates", { enabled: false, allowed_org_ids: [] });
  }
});

test("without an estimate 授權進入 and a missing visit answer are still refused", async () => {
  for (const [choice, blocker] of [["authorised_entry", "authorised_entry"], [null, "no_choice"]] as const) {
    const f = await fixture({ choice });
    for (const call of [() => propose(f), () => vendorPhone(f), () => staffPhone(f)]) assert.deepEqual(await call(), { status: "rejected_state" }, blocker);
    assert.deepEqual((await all(f, "none", null, blocker)).blockers, [blocker, blocker]);
    assert.equal(await written(f), 0);
  }
});

test("another company, another repair's vendor and another tenant cannot read or write a time without an estimate", async () => {
  const f = await fixture(), id = recorded(await propose(f)), sibling = await fixture(), foreign = await fixture({ org: ORG2_ID });
  const before = await rows(f);
  assert.deepEqual([(await loadVendorVisit(sibling.token))!.state, (await loadVendorVisit(sibling.token))!.start], ["none", null], "a vendor sees only their own repair");
  assert.equal(await loadVendorVisit(foreign.token), null, "a company outside the rollout");
  await assert.rejects(propose(foreign), notFound);
  const siblingId = recorded(await propose(sibling, T2));
  assert.equal(await respond(f, siblingId, "accepted"), "rejected_conflict", "another repair's time");
  await assert.rejects(loadStaffVisit(admin, foreign.ticket), forbidden);
  await assert.rejects(recordStaffPhone(admin, { ticketId: foreign.ticket, requestId: randomUUID(), start: T1 }), forbidden);
  const coast = await session(USERS.coastAdmin), stranger = (await db.query(`SELECT c.user_id::text u FROM public.contacts c WHERE c.org_id=$1 AND c.is_tenant
    AND c.user_id IS NOT NULL AND c.user_id<>$2 AND NOT EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.lease_id=$3 AND lp.contact_id=c.id) LIMIT 1`,
  [ORG_ID, lease.user, lease.id])).rows[0].u as string, strangerSession = await session(stranger);
  await assert.rejects(svc(USERS.coastAdmin, c => c.query("SELECT app.b095_staff_visit($1,$1,'live',$2,false,$3)", [ORG_ID, coast, f.ticket])), sqlRefused);
  await assert.rejects(svc(USERS.coastAdmin, c => c.query("SELECT app.b095_staff_record_phone($1,$1,'live',$2,false,$3,$4::uuid,$5::timestamptz)",
    [ORG_ID, coast, f.ticket, randomUUID(), T1])), sqlRefused);
  await assert.rejects(svc(stranger, c => c.query(respondSql, [ORG_ID, strangerSession, f.ticket, randomUUID(), id, "accepted", []])), sqlRefused);
  await assert.rejects(svc(stranger, c => c.query("SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[])", [ORG_ID, strangerSession, lease.id, [f.ticket]])), sqlRefused);
  assert.deepEqual(await rows(f), before);
  await all(f, "question", T1);
});

test("rows without a version: only an offered time may lack one, and every child row must match its company and repair", async () => {
  const f = await fixture(), id = recorded(await propose(f)), other = await fixture(), foreign = await fixture({ org: ORG2_ID });
  for (const kind of ["company_confirmed", "vendor_rejected", "vendor_completion_submitted"]) {
    await assert.rejects(db.query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,repair_vendor_job_id,event_kind,confirmed_start,confirmed_end,actor_id,response_reason)
      VALUES($1,$2,$3,$4,$5,$5,$6,'Synthetic')`, [ORG_ID, f.ticket, f.job, kind, T1, USERS.admin]), { code: "23514", constraint: "b013_appointment_version_required" }, kind);
  }
  const insert: Record<string, (org: string, g: Fixture) => Promise<unknown>> = {
    b088_time_responses: (org, g) => db.query(`INSERT INTO app.b088_time_responses(org_id,ticket_id,appointment_id,response,actor_user_id,actor_contact_id,request_id)
      VALUES($1,$2,$3,'accepted',$4,$5,$6)`, [org, g.ticket, id, lease.user, org === ORG_ID ? lease.contact : g.contact, randomUUID()]),
    b095_requests: (org, g) => db.query(`INSERT INTO app.b095_requests(org_id,request_id,kind,actor_kind,actor_id,ticket_id,appointment_id,payload,answer)
      VALUES($1,$2,'phone','staff',$3,$4,$5,'{}','{"status":"recorded"}')`, [org, randomUUID(), USERS.admin, g.ticket, id]),
    b095_time_agreements: (org, g) => db.query(`INSERT INTO app.b095_time_agreements(org_id,ticket_id,appointment_id,vendor_job_id,basis,agreed_start,actor_kind,actor_user_id,request_id)
      VALUES($1,$2,$3,$4,'phone',$5,'staff',$6,$7)`, [org, g.ticket, id, g.job, T1, USERS.admin, randomUUID()]),
    b118_slot_agreements: (org, g) => db.query(`INSERT INTO app.b118_slot_agreements(org_id,ticket_id,appointment_id,vendor_job_id,agreed_start,slot_kind,request_id)
      VALUES($1,$2,$3,$4,$5,'weekend',$6)`, [org, g.ticket, id, g.job, T1, randomUUID()]),
  };
  // b095_requests keeps one row per appointment, so its own row is written by the offer above.
  await db.query("BEGIN");
  try {
    for (const [table, add] of Object.entries(insert)) {
      for (const [label, org, g] of [["another repair", ORG_ID, other], ["another company", ORG2_ID, foreign]] as const) {
        await db.query("SAVEPOINT s");
        if (table === "b095_requests") await db.query("ALTER TABLE app.b095_requests DROP CONSTRAINT b095_requests_appointment_id_key");
        await assert.rejects(add(org, g), { code: "23503", constraint: `${table}_appointment_fkey` }, `${table}: ${label}`);
        await db.query("ROLLBACK TO SAVEPOINT s");
      }
      if (table !== "b095_requests") await add(ORG_ID, f);
    }
  } finally { await db.query("ROLLBACK"); }
});

test("privileges: the eight functions keep their owner, security, settings and callers", async () => {
  const base = ["search_path=pg_catalog, pg_temp"], writer = [...base, "lock_timeout=3s"];
  const owner = (await db.query("SELECT relowner::regrole::text o FROM pg_class WHERE oid='public.maintenance_tickets'::regclass")).rows[0].o;
  for (const [signature, config, service] of [
    ["app.b095_blocker(uuid,uuid,text,uuid)", base, false], ["app.b088_time_state(uuid,uuid)", base, false],
    ["app.b095_vendor_write(text,boolean,uuid,text,timestamptz,text)", writer, false],
    ["app.b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz)", writer, true],
    ["app.b095_vendor_visit(text,boolean)", base, true], ["app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)", base, true],
    ["app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])", base, true],
    ["app.b120_recipient_current(uuid,uuid,boolean,boolean)", base, false]] as const) {
    const fn = (await db.query("SELECT prosecdef,provolatile,proowner::regrole::text owner,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [signature])).rows[0];
    assert.deepEqual(fn, { prosecdef: true, provolatile: "v", owner, proconfig: [...config] }, signature);
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, signature])).rows[0].ok, service && role === "service_role", `${role} ${signature}`);
    }
    assert.equal((await db.query("SELECT 1 FROM pg_proc p,unnest(p.proacl) a WHERE p.oid=$1::regprocedure AND a::text LIKE '=%'", [signature])).rowCount, 0, `PUBLIC ${signature}`);
  }
  for (const table of VISIT_TABLES) {
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal((await db.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') ok", [role, `app.${table}`])).rows[0].ok, false, `${role} ${table}`);
    }
  }
});

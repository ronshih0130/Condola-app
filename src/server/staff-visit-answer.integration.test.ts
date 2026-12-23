import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { visitInstant } from "../lib/b095-visit-time";
import { loadStaffVisit, loadVendorRecorded, loadVendorVisit, proposeVendorVisit, recordStaffPhone } from "./b095-vendor-visit";
import { svc } from "./db";
import { changeRecordedAnswer, tenantRecordedAnswer, type StaffReporter } from "./b088-visit";
import type { SlotKind } from "./b088-visit-rules";
import { createPhotoRepair } from "./b074-photo-repair";
import { createTicket } from "./domain";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { saveRepairRecord } from "./repairs";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { asApiRole } from "./esign/line-source-guard.test";
import type { Session } from "./types";
import { leaseTenants, loadStaffAnswer, recordStaffAnswer } from "./staff-visit-answer";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// Staff write down when the tenant is home: MGT-205-AC1 to AC5.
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
let tenantSession = "";
let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string; phone: string; name: string };
const brandEnv = process.env.BRAND_V2;
// More than six days ahead, so the tenant is asked.
const T1 = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10) + "T14:00:00.000Z";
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
const propose = (f: Fixture, start = T1, reason: string | null = null, requestId = randomUUID()) =>
  proposeVendorVisit(f.token, { requestId, start, reason });
const staffPhone = (f: Fixture, start = T1) => recordStaffPhone(admin, { ticketId: f.ticket, requestId: randomUUID(), start });
const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const notFound = (e: unknown) => e instanceof FlowError && e.key === "errors.notFound";
const sqlRefused = (e: unknown) => ((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "42501";
type Who = { user: string; session: string };
const asTenant = (who: Who = { user: lease.user, session: tenantSession }): Session => ({ ...admin, kind: "tenant", role: null, userId: who.user,
  sessionId: who.session, leaseId: lease.id });
const save = (f: { ticket: string }, status: string) => saveRepairRecord(admin, f.ticket, { status, note: "", internal: false, estimated: "", finalCost: "",
  costBearer: "undecided", scheduledOn: "", completedOn: "", postExpense: false });
const events = async (ticket: string) => (await db.query("SELECT choice,slots,reason,actor_user_id::text who,actor_contact_id::text tenant FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at,id", [ticket])).rows;
const reporter = async (ticket: string) => (await db.query("SELECT reported_by_contact_id::text c FROM public.maintenance_tickets WHERE id=$1", [ticket])).rows[0].c as string | null;
const audits = async (ticket: string, type: string) => (await db.query("SELECT new_row,actor_user_id::text who FROM public.audit_log WHERE row_id=$1 AND event_type=$2", [ticket, type])).rows;
const repairs = async () => (await db.query("SELECT count(*)::int n FROM public.maintenance_tickets")).rows[0].n as number;
const owns = async (user: string, ticket: string) => (await svc(user, async c => (await c.query("SELECT app.tenant_owns_ticket($1) ok", [ticket])).rows[0].ok)) as boolean;
const create = (over: Partial<StaffReporter> = {}, title = "漏水") => createTicket(admin, { leaseId: lease.id, category: "plumbing", title, description: "" }, undefined, undefined,
  { requestId: randomUUID(), contactId: null, slots: ["weekend"], asked: true, ...over });
const record = (ticket: string, slots: SlotKind[] = ["weekend"], over: { contactId?: string | null; requestId?: string; as?: Session } = {}) =>
  recordStaffAnswer(over.as ?? admin, { ticketId: ticket, requestId: over.requestId ?? randomUUID(), contactId: over.contactId ?? null, slots });
const change = (ticket: string, slots: SlotKind[] = ["weekday_evening"], who?: Who, requestId = randomUUID()) => changeRecordedAnswer(asTenant(who), { ticketId: ticket, requestId, slots });
let coTenant: (Who & { contact: string }) | undefined;
/** A second signed-up tenant on the same lease; the tests before the first call have one tenant. */
async function second() {
  if (coTenant) return coTenant;
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_tenant,display_name,locale,email,user_id)
    VALUES($1,true,'Synthetic second tenant','zh-TW',$2,$3) RETURNING id::text`, [ORG_ID, `${user}@example.invalid`, user])).rows[0].id as string;
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, contact]);
  coTenant = { user, contact, session: await session(user) };
  return coTenant;
}
/** A repair entered by staff that names nobody, with an accepted vendor job. */
async function entered() {
  const f = await fixture({ choice: null });
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=NULL,reported_by_user=$2 WHERE id=$1", [f.ticket, USERS.admin]);
  return f;
}

test("the lease has one tenant when these tests start", async () => {
  assert.deepEqual((await leaseTenants(admin))[lease.id], [{ contactId: lease.contact, name: lease.name }]);
});

test("AC1, AC3, AC5: a repair staff enter is the one tenant's, with the answer marked as recorded by staff", async () => {
  const ticket = await create({ slots: ["weekday_day", "weekend"] });
  assert.equal(await reporter(ticket), lease.contact);
  assert.deepEqual(await events(ticket), [{ choice: "home", slots: ["weekday_day", "weekend"], reason: "staff_recorded", who: USERS.admin, tenant: lease.contact }]);
  assert.deepEqual(await audits(ticket, "repair_visit_answer_recorded"), [{ who: USERS.admin, new_row: { tenantContactId: lease.contact, slots: ["weekday_day", "weekend"] } }]);
  const staff = (await loadStaffAnswer(admin, ticket))!;
  const by = (await db.query("SELECT display_name n FROM public.profiles WHERE id=$1", [USERS.admin])).rows[0].n;
  assert.deepEqual([staff.canRecord, staff.tenants, staff.recorded?.slots, staff.recorded?.by], [true, [{ contactId: lease.contact, name: lease.name }], ["weekday_day", "weekend"], by]);
  assert.ok(Math.abs(Date.parse(staff.recorded!.at) - Date.now()) < 60000);
  const mine = await tenantRepairView(asTenant(), lease.id, ticket);
  assert.ok(mine.state === "progress");
  assert.deepEqual(mine.repair.visit?.recorded, { slots: ["weekday_day", "weekend"], canChange: true });
  assert.doesNotMatch(JSON.stringify(mine), new RegExp(by), "the tenant reads the company, not the staff member");
});

test("AC1: 尚未詢問租客 names the tenant and leaves the answer open; the repair page asks", async () => {
  const ticket = await create({ slots: null });
  assert.equal(await reporter(ticket), lease.contact);
  assert.deepEqual(await events(ticket), []);
  assert.equal((await audits(ticket, "repair_tenant_named")).length, 1);
  assert.deepEqual([(await loadStaffVisit(admin, ticket))?.choice, (await loadStaffAnswer(admin, ticket))?.canRecord], [null, true]);
  assert.equal(await record(ticket), "recorded");
  assert.equal((await loadStaffVisit(admin, ticket))?.choice, "home");
});

test("AC5: a photo repair is the one tenant's too; without the visit switch nothing changes", async () => {
  const photo = async () => { const r = await createPhotoRepair(admin, { requestId: randomUUID(), unitId: lease.unit, description: "漏水" }); assert.ok(r.ok, JSON.stringify(r)); return r.ticketId; };
  assert.equal(await reporter(await photo()), lease.contact);
  await orgFlags(ORG_ID, { tenant_visit: false });
  try {
    assert.equal(await reporter(await photo()), null);
    const before = await repairs();
    await assert.rejects(create(), (e: unknown) => e instanceof FlowError);
    assert.equal(await repairs(), before, "a refused answer leaves no repair");
    assert.equal(await reporter(await createTicket(admin, { leaseId: lease.id, category: "plumbing", title: "x", description: "" })), null);
  } finally { await orgFlags(ORG_ID, { tenant_visit: true }); }
});

test("AC2, AC3: an earlier repair without an answer gets one, and the vendor can offer a time", async () => {
  const f = await entered();
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice");
  assert.equal(await loadVendorRecorded(f.token), false);
  assert.equal(await record(f.ticket, ["weekday_evening"]), "recorded");
  assert.equal(await reporter(f.ticket), lease.contact);
  const vendor = await loadVendorVisit(f.token);
  assert.deepEqual([vendor?.blocker, vendor?.choice, vendor?.slots], [null, "home", ["weekday_evening"]]);
  assert.equal(await loadVendorRecorded(f.token), true);
  assert.equal((await propose(f)).status, "recorded");
  assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "question");
});

test("AC4: staff correct their own entry until a time is agreed; the same request is saved once", async () => {
  const f = await entered(), requestId = randomUUID();
  assert.equal(await record(f.ticket, ["weekend"], { requestId }), "recorded");
  assert.equal(await record(f.ticket, ["weekend"], { requestId }), "recorded");
  assert.equal((await events(f.ticket)).length, 1);
  assert.equal(await record(f.ticket, ["weekday_day"], { requestId }), "rejected_invalid");
  assert.equal((await propose(f)).status, "recorded");
  assert.equal(await record(f.ticket, ["weekday_day", "weekday_evening"]), "recorded", "a time is offered, not agreed");
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_day", "weekday_evening"]);
  assert.equal((await staffPhone(f)).status, "recorded");
  assert.equal(await record(f.ticket), "rejected_conflict");
  assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, false);
  assert.equal((await loadStaffAnswer(admin, f.ticket))?.recorded?.slots.length, 2);
});

test("AC6: a time inside the recorded slots is agreed at once", async () => {
  const f = await entered();
  assert.equal(await record(f.ticket, ["weekday_day", "weekday_evening", "weekend"]), "recorded");
  const zone = (await loadStaffVisit(admin, f.ticket))!.timezone;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date(Date.now() + 2 * 86400000));
  assert.equal((await propose(f, visitInstant(day, "10:00", zone)!)).status, "recorded");
  const visit = await loadStaffVisit(admin, f.ticket);
  assert.equal(visit?.state, "agreed"); assert.ok(visit?.autoSlot); assert.equal(visit?.phoneAgreed, false);
  assert.equal(await record(f.ticket), "rejected_conflict");
  assert.equal((await tenantRecordedAnswer(asTenant(), lease.id, f.ticket))?.canChange, false);
});

test("AC4: the tenant changes the recorded times, and has the last word", async () => {
  const f = await entered();
  assert.equal(await change(f.ticket), "rejected_conflict", "nothing recorded yet");
  assert.equal(await record(f.ticket), "recorded");
  const requestId = randomUUID();
  assert.equal(await change(f.ticket, ["weekday_evening"], undefined, requestId), "recorded");
  assert.equal(await change(f.ticket, ["weekday_evening"], undefined, requestId), "recorded", "the same request again");
  assert.deepEqual((await events(f.ticket)).map(e => [e.reason, e.who]), [["staff_recorded", USERS.admin], ["changed", lease.user]]);
  assert.equal(await tenantRecordedAnswer(asTenant(), lease.id, f.ticket), null, "it is the tenant's own answer now");
  assert.equal(await loadVendorRecorded(f.token), false);
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_evening"]);
  assert.deepEqual(await loadStaffAnswer(admin, f.ticket).then(a => [a?.canRecord, a?.recorded]), [false, null]);
  assert.equal(await record(f.ticket), "rejected_conflict");
  assert.equal(await change(f.ticket), "rejected_conflict", "their own answer is changed the way it is today");
  const own = await fixture();
  assert.equal(await record(own.ticket), "rejected_conflict", "the tenant answered on their own form");
  assert.equal(await change(own.ticket), "rejected_conflict");
  const entry = await fixture({ choice: "authorised_entry" });
  assert.equal(await record(entry.ticket), "rejected_conflict", "授權進入 stays the tenant's");
});

test("AC4: staff and the tenant at the same moment: the tenant's times stand", async () => {
  for (let i = 0; i < 4; i++) {
    const f = await entered();
    assert.equal(await record(f.ticket), "recorded");
    const [staff, tenant] = await Promise.all([record(f.ticket, ["weekday_day"]), change(f.ticket)]);
    assert.equal(tenant, "recorded"); assert.ok(staff === "recorded" || staff === "rejected_conflict", staff);
    assert.equal((await events(f.ticket)).at(-1)?.reason, "changed");
    assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_evening"]);
  }
});

test("AC7, AC8: never 授權進入, never on an ended or a reopened repair", async () => {
  const f = await entered(), sql = "SELECT app.b088_staff_record_answer($1,$1,'live',$2,false,$3,$4,NULL,$5::text[]) r";
  for (const slots of [[], ["night"], ["weekend", "weekend"]])
    assert.equal((await svc(USERS.admin, async c => (await c.query(sql, [ORG_ID, admin.sessionId, f.ticket, randomUUID(), slots])).rows[0].r)).status, "rejected_invalid", slots.join());
  await assert.rejects(db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'authorised_entry','{}','staff_recorded',$4,$5,$6)`, [ORG_ID, f.ticket, lease.id, USERS.admin, lease.contact, randomUUID()]), /b088_visit_events_recorded_home/);
  assert.equal(await record(f.ticket), "recorded");
  await save(f, "closed");
  assert.equal(await record(f.ticket), "rejected_conflict"); assert.equal(await change(f.ticket), "rejected_conflict");
  assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, false);
  await save(f, "in_progress");
  assert.equal(await record(f.ticket), "rejected_conflict");
  assert.deepEqual(await loadStaffAnswer(admin, f.ticket).then(a => [a?.canRecord, a?.recorded]), [false, null]);
  assert.equal(await loadVendorRecorded(f.token), false);
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice", "the recorded answer ended with the reopen");
});

test("AC5: with two tenants somebody says who called; only that tenant opens the full repair and changes the times", async () => {
  const other = await second(), before = await repairs();
  assert.deepEqual((await leaseTenants(admin))[lease.id].map(t => t.contactId), [lease.contact, other.contact], "the main tenant first");
  for (const slots of [["weekend"], null] as (SlotKind[] | null)[])
    await assert.rejects(create({ slots }), (e: unknown) => e instanceof FlowError && e.key === "errors.required");
  const outsider = (await db.query("SELECT id::text FROM public.contacts WHERE org_id=$1 AND is_tenant AND id<>ALL($2::uuid[]) ORDER BY id LIMIT 1", [ORG_ID, [lease.contact, other.contact]])).rows[0].id;
  await assert.rejects(create({ contactId: outsider }), (e: unknown) => e instanceof FlowError && e.key === "errors.required", "not on this lease");
  assert.equal(await repairs(), before, "a refused form leaves no repair");
  const ticket = await create({ contactId: other.contact });
  assert.equal(await reporter(ticket), other.contact);
  assert.deepEqual([await owns(other.user, ticket), await owns(lease.user, ticket)], [true, false]);
  assert.equal((await tenantRecordedAnswer(asTenant(other), lease.id, ticket))?.canChange, true);
  await assert.rejects(tenantRecordedAnswer(asTenant(), lease.id, ticket), sqlRefused);
  await assert.rejects(change(ticket), notFound, "the other tenant");
  assert.equal(await change(ticket, ["weekend"], other), "recorded");

  const f = await entered();
  assert.deepEqual((await loadStaffAnswer(admin, f.ticket))?.tenants.map(t => t.contactId), [lease.contact, other.contact]);
  assert.equal(await record(f.ticket), "rejected_invalid"); assert.equal(await record(f.ticket, ["weekend"], { contactId: outsider }), "rejected_invalid");
  assert.equal(await reporter(f.ticket), null);
  assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "recorded");
  assert.equal(await reporter(f.ticket), other.contact);
  assert.equal(await record(f.ticket, ["weekend"], { contactId: lease.contact }), "rejected_invalid", "the repair is the other tenant's now");
  const photo = await createPhotoRepair(admin, { requestId: randomUUID(), unitId: lease.unit, description: "漏水" });
  assert.ok(photo.ok); assert.equal(await reporter(photo.ticketId), null, "nobody was asked, so the repair page asks");
});

test("AC5: a staff member who is also somebody's tenant can still write it down", async () => {
  const contact = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,display_name,locale,user_id) VALUES($1,true,'Synthetic staff tenant','zh-TW',$2) RETURNING id",
    [ORG_ID, USERS.admin])).rows[0].id;
  try {
    const f = await entered(), other = await second();
    assert.equal((await loadStaffAnswer(admin, f.ticket))?.tenants.length, 2);
    assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "recorded");
    assert.equal(await reporter(await create({ contactId: lease.contact })), lease.contact);
  } finally { await db.query("UPDATE public.contacts SET archived_at=now() WHERE id=$1", [contact]); }
});

test("only an admin or manager of this company, with a live session and both switches on", async () => {
  const f = await entered(), contactId = lease.contact;
  const accountant: Session = { ...admin, userId: USERS.accountant, sessionId: await session(USERS.accountant), role: "accountant" };
  for (const as of [accountant, asTenant(), { ...admin, sessionId: await session(USERS.admin, "revoked") }]) {
    await assert.rejects(record(f.ticket, ["weekend"], { as, contactId }), (e: unknown) => e instanceof FlowError);
    await assert.rejects(loadStaffAnswer(as, f.ticket), (e: unknown) => e instanceof FlowError);
  }
  const foreign = await fixture({ org: ORG2_ID });
  await assert.rejects(record(foreign.ticket, ["weekend"], { contactId }), forbidden, "another company's repair");
  await assert.rejects(loadStaffAnswer(admin, foreign.ticket), forbidden);
  assert.deepEqual(await events(f.ticket), []); assert.equal(await reporter(f.ticket), null);
  await orgFlags(ORG_ID, { tenant_visit: false });
  try {
    assert.equal(await record(f.ticket, ["weekend"], { contactId }), "rejected_disabled");
    assert.equal(await loadStaffAnswer(admin, f.ticket), null);
    assert.equal(await tenantRecordedAnswer(asTenant(), lease.id, f.ticket), null);
    assert.equal(await loadVendorRecorded(f.token), false);
  } finally { await orgFlags(ORG_ID, { tenant_visit: true }); }
});

test("the gateways are service-only and the helpers private", async () => {
  const context = "uuid,uuid,text,uuid,boolean";
  for (const role of ["anon", "authenticated", "service_role"]) {
    const may = async (fn: string) => (await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok;
    for (const fn of ["b088_staff_recorded(uuid,uuid)", "b088_answer_changeable(uuid,uuid)", "b088_staff_may_record(uuid,uuid)", "b088_repair_tenants(uuid,uuid)"])
      assert.equal(await may(`app.${fn}`), false, `${role} ${fn}`);
    for (const fn of [`b088_staff_record_answer(${context},uuid,uuid,uuid,text[])`, `b088_staff_answer(${context},uuid)`, `b088_tenant_recorded(${context},uuid,uuid)`, "b088_vendor_recorded(text,boolean)"])
      assert.equal(await may(`app.${fn}`), role === "service_role", `${role} ${fn}`);
  }
  const f = await entered();
  for (const role of ["anon", "authenticated"] as const) await assert.rejects(svc(USERS.admin, async c => {
    await asApiRole(c, role);
    await c.query("SELECT app.b088_staff_answer($1,$1,'live',$2,false,$3)", [ORG_ID, admin.sessionId, f.ticket]);
  }), sqlRefused, role);
});

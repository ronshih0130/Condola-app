import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { visitInstant } from "../lib/b095-visit-time";
import { loadStaffVisit, loadStaffVisitAgain, loadVendorRecorded, loadVendorVisit, proposeVendorVisit, recordStaffPhone } from "./b095-vendor-visit";
import { svc } from "./db";
import { changeRecordedAnswer, chooseVisitAgain, respondTime, type StaffReporter, tenantRecordedAnswer, tenantVisitAsk, tenantVisits } from "./b088-visit";
import type { SlotKind } from "./b088-visit-rules";
import { createPhotoRepair } from "./b074-photo-repair";
import { lockPortalContact } from "./portal-invite";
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
import { VisitAnswer } from "../components/v3/m/tickets/visit-answer";

// Staff write down when the tenant is home: MGT-205-AC1 to AC5 and AC8.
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
/** The reopen that waits for this tenant's answer, "" when the repair was never reopened, null when nothing waits. */
const tenantVisitReopen = async (...on: Parameters<typeof tenantVisitAsk>) => (await tenantVisitAsk(...on))?.chooseAgain ?? null;
const latestReopen = async (ticket: string) => (await db.query("SELECT (app.b088_reopened($1,$2)).id::text id", [ORG_ID, ticket])).rows[0].id as string | null;
const staffPhone = async (f: Fixture, start = T1) => recordStaffPhone(admin, { ticketId: f.ticket, requestId: randomUUID(), start, reopenId: await latestReopen(f.ticket) ?? undefined });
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
const audits = async (ticket: string, type: string) => (await db.query("SELECT new_row,actor_user_id::text who FROM public.audit_log WHERE row_id=$1 AND event_type=$2 ORDER BY id", [ticket, type])).rows;
const repairs = async () => (await db.query("SELECT count(*)::int n FROM public.maintenance_tickets")).rows[0].n as number;
const owns = async (user: string, ticket: string) => (await svc(user, async c => (await c.query("SELECT app.tenant_owns_ticket($1) ok", [ticket])).rows[0].ok)) as boolean;
const create = (over: Partial<StaffReporter> = {}, title = "漏水") => createTicket(admin, { leaseId: lease.id, category: "plumbing", title, description: "" }, undefined, undefined,
  { requestId: randomUUID(), contactId: null, slots: ["weekend"], asked: true, ...over });
const record = (ticket: string, slots: SlotKind[] = ["weekend"], over: { contactId?: string | null; requestId?: string; reopenId?: string | null; as?: Session } = {}) =>
  (over.reopenId === undefined ? latestReopen(ticket) : Promise.resolve(over.reopenId)).then(reopenId =>
    recordStaffAnswer(over.as ?? admin, { ticketId: ticket, requestId: over.requestId ?? randomUUID(), contactId: over.contactId ?? null, reopenId, slots }));
const change = async (ticket: string, slots: SlotKind[] = ["weekday_evening"], who?: Who, requestId: string = randomUUID(), reopenId?: string) =>
  changeRecordedAnswer(asTenant(who), { ticketId: ticket, requestId, reopenId: reopenId ?? await latestReopen(ticket) ?? "", slots });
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
/** 「拍照建立報修」 takes a unit with one active lease; this one has one tenant. */
async function photoLease() {
  const row = (await db.query(`SELECT l.unit_id::text unit, l.id::text lease, (SELECT p.contact_id::text FROM public.lease_parties p WHERE p.lease_id=l.id AND p.role='primary') contact
    FROM public.leases l JOIN public.units u ON u.id=l.unit_id AND u.archived_at IS NULL JOIN public.properties p ON p.id=l.property_id AND p.archived_at IS NULL
    WHERE l.org_id=$1 AND l.status='active' AND l.id<>$2 AND (SELECT count(*) FROM public.leases o WHERE o.unit_id=l.unit_id AND o.status='active')=1
     AND (SELECT count(*) FROM public.lease_parties x JOIN public.contacts c ON c.id=x.contact_id AND c.is_tenant AND c.archived_at IS NULL WHERE x.lease_id=l.id)=1
    ORDER BY l.id LIMIT 1`, [ORG_ID, lease.id])).rows[0] as { unit: string; lease: string; contact: string } | undefined;
  assert.ok(row, "the seed has a unit with one lease and one tenant");
  return row;
}
async function photoRepair(unitId: string) {
  const made = await createPhotoRepair(admin, { requestId: randomUUID(), unitId, description: "漏水" });
  assert.ok(made.ok, JSON.stringify(made));
  return made.ticketId;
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
  assert.deepEqual(await audits(ticket, "repair_visit_answer_recorded"), [{ who: USERS.admin, new_row: { tenantContactId: lease.contact, askedContactId: lease.contact, slots: ["weekday_day", "weekend"] } }]);
  const staff = (await loadStaffAnswer(admin, ticket))!;
  const by = (await db.query("SELECT display_name n FROM public.profiles WHERE id=$1", [USERS.admin])).rows[0].n;
  assert.deepEqual([staff.canRecord, staff.tenants, staff.recorded?.slots, staff.recorded?.by], [true, [{ contactId: lease.contact, name: lease.name }], ["weekday_day", "weekend"], by]);
  assert.ok(Math.abs(Date.parse(staff.recorded!.at) - Date.now()) < 60000);
  const mine = await tenantRepairView(asTenant(), lease.id, ticket);
  assert.ok(mine.state === "progress");
  assert.deepEqual(mine.repair.visit?.recorded, { slots: ["weekday_day", "weekend"], canChange: true, reopenId: null });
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
  const place = await photoLease(), photo = () => photoRepair(place.unit);
  assert.equal(await reporter(await photo()), place.contact);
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

test("AC7, AC8: never 授權進入, never on an ended repair; after a reopen the recorded answer is over and a new one can be recorded", async () => {
  const f = await entered(), sql = "SELECT app.b088_staff_record_answer($1,$1,'live',$2,false,$3,$4,NULL,NULL,$5::text[]) r";
  for (const slots of [[], ["night"], ["weekend", "weekend"]])
    assert.equal((await svc(USERS.admin, async c => (await c.query(sql, [ORG_ID, admin.sessionId, f.ticket, randomUUID(), slots])).rows[0].r)).status, "rejected_invalid", slots.join());
  await assert.rejects(db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'authorised_entry','{}','staff_recorded',$4,$5,$6)`, [ORG_ID, f.ticket, lease.id, USERS.admin, lease.contact, randomUUID()]), /b088_visit_events_recorded_home/);
  assert.equal(await record(f.ticket), "recorded");
  await save(f, "closed");
  assert.equal(await record(f.ticket), "rejected_conflict"); assert.equal(await change(f.ticket), "rejected_conflict");
  assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, false);
  await save(f, "in_progress");
  assert.deepEqual(await loadStaffAnswer(admin, f.ticket).then(a => [a?.canRecord, a?.recorded]), [true, null]);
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
  assert.deepEqual(await events(f.ticket), []); assert.equal((await loadStaffAnswer(admin, f.ticket))?.tenants.length, 2, "still nobody's");
  assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "recorded");
  assert.equal(await reporter(f.ticket), other.contact);
  assert.equal(await record(f.ticket, ["weekend"], { contactId: lease.contact }), "rejected_invalid", "the repair is the other tenant's now");
  const place = await photoLease();
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, place.lease, other.contact]);
  try {
    assert.equal((await loadStaffAnswer(admin, await photoRepair(place.unit)))?.tenants.length, 2, "nobody was asked, so the repair page asks");
  } finally { await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2", [place.lease, other.contact]); }
});

test("AC5: who called counts more than the main tenant that a two-person lease fills in by default", async () => {
  const other = await second();
  // What a repair entered by staff looks like when the system fills the main tenant in.
  const byDefault = async () => { const f = await entered(); await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [f.ticket, lease.contact]); return f; };
  const tenants = async (ticket: string) => (await loadStaffAnswer(admin, ticket))?.tenants.map(t => t.contactId);
  const f = await byDefault();
  assert.deepEqual(await tenants(f.ticket), [lease.contact, other.contact]);
  assert.equal(await record(f.ticket), "rejected_invalid", "staff have to say who called");
  assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "recorded");
  assert.deepEqual([await reporter(f.ticket), await owns(other.user, f.ticket), await owns(lease.user, f.ticket)], [other.contact, true, false]);
  assert.deepEqual(await tenants(f.ticket), [other.contact]);
  // Named on the form without an answer: it stays that tenant's.
  const named = await create({ slots: null, contactId: other.contact });
  assert.equal(await reporter(named), other.contact); assert.deepEqual(await tenants(named), [other.contact]);
  assert.equal(await record(named, ["weekend"], { contactId: lease.contact }), "rejected_invalid");
  assert.equal(await record(named), "recorded"); assert.equal(await reporter(named), other.contact);
  // The main tenant answered first, or sent the repair in: it is theirs.
  const own = await fixture();
  assert.deepEqual(await tenants(own.ticket), [lease.contact]);
  assert.equal(await record(own.ticket, ["weekend"], { contactId: other.contact }), "rejected_conflict");
  const unanswered = await fixture({ choice: null });
  assert.deepEqual(await tenants(unanswered.ticket), [lease.contact]);
  assert.equal(await record(unanswered.ticket, ["weekend"], { contactId: other.contact }), "rejected_invalid");
  assert.equal(await reporter(unanswered.ticket), lease.contact);
});

/** A line inside 「來訪」, as the company reads it: about the recorded answer, or what the tenant they spoke with doesn't get. */
async function staffLine(ticketId: string, line: "recorded" | "other" = "recorded") {
  const visit = (await loadStaffVisit(admin, ticketId))!;
  assert.equal(visit.choice, "home", "the page shows the block with the answer");
  const block = await VisitAnswer({ session: admin, ticketId, visit }) as { props: { children: ({ props?: Record<string, unknown> } | null)[] } };
  return block.props.children.find(c => c?.props?.["data-testid"] === `visit-answer-${line}`)?.props?.children as string | undefined;
}
for (const how of ["wrote", "added a photo", "agreed to a time", "did nothing"] as const) test(`AC5, AC12: staff record the second tenant's answer on a repair the first one can open; the first one ${how}`, async () => {
  const other = await second(), f = await entered(), text = "Synthetic message of the first tenant";
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [f.ticket, lease.contact]); // filled in by default
  const photo = async (user: string) => {
    const file = randomUUID();
    await db.query("INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,$2,'ticket-photos-private',$3,'before.jpg','image/jpeg',100,$4)",
      [file, ORG_ID, `org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`, user]);
    await db.query("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,is_internal) VALUES($1,$2,$3,false)", [ORG_ID, f.ticket, file]);
  };
  // The company's own message and photo, and what the second tenant sent, don't keep the repair from the second tenant.
  await db.query("INSERT INTO public.ticket_comments(org_id,ticket_id,author_user_id,body) VALUES($1,$2,$3,'Synthetic staff message'),($1,$2,$4,'Synthetic message of the second tenant')", [ORG_ID, f.ticket, USERS.admin, other.user]);
  await photo(USERS.admin);
  if (how === "wrote") await svc(lease.user, async c => {
    await asApiRole(c, "authenticated");
    await c.query("INSERT INTO public.ticket_comments(org_id,ticket_id,author_user_id,body) VALUES($1,$2,$3,$4)", [ORG_ID, f.ticket, lease.user, text]);
  });
  if (how === "added a photo") await photo(lease.user);
  if (how === "agreed to a time") {
    const offered = (await db.query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,actor_id)
      VALUES($1,$2,NULL,$3,'vendor_proposed',$4,$5) RETURNING id::text`, [ORG_ID, f.ticket, f.job, T1, USERS.admin])).rows[0].id as string;
    assert.equal(await respondTime(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), appointmentId: offered, response: "accepted", slots: [] }), "recorded");
    await save(f, "closed"); await save(f, "in_progress");
  }
  const kept = how !== "did nothing", people = [lease.contact, other.contact].sort();
  const tenants = async () => (await loadStaffAnswer(admin, f.ticket))!.tenants.map(t => t.contactId).sort();
  const rows = (user: string, table: "ticket_comments" | "ticket_attachments") => svc(user, async c => {
    await asApiRole(c, "authenticated");
    return (await c.query(`SELECT id FROM public.${table} WHERE ticket_id=$1`, [f.ticket])).rowCount;
  });
  const before = [await rows(lease.user, "ticket_comments"), await rows(lease.user, "ticket_attachments")];
  assert.deepEqual((await tenants()).filter(id => people.includes(id)), people);
  const name = async (contact: string) => (await svc(USERS.admin, async c => (await c.query("SELECT app.b088_staff_record_answer($1,$1,'live',$2,false,$3,$4,$5,$6,NULL) r",
    [ORG_ID, admin.sessionId, f.ticket, randomUUID(), contact, await latestReopen(f.ticket)])).rows[0].r)).status as string;
  if (kept) assert.equal(await name(other.contact), "rejected_conflict", "without an answer there is nothing to store");

  assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "recorded");
  // 「來訪」 on the company's page says whose answer it is, also when the repair stays with the first tenant.
  assert.match(await staffLine(f.ticket) ?? "", /^Synthetic second tenant會在家・週末（.+於 .+ 記下）$/);
  assert.equal(await staffLine(f.ticket, "other"), kept ? "Synthetic second tenant無法開啟此件報修，也不會收到通知。約好時間後，請直接告知對方。" : undefined);
  assert.deepEqual([(await loadVendorVisit(f.token))?.slots, await loadVendorRecorded(f.token)], [["weekend"], true]);
  const [mine, theirs] = kept ? [{ ...lease, session: tenantSession }, other] : [other, { ...lease, session: tenantSession }];
  assert.equal(await reporter(f.ticket), mine.contact);
  assert.deepEqual((await audits(f.ticket, "repair_visit_answer_recorded")).at(-1)?.new_row, { ...(await audits(f.ticket, "repair_visit_answer_recorded")).at(-1)?.new_row,
    tenantContactId: mine.contact, askedContactId: other.contact });
  // Whose repair it is reads all of it; the other one nothing, by address or through any reader.
  assert.deepEqual([await owns(mine.user, f.ticket), await owns(theirs.user, f.ticket)], [true, false]);
  const view = await tenantRepairView(asTenant(mine), lease.id, f.ticket), hidden = await tenantRepairView(asTenant(theirs), lease.id, f.ticket);
  assert.ok(view.state === "progress"); assert.ok(hidden.state !== "progress" && !JSON.stringify(hidden).includes(f.ticket) && !JSON.stringify(hidden).includes("Synthetic message"));
  assert.equal(JSON.stringify(view.comments).includes(text), how === "wrote");
  assert.deepEqual([await rows(mine.user, "ticket_comments"), await rows(mine.user, "ticket_attachments")], before);
  assert.deepEqual([await rows(theirs.user, "ticket_comments"), await rows(theirs.user, "ticket_attachments")], [0, 0]);
  await assert.rejects(tenantRecordedAnswer(asTenant(theirs), lease.id, f.ticket), sqlRefused);
  if (!kept) {
    assert.deepEqual((await tenantRecordedAnswer(asTenant(mine), lease.id, f.ticket))?.slots, ["weekend"]);
    assert.deepEqual(await tenants(), [other.contact]);
    return;
  }
  // The first tenant didn't say it: they are asked, not told that they answered, and what they choose wins.
  assert.equal(await tenantRecordedAnswer(asTenant(), lease.id, f.ticket), null);
  assert.deepEqual([view.repair.visit?.choice ?? null, view.repair.visit?.currentSlots, view.repair.visit?.recorded], [null, [], undefined]);
  const reopenId = await tenantVisitReopen(asTenant(), lease.id, f.ticket);
  assert.equal(reopenId, await latestReopen(f.ticket) ?? "");
  // Staff can still say it was the first tenant after all.
  assert.deepEqual((await tenants()).filter(id => people.includes(id)), people);
  assert.equal(await record(f.ticket, ["weekday_day"], { contactId: lease.contact }), "recorded");
  assert.deepEqual((await tenantRecordedAnswer(asTenant(), lease.id, f.ticket))?.slots, ["weekday_day"]);
  assert.equal(await staffLine(f.ticket, "other"), undefined, "their own repair");
  assert.equal(await chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), reopenId: reopenId!, slots: ["weekday_evening"] }), "recorded");
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_evening"]);
});

test("AC5: the first tenant chose times on a repair staff entered: it is theirs, nobody records the second tenant's answer, who can't open what the first one sent", async () => {
  const other = await second(), f = await entered(), file = randomUUID();
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [f.ticket, lease.contact]);
  await db.query("INSERT INTO public.ticket_comments(org_id,ticket_id,author_user_id,body) VALUES($1,$2,$3,'Synthetic message')", [ORG_ID, f.ticket, lease.user]);
  await db.query("INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,$2,'ticket-photos-private',$3,'before.jpg','image/jpeg',100,$4)",
    [file, ORG_ID, `org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`, lease.user]);
  await db.query("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,is_internal) VALUES($1,$2,$3,false)", [ORG_ID, f.ticket, file]);
  const reads = (user: string) => svc(user, async c => {
    await asApiRole(c, "authenticated");
    return [(await c.query("SELECT id FROM public.ticket_comments WHERE ticket_id=$1", [f.ticket])).rowCount, (await c.query("SELECT id FROM public.ticket_attachments WHERE ticket_id=$1", [f.ticket])).rowCount];
  });
  assert.equal(await chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), reopenId: "", slots: ["weekday_evening"] }), "recorded");
  assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "rejected_conflict", "their own answer counts");
  // After a reopen the answer is over, and the repair is still the first tenant's.
  await save(f, "closed"); await save(f, "in_progress");
  assert.equal(await record(f.ticket, ["weekend"], { contactId: other.contact }), "rejected_invalid");
  assert.equal(await reporter(f.ticket), lease.contact);
  assert.deepEqual([await reads(other.user), await reads(lease.user).then(r => r.every(n => n! >= 1))], [[0, 0], true]);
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
  assert.deepEqual(await events(f.ticket), []); assert.equal((await loadStaffAnswer(admin, f.ticket))?.tenants.length, 2);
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
    assert.equal((await db.query("SELECT has_table_privilege($1,'app.b088_repair_named','SELECT,INSERT,UPDATE,DELETE') ok", [role])).rows[0].ok, false, role);
    for (const fn of ["b088_join_cancelled_at(uuid,uuid)", "b088_staff_recorded(uuid,uuid)", "b088_answer_changeable(uuid,uuid)", "b088_staff_may_record(uuid,uuid)", "b088_staff_may_agree(uuid,uuid)", "b088_agreement_refusal(uuid,uuid,boolean)", `b088_staff_answer_save(${context},uuid,uuid,uuid,uuid,text[],boolean)`, "b088_repair_tenant(uuid,uuid)", "b088_repair_tenants(uuid,uuid)", "b088_others_took_part(uuid,uuid,uuid)", "b088_recorded_with_another(uuid,uuid,uuid)"])
      assert.equal(await may(`app.${fn}`), false, `${role} ${fn}`);
    for (const fn of [`b088_staff_record_answer(${context},uuid,uuid,uuid,uuid,text[])`, `b088_staff_agree(${context},uuid,uuid,uuid,uuid,text[],timestamptz)`, `b088_change_answer(${context},uuid,uuid,uuid,text[])`, `b088_staff_answer(${context},uuid)`, `b088_staff_answer_read(${context},uuid)`, `b088_lease_tenants(${context})`, `b088_tenant_recorded(${context},uuid,uuid)`, "b088_vendor_recorded(text,boolean)"])
      assert.equal(await may(`app.${fn}`), role === "service_role", `${role} ${fn}`);
  }
  assert.equal((await db.query("SELECT relrowsecurity r FROM pg_class WHERE oid='app.b088_repair_named'::regclass")).rows[0].r, true);
  const f = await entered();
  for (const read of ["b088_staff_answer", "b088_staff_answer_read"]) for (const role of ["anon", "authenticated"] as const) await assert.rejects(svc(USERS.admin, async c => {
    await asApiRole(c, role);
    await c.query(`SELECT app.${read}($1,$1,'live',$2,false,$3)`, [ORG_ID, admin.sessionId, f.ticket]);
  }), sqlRefused, `${role} ${read}`);
});

// ---------- MGT-205-AC8: after a reopen ----------

let waitingTenants = 0;
/** A tenant on the lease who has not joined, and a reopened repair of theirs with an earlier answer that staff recorded. */
async function reopenedFor(opts: { slots?: SlotKind[] } = {}) {
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_tenant,display_name,locale,phone_e164) VALUES($1,true,$2,'zh-TW','+886900000096') RETURNING id::text`,
    [ORG_ID, `Synthetic waiting tenant ${++waitingTenants}`])).rows[0].id as string;
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, contact]);
  const f = await entered();
  assert.equal(await record(f.ticket, opts.slots ?? ["weekend"], { contactId: contact }), "recorded");
  await save(f, "closed"); await save(f, "in_progress");
  return { ...f, tenant: contact };
}
/** The tenant accepts the invitation: an account, then their own person is connected to it, as the join pages do. */
async function join(c: Client, contact: string) {
  const user = randomUUID();
  await c.query("INSERT INTO auth.users(id,email,role,aud,encrypted_password) VALUES($1,$2,'authenticated','authenticated','synthetic')", [user, `${user}@example.invalid`]);
  await c.query("UPDATE public.contacts SET user_id=$2 WHERE id=$1", [contact, user]);
  return user;
}

test("AC8: for a tenant who hasn't joined, staff record the fresh answer and the visit can be agreed; the old one never counts", async () => {
  const f = await reopenedFor();
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice", "the earlier answer ended with the reopen");
  assert.deepEqual([(await propose(f)).status, (await staffPhone(f)).status], ["rejected_state", "rejected_state"]);
  assert.ok(await loadStaffVisitAgain(admin, f.ticket));
  const open = (await loadStaffAnswer(admin, f.ticket))!;
  assert.deepEqual([open.canRecord, open.reopened, open.recorded, open.tenants.map(t => t.contactId)], [true, true, null, [f.tenant]]);

  const requestId = randomUUID();
  assert.equal(await record(f.ticket, ["weekday_evening"], { requestId }), "recorded");
  assert.equal(await record(f.ticket, ["weekday_evening"], { requestId }), "recorded", "the same request again");
  const rows = (await db.query(`SELECT e.reason,e.slots,e.actor_user_id::text who,e.actor_contact_id::text tenant,e.reopen_id=(SELECT id FROM app.b088_visit_reopens WHERE ticket_id=$1) this_reopen
    FROM app.b088_visit_events e WHERE e.ticket_id=$1 ORDER BY e.occurred_at,e.id`, [f.ticket])).rows;
  assert.deepEqual(rows, [{ reason: "staff_recorded", slots: ["weekend"], who: USERS.admin, tenant: f.tenant, this_reopen: null },
    { reason: "staff_recorded", slots: ["weekday_evening"], who: USERS.admin, tenant: f.tenant, this_reopen: true }]);
  const audit = await audits(f.ticket, "repair_visit_answer_recorded");
  assert.deepEqual([audit.length, audit.at(-1).who, audit.at(-1).new_row.askedBy, audit[0].new_row.askedBy], [2, USERS.admin, "phone", undefined]);
  // Marked as the company's record on every side, never as the tenant's own.
  const after = (await loadStaffAnswer(admin, f.ticket))!;
  assert.deepEqual([after.reopened, after.canRecord, after.recorded?.slots], [false, true, ["weekday_evening"]]); assert.ok(after.recorded?.by);
  assert.equal(await loadVendorRecorded(f.token), true);
  assert.equal(await loadStaffVisitAgain(admin, f.ticket), null);
  const vendor = await loadVendorVisit(f.token);
  assert.deepEqual([vendor?.blocker, vendor?.choice, vendor?.slots], [null, "home", ["weekday_evening"]]);

  assert.equal((await propose(f)).status, "recorded");
  assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "question");
  assert.equal(await record(f.ticket, ["weekday_day", "weekend"]), "recorded", "a correction");
  assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "question", "the offered time stands");
  assert.equal((await staffPhone(f)).status, "recorded");
  assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "agreed");
  assert.equal(await record(f.ticket), "rejected_conflict", "a time is agreed");

  await save(f, "closed"); await save(f, "assigned");
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice", "the next reopen asks again");
  assert.deepEqual(await loadStaffAnswer(admin, f.ticket).then(a => [a?.canRecord, a?.reopened, a?.recorded]), [true, true, null]);
  assert.equal(await record(f.ticket), "recorded");
});

// Spec-Change: MGT-205-AC8, VEN-29-AC6, TEN-56-AC12 (Ron 2026-12-22, 23:45 PT, 2A): after a reopen staff can also record what a tenant who has
// joined said by phone, also when the tenant joins while the sheet is open or being saved.
test("AC8: a joined tenant who is silent after a reopen: staff record the answer, the tenant sees it at once on the repair and changes it", async () => {
  const f = await fixture();
  await save(f, "closed"); await save(f, "in_progress");
  const open = (await loadStaffAnswer(admin, f.ticket))!, reopenId = (await latestReopen(f.ticket))!;
  assert.deepEqual([open.canRecord, open.reopened, open.recorded, open.tenants.map(t => t.contactId), open.joined], [true, true, null, [lease.contact], [lease.contact]]);
  assert.deepEqual([(await propose(f)).status, (await staffPhone(f)).status], ["rejected_state", "rejected_state"], "the answer from before the reopen doesn't count");
  assert.equal(await tenantVisitReopen(asTenant(), lease.id, f.ticket), reopenId, "the tenant is asked too");

  assert.equal(await record(f.ticket, ["weekday_evening"]), "recorded");
  const event = (await db.query("SELECT reason,choice,slots,actor_user_id::text who,actor_contact_id::text tenant,reopen_id::text reopen FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT 1", [f.ticket])).rows[0];
  assert.deepEqual(event, { reason: "staff_recorded", choice: "home", slots: ["weekday_evening"], who: USERS.admin, tenant: lease.contact, reopen: reopenId });
  const recorded = (await loadStaffAnswer(admin, f.ticket))!.recorded;
  assert.deepEqual([recorded?.slots, recorded?.name], [["weekday_evening"], lease.name]); assert.ok(recorded?.by, "who recorded it");
  assert.equal(await loadVendorRecorded(f.token), true);
  // AC3: the tenant's own repair page says so right away, and no longer asks.
  const page = await tenantRepairView(asTenant(), lease.id, f.ticket);
  assert.ok(page.state === "progress");
  assert.deepEqual([page.repair.visit?.recorded, page.repair.visit?.chooseAgain], [{ slots: ["weekday_evening"], canChange: true, reopenId }, undefined]);

  assert.equal(await record(f.ticket, ["weekday_day"]), "recorded", "a correction by staff");
  assert.equal(await change(f.ticket, ["weekend"]), "recorded");
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekend"]);
  assert.equal(await loadVendorRecorded(f.token), false, "the tenant's own answer");
  assert.equal(await record(f.ticket), "rejected_conflict", "staff can't replace it");
  await save(f, "closed"); await save(f, "in_progress");
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice", "the next reopen asks again");
  assert.equal(await record(f.ticket), "recorded");
  assert.equal((await staffPhone(f)).status, "recorded");
  assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "agreed");
});

test("AC8: the tenant answered first: nothing is saved for staff", async () => {
  const f = await fixture();
  await save(f, "closed"); await save(f, "in_progress");
  const reopenId = (await latestReopen(f.ticket))!;
  assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, true, "the sheet is open");
  assert.equal(await chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), reopenId, slots: ["weekend"] }), "recorded");
  const before = await events(f.ticket), log = (await audits(f.ticket, "repair_visit_answer_recorded")).length;
  assert.equal(await record(f.ticket, ["weekday_day"], { reopenId }), "rejected_conflict");
  assert.deepEqual(await events(f.ticket), before); assert.equal((await audits(f.ticket, "repair_visit_answer_recorded")).length, log);
  assert.deepEqual(await loadStaffAnswer(admin, f.ticket).then(a => [a?.canRecord, a?.recorded]), [false, null]);
});

test("AC4, AC8: staff and the tenant save at the same moment: the tenant's answer wins, reopened or not", async () => {
  for (const reopened of [true, false]) for (let i = 0; i < 4; i++) {
    const f = reopened ? await fixture() : await entered();
    if (reopened) { await save(f, "closed"); await save(f, "in_progress"); }
    else await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [f.ticket, lease.contact]);
    const reopenId = await latestReopen(f.ticket), requestId = randomUUID(), count = (await events(f.ticket)).length;
    const choose = () => chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId, reopenId: reopenId ?? "", slots: ["weekday_evening"] });
    const [staff, tenant] = await Promise.all([record(f.ticket, ["weekday_day"], { reopenId, contactId: lease.contact }), choose()]);
    assert.equal(tenant, "recorded"); assert.ok(staff === "recorded" || staff === "rejected_conflict", staff);
    assert.equal((await events(f.ticket)).length, count + (staff === "recorded" ? 2 : 1));
    assert.equal((await events(f.ticket)).at(-1)?.who, lease.user);
    assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_evening"]); assert.equal(await loadVendorRecorded(f.token), false);
    assert.equal(await choose(), "recorded", "the same request again"); assert.equal(await record(f.ticket), "rejected_conflict");
  }
  // Staff just before the tenant, who still has the question open: their answer stands, not the recorded one.
  const f = await fixture();
  await save(f, "closed"); await save(f, "in_progress");
  const input = { ticketId: f.ticket, reopenId: (await latestReopen(f.ticket))!, slots: ["weekend" as const] };
  assert.equal(await record(f.ticket, ["weekday_day"]), "recorded");
  assert.equal(await chooseVisitAgain(asTenant(), { ...input, requestId: randomUUID() }), "recorded");
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekend"]);
  assert.equal(await chooseVisitAgain(asTenant(), { ...input, requestId: randomUUID() }), "rejected_conflict", "one own answer");
});

test("AC8: a tenant who joins while the sheet is open, or while it is saved: the recorded answer is saved and theirs to change", async () => {
  const other = new Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  // The account can also exist before the invitation is accepted; accepting then only sets its password.
  const ways: Record<string, (f: { tenant: string }) => Promise<() => Promise<unknown>>> = {
    "a new account": async f => () => join(other, f.tenant),
    "an account that was waiting": async f => {
      const user = randomUUID();
      await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
      await db.query("UPDATE public.contacts SET user_id=$2 WHERE id=$1", [f.tenant, user]);
      return () => other.query("UPDATE auth.users SET encrypted_password='synthetic' WHERE id=$1", [user]);
    },
    "an invitation being accepted": async f => async () => { await lockPortalContact(other, f.tenant); await join(other, f.tenant); },
  };
  try {
    for (const [name, prepare] of Object.entries(ways)) for (const atOnce of [true, false]) {
      const f = await reopenedFor(), before = (await events(f.ticket)).length, start = await prepare(f);
      assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, true, name);
      await other.query("BEGIN");
      await start();
      if (!atOnce) await other.query("COMMIT");
      const pending = record(f.ticket, ["weekday_day"]);
      if (atOnce) { await Promise.race([pending, new Promise(done => setTimeout(done, 400))]); await other.query("COMMIT"); }
      assert.equal(await pending, "recorded", name);
      assert.equal((await events(f.ticket)).length, before + 1, name);
      const user = (await db.query("SELECT user_id::text u FROM public.contacts WHERE id=$1", [f.tenant])).rows[0].u as string, who = { user, session: await session(user) };
      assert.equal((await tenantRecordedAnswer(asTenant(who), lease.id, f.ticket))?.canChange, true, name);
      assert.equal(await change(f.ticket, ["weekend"], who), "recorded", name);
      assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekend"], name);
      assert.equal(await record(f.ticket), "rejected_conflict", name);
    }
  } finally { await other.end(); }
});

test("AC8, AC4: a tenant who joins later sees the recorded answer and changes it; after that staff can't replace it", async () => {
  const f = await reopenedFor();
  assert.equal(await record(f.ticket, ["weekday_day"]), "recorded");
  const user = await join(db, f.tenant), who = { user, session: await session(user) };
  assert.deepEqual(await tenantRecordedAnswer(asTenant(who), lease.id, f.ticket), { slots: ["weekday_day"], canChange: true, reopenId: await latestReopen(f.ticket) });
  assert.equal(await record(f.ticket, ["weekend"]), "recorded", "until the tenant answers, staff can correct it");
  assert.equal(await change(f.ticket, ["weekday_evening", "weekend"], who), "recorded");
  assert.equal(await record(f.ticket), "rejected_conflict", "the tenant has answered");
  const last = (await db.query("SELECT reason,actor_user_id::text who,reopen_id IS NOT NULL again FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT 1", [f.ticket])).rows[0];
  assert.deepEqual(last, { reason: "changed", who: user, again: true });
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_evening", "weekend"]);
  assert.equal(await tenantRecordedAnswer(asTenant(who), lease.id, f.ticket), null);
});

test("AC8, AC12: an accountant, a vendor and a tenant can't record it; on a repair that names nobody staff say whom they spoke with, joined or not", async () => {
  const f = await reopenedFor(), before = await events(f.ticket);
  const accountant: Session = { ...admin, userId: USERS.accountant, sessionId: await session(USERS.accountant), role: "accountant" };
  const vendorUser = (await db.query("SELECT user_id::text u FROM app.b026_vendor_accounts WHERE contact_id=$1", [f.contact])).rows[0].u as string, vendorSession = await session(vendorUser);
  for (const as of [accountant, asTenant()]) await assert.rejects(record(f.ticket, ["weekend"], { as }), forbidden);
  for (const [user, own] of [[vendorUser, vendorSession], [USERS.accountant, accountant.sessionId!], [lease.user, tenantSession]])
    await assert.rejects(svc(user, async c => c.query("SELECT app.b088_staff_record_answer($1,$1,'live',$2,false,$3,$4,NULL,$5,ARRAY['weekend']::text[])", [ORG_ID, own, f.ticket, randomUUID(), await latestReopen(f.ticket)])), sqlRefused);
  assert.deepEqual(await events(f.ticket), before);
  const unnamed = await entered();
  await save(unnamed, "closed"); await save(unnamed, "in_progress");
  const asks = (await loadStaffAnswer(admin, unnamed.ticket))!, filledIn = await reporter(unnamed.ticket); // by the database, on a shared lease
  assert.equal(asks.canRecord, true); assert.ok(asks.tenants.some(t => t.contactId === lease.contact) && asks.tenants.some(t => t.contactId === f.tenant));
  assert.equal(await record(unnamed.ticket), "rejected_invalid", "with more than one tenant somebody has to say who it was");
  assert.deepEqual([await reporter(unnamed.ticket), (await events(unnamed.ticket)).length], [filledIn, 0]);
  assert.equal(await record(unnamed.ticket, ["weekend"], { contactId: lease.contact }), "recorded", "a tenant who has joined");
  assert.deepEqual([await reporter(unnamed.ticket), (await loadStaffAnswer(admin, unnamed.ticket))?.recorded?.name], [lease.contact, lease.name]);
  // A tenant filled in by the system, not named by anybody, is not yet whose repair it is.
  const filled = await entered();
  await save(filled, "closed"); await save(filled, "in_progress");
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [filled.ticket, lease.contact]);
  assert.equal(await record(filled.ticket, ["weekend"], { contactId: f.tenant }), "recorded");
  assert.equal(await reporter(filled.ticket), f.tenant);
});

test("AC8: a sheet from before another reopen is refused, for staff and for the tenant's change; nothing is written", async () => {
  const f = await reopenedFor(), old = (await loadStaffAnswer(admin, f.ticket))!.reopenId!;
  assert.equal(old, await latestReopen(f.ticket));
  await save(f, "closed"); await save(f, "in_progress");
  const now = (await loadStaffAnswer(admin, f.ticket))!.reopenId!, before = await events(f.ticket), requestId = randomUUID();
  assert.notEqual(now, old);
  for (const reopenId of [old, null]) assert.equal(await record(f.ticket, ["weekday_day"], { reopenId }), "rejected_conflict");
  assert.deepEqual(await events(f.ticket), before);
  assert.equal(await record(f.ticket, ["weekday_day"], { reopenId: now, requestId }), "recorded");
  assert.equal(await record(f.ticket, ["weekday_day"], { reopenId: old, requestId }), "rejected_invalid", "the same request for another reopen");
  const user = await join(db, f.tenant), who = { user, session: await session(user) }, recorded = await events(f.ticket);
  assert.equal(await change(f.ticket, ["weekend"], who, randomUUID(), old), "rejected_conflict");
  assert.deepEqual(await events(f.ticket), recorded);
  const page = await tenantRecordedAnswer(asTenant(who), lease.id, f.ticket);
  assert.equal(await change(f.ticket, ["weekend"], who, randomUUID(), page!.reopenId!), "recorded");
  // A repair that was never reopened when the sheet was opened.
  const first = await entered();
  await save(first, "closed"); await save(first, "in_progress");
  assert.equal(await record(first.ticket, ["weekend"], { contactId: f.tenant, reopenId: null }), "rejected_conflict");
});

test("AC4, AC8: a request sent again after another reopen is refused, for staff and for the tenant's change", async () => {
  const f = await entered();
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [f.ticket, lease.contact]);
  const staff = { requestId: randomUUID(), contactId: lease.contact, reopenId: null }, own = randomUUID();
  assert.equal(await record(f.ticket, ["weekend"], staff), "recorded");
  assert.equal(await change(f.ticket, ["weekday_evening"], undefined, own, ""), "recorded");
  assert.deepEqual([await record(f.ticket, ["weekend"], staff), await change(f.ticket, ["weekday_evening"], undefined, own, "")], ["recorded", "recorded"], "no reopen in between");
  await save(f, "closed"); await save(f, "in_progress");
  const before = await events(f.ticket);
  assert.deepEqual([await record(f.ticket, ["weekend"], staff), await change(f.ticket, ["weekday_evening"], undefined, own, "")], ["rejected_conflict", "rejected_conflict"]);
  assert.deepEqual(await events(f.ticket), before);
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice");
});

test("AC8: recording and another reopen at the same moment: the answer waits, then is refused", async () => {
  const f = await reopenedFor(), other = new Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    for (const commit of [true, false]) {
      const reopenId = await latestReopen(f.ticket), count = (await events(f.ticket)).length;
      await other.query("BEGIN");
      for (const status of ["closed", "in_progress"]) await other.query("UPDATE public.maintenance_tickets SET status=$2 WHERE id=$1", [f.ticket, status]);
      const pending = record(f.ticket, ["weekend"], { reopenId });
      assert.equal(await Promise.race([pending, new Promise(done => setTimeout(() => done("waits"), 400))]), "waits");
      await other.query(commit ? "COMMIT" : "ROLLBACK");
      assert.equal(await pending, commit ? "rejected_conflict" : "recorded");
      assert.equal((await events(f.ticket)).length, count + (commit ? 0 : 1));
    }
  } finally { await other.end(); }
});

test("AC8: it needs only the visit choice, not the vendor's case page; and a lease that is current today", async () => {
  const f = await reopenedFor(), before = await events(f.ticket);
  const kept = (await db.query("SELECT to_jsonb(l) r FROM public.leases l WHERE id=$1", [lease.id])).rows[0].r;
  await db.query("ALTER TABLE public.leases DISABLE TRIGGER USER"); // the lease's own rules are not under test
  try {
    // Spec-Change: CoS 2026-12-22 (one answer): a recorded move-out that has passed; the end date alone says nothing.
    await db.query("UPDATE public.leases SET start_date=current_date-400,moved_out_on=current_date-3 WHERE id=$1", [lease.id]);
    assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, false);
    assert.equal(await record(f.ticket), "rejected_conflict"); assert.deepEqual(await events(f.ticket), before);
  } finally {
    await db.query(`UPDATE public.leases l SET start_date=r.start_date,moved_out_on=r.moved_out_on
      FROM jsonb_populate_record(NULL::public.leases,$2::jsonb) r WHERE l.id=$1`, [lease.id, JSON.stringify(kept)]);
    await db.query("ALTER TABLE public.leases ENABLE TRIGGER USER");
  }
  await orgFlags(ORG_ID, { vendor_job_v3: false });
  try {
    assert.ok(await loadStaffVisitAgain(admin, f.ticket));
    assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, true);
    assert.equal(await record(f.ticket), "recorded");
  } finally { await orgFlags(ORG_ID, { vendor_job_v3: true }); }
});

test("after a cancelled join there is no answer: staff record a new one, also after a reopen, and the old one never comes back", async () => {
  // The row that PLT-77 writes when an admin cancels a wrong join: 在家 without times, not tied to a reopen.
  const cancelJoin = async (ticket: string) => {
    await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
      VALUES($1,$2,$3,'home','{}','join_cancelled',$4,$5,$6)`, [ORG_ID, ticket, lease.id, USERS.admin, lease.contact, randomUUID()]);
  };
  const f = await fixture();
  assert.equal((await loadStaffAnswer(admin, f.ticket))?.canRecord, false, "answered in the app");
  await cancelJoin(f.ticket);
  assert.deepEqual(await loadStaffAnswer(admin, f.ticket).then(a => [a?.canRecord, a?.reopened, a?.recorded]), [true, false, null]);
  assert.equal(await record(f.ticket, ["weekday_evening"]), "recorded");
  assert.deepEqual((await loadVendorVisit(f.token))?.slots, ["weekday_evening"]);
  // Staff entered it and the wrong account answered: nobody is named any more.
  const unnamed = await entered();
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2 WHERE id=$1", [unnamed.ticket, lease.contact]);
  await cancelJoin(unnamed.ticket);
  assert.ok((await loadStaffAnswer(admin, unnamed.ticket))!.tenants.length > 1);

  // After a reopen: the answer and the time that was offered for it end; the question comes back.
  const again = await reopenedFor();
  assert.equal(await record(again.ticket, ["weekend"]), "recorded");
  assert.equal((await propose(again)).status, "recorded");
  await cancelJoin(again.ticket);
  assert.equal((await loadVendorVisit(again.token))?.blocker, "no_choice");
  assert.equal((await loadStaffVisit(admin, again.ticket))?.state, "none");
  assert.deepEqual(await loadStaffAnswer(admin, again.ticket).then(a => [a?.canRecord, a?.reopened, a?.recorded]), [true, true, null]);
  assert.equal(await record(again.ticket, ["weekday_day"]), "recorded");
  assert.deepEqual([(await loadVendorVisit(again.token))?.slots, (await loadStaffVisit(admin, again.ticket))?.state], [["weekday_day"], "none"], "the earlier time stays ended");

  // The tenant's own answer for a reopen too: the right person can answer the same reopen.
  const own = await fixture();
  await save(own, "closed"); await save(own, "in_progress");
  const choose = async () => chooseVisitAgain(asTenant(), { ticketId: own.ticket, requestId: randomUUID(), reopenId: (await latestReopen(own.ticket))!, slots: ["weekend"] });
  assert.equal(await choose(), "recorded"); assert.equal(await choose(), "rejected_conflict", "one answer stands");
  await cancelJoin(own.ticket);
  assert.equal((await loadVendorVisit(own.token))?.blocker, "no_choice");
  const both = await Promise.all([choose(), choose()]);
  assert.deepEqual(both.sort(), ["recorded", "rejected_conflict"], "two at once leave one");
});

// ---------- The tenancy: who still lives there (the rule of 20261231235620, for staff) ----------

const day = (n: number) => `(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date${n < 0 ? n : `+${n}`}`;
const setLease = (set: string, id = lease.id) => db.query(`UPDATE public.leases SET ${set} WHERE id=$1`, [id]);
const LEFT = `start_date=${day(-400)},moved_out_on=${day(-1)}`;
const OVER = `start_date=${day(-400)},end_date=${day(-30)},renewal_status='renewed'`;
/** The seeded lease with other dates, and its renewals; afterwards it is as it was, for the other tests. */
async function withLease(run: (renew: (previous: string, contacts: string[], from: number, to: number) => Promise<string>, restore: () => Promise<unknown>) => Promise<void>) {
  const kept = JSON.stringify((await db.query("SELECT to_jsonb(l) r FROM public.leases l WHERE id=$1", [lease.id])).rows[0].r), renewals: string[] = [];
  const restore = () => db.query(`UPDATE public.leases l SET status=r.status,start_date=r.start_date,end_date=r.end_date,terminated_on=r.terminated_on,moved_out_on=r.moved_out_on,
    renewal_status=r.renewal_status FROM jsonb_populate_record(NULL::public.leases,$2::jsonb) r WHERE l.id=$1`, [lease.id, kept]);
  await db.query("ALTER TABLE public.leases DISABLE TRIGGER USER"); // the lease's own rules are not under test
  try {
    await run(async (previous, contacts, from, to) => {
      const id = randomUUID();
      renewals.push(id);
      const cols = (await db.query(`SELECT string_agg(quote_ident(column_name),',') c FROM information_schema.columns WHERE table_schema='public' AND table_name='leases'
        AND is_generated='NEVER' AND column_name NOT IN ('id','start_date','end_date','previous_lease_id','idempotency_key','renewal_status')`)).rows[0].c;
      await db.query("BEGIN"); // the main tenant is checked at the end
      try {
        await db.query(`INSERT INTO public.leases(id,start_date,end_date,previous_lease_id,renewal_status,${cols}) SELECT $2,${day(from)},${day(to)},id,'none',${cols}
          FROM public.leases WHERE id=$1`, [previous, id]);
        for (const [i, contact] of contacts.entries())
          await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, id, contact, i ? "co_tenant" : "primary"]);
        await db.query("COMMIT");
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      return id;
    }, restore);
  } finally {
    for (const id of renewals.reverse()) {
      await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1", [id]);
      await db.query("DELETE FROM public.leases WHERE id=$1", [id]);
    }
    await restore();
    await db.query("ALTER TABLE public.leases ENABLE TRIGGER USER");
  }
}
/** A person with an account, on no lease yet. */
async function newcomer() {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  return (await db.query(`INSERT INTO public.contacts(org_id,is_tenant,display_name,locale,email,user_id) VALUES($1,true,'Synthetic new roommate','zh-TW',$2,$3) RETURNING id::text`,
    [ORG_ID, `${user}@example.invalid`, user])).rows[0].id as string;
}
const canAsk = async (ticket: string) => { const a = await loadStaffAnswer(admin, ticket); return [a?.canRecord, a?.tenants.map(t => t.contactId)]; };

for (const renewals of [1, 2]) test(`AC5, AC8: a renewed lease (${renewals}): staff record for a tenant of both leases, never for a new roommate or somebody who left`, async () => {
  const f = await reopenedFor(), never = await entered(), roommate = await newcomer();
  await withLease(async renew => {
    await setLease(OVER);
    // Spec-Change: CoS 2026-12-22 (one answer): until a follow-up lease runs without them, the tenants still live there.
    assert.deepEqual(await canAsk(f.ticket), [true, [f.tenant]], "past its end date, not renewed");
    let previous = lease.id;
    if (renewals === 2) {
      previous = await renew(previous, [lease.contact, f.tenant], -29, -2);
      assert.deepEqual(await canAsk(f.ticket), [true, [f.tenant]], "the renewal is past its end date too");
    }
    const running = await renew(previous, [lease.contact, f.tenant, roommate], -1, 300);

    assert.deepEqual(await canAsk(f.ticket), [true, [f.tenant]]);
    const [can, people] = await canAsk(never.ticket) as [boolean, string[]];
    assert.deepEqual([can, [...people].sort()], [true, [lease.contact, f.tenant].sort()], "nobody who left, and no new roommate");
    const form = await leaseTenants(admin);
    assert.deepEqual(form[lease.id].map(t => t.contactId).sort(), [lease.contact, f.tenant].sort(), "the form for the earlier lease");
    assert.deepEqual(form[running].map(t => t.contactId).sort(), [lease.contact, f.tenant, roommate].sort(), "and for the renewal");
    for (const ticket of [f.ticket, never.ticket]) assert.equal(await record(ticket, ["weekend"], { contactId: roommate }), "rejected_invalid");

    for (const g of [f, never]) {
      assert.equal(await record(g.ticket, ["weekday_day", "weekend"], { contactId: f.tenant }), "recorded");
      assert.equal((await loadVendorVisit(g.token))?.blocker, null);
      assert.equal((await propose(g)).status, "recorded");
    }
  });
});

test("AC1, AC2: staff can't record for a tenant whose lease is over, also on a repair that was never reopened", async () => {
  const f = await entered(), answered = await entered();
  assert.equal(await record(answered.ticket, ["weekday_day"], { contactId: lease.contact }), "recorded");
  await withLease(async (_renew, restore) => {
    // Spec-Change: CoS 2026-12-22 (one answer): a recorded move-out; the end date alone says nothing.
    for (const set of [`status='ended',start_date=${day(-400)},end_date=${day(-30)},moved_out_on=${day(-30)}`, LEFT]) {
      await setLease(set);
      assert.deepEqual(await canAsk(f.ticket), [false, []], set);
      for (const contactId of [lease.contact, null]) assert.equal(await record(f.ticket, ["weekday_day"], { contactId }), "rejected_conflict", set);
      assert.deepEqual([await events(f.ticket), await audits(f.ticket, "repair_visit_answer_recorded")], [[], []], "nothing is written");
      assert.equal((await propose(f)).status, "rejected_state", set);
      assert.equal((await leaseTenants(admin))[lease.id], undefined, "the form has nobody to ask");
      // An answer recorded while they lived there gives no new time either, and staff can't renew it.
      assert.equal((await loadVendorVisit(answered.token))?.blocker, "no_choice", set);
      assert.deepEqual([(await propose(answered)).status, (await staffPhone(answered)).status], ["rejected_state", "rejected_state"], set);
      assert.equal(await record(answered.ticket, ["weekend"], { contactId: lease.contact }), "rejected_conflict", set);
      await restore();
    }
    await setLease(LEFT);
    assert.equal(await tenantRecordedAnswer(asTenant(), lease.id, answered.ticket), null, "it is no answer any more");
    await assert.rejects(change(answered.ticket, ["weekend"]), notFound);
    const before = await repairs();
    await assert.rejects(create({ contactId: lease.contact }));
    assert.equal(await repairs(), before, "a new repair with an answer leaves nothing half done");
  });
  assert.equal(await record(f.ticket, ["weekday_day"], { contactId: lease.contact }), "recorded", "the lease runs again");
  assert.equal((await loadVendorVisit(answered.token))?.blocker, null);
});

test("AC11, AC12: nobody has joined and the repair was never reopened: staff record whom they spoke with, and the visit can be agreed", async () => {
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_tenant,display_name,locale,phone_e164) VALUES($1,true,'Synthetic phone tenant','zh-TW','+886900000096') RETURNING id::text`, [ORG_ID])).rows[0].id as string;
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, contact]);
  const ticket = await create({ slots: null, contactId: contact }), f = { ...await fixture({ choice: null }) };
  await db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$2,reported_by_user=$3 WHERE id=$1", [f.ticket, contact, USERS.admin]);
  for (const id of [ticket, f.ticket]) {
    const open = (await loadStaffAnswer(admin, id))!;
    assert.deepEqual([open.waits, open.reopened, open.canRecord], [true, false, true]);
    assert.equal(open.joined.includes(contact), false);
  }
  assert.equal((await loadStaffAnswer(admin, f.ticket))!.joined.includes(lease.contact), true);
  assert.equal(await record(f.ticket, ["weekday_evening"], { contactId: contact }), "recorded");
  const recorded = (await loadStaffAnswer(admin, f.ticket))!.recorded;
  assert.deepEqual([recorded?.name, recorded?.slots], ["Synthetic phone tenant", ["weekday_evening"]]); assert.ok(recorded?.by);
  assert.equal(await loadVendorRecorded(f.token), true);
  assert.equal((await propose(f)).status, "recorded");
  assert.equal((await staffPhone(f)).status, "recorded");
  assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "agreed");
});

test("AC7: staff have no way to record 授權進入", async () => {
  const f = await entered();
  await assert.rejects(svc(USERS.admin, async c => c.query("SELECT app.b088_record_visit($1,$1,'live',$2,false,$3,$4,'reported','authorised_entry','{}')", [ORG_ID, admin.sessionId, f.ticket, randomUUID()])), sqlRefused, "the tenant's own way");
  for (const reason of ["staff_recorded", "answered", "changed"])
    await assert.rejects(db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
      VALUES($1,$2,$3,'authorised_entry','{}',$4,$5,$6,$7)`, [ORG_ID, f.ticket, lease.id, reason, USERS.admin, lease.contact, randomUUID()]), /b088_visit_events_recorded_home/, reason);
  assert.deepEqual(await events(f.ticket), []);
});

test("AC12: the repair's tenant moved out: staff record whom they spoke with, and that person doesn't get to see the repair", async () => {
  const other = await second(), f = await fixture(), again = await fixture();
  await save(again, "closed"); await save(again, "in_progress");
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [other.contact], -29, 300);
    for (const g of [f, again]) {
      assert.deepEqual(await canAsk(g.ticket), [true, [other.contact]]);
      assert.equal(await record(g.ticket, ["weekend"], { contactId: lease.contact }), "rejected_invalid", "nobody records for somebody who left");
      assert.equal(await record(g.ticket, ["weekend"], { contactId: other.contact }), "recorded");
      assert.equal(await reporter(g.ticket), lease.contact, "the repair stays the first tenant's");
      assert.equal((await loadStaffAnswer(admin, g.ticket))?.recorded?.name, "Synthetic second tenant");
      assert.deepEqual([(await loadVendorVisit(g.token))?.blocker, (await loadVendorVisit(g.token))?.slots], [null, ["weekend"]]);
      assert.equal((await propose(g)).status, "recorded"); assert.equal((await loadStaffVisit(admin, g.ticket))?.state, "question");

      // By address, and through every reader and writer of the visit.
      const view = await tenantRepairView(asTenant(other), lease.id, g.ticket);
      assert.ok(view.state !== "progress" && !JSON.stringify(view).includes(g.ticket));
      assert.equal(await owns(other.user, g.ticket), false);
      assert.equal((await svc(other.user, async c => { await asApiRole(c, "authenticated"); return (await c.query("SELECT id FROM public.maintenance_tickets WHERE id=$1", [g.ticket])).rowCount; })), 0);
      assert.deepEqual(await tenantVisits(asTenant(other), lease.id, [g.ticket]), []);
      assert.equal(await tenantVisitReopen(asTenant(other), lease.id, g.ticket), null);
      await assert.rejects(tenantRecordedAnswer(asTenant(other), lease.id, g.ticket), sqlRefused);
      await assert.rejects(change(g.ticket, ["weekend"], other), notFound);
      assert.equal((await staffPhone(g)).status, "recorded");
      assert.equal((await loadStaffVisit(admin, g.ticket))?.state, "agreed");
    }
  });
});

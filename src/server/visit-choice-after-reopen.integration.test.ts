import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { createTicket } from "./domain";
import { visitWhen, type SlotKind } from "./b088-visit-rules";
import { leaseTenants, loadStaffAnswer, recordStaffAnswer } from "./staff-visit-answer";
import { loadStaffVisit, loadStaffVisitAgain, loadVendorVisit, proposeVendorVisit, recordStaffAgreement, recordStaffPhone, recordVendorPhone, vendorVisitWaits } from "./b095-vendor-visit";
import { svc } from "./db";
import { chooseVisitAgain, respondTime, tenantVisitAsk, tenantVisits, withdrawEntry } from "./b088-visit";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { tenantSharedRepairs } from "./mgt204-shared-repairs";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { addTicketComment, saveRepairRecord } from "./repairs";
import { resetAndSeed } from "./seed";
import { decideVendorCase } from "./b105-vendor-case";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { asApiRole } from "./esign/line-source-guard.test";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// The tenant chooses the visit again after a reopen: VEN-29-AC6, TEN-56-AC12, MGT-205-AC8.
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
const latestReopen = async (f: Fixture) => (await db.query("SELECT (app.b088_reopened($1,$2)).id::text id", [ORG_ID, f.ticket])).rows[0].id as string | null;
const vendorPhone = async (f: Fixture, start = T1, reopenId?: string | null) => recordVendorPhone(f.token, { requestId: randomUUID(), start,
  reopenId: (reopenId === undefined ? await latestReopen(f) : reopenId) ?? undefined });
const staffPhone = async (f: Fixture, start = T1, reopenId?: string | null) => recordStaffPhone(admin, { ticketId: f.ticket, requestId: randomUUID(), start,
  reopenId: (reopenId === undefined ? await latestReopen(f) : reopenId) ?? undefined });
const respondSql = "SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r";
const respond = async (f: Fixture, appointment: string, response: "accepted" | "change_requested") => (await svc(lease.user, async client =>
  (await client.query(respondSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), appointment, response, response === "accepted" ? [] : ["weekday_evening"]])).rows[0].r)).status as string;
const tenantVisit = async (f: Fixture) => (await svc(lease.user, async client => (await client.query(
  "SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[]) r", [ORG_ID, tenantSession, lease.id, [f.ticket]])).rows[0].r))[0];
const recorded = (r: unknown) => { assert.equal((r as { status: string }).status, "recorded", JSON.stringify(r)); return (r as { appointmentId: string }).appointmentId; };
const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const sqlRefused = (e: unknown) => ((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "42501";
/** What the vendor, the company and the seeded tenant each read, in that order; null for that tenant when the repair is somebody else's. */
async function sides(f: Fixture) {
  const vendor = await loadVendorVisit(f.token), staff = await loadStaffVisit(admin, f.ticket), tenant = await tenantVisit(f);
  const at = (v: string | null | undefined) => (v ? new Date(v).toISOString() : null);
  return { states: [vendor?.state ?? null, staff!.state, tenant?.state ?? null], starts: [at(vendor?.start), at(staff!.start), at(tenant?.start)],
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
/** Staff save the repair page's record form with this status. */
const save = (f: Fixture, status: string) => saveRepairRecord(admin, f.ticket, { status, note: "", internal: false, estimated: "", finalCost: "",
  costBearer: "undecided", scheduledOn: "", completedOn: "", postExpense: false });
const statusOf = async (f: Fixture) => (await db.query("SELECT status::text s FROM public.maintenance_tickets WHERE id=$1", [f.ticket])).rows[0].s as string;
/** The approved 重開 of the vendor's completed repair. */
async function reopen(f: Fixture) {
  assert.equal((await svc(USERS.admin, async c => (await c.query("SELECT app.b097_staff_reopen($1,$1,'live',$2,false,$3,$4,'Synthetic reason') r",
    [ORG_ID, admin.sessionId, f.ticket, randomUUID()])).rows[0].r)).status, "reopened");
}
const REOPENS: [string, (f: Fixture) => Promise<void>][] = [
  ["重開", async f => { await close(f); await reopen(f); }],
  ["status field, from closed", async f => { await save(f, "closed"); await save(f, "in_progress"); }],
  ["status field, from resolved", async f => { await save(f, "resolved"); await save(f, "assigned"); }],
  ["status field, after the vendor's completion", async f => { await close(f); await save(f, "in_progress"); }],
  ["status field, from cancelled", async f => { await save(f, "cancelled"); await save(f, "open"); }],
];
type Who = { user: string; session: string };
const recordSql = "SELECT app.b088_record_visit($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r";
/** The database function itself, as the tenant's request reaches it. */
const answer = async (f: Fixture, over: { who?: Who; reason?: string; choice?: string; slots?: string[]; request?: string } = {}) => {
  const who = over.who ?? { user: lease.user, session: tenantSession };
  return (await svc(who.user, async c => (await c.query(recordSql, [ORG_ID, who.session, f.ticket, over.request ?? randomUUID(),
    over.reason ?? "answered", over.choice ?? "home", over.slots ?? ["weekday_evening"]])).rows[0].r)) as { status: string; replayed?: boolean };
};
const asTenant = (who: Who = { user: lease.user, session: tenantSession }): Session => ({ ...admin, kind: "tenant", role: null, userId: who.user,
  sessionId: who.session, leaseId: lease.id });
const events = async (f: Fixture) => (await db.query("SELECT * FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at,id", [f.ticket])).rows;
const written = async (f: Fixture) => (await db.query(`SELECT (SELECT count(*) FROM app.b013_repair_appointments WHERE ticket_id=$1)
  +(SELECT count(*) FROM app.b095_time_agreements WHERE ticket_id=$1)+(SELECT count(*) FROM app.b095_requests WHERE ticket_id=$1) n`, [f.ticket])).rows[0].n as string;
let coTenant: (Who & { contact: string }) | undefined;
/** Signed up, a tenant of the company, on no lease yet. */
async function person(name: string): Promise<Who & { contact: string }> {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.invalid`]);
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_tenant,display_name,locale,email,user_id)
    VALUES($1,true,$4,'zh-TW',$2,$3) RETURNING id::text`, [ORG_ID, `${user}@example.invalid`, user, name])).rows[0].id as string;
  return { user, contact, session: await session(user) };
}
/** A second signed-up tenant on the same lease. */
async function second() {
  if (coTenant) return coTenant;
  coTenant = await person("Synthetic second tenant");
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, coTenant.contact]);
  return coTenant;
}
/** Entered by staff for this tenant. Always named: a repair on a shared lease that names nobody is the main tenant's (MGT-204-AC9b). */
const enteredByStaff = (f: Fixture, contact = lease.contact) =>
  db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=$3,reported_by_user=$2 WHERE id=$1", [f.ticket, USERS.admin, contact]);
async function nothingBeforeTheAnswer(f: Fixture, label: string) {
  const before = await written(f);
  for (const call of [() => propose(f, T2), () => vendorPhone(f, T2), () => staffPhone(f, T2)])
    assert.deepEqual(await call(), { status: "rejected_state" }, label);
  assert.equal(await written(f), before, `${label}: nothing written`);
}

test("staff can take an ended repair back with the status field", async () => {
  for (const [from, to] of [["closed", "in_progress"], ["resolved", "assigned"], ["cancelled", "open"]]) {
    const f = await fixture();
    await save(f, from);
    assert.equal(await statusOf(f), from);
    await save(f, to);
    assert.equal(await statusOf(f), to);
  }
});

test("after any reopen the earlier answer and time are void until the tenant answers again", async () => {
  for (const [label, run] of REOPENS) {
    const f = await fixture(), old = recorded(await propose(f));
    assert.equal(await respond(f, old, "accepted"), "recorded");
    await all(f, "agreed", T1, label);
    const history = await events(f);
    await run(f);
    const s = await all(f, "none", null, label);
    assert.deepEqual(s.blockers, ["no_choice", "no_choice"], label);
    assert.deepEqual([s.vendor?.choice, s.staff.choice, s.tenant.choice], [null, null, null], label);
    assert.deepEqual([s.vendor?.slots, s.staff.slots, s.staff.currentSlots, s.tenant.slots, s.tenant.current_slots], [[], null, [], null, []], label);
    await nothingBeforeTheAnswer(f, label);
    assert.equal(await respond(f, old, "change_requested"), "rejected_conflict", label);
    assert.equal(await respond(f, old, "accepted"), "rejected_conflict", label);
    assert.deepEqual(await events(f), history, `${label}: the earlier answer stays as history`);

    assert.deepEqual(await answer(f), { status: "recorded", replayed: false }, label);
    const fresh = await all(f, "none", null, label);
    assert.deepEqual(fresh.blockers, [null, null], label);
    assert.deepEqual([fresh.vendor?.choice, fresh.vendor?.slots, fresh.staff.currentSlots, fresh.tenant.current_slots],
      ["home", ["weekday_evening"], ["weekday_evening"], ["weekday_evening"]], label);
    const next = recorded(await propose(f, T2));
    await all(f, "question", T2, label);
    assert.equal(await respond(f, next, "accepted"), "recorded", label);
    await all(f, "agreed", T2, label);
  }
});

test("a repair that didn't end keeps its answer and time through other status changes", async () => {
  const f = await fixture(), id = recorded(await propose(f));
  assert.equal(await respond(f, id, "accepted"), "recorded");
  for (const status of ["triaged", "in_progress", "on_hold", "assigned", "open"]) {
    await save(f, status);
    await all(f, "agreed", T1, status);
  }
  await save(f, "resolved");
  await save(f, "closed");
  assert.equal((await tenantVisit(f)).choice, "home", "ended, not reopened");
  assert.equal((await answer(f)).status, "rejected_conflict", "no second answer without a reopen");
});

// Spec-Change: review of #676 (CoS 2026-12-22): a time the tenant accepted without an answer counts too.
test("a cancelled repair that is opened again asks again only when it had an answer or an offered time", async () => {
  const reopens = async (f: Fixture) => (await db.query("SELECT count(*)::int n FROM app.b088_visit_reopens WHERE ticket_id=$1", [f.ticket])).rows[0].n as number;
  const answered = await fixture();
  await save(answered, "cancelled"); await save(answered, "open");
  assert.equal(await reopens(answered), 1);
  assert.deepEqual((await all(answered, "none", null)).blockers, ["no_choice", "no_choice"]);
  assert.deepEqual(await loadStaffVisitAgain(admin, answered.ticket).then(r => r?.leaseId), lease.id);

  const none = await fixture({ choice: null });
  const before = await sides(none);
  await save(none, "cancelled"); await save(none, "open");
  assert.equal(await reopens(none), 0, "nothing is noted");
  assert.deepEqual(await sides(none), before, "the vendor, the company and the tenant read the same as before");
  assert.equal(await loadStaffVisitAgain(admin, none.ticket), null);
  // Spec-Change: CoS 2026-12-22 (one answer): a repair without any answer asks its tenant, reopened or not.
  assert.equal((await answer(none)).status, "recorded");
  // No answer, but a time that the tenant accepted: opened again, that time no longer stands either.
  const accepted = await fixture({ choice: null });
  const offered = (await db.query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,actor_id)
    VALUES($1,$2,NULL,$3,'vendor_proposed',$4,$5) RETURNING id`, [ORG_ID, accepted.ticket, accepted.job, T1, USERS.admin])).rows[0].id as string;
  assert.equal(await respond(accepted, offered, "accepted"), "recorded");
  await all(accepted, "agreed", T1);
  await save(accepted, "cancelled"); await save(accepted, "open");
  assert.equal(await reopens(accepted), 1);
  assert.deepEqual((await all(accepted, "none", null)).blockers, ["no_choice", "no_choice"]);
  assert.equal((await answer(accepted)).status, "recorded");
  await all(accepted, "none", null, "the new answer does not bring the old time back");
  recorded(await propose(accepted, T2));
  await all(accepted, "question", T2);
  // A reopen that still waits for its answer keeps waiting when the repair is cancelled and opened again.
  const waiting = await fixture();
  await save(waiting, "closed"); await save(waiting, "in_progress");
  await save(waiting, "cancelled"); await save(waiting, "open");
  assert.equal(await reopens(waiting), 1);
  assert.equal((await answer(waiting)).status, "recorded");
});

test("授權進入 from before a reopen no longer lets anybody in, and can't be given again here", async () => {
  const f = await fixture({ choice: "authorised_entry" });
  assert.equal((await sides(f)).tenant.choice, "authorised_entry");
  await save(f, "closed");
  await save(f, "in_progress");
  const s = await all(f, "none", null);
  assert.deepEqual([s.staff.choice, s.tenant.choice, s.blockers], [null, null, ["no_choice", "no_choice"]]);
  assert.equal((await answer(f, { reason: "authorisation_withdrawn" })).status, "rejected_conflict", "nothing left to withdraw");
  assert.equal((await answer(f, { choice: "authorised_entry", slots: [] })).status, "rejected_invalid");
  assert.equal((await answer(f, { reason: "reported" })).status, "rejected_conflict");
  assert.equal((await answer(f, { slots: [] })).status, "rejected_invalid");
  assert.equal((await events(f)).length, 1);
  assert.equal((await answer(f)).status, "recorded");
  assert.deepEqual((await sides(f)).blockers, [null, null]);
});

test("one answer for each reopen; a repeated request is the same answer; two at once leave one", async () => {
  const f = await fixture(), request = randomUUID();
  await close(f); await reopen(f);
  assert.deepEqual(await answer(f, { request }), { status: "recorded", replayed: false });
  assert.deepEqual(await answer(f, { request }), { status: "recorded", replayed: true });
  assert.equal((await answer(f, { request, slots: ["weekend"] })).status, "rejected_invalid");
  assert.equal((await answer(f)).status, "rejected_conflict");
  assert.equal((await events(f)).length, 2);

  await save(f, "resolved");
  assert.equal((await answer(f)).status, "rejected_conflict", "the repair has ended");
  await save(f, "in_progress");
  assert.deepEqual((await sides(f)).blockers, ["no_choice", "no_choice"], "a second reopen asks again");
  await enteredByStaff(f);
  // Spec-Change: CoS 2026-12-22: the repair names its tenant, so these are one person's two devices, not two tenants (MGT-204-AC9b).
  const both = await Promise.all([answer(f), answer(f, { who: { user: lease.user, session: await session(lease.user) } })]);
  assert.deepEqual(both.map(r => r.status).sort(), ["recorded", "rejected_conflict"]);
  assert.equal((await events(f)).length, 3);
  assert.deepEqual((await sides(f)).blockers, [null, null]);
});

test("only a tenant who can open the full repair can answer, also straight at the database function", async () => {
  const other = await second(), f = await fixture();
  await close(f); await reopen(f);
  const before = await events(f);
  await assert.rejects(answer(f, { who: other }), sqlRefused, "the repair is the first tenant's");
  const input = { ticketId: f.ticket, requestId: randomUUID(), reopenId: (await latestReopen(f))!, slots: ["weekend" as const] };
  await assert.rejects(chooseVisitAgain(asTenant(other), input), (e: unknown) => e instanceof FlowError && e.key === "errors.notFound");
  await assert.rejects(answer(f, { who: { user: USERS.admin, session: admin.sessionId } }), sqlRefused, "staff");
  await assert.rejects(answer(f, { who: { user: lease.user, session: other.session } }), sqlRefused, "another person's session");
  await assert.rejects(answer(f, { who: { user: lease.user, session: await session(lease.user, "revoked") } }), sqlRefused, "a revoked session");
  const outsider = USERS.tenant2 === lease.user ? USERS.tenant : USERS.tenant2;
  await assert.rejects(answer(f, { who: { user: outsider, session: await session(outsider) } }), sqlRefused, "a tenant of another lease");
  for (const role of ["anon", "authenticated"] as const) {
    await assert.rejects(svc(lease.user, async c => {
      await asApiRole(c, role);
      await c.query(recordSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), "answered", "home", ["weekend"]]);
    }), sqlRefused, role);
  }
  assert.deepEqual(await events(f), before, "nothing written");
  assert.equal(await chooseVisitAgain(asTenant(), input), "recorded");
  // The same refusal must not depend on whether an answer is still missing.
  await assert.rejects(answer(f, { who: other, request: input.requestId }), sqlRefused);
});

test("a form from before another reopen is refused and writes nothing: the tenant's answer and both phone records", async () => {
  const f = await fixture();
  await close(f); await reopen(f);
  const view = await tenantRepairView(asTenant(), lease.id, f.ticket);
  const old = view.state === "progress" ? view.repair.visit!.chooseAgain! : "";
  assert.equal(old, await latestReopen(f));
  await save(f, "closed"); await save(f, "in_progress");
  const now = (await latestReopen(f))!;
  assert.notEqual(now, old);
  const history = await events(f), slots = ["weekend" as const];
  assert.equal(await chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), reopenId: old, slots }), "rejected_conflict");
  assert.deepEqual(await events(f), history); assert.deepEqual((await sides(f)).blockers, ["no_choice", "no_choice"], "it still waits");
  const input = { ticketId: f.ticket, requestId: randomUUID(), reopenId: now, slots };
  assert.equal(await chooseVisitAgain(asTenant(), input), "recorded");
  assert.equal(await chooseVisitAgain(asTenant(), input), "recorded", "the same request again");
  assert.equal(await chooseVisitAgain(asTenant(), { ...input, reopenId: old }), "rejected_conflict");
  assert.equal((await events(f)).length, history.length + 1);

  const before = await written(f);
  for (const reopenId of [old, null]) for (const call of [vendorPhone, staffPhone]) assert.deepEqual(await call(f, T1, reopenId), { status: "rejected_conflict" });
  assert.equal(await written(f), before, "nothing written");
  assert.deepEqual([(await loadVendorVisit(f.token))?.reopenId, (await loadStaffVisit(admin, f.ticket))?.reopenId], [now, now]);
  recorded(await staffPhone(f, T1, now));
  await all(f, "agreed", T1);
  const never = await fixture();
  assert.equal((await loadVendorVisit(never.token))?.reopenId, undefined);
  recorded(await vendorPhone(never, T1, null));
});

test("an answer and another reopen at the same moment: the answer waits, then is refused", async () => {
  const f = await fixture();
  await close(f); await reopen(f);
  const other = new Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    for (const commit of [true, false]) {
      const reopenId = (await latestReopen(f))!, count = (await events(f)).length;
      await other.query("BEGIN");
      await other.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [f.ticket]);
      await other.query("UPDATE public.maintenance_tickets SET status='in_progress' WHERE id=$1", [f.ticket]);
      const pending = chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), reopenId, slots: ["weekend"] });
      assert.equal(await Promise.race([pending, new Promise(done => setTimeout(() => done("waits"), 400))]), "waits");
      await other.query(commit ? "COMMIT" : "ROLLBACK");
      assert.equal(await pending, commit ? "rejected_conflict" : "recorded");
      assert.equal((await events(f)).length, count + (commit ? 0 : 1));
    }
  } finally { await other.end(); }
  // The other way round: an answer that came first ends with the reopen, like any earlier answer.
  assert.deepEqual((await sides(f)).blockers, [null, null]);
  await save(f, "closed"); await save(f, "assigned");
  assert.deepEqual((await sides(f)).blockers, ["no_choice", "no_choice"]);
});

test("with the visit choice on and the vendor's case page off, a reopened repair still asks the tenant", async () => {
  const f = await fixture();
  await orgFlags(ORG_ID, { vendor_job_v3: false });
  try {
    await save(f, "closed"); await save(f, "in_progress");
    const asking = await tenantRepairView(asTenant(), lease.id, f.ticket);
    assert.ok(asking.state === "progress" && asking.repair.visit?.choice === null && asking.repair.visit.chooseAgain);
    assert.equal((await loadStaffVisitAgain(admin, f.ticket))?.leaseId, lease.id, "staff read who has to answer");
    assert.equal((await answer(f)).status, "recorded");
    const answered = await tenantRepairView(asTenant(), lease.id, f.ticket);
    assert.ok(answered.state === "progress" && answered.repair.visit?.choice === "home" && !answered.repair.visit.chooseAgain);
    assert.equal(await loadStaffVisitAgain(admin, f.ticket), null);
    await orgFlags(ORG_ID, { tenant_visit: false });
    assert.equal(await tenantVisitReopen(asTenant(), lease.id, f.ticket), null);
  } finally { await orgFlags(ORG_ID, { vendor_job_v3: true, tenant_visit: true }); }
});

/** The row that cancelling a tenant's join writes (PLT-77, app.plt77_end_visit). */
const cancelJoin = (f: Fixture) => db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
  VALUES($1,$2,$3,'home','{}','join_cancelled',$4,$5,$6)`, [ORG_ID, f.ticket, lease.id, USERS.admin, lease.contact, randomUUID()]);
test("a cancelled join ends the answer for a reopen and its coming time; the same reopen is answered again", async () => {
  const f = await fixture();
  await close(f); await reopen(f);
  assert.equal((await answer(f)).status, "recorded");
  const offered = recorded(await propose(f));
  assert.equal(await respond(f, offered, "change_requested"), "recorded");
  await cancelJoin(f);
  assert.deepEqual((await all(f, "none", null)).blockers, ["no_choice", "no_choice"]);
  assert.deepEqual((await db.query("SELECT app.b088_current_slots($1,$2) s", [ORG_ID, f.ticket])).rows[0].s, [], "the times asked for go too");
  await nothingBeforeTheAnswer(f, "cancelled join");
  // A time that reaches the table while no answer stands never counts.
  await db.query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,actor_id)
    VALUES($1,$2,NULL,$3,'vendor_proposed',$4,$5)`, [ORG_ID, f.ticket, f.job, T1, USERS.admin]);
  await all(f, "none", null);
  const both = await Promise.all([answer(f, { slots: ["weekend"] }), answer(f, { slots: ["weekend"] })]);
  assert.deepEqual(both.map(r => r.status).sort(), ["recorded", "rejected_conflict"]);
  await all(f, "none", null, "the earlier times stay ended");
  recorded(await propose(f, T2));
  await all(f, "question", T2);

  // A visit that is over stays the visit it was, as on a repair that was never reopened.
  const over = await fixture();
  await close(over); await reopen(over);
  assert.equal((await answer(over)).status, "recorded");
  const past = (await db.query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,proposed_end,actor_id)
    VALUES($1,$2,NULL,$3,'vendor_proposed',now()-interval '2 hours',now()-interval '1 hour',$4) RETURNING id`, [ORG_ID, over.ticket, over.job, USERS.admin])).rows[0].id as string;
  assert.equal(await respond(over, past, "accepted"), "recorded");
  await cancelJoin(over);
  assert.equal((await sides(over)).blockers[0], "no_choice");
  assert.equal((await db.query("SELECT state FROM app.b088_time_state($1,$2)", [ORG_ID, over.ticket])).rows[0].state, "agreed");
});

const day = (n: number) => `(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date${n < 0 ? n : `+${n}`}`;
const setLease = (set: string, id = lease.id) => db.query(`UPDATE public.leases SET ${set} WHERE id=$1`, [id]);
const OVER = `start_date=${day(-400)},end_date=${day(-30)},renewal_status='renewed'`;
const MOVED = `status='active',start_date=${day(-200)},end_date=${day(100)},moved_out_on=${day(-3)}`;
/** The seeded lease with other dates, and its renewals; afterwards it is as it was, for the other tests. `typed`: a new lease entered
 *  by itself, running and without a link to the previous one, for the same home or for this room (null: the whole unit). */
async function withLease(run: (renew: (previous: string, contacts: string[], from: number, to: number, typed?: { room?: string | null }) => Promise<string>, restore: () => Promise<unknown>) => Promise<void>) {
  const kept = JSON.stringify((await db.query("SELECT to_jsonb(l) r FROM public.leases l WHERE id=$1", [lease.id])).rows[0].r), renewals: string[] = [];
  const restore = () => db.query(`UPDATE public.leases l SET status=r.status,start_date=r.start_date,end_date=r.end_date,terminated_on=r.terminated_on,moved_out_on=r.moved_out_on,
    renewal_status=r.renewal_status,target_unit_id=r.target_unit_id,target_room_id=r.target_room_id FROM jsonb_populate_record(NULL::public.leases,$2::jsonb) r WHERE l.id=$1`, [lease.id, kept]);
  await db.query("ALTER TABLE public.leases DISABLE TRIGGER USER"); // the lease's own rules are not under test
  try {
    await run(async (previous, contacts, from, to, typed) => {
      const id = randomUUID();
      renewals.push(id);
      const cols = (await db.query(`SELECT string_agg(quote_ident(column_name),',') c FROM information_schema.columns WHERE table_schema='public' AND table_name='leases'
        AND is_generated='NEVER' AND column_name NOT IN ('id','start_date','end_date','previous_lease_id','idempotency_key','renewal_status')`)).rows[0].c;
      await db.query("BEGIN"); // the main tenant is checked at the end
      try {
        await db.query(`INSERT INTO public.leases(id,start_date,end_date,previous_lease_id,renewal_status,${cols}) SELECT $2,${day(from)},${day(to)},id,'none',${cols}
          FROM public.leases WHERE id=$1`, [previous, id]);
        if (typed) await db.query(`UPDATE public.leases SET previous_lease_id=NULL,status='active',moved_out_on=NULL,terminated_on=NULL,created_at=clock_timestamp() WHERE id=$1`, [id]);
        if (typed?.room !== undefined) await db.query("UPDATE public.leases SET target_room_id=$2,target_unit_id=CASE WHEN $2::uuid IS NULL THEN unit_id END WHERE id=$1", [id, typed.room]);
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

// Spec-Change: CoS 2026-12-22 (one answer): a lease that is only past its end date, or not begun, doesn't say that anybody left.
test("a tenant who has left can't choose times for the home; one whose lease only ran out still lives there", async () => {
  const f = await fixture();
  await close(f); await reopen(f);
  const before = await events(f);
  await withLease(async (_renew, restore) => {
    for (const [label, set] of [["ended", `status='ended',end_date=${day(-30)}`], ["cancelled", "status='cancelled'"],
      ["moved out", `moved_out_on=${day(-1)}`], ["terminated", `terminated_on=${day(-1)}`]]) {
      await setLease(set);
      await assert.rejects(answer(f), sqlRefused, label);
      assert.deepEqual([await loadStaffVisitAgain(admin, f.ticket), await tenantVisitReopen(asTenant(), lease.id, f.ticket)], [{ leaseId: lease.id, tenants: [] }, null], label);
      assert.deepEqual(await events(f), before, label);
      await restore();
    }
    for (const [label, set] of [["the last day, move-out", `moved_out_on=${day(0)}`], ["the last day, early end", `terminated_on=${day(0)}`], ["not begun", `start_date=${day(1)},end_date=${day(300)}`],
      ["past its end date", `start_date=${day(-400)},end_date=${day(-30)}`]]) {
      await setLease(set);
      assert.equal(await tenantVisitReopen(asTenant(), lease.id, f.ticket), await latestReopen(f), label);
      await restore();
    }
    await setLease(`start_date=${day(-400)},end_date=${day(-30)},renewal_status='month_to_month'`);
    assert.equal((await answer(f)).status, "recorded", "a lease that goes on month to month");
  });
});

for (const renewals of [1, 2]) test(`a renewed lease (${renewals}): the tenant of both leases answers for the earlier repair, a new roommate neither sees nor answers it`, async () => {
  const f = await fixture(), roommate = await person("Synthetic new roommate");
  await save(f, "closed"); await save(f, "in_progress");
  await withLease(async renew => {
    await setLease(OVER);
    const own = { leaseId: lease.id, tenants: [{ contactId: lease.contact, name: lease.name }] };
    // Spec-Change: CoS 2026-12-22 (one answer): until a follow-up lease runs without them, the tenant still lives there.
    assert.deepEqual(await loadStaffVisitAgain(admin, f.ticket), own, "past its end date, not renewed");
    let previous = lease.id;
    if (renewals === 2) {
      previous = await renew(previous, [lease.contact], -29, -2);
      assert.deepEqual(await loadStaffVisitAgain(admin, f.ticket), own, "the renewal is past its end date too");
    }
    const running = await renew(previous, [lease.contact, roommate.contact], -1, 300);
    await setLease("status='cancelled'", running);
    assert.deepEqual(await loadStaffVisitAgain(admin, f.ticket), own, "a cancelled renewal changes nothing");
    await assert.rejects(answer(f, { who: roommate }), sqlRefused);
    await setLease("status='active'", running);

    assert.deepEqual(await loadStaffVisitAgain(admin, f.ticket), own);
    for (const reason of ["answered", "reported"]) await assert.rejects(answer(f, { who: roommate, reason }), sqlRefused, "only on the renewal");
    for (const id of [lease.id, running]) {
      const read = await tenantVisitReopen({ ...asTenant(roommate), leaseId: id }, id, f.ticket).catch(() => "refused");
      assert.ok(read === null || read === "refused", "the roommate isn't asked");
      const view = await tenantRepairView({ ...asTenant(roommate), leaseId: id }, id, f.ticket);
      assert.ok(view.state !== "progress" && !JSON.stringify(view).includes(f.ticket), "nor sees the repair");
    }
    assert.equal((await svc(roommate.user, async c => (await c.query("SELECT app.tenant_owns_ticket($1) ok", [f.ticket])).rows[0].ok)), false);

    const page = await tenantRepairView(asTenant(), lease.id, f.ticket);
    assert.ok(page.state === "progress" && page.repair.visit?.chooseAgain === await latestReopen(f), "the tenant's page asks");
    assert.equal((await chooseVisitAgain(asTenant(), { ticketId: f.ticket, requestId: randomUUID(), reopenId: (await latestReopen(f))!, slots: ["weekend"] })), "recorded");
    assert.deepEqual((await sides(f)).blockers, [null, null]);
    recorded(await propose(f, T2));
  });
});

test("the tenant of the earlier lease who didn't renew can't answer for the home any more", async () => {
  const f = await fixture(), other = await second();
  await save(f, "closed"); await save(f, "in_progress");
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [other.contact], -29, 300);
    await assert.rejects(answer(f), sqlRefused);
    assert.deepEqual([await loadStaffVisitAgain(admin, f.ticket), await tenantVisitReopen(asTenant(), lease.id, f.ticket)], [{ leaseId: lease.id, tenants: [] }, null]);
  });
});

test("an answer doesn't outlive the tenancy: no new time on the word of somebody who left, offered, recorded or accepted", async () => {
  // Inside the tenant's times (平日白天 at Taipei), where an offered time is agreed at once.
  let ahead = 3;
  while ([0, 6].includes(new Date(Date.now() + ahead * 86400000).getUTCDay())) ahead += 1;
  const inside = new Date(Date.now() + ahead * 86400000).toISOString().slice(0, 10) + "T02:00:00.000Z";
  const never = await fixture(), entry = await fixture({ choice: "authorised_entry" }), again = await fixture(), asked = await fixture(), agreed = await fixture(), other = await second();
  await save(again, "closed"); await save(again, "in_progress");
  assert.equal((await answer(again, { slots: ["weekday_day"] })).status, "recorded");
  const offer = recorded(await propose(asked)); recorded(await propose(agreed, inside));
  assert.deepEqual([(await sides(asked)).states[1], (await sides(agreed)).states[1]], ["question", "agreed"]);
  await withLease(async renew => {
    const refused = async (label: string) => {
      for (const f of [never, entry, again]) {
        const before = await written(f);
        for (const call of [() => propose(f, inside), () => propose(f, T2), () => vendorPhone(f, T2), () => staffPhone(f, T2)])
          assert.deepEqual(await call(), { status: "rejected_state" }, label);
        assert.equal(await written(f), before, `${label}: nothing written`);
        assert.deepEqual([(await sides(f)).blockers, (await sides(f)).states[1]], [["no_choice", "no_choice"], "none"], label);
      }
      // Spec-Change: CoS 2026-12-22 (one answer): refused at the shared entrance, and the question of somebody who left is over.
      await assert.rejects(respond(asked, offer, "accepted"), sqlRefused, label);
      assert.equal((await sides(asked)).states[1], "none", label);
      // Spec-Change: CoS 2026-12-23: the company and the vendor keep an agreed time; the tenant left before it was agreed.
      const kept = await sides(agreed);
      assert.deepEqual([kept.states, kept.starts], [["agreed", "agreed", "none"], [inside, inside, null]], `${label}: a time agreed before stays`);
    };
    await setLease(MOVED);
    await refused("moved out");
    await setLease(`${OVER},moved_out_on=NULL`);
    const renewal = await renew(lease.id, [other.contact], -29, 300);
    await refused("somebody else renewed it");

    // The repair is the other tenant's now. After a reopen that tenant is asked; without one nobody is.
    await enteredByStaff(again, other.contact); await enteredByStaff(never, other.contact);
    assert.equal(await loadStaffVisitAgain(admin, never.ticket), null);
    assert.deepEqual((await loadStaffVisitAgain(admin, again.ticket))?.tenants.map(t => t.contactId), [other.contact]);
    assert.equal(await vendorVisitWaits(again.token), true);
    assert.equal((await answer(again, { who: other, slots: ["weekday_day"] })).status, "recorded");
    assert.equal(await vendorVisitWaits(again.token), false);
    recorded(await propose(again, inside));
    assert.equal((await sides(again)).states[1], "agreed");

    // With the first tenant on the renewal too, everything works as before.
    await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, renewal, lease.contact]);
    assert.equal(await respond(asked, offer, "accepted"), "recorded");
    recorded(await propose(never, inside));
    assert.deepEqual([(await sides(asked)).states[1], (await sides(never)).states[1]], ["agreed", "agreed"]);
  });
});

// ---------- A new lease entered by itself, without a link to the earlier one ----------

const livesHere = async (contact: string) => (await db.query("SELECT app.b088_lives_there($1,$2,$3) r", [ORG_ID, lease.id, contact])).rows[0].r as boolean;
for (const [label, set] of [["ended", `status='ended',start_date=${day(-400)},end_date=${day(-30)}`], ["moved out by the old lease", `start_date=${day(-400)},end_date=${day(-30)},moved_out_on=${day(-30)}`],
  ["terminated", `status='terminated',start_date=${day(-400)},end_date=${day(100)},terminated_on=${day(-30)}`], ["only past its end date", `start_date=${day(-400)},end_date=${day(-30)}`]] as const)
  test(`the same tenant has a new lease of the same home that isn't linked, the old one is ${label}: everything about the old repair works for them, nothing for the others`, async () => {
    const other = await second(), newcomer = await person("Synthetic new tenant"), start = dayAt(true);
    const f = await fixture(), silent = await fixture({ choice: null }), entered = await fixture({ choice: null }), theirs = await fixture({ choice: null });
    await enteredByStaff(entered);
    await db.query("UPDATE public.maintenance_tickets SET reported_by_user=$2,reported_by_contact_id=$3 WHERE id=$1", [theirs.ticket, other.user, other.contact]);
    assert.equal((await answer(theirs, { who: other, slots: ["weekday_evening"] })).status, "recorded");
    const offer = recorded(await propose(f)), theirOffer = recorded(await propose(theirs));
    await withLease(async renew => {
      await setLease(set);
      const stays = label === "only past its end date";
      assert.deepEqual([await livesHere(lease.contact), (await loadStaffVisit(admin, f.ticket))?.state], [stays, stays ? "question" : "none"], "before the new lease");
      const running = await renew(lease.id, [lease.contact, newcomer.contact], -29, 300, {});
      assert.deepEqual([await livesHere(lease.contact), await livesHere(other.contact), await livesHere(newcomer.contact)], [true, false, false]);

      // The time that was offered: read, moved with other hours, offered again, agreed.
      await all(f, "question", T1);
      assert.deepEqual([(await page(f)).state, (await page(f)).appointmentId], ["question", offer]);
      assert.equal(await asks(f, offer, ["weekday_evening"]), "recorded");
      assert.deepEqual([(await loadVendorVisit(f.token))?.slots, (await loadVendorVisit(f.token))?.blocker], [["weekday_evening"], null]);
      const next = recorded(await propose(f, T2));
      assert.equal(await accepts(f, next), "recorded");
      await all(f, "agreed", T2);
      // The first answer, and a time inside it.
      assert.equal((await page(silent)).chooseAgain, "", "they are asked when they are home");
      assert.equal(await chooseVisitAgain(asTenant(), { ticketId: silent.ticket, requestId: randomUUID(), reopenId: "", slots: ["weekend"] }), "recorded");
      recorded(await propose(silent, start));
      await all(silent, "agreed", start);
      // Messages and photos.
      await addTicketComment(asTenant(), f.ticket, "Synthetic message after the new lease", false);
      const file = randomUUID();
      await db.query(`INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by)
        VALUES($1,$2,'ticket-photos-private',$3,'before.jpg','image/jpeg',100,$4)`, [file, ORG_ID, `org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`, lease.user]);
      await svc(lease.user, async c => {
        await asApiRole(c, "authenticated");
        await c.query("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,is_internal) VALUES($1,$2,$3,false)", [ORG_ID, f.ticket, file]);
      });
      const view = await tenantRepairView(asTenant(), lease.id, f.ticket);
      assert.ok(view.state === "progress" && view.photos.length === 1 && JSON.stringify(view.comments).includes("Synthetic message after the new lease"));
      // Staff: whom they can say they spoke with.
      const card = async (g: Fixture) => (await loadStaffAnswer(admin, g.ticket))!;
      assert.deepEqual([(await card(entered)).canRecord, (await card(entered)).tenants.map(t => t.contactId), (await card(entered)).tenantLeft], [true, [lease.contact], false]);
      const record = (g: Fixture, contactId: string) => recordStaffAnswer(admin, { ticketId: g.ticket, requestId: randomUUID(), contactId, reopenId: null, slots: ["weekend"] });
      assert.equal(await record(entered, other.contact), "rejected_invalid");
      assert.equal(await record(entered, newcomer.contact), "rejected_invalid");
      assert.equal(await record(entered, lease.contact), "recorded");
      const form = await leaseTenants(admin);
      assert.deepEqual(form[lease.id]?.map(t => t.contactId), [lease.contact]);
      assert.deepEqual(form[running]?.map(t => t.contactId).sort(), [lease.contact, newcomer.contact].sort());
      assert.ok(await createTicket(asTenant(), { leaseId: lease.id, category: "plumbing", title: "Synthetic leak", description: "" }, { choice: "home", slots: ["weekend"], requestId: randomUUID() }));

      // The co-tenant who isn't on the new lease has left, also for their own repair.
      await assert.rejects(accepts(theirs, theirOffer, other), refused);
      await assert.rejects(asks(theirs, theirOffer, ["weekend"], other), refused);
      await assert.rejects(answer(theirs, { who: other, slots: ["weekend"] }), sqlRefused);
      assert.deepEqual([(await loadStaffVisit(admin, theirs.ticket))?.state, (await card(theirs)).tenantLeft, (await card(theirs)).tenants.map(t => t.contactId)], ["none", true, [lease.contact]]);
      await assert.rejects(createTicket(asTenant(other), { leaseId: lease.id, category: "plumbing", title: "Synthetic leak", description: "" }, { choice: "home", slots: ["weekend"], requestId: randomUUID() }),
        (e: unknown) => e instanceof FlowError && e.key === "errors.repairMovedOut");
      // The new tenant has nothing to do with the old repair.
      await assert.rejects(answer(f, { who: newcomer }), sqlRefused);
      await assert.rejects(accepts(f, next, newcomer));
      await assert.rejects(addTicketComment(asTenant(newcomer), f.ticket, "Synthetic message", false));
      for (const id of [lease.id, running]) {
        const seen = await tenantRepairView({ ...asTenant(newcomer), leaseId: id }, id, f.ticket);
        assert.ok(seen.state !== "progress" && !JSON.stringify(seen).includes(f.ticket) && !JSON.stringify(seen).includes("Synthetic message"));
      }
    });
  });

test("somebody else's new lease that isn't linked: until it begins the old tenant answers, from its first day they read nothing new", async () => {
  const next = await person("Synthetic next tenant"), f = await fixture(), silent = await fixture({ choice: null });
  const offer = recorded(await propose(f));
  await withLease(async renew => {
    await setLease(`start_date=${day(-400)},end_date=${day(-30)}`); // only past its end date
    const later = await renew(lease.id, [next.contact], 1, 300, {});
    await all(f, "question", T1, "not begun");
    assert.equal(await asks(f, offer, ["weekday_evening"]), "recorded");
    const second = recorded(await propose(f, T2));
    assert.deepEqual([(await page(f)).appointmentId, (await page(silent)).chooseAgain], [second, ""]);
    assert.deepEqual((await loadStaffAnswer(admin, silent.ticket))?.tenants.map(t => t.contactId), [lease.contact]);

    await setLease(`start_date=${day(0)}`, later);
    await all(f, "none", null, "begun");
    for (const g of [f, silent]) {
      const old = await page(g);
      assert.deepEqual([old.state, old.when, old.appointmentId, old.chooseAgain], ["none", null, null, undefined], "the old repair stays readable, with no question");
      assert.deepEqual(await propose(g, T1), { status: "rejected_state" }, "and no new time is offered to them");
    }
    await assert.rejects(accepts(f, second), refused);
    await assert.rejects(asks(f, second, ["weekend"]), refused);
    await assert.rejects(chooseVisitAgain(asTenant(), { ticketId: silent.ticket, requestId: randomUUID(), reopenId: "", slots: ["weekend"] }));
    const card = await loadStaffAnswer(admin, silent.ticket);
    assert.deepEqual([card?.canRecord, card?.tenants], [false, []], "staff can't say they spoke with them");
    for (const id of [lease.id, later]) {
      const seen = await tenantRepairView({ ...asTenant(next), leaseId: id }, id, f.ticket);
      assert.ok(seen.state !== "progress" && !JSON.stringify(seen).includes(f.ticket), "the next tenant doesn't open it");
    }
  });
});

test("a lease that isn't linked: which home and which lease count", async () => {
  const other = await person("Synthetic next tenant"), kept = (await db.query("SELECT target_unit_id,target_room_id FROM public.leases WHERE id=$1", [lease.id])).rows[0];
  const room = async (label: string) => (await db.query("INSERT INTO public.rooms(org_id,unit_id,label) VALUES($1,$2,$3) RETURNING id::text", [ORG_ID, lease.unit, label])).rows[0].id as string;
  const [one, two] = [await room("Synthetic room 1"), await room("Synthetic room 2")];
  const ended = `status='ended',start_date=${day(-400)},end_date=${day(-30)}`, over = `start_date=${day(-400)},end_date=${day(-30)}`, inOne = `target_unit_id=NULL,target_room_id='${one}'`;
  const own = [lease.contact], next = [other.contact];
  type Case = [label: string, first: string, contacts: string[], from: number, typed: { room?: string | null }, then: string | null, lives: boolean];
  const cases: Case[] = [
    ["another room of the same unit is another home", `${ended},${inOne}`, own, -29, { room: two }, null, false],
    ["the same room", `${ended},${inOne}`, own, -29, { room: one }, null, true],
    ["the whole unit after a room", `${ended},${inOne}`, own, -29, { room: null }, null, true],
    ["a room after the whole unit", `${ended},target_unit_id=unit_id,target_room_id=NULL`, own, -29, { room: one }, null, true],
    ["somebody else in another room says nothing", `${over},${inOne}`, next, -29, { room: two }, null, true],
    ["somebody else in the same room", `${over},${inOne}`, next, -29, { room: one }, null, false],
    ["somebody else, whose lease has ended again", over, next, -29, {}, "status='ended'", false],
    ["somebody else's lease inside this one's term, ended", `start_date=${day(-400)},end_date=${day(-30)}`, next, -29, {}, `status='ended',start_date=${day(-200)},end_date=${day(-100)}`, true],
    ["not begun", ended, own, 1, {}, null, false],
    ["somebody else's, not begun: the old tenant still lives there", over, next, 1, {}, null, true],
    ["somebody else's, from today", over, next, 0, {}, null, false],
    ["waits for signatures", ended, own, -29, {}, "status='pending_signature'", false],
    ["cancelled", ended, own, -29, {}, "status='cancelled'", false],
    ["moved out of the new one too", ended, own, -29, {}, `moved_out_on=${day(-1)}`, false],
    ["the last day in the new one", ended, own, -29, {}, `moved_out_on=${day(0)}`, true],
  ];
  assert.ok(kept.target_unit_id || kept.target_room_id);
  for (const [label, first, contacts, from, typed, then, lives] of cases) await withLease(async renew => {
    await setLease(first);
    const id = await renew(lease.id, contacts, from, 300, typed);
    if (then) await setLease(then, id);
    assert.equal(await livesHere(lease.contact), lives, label);
    assert.equal(await livesHere(other.contact), false, `${label}: somebody only on the other lease`);
  });
});

test("the vendor's page knows that a reopened case waits, also while an estimate comes first; not for a link that opens nothing", async () => {
  const f = await fixture(), never = await fixture({ choice: null });
  assert.deepEqual([await vendorVisitWaits(f.token), await vendorVisitWaits(never.token)], [false, false], "never reopened");
  await save(f, "closed"); assert.equal(await vendorVisitWaits(f.token), false, "ended");
  await save(f, "in_progress"); assert.equal(await vendorVisitWaits(f.token), true);
  await setPlatform("vendor_estimates", ON); await orgFlags(ORG_ID, { vendor_estimates: true });
  try {
    assert.equal((await loadVendorVisit(f.token))?.blocker, "no_version");
    assert.equal(await vendorVisitWaits(f.token), true);
  } finally { await orgFlags(ORG_ID, { vendor_estimates: false }); }
  await orgFlags(ORG_ID, { tenant_visit: false });
  try { assert.equal(await vendorVisitWaits(f.token), false, "OFF"); } finally { await orgFlags(ORG_ID, { tenant_visit: true }); }
  assert.deepEqual([await vendorVisitWaits(newVendorToken()), await vendorVisitWaits("x")], [false, false]);
  assert.equal((await answer(f)).status, "recorded");
  assert.equal(await vendorVisitWaits(f.token), false, "answered");
});

// Spec-Change: CoS 2026-12-22: the repair names the second tenant, so the second tenant answers (MGT-204-AC9b).
test("a repair entered by staff for one tenant of a shared lease: only that tenant answers after a reopen", async () => {
  const f = await fixture({ choice: null }), other = await second();
  await enteredByStaff(f, other.contact);
  // Spec-Change: CoS 2026-12-22 (one answer): the tenant is asked without a reopen too.
  await assert.rejects(answer(f), sqlRefused, "the main tenant, before a reopen");
  assert.equal((await answer(f, { who: other })).status, "recorded");
  await save(f, "closed"); await save(f, "in_progress");
  await assert.rejects(answer(f), sqlRefused, "the main tenant");
  assert.equal((await answer(f, { who: other })).status, "recorded");
  assert.deepEqual((await sides(f)).blockers, [null, null]);
});

test("staff read who has to answer; the tenant's page asks, then shows the answer", async () => {
  const f = await fixture();
  assert.equal(await loadStaffVisitAgain(admin, f.ticket), null, "not reopened");
  assert.ok(await tenantRepairView(asTenant(), lease.id, f.ticket).then(v => v.state === "progress" && !v.repair.visit?.chooseAgain));
  await save(f, "closed");
  assert.equal(await loadStaffVisitAgain(admin, f.ticket), null, "ended");
  await save(f, "assigned");
  assert.deepEqual(await loadStaffVisitAgain(admin, f.ticket), { leaseId: lease.id, tenants: [{ contactId: lease.contact, name: lease.name }] });
  const asking = await tenantRepairView(asTenant(), lease.id, f.ticket);
  assert.ok(asking.state === "progress" && asking.repair.reopened === true && typeof asking.repair.visit?.chooseAgain === "string");
  await assert.rejects(loadStaffVisitAgain(asTenant(), f.ticket), forbidden);
  await assert.rejects(loadStaffVisitAgain({ ...admin, userId: USERS.accountant, sessionId: await session(USERS.accountant), role: "accountant" }, f.ticket), forbidden);

  const other = await second();
  // Spec-Change: CoS 2026-12-22: the repair names its tenant, so staff read that one, not both (MGT-204-AC9b).
  for (const contact of [other.contact, lease.contact]) {
    await enteredByStaff(f, contact);
    assert.deepEqual((await loadStaffVisitAgain(admin, f.ticket))!.tenants.map(t => t.contactId), [contact]);
  }
  assert.equal((await answer(f, { slots: ["weekend"] })).status, "recorded");
  assert.equal(await loadStaffVisitAgain(admin, f.ticket), null, "answered");
  const answered = await tenantRepairView(asTenant(), lease.id, f.ticket);
  assert.ok(answered.state === "progress" && !answered.repair.visit?.chooseAgain && answered.repair.visit?.choice === "home");
  // A new time shows on the tenant's page after a status-field reopen too, whatever the status is.
  await save(f, "in_progress");
  recorded(await propose(f, T2));
  const asked = await tenantRepairView(asTenant(), lease.id, f.ticket);
  assert.ok(asked.state === "progress" && asked.repair.visit?.state === "question");
});

/** The migration's own two statements: the reopens of completed repairs, and those in the timeline. */
const copies = () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20261231235620_one_visit_answer.sql", import.meta.url), "utf8");
  const found = [...sql.matchAll(/INSERT INTO app\.b088_visit_reopens\(org_id,ticket_id,reopened_at\)\n SELECT[^;]+;/g)].map(m => m[0]);
  assert.equal(found.length, 2, "the migration's own statements");
  return found;
};

// Spec-Change: CoS review of #676 (2026-12-22): every copied reopen asks again.
test("the copy of earlier reopens: the tenant is asked again, whatever happened after the reopen", async () => {
  const [copy, timeline] = copies();
  /** A reopened repair whose reopen is not noted yet. */
  const earlier = async (choice: "home" | "authorised_entry") => {
    const f = await fixture({ choice });
    await close(f); await reopen(f);
    await db.query("DELETE FROM app.b088_visit_reopens WHERE ticket_id=$1", [f.ticket]);
    return f;
  };
  const appointment = (f: Fixture, kind: string, start: string | null, version: string | null = null) => db.query(`INSERT INTO app.b013_repair_appointments
    (org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,actor_id,response_reason) VALUES($1,$2,$7,$3,$4,$5,$6,$8)`,
  [ORG_ID, f.ticket, f.job, kind, start, USERS.admin, version, version && "Synthetic"]);
  const rejected = await earlier("home");
  // A rejection belongs to an estimate.
  const estimate = randomUUID();
  await db.query("BEGIN");
  await db.query("INSERT INTO app.b013_estimate_heads(org_id,ticket_id,current_version_id) VALUES($1,$2,$3)", [ORG_ID, rejected.ticket, estimate]);
  await db.query(`INSERT INTO app.b013_estimate_versions(id,org_id,ticket_id,property_id,version_no,currency,minor_unit,amount_minor,work_scope,
    designated_ownership_id,designated_contact_id,designated_principal_id,captured_threshold_minor,threshold_source,threshold_provenance_sha256,payload_sha256,submitted_by)
    VALUES($1,$2,$3,$4,1,'TWD',0,100,'Synthetic scope',$5,$5,$5,100000,'regional_default',sha256('t'),sha256('p'),$6)`, [estimate, ORG_ID, rejected.ticket, lease.property, randomUUID(), USERS.admin]);
  await db.query("COMMIT");
  await appointment(rejected, "vendor_rejected", null, estimate);
  const changed = await earlier("home");
  recorded(await propose(changed));
  const vendor = await vendorContact(ORG_ID);
  await db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [changed.job]);
  await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [changed.ticket, vendor]);
  Object.assign(changed, { contact: vendor }, await dispatch(ORG_ID, changed.ticket, vendor));
  const entry = await earlier("authorised_entry");
  await appointment(entry, "vendor_proposed", T2);
  const untouched = await earlier("home");
  const cases: [string, Fixture][] = [["only a rejection", rejected], ["another vendor", changed], ["授權進入 and a newer time", entry], ["nothing later", untouched]];
  const read = async (f: Fixture) => (await db.query(`SELECT s.state,app.b095_blocker($1,$2,'in_progress',NULL) blocker,
    (SELECT v.choice FROM app.b088_answer($1,$2) v) choice FROM app.b088_time_state($1,$2) s`, [ORG_ID, f.ticket])).rows[0];
  assert.equal((await read(entry)).state, "informed", "without a noted reopen the permission counts");

  await db.query("BEGIN");
  try {
    await db.query("ALTER TABLE app.b088_visit_events DISABLE TRIGGER USER"); // the other tests' answers go, until the rollback
    await db.query("DELETE FROM app.b088_visit_events WHERE reopen_id IS NOT NULL");
    await db.query("DELETE FROM app.b088_visit_reopens");
    await db.query(copy); await db.query(timeline);
    const missed = await db.query(`SELECT c.ticket_id FROM app.b097_completions c WHERE c.reopened_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM app.b088_visit_reopens o WHERE o.ticket_id=c.ticket_id AND o.reopened_at=c.reopened_at)`);
    assert.deepEqual(missed.rows, [], "every recorded reopen is copied");
    for (const [label, f] of cases) assert.equal((await db.query("SELECT count(*)::int n FROM app.b088_visit_reopens WHERE ticket_id=$1", [f.ticket])).rows[0].n, 1, `${label}: once`);
    for (const [label, f] of cases) assert.deepEqual(await read(f), { state: "none", blocker: "no_choice", choice: null }, label);
  } finally { await db.query("ROLLBACK"); }
  // The same three, copied for good: the tenant answers and the vendor can offer a time.
  await db.query(copy.replace("reopened_at IS NOT NULL", "reopened_at IS NOT NULL AND c.ticket_id=ANY($1::uuid[])"), [cases.map(c => c[1].ticket)]);
  for (const [label, f] of cases) {
    await nothingBeforeTheAnswer(f, label);
    assert.equal((await answer(f)).status, "recorded", label);
    recorded(await propose(f, T2));
    await all(f, "question", T2, label);
  }
});

test("the copy of reopens from the timeline: staff closed, resolved or cancelled the repair and opened it again", async () => {
  const again = async (f: Fixture, ended: string) => { await save(f, ended); await save(f, "in_progress"); };
  const forget = (f: Fixture) => db.query("DELETE FROM app.b088_visit_reopens WHERE ticket_id=$1", [f.ticket]);
  // What the trigger notes for the same steps is what the copy has to find.
  const cases: [string, number, Fixture][] = [];
  const add = async (label: string, reopens: number, steps: (f: Fixture) => Promise<void>, choice: "home" | "authorised_entry" | null = "home") => {
    const f = await fixture({ choice });
    await steps(f);
    cases.push([label, reopens, f]);
  };
  await add("closed", 1, f => again(f, "closed"));
  await add("resolved, with 授權進入", 1, f => again(f, "resolved"), "authorised_entry");
  await add("closed twice", 2, async f => { await again(f, "closed"); await again(f, "resolved"); });
  await add("cancelled after an answer", 1, f => again(f, "cancelled"));
  await add("cancelled after an offered time", 1, async f => { await informed(f); await again(f, "cancelled"); }, null);
  await add("cancelled before anybody said anything", 0, f => again(f, "cancelled"), null);
  await add("cancelled again before anybody said anything new", 1, async f => { await again(f, "cancelled"); await again(f, "cancelled"); });
  await add("the vendor's completion", 1, async f => { await close(f); await reopen(f); });
  await add("the vendor's completion, opened with the status field", 1, async f => { await close(f); await save(f, "in_progress"); });
  await add("the vendor's completion, then closed by staff", 2, async f => { await close(f); await reopen(f); await again(f, "closed"); });
  await add("closed by staff, then the vendor's completion", 2, async f => { await again(f, "closed"); await close(f); await reopen(f); });
  const noted = async (f: Fixture) => (await db.query("SELECT reopened_at at FROM app.b088_visit_reopens WHERE ticket_id=$1 ORDER BY reopened_at", [f.ticket])).rows.map(r => +r.at);
  const own = new Map<string, number[]>();
  for (const [label, reopens, f] of cases) { const at = await noted(f); assert.equal(at.length, reopens, `${label}: noted`); own.set(label, at); }
  // An answer that is newer than the reopen counts: the tenant asked for other times.
  const newer = await fixture();
  await again(newer, "closed"); await forget(newer);
  assert.equal(await respond(newer, recorded(await propose(newer)), "change_requested"), "recorded");
  // Ended now: nothing is copied. The trigger notes it when it is opened again.
  const ended = await fixture();
  await again(ended, "closed"); await forget(ended); await save(ended, "closed");

  const [completions, timeline] = copies();
  const read = async (f: Fixture) => (await db.query(`SELECT s.state,app.b095_blocker($1,$2,'in_progress',NULL) blocker,(SELECT to_jsonb(v.slots) FROM app.b088_answer($1,$2) v) slots
    FROM app.b088_time_state($1,$2) s`, [ORG_ID, f.ticket])).rows[0];
  await db.query("BEGIN");
  try {
    for (const [, , f] of cases) await forget(f);
    await db.query(completions); await db.query(timeline);
    for (const [label, reopens, f] of cases) {
      const at = await noted(f);
      assert.equal(at.length, reopens, label);
      at.forEach((time, i) => assert.ok(time <= own.get(label)![i] && (i === 0 || time > own.get(label)![i - 1]), `${label}: never later than the reopen itself`));
      assert.deepEqual(await read(f), { state: "none", blocker: "no_choice", slots: null }, label);
    }
    assert.equal((await noted(newer)).length, 1);
    assert.deepEqual(await read(newer), { state: "none", blocker: null, slots: ["weekday_evening"] }, "the newer answer");
    assert.deepEqual(await noted(ended), []);
  } finally { await db.query("ROLLBACK"); }
  await save(ended, "in_progress");
  assert.equal((await noted(ended)).length, 1);
  // Copied for good: the next time that the vendor offers is a question for the tenant.
  await db.query(timeline.replace(/;$/, " AND r.ticket_id=$1;"), [newer.ticket]);
  assert.equal((await noted(newer)).length, 1);
  await all(newer, "none", null);
  recorded(await propose(newer, T2));
  await all(newer, "question", T2);
});

test("a request sent again after another reopen is refused: the page shows what it asks now", async () => {
  const f = await fixture({ choice: null }), slots = ["weekend" as const];
  const first = { ticketId: f.ticket, requestId: randomUUID(), reopenId: "", slots };
  assert.equal(await chooseVisitAgain(asTenant(), first), "recorded");
  assert.equal(await chooseVisitAgain(asTenant(), first), "recorded", "the same request, no reopen in between");
  const calls = [
    (request: string, reopenId?: string) => recordVendorPhone(f.token, { requestId: request, start: T1, reopenId }),
    (request: string, reopenId?: string) => recordStaffPhone(admin, { ticketId: f.ticket, requestId: request, start: T1, reopenId }),
  ];
  for (const call of calls) {
    const request = randomUUID(), before = await latestReopen(f) ?? undefined;
    recorded(await call(request, before));
    recorded(await call(request, before));
    await save(f, "closed"); await save(f, "in_progress");
    const history = await events(f), count = await written(f);
    assert.deepEqual(await call(request, before), { status: "rejected_conflict" });
    assert.equal(await chooseVisitAgain(asTenant(), first), "rejected_conflict");
    assert.deepEqual([await events(f), await written(f)], [history, count], "nothing written");
    assert.deepEqual((await sides(f)).blockers, ["no_choice", "no_choice"], "it asks again");
    assert.equal((await answer(f)).status, "recorded");
  }
});

test("the reopen record and its helpers are private", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await db.query("SELECT has_table_privilege($1,'app.b088_visit_reopens','SELECT,INSERT,UPDATE,DELETE') ok", [role])).rows[0].ok, false, role);
    for (const fn of ["app.b088_reopened(uuid,uuid)", "app.b088_note_reopen()", "app.b088_lives_there(uuid,uuid,uuid)", "app.b088_lived_there(uuid,uuid,uuid,date)", "app.b088_time_state_shown(uuid,uuid)", "app.b088_agreement(uuid,uuid,text,uuid)", "app.b088_join_cancelled_at(uuid,uuid)",
      "app.b088_answer(uuid,uuid)", "app.b088_entry_open(uuid,uuid)", "app.b088_waits(uuid,uuid)", "app.b088_waits_again(uuid,uuid)", "app.b088_staff_recorded(uuid,uuid)",
      "app.b088_answer_changeable(uuid,uuid)", "app.b088_entered_by_staff(uuid,uuid)", "app.b088_repair_tenant(uuid,uuid)", "app.b088_tenant_left(uuid,uuid)",
      "app.b088_repair_tenants(uuid,uuid)", "app.b088_others_took_part(uuid,uuid,uuid)", "app.b088_recorded_with_another(uuid,uuid,uuid)", "app.b088_staff_may_record(uuid,uuid)", "app.b088_staff_may_agree(uuid,uuid)", "app.b088_agreement_refusal(uuid,uuid,boolean)", "app.b088_staff_answer_save(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[],boolean)", "app.b088_agreed_by(uuid,uuid)", "app.b088_agreed_by_nobody(uuid,uuid)",
      "app.b088_home_lived_in(uuid,uuid)", "app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean,boolean)"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, false, `${role} ${fn}`);
    for (const fn of ["app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid)", "app.b088_tenant_ask(uuid,uuid,text,uuid,boolean,uuid,uuid)",
      "app.b088_vendor_reopen(text)", "app.b088_vendor_waits(text,boolean)", "app.b088_staff_reopen(uuid,uuid)", "app.b088_choose_again(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[])",
      "app.b088_vendor_phone(text,boolean,uuid,timestamptz,uuid)", "app.b088_staff_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz,uuid)", "app.b088_staff_agree(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[],timestamptz)"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, role === "service_role", `${role} ${fn}`);
  }
  assert.equal((await db.query("SELECT relrowsecurity r FROM pg_class WHERE oid='app.b088_visit_reopens'::regclass")).rows[0].r, true);
});

test("every visit function and table: owner, search_path, lock limit and grants, and the trigger that notes a reopen", async () => {
  // Writers wait 3 s for a lock. Gateways are for service_role; everything else runs inside them, for no role.
  const writers = ["b088_record_visit", "b088_respond_time", "b088_choose_again", "b088_change_answer", "b088_vendor_phone", "b088_staff_phone", "b088_staff_record_answer", "b088_staff_agree"];
  const gateways = [...writers, "b088_tenant_visits", "b088_staff_visit_again", "b088_staff_answer", "b088_staff_answer_read", "b088_staff_agreement_refusal", "b088_lease_tenants", "b088_tenant_ask", "b088_tenant_recorded",
    "b088_vendor_reopen", "b088_vendor_waits", "b088_vendor_recorded", "b088_staff_reopen"];
  const inside = ["b088_enabled", "b088_tenant_actor", "b088_tenant_actor", "b088_current_slots", "b088_time_state", "b088_slots_ok", "b088_reopened", "b088_answer", "b088_entry_open",
    "b088_entered_by_staff", "b088_tenant_left", "b088_agreed_by", "b088_home_lived_in", "b088_note_reopen", "b088_join_cancelled_at", "b088_lives_there", "b088_lived_there", "b088_agreement", "b088_agreed_by_nobody", "b088_time_state_shown", "b088_waits",
    "b088_waits_again", "b088_staff_recorded", "b088_answer_changeable", "b088_staff_may_record", "b088_staff_may_agree", "b088_agreement_refusal", "b088_staff_answer_save", "b088_repair_tenant", "b088_repair_tenants",
    "b088_others_took_part", "b088_recorded_with_another"];
  // Read from the catalogue, so a function that this list doesn't name fails too. The owner is the one of an older visit function.
  const rows = (await db.query(`SELECT p.proname AS name,p.prosecdef AS definer,p.proconfig AS config,
      p.proowner=(SELECT o.proowner FROM pg_proc o WHERE o.oid='app.b088_enabled(uuid,boolean)'::regprocedure) AS owner,
      (SELECT coalesce(array_agg(DISTINCT CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END ORDER BY CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END),'{}')
        FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner) AS grants,
      ARRAY(SELECT r FROM unnest(ARRAY['anon','authenticated','service_role']) r WHERE has_function_privilege(r,p.oid,'EXECUTE')) AS runs
    FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND (p.proname LIKE 'b088\\_%' OR p.proname='tenant_lives_there') ORDER BY p.proname`)).rows;
  assert.deepEqual(rows.map(r => r.name).sort(), [...gateways, ...inside, "tenant_lives_there"].sort(), "the whole list");
  for (const row of rows) {
    // tenant_lives_there answers about the signed-in person's own lease; the insert policy for a new repair reads it.
    const role = row.name === "tenant_lives_there" ? ["authenticated"] : gateways.includes(row.name) ? ["service_role"] : [];
    assert.deepEqual([row.owner, row.definer, row.config, row.grants, row.runs], [true, row.name !== "b088_slots_ok",
      ["search_path=pg_catalog, pg_temp", ...(writers.includes(row.name) ? ["lock_timeout=3s"] : [])], role, role], row.name);
  }
  for (const table of ["b088_visit_events", "b088_time_responses", "b088_visit_reopens", "b088_repair_named"]) {
    const state = (await db.query(`SELECT c.relrowsecurity AS rls,c.relowner=(SELECT e.relowner FROM pg_class e WHERE e.oid='app.b088_visit_events'::regclass) AS owner,
        EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0) AS public,
        ARRAY(SELECT r FROM unnest(ARRAY['anon','authenticated','service_role']) r WHERE has_table_privilege(r,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(r,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) AS roles FROM pg_class c WHERE c.oid=$1::regclass`, [`app.${table}`])).rows[0];
    assert.deepEqual(state, { rls: true, owner: true, public: false, roles: [] }, table);
  }
  assert.deepEqual((await db.query(`SELECT tgenabled::text AS enabled,tgrelid::regclass::text AS on,tgfoid::regprocedure::text AS runs FROM pg_trigger
    WHERE tgname='b088_note_reopen' AND NOT tgisinternal`)).rows, [{ enabled: "O", on: "maintenance_tickets", runs: "app.b088_note_reopen()" }]);
});

// ---------- One rule for which answer counts ----------

/** A weekday or weekend day at 10:00 in Taipei, three to six days ahead, or else tomorrow or the day after: a time is agreed at once only within
 * seven days, and on a Friday the first weekend day from the third day on is the eighth. */
const dayAt = (weekend: boolean) => {
  let n = 3;
  while ([0, 6].includes(new Date(Date.now() + n * 86400000).getUTCDay()) !== weekend) n = n % 6 + 1;
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10) + "T02:00:00.000Z";
};
const refused = (e: unknown) => e instanceof FlowError && e.key === "errors.notFound";
const asks = (f: Fixture, appointmentId: string, slots: SlotKind[], who?: Who) => respondTime(asTenant(who), { ticketId: f.ticket, requestId: randomUUID(), appointmentId, response: "change_requested", slots });
const accepts = (f: Fixture, appointmentId: string, who?: Who) => respondTime(asTenant(who), { ticketId: f.ticket, requestId: randomUUID(), appointmentId, response: "accepted", slots: [] });
const page = async (f: Fixture, who?: Who) => {
  const view = await tenantRepairView(asTenant(who), lease.id, f.ticket);
  assert.ok(view.state === "progress", view.state);
  return view.repair.visit!;
};
/** Entered by staff on a lease with two tenants, for one of them (the first by default), and reopened. */
// Spec-Change: MGT-204-AC9b (#679): such a repair always names one tenant, so these tests hand it over in between.
async function shared(contact = lease.contact) {
  const stays = await second(), f = await fixture({ choice: null });
  await enteredByStaff(f, contact);
  await save(f, "closed"); await save(f, "in_progress");
  return { f, stays };
}
/** The lease is renewed without its first tenant. */
const firstLeft = async (renew: (previous: string, contacts: string[], from: number, to: number) => Promise<string>, stays: Who & { contact: string }) => {
  await setLease(OVER);
  await renew(lease.id, [stays.contact], -29, 300);
};
/** A visit with permission to enter, as the vendor was told it. */
const informed = async (f: Fixture, start = T1) => (await db.query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,actor_id)
  VALUES($1,$2,NULL,$3,'vendor_proposed',$4,$5) RETURNING id`, [ORG_ID, f.ticket, f.job, start, USERS.admin])).rows[0].id as string;

test("a tenant who moved out: no answer, no buttons, no new times; an agreed visit stays and the company is told who left", async () => {
  const f = await fixture(), agreed = await fixture(), fresh = await fixture({ choice: null });
  const offer = recorded(await propose(f)); recorded(await propose(agreed, dayAt(false)));
  const agreedOffer = (await sides(agreed)).tenant.appointment_id as string;
  assert.equal((await loadStaffAnswer(admin, agreed.ticket))?.agreedByLeft, null, "nobody has left yet");
  await db.query("UPDATE public.maintenance_tickets SET status='open' WHERE id=$1", [fresh.ticket]);
  await withLease(async () => {
    await setLease(MOVED);
    const before = [await events(f), await events(fresh), await events(agreed)];
    assert.deepEqual([(await page(f)).state, (await page(f)).appointmentId], ["none", null]);
    await assert.rejects(accepts(f, offer), refused);
    await assert.rejects(asks(f, offer, ["weekday_evening"]), refused);
    await assert.rejects(answer(fresh, { reason: "reported", slots: ["weekend"] }), sqlRefused);
    await assert.rejects(answer(fresh, { slots: ["weekend"] }), sqlRefused);
    const s = await all(f, "none", null);
    assert.deepEqual([s.blockers, s.vendor?.choice, s.vendor?.slots, s.staff.choice, s.staff.currentSlots, s.tenant.choice, s.tenant.current_slots],
      [["no_choice", "no_choice"], null, [], null, [], null, []], "nobody reads the old answer as the current one");
    await nothingBeforeTheAnswer(f, "moved out");

    // Spec-Change: CoS 2026-12-23: readable for them when it was agreed while they lived there.
    assert.deepEqual([(await sides(agreed)).states, (await loadStaffAnswer(admin, agreed.ticket))?.agreedByNobody], [["agreed", "agreed", "none"], { livedIn: false, canRecord: false, refusal: null }], "agreed after the day they left");
    await saidEarlier([agreed], 5);
    await all(agreed, "agreed", dayAt(false));
    assert.deepEqual([(await page(agreed)).state, (await page(agreed)).appointmentId], ["agreed", null], "the visit stays readable, without a button");
    await assert.rejects(asks(agreed, agreedOffer, ["weekday_evening"]), refused);
    await all(agreed, "agreed", dayAt(false));
    assert.deepEqual((await loadStaffAnswer(admin, agreed.ticket))?.agreedByLeft, { name: lease.name, livedIn: false });
    await saidEarlier([agreed], -5);
    assert.deepEqual([await events(f), await events(fresh), await events(agreed)], before);

    // Without a reopen too, the company reads that nobody can answer.
    const card = await loadStaffAnswer(admin, f.ticket);
    assert.deepEqual([card?.waits, card?.reopened, card?.tenants, card?.canRecord], [true, false, [], false]);
  });
  await all(f, "question", T1, "living there again, the question is theirs again");
});

/** Everything said about these visits that many days earlier, in the same order. */
async function saidEarlier(visits: Fixture[], days: number) {
  for (const [table, column] of [["b088_visit_reopens", "reopened_at"], ["b088_visit_events", "occurred_at"], ["b013_repair_appointments", "occurred_at"], ["b088_time_responses", "occurred_at"],
    ["b095_time_agreements", "recorded_at"], ["b118_slot_agreements", "recorded_at"]]) {
    await db.query(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
    try { await db.query(`UPDATE app.${table} SET ${column}=${column}-make_interval(days=>$2) WHERE ticket_id=ANY($1::uuid[])`, [visits.map(f => f.ticket), days]); }
    finally { await db.query(`ALTER TABLE app.${table} ENABLE TRIGGER USER`); }
  }
}

// PLT-60-AC14f-4 (CoS, 2026-12-23): nobody reads a visit time that was agreed after the day they left.
for (const how of ["by the slots", "by phone"] as const) test(`a tenant who has left: a visit agreed ${how} after they left is not shown, one agreed on their last day is`, async () => {
  const stays = await second(), mine = await fixture(), theirs = await fixture({ choice: null });
  // Theirs belongs to the tenant who stays, so the other one reads the short card of it.
  await db.query("UPDATE public.maintenance_tickets SET reported_by_user=$2,reported_by_contact_id=$3 WHERE id=$1", [theirs.ticket, stays.user, stays.contact]);
  assert.equal((await answer(theirs, { who: stays, slots: ["weekday_day"] })).status, "recorded");
  const start = how === "by phone" ? T2 : dayAt(false);
  const at = `${start.slice(0, 19)}Z`, when = visitWhen(start, "Asia/Taipei", "zh-TW");
  const read = async () => {
    const repair = await page(mine), home = (await tenantVisits(asTenant(), lease.id, [mine.ticket]))[0];
    const cards = (await tenantSharedRepairs(asTenant(), lease.id, true)).filter(r => r.visitAt === at).length;
    return [repair.state, repair.when, home.state, home.start && new Date(home.start).toISOString(), cards];
  };
  const earlier = (days: number) => saidEarlier([mine, theirs], days);
  await withLease(async renew => {
    await setLease(OVER);
    const next = await renew(lease.id, [stays.contact], 0, 300); // the last day of the first tenant was yesterday
    const others = (await tenantSharedRepairs(asTenant(), lease.id, true)).filter(r => r.visitAt === at).length;
    // The company asks the tenant who stays; the repair stays with the one who reported it.
    assert.equal(await recordStaffAnswer(admin, { ticketId: mine.ticket, requestId: randomUUID(), contactId: stays.contact, reopenId: null, slots: ["weekday_day"] }), "recorded");
    for (const f of [mine, theirs]) recorded(how === "by phone" ? await staffPhone(f, start) : await propose(f, start));
    for (const f of [mine, theirs]) {
      const visit = await loadStaffVisit(admin, f.ticket);
      assert.deepEqual([visit?.state, visit?.start && new Date(visit.start).toISOString(), (await loadVendorVisit(f.token))?.state], ["agreed", start, "agreed"], "the company and the vendor read it");
    }
    assert.equal((await loadStaffAnswer(admin, mine.ticket))?.recordedForOther, true);
    assert.equal((await loadStaffAnswer(admin, theirs.ticket))?.recordedForOther, false);

    assert.deepEqual(await read(), ["none", null, "none", null, others], "agreed today, after they left");
    const time = await page(theirs, stays);
    assert.deepEqual([time.state, time.when], ["agreed", when], "whoever lives there reads it");
    await earlier(1);
    assert.deepEqual(await read(), ["agreed", when, "agreed", start, others + 1], "agreed on their last day");
    // The same when the old lease was ended without a day and the next one was entered by itself.
    await db.query("UPDATE public.leases SET previous_lease_id=NULL,created_at=clock_timestamp() WHERE id=$1", [next]);
    await setLease(`status='ended',end_date=${day(-1)}`);
    assert.deepEqual(await read(), ["agreed", when, "agreed", start, others + 1], "ended without a day: it ran until its end date");
    await setLease(`end_date=${day(-2)}`);
    assert.deepEqual(await read(), ["none", null, "none", null, others], "agreed the day after");
    await setLease(`status='active',${OVER}`);
    await earlier(-1);
    assert.deepEqual(await read(), ["none", null, "none", null, others]);
  });
  const back = await page(mine);
  assert.deepEqual([back.state, back.when], ["agreed", when], "living there, they read it");
});

/** What the first tenant reads of their own repair, on its page and on 首頁, and what staff read about who agreed. */
async function whoReads(f: Fixture, who?: Who) {
  const repair = await page(f, who), home = (await tenantVisits(asTenant(who), lease.id, [f.ticket]))[0], staff = await loadStaffAnswer(admin, f.ticket);
  assert.deepEqual([home.state, home.start === null], [repair.state, repair.when === null], "both places say the same");
  return [repair.state, repair.when, staff?.agreedByLeft ?? null, staff?.agreedByNobody ? { livedIn: staff.agreedByNobody.livedIn } : null];
}
/** Entered by staff for the first tenant, who wrote on it. Staff wrote down the other one's weekday mornings, then the first chose their own times. */
async function bothAnswered(other: Who & { contact: string }, own: SlotKind[]) {
  const f = await fixture({ choice: null });
  await enteredByStaff(f);
  await addTicketComment(asTenant(), f.ticket, "Synthetic comment", false);
  assert.equal(await recordStaffAnswer(admin, { ticketId: f.ticket, requestId: randomUUID(), contactId: other.contact, reopenId: null, slots: ["weekday_day"] }), "recorded");
  assert.equal((await answer(f, { slots: own })).status, "recorded");
  return f;
}
const shown = (start: string) => visitWhen(start, "Asia/Taipei", "zh-TW");

for (const how of ["by the slots", "by phone"] as const) test(`both tenants answered and one has left: a visit agreed ${how} rests on the answer of somebody who lived there that day`, async () => {
  const stays = await second(), start = how === "by phone" ? T2 : dayAt(false), left = { name: lease.name, livedIn: true };
  const f = await bothAnswered(stays, ["weekday_day", "weekend"]), late = await bothAnswered(stays, ["weekend"]);
  recorded(how === "by phone" ? await staffPhone(late) : await propose(late, dayAt(true)));
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [stays.contact], 0, 300); // the last day of the first tenant was yesterday
    recorded(how === "by phone" ? await staffPhone(f, start) : await propose(f, start));
    assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "agreed");
    assert.deepEqual(await whoReads(f), ["none", null, null, null], "agreed after they left: it rests on the answer of the one who stays");
    // Agreed today as well, and only then was yesterday recorded as their last day. By phone it rests on the one who stays; a
    // time that only the one who left had chosen rests on nobody.
    assert.deepEqual(await whoReads(late), ["none", null, null, how === "by phone" ? null : { livedIn: true }]);
    await saidEarlier([f, late], 1);
    assert.deepEqual(await whoReads(f), ["agreed", shown(start), left, null], "agreed on their last day, on their own newer answer");
    assert.deepEqual(await whoReads(late), ["agreed", shown(how === "by phone" ? T1 : dayAt(true)), left, null]);
  });
});

test("nobody reads a visit time agreed after the day they left, also when they alone answered or said 可以 themselves", async () => {
  const stays = await second(), slot = await fixture(), phone = await fixture(), yes = await fixture(), entry = await fixture({ choice: "authorised_entry" });
  const starts = new Map([[slot, dayAt(false)], [phone, T1], [yes, T1], [entry, T1]]), every = [...starts.keys()];
  recorded(await propose(slot, dayAt(false)));
  recorded(await staffPhone(phone));
  assert.equal(await accepts(yes, recorded(await propose(yes))), "recorded");
  await informed(entry);
  const state = (f: Fixture) => f === entry ? "informed" : "agreed";
  const reads = async (label: string, livedIn: boolean) => {
    for (const f of every) assert.deepEqual(await whoReads(f), [state(f), shown(starts.get(f)!), { name: lease.name, livedIn }, null], label);
  };
  const none = async (label: string, livedIn: boolean) => {
    for (const f of every) {
      assert.deepEqual(await whoReads(f), ["none", null, null, { livedIn }], label);
      assert.deepEqual([(await loadStaffVisit(admin, f.ticket))?.state, (await loadVendorVisit(f.token))?.state], [state(f), state(f)], "the company and the vendor still read it");
    }
  };
  // Only now is a move-out recorded, for an earlier day.
  await withLease(async () => {
    await setLease(`start_date=${day(-200)},end_date=${day(100)},moved_out_on=${day(-1)}`);
    await none("both tenants left the day before", false);
    await setLease(`moved_out_on=${day(0)}`);
    for (const f of every) assert.deepEqual((await whoReads(f)).slice(0, 2), [state(f), shown(starts.get(f)!)], "today is their last day: they still live there");
    await setLease(`moved_out_on=${day(-1)}`);
    await saidEarlier(every, 1);
    await reads("agreed on the very day they left", false);
    await saidEarlier(every, -1);
  });
  await withLease(async renew => {
    await setLease(OVER);
    const next = await renew(lease.id, [stays.contact], 0, 300);
    await none("one of them left the day before", true);
    // They come back: whoever lives there now reads the visit.
    await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, next, lease.contact]);
    for (const f of every) assert.deepEqual((await whoReads(f)).slice(0, 3), [state(f), shown(starts.get(f)!), null], "living there again");
  });
});

// Design, 2026-12-23: each way in which the company's sentence about a visit that no tenant agreed to ends.
test("a visit nobody living there agreed to: the company reads so until a tenant agrees, the time changes or is cancelled, or it begins", async () => {
  const stays = await second(), start = dayAt(false), names = ["agrees", "phone", "changed", "withdrawn", "cancelled", "replaced", "begun"] as const;
  const f = {} as Record<typeof names[number], Fixture>;
  for (const name of names) {
    f[name] = await fixture(name === "withdrawn" ? { choice: "authorised_entry" } : {});
    if (name === "withdrawn") await informed(f[name]); else recorded(await propose(f[name], start));
  }
  const nobody = async (x: Fixture) => { const a = await loadStaffAnswer(admin, x.ticket); assert.equal(a?.agreedByLeft, null); return a!.agreedByNobody; };
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [stays.contact], 0, 300);
    for (const name of names) assert.deepEqual(await nobody(f[name]), { livedIn: true, canRecord: true, refusal: null }, name);
    // A time by phone needs the answer of a tenant who lives there; staff write down both in one save (the next test).
    assert.deepEqual(await staffPhone(f.phone, T2), { status: "rejected_state" });
    for (const name of ["agrees", "phone", "changed"] as const) {
      await enteredByStaff(f[name], stays.contact);
      assert.equal(await asks(f[name], (await page(f[name], stays)).appointmentId!, ["weekend"], stays), "recorded");
      assert.equal(await nobody(f[name]), null, "the time is to be changed");
    }
    assert.equal(await accepts(f.agrees, recorded(await propose(f.agrees, T1)), stays), "recorded");
    recorded(await staffPhone(f.phone, T2));
    recorded(await propose(f.changed, T2));
    assert.equal((await loadStaffVisit(admin, f.changed.ticket))?.state, "question");
    for (const name of ["agrees", "phone"] as const) assert.equal((await loadStaffVisit(admin, f[name].ticket))?.state, "agreed", name);
    assert.equal(await withdrawEntry(asTenant(), { ticketId: f.withdrawn.ticket, requestId: randomUUID(), slots: [] }), "recorded");
    await save(f.cancelled, "cancelled");
    await db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [f.replaced.job]);
    await db.query("ALTER TABLE app.b013_repair_appointments DISABLE TRIGGER USER");
    try { await db.query("UPDATE app.b013_repair_appointments SET proposed_start=clock_timestamp()-interval '1 minute' WHERE ticket_id=$1", [f.begun.ticket]); }
    finally { await db.query("ALTER TABLE app.b013_repair_appointments ENABLE TRIGGER USER"); }
    for (const name of names) assert.equal(await nobody(f[name]), null, name);
  });
});

// ---------- Staff write down a phone agreement while nobody living there agreed ----------

// CoS, 2026-12-23: right away, as a phone agreement, only with a tenant who lives there on that day. One save: the tenant's answer and
// the time are both kept or neither is, and until then the visit stands.
const agreement = (f: Fixture, contactId: string, over: { start?: string; request?: string; slots?: SlotKind[]; as?: Session } = {}) =>
  recordStaffAgreement(over.as ?? admin, { ticketId: f.ticket, requestId: over.request ?? randomUUID(), start: over.start ?? T2, answer: { contactId, slots: over.slots ?? ["weekday_day"] } });
const recordOnly = (f: Fixture, contactId: string) => recordStaffAnswer(admin, { ticketId: f.ticket, requestId: randomUUID(), contactId, reopenId: null, slots: ["weekday_day"] });
const cardOf = async (f: Fixture) => (await loadStaffAnswer(admin, f.ticket))!;
/** All that is stored about the visit and whose repair it is, and what the company reads of it. */
const standing = async (f: Fixture) => {
  const visit = (await loadStaffVisit(admin, f.ticket))!, card = await cardOf(f);
  return { events: await events(f), written: await written(f), visit: [visit.state, visit.start, visit.phoneAgreed], agreed: [card.agreedByNobody?.livedIn ?? null, card.recorded],
    repair: (await db.query("SELECT reported_by_contact_id,status FROM public.maintenance_tickets WHERE id=$1", [f.ticket])).rows,
    audit: (await db.query("SELECT count(*)::int n FROM public.audit_log WHERE row_id=$1", [f.ticket])).rows[0].n };
};
/** Straight into the record, as if this tenant had answered in the app. */
const saidInApp = (f: Fixture, who: { user: string; contact: string }, slots: SlotKind[]) => db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
  VALUES($1,$2,$3,'home',$4,'answered',$5,$6,$7)`, [ORG_ID, f.ticket, lease.id, slots, who.user, who.contact, randomUUID()]);

test("a visit nobody living there agreed to: staff write down who they called and the time in one save, as a phone agreement with their name and the time", async () => {
  const stays = await second(), start = dayAt(false), names = ["theirs", "handed", "entry"] as const;
  const f = {} as Record<typeof names[number], Fixture>;
  const staffName = (await db.query("SELECT display_name n FROM public.profiles WHERE id=$1", [USERS.admin])).rows[0].n as string;
  for (const name of names) {
    f[name] = await fixture(name === "entry" ? { choice: "authorised_entry" } : {});
    if (name === "entry") await informed(f[name]); else recorded(await propose(f[name], start));
  }
  // The one who stays had said weekday mornings, by phone or in the app; the visit rests on the weekend of the one who left.
  const said = await bothAnswered(stays, ["weekend"]), inApp = await fixture({ choice: null });
  await enteredByStaff(inApp);
  await saidInApp(inApp, stays, ["weekday_day"]); await saidInApp(inApp, lease, ["weekend"]);
  for (const f of [said, inApp]) recorded(await propose(f, dayAt(true)));
  for (const x of [...Object.values(f), said, inApp]) {
    const before = await standing(x);
    assert.equal(await recordOnly(x, lease.contact), "rejected_conflict", "the tenant who answered lives there");
    assert.deepEqual(await agreement(x, lease.contact), { status: "rejected_conflict" });
    assert.deepEqual(await standing(x), before);
  }
  /** Written down as a phone agreement by this member of staff, never as something the tenant did in the app. */
  const byPhone = async (x: Fixture, appointment: string, from: number, label: string) => {
    const visit = (await loadStaffVisit(admin, x.ticket))!;
    assert.deepEqual([visit.state, new Date(visit.start!).toISOString(), visit.phoneAgreed, visit.recordedBy, visit.recordedByName], ["agreed", T2, true, "staff", staffName], label);
    assert.ok(Math.abs(Date.parse(visit.recordedAt!) - from) < 60000, `${label}: when it was written down`);
    assert.deepEqual([(await loadVendorVisit(x.token))?.state, (await cardOf(x)).agreedByNobody], ["agreed", null], label);
    assert.deepEqual((await db.query("SELECT basis,actor_kind,actor_user_id,actor_contact_id FROM app.b095_time_agreements WHERE ticket_id=$1 AND appointment_id=$2", [x.ticket, appointment])).rows,
      [{ basis: "phone", actor_kind: "staff", actor_user_id: USERS.admin, actor_contact_id: null }], label);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b088_time_responses WHERE ticket_id=$1", [x.ticket])).rows[0].n, 0, `${label}: no answer of a tenant`);
    assert.deepEqual((await db.query("SELECT actor_user_id,actor_role FROM public.audit_log WHERE event_type='repair_visit_phone_recorded' AND row_id=$1", [x.ticket])).rows,
      [{ actor_user_id: USERS.admin, actor_role: "staff" }], label);
    // The repair that names the one who stays doesn't open for the other at all.
    if (x !== f.handed) assert.deepEqual(await whoReads(x), ["none", null, null, null], `${label}: the one who left reads nothing of it`);
  };
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [stays.contact], 0, 300);
    await enteredByStaff(f.handed, stays.contact);
    for (const [name, x] of [...names.map(n => [n, f[n]] as const), ["said", said] as const]) {
      const card = await cardOf(x), before = await standing(x), request = randomUUID(), from = Date.now();
      assert.deepEqual([card.canRecord, card.tenants.map(t => t.contactId), card.agreedByNobody], [false, [stays.contact], { livedIn: true, canRecord: true, refusal: null }], name);
      assert.equal(await recordOnly(x, stays.contact), "rejected_conflict", `${name}: never the answer alone`);
      if (name !== "said") assert.deepEqual(await staffPhone(x, T2), { status: "rejected_state" }, `${name}: nor the time alone`);
      assert.deepEqual(await agreement(x, lease.contact), { status: "rejected_conflict" }, `${name}: who moved out can't be chosen`);
      assert.deepEqual(await agreement(x, stays.contact, { start: new Date(Date.now() - 60000).toISOString() }), { status: "rejected_invalid" }, `${name}: a time that has passed`);
      assert.deepEqual(await agreement(x, stays.contact, { slots: [] }), { status: "rejected_invalid" }, `${name}: without the times`);
      assert.deepEqual(await standing(x), before, name);

      const appointment = recorded(await agreement(x, stays.contact, { request })), last = (await events(x)).at(-1), after = await standing(x);
      assert.deepEqual([last.reason, last.choice, last.slots, last.actor_user_id, last.actor_contact_id], ["staff_recorded", "home", ["weekday_day"], USERS.admin, stays.contact], name);
      assert.deepEqual([(await cardOf(x)).recorded?.by, (await cardOf(x)).recorded?.slots], [staffName, ["weekday_day"]], name);
      await byPhone(x, appointment, from, name);
      // Sent again: the same save. Another time or other hours under the same request: refused.
      assert.deepEqual(await agreement(x, stays.contact, { request }), { status: "recorded", appointmentId: appointment, replayed: true }, name);
      assert.deepEqual(await agreement(x, stays.contact, { request, start: T1 }), { status: "rejected_conflict" }, name);
      assert.deepEqual(await agreement(x, stays.contact, { request, slots: ["weekend"] }), { status: "rejected_conflict" }, name);
      assert.deepEqual(await agreement(x, stays.contact), { status: "rejected_conflict" }, `${name}: somebody living there has agreed now`);
      assert.deepEqual(await standing(x), after, name);
    }
    const own = await page(f.handed, stays);
    assert.deepEqual([own.state, own.when, own.phoneAgreed, own.recorded?.slots], ["agreed", shown(T2), true, ["weekday_day"]], "their own page: agreed by phone, on times the company wrote down");
    // They answered in the app: their own answer stays the one that counts, and only the time is written down.
    const card = await cardOf(inApp), before = await standing(inApp);
    assert.deepEqual([card.canRecord, card.agreedByNobody], [false, { livedIn: true, canRecord: false, refusal: null }]);
    assert.equal(await recordOnly(inApp, stays.contact), "rejected_conflict");
    assert.deepEqual(await agreement(inApp, stays.contact), { status: "rejected_conflict" });
    assert.deepEqual(await standing(inApp), before);
    const from = Date.now();
    await byPhone(inApp, recorded(await staffPhone(inApp, T2)), from, "in the app");
    assert.deepEqual(await events(inApp), before.events);
  });
});

const names = ["no_version", "work_not_allowed", "link", "unshared", "undecided", "declined"] as const;
type Stops = Record<typeof names[number], [() => Promise<unknown>, () => Promise<unknown>]>;
/** One repair for each reason, what stops its time, and what solves it. `offered`: the vendor's visit stands before. */
async function stopped(offered: string | null) {
  const f = {} as Record<typeof names[number], Fixture>;
  const money = (await db.query(`SELECT p.currency::text currency,r.minor_unit FROM public.properties p JOIN public.organizations o ON o.id=p.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE p.id=$1`, [lease.property])).rows[0];
  for (const name of names) {
    f[name] = await fixture();
    if (name === "work_not_allowed") assert.equal((await svc(USERS.admin, async c => (await c.query(`SELECT app.b013_submit_estimate($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,
      100,$5::text,$6::smallint,'Repair tap','[]'::jsonb,$7::bytea) r`, [ORG_ID, admin.sessionId, randomUUID(), f[name].ticket, money.currency.trim(), money.minor_unit,
      createHash("sha256").update(f[name].ticket).digest()])).rows[0].r)).status, "recorded");
    if (offered) recorded(await propose(f[name], offered));
  }
  const job = (set: string, name: typeof names[number]) => db.query(`UPDATE public.repair_vendor_jobs SET ${set} WHERE id=$1`, [f[name].job]);
  const decision = async (sql: string, name: typeof names[number]) => {
    await db.query("ALTER TABLE app.b105_vendor_job_decisions DISABLE TRIGGER USER");
    try { await db.query(sql, [f[name].job]); } finally { await db.query("ALTER TABLE app.b105_vendor_job_decisions ENABLE TRIGGER USER"); }
  };
  const cases: Stops = {
    // The company began to use estimates after the visit was agreed, and this repair has none.
    no_version: [async () => { await setPlatform("vendor_estimates", ON); await orgFlags(ORG_ID, { vendor_estimates: true }); },
      async () => { await orgFlags(ORG_ID, { vendor_estimates: false }); await setPlatform("vendor_estimates", { enabled: false, allowed_org_ids: [] }); }],
    work_not_allowed: [() => orgFlags(ORG_ID, { repair_approvals: false }), () => orgFlags(ORG_ID, { repair_approvals: true })],
    link: [() => job("expires_at=clock_timestamp()-interval '1 second'", "link"), () => job("expires_at=clock_timestamp()+interval '1 day'", "link")],
    unshared: [() => job("sharing_approved_at=NULL", "unshared"), () => job(`sharing_approved_at=clock_timestamp(),sharing_approved_by='${USERS.admin}',shared_description='廚房水龍頭漏水'`, "unshared")],
    undecided: [() => decision("DELETE FROM app.b105_vendor_job_decisions WHERE vendor_job_id=$1", "undecided"),
      () => db.query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)", [f.undecided.job, ORG_ID, f.undecided.ticket, randomUUID()])],
    declined: [() => decision("UPDATE app.b105_vendor_job_decisions SET decision='declined' WHERE vendor_job_id=$1", "declined"),
      () => decision("UPDATE app.b105_vendor_job_decisions SET decision='accepted' WHERE vendor_job_id=$1", "declined")],
  };
  return { f, cases };
}

test("a phone agreement that can't be kept leaves the visit as it was, says why, and can be saved once that is solved", async () => {
  const stays = await second(), start = dayAt(false), { f, cases } = await stopped(start);
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [stays.contact], 0, 300);
    for (const name of names) {
      const [stop, solve] = cases[name], request = randomUUID();
      await stop();
      try {
        const before = await standing(f[name]);
        assert.deepEqual([before.visit[0], new Date(before.visit[1] as string).toISOString(), before.agreed], ["agreed", start, [true, null]], `${name}: the visit stands`);
        assert.equal((await loadStaffVisit(admin, f[name].ticket))?.blocker, name === "work_not_allowed" ? name : "no_choice", name);
        // The page knows it before anybody opens the form.
        assert.deepEqual((await cardOf(f[name])).agreedByNobody, { livedIn: true, canRecord: true, refusal: name });
        assert.equal(await recordOnly(f[name], stays.contact), "rejected_conflict", name);
        assert.deepEqual(await agreement(f[name], stays.contact, { request }), { status: "rejected_state", reason: name });
        assert.deepEqual(await standing(f[name]), before, `${name}: and still does`);
      } finally { await solve(); }
      recorded(await agreement(f[name], stays.contact, { request }));
      assert.deepEqual([(await loadStaffVisit(admin, f[name].ticket))?.state, (await cardOf(f[name])).agreedByNobody], ["agreed", null], name);
    }
  });
});

test("the tenant staff called moves out right before the save, or the repair ends: nothing is written and the visit stays as it is", async () => {
  const stays = await second(), start = dayAt(false), left = await fixture(), taken = await fixture(), ended = await fixture();
  for (const f of [left, taken, ended]) recorded(await propose(f, start));
  const other = await person("Synthetic third tenant");
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, other.contact]);
  try {
    await withLease(async renew => {
      await setLease(OVER);
      const next = await renew(lease.id, [stays.contact], 0, 300);
      const open = { livedIn: true, canRecord: true, refusal: null }, card = async (f: Fixture) => [(await cardOf(f)).agreedByNobody, (await cardOf(f)).tenants.map(t => t.contactId)];
      for (const f of [left, taken, ended]) assert.deepEqual(await card(f), [open, [stays.contact]]);
      await save(ended, "closed");
      const closed = await standing(ended);
      assert.deepEqual(await agreement(ended, stays.contact), { status: "rejected_conflict" });
      assert.deepEqual(await standing(ended), closed);
      // The home is empty now.
      const before = await standing(left);
      await setLease(`moved_out_on=${day(-1)}`, next);
      assert.deepEqual(await agreement(left, stays.contact), { status: "rejected_conflict" });
      assert.deepEqual(await standing(left), { ...before, agreed: [false, null] }, "only who lives there is different");
      assert.deepEqual(await card(left), [{ livedIn: false, canRecord: false, refusal: null }, []]);
      assert.deepEqual([before.visit[0], new Date(before.visit[1] as string).toISOString(), (await loadVendorVisit(left.token))?.state], ["agreed", start, "agreed"]);
      await setLease("moved_out_on=NULL", next);
      // Another tenant took over: the one who was called can't be chosen any more, the one who lives there can.
      await setLease(`start_date=${day(-29)},end_date=${day(-1)},renewal_status='renewed'`, next);
      await renew(next, [other.contact], 0, 300);
      assert.deepEqual(await card(taken), [open, [other.contact]]);
      const was = await standing(taken);
      assert.deepEqual(await agreement(taken, stays.contact), { status: "rejected_conflict" });
      assert.deepEqual(await standing(taken), was);
      recorded(await agreement(taken, other.contact));
    });
  } finally { await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, other.contact]); }
});

test("the vendor gives the job back while the form is open: the save is refused with that reason and the visit stays as it is", async () => {
  const stays = await second(), f = await fixture(), start = dayAt(false), event = randomUUID(), request = randomUUID();
  // The company had accepted it for the vendor, so the vendor can still say no.
  await db.query("ALTER TABLE app.b105_vendor_job_decisions DISABLE TRIGGER USER");
  try { await db.query("DELETE FROM app.b105_vendor_job_decisions WHERE vendor_job_id=$1", [f.job]); } finally { await db.query("ALTER TABLE app.b105_vendor_job_decisions ENABLE TRIGGER USER"); }
  await db.query(`INSERT INTO app.b119_vendor_acceptance_events(id,org_id,ticket_id,vendor_job_id,vendor_contact_id,kind,actor_user_id,source,request_id)
    VALUES($1,$2,$3,$4,$5,'staff_proxy_accepted',$6,'phone',$7)`, [event, ORG_ID, f.ticket, f.job, f.contact, USERS.admin, request]);
  await db.query(`INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id,acceptance_origin,proxy_event_id)
    VALUES($1,$2,$3,'accepted',$4,'staff_proxy',$5)`, [f.job, ORG_ID, f.ticket, request, event]);
  recorded(await propose(f, start));
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [stays.contact], 0, 300);
    assert.equal((await cardOf(f)).agreedByNobody?.refusal, null, "the form can be opened");
    const open = await standing(f);
    assert.equal((await decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: null })).status, "recorded");
    const before = await standing(f);
    assert.deepEqual([before.visit, before.agreed, before.events], [open.visit, open.agreed, open.events], "the visit still stands");
    assert.deepEqual(await agreement(f, stays.contact), { status: "rejected_state", reason: "declined" });
    assert.deepEqual(await standing(f), before);
    assert.equal((await cardOf(f)).agreedByNobody?.refusal, "declined", "and the page says so from now on");
  });
});

test("two members of staff save an agreement at the same moment: one is kept whole, the other one is refused and writes nothing", { timeout: 60000 }, async () => {
  const stays = await second(), f = await fixture(), manager: Session = { ...admin, userId: USERS.manager, sessionId: await session(USERS.manager), role: "manager" };
  recorded(await propose(f, dayAt(false)));
  const other = new Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    await withLease(async renew => {
      await setLease(OVER);
      await renew(lease.id, [stays.contact], 0, 300);
      const before = await standing(f), starts = [T1, T2];
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM public.maintenance_tickets WHERE id=$1 FOR UPDATE", [f.ticket]);
      const both = [admin, manager].map((as, i) => agreement(f, stays.contact, { as, start: starts[i], slots: [["weekday_day", "weekend"][i] as SlotKind] }));
      assert.equal(await Promise.race([...both, new Promise(done => setTimeout(() => done("both wait"), 500))]), "both wait");
      await other.query("COMMIT");
      const results = await Promise.all(both), kept = results.findIndex(r => r.status === "recorded");
      assert.deepEqual(results.map(r => r.status).sort(), ["recorded", "rejected_conflict"]);
      const visit = (await loadStaffVisit(admin, f.ticket))!, last = (await events(f)).at(-1), by = [USERS.admin, USERS.manager][kept];
      assert.deepEqual([visit.state, new Date(visit.start!).toISOString(), visit.phoneAgreed], ["agreed", starts[kept], true]);
      assert.deepEqual([(await events(f)).length, last.actor_user_id, last.slots], [before.events.length + 1, by, [["weekday_day", "weekend"][kept]]], "the answer and the time are of the same save");
      assert.deepEqual((await db.query("SELECT actor_user_id FROM app.b095_time_agreements WHERE ticket_id=$1", [f.ticket])).rows, [{ actor_user_id: by }]);
      assert.equal(Number(await written(f)), Number(before.written) + 3, "one time, one agreement, one request");
    });
  } finally { await other.end(); }
});

test("a question goes to whoever lives there: the one who left reads no time on the page or 首頁 and is no longer written to", async () => {
  const stays = await second(), f = await bothAnswered(stays, ["weekend"]), asked = await fixture();
  /** The messages about an offered time that would still go to the first tenant. */
  const messages = async (x: Fixture) => (await db.query(`SELECT app.b120_recipient_current(r.org_id,r.id,false,true) AS now FROM app.b120_handoff_recipients r
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.ticket_id=$1 AND e.kind='visit_proposed' AND r.contact_id=$2`, [x.ticket, lease.contact])).rows.filter(r => r.now).length;
  recorded(await propose(asked));
  assert.equal(await messages(asked), 1, "living there, they are written to");
  await withLease(async renew => {
    await setLease(OVER);
    await renew(lease.id, [stays.contact], 0, 300);
    recorded(await propose(f, T2)); // outside the times of both
    assert.deepEqual([(await loadStaffVisit(admin, f.ticket))?.state, (await loadVendorVisit(f.token))?.state], ["question", "question"]);
    assert.deepEqual(await whoReads(f), ["none", null, null, null]);
    assert.deepEqual([await messages(f), await messages(asked)], [0, 0]);
  });
});

test("授權進入 can always be withdrawn, also by somebody who moved out, without new times; an arranged visit ends with it", async () => {
  const entry = await fixture({ choice: "authorised_entry" }), planned = await fixture({ choice: "authorised_entry" }), old = await fixture({ choice: "authorised_entry" }), stays = await fixture({ choice: "authorised_entry" });
  await informed(planned);
  await all(planned, "informed", T1);
  const withdraw = (f: Fixture, slots: SlotKind[] = [], requestId = randomUUID()) => withdrawEntry(asTenant(), { ticketId: f.ticket, requestId, slots });
  assert.equal(await withdraw(stays), "rejected_invalid", "who lives there says when they are home");
  await withLease(async () => {
    await setLease(MOVED);
    // Spec-Change: CoS 2026-12-23: the time was sent while they lived there, so they still read it.
    await saidEarlier([planned], 5);
    await all(planned, "informed", T1, "a permission outlives the tenancy until it is withdrawn, for a visit that was arranged");
    assert.deepEqual((await loadStaffAnswer(admin, planned.ticket))?.agreedByLeft, { name: lease.name, livedIn: false });
    assert.equal((await sides(entry)).blockers[0], "no_choice", "but gives no new visit");
    for (const f of [entry, planned]) {
      assert.equal((await page(f)).withdraw, "without_times");
      const requestId = randomUUID();
      assert.equal(await withdraw(f, [], requestId), "recorded");
      assert.equal(await withdraw(f, [], requestId), "recorded", "the same request again");
      assert.equal(await withdraw(f), "rejected_conflict", "nothing left to withdraw");
      const s = await all(f, "none", null);
      assert.deepEqual([s.staff.choice, s.blockers, s.staff.currentSlots, (await page(f)).withdraw], [null, ["no_choice", "no_choice"], [], undefined]);
      const seen = (await loadStaffAnswer(admin, f.ticket))?.withdrawn;
      assert.equal(seen?.name, lease.name, "the company reads who withdrew it");
      assert.ok(Math.abs(Date.parse(seen!.at) - Date.now()) < 60000);
    }
    // A page from before this change still sends times. The permission ends; the times of somebody who left count for nothing.
    assert.equal(await withdraw(old, ["weekend"]), "recorded");
    assert.deepEqual([(await sides(old)).staff.currentSlots, (await events(old)).at(-1)!.slots], [[], []]);
  });
  assert.equal((await sides(entry)).blockers[0], "no_choice", "a withdrawn permission never comes back");
  assert.equal(await withdraw(stays, ["weekend"]), "recorded");
  assert.deepEqual((await sides(stays)).staff.currentSlots, ["weekend"]);
});

test("the times of the tenant who stays count, whatever somebody who left asks or asked", async () => {
  // Their own repair: the other one doesn't open it.
  const own = await fixture({ choice: null }), stays = await second();
  await db.query("UPDATE public.maintenance_tickets SET reported_by_user=$2,reported_by_contact_id=$3 WHERE id=$1", [own.ticket, stays.user, stays.contact]);
  await save(own, "closed"); await save(own, "in_progress");
  assert.equal((await answer(own, { who: stays, slots: ["weekend"] })).status, "recorded");
  const ownOffer = recorded(await propose(own));
  // The one who leaves had the repair for a while, and asked for weekday times.
  const { f: before } = await shared(stays.contact);
  assert.equal((await answer(before, { who: stays, slots: ["weekend"] })).status, "recorded");
  const beforeOffer = recorded(await propose(before));
  await enteredByStaff(before, lease.contact);
  assert.equal(await asks(before, beforeOffer, ["weekday_day"]), "recorded");
  assert.deepEqual([(await sides(before)).states[0], (await sides(before)).vendor?.slots], ["waiting", ["weekday_day"]], "while both live there the newest counts");

  await withLease(async renew => {
    await firstLeft(renew, stays);
    // Still theirs: the question is over for them, and they read no answer.
    assert.deepEqual((await tenantVisits(asTenant(), lease.id, [before.ticket])).map(v => [v.state, v.appointmentId, v.choice, v.currentSlots]), [["none", null, null, []]], "the answer isn't theirs to change");
    assert.deepEqual([(await page(before)).state, (await page(before)).appointmentId, (await page(before)).chooseAgain], ["none", null, undefined]);
    await assert.rejects(accepts(before, beforeOffer), refused);
    await enteredByStaff(before, stays.contact);
    assert.deepEqual((await tenantVisits(asTenant(), lease.id, [own.ticket])), [], "not their repair");
    for (const [f, offer] of [[own, ownOffer], [before, beforeOffer]] as const) {
      await assert.rejects(asks(f, offer, ["weekday_day"]), refused);
      await assert.rejects(accepts(f, offer), refused);
      const vendor = await loadVendorVisit(f.token);
      assert.deepEqual([vendor?.choice, vendor?.slots, vendor?.state, vendor?.blocker], ["home", ["weekend"], "question", null]);
      const mine = await page(f, stays);
      assert.deepEqual([mine.state, mine.appointmentId, mine.currentSlots], ["question", offer, ["weekend"]], "the tenant who stays has the question");
      recorded(await propose(f, dayAt(false)));
      assert.equal((await loadStaffVisit(admin, f.ticket))?.state, "question", "a weekday morning is not agreed by itself");
    }
    assert.equal(await accepts(own, (await page(own, stays)).appointmentId!, stays), "recorded");
    assert.equal((await loadStaffVisit(admin, own.ticket))?.state, "agreed");
  });
});

test("the one who answered left: the tenant who stays is asked on the page and by the company, also when a time was offered", async () => {
  const { f: plain, stays } = await shared(), { f: offered } = await shared(), { f: visited } = await shared();
  assert.equal((await answer(plain, { slots: ["weekend"] })).status, "recorded");
  assert.equal((await answer(offered, { slots: ["weekend"] })).status, "recorded");
  const offer = recorded(await propose(offered));
  assert.equal((await answer(visited, { slots: ["weekday_day"] })).status, "recorded");
  recorded(await propose(visited, dayAt(false)));
  await withLease(async renew => {
    await firstLeft(renew, stays);
    for (const f of [plain, offered, visited]) await enteredByStaff(f, stays.contact);
    for (const f of [plain, offered]) {
      const asked = await page(f, stays);
      assert.deepEqual([asked.chooseAgain, asked.state, asked.choice, asked.appointmentId], [await latestReopen(f), "none", null, null]);
      assert.deepEqual((await loadStaffVisitAgain(admin, f.ticket))?.tenants.map(t => t.contactId), [stays.contact]);
      assert.equal(await vendorVisitWaits(f.token), true);
      assert.deepEqual(await propose(f, dayAt(true)), { status: "rejected_state" });
      // Spec-Change: MGT-205-AC8 (Ron 2026-12-22, 23:45 PT, 2A): staff can record for a joined tenant after a reopen.
      const card = await loadStaffAnswer(admin, f.ticket);
      assert.deepEqual([card?.canRecord, card?.tenants.map(t => t.contactId)], [true, [stays.contact]], "staff can ask them by phone too (MGT-205-AC8)");
    }
    await assert.rejects(accepts(offered, offer), refused);
    assert.equal(await chooseVisitAgain(asTenant(stays), { ticketId: offered.ticket, requestId: randomUUID(), reopenId: (await latestReopen(offered))!, slots: ["weekday_evening"] }), "recorded");
    // The repair is the other tenant's now, so the one who left reads nothing of it any more.
    const handedOver = async (state: string, start: string | null, label = state) => {
      const s = await sides(offered);
      assert.deepEqual([s.states, s.starts], [[state, state, null], [start, start, null]], label);
      return s;
    };
    const now = await handedOver("none", null, "the time offered to somebody else is over");
    assert.deepEqual([now.blockers, now.vendor?.slots], [[null, null], ["weekday_evening"]]);
    recorded(await propose(offered, T2));
    assert.equal(await accepts(offered, (await page(offered, stays)).appointmentId!, stays), "recorded");
    await handedOver("agreed", T2);

    // The agreed visit stays. The tenant who lives there now can move it; the company reads who left.
    // Spec-Change: CoS 2026-12-23: who left agreed to it while they lived there.
    assert.deepEqual([(await loadStaffAnswer(admin, visited.ticket))?.agreedByLeft, (await loadStaffAnswer(admin, visited.ticket))?.agreedByNobody?.livedIn], [null, true]);
    await saidEarlier([visited], 40);
    assert.deepEqual((await loadStaffAnswer(admin, visited.ticket))?.agreedByLeft, { name: lease.name, livedIn: true });
    const visit = await page(visited, stays);
    assert.deepEqual([visit.state, visit.chooseAgain], ["agreed", undefined]);
    assert.equal(await asks(visited, visit.appointmentId!, ["weekend"], stays), "recorded");
    const moved = await sides(visited);
    assert.deepEqual([moved.states[0], moved.vendor?.slots, moved.blockers], ["waiting", ["weekend"], [null, null]]);
    assert.equal((await loadStaffAnswer(admin, visited.ticket))?.agreedByLeft, null);
  });
});

test("an occupant and the tenant of a lease that only ran out still count; a new roommate and somebody taken off the lease don't", async () => {
  const lives = async (contact: string | null, on = lease.id, org = ORG_ID) => (await db.query("SELECT app.b088_lives_there($1,$2,$3) ok", [org, on, contact])).rows[0].ok as boolean;
  const mate = await person("Synthetic occupant"), other = await second();
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')", [ORG_ID, lease.id, mate.contact]);
  try {
    await withLease(async renew => {
      assert.deepEqual([await lives(lease.contact), await lives(mate.contact), await lives(null), await lives(lease.contact, lease.id, ORG2_ID)], [true, true, true, false]);
      await setLease(OVER);
      assert.deepEqual([await lives(lease.contact), await lives(mate.contact)], [true, true], "past its end date and nothing recorded");
      const roommate = await person("Synthetic renewal only"), b = await renew(lease.id, [lease.contact, roommate.contact], -29, 300);
      assert.deepEqual([await lives(lease.contact), await lives(mate.contact), await lives(other.contact), await lives(roommate.contact), await lives(roommate.contact, b)], [true, false, false, false, true]);
      for (const [set, first, second] of [["status='pending_signature'", true, true], [`start_date=${day(5)}`, true, true], ["status='cancelled'", true, true], ["status='ended'", false, false],
        [`terminated_on=${day(-1)}`, false, false], [`terminated_on=${day(0)}`, true, false], [`moved_out_on=${day(-1)}`, false, false], [`moved_out_on=${day(0)}`, true, false]] as [string, boolean, boolean][]) {
        const kept = JSON.stringify((await db.query("SELECT to_jsonb(l) r FROM public.leases l WHERE id=$1", [b])).rows[0].r);
        await setLease(set, b);
        assert.deepEqual([await lives(lease.contact), await lives(other.contact)], [first, second], `the renewal: ${set}`);
        await db.query(`UPDATE public.leases l SET status=r.status,start_date=r.start_date,terminated_on=r.terminated_on,moved_out_on=r.moved_out_on
          FROM jsonb_populate_record(NULL::public.leases,$2::jsonb) r WHERE l.id=$1`, [b, kept]);
      }
      await setLease("status='ended'");
      assert.deepEqual([await lives(lease.contact), await lives(mate.contact)], [true, false], "the first lease is closed, the renewal runs");
    });
    await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, mate.contact]);
    assert.equal(await lives(mate.contact), false, "taken off the lease");
  } finally { await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, mate.contact]); }
});

test("an occupant opens the repair they reported, chooses the times and agrees to the visit; the others on the lease get its card only", async () => {
  const mate = await person("Synthetic occupant"), another = await person("Synthetic other occupant"), other = await second();
  const add = (contact: string) => db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')", [ORG_ID, lease.id, contact]);
  const slots: "weekday_day"[] = ["weekday_day"];
  await add(mate.contact); await add(another.contact);
  try {
    // Reported with the times, as the form sends them.
    const ticket = await createTicket(asTenant(mate), { leaseId: lease.id, category: "plumbing", title: "Synthetic occupant leak", description: "Synthetic detail" }, { choice: "home", slots, requestId: randomUUID() });
    const open = async (who: Who, id = ticket) => tenantRepairView(asTenant(who), lease.id, id);
    const mine = await open(mate);
    assert.deepEqual(mine.state === "progress" && [mine.repair.title, mine.repair.visit?.choice, mine.repair.visit?.currentSlots], ["Synthetic occupant leak", "home", slots]);
    // Without an answer yet: they are asked, choose, and say yes to the vendor's time.
    const f = await fixture({ choice: null });
    await db.query("UPDATE public.maintenance_tickets SET title='Synthetic occupant window',reported_by_user=$2,reported_by_contact_id=$3 WHERE id=$1", [f.ticket, mate.user, mate.contact]);
    const before = await open(mate, f.ticket);
    assert.equal(before.state === "progress" && before.repair.visit?.chooseAgain, "");
    const input = () => ({ ticketId: f.ticket, requestId: randomUUID(), reopenId: "", slots });
    for (const who of [{ user: lease.user, session: tenantSession }, other, another]) {
      assert.equal((await open(who, f.ticket)).state, "list", "by its address");
      await assert.rejects(chooseVisitAgain(asTenant(who), input()));
      const list = await open(who);
      assert.ok(list.state === "list" && list.shared && list.shared.length >= 2, "category, progress and the visit time (PLT-60-AC14f-4)");
      for (const hidden of ["Synthetic occupant", "Synthetic detail", f.ticket, ticket]) assert.ok(!JSON.stringify(list).includes(hidden), hidden);
    }
    assert.deepEqual(await events(f), [], "nothing written by the others");
    assert.equal(await chooseVisitAgain(asTenant(mate), input()), "recorded");
    const offer = recorded(await propose(f, T2));
    const say = async (who: Who) => (await svc(who.user, async client => (await client.query(respondSql, [ORG_ID, who.session, f.ticket, randomUUID(), offer, "accepted", []])).rows[0].r)).status as string;
    await assert.rejects(say({ user: lease.user, session: tenantSession }), sqlRefused);
    assert.equal(await say(mate), "recorded");
    const agreed = await open(mate, f.ticket);
    assert.deepEqual([(await loadVendorVisit(f.token))?.state, agreed.state === "progress" && agreed.repair.visit?.state], ["agreed", "agreed"]);
    // Once taken off the lease they answer nothing.
    await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, mate.contact]);
    await assert.rejects(answer(f, { who: mate }), sqlRefused);
  } finally { await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=ANY($2::uuid[])", [lease.id, [mate.contact, another.contact]]); }
});

test("a repair staff entered, never reopened: its tenant who has joined gets the question and the visit can be agreed", async () => {
  const other = await second(), f = await fixture({ choice: null });
  await enteredByStaff(f);
  assert.equal((await loadVendorVisit(f.token))?.blocker, "no_choice");
  assert.equal(await tenantVisitReopen(asTenant(), lease.id, f.ticket), "", "it waits, and was never reopened");
  assert.equal((await page(f)).chooseAgain, "");
  const card = await loadStaffAnswer(admin, f.ticket);
  assert.deepEqual([card?.waits, card?.reopened, card?.canRecord, card?.tenants.map(t => t.contactId)], [true, false, true, [lease.contact, other.contact]], "staff can ask either tenant while nobody has said whose repair it is");
  assert.equal(await vendorVisitWaits(f.token), false, "the vendor's sentence is about a reopened repair only");
  const input = { ticketId: f.ticket, requestId: randomUUID(), reopenId: "", slots: ["weekend" as const] };
  assert.equal(await chooseVisitAgain(asTenant(), input), "recorded");
  assert.equal(await chooseVisitAgain(asTenant(), input), "recorded", "the same request again");
  assert.equal(await chooseVisitAgain(asTenant(), { ...input, requestId: randomUUID() }), "rejected_conflict", "one answer");
  assert.deepEqual([(await page(f)).chooseAgain, (await loadStaffAnswer(admin, f.ticket))?.waits, (await loadStaffAnswer(admin, f.ticket))?.recorded], [undefined, false, null], "the tenant's own answer");
  recorded(await propose(f));
  assert.equal(await accepts(f, (await page(f)).appointmentId!), "recorded");
  await all(f, "agreed", T1);
  // Reopened while the form was open: refused, and nothing is written.
  const late = await fixture({ choice: null });
  await enteredByStaff(late);
  await save(late, "closed"); await save(late, "in_progress");
  assert.equal(await chooseVisitAgain(asTenant(), { ...input, ticketId: late.ticket, requestId: randomUUID() }), "rejected_conflict");
  assert.deepEqual(await events(late), []);
});

test("a guarantor never lived there: a new repair is refused with their own sentence, and nothing is written", async () => {
  const guarantor = await person("Synthetic guarantor");
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'guarantor')", [ORG_ID, lease.id, guarantor.contact]);
  try {
    const count = async () => (await db.query("SELECT count(*)::int n FROM public.maintenance_tickets WHERE org_id=$1", [ORG_ID])).rows[0].n as number;
    const before = await count();
    await assert.rejects(createTicket(asTenant(guarantor), { leaseId: lease.id, category: "plumbing", title: "Synthetic leak", description: "" }, { choice: "home", slots: ["weekend"], requestId: randomUUID() }),
      (e: unknown) => e instanceof FlowError && e.key === "errors.repairNotLiving");
    assert.equal(await count(), before);
  } finally { await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, guarantor.contact]); }
});

test("past the end date with nothing recorded, the visit can be agreed and a new repair is accepted; after the move-out is recorded both are refused", async () => {
  const file = () => createTicket(asTenant(), { leaseId: lease.id, category: "plumbing", title: "Synthetic leak", description: "" }, { choice: "home", slots: ["weekend"], requestId: randomUUID() });
  const count = async () => (await db.query("SELECT count(*)::int n FROM public.maintenance_tickets WHERE org_id=$1", [ORG_ID])).rows[0].n as number;
  const insert = () => svc(lease.user, async c => {
    await asApiRole(c, "authenticated");
    await c.query(`INSERT INTO public.maintenance_tickets(org_id,ticket_number,property_id,unit_id,room_id,lease_id,category,priority,status,title,description,reported_by_user,reported_by_contact_id)
      VALUES($1,(SELECT 900000+floor(random()*90000)::int),$2,$3,$4,$5,'plumbing','normal','open','Synthetic','',$6,$7)`, [ORG_ID, lease.property, lease.unit, lease.room, lease.id, lease.user, lease.contact]);
  });
  const f = await fixture();
  await withLease(async (renew, restore) => {
    await setLease(`start_date=${day(-400)},end_date=${day(-30)}`);
    const ticket = await file();
    assert.ok(ticket);
    recorded(await propose(f));
    assert.equal(await accepts(f, (await page(f)).appointmentId!), "recorded");
    await all(f, "agreed", T1);

    for (const set of [`moved_out_on=${day(-1)}`, "status='ended'", `moved_out_on=NULL,status='terminated',terminated_on=${day(-1)}`]) {
      await setLease(set);
      const before = await count();
      assert.equal(await file().then(() => "saved", (e: unknown) => e instanceof FlowError ? e.key : String(e)), "errors.repairMovedOut", set);
      await assert.rejects(insert(), sqlRefused, `${set}: straight at the table`);
      assert.equal(await count(), before, `${set}: nothing half done`);
      const old = await tenantRepairView(asTenant(), lease.id, ticket);
      // A terminated lease has never let its tenants read the home, so they see the list without that repair, as before.
      assert.equal(old.state, set.includes("terminated") ? "list" : "progress", `${set}: the earlier repair is as readable as before`);
    }
    await restore();
    await setLease(`moved_out_on=${day(0)}`);
    assert.ok(await file(), "the last day still counts");
    await restore();
    const other = await second();
    await setLease(OVER); await renew(lease.id, [other.contact], -29, 300);
    await assert.rejects(file(), (e: unknown) => e instanceof FlowError && e.key === "errors.repairMovedOut", "the renewal runs without them");
  });
  assert.ok(await file());
});

// ---------- MGT-146-AC2: why a time can't be saved, before the form is opened ----------

const refusalSql = "SELECT app.b088_staff_agreement_refusal($1,$2,'live',$3,$4,$5::uuid) r";
/** The database function as staff's page calls it. */
const refusalOf = async (ticket: string, over: { user?: string; session?: string; org?: string } = {}) => (await svc(over.user ?? USERS.admin, async c =>
  (await c.query(refusalSql, [over.org ?? ORG_ID, over.org ?? ORG_ID, over.session ?? admin.sessionId, false, ticket])).rows[0].r)) as string | null;

test("why no time can be saved: the page and the save agree for every reason, and once it is solved", async () => {
  const { f, cases } = await stopped(null);
  for (const name of names) {
    const [stop, solve] = cases[name];
    await stop();
    try {
      const before = await written(f[name]), seen = await loadStaffVisit(admin, f[name].ticket);
      assert.equal(await refusalOf(f[name].ticket), name);
      // The two reasons about the estimate are the visit's own `blocker`, as before: nothing is asked twice.
      if (name === "no_version" || name === "work_not_allowed") assert.deepEqual([seen?.blocker, seen && "refusal" in seen], [name, false]);
      else assert.deepEqual([seen?.blocker, seen?.refusal], [null, name]);
      assert.equal(await written(f[name]), before, `${name}: reading writes nothing`);
      assert.deepEqual(await staffPhone(f[name]), { status: "rejected_state" }, name);
      assert.equal(await written(f[name]), before, `${name}: nothing written`);
    } finally { await solve(); }
    assert.equal(await refusalOf(f[name].ticket), null, name);
    assert.equal("refusal" in (await loadStaffVisit(admin, f[name].ticket))!, false, name);
    recorded(await staffPhone(f[name]));
  }
});

test("a time that stands can be changed without an estimate, on the page and in the save; an ended repair has no reason", async () => {
  const f = await fixture();
  recorded(await propose(f));
  await setPlatform("vendor_estimates", ON); await orgFlags(ORG_ID, { vendor_estimates: true });
  try {
    assert.equal(await refusalOf(f.ticket), null);
    recorded(await staffPhone(f, T2));
  } finally { await orgFlags(ORG_ID, { vendor_estimates: false }); await setPlatform("vendor_estimates", { enabled: false, allowed_org_ids: [] }); }
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job]);
  assert.equal(await refusalOf(f.ticket), "link");
  await save(f, "cancelled");
  assert.equal(await refusalOf(f.ticket), null);
  assert.deepEqual(await staffPhone(f), { status: "rejected_closed" });
});

test("why no time can be saved is for the company's staff who may change repairs, and for nobody else", async () => {
  const f = await fixture(), other = await fixture({ org: ORG2_ID });
  const people: [string, { user: string; session: string; org?: string }][] = [
    ["maintenance staff", { user: USERS.maintenance, session: await session(USERS.maintenance) }],
    ["owner", { user: USERS.owner, session: await session(USERS.owner) }],
    ["tenant", { user: lease.user, session: tenantSession }],
    ["vendor", await (async () => {
      const user = (await db.query("SELECT user_id::text id FROM app.b026_vendor_accounts WHERE contact_id=$1", [f.contact])).rows[0].id as string;
      return { user, session: await session(user) };
    })()],
    ["ended session", { user: USERS.admin, session: await session(USERS.admin, "ended") }],
    ["somebody else's session", { user: USERS.maintenance, session: admin.sessionId }],
    ["another company", { user: USERS.admin, session: admin.sessionId, org: ORG2_ID }],
  ];
  // The other company has the visit too, so it is the admission that refuses, not the switch.
  const both = ["tenant_visit", "vendor_job_v3", "vendor_link"];
  for (const key of both) await setPlatform(key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  try { for (const [who, over] of people) for (const ticket of [f.ticket, other.ticket]) await assert.rejects(refusalOf(ticket, over), sqlRefused, who); }
  finally { for (const key of both) await setPlatform(key, ON); }
  await assert.rejects(refusalOf(other.ticket), sqlRefused, "another company's repair");
  await assert.rejects(refusalOf(randomUUID()), sqlRefused, "no such repair");
  for (const role of ["anon", "authenticated"] as const) await assert.rejects(svc(USERS.admin, async c => {
    await asApiRole(c, role); return c.query(refusalSql, [ORG_ID, ORG_ID, admin.sessionId, false, f.ticket]);
  }), sqlRefused, role);
  // With the visit switched off there is nothing to say, and no admission is asked: as for the other reads.
  await orgFlags(ORG_ID, { tenant_visit: false });
  try { assert.equal(await refusalOf(f.ticket), null); } finally { await orgFlags(ORG_ID, { tenant_visit: true }); }
});

test("on a database without the function the page reads the visit as before", async () => {
  const { f, cases } = await stopped(null), was = "app.b088_staff_agreement_refusal(uuid,uuid,text,uuid,boolean,uuid)";
  const [stop, solve] = cases.undecided;
  await stop();
  await db.query(`ALTER FUNCTION ${was} RENAME TO b088_staff_agreement_refusal_away`);
  try {
    const seen = await loadStaffVisit(admin, f.undecided.ticket);
    assert.deepEqual([seen?.choice, seen?.state, seen?.blocker, seen && "refusal" in seen], ["home", "none", null, false]);
  } finally {
    await db.query("ALTER FUNCTION app.b088_staff_agreement_refusal_away(uuid,uuid,text,uuid,boolean,uuid) RENAME TO b088_staff_agreement_refusal");
    await solve();
  }
});

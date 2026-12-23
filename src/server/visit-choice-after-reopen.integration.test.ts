import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { loadStaffVisit, loadStaffVisitAgain, loadVendorVisit, proposeVendorVisit, recordStaffPhone, recordVendorPhone } from "./b095-vendor-visit";
import { svc } from "./db";
import { chooseVisitAgain } from "./b088-visit";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { saveRepairRecord } from "./repairs";
import { resetAndSeed } from "./seed";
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
const vendorPhone = (f: Fixture, start = T1) => recordVendorPhone(f.token, { requestId: randomUUID(), start });
const staffPhone = (f: Fixture, start = T1) => recordStaffPhone(admin, { ticketId: f.ticket, requestId: randomUUID(), start });
const respondSql = "SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r";
const respond = async (f: Fixture, appointment: string, response: "accepted" | "change_requested") => (await svc(lease.user, async client =>
  (await client.query(respondSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), appointment, response, response === "accepted" ? [] : ["weekday_evening"]])).rows[0].r)).status as string;
const tenantVisit = async (f: Fixture) => (await svc(lease.user, async client => (await client.query(
  "SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[]) r", [ORG_ID, tenantSession, lease.id, [f.ticket]])).rows[0].r))[0];
const recorded = (r: unknown) => { assert.equal((r as { status: string }).status, "recorded", JSON.stringify(r)); return (r as { appointmentId: string }).appointmentId; };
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
    over.reason ?? "reopened", over.choice ?? "home", over.slots ?? ["weekday_evening"]])).rows[0].r)) as { status: string; replayed?: boolean };
};
const asTenant = (who: Who = { user: lease.user, session: tenantSession }): Session => ({ ...admin, kind: "tenant", role: null, userId: who.user,
  sessionId: who.session, leaseId: lease.id });
const events = async (f: Fixture) => (await db.query("SELECT * FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at,id", [f.ticket])).rows;
const written = async (f: Fixture) => (await db.query(`SELECT (SELECT count(*) FROM app.b013_repair_appointments WHERE ticket_id=$1)
  +(SELECT count(*) FROM app.b095_time_agreements WHERE ticket_id=$1)+(SELECT count(*) FROM app.b095_requests WHERE ticket_id=$1) n`, [f.ticket])).rows[0].n as string;
let coTenant: (Who & { contact: string }) | undefined;
/** A second signed-up tenant on the same lease. */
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
const enteredByStaff = (f: Fixture) =>
  db.query("UPDATE public.maintenance_tickets SET reported_by_contact_id=NULL,reported_by_user=$2 WHERE id=$1", [f.ticket, USERS.admin]);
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

test("a cancelled repair that is opened again asks again only when it had an answer", async () => {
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
  assert.equal((await answer(none)).status, "rejected_conflict");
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
  const other = await second();
  const both = await Promise.all([answer(f), answer(f, { who: other })]);
  assert.deepEqual(both.map(r => r.status).sort(), ["recorded", "rejected_conflict"]);
  assert.equal((await events(f)).length, 3);
  assert.deepEqual((await sides(f)).blockers, [null, null]);
});

test("only a tenant who can open the full repair can answer, also straight at the database function", async () => {
  const other = await second(), f = await fixture();
  await close(f); await reopen(f);
  const before = await events(f);
  await assert.rejects(answer(f, { who: other }), sqlRefused, "the repair is the first tenant's");
  const input = { ticketId: f.ticket, requestId: randomUUID(), slots: ["weekend" as const] };
  await assert.rejects(chooseVisitAgain(asTenant(other), input), (e: unknown) => e instanceof FlowError && e.key === "errors.notFound");
  await assert.rejects(answer(f, { who: { user: USERS.admin, session: admin.sessionId } }), sqlRefused, "staff");
  await assert.rejects(answer(f, { who: { user: lease.user, session: other.session } }), sqlRefused, "another person's session");
  await assert.rejects(answer(f, { who: { user: lease.user, session: await session(lease.user, "revoked") } }), sqlRefused, "a revoked session");
  const outsider = USERS.tenant2 === lease.user ? USERS.tenant : USERS.tenant2;
  await assert.rejects(answer(f, { who: { user: outsider, session: await session(outsider) } }), sqlRefused, "a tenant of another lease");
  for (const role of ["anon", "authenticated"] as const) {
    await assert.rejects(svc(lease.user, async c => {
      await asApiRole(c, role);
      await c.query(recordSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), "reopened", "home", ["weekend"]]);
    }), sqlRefused, role);
  }
  assert.deepEqual(await events(f), before, "nothing written");
  assert.equal(await chooseVisitAgain(asTenant(), input), "recorded");
  // The same refusal must not depend on whether an answer is still missing.
  await assert.rejects(answer(f, { who: other, request: input.requestId }), sqlRefused);
});

test("a repair entered by staff names no tenant: a tenant on its lease answers after a reopen", async () => {
  const f = await fixture({ choice: null });
  await enteredByStaff(f);
  assert.equal((await answer(f)).status, "rejected_conflict", "not reopened");
  await save(f, "closed"); await save(f, "in_progress");
  assert.equal((await answer(f, { who: await second() })).status, "recorded");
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
  assert.ok(asking.state === "progress" && asking.repair.reopened === true && asking.repair.visit?.chooseAgain === true);
  await assert.rejects(loadStaffVisitAgain(asTenant(), f.ticket), forbidden);
  await assert.rejects(loadStaffVisitAgain({ ...admin, userId: USERS.accountant, sessionId: await session(USERS.accountant), role: "accountant" }, f.ticket), forbidden);

  const other = await second();
  await enteredByStaff(f);
  assert.deepEqual((await loadStaffVisitAgain(admin, f.ticket))!.tenants.map(t => t.contactId), [lease.contact, other.contact], "either may answer; the main tenant first");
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

test("a reopen the database already knew: an offered new time stays, otherwise the tenant is asked", async () => {
  const kept = await fixture(), asked = await fixture();
  for (const f of [kept, asked]) { await close(f); await reopen(f); }
  // What the migration writes for a reopen that already had a new time when it ran.
  await db.query("UPDATE app.b088_visit_reopens SET choice_required=false WHERE ticket_id=$1", [kept.ticket]);
  assert.deepEqual((await sides(kept)).blockers, [null, null]);
  recorded(await propose(kept, T2));
  await all(kept, "question", T2);
  assert.equal((await answer(kept)).status, "rejected_conflict");
  assert.deepEqual((await sides(asked)).blockers, ["no_choice", "no_choice"]);
});

test("the reopen record and its helpers are private", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await db.query("SELECT has_table_privilege($1,'app.b088_visit_reopens','SELECT,INSERT,UPDATE,DELETE') ok", [role])).rows[0].ok, false, role);
    for (const fn of ["app.b088_reopened(uuid,uuid)", "app.b088_current_visit(uuid,uuid)", "app.b088_note_reopen()"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, false, `${role} ${fn}`);
    assert.equal((await db.query("SELECT has_function_privilege($1,'app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid)','EXECUTE') ok", [role])).rows[0].ok,
      role === "service_role", role);
  }
  assert.equal((await db.query("SELECT relrowsecurity r FROM pg_class WHERE oid='app.b088_visit_reopens'::regclass")).rows[0].r, true);
});

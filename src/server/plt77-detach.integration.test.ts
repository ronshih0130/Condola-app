// PLT-77 B2 (AC1, AC3, AC4, AC7, AC8). A private disposable clone; HTTP is blocked and nothing is sent.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { fixture, setup, staff, web } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID } from "./ids";
import { detachContactOn, joinVersionOn, openSigningsOn, type DetachInput } from "./join-cancel";
import { requireOrgScope } from "./org-guard";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const REASON = "Wrong person joined";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
let admin2: Session, manager: Session, foreign: Session;

async function actor(role: "admin" | "manager", orgId: string): Promise<Session> {
  const userId = randomUUID(), email = `${userId}@example.com`;
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [userId, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Fixture') ON CONFLICT(id) DO NOTHING", [userId]);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [orgId, userId, role]);
  return { ...staff, userId, email, role, orgId, liveOrgId: orgId, sessionId: await withClient(c => insertTestAuthSession(c, userId)) };
}
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
  admin2 = await actor("admin", ORG_ID);
  manager = await actor("manager", ORG_ID);
  foreign = await actor("admin", ORG2_ID);
});
test.after(async () => { try { await cleanup?.(); } finally { await clone?.cleanup(); } });

const userOf = async (contact: string) => (await query("SELECT user_id::text FROM contacts WHERE id=$1", [contact])).rows[0].user_id as string | null;
async function joined(kind: "tenant" | "owner" = "tenant") {
  const f = await fixture(kind);
  assert.equal((await web(f)).ok, true);
  const property = (await query("SELECT property_id::text FROM leases WHERE id=$1", [f.lease])).rows[0].property_id as string;
  return { ...f, property, user: (await userOf(f.contact))! };
}
type Joined = Awaited<ReturnType<typeof joined>>;
const version = (contact: string, s = staff) => tx(s.userId, c => joinVersionOn(c, s, contact), requireOrgScope(s));
const run = (input: DetachInput, s = staff) => tx(s.userId, c => detachContactOn(c, s, input), requireOrgScope(s));
const input = async (contact: string): Promise<DetachInput> =>
  ({ contactId: contact, version: (await version(contact)) ?? "0".repeat(64), reason: REASON, idempotencyKey: randomUUID() });
const refused = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;
/** The transaction helpers keep the database's code on the cause. */
const sqlRefused = (error: unknown) => {
  assert.equal((error as { cause?: { code?: string } }).cause?.code, "42501", String(error));
  return true;
};
const cancellations = async (contact: string) =>
  (await query("SELECT id::text,user_id::text,cancelled_by::text,reason FROM app.plt77_join_cancellations WHERE contact_id=$1", [contact])).rows;

/** Rows of one table that this login can read through row security. */
const sees = (user: string, table: string, id: string) => tx(user, async c =>
  (await c.query(`SELECT 1 FROM ${table} WHERE id=$1`, [id])).rowCount === 1, requireOrgScope(staff));

async function owns(contact: string, property: string) {
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary) VALUES($1,$2,$3,false)", [ORG_ID, property, contact]);
}
async function rental() {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,'active',current_date,'TWD',1000,1)`, [lease, ORG_ID, property, unit]);
  return { property, lease };
}
async function secondContact(user: string, kind: "owner" | "tenant") {
  const contact = randomUUID(), place = await rental();
  await query("INSERT INTO contacts(id,org_id,is_owner,is_tenant,display_name,user_id) VALUES($1,$2,$3,$4,'Fixture',$5)",
    [contact, ORG_ID, kind === "owner", kind === "tenant", user]);
  if (kind === "owner") await owns(contact, place.property);
  else await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, place.lease, contact]);
  return { contact, ...place };
}
/** A repair with a photo, both by this login. `named` stores the contact on the repair, as newer rows do. */
async function repair(user: string, contact: string, place: { lease: string; property: string }, named: boolean) {
  const ticket = randomUUID(), file = randomUUID(), photo = randomUUID();
  await query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,lease_id,status,title,reported_by_user,reported_by_contact_id)
    VALUES($1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),$3,$4,'open','Fixture',$5,$6)`,
  [ticket, ORG_ID, place.property, place.lease, user, named ? contact : null]);
  await query(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by)
    VALUES($1,$2,'ticket-photos-private',$3,'a.jpg','image/jpeg',4,$4)`, [file, ORG_ID, `org/${ORG_ID}/tickets/${ticket}/${file}.jpg`, user]);
  await query("INSERT INTO ticket_attachments(id,org_id,ticket_id,file_id,is_internal) VALUES($1,$2,$3,$4,false)", [photo, ORG_ID, ticket, file]);
  return { ticket, file, photo };
}
const canOpen = async (user: string, r: Awaited<ReturnType<typeof repair>>) => [
  await sees(user, "maintenance_tickets", r.ticket), await sees(user, "files", r.file), await sees(user, "ticket_attachments", r.photo)];

test("PLT-77-AC3/AC4/AC7: detaching removes this access, keeps the record and deletes nothing", async () => {
  const f = await joined();
  const named = await repair(f.user, f.contact, f, true), old = await repair(f.user, f.contact, f, false);
  const notice = (await query(`INSERT INTO notifications(org_id,event_type,template_key,recipient_user_id,lease_id,locale)
    VALUES($1,'ticket_update','fixture',$2,$3,'zh-TW') RETURNING id::text`, [ORG_ID, f.user, f.lease])).rows[0].id;
  assert.equal(await sees(f.user, "leases", f.lease), true);
  assert.equal(await sees(f.user, "notifications", notice), true);
  assert.deepEqual([await canOpen(f.user, named), await canOpen(f.user, old)], [[true, true, true], [true, true, true]]);

  const result = await run(await input(f.contact));
  // Repairs left behind never refuse the cancel. They close inviting again (AC9).
  assert.deepEqual([result.replayed, result.inviteClosed], [false, true]);
  assert.equal(await userOf(f.contact), null);
  assert.deepEqual(await cancellations(f.contact), [{ id: result.cancellationId, user_id: f.user, cancelled_by: staff.userId, reason: REASON }]);
  assert.equal(await sees(f.user, "leases", f.lease), false);
  assert.equal(await sees(f.user, "notifications", notice), false);
  assert.deepEqual([await canOpen(f.user, named), await canOpen(f.user, old)], [[false, false, false], [false, false, false]]);
  // Rows and login stay. The written reason is not copied to the general audit.
  assert.equal((await query("SELECT count(*)::int n FROM maintenance_tickets WHERE id=ANY($1::uuid[]) AND reported_by_user=$2", [[named.ticket, old.ticket], f.user])).rows[0].n, 2);
  assert.equal((await query("SELECT count(*)::int n FROM auth.users WHERE id=$1", [f.user])).rows[0].n, 1);
  assert.equal((await query("SELECT count(*)::int n FROM audit_log a WHERE to_jsonb(a)::text LIKE '%'||$1||'%'", [REASON])).rows[0].n, 0);
  assert.equal(await version(f.contact), null);
});

test("PLT-77-AC3: the other contact of the same login, as tenant or owner, keeps everything it opens", async () => {
  // One login has at most one tenant and one owner contact in a company.
  for (const kind of ["tenant", "owner"] as const) {
    const place = await rental();
    const f = { ...(await joined(kind === "owner" ? "tenant" : "owner")), ...(kind === "tenant" ? place : {}) };
    if (kind === "tenant") await owns(f.contact, f.property);
    const other = await secondContact(f.user, kind);
    assert.equal(await sees(f.user, "leases", f.lease), true);
    const elsewhere = randomUUID();
    await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,user_id) VALUES($1,$2,true,'Fixture',$3)", [elsewhere, ORG2_ID, f.user]);
    const lost = await repair(f.user, f.contact, f, true), kept = await repair(f.user, other.contact, other, true);
    const keptOld = kind === "tenant" ? await repair(f.user, other.contact, other, false) : null;
    await run(await input(f.contact));
    assert.equal(await sees(f.user, "leases", f.lease), false);
    assert.deepEqual(await canOpen(f.user, lost), [false, false, false]);
    assert.equal(await sees(f.user, "leases", other.lease), true);
    assert.deepEqual(await canOpen(f.user, kept), [true, true, true]);
    if (keptOld) assert.deepEqual(await canOpen(f.user, keptOld), [true, true, true]);
    assert.equal(await userOf(other.contact), f.user);
    assert.equal(await userOf(elsewhere), f.user);
  }
});

test("PLT-77-AC3: a contact that is both tenant and owner loses both", async () => {
  const f = await joined(), owned = await rental();
  await query("UPDATE contacts SET is_owner=true WHERE id=$1", [f.contact]);
  await owns(f.contact, owned.property);
  assert.deepEqual([await sees(f.user, "leases", f.lease), await sees(f.user, "leases", owned.lease)], [true, true]);
  await run(await input(f.contact));
  assert.deepEqual([await sees(f.user, "leases", f.lease), await sees(f.user, "leases", owned.lease)], [false, false]);
  const row = (await query("SELECT tenant_lease_ids::text[] t,owner_lease_ids::text[] o FROM app.plt77_join_cancellations WHERE contact_id=$1", [f.contact])).rows[0];
  assert.deepEqual([row.t, row.o], [[f.lease], [owned.lease]]);
});

test("PLT-77-AC3: a staff role in this company survives", async () => {
  const f = await joined();
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, f.user]);
  const r = await repair(f.user, f.contact, f, true);
  await run(await input(f.contact));
  assert.equal((await query("SELECT role::text||status::text v FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, f.user])).rows[0].v, "manageractive");
  assert.equal(await sees(f.user, "leases", f.lease), true);
  assert.deepEqual(await canOpen(f.user, r), [true, true, true]);
});

test("PLT-77-AC3: a private repair of the detached reporter does not open to a co-tenant", async () => {
  const f = await joined(), mate = await joined();
  assert.equal(f.lease, mate.lease);
  const r = await repair(f.user, f.contact, f, false);
  assert.equal(await sees(mate.user, "maintenance_tickets", r.ticket), false);
  await run(await input(f.contact));
  assert.equal(await sees(mate.user, "maintenance_tickets", r.ticket), false);
});

/** A lease has one open signing, and the fixture tenants share one lease. */
async function ownLease(f: Joined): Promise<Joined> {
  const place = await rental();
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, place.lease, f.contact]);
  return { ...f, ...place };
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
async function signing(f: Joined, contactId: boolean) {
  const id = randomUUID(), v = randomUUID(), pdf = Buffer.from("synthetic");
  await query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')", [id, ORG_ID, f.lease, staff.userId]);
  await query(`INSERT INTO esign_versions(id,case_id,body,pdf_bytes,content_digest,state,retention_until) VALUES($1,$2,'Fixture',$3,$4,$5::jsonb,'infinity')`,
    [v, id, pdf, sha(pdf), JSON.stringify({ id: v, body: "Fixture", documentDigest: sha(pdf), status: "draft" })]);
  await query("INSERT INTO esign_signers(version_id,id,party_role,email,state) VALUES($1,$2,'tenant','fixture@example.invalid',$3::jsonb)",
    [v, f.user, JSON.stringify({ id: f.user, role: "tenant", ...(contactId ? { contactId: f.contact } : {}) })]);
  return { id, v };
}

test("PLT-77-AC3: a repair that gets another tenant's name later stays closed to the detached reporter", async () => {
  const f = await joined(), other = await secondContact(f.user, "owner");
  const r = await repair(f.user, f.contact, f, false), kept = await repair(f.user, other.contact, other, false);
  assert.deepEqual(await canOpen(f.user, r), [true, true, true]);
  await run(await input(f.contact));
  assert.deepEqual(await canOpen(f.user, r), [false, false, false]);
  const next = (await query("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Fixture next') RETURNING id::text", [ORG_ID])).rows[0].id;
  await query("UPDATE maintenance_tickets SET reported_by_contact_id=$2 WHERE id=ANY($1::uuid[])", [[r.ticket, kept.ticket], next]);
  assert.deepEqual(await canOpen(f.user, r), [false, false, false]);
  // On a lease this login still opens, its own repair stays open to it.
  assert.deepEqual(await canOpen(f.user, kept), [true, true, true]);
});

test("PLT-77-AC3: a repair that names no tenant keeps the record of the person who reported it", async () => {
  const f = await ownLease(await joined()), other = await rental();
  const own = await repair(f.user, f.contact, f, false), staffs = await repair(staff.userId, f.contact, f, false), elsewhere = await repair(f.user, f.contact, other, false);
  const named = async () => Promise.all([own, staffs, elsewhere].map(async r =>
    (await query("SELECT reported_by_contact_id::text c FROM maintenance_tickets WHERE id=$1", [r.ticket])).rows[0].c));
  assert.deepEqual(await named(), [null, null, null]);
  await run(await input(f.contact));
  // Only its own, on this record's lease: what staff entered and another lease's repair stay as they are.
  assert.deepEqual(await named(), [f.contact, null, null]);
  // A login that is staff here entered it as work, not as this tenant.
  const s = await ownLease(await joined());
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, s.user]);
  const work = await repair(s.user, s.contact, s, false);
  await run(await input(s.contact));
  assert.equal((await query("SELECT reported_by_contact_id c FROM maintenance_tickets WHERE id=$1", [work.ticket])).rows[0].c, null);
});

test("PLT-77-AC3/AC8: an open signing of this contact refuses the detach, and only then", async () => {
  for (const modern of [true, false]) {
    const f = await ownLease(await joined()), before = await input(f.contact);
    const s = await signing(f, modern);
    assert.deepEqual((await tx(staff.userId, c => openSigningsOn(c, staff, f.contact), requireOrgScope(staff))).map(o => o.version_id), [s.v]);
    await assert.rejects(run(before), refused("errors.joinChanged"), "sent while the dialog was open");
    await assert.rejects(run(await input(f.contact)), refused("errors.joinChanged"));
    assert.equal(await userOf(f.contact), f.user);
    assert.deepEqual(await cancellations(f.contact), []);
  }
});

test("PLT-77-AC3: after a cancelled join the contract is closed to that account", async () => {
  const f = await ownLease(await joined()), mate = await ownLease(await joined());
  await run(await input(f.contact));
  const [mine, theirs] = [await signing(f, false), await signing(mate, false)];
  const reads = async (user: string, id: string) =>
    (await tx(user, c => c.query("SELECT app.esign_can_read($1) AS ok", [id]), requireOrgScope(staff))).rows[0].ok;
  assert.equal(await reads(f.user, mine.id), false);
  assert.equal(await reads(mate.user, theirs.id), true);
  assert.equal((await tx(f.user, c => c.query("SELECT 1 FROM esign_signers WHERE version_id=$1", [mine.v]), requireOrgScope(staff))).rowCount, 0);
});

test("PLT-77-AC8: two administrators at once cancel it once", async () => {
  const f = await joined(), seen = await input(f.contact);
  const results = await Promise.allSettled([run(seen), run({ ...seen, idempotencyKey: randomUUID() }, admin2)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const lost = results.find(r => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(refused("errors.joinChanged")(lost.reason), String(lost.reason));
  assert.equal((await cancellations(f.contact)).length, 1);
});

test("PLT-77-AC8: pressing twice cancels once, and a changed contact is refused", async () => {
  const f = await joined(), once = await input(f.contact);
  const [a, b] = await Promise.all([run(once), run(once)]);
  assert.equal(a.cancellationId, b.cancellationId);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  await assert.rejects(run({ ...once, reason: "Something else" }), refused("errors.joinChanged"));
  assert.equal((await cancellations(f.contact)).length, 1);

  const g = await joined(), stale = await input(g.contact);
  await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [g.contact, foreign.userId]);
  await assert.rejects(run(stale), refused("errors.joinChanged"));
  assert.equal(await userOf(g.contact), foreign.userId);
});

test("PLT-77-AC1/AC2: a manager, another company and an empty reason are refused by the server and the database", async () => {
  const f = await joined(), good = await input(f.contact);
  await assert.rejects(run(good, manager), refused("errors.forbidden"));
  await assert.rejects(run(good, foreign), refused("errors.notFound"));
  await assert.rejects(run({ ...good, reason: "  " }), refused("errors.required"));
  // Straight to the database: a manager's session, then an administrator session of another company.
  for (const s of [manager, { ...foreign, orgId: ORG_ID, liveOrgId: ORG_ID }])
    await assert.rejects(svc(s.userId, async c => {
      await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
      await c.query("SELECT app.plt77_detach_contact($1,$1,'live',$2,$3,$4,$5,$6)", [ORG_ID, s.sessionId, f.contact, good.version, REASON, randomUUID()]);
    }), sqlRefused);
  assert.equal(await userOf(f.contact), f.user);
  assert.deepEqual(await cancellations(f.contact), []);
});

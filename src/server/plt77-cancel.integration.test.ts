// PLT-77 B4 (AC2/AC3/AC8): the whole cancellation in one step, with an open signing. A private disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fixture, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { asService } from "./b109b-run-split";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { FlowError } from "./errors";
import { EsignRepo } from "./esign/repo";
import { ORG_ID } from "./ids";
import { cancelJoin, joinVersionOn, type DetachInput } from "./join-cancel";
import { joinCard } from "./join-card";
import { requireOrgScope } from "./org-guard";
import { ensureSandbox } from "./sandbox";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>, manager: Session, staffEmail: string;
const esignEnv = process.env.ESIGN_ENABLED;
const signingFlags = (on: boolean) => {
  process.env.ESIGN_ENABLED = String(on);
  return query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('esign',$2::boolean,'brand_v2',$2::boolean,'brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, on]);
};
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
  // The fixture session carries a placeholder; a signer row must name the account's own login email.
  staffEmail = (await query("SELECT lower(email::text) e FROM auth.users WHERE id=$1", [staff.userId])).rows[0].e;
  const userId = randomUUID();
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
    VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [userId, `${userId}@example.invalid`]);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, userId]);
  manager = { ...staff, userId, role: "manager", sessionId: await withClient(c => insertTestAuthSession(c, userId)) };
});
test.beforeEach(() => signingFlags(true));
test.after(async () => {
  if (esignEnv === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED = esignEnv;
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
const REASON = "Private words of the administrator";
const refused = (key: string) => (e: unknown) => { assert.equal((e as FlowError).key, key, String(e)); return true; };
async function rental() {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,'draft',current_date,'TWD',1000,1)`, [lease, ORG_ID, property, unit]);
  return { property, lease };
}
type Person = { contact: string; user: string; email: string };
async function joined(kind: Fixture["kind"] = "tenant"): Promise<Person> {
  const f = await fixture(kind);
  assert.equal((await web(f)).ok, true);
  return { contact: f.contact, email: f.email, user: (await one("SELECT user_id::text u FROM contacts WHERE id=$1", [f.contact])).u };
}
const party = (lease: string, contact: string, role = "primary") =>
  query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, contact, role]);
const own = (property: string, contact: string) =>
  query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-1)", [ORG_ID, property, contact]);

const repo = new EsignRepo({ check: async () => false });
type Signer = { id: string; role: "tenant" | "owner" | "company"; email: string; contactId?: string };
/** A sent 3.0 signing through the real repository and database guards. */
async function signing(lease: string, pair: "company_tenant" | "owner_tenant", signers: Signer[], pending: { contactId: string; invitationId: string }[] = []) {
  const caseId = randomUUID(), versionId = randomUUID(), signBy = new Date(Date.now() + 7 * 86400_000).toISOString();
  await repo.createCase3(staff, { caseId, versionId, newCase: true, leaseId: lease, previousVersionId: null, body: "Fixture",
    pdfBytes: new TextEncoder().encode("%PDF fixture"), signingPair: pair, signBy,
    signers: signers.map(s => ({ ...s, identityMethods: ["email" as const], documentCheckRequired: false,
      ...(s.role === "company" ? { represents: { orgId: ORG_ID, name: "Fixture" } } : {}) })),
    pending: pending.map(p => ({ ...p, role: "tenant" as const, documentCheckRequired: false })) });
  await repo.apply(staff, caseId, { type: "send", versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
  return { caseId, versionId };
}
const company = (): Signer => ({ id: staff.userId, role: "company", email: staffEmail });
const tenant = (p: Person): Signer => ({ id: p.user, role: "tenant", email: p.email, contactId: p.contact });
async function sent() {
  const place = await rental(), p = await joined();
  await party(place.lease, p.contact);
  return { ...place, ...p, ...await signing(place.lease, "company_tenant", [company(), tenant(p)]) };
}
const input = async (contact: string): Promise<DetachInput> => ({ contactId: contact, reason: REASON, idempotencyKey: randomUUID(),
  version: (await tx(staff.userId, c => joinVersionOn(c, staff, contact), requireOrgScope(staff)))! });
const state = async (versionId: string, contact: string) => (await one(`SELECT v.status,v.void_reason reason,v.voided_by::text "by",
  (SELECT user_id::text FROM contacts WHERE id=$2) "user",(SELECT count(*)::int FROM app.plt77_join_cancellations WHERE contact_id=$2) cancelled
  FROM esign_versions v WHERE v.id=$1`, [versionId, contact]));

test("PLT-77-AC3: the open signing ends and the access goes in one step, and the reason stays with the company", async () => {
  const f = await sent();
  const result = await cancelJoin(staff, await input(f.contact));
  assert.equal(result.replayed, false);
  assert.deepEqual(await state(f.versionId, f.contact), { status: "voided", reason: "Join cancelled", by: staff.userId, user: null, cancelled: 1 });
  // No signature was completed, so nothing here closes inviting again.
  assert.equal(result.inviteClosed, false);
  const evidence = await one(`SELECT v.state::text||coalesce((SELECT string_agg(e.payload::text,'') FROM esign_audit_events e WHERE e.case_id=v.case_id),'') t
    FROM esign_versions v WHERE v.id=$1`, [f.versionId]);
  assert.ok(evidence.t.includes("Join cancelled") && !evidence.t.includes(REASON));
  assert.equal((await one("SELECT count(*)::int n FROM audit_log a WHERE a::text LIKE '%'||$1||'%'", [REASON])).n, 0);
});

test("PLT-77-AC3: another signer's waiting invitation to this signing ends with it, their join does not", async () => {
  const place = await rental(), wrong = await joined(), mate = await joined(), waiting = await fixture("tenant"), invite = randomUUID();
  await party(place.lease, wrong.contact);
  await party(place.lease, mate.contact, "co_tenant");
  await party(place.lease, waiting.contact, "co_tenant");
  await query("UPDATE invitations SET status='revoked' WHERE id=$1", [waiting.id]);
  await query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by,id)
    VALUES($1,'tenant',$2,$3,$4,$5,now()+interval '1 day',$6,$7)`,
  [ORG_ID, waiting.contact, place.lease, waiting.email, randomUUID().replaceAll("-", "").repeat(2), staff.userId, invite]);
  const s = await signing(place.lease, "company_tenant", [company(), tenant(wrong), tenant(mate)], [{ contactId: waiting.contact, invitationId: invite }]);
  assert.deepEqual(await one("SELECT status::text s,signing_version_id::text v FROM invitations WHERE id=$1", [invite]), { s: "pending", v: s.versionId });
  await cancelJoin(staff, await input(wrong.contact));
  assert.equal((await state(s.versionId, wrong.contact)).status, "voided");
  assert.equal((await one("SELECT status::text s FROM invitations WHERE id=$1", [invite])).s, "revoked");
  assert.equal((await one("SELECT user_id::text u FROM contacts WHERE id=$1", [mate.contact])).u, mate.user);
});

test("PLT-77-AC2: a person who is tenant and owner loses both, and both signings end", async () => {
  const p = await joined();
  await query("UPDATE contacts SET is_owner=true WHERE id=$1", [p.contact]);
  const lives = await rental(), owns = await rental(), other = await joined();
  await party(lives.lease, p.contact);
  await own(owns.property, p.contact);
  await party(owns.lease, other.contact);
  const a = await signing(lives.lease, "company_tenant", [company(), tenant(p)]);
  const b = await signing(owns.lease, "owner_tenant", [{ ...tenant(p), role: "owner" }, tenant(other)]);
  await cancelJoin(staff, await input(p.contact));
  for (const s of [a, b]) assert.equal((await state(s.versionId, p.contact)).status, "voided");
  assert.equal((await state(a.versionId, p.contact)).user, null);
});

test("PLT-77-AC3: signing switched off since does not keep the wrong person in", async () => {
  const f = await sent();
  await signingFlags(false);
  await cancelJoin(staff, await input(f.contact));
  const now = await state(f.versionId, f.contact);
  assert.deepEqual([now.status, now.user, now.cancelled], ["voided", null, 1]);
});

test("PLT-77-AC3: if the access cannot be cut, the signing is still open and nothing changed", async () => {
  const f = await sent(), before = await state(f.versionId, f.contact), good = await input(f.contact);
  const audit = async () => (await one("SELECT count(*)::int n FROM esign_audit_events WHERE case_id=$1", [f.caseId])).n;
  const events = await audit();
  await query("CREATE FUNCTION app.plt77_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture stop'; END $$");
  await query("CREATE TRIGGER plt77_test_fail BEFORE UPDATE OF user_id ON contacts FOR EACH ROW EXECUTE FUNCTION app.plt77_test_fail()");
  try { await assert.rejects(cancelJoin(staff, good)); }
  finally {
    await query("DROP TRIGGER plt77_test_fail ON contacts");
    await query("DROP FUNCTION app.plt77_test_fail()");
  }
  assert.deepEqual(await state(f.versionId, f.contact), before);
  assert.equal(before.status, "sent");
  assert.equal(await audit(), events);
  await cancelJoin(staff, good);
  assert.equal((await state(f.versionId, f.contact)).status, "voided");
});

test("PLT-77-AC8: a signing sent while the dialog is open is not ended unseen, and pressing twice cancels once", async () => {
  const place = await rental(), p = await joined();
  await party(place.lease, p.contact);
  const seen = await input(p.contact);
  const s = await signing(place.lease, "company_tenant", [company(), tenant(p)]);
  await assert.rejects(cancelJoin(staff, seen), refused("errors.joinChanged"));
  assert.equal((await state(s.versionId, p.contact)).status, "sent");

  const again = await input(p.contact);
  const [a, b] = await Promise.all([cancelJoin(staff, again), cancelJoin(staff, again)]);
  assert.equal(a.cancellationId, b.cancellationId);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  assert.equal((await one("SELECT count(*)::int n FROM esign_audit_events WHERE case_id=$1 AND event_type='domain' AND payload->>'type'='void'", [s.caseId])).n, 1);
  await assert.rejects(cancelJoin(staff, { ...again, reason: "Something else" }), refused("errors.joinChanged"));
});

test("PLT-77-AC1: a manager and an empty reason end nothing", async () => {
  const f = await sent(), good = await input(f.contact);
  await assert.rejects(cancelJoin(manager, good), refused("errors.forbidden"));
  await assert.rejects(cancelJoin(staff, { ...good, reason: " " }), refused("errors.required"));
  // Straight to the database.
  await assert.rejects(svc(manager.userId, c => c.query("SELECT app.plt77_cancel_begin($1,$1,'live',$2,$3,$4,$5)",
    [ORG_ID, manager.sessionId, f.contact, good.version, good.idempotencyKey])), (e: { cause?: { code?: string } }) => e.cause?.code === "42501");
  const now = await state(f.versionId, f.contact);
  assert.deepEqual([now.status, now.user, now.cancelled], ["sent", f.user, 0]);
});

test("PLT-77: practice mode cancels nothing, on the server and in the database", async () => {
  const f = await joined(), sandboxId = await ensureSandbox(staff);
  const practice: Session = { ...staff, orgId: sandboxId, environment: "sandbox" };
  const contact = (await one("INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,'Fixture',$2) RETURNING id::text", [sandboxId, f.user])).id as string;
  const version = (await one("SELECT app.plt77_join_version($1,$2) v", [sandboxId, contact])).v as string;
  assert.match(version, /^[0-9a-f]{64}$/, "otherwise it could be cancelled");
  const asked = { contactId: contact, version, reason: REASON, idempotencyKey: randomUUID() };
  await assert.rejects(cancelJoin(practice, asked), refused("errors.forbidden"));
  await assert.rejects(cancelJoin({ ...staff, orgId: sandboxId }, asked), refused("errors.forbidden"));
  const card = await joinCard(practice, contact);
  assert.deepEqual([card?.joined?.offer, card?.joined?.practice], [null, true], "the page does not offer it either");
  // Straight to the database, each of the two commands.
  const db = (sql: string, values: unknown[]) => tx(staff.userId, c => asService(c, () => c.query(sql, values)), requireOrgScope(practice));
  const only42501 = (e: { code?: string; cause?: { code?: string } }) => (e.cause?.code ?? e.code) === "42501";
  await assert.rejects(db("SELECT app.plt77_cancel_begin($1,$2,'sandbox',$3,$4,$5,$6)",
    [sandboxId, ORG_ID, staff.sessionId, contact, version, asked.idempotencyKey]), only42501);
  await assert.rejects(db("SELECT app.plt77_detach_contact($1,$2,'sandbox',$3,$4,$5,$6,$7)",
    [sandboxId, ORG_ID, staff.sessionId, contact, version, REASON, asked.idempotencyKey]), only42501);
  // The admission itself lets this administrator in there, so it is practice mode that is refused.
  await withClient(async c => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','sandbox',true),set_config('request.jwt.claims',$2,true),set_config('request.jwt.claim.sub',$3,true)",
        [sandboxId, JSON.stringify({ sub: staff.userId }), staff.userId]);
      assert.equal((await c.query("SELECT app.b135b_admit_admin($1,$2,'sandbox',$3)::text a", [sandboxId, ORG_ID, staff.sessionId])).rows[0].a, staff.userId);
    } finally { await c.query("ROLLBACK"); }
  });
  assert.deepEqual(await one("SELECT user_id::text u,(SELECT count(*)::int FROM app.plt77_join_cancellations WHERE org_id=$2) n FROM contacts WHERE id=$1", [contact, sandboxId]), { u: f.user, n: 0 });
});

test("PLT-77-AC8: a tenant's answer that locks the other way round does not make the cancel fail", async () => {
  const f = await sent(), good = await input(f.contact);
  let running: Promise<unknown> = Promise.resolve();
  const tenantWrite = withClient(async c => {
    // PostgreSQL ends whichever side looks first. This side never looks, so the cancel is always the one that starts again.
    await c.query("BEGIN; SET LOCAL deadlock_timeout='30s'");
    await c.query("SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE", [f.contact]);
    running = cancelJoin(staff, good);
    running.catch(() => {});
    const until = Date.now() + 2500;
    while (!(await query("SELECT 1 FROM pg_locks WHERE NOT granted AND $1=ANY(pg_blocking_pids(pid))",
      [(await c.query("SELECT pg_backend_pid() p")).rows[0].p])).rowCount) assert.ok(Date.now() < until, "the cancel waits for the contact");
    await c.query("SELECT 1 FROM leases WHERE id=$1 FOR UPDATE", [f.lease]);
    await c.query("COMMIT");
  });
  const [write] = await Promise.allSettled([tenantWrite]);
  await running;
  assert.equal(write.status, "fulfilled", String((write as PromiseRejectedResult).reason));
  assert.equal((await state(f.versionId, f.contact)).user, null);
});

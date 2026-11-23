import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandLeaseGaps, brandLeasePanel, saveLeaseGapEmail } from "./b3-lease-panel";
import { nextLeaseGapRequestId } from "../components/v3/m/leases/lease-gap-request";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-057 S3 on the disposable DB (MGT-113-AC4/AC5, Round 10 Q15/Q17). tenant_directory_edit is switched ON only inside
// the clone. Nothing is sent: the B-015 gateway only writes contacts and its own command row.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
const denied = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
test.before(async () => {
  clone = await cloneTestDatabase(); process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
});
type Role = "admin" | "manager" | "accountant" | "maintenance";
async function fixture(name: string, directory: boolean) {
  const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags)
    VALUES($1,'TW','TWD','Asia/Taipei',$2::jsonb) RETURNING id::text`, [name, JSON.stringify(directory ? { tenant_directory_edit: true } : {})])).rows[0].id as string;
  if (directory) await db.query(`UPDATE platform_settings SET value = jsonb_build_object('enabled', true, 'allowed_org_ids',
    coalesce(value->'allowed_org_ids','[]'::jsonb) || jsonb_build_array($1::text)) WHERE key='tenant_directory_edit'`, [org]);
  const staff = {} as Record<Role, Session>;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [org, user, role]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`, [org, `${name} p`])).rows[0].id as string;
  let n = 0;
  const lease = async (status: string, parties: { email: string | null; role?: string }[]) => {
    const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit') RETURNING id::text`, [org, property, `U${++n}`])).rows[0].id as string;
    const id = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
      VALUES($1,$2,$3,$3,$4::lease_status,'imported','2026-05-01','2027-04-30','TWD',1200000,2400000,5) RETURNING id::text`, [org, property, unit, status])).rows[0].id as string;
    const contacts: string[] = [];
    for (const [i, p] of parties.entries()) {
      const c = (await db.query("INSERT INTO contacts(org_id,display_name,is_tenant,phone_e164,email) VALUES($1,$2,true,'+886912000111',$3) RETURNING id::text",
        [org, `Tenant ${n}-${i}`, p.email])).rows[0].id as string;
      await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [org, id, c, p.role ?? (i ? "co_tenant" : "primary")]);
      contacts.push(c);
    }
    return { id, contacts };
  };
  return { org, staff, lease };
}

test("Q15 待補資料: only a missing tenant Email on active / pending leases counts; drafts, filled emails and other orgs do not", async () => {
  const f = await fixture("B057 S3 gaps", false);
  const a = await f.lease("active", [{ email: null }]);
  const b = await f.lease("pending_signature", [{ email: "b@example.test" }, { email: "  " }]);
  const c = await f.lease("active", [{ email: "c@example.test" }]);
  const d = await f.lease("draft", [{ email: null }]);
  const gaps = await brandLeaseGaps(f.staff.manager, [a.id, b.id, c.id, d.id]);
  assert.deepEqual({ k: gaps?.k, ids: gaps?.ids.sort() }, { k: 2, ids: [a.id, b.id].sort() });
  const acc = await brandLeaseGaps(f.staff.accountant, [a.id]);
  assert.equal(acc?.k, 2, "P-ACC sees the same count (Q17 read only)");
  await assert.rejects(brandLeaseGaps(f.staff.maintenance, [a.id]), denied);
  const other = await fixture("B057 S3 other", false);
  const none = await brandLeaseGaps(other.staff.admin, [a.id]);
  assert.deepEqual(none, { k: 0, ids: [] });
  const panel = await brandLeasePanel(f.staff.manager, d.id);
  if (panel.state !== "ready") assert.fail(); assert.equal(panel.counted, false); assert.deepEqual(panel.gaps, []);
});

test("MGT-113-AC4/AC5: 補這筆資料 writes only the email through B-015; P-ACC and directory OFF cannot fill; the phone never changes", async () => {
  const off = await fixture("B057 S3 dir off", false);
  const x = await off.lease("active", [{ email: null }]);
  const p0 = await brandLeasePanel(off.staff.admin, x.id);
  if (p0.state !== "ready") assert.fail(); assert.equal(p0.canFill, false, "tenant_directory_edit OFF");
  const f = await fixture("B057 S3 dir on", true);
  const l = await f.lease("active", [{ email: null }]);
  const taken = await f.lease("active", [{ email: "taken@example.test" }]);
  const p1 = await brandLeasePanel(f.staff.manager, l.id);
  if (p1.state !== "ready") assert.fail(); assert.equal(p1.canFill, true); assert.deepEqual(p1.gaps.map(g => g.contactId), l.contacts);
  assert.ok(!JSON.stringify(p1).includes("@"), "no email value in the panel");
  const acc = await brandLeasePanel(f.staff.accountant, l.id);
  if (acc.state !== "ready") assert.fail(); assert.equal(acc.canFill, false);
  await assert.rejects(saveLeaseGapEmail(f.staff.accountant, { leaseId: l.id, contactId: l.contacts[0], email: "x@example.test", requestId: randomUUID() }), denied);
  await assert.rejects(brandLeasePanel(f.staff.maintenance, l.id), denied);
  assert.deepEqual(await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: taken.contacts[0], email: "y@example.test", requestId: randomUUID() }),
    { ok: false, reason: "forbidden" }, "only a missing field of this lease");
  assert.deepEqual(await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: l.contacts[0], email: "not-an-email", requestId: randomUUID() }), { ok: false, reason: "invalid" });
  const exists = await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: l.contacts[0], email: "taken@example.test", requestId: randomUUID() });
  assert.deepEqual(exists, { ok: false, reason: "exists" });
  const before = (await db.query("SELECT phone_e164, display_name FROM contacts WHERE id=$1", [l.contacts[0]])).rows[0];
  assert.deepEqual(await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: l.contacts[0], email: "new@example.test", requestId: randomUUID() }), { ok: true });
  const after = (await db.query("SELECT phone_e164, display_name, email::text FROM contacts WHERE id=$1", [l.contacts[0]])).rows[0];
  assert.deepEqual(after, { ...before, email: "new@example.test" });
  const p2 = await brandLeasePanel(f.staff.manager, l.id);
  if (p2.state !== "ready") assert.fail(); assert.deepEqual(p2.gaps, [], "the row's 待補資料 clears");
  const gaps = await brandLeaseGaps(f.staff.manager, [l.id]);
  assert.deepEqual(gaps?.ids, []);
});

test("Codex S3 r1: an occupant or guarantor without email never makes 待補資料 and is never offered for filling", async () => {
  const f = await fixture("B057 S3 roles", true);
  const l = await f.lease("active", [{ email: "t@example.test" }, { email: null, role: "occupant" }, { email: null, role: "guarantor" }]);
  const g = await brandLeaseGaps(f.staff.manager, [l.id]);
  assert.deepEqual(g, { k: 0, ids: [] });
  const p = await brandLeasePanel(f.staff.manager, l.id);
  if (p.state !== "ready") assert.fail();
  assert.deepEqual(p.parties.map(x => x.contactId), [l.contacts[0]], "租客 lists tenant parties only");
  assert.deepEqual(p.gaps, []); assert.equal(p.canFill, false);
  for (const c of l.contacts.slice(1)) assert.deepEqual(await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: c, email: "x@example.test", requestId: randomUUID() }),
    { ok: false, reason: "forbidden" });
  const co = await f.lease("active", [{ email: "p@example.test" }, { email: null, role: "co_tenant" }]);
  assert.deepEqual((await brandLeaseGaps(f.staff.manager, [co.id]))?.ids, [co.id], "a co-tenant without email still counts");
});

test("Codex S3 r1: after rejected_email_exists the corrected email saves under a fresh request id (the same id is refused)", async () => {
  const f = await fixture("B057 S3 retry", true);
  const l = await f.lease("active", [{ email: null }]);
  await f.lease("active", [{ email: "taken@example.test" }]);
  const first = randomUUID();
  const rejected = await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: l.contacts[0], email: "taken@example.test", requestId: first });
  assert.deepEqual(rejected, { ok: false, reason: "exists" });
  const reused = await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: l.contacts[0], email: "free@example.test", requestId: first });
  assert.equal(reused.ok, false, "B-015 refuses a changed payload under the rejected id (why the form rotates it)");
  const next = nextLeaseGapRequestId(first, rejected, randomUUID);
  assert.notEqual(next, first);
  assert.deepEqual(await saveLeaseGapEmail(f.staff.manager, { leaseId: l.id, contactId: l.contacts[0], email: "free@example.test", requestId: next }), { ok: true });
  assert.equal((await db.query("SELECT email::text FROM contacts WHERE id=$1", [l.contacts[0]])).rows[0].email, "free@example.test");
});

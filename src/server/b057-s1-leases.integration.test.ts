import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandLeases, brandLeasesReadOnly } from "./b3-leases";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-057 S1 on the disposable DB: Round 10 Q17 (P-ACC reads 租約 read only). Fixture rows exist only in the clone.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
const NOW = () => new Date("2030-06-01T19:00:00.000Z"); // 2030-06-01 in America/Los_Angeles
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
async function fixture(name: string) {
  const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone)
    VALUES($1,'US','USD','America/Los_Angeles') RETURNING id::text`, [name])).rows[0].id as string;
  const staff = {} as Record<Role, Session>;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
      VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [org, user, role]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "en", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  return { org, staff };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function property(f: Fixture, name: string) {
  return (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id::text`, [f.org, name])).rows[0].id as string;
}
async function unitWithLease(f: Fixture, prop: string, label: string, lease: { status: string; end: string | null } | null, phone = "+19995550100") {
  const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit') RETURNING id::text`, [f.org, prop, label])).rows[0].id as string;
  if (!lease) return unit;
  const id = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,$4::lease_status,'imported','2030-01-01',$5,'USD',120000,240000,5) RETURNING id::text`, [f.org, prop, unit, lease.status, lease.end])).rows[0].id as string;
  const contact = (await db.query("INSERT INTO contacts(org_id,display_name,is_tenant,phone_e164) VALUES($1,$2,true,$3) RETURNING id::text",
    [f.org, `Tenant ${label}`, phone])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [f.org, id, contact]);
  return unit;
}

test("S1 Q17 R3-LIST: P-ACC reads through brandLeasesReadOnly, 403 on brandLeases; phone is never a search term for it", async () => {
  const f = await fixture("B057 S1 leases");
  const p = await property(f, "Leases");
  await unitWithLease(f, p, "L1", { status: "active", end: "2031-01-01" }, "+19995550177");
  const ON = { v3: async () => true, now: NOW };
  await assert.rejects(brandLeases(f.staff.accountant, {}, ON), denied, "flag OFF: unchanged 403");
  const acc = await brandLeasesReadOnly(f.staff.accountant, {}, ON);
  if (acc.state !== "ready") assert.fail(); assert.equal(acc.total, 1); assert.equal(acc.rows.length, 1);
  const byPhone = await brandLeasesReadOnly(f.staff.accountant, { q: "0177" }, ON);
  if (byPhone.state !== "ready") assert.fail(); assert.equal(byPhone.filteredCount, 0);
  const mgrPhone = await brandLeases(f.staff.manager, { q: "0177" }, ON);
  if (mgrPhone.state !== "ready") assert.fail(); assert.equal(mgrPhone.filteredCount, 1, "managers keep the contact search");
  await assert.rejects(brandLeasesReadOnly(f.staff.maintenance, {}, ON), denied);
  // A forged role does not lift the membership.
  await assert.rejects(brandLeasesReadOnly({ ...f.staff.maintenance, role: "accountant" }, {}, ON), denied);
});

test("Codex S1 r1: with B-017 enabled for the org, a native (unassigned) accountant still reads read only; managers unchanged", async () => {
  const f = await fixture("B057 S1 b017");
  const p = await property(f, "B017");
  await unitWithLease(f, p, "K1", { status: "active", end: "2031-01-01" });
  const before = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([f.org]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=jsonb_set(excluded.value,'{allowed_org_ids}',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb) || jsonb_build_array($1::text))`, [f.org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [f.org]);
  try {
    const ON = { v3: async () => true, now: NOW };
    const acc = await brandLeasesReadOnly(f.staff.accountant, {}, ON);
    assert.equal(acc.state, "ready"); if (acc.state !== "ready") assert.fail(); assert.equal(acc.rows.length, 1);
    await assert.rejects(brandLeases(f.staff.accountant, {}, ON), denied, "today's reader still 403s P-ACC");
    const mgr = await brandLeases(f.staff.manager, {}, ON);
    assert.equal(mgr.state, "ready");
    await assert.rejects(brandLeasesReadOnly(f.staff.manager, {}, ON), denied);
  } finally {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST = before;
  }
});

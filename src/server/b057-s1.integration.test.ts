import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandPropertyList } from "./b3-properties-list";
import { searchProperties } from "./queries";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-057 S1 on the disposable DB (MGT-112-AC1, MGT-127-AC4, Round 10 Q17). Fixture rows exist only in the clone.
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

test("S1 property list: legacy rows and order, org totals equal the legacy per-row sums, 即將到期 on the property calendar", async () => {
  const f = await fixture("B057 S1 properties");
  const a = await property(f, "Alpha");
  await unitWithLease(f, a, "A1", { status: "active", end: "2030-07-31" });   // day 60: 即將到期
  await unitWithLease(f, a, "A2", null);                                       // vacant
  const b = await property(f, "Beta");
  await unitWithLease(f, b, "B1", { status: "active", end: "2030-08-01" });   // day 61: not yet
  await unitWithLease(f, b, "B2", { status: "pending_signature", end: null }); // counts as let, never 即將到期
  const c = await property(f, "Gamma");
  await unitWithLease(f, c, "C1", { status: "ended", end: "2030-06-10" });     // ended: vacant
  const archived = await property(f, "Archived");
  await db.query("UPDATE properties SET archived_at=now() WHERE id=$1", [archived]);
  const legacy = await searchProperties(f.staff.manager, { limit: 50 });
  for (const role of ["admin", "manager", "accountant"] as const) {
    const r = await brandPropertyList(f.staff[role], {}, { now: NOW });
    assert.equal(r.state, "ready", role); if (r.state !== "ready") assert.fail();
    assert.deepEqual(r.rows.map(x => x.id), legacy.rows.map(x => x.id), "same population and order as the legacy list");
    assert.deepEqual(r.rows.map(x => [x.name, x.occupied, x.rooms, x.endingSoon]), [["Alpha", 1, 2, true], ["Beta", 2, 2, false], ["Gamma", 0, 1, false]]);
    assert.deepEqual(r.totals, { occupied: legacy.rows.reduce((n, x) => n + Number(x.occupied), 0), rooms: legacy.rows.reduce((n, x) => n + Number(x.rooms), 0) });
    assert.deepEqual(r.totals, { occupied: 3, rooms: 5 });
  }
  const search = await brandPropertyList(f.staff.admin, { q: "Bet" }, { now: NOW });
  if (search.state !== "ready") assert.fail(); assert.deepEqual(search.rows.map(x => x.name), ["Beta"]); assert.deepEqual(search.totals, { occupied: 3, rooms: 5 });
  await assert.rejects(brandPropertyList(f.staff.maintenance, {}, { now: NOW }), denied);
  // Another organisation's rows never count.
  const g = await fixture("B057 S1 other");
  const other = await brandPropertyList(g.staff.admin, {}, { now: NOW });
  if (other.state !== "ready") assert.fail(); assert.deepEqual(other.rows, []); assert.deepEqual(other.totals, { occupied: 0, rooms: 0 });
});

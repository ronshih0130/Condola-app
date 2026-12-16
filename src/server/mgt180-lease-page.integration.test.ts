import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import * as reader from "./mgt180-lease-page";
import * as money from "./b3-money-month";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-180-AC4/AC5 (Round 50) on a cloned disposable database, authenticated RLS, synthetic org. Read only; no outbound.
// PLT-60-AC14: a second lease in the same room (earlier tenant, own bills) and a lease in another room never leak.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
type Role = "admin" | "manager" | "accountant" | "maintenance";
const lease = () => {
  assert.equal(typeof reader.readMgt180Lease, "function", "MGT180_DB_RED the lease page reader exists");
  return reader.readMgt180Lease;
};
const bills = () => {
  assert.equal(typeof reader.readMgt180Bills, "function", "MGT180_DB_RED the lease page bill reader exists");
  return reader.readMgt180Bills;
};

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
});

const firstOfMonth = (offset: number) => {
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset);
  return d.toISOString().slice(0, 10);
};
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function fixture() {
  const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags)
    VALUES('MGT180 synthetic','US','USD','UTC','{"brand_v2":true,"brand_v3":true}'::jsonb) RETURNING id::text`)).rows[0].id as string;
  const staff = {} as Record<Role, Session>;
  const created = Date.now();
  for (const [n, role] of (["admin", "manager", "accountant", "maintenance"] as const).entries()) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status,created_at) VALUES($1,$2,$3::org_role,'active',to_timestamp($4::double precision/1000))", [org, user, role, created - (10 - n) * 1000]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'MGT180 property','US','USD','UTC') RETURNING id::text`, [org])).rows[0].id as string;
  const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F','by_room') RETURNING id::text`, [org, property])).rows[0].id as string;
  const room = (await db.query(`INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text`, [org, unit])).rows[0].id as string;
  const roomB = (await db.query(`INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'B') RETURNING id::text`, [org, unit])).rows[0].id as string;
  const makeLease = async (target: string, status: string, start: string, end: string) => (await db.query(
    `INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
     VALUES($1,$2,$3,$4,$5::lease_status,'imported',$6,$7,'USD',100000,200000,5) RETURNING id::text`, [org, property, unit, target, status, start, end])).rows[0].id as string;
  const contact = async (name: string, phone: string) => (await db.query(
    `INSERT INTO contacts(org_id,display_name,is_tenant,phone_e164,email) VALUES($1,$2,true,$3,$4) RETURNING id::text`, [org, name, phone, `${phone.slice(1)}@example.test`])).rows[0].id as string;
  // The same room's earlier lease (ended), this lease (active) and another room's lease (active).
  const earlier = await makeLease(room, "ended", firstOfMonth(-24), addDays(firstOfMonth(-12), -1));
  const current = await makeLease(room, "active", firstOfMonth(-12), addDays(firstOfMonth(12), -1));
  const other = await makeLease(roomB, "active", firstOfMonth(-12), addDays(firstOfMonth(12), -1));
  const people = {
    earlier: await contact("Earlier Tenant", "+19995550101"), primary: await contact("Current Primary", "+19995550102"),
    co: await contact("Current Co", "+19995550103"), other: await contact("Other Room Tenant", "+19995550104"),
  };
  for (const [l, c, role] of [[earlier, people.earlier, "primary"], [current, people.primary, "primary"], [current, people.co, "co_tenant"], [other, people.other, "primary"]] as const) {
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [org, l, c, role]);
  }
  let n = 0;
  const bill = async (l: string, period: string, amount: number, paid: number) => {
    const invoice = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
      VALUES($1,$2,$3,$4,'USD',$5,$6,$7,'open') RETURNING id::text`, [org, property, l, `MGT180-${++n}`, addDays(period, 4), period, addDays(period, 27)])).rows[0].id as string;
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',$3::bigint,$3::bigint)`, [org, invoice, amount]);
    if (paid > 0) {
      const payment = (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,status,confirmed_by,confirmed_at)
        VALUES($1,$2,$3,'USD',$4,$5,'cash','manager_entry','confirmed',$6,now()) RETURNING id::text`, [org, property, l, paid, period, staff.admin.userId])).rows[0].id;
      await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [org, payment, invoice, paid]);
    }
  };
  await bill(earlier, firstOfMonth(-13), 100000, 0);
  await bill(current, firstOfMonth(-2), 100000, 0);
  await bill(current, firstOfMonth(-1), 100000, 100000);
  await bill(current, firstOfMonth(-10), 100000, 40000);
  await bill(other, firstOfMonth(-1), 100000, 0);
  await bill(other, firstOfMonth(-3), 100000, 0);
  return { org, staff, current, earlier, other, people };
}

test("MGT-180-AC5 / PLT-60-AC14: this lease's tenants only (not the room's earlier or the other room's lease)", async () => {
  const f = await fixture();
  for (const role of ["admin", "manager"] as const) {
    const read = await lease()(f.staff[role], f.current);
    assert.equal(read.state, "ready", `MGT180_DB_READY ${role}`);
    if (read.state !== "ready") return;
    assert.equal(read.role, role, `MGT180_DB_LIVE_ROLE_READ ${role}`);
    assert.deepEqual(read.tenants.map(t => [t.contactId, t.name, t.role, t.phone]), [
      [f.people.primary, "Current Primary", "primary", "+19995550102"], [f.people.co, "Current Co", "co_tenant", "+19995550103"]], `MGT180_DB_TENANTS_SCOPED ${role}`);
    const json = JSON.stringify({ ...read, viewer: undefined });
    for (const leak of ["Earlier Tenant", "+19995550101", "Other Room Tenant", "+19995550104", "@example.test"]) assert.ok(!json.includes(leak), `MGT180_DB_NO_LEAK ${role} ${leak}`);
  }
});

test("MGT-180-AC4: every bill of this lease, newest first, status parity with 收款, nothing from other leases", async () => {
  const f = await fixture();
  for (const leaseEnd of [false, true]) {
    const read = await bills()(f.staff.accountant, f.current, { leaseEnd: async () => leaseEnd });
    assert.equal(read.state, "ready", `MGT180_DB_BILLS_READY leaseEnd=${leaseEnd}`);
    if (read.state !== "ready") return;
    assert.deepEqual(read.months.map(m => m.month), [firstOfMonth(-1), firstOfMonth(-2), firstOfMonth(-10)].map(d => d.slice(0, 7)), `MGT180_DB_BILLS_NEWEST_FIRST leaseEnd=${leaseEnd}`);
    assert.ok(read.months.every(m => m.leaseId === f.current), `MGT180_DB_BILLS_SCOPED leaseEnd=${leaseEnd}`);
    assert.deepEqual(read.months.map(m => m.status), ["paid", "overdue", "overdue"], `MGT180_DB_BILLS_STATUS leaseEnd=${leaseEnd}`);
    assert.equal(read.months[2].remainingMinor, "60000", `MGT180_DB_BILLS_PART_PAID leaseEnd=${leaseEnd}`);
    for (const line of read.months) {
      const page = await money.moneyMonthBills(f.staff.accountant, { month: line.month }, { v3: async () => true, leaseEnd: async () => leaseEnd } as never);
      if (page.state !== "ready") assert.fail(`MGT180_DB_PARITY page ${page.state}`);
      const row = page.rows.find(r => r.leaseId === line.leaseId && r.month === line.month);
      if (row) assert.deepEqual([line.status, line.remainingMinor], [row.status, row.remainingMinor], `MGT180_DB_PARITY ${line.month}`);
    }
  }
});

test("MGT-180-AC5 P-ACC: read only; the phone and email are never read", async () => {
  const f = await fixture();
  const read = await lease()(f.staff.accountant, f.current);
  assert.equal(read.state, "ready", "MGT180_DB_PACC_READY");
  if (read.state !== "ready") return;
  assert.equal(read.contact, false, "MGT180_DB_PACC_NO_CONTACT");
  assert.deepEqual(read.tenants.map(t => t.name), ["Current Primary", "Current Co"], "MGT180_DB_PACC_NAMES");
  const json = JSON.stringify({ ...read, viewer: undefined });
  for (const leak of ["+1999555010", "@example.test"]) assert.ok(!json.includes(leak), `MGT180_DB_PACC_WITHHELD ${leak}`);
});

test("MGT-180-AC5 P-MNT: B1-NOPERM on the lease and every tab reader", async () => {
  const f = await fixture();
  assert.deepEqual(await lease()(f.staff.maintenance, f.current), { state: "forbidden" }, "MGT180_DB_PMNT_LEASE");
  assert.deepEqual(await bills()(f.staff.maintenance, f.current, { leaseEnd: async () => false }), { state: "forbidden" }, "MGT180_DB_PMNT_BILLS");
});

test("MGT-180-AC5 live role: a session whose membership changed is refused; another company's lease is not found", async () => {
  const f = await fixture();
  await db.query("UPDATE org_members SET role='accountant'::org_role WHERE org_id=$1 AND user_id=$2", [f.org, f.staff.manager.userId]);
  assert.deepEqual(await lease()(f.staff.manager, f.current), { state: "forbidden" }, "MGT180_DB_STALE_ROLE_LEASE");
  assert.deepEqual(await bills()(f.staff.manager, f.current, { leaseEnd: async () => false }), { state: "forbidden" }, "MGT180_DB_STALE_ROLE_BILLS");
  const g = await fixture();
  assert.deepEqual(await lease()(g.staff.admin, f.current), { state: "not_found" }, "MGT180_DB_OTHER_ORG_LEASE");
  const other = await bills()(g.staff.admin, f.current, { leaseEnd: async () => false });
  assert.deepEqual(other.state === "ready" ? other.months : other, [], "MGT180_DB_OTHER_ORG_BILLS");
});
